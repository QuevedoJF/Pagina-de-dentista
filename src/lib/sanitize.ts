export class AppError extends Error {
  public readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'AppError';
    this.status = status;
  }
}

export function getPublicErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof AppError) {
    return err.message;
  }
  return fallback;
}

export function cleanText(raw: unknown, maxLength = 500): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, maxLength);
}

export function cleanSingleLine(raw: unknown, maxLength = 200): string {
  return cleanText(raw, maxLength).replace(/\s+/g, ' ');
}

export function cleanPhone(raw: unknown, maxLength = 40): string {
  const text = cleanSingleLine(raw, maxLength);
  return text.replace(/[^0-9+\-()\s.]/g, '').trim().slice(0, maxLength);
}

export function sanitizeUrl(raw: unknown, maxLength = 500): string {
  const value = cleanSingleLine(raw, maxLength);
  if (!value) return '';

  if (value.startsWith('/') && !value.startsWith('//')) {
    return value;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString().slice(0, maxLength);
    }
  } catch {
    return '';
  }

  return '';
}

export function sanitizeHtml(raw: unknown, maxLength = 15000): string {
  const input = cleanText(raw, maxLength);
  if (!input) return '';

  return input
    // Elimina bloques peligrosos completos
    .replace(/<\s*(script|style|iframe|object|embed|form|svg|math)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    // Elimina etiquetas auto-cerradas o sueltas peligrosas
    .replace(/<\s*\/?\s*(script|style|iframe|object|embed|form|input|button|textarea|select|meta|link|base|svg|math)\b[^>]*>/gi, '')
    // Elimina manejadores de eventos inline (onclick, onerror, onload, etc.)
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    // Elimina esquemas peligrosos en href/src/xlink:href
    .replace(/(href|src|action)\s*=\s*(["'])\s*(?:javascript|vbscript|data)\s*:[^"']*\2/gi, '$1="#"')
    .replace(/(href|src|action)\s*=\s*(?:javascript|vbscript|data)\s*:[^\s>]+/gi, '$1="#"');
}

export function parseSafeInt(raw: unknown, fallback = 0, min = 0, max = 999999): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function parseSafePrice(raw: unknown, fallback = 0): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(Math.min(n, 999999.99) * 100) / 100;
}
