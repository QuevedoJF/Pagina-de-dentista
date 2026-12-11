import bcrypt from 'bcryptjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const SALT_ROUNDS = 12;
// Hash bcrypt válido (12 rondas) usado cuando el usuario no existe para igualar el tiempo de respuesta.
const DUMMY_BCRYPT_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKxGhu6S3N8g0dI8N1xW1d3q8V7e2K9p1L5yK';

export interface SessionUser {
  id: number;
  nombre: string;
  email: string;
  rol: 'admin' | 'user';
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw: string | null | undefined): string {
  return (raw || '').trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return email.length <= 255 && EMAIL_REGEX.test(email);
}

export function sanitizeNextPath(next: string | null | undefined, fallback = '/'): string {
  if (!next || typeof next !== 'string') return fallback;
  const trimmed = next.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }
  return trimmed;
}

function oldHashPassword(password: string): string {
  let hash = 0;
  const str = password + 'clinica-salt-2024';
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).padStart(8, '0') + str.length.toString(16);
}

function isOldHashFormat(hashed: string): boolean {
  return /^[a-f0-9]{8}/.test(hashed) && hashed.length > 8;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export async function verifyPassword(password: string, hashed: string): Promise<boolean> {
  if (isOldHashFormat(hashed)) {
    return oldHashPassword(password) === hashed;
  }
  return bcrypt.compare(password, hashed);
}

export async function verifyPasswordConstantTime(password: string, hashed: string | null | undefined): Promise<boolean> {
  if (!hashed) {
    await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
    return false;
  }
  return verifyPassword(password, hashed);
}

export function needsRehash(hashed: string): boolean {
  return isOldHashFormat(hashed);
}

const SESSION_MAX_AGE_S = 60 * 60 * 24; // 24 horas

// Clave para firmar la cookie de sesión. Usa SESSION_SECRET si está definida;
// si no, deriva una clave del secreto de la base de datos (que solo existe en el servidor).
// Como último recurso (desarrollo local sin .env) usa una clave aleatoria por proceso.
const SESSION_SECRET: string = (() => {
  const metaEnv = (import.meta as { env?: Record<string, any> }).env;
  const explicit = process.env.SESSION_SECRET || metaEnv?.SESSION_SECRET;
  if (explicit) return explicit;
  const dbSecret = process.env.PG_PASSWORD || metaEnv?.PG_PASSWORD;
  if (dbSecret) return createHmac('sha256', 'clinica-session-v1').update(dbSecret).digest('hex');
  console.warn('SESSION_SECRET no definida: las sesiones se reiniciarán al reiniciar el servidor.');
  return randomBytes(32).toString('hex');
})();

export function deriveAppSecret(purpose: string): string {
  return createHmac('sha256', SESSION_SECRET).update(purpose).digest('hex');
}

function sign(data: string): string {
  return createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
}

export const sessionCookieOptions = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: Boolean((import.meta as { env?: Record<string, any> }).env?.PROD),
  maxAge: SESSION_MAX_AGE_S,
};

export async function getSession(context: { cookies: any }): Promise<SessionUser | null> {
  const sessionCookie: string | undefined = context.cookies.get('session')?.value;
  if (!sessionCookie) return null;

  try {
    const [payload, signature] = sessionCookie.split('.');
    if (!payload || !signature) return null;

    const expected = Buffer.from(sign(payload));
    const received = Buffer.from(signature);
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;

    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.exp !== 'number' || data.exp < Date.now() / 1000) return null;
    if (typeof data.id !== 'number' || !data.nombre || (data.rol !== 'admin' && data.rol !== 'user')) return null;

    return { id: data.id, nombre: data.nombre, email: typeof data.email === 'string' ? data.email : '', rol: data.rol };
  } catch {
    return null;
  }
}

// Genera una cookie firmada (HMAC-SHA256): si alguien la modifica, deja de ser válida.
export function createSessionCookie(user: SessionUser): string {
  const payload = Buffer.from(JSON.stringify({
    id: user.id,
    nombre: user.nombre,
    email: normalizeEmail(user.email),
    rol: user.rol,
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_S,
  })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function requireAuth(user: SessionUser | null): Response | null {
  if (!user) {
    return new Response(null, { status: 302, headers: { Location: '/login' } });
  }
  return null;
}

export function requireAdmin(user: SessionUser | null): Response | null {
  if (!user || user.rol !== 'admin') {
    return new Response(null, { status: 302, headers: { Location: '/login' } });
  }
  return null;
}