import pool from './db';

export const CAPTCHA_AFTER_ATTEMPTS = 5;
export const MAX_LOGIN_ATTEMPTS = 10;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutos
export const ATTEMPT_WINDOW_MS = 30 * 60 * 1000; // 30 minutos de inactividad reinicia el contador

export interface AttemptRecord {
  key: string;
  attempts: number;
  firstAttemptAt: Date;
  lastAttemptAt: Date;
  lockedUntil: Date | null;
}

export interface LoginSecurityStatus {
  attempts: number;
  maxAttempts: number;
  captchaThreshold: number;
  remainingBeforeCaptcha: number;
  remainingBeforeLockout: number;
  requiresCaptcha: boolean;
  locked: boolean;
  lockedUntil: Date | null;
  retryAfterSeconds: number;
}

export interface LoginAttemptStore {
  get(keys: string[]): Promise<AttemptRecord[]>;
  upsert(record: AttemptRecord): Promise<void>;
  delete(keys: string[]): Promise<void>;
}

const memoryFallback = new Map<string, AttemptRecord>();

export function createMemoryAttemptStore(backing = new Map<string, AttemptRecord>()): LoginAttemptStore {
  return {
    async get(keys: string[]) {
      const results: AttemptRecord[] = [];
      for (const key of keys) {
        const record = backing.get(key);
        if (record) results.push({ ...record });
      }
      return results;
    },
    async upsert(record: AttemptRecord) {
      backing.set(record.key, { ...record });
    },
    async delete(keys: string[]) {
      for (const key of keys) {
        backing.delete(key);
      }
    },
  };
}

let tableReadyPromise: Promise<void> | null = null;

