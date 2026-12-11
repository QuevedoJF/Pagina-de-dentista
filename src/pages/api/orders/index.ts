import type { APIRoute } from 'astro';
import { getSession } from '../../../lib/auth';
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

export const POST: APIRoute = async ({ request, cookies }) => {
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

    return new Response(JSON.stringify({ order }), { status: 201, headers: jsonHeaders });
  } catch (err: any) {
    console.error('Error en POST /api/orders:', err);
    return new Response(
      JSON.stringify({ error: err?.message || 'No se pudo procesar tu pedido.' }),
      { status: 400, headers: jsonHeaders }
    );
  }
};
