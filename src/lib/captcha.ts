import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import pool from './db';
import { deriveAppSecret } from './auth';

export const CAPTCHA_COOKIE_NAME = 'login_captcha';
export const CAPTCHA_TTL_MS = 5 * 60 * 1000; // 5 minutos
const CAPTCHA_LENGTH = 6;
const CAPTCHA_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CAPTCHA_COLORS = ['#111827', '#78350f', '#0c4a6e', '#1f2937', '#92400e', '#0369a1'];

export interface CaptchaChallenge {
  token: string;
  imageDataUri: string;
  expiresAt: number;
}

export interface CaptchaNonceStore {
  consume(nonce: string, expiresAtMs: number): Promise<boolean>;
}

const memoryNonces = new Map<string, number>();

export function createMemoryNonceStore(backing = new Map<string, number>()): CaptchaNonceStore {
  return {
    async consume(nonce: string, expiresAtMs: number) {
      const now = Date.now();
      for (const [k, exp] of backing.entries()) {
        if (exp <= now) backing.delete(k);
      }
      if (backing.has(nonce)) {
        return false;
      }
      backing.set(nonce, expiresAtMs);
      return true;
    },
  };
}

let nonceTableReadyPromise: Promise<void> | null = null;

async function ensureNonceTable(): Promise<void> {
  if (!nonceTableReadyPromise) {
    nonceTableReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS captcha_used_nonces (
          nonce VARCHAR(64) PRIMARY KEY,
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_captcha_used_nonces_expires
        ON captcha_used_nonces(expires_at);
      `);
    })().catch((err) => {
      nonceTableReadyPromise = null;
      throw err;
    });
  }
  return nonceTableReadyPromise;
}

const pgNonceStore: CaptchaNonceStore = {
  async consume(nonce: string, expiresAtMs: number) {
    try {
      await ensureNonceTable();
      // Limpia nonces vencidos de forma ligera y registra el actual de manera atómica
      await pool.query('DELETE FROM captcha_used_nonces WHERE expires_at <= NOW()');
      const result = await pool.query(
        `INSERT INTO captcha_used_nonces (nonce, expires_at)
         VALUES ($1, $2)
         ON CONFLICT (nonce) DO NOTHING
         RETURNING nonce`,
        [nonce, new Date(expiresAtMs)]
      );
      return result.rowCount === 1;
    } catch (err) {
      console.error('Error registrando nonce de CAPTCHA en PostgreSQL, usando memoria temporal:', err);
      return createMemoryNonceStore(memoryNonces).consume(nonce, expiresAtMs);
    }
  },
};

function getCaptchaSecret(): string {
  return deriveAppSecret('clinica-login-captcha-v1');
}

function signValue(data: string): string {
  return createHmac('sha256', getCaptchaSecret()).update(data).digest('base64url');
}

function hashCaptchaCode(nonce: string, code: string): string {
  return createHmac('sha256', getCaptchaSecret())
    .update(`${nonce}:${code}`)
    .digest('base64url');
}

function generateRandomCode(): string {
  let code = '';
  for (let i = 0; i < CAPTCHA_LENGTH; i++) {
    code += CAPTCHA_ALPHABET[randomInt(0, CAPTCHA_ALPHABET.length)];
  }
  return code;
}

function renderCaptchaSvg(code: string): string {
  const width = 240;
  const height = 76;

  // Líneas curvas de ruido
  const noisePaths: string[] = [];
  for (let i = 0; i < 6; i++) {
    const x1 = randomInt(0, 40);
    const y1 = randomInt(8, height - 8);
    const cx1 = randomInt(50, 120);
    const cy1 = randomInt(0, height);
    const cx2 = randomInt(120, 190);
    const cy2 = randomInt(0, height);
    const x2 = randomInt(width - 40, width);
    const y2 = randomInt(8, height - 8);
    const stroke = i % 2 === 0 ? '#d97706' : '#94a3b8';
    const opacity = (randomInt(20, 45) / 100).toFixed(2);
    noisePaths.push(
      `<path d="M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="1.5" opacity="${opacity}" />`
    );
  }

  // Puntos de ruido
  const dots: string[] = [];
  for (let i = 0; i < 28; i++) {
    const cx = randomInt(6, width - 6);
    const cy = randomInt(6, height - 6);
    const r = (randomInt(8, 22) / 10).toFixed(1);
    const fill = i % 3 === 0 ? '#b45309' : '#64748b';
    const opacity = (randomInt(20, 45) / 100).toFixed(2);
    dots.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" opacity="${opacity}" />`);
  }

  // Caracteres con rotación y desplazamiento ligeros
  const charStep = 33;
  const startX = 28;
  const chars = code.split('').map((char, idx) => {
    const x = startX + idx * charStep + randomInt(-3, 4);
    const y = 48 + randomInt(-7, 8);
    const angle = randomInt(-22, 23);
    const fontSize = randomInt(29, 35);
    const color = CAPTCHA_COLORS[randomInt(0, CAPTCHA_COLORS.length)];
    return `<text x="${x}" y="${y}" fill="${color}" font-family="'Courier New', Consolas, monospace" font-size="${fontSize}" font-weight="700" transform="rotate(${angle} ${x} ${y})">${char}</text>`;
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Código de verificación">`,
    '<defs><linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">',
    '<stop offset="0%" stop-color="#fffbeb" />',
    '<stop offset="55%" stop-color="#f8fafc" />',
    '<stop offset="100%" stop-color="#fef3c7" />',
    '</linearGradient></defs>',
    `<rect width="${width}" height="${height}" rx="10" fill="url(#bg)" />`,
    ...noisePaths,
    ...chars,
    ...dots,
    '</svg>',
  ].join('');
}

export const captchaCookieOptions = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: Boolean((import.meta as { env?: Record<string, any> }).env?.PROD),
  maxAge: Math.floor(CAPTCHA_TTL_MS / 1000),
};

