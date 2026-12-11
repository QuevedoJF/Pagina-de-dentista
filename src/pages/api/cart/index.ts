import type { APIRoute } from 'astro';
import { getSession } from '../../../lib/auth';
import {
  addCartItem,
  clearUserCart,
  getUserCart,
  hydrateGuestCart,
  mergeGuestCart,
  removeCartItem,
  setCartItemQuantity,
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
        JSON.stringify({ authenticated: false, items: [], totalItems: 0, total: 0 }),
        { status: 200, headers: jsonHeaders }
      );
    }

    const cart = await getUserCart(session.id);
    return new Response(
      JSON.stringify({ authenticated: true, ...cart }),
      { status: 200, headers: jsonHeaders }
    );
  } catch (err) {
    console.error('Error en GET /api/cart:', err);
    return new Response(
      JSON.stringify({ error: 'No se pudo obtener el carrito.' }),
      { status: 500, headers: jsonHeaders }
    );
  }
};

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return new Response(JSON.stringify({ error: 'Solicitud inválida.' }), {
        status: 400,
        headers: jsonHeaders,
      });
    }

    const action = String(body.action || '');

    // Hidratación pública de precios reales desde BD para carritos de visitantes (localStorage)
    if (action === 'hydrate') {
      const items: GuestCartInputItem[] = Array.isArray(body.items) ? body.items : [];
      const cart = await hydrateGuestCart(items);
      return new Response(
        JSON.stringify({ authenticated: false, ...cart }),
        { status: 200, headers: jsonHeaders }
      );
    }

    const session = await getSession({ cookies });
    if (!session) {
      return new Response(
        JSON.stringify({ error: 'Debes iniciar sesión para sincronizar el carrito.', authenticated: false }),
        { status: 401, headers: jsonHeaders }
      );
    }

    let cart;
    if (action === 'add') {
      cart = await addCartItem(session.id, Number(body.serviceId), Number(body.cantidad ?? 1));
    } else if (action === 'update') {
      cart = await setCartItemQuantity(session.id, Number(body.serviceId), Number(body.cantidad));
    } else if (action === 'remove') {
      cart = await removeCartItem(session.id, Number(body.serviceId));
    } else if (action === 'clear') {
      cart = await clearUserCart(session.id);
    } else if (action === 'merge') {
      const items: GuestCartInputItem[] = Array.isArray(body.items) ? body.items : [];
      cart = await mergeGuestCart(session.id, items);
    } else {
      return new Response(JSON.stringify({ error: 'Acción de carrito no reconocida.' }), {
        status: 400,
        headers: jsonHeaders,
      });
    }

    return new Response(
      JSON.stringify({ authenticated: true, ...cart }),
      { status: 200, headers: jsonHeaders }
    );
  } catch (err: any) {
    console.error('Error en POST /api/cart:', err);
    return new Response(
      JSON.stringify({ error: err?.message || 'Error al actualizar el carrito.' }),
      { status: 400, headers: jsonHeaders }
    );
  }
};