async function ensureLoginAttemptsTable(): Promise<void> {
  if (!tableReadyPromise) {
    tableReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS login_attempts (
          key VARCHAR(255) PRIMARY KEY,
          attempts INTEGER NOT NULL DEFAULT 0,
          first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          locked_until TIMESTAMPTZ
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_login_attempts_locked_until
        ON login_attempts(locked_until);
      `);
    })().catch((err) => {
      tableReadyPromise = null;
      throw err;
    });
  }
  return tableReadyPromise;
}

const pgAttemptStore: LoginAttemptStore = {
  async get(keys: string[]) {
    if (keys.length === 0) return [];
    try {
      await ensureLoginAttemptsTable();
      const result = await pool.query<{
        key: string;
        attempts: number;
        first_attempt_at: Date;
        last_attempt_at: Date;
        locked_until: Date | null;
      }>(
        'SELECT key, attempts, first_attempt_at, last_attempt_at, locked_until FROM login_attempts WHERE key = ANY($1::text[])',
        [keys]
      );
      return result.rows.map((row) => ({
        key: row.key,
        attempts: Number(row.attempts) || 0,
        firstAttemptAt: new Date(row.first_attempt_at),
        lastAttemptAt: new Date(row.last_attempt_at),
        lockedUntil: row.locked_until ? new Date(row.locked_until) : null,
      }));
    } catch (err) {
      console.error('Error leyendo login_attempts en PostgreSQL, usando memoria temporal:', err);
      return createMemoryAttemptStore(memoryFallback).get(keys);
    }
  },
  async upsert(record: AttemptRecord) {
    try {
      await ensureLoginAttemptsTable();
      await pool.query(
        `INSERT INTO login_attempts (key, attempts, first_attempt_at, last_attempt_at, locked_until)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (key) DO UPDATE SET
           attempts = EXCLUDED.attempts,
           first_attempt_at = EXCLUDED.first_attempt_at,
           last_attempt_at = EXCLUDED.last_attempt_at,
           locked_until = EXCLUDED.locked_until`,
        [record.key, record.attempts, record.firstAttemptAt, record.lastAttemptAt, record.lockedUntil]
      );
    } catch (err) {
      console.error('Error guardando login_attempts en PostgreSQL, usando memoria temporal:', err);
      await createMemoryAttemptStore(memoryFallback).upsert(record);
    }
  },
  async delete(keys: string[]) {
    if (keys.length === 0) return;
    try {
      await ensureLoginAttemptsTable();
      await pool.query('DELETE FROM login_attempts WHERE key = ANY($1::text[])', [keys]);
    } catch (err) {
      console.error('Error eliminando login_attempts en PostgreSQL, usando memoria temporal:', err);
      await createMemoryAttemptStore(memoryFallback).delete(keys);
    }
  },
};

export function getClientIp(request: Request, clientAddress?: string): string {
  const forwardedFor = request.headers.get('x-forwarded-for');
  const rawIp =
    (forwardedFor ? forwardedFor.split(',')[0]?.trim() : '') ||
    request.headers.get('x-real-ip')?.trim() ||
    clientAddress?.trim() ||
    'unknown';

  return rawIp.replace(/[^a-zA-Z0-9:._-]/g, '').slice(0, 64) || 'unknown';
}

function buildKeys(ip: string, identifier?: string): string[] {
  const keys = [`ip:${ip.slice(0, 64) || 'unknown'}`];
  const normalizedId = identifier?.trim().toLowerCase();
  if (normalizedId) {
    keys.push(`acct:${normalizedId.slice(0, 180)}`);
  }
  return keys;
}

function isRecordExpired(record: AttemptRecord, nowMs: number): boolean {
  if (record.lockedUntil) {
    return record.lockedUntil.getTime() <= nowMs;
  }
  return nowMs - record.lastAttemptAt.getTime() > ATTEMPT_WINDOW_MS;
}

function computeStatusFromRecords(records: AttemptRecord[], nowMs: number): LoginSecurityStatus {
  let maxAttemptsSeen = 0;
  let latestLockedUntil: Date | null = null;

  for (const record of records) {
    if (isRecordExpired(record, nowMs)) continue;

    if (record.attempts > maxAttemptsSeen) {
      maxAttemptsSeen = record.attempts;
    }
    if (record.lockedUntil && record.lockedUntil.getTime() > nowMs) {
      if (!latestLockedUntil || record.lockedUntil.getTime() > latestLockedUntil.getTime()) {
        latestLockedUntil = record.lockedUntil;
      }
    }
  }

  const locked = latestLockedUntil !== null;
  const retryAfterSeconds = locked
    ? Math.max(1, Math.ceil((latestLockedUntil!.getTime() - nowMs) / 1000))
    : 0;

  return {
    attempts: maxAttemptsSeen,
    maxAttempts: MAX_LOGIN_ATTEMPTS,
    captchaThreshold: CAPTCHA_AFTER_ATTEMPTS,
    remainingBeforeCaptcha: Math.max(0, CAPTCHA_AFTER_ATTEMPTS - maxAttemptsSeen),
    remainingBeforeLockout: Math.max(0, MAX_LOGIN_ATTEMPTS - maxAttemptsSeen),
    requiresCaptcha: !locked && maxAttemptsSeen >= CAPTCHA_AFTER_ATTEMPTS,
    locked,
    lockedUntil: latestLockedUntil,
    retryAfterSeconds,
  };
}

export async function getLoginSecurityStatus(
  ip: string,
  identifier?: string,
  options: { store?: LoginAttemptStore; now?: Date } = {}
): Promise<LoginSecurityStatus> {
  const store = options.store ?? pgAttemptStore;
  const nowMs = (options.now ?? new Date()).getTime();
  const keys = buildKeys(ip, identifier);
  const records = await store.get(keys);

  const expiredKeys = records
    .filter((record) => isRecordExpired(record, nowMs))
    .map((record) => record.key);
  if (expiredKeys.length > 0) {
    await store.delete(expiredKeys);
  }

  return computeStatusFromRecords(records, nowMs);
}

export async function recordFailedLoginAttempt(
  ip: string,
  identifier?: string,
  options: { store?: LoginAttemptStore; now?: Date } = {}
): Promise<LoginSecurityStatus> {
  const store = options.store ?? pgAttemptStore;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const keys = buildKeys(ip, identifier);
  const existing = await store.get(keys);
  const existingByKey = new Map(existing.map((record) => [record.key, record]));
  const updatedRecords: AttemptRecord[] = [];

  for (const key of keys) {
    const prev = existingByKey.get(key);
    const expired = !prev || isRecordExpired(prev, nowMs);
    const nextAttempts = expired ? 1 : prev.attempts + 1;
    const lockedUntil =
      nextAttempts >= MAX_LOGIN_ATTEMPTS
        ? new Date(nowMs + LOCKOUT_DURATION_MS)
        : prev && !expired
          ? prev.lockedUntil
          : null;

    const nextRecord: AttemptRecord = {
      key,
      attempts: nextAttempts,
      firstAttemptAt: expired ? now : prev.firstAttemptAt,
      lastAttemptAt: now,
      lockedUntil,
    };

    await store.upsert(nextRecord);
    updatedRecords.push(nextRecord);
  }

  return computeStatusFromRecords(updatedRecords, nowMs);
}

export async function clearLoginAttempts(
  ip: string,
  identifier?: string,
  options: { store?: LoginAttemptStore } = {}
): Promise<void> {
  const store = options.store ?? pgAttemptStore;
  const keys = buildKeys(ip, identifier);
  await store.delete(keys);
}

export function formatRemainingTime(seconds: number): string {
  const safeSeconds = Math.max(1, Math.ceil(seconds));
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  if (mins === 0) {
    return `${secs} segundo${secs === 1 ? '' : 's'}`;
  }
  if (secs === 0) {
    return `${mins} minuto${mins === 1 ? '' : 's'}`;
  }
  return `${mins} min ${secs} s`;
}