export function createCaptchaChallenge(options: { codeOverride?: string; nowMs?: number } = {}): CaptchaChallenge {
  const code = (options.codeOverride || generateRandomCode()).toUpperCase();
  const nonce = randomBytes(12).toString('hex');
  const expiresAt = (options.nowMs ?? Date.now()) + CAPTCHA_TTL_MS;

  const payload = Buffer.from(
    JSON.stringify({
      n: nonce,
      h: hashCaptchaCode(nonce, code),
      e: expiresAt,
    })
  ).toString('base64url');

  const token = `${payload}.${signValue(payload)}`;
  const svg = renderCaptchaSvg(code);
  const imageDataUri = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;

  return { token, imageDataUri, expiresAt };
}

export interface CaptchaVerificationResult {
  valid: boolean;
  reason?: 'missing' | 'malformed' | 'expired' | 'replayed' | 'mismatch';
}

export async function verifyCaptchaChallenge(
  cookieToken: string | undefined,
  formToken: string | undefined,
  userInput: string | undefined,
  options: { nonceStore?: CaptchaNonceStore; nowMs?: number } = {}
): Promise<CaptchaVerificationResult> {
  const cleanedInput = (userInput || '').replace(/\s+/g, '').toUpperCase();
  if (!cookieToken || !formToken || !cleanedInput) {
    return { valid: false, reason: 'missing' };
  }

  // El token de la cookie HttpOnly y el del formulario deben coincidir exactamente
  const cookieBuf = Buffer.from(cookieToken);
  const formBuf = Buffer.from(formToken);
  if (cookieBuf.length !== formBuf.length || !timingSafeEqual(cookieBuf, formBuf)) {
    return { valid: false, reason: 'malformed' };
  }

  const parts = cookieToken.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'malformed' };
  }
  const [payload, signature] = parts;

  const expectedSig = Buffer.from(signValue(payload));
  const receivedSig = Buffer.from(signature);
  if (expectedSig.length !== receivedSig.length || !timingSafeEqual(expectedSig, receivedSig)) {
    return { valid: false, reason: 'malformed' };
  }

  let data: { n?: unknown; h?: unknown; e?: unknown };
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed' };
  }

  if (typeof data.n !== 'string' || typeof data.h !== 'string' || typeof data.e !== 'number') {
    return { valid: false, reason: 'malformed' };
  }

  const nowMs = options.nowMs ?? Date.now();
  if (data.e < nowMs) {
    return { valid: false, reason: 'expired' };
  }

  // Un solo uso estricto: consume el nonce antes de aceptar el resultado
  const nonceStore = options.nonceStore ?? pgNonceStore;
  const fresh = await nonceStore.consume(data.n, data.e);
  if (!fresh) {
    return { valid: false, reason: 'replayed' };
  }

  const expectedHash = Buffer.from(hashCaptchaCode(data.n, cleanedInput));
  const storedHash = Buffer.from(data.h);
  if (expectedHash.length !== storedHash.length || !timingSafeEqual(expectedHash, storedHash)) {
    return { valid: false, reason: 'mismatch' };
  }

  return { valid: true };
}
