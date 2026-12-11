import pool from './db';

export type AuditSeverity = 'info' | 'warn' | 'error' | 'alert';

export interface AuditEventInput {
  eventType: string;
  severity?: AuditSeverity;
  userId?: number | null;
  userEmail?: string | null;
  ip?: string | null;
  path?: string | null;
  details?: Record<string, unknown>;
}

export interface AuditLogRow {
  id: number;
  event_type: string;
  severity: AuditSeverity;
  user_id: number | null;
  user_email: string | null;
  ip: string | null;
  path: string | null;
  details: Record<string, unknown> | null;
  created_at: Date;
}

const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const recentAlertSent = new Map<string, number>();

let auditTableReadyPromise: Promise<void> | null = null;

async function ensureAuditTable(): Promise<void> {
  if (!auditTableReadyPromise) {
    auditTableReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS audit_logs (
          id SERIAL PRIMARY KEY,
          event_type VARCHAR(80) NOT NULL,
          severity VARCHAR(20) NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'error', 'alert')),
          user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          user_email VARCHAR(255),
          ip VARCHAR(64),
          path VARCHAR(255),
          details JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_audit_logs_severity ON audit_logs(severity);
      `);
    })().catch((err) => {
      auditTableReadyPromise = null;
      throw err;
    });
  }
  return auditTableReadyPromise;
}

async function dispatchSecurityAlert(event: AuditEventInput): Promise<void> {
  const metaEnv = (import.meta as { env?: Record<string, any> }).env;
  const alertEmail = process.env.ALERT_EMAIL || metaEnv?.ALERT_EMAIL;
  const resendApiKey = process.env.RESEND_API_KEY || metaEnv?.RESEND_API_KEY;
  const fromEmail = process.env.ALERT_FROM_EMAIL || metaEnv?.ALERT_FROM_EMAIL || 'alertas@clinica-dental.lux';
  const webhookUrl = process.env.ALERT_WEBHOOK_URL || metaEnv?.ALERT_WEBHOOK_URL;

  const dedupeKey = `${event.eventType}:${event.ip || 'unknown'}`;
  const now = Date.now();
  const lastSent = recentAlertSent.get(dedupeKey) || 0;
  if (now - lastSent < ALERT_COOLDOWN_MS) return;
  recentAlertSent.set(dedupeKey, now);

  const summary = `[ALERTA SEGURIDAD] ${event.eventType} | IP: ${event.ip || 'N/A'} | Usuario: ${event.userEmail || 'anónimo'} | Ruta: ${event.path || 'N/A'}`;
  console.warn(summary, event.details || {});

  if (alertEmail && resendApiKey) {
    try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [alertEmail],
          subject: `Alerta de seguridad: ${event.eventType}`,
          text: `${summary}\n\nFecha: ${new Date().toISOString()}\nDetalles:\n${JSON.stringify(event.details || {}, null, 2)}`,
        }),
      });
    } catch (err) {
      console.error('No se pudo enviar alerta de correo vía Resend:', err);
    }
  }

  if (webhookUrl && webhookUrl.startsWith('https://')) {
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: summary,
          eventType: event.eventType,
          severity: event.severity || 'alert',
          ip: event.ip,
          userEmail: event.userEmail,
          path: event.path,
          details: event.details || {},
          timestamp: new Date().toISOString(),
        }),
      });
    } catch (err) {
      console.error('No se pudo enviar alerta vía webhook:', err);
    }
  }
}

export async function logAuditEvent(event: AuditEventInput): Promise<void> {
  const severity: AuditSeverity = event.severity || 'info';
  const safePath = (event.path || '').slice(0, 255) || null;
  const safeIp = (event.ip || '').slice(0, 64) || null;
  const safeEmail = (event.userEmail || '').slice(0, 255) || null;

  const logPayload = {
    ts: new Date().toISOString(),
    event: event.eventType,
    severity,
    userId: event.userId ?? null,
    userEmail: safeEmail,
    ip: safeIp,
    path: safePath,
    details: event.details || null,
  };

  if (severity === 'error' || severity === 'alert') {
    console.error('[AUDIT]', JSON.stringify(logPayload));
  } else if (severity === 'warn') {
    console.warn('[AUDIT]', JSON.stringify(logPayload));
  } else {
    console.info('[AUDIT]', JSON.stringify(logPayload));
  }

  try {
    await ensureAuditTable();
    await pool.query(
      `INSERT INTO audit_logs (event_type, severity, user_id, user_email, ip, path, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        event.eventType.slice(0, 80),
        severity,
        event.userId ?? null,
        safeEmail,
        safeIp,
        safePath,
        event.details ? JSON.stringify(event.details) : null,
      ]
    );
  } catch (err) {
    console.error('Error guardando evento en audit_logs:', err);
  }

  if (severity === 'alert') {
    await dispatchSecurityAlert(event);
  }
}

export async function getRecentAuditLogs(limit = 60): Promise<AuditLogRow[]> {
  await ensureAuditTable();
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
  const res = await pool.query<AuditLogRow>(
    `SELECT id, event_type, severity, user_id, user_email, ip, path, details, created_at
     FROM audit_logs
     ORDER BY created_at DESC
     LIMIT $1`,
    [safeLimit]
  );
  return res.rows;
}
