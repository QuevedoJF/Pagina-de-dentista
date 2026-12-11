import { defineMiddleware } from 'astro:middleware';
import db from './lib/db';
import { getSession } from './lib/auth';
import { getClientIp } from './lib/loginSecurity';
import { checkApiRateLimit } from './lib/rateLimit';
import { logAuditEvent } from './lib/auditLog';

const USER_PROTECTED_ROUTES = ['/mis-pedidos', '/reviews/new'];

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has('X-Content-Type-Options')) {
    headers.set('X-Content-Type-Options', 'nosniff');
  }
  if (!headers.has('X-Frame-Options')) {
    headers.set('X-Frame-Options', 'SAMEORIGIN');
  }
  if (!headers.has('Referrer-Policy')) {
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const onRequest = defineMiddleware(async (context, next) => {
  const pathname = context.url.pathname;
  const ip = getClientIp(context.request, context.clientAddress);
  const session = await getSession(context);

  // 1. Rate limiting global para todas las rutas /api/* (máx 20 req/min por IP y por usuario)
  if (pathname.startsWith('/api/')) {
    context.locals.config = {};
    const rl = await checkApiRateLimit(ip, session?.id ?? null);

    if (!rl.allowed) {
      await logAuditEvent({
        eventType: 'api_rate_limit_exceeded',
        severity: 'alert',
        userId: session?.id ?? null,
        userEmail: session?.email ?? null,
        ip,
        path: pathname,
        details: { limit: rl.limit, retryAfterSeconds: rl.retryAfterSeconds },
      });

      return withSecurityHeaders(
        new Response(
          JSON.stringify({
            error: `Demasiadas peticiones. Intenta nuevamente en ${rl.retryAfterSeconds} segundos.`,
          }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Retry-After': String(rl.retryAfterSeconds),
              'X-RateLimit-Limit': String(rl.limit),
              'X-RateLimit-Remaining': '0',
            },
          }
        )
      );
    }

    const apiResponse = await next();
    const headers = new Headers(apiResponse.headers);
    headers.set('X-RateLimit-Limit', String(rl.limit));
    headers.set('X-RateLimit-Remaining', String(rl.remaining));
    return withSecurityHeaders(
      new Response(apiResponse.body, {
        status: apiResponse.status,
        statusText: apiResponse.statusText,
        headers,
      })
    );
  }

  // 2. Protección centralizada de rutas de administrador (/admin/* excepto /admin/logout)
  if (pathname.startsWith('/admin') && pathname !== '/admin/logout') {
    if (!session || session.rol !== 'admin') {
      await logAuditEvent({
        eventType: 'unauthorized_admin_access',
        severity: session ? 'alert' : 'warn',
        userId: session?.id ?? null,
        userEmail: session?.email ?? null,
        ip,
        path: pathname,
        details: { rol: session?.rol ?? 'guest' },
      });

      const redirectTarget = session ? '/' : `/login?next=${encodeURIComponent(pathname)}`;
      return withSecurityHeaders(
        new Response(null, { status: 302, headers: { Location: redirectTarget } })
      );
    }
  }

  // 3. Protección centralizada de rutas privadas de usuario autenticado
  if (USER_PROTECTED_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`))) {
    if (!session) {
      return withSecurityHeaders(
        new Response(null, {
          status: 302,
          headers: { Location: `/login?next=${encodeURIComponent(pathname)}` },
        })
      );
    }
  }

  // 4. Cargar configuración global del sitio una sola vez para páginas HTML
  try {
    const siteConfig = await db.query('SELECT clave, valor FROM site_config');
    const config: Record<string, string> = {};
    siteConfig.rows.forEach((row: { clave: string; valor: string }) => {
      config[row.clave] = row.valor || '';
    });
    context.locals.config = config;
  } catch (err) {
    console.error('Middleware error:', err);
    context.locals.config = {};
  }

  const response = await next();
  return withSecurityHeaders(response);
});
