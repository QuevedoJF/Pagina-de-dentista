import type { APIRoute } from 'astro';
import { getSession } from '../../../lib/auth';
import { logAuditEvent } from '../../../lib/auditLog';
import { getClientIp } from '../../../lib/loginSecurity';
import { AppError, getPublicErrorMessage } from '../../../lib/sanitize';
import {
  createOrderFromUserCart,
  getUserOrders,
  mergeGuestCart,
  type GuestCartInputItem,
} from '../../../lib/commerce';

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

export const GET: APIRoute = async ({ cookies }) => {
  try {
    const session = await getSession({ cookies });
    if (!session) {
      return new Response(
        JSON.stringify({ error: 'Autenticación requerida.', loginUrl: '/login?next=/mis-pedidos' }),
        { status: 401, headers: jsonHeaders }
      );
    }

    const orders = await getUserOrders(session.id);
    return new Response(JSON.stringify({ orders }), { status: 200, headers: jsonHeaders });
  } catch (err) {
    console.error('Error en GET /api/orders:', err);
    return new Response(
      JSON.stringify({ error: 'No se pudo cargar tu historial de pedidos.' }),
      { status: 500, headers: jsonHeaders }
    );
  }
};

export const POST: APIRoute = async ({ request, cookies, clientAddress }) => {
  const ip = getClientIp(request, clientAddress);
  try {
    const session = await getSession({ cookies });
    if (!session) {
      return new Response(
        JSON.stringify({
          error: 'Debes iniciar sesión para confirmar tu pedido.',
          loginUrl: '/login?next=/carrito',
        }),
        { status: 401, headers: jsonHeaders }
      );
    }

    const body = await request.json().catch(() => ({}));
    const guestItems: GuestCartInputItem[] = Array.isArray(body?.guestItems) ? body.guestItems : [];

    // Si aún quedaba algún ítem pendiente en localStorage antes de sincronizar, lo fusionamos primero
    if (guestItems.length > 0) {
      await mergeGuestCart(session.id, guestItems);
    }

    const order = await createOrderFromUserCart(session.id, {
      telefono: typeof body?.telefono === 'string' ? body.telefono : undefined,
      notas: typeof body?.notas === 'string' ? body.notas : undefined,
    });

    await logAuditEvent({
      eventType: 'order_created',
      severity: 'info',
      userId: session.id,
      userEmail: session.email,
      ip,
      path: '/api/orders',
      details: { orderId: order.id, total: order.total, itemsCount: order.items.length },
    });

    return new Response(JSON.stringify({ order }), { status: 201, headers: jsonHeaders });
  } catch (err: unknown) {
    const status = err instanceof AppError ? err.status : 500;
    if (!(err instanceof AppError)) {
      await logAuditEvent({
        eventType: 'api_orders_error',
        severity: 'error',
        ip,
        path: '/api/orders',
        details: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    return new Response(
      JSON.stringify({ error: getPublicErrorMessage(err, 'No se pudo procesar tu pedido. Intenta de nuevo.') }),
      { status, headers: jsonHeaders }
    );
  }
};
