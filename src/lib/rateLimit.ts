import pool from './db';

export const API_RATE_LIMIT_MAX = 20;
export const API_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minuto

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

interface MemoryBucket {
  count: number;
  windowStartMs: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();

export interface RateLimitStore {
  hit(key: string, nowMs: number): Promise<{ count: number; windowStartMs: number }>;
}

export function createMemoryRateLimitStore(backing = new Map<string, MemoryBucket>()): RateLimitStore {
  return {
    async hit(key: string, nowMs: number) {
      const existing = backing.get(key);
      if (!existing || nowMs - existing.windowStartMs >= API_RATE_LIMIT_WINDOW_MS) {
        const fresh = { count: 1, windowStartMs: nowMs };
        backing.set(key, fresh);
        return fresh;
      }
      existing.count += 1;
      return { ...existing };
    },
  };
}

let tableReadyPromise: Promise<void> | null = null;

async function ensureRateLimitTable(): Promise<void> {
  if (!tableReadyPromise) {
    tableReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS api_rate_limits (
          key VARCHAR(255) PRIMARY KEY,
          count INTEGER NOT NULL DEFAULT 1,
          window_start TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_api_rate_limits_window
        ON api_rate_limits(window_start);
      `);
    })().catch((err) => {
      tableReadyPromise = null;
      throw err;
    });
  }
  return tableReadyPromise;
}

const pgRateLimitStore: RateLimitStore = {
  async hit(key: string, nowMs: number) {
    try {
      await ensureRateLimitTable();
      const nowDate = new Date(nowMs);
      const res = await pool.query<{ count: number; window_start: Date }>(
        `INSERT INTO api_rate_limits (key, count, window_start)
         VALUES ($1, 1, $2)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE
             WHEN EXTRACT(EPOCH FROM ($2::timestamptz - api_rate_limits.window_start)) * 1000 >= $3
               THEN 1
             ELSE api_rate_limits.count + 1
           END,
           window_start = CASE
             WHEN EXTRACT(EPOCH FROM ($2::timestamptz - api_rate_limits.window_start)) * 1000 >= $3
               THEN $2::timestamptz
             ELSE api_rate_limits.window_start
           END
         RETURNING count, window_start`,
        [key, nowDate, API_RATE_LIMIT_WINDOW_MS]
      );
      const row = res.rows[0];
      return {
        count: Number(row.count) || 1,
        windowStartMs: new Date(row.window_start).getTime(),
      };
    } catch (err) {
      console.error('Error en api_rate_limits PostgreSQL, usando memoria temporal:', err);
      return createMemoryRateLimitStore(memoryBuckets).hit(key, nowMs);
    }
  },
};

export async function checkApiRateLimit(
  ip: string,
  userId?: number | null,
  options: { store?: RateLimitStore; nowMs?: number; limit?: number } = {}
): Promise<RateLimitResult> {
  const store = options.store ?? pgRateLimitStore;
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? API_RATE_LIMIT_MAX;

  const keys = [`api:ip:${ip.slice(0, 64) || 'unknown'}`];
  if (typeof userId === 'number' && Number.isFinite(userId) && userId > 0) {
    keys.push(`api:user:${userId}`);
  }

  let worstCount = 0;
  let longestRetrySeconds = 0;

  for (const key of keys) {
    const hit = await store.hit(key, nowMs);
    if (hit.count > worstCount) {
      worstCount = hit.count;
    }
    if (hit.count > limit) {
      const elapsed = Math.max(0, nowMs - hit.windowStartMs);
      const retry = Math.max(1, Math.ceil((API_RATE_LIMIT_WINDOW_MS - elapsed) / 1000));
      if (retry > longestRetrySeconds) longestRetrySeconds = retry;
    }
  }

  const allowed = worstCount <= limit;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - worstCount),
    retryAfterSeconds: allowed ? 0 : longestRetrySeconds,
  };
}
