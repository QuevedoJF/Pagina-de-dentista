import pool from './db';
import { AppError, cleanPhone, cleanText } from './sanitize';

export type OrderStatus = 'pendiente' | 'confirmado' | 'completado' | 'cancelado';

export const VALID_ORDER_STATUSES: readonly OrderStatus[] = [
  'pendiente',
  'confirmado',
  'completado',
  'cancelado',
];

export interface CartItemView {
  serviceId: number;
  titulo: string;
  categoria: string;
  imagenUrl: string | null;
  precioUnitario: number;
  cantidad: number;
  subtotal: number;
}

export interface CartSummary {
  items: CartItemView[];
  totalItems: number;
  total: number;
}

export interface OrderItemRecord {
  id: number;
  orderId: number;
  productId: number | null;
  tituloProducto: string;
  cantidad: number;
  precioUnitario: number;
  subtotal: number;
}

export interface OrderRecord {
  id: number;
  userId: number;
  usuarioNombre?: string;
  usuarioEmail?: string;
  total: number;
  estado: OrderStatus;
  telefonoContacto: string | null;
  notas: string | null;
  fechaCreacion: string;
  items: OrderItemRecord[];
}

export interface GuestCartInputItem {
  serviceId: number;
  cantidad: number;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampQuantity(qty: unknown): number {
  const n = Math.floor(Number(qty));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(99, n);
}

let commerceReadyPromise: Promise<void> | null = null;

export async function ensureCommerceTables(): Promise<void> {
  if (!commerceReadyPromise) {
    commerceReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS cart_items (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          service_id INTEGER NOT NULL REFERENCES services_costs(id) ON DELETE CASCADE,
          cantidad INTEGER NOT NULL CHECK (cantidad > 0 AND cantidad <= 99),
          fecha_actualizacion TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (user_id, service_id)
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS orders (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          total NUMERIC(10,2) NOT NULL CHECK (total >= 0),
          estado VARCHAR(30) NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'confirmado', 'completado', 'cancelado')),
          telefono_contacto VARCHAR(40),
          notas TEXT,
          fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS order_items (
          id SERIAL PRIMARY KEY,
          order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
          product_id INTEGER REFERENCES services_costs(id) ON DELETE SET NULL,
          titulo_producto VARCHAR(200) NOT NULL,
          cantidad INTEGER NOT NULL CHECK (cantidad > 0),
          precio_unitario NUMERIC(10,2) NOT NULL CHECK (precio_unitario >= 0)
        );
      `);
    })().catch((err) => {
      commerceReadyPromise = null;
      throw err;
    });
  }
  return commerceReadyPromise;
}

function summarizeCart(items: CartItemView[]): CartSummary {
  const totalItems = items.reduce((sum, item) => sum + item.cantidad, 0);
  const total = roundMoney(items.reduce((sum, item) => sum + item.subtotal, 0));
  return { items, totalItems, total };
}

export async function getUserCart(userId: number): Promise<CartSummary> {
  await ensureCommerceTables();
  const res = await pool.query<{
    service_id: number;
    titulo: string;
    categoria: string | null;
    imagen_url: string | null;
    precio: string | number;
    cantidad: number;
  }>(
    `SELECT c.service_id, s.titulo, s.categoria, s.imagen_url, s.precio, c.cantidad
     FROM cart_items c
     INNER JOIN services_costs s ON s.id = c.service_id
     WHERE c.user_id = $1 AND s.activo = true
     ORDER BY c.id ASC`,
    [userId]
  );

  const items: CartItemView[] = res.rows.map((row) => {
    const precioUnitario = roundMoney(Number(row.precio) || 0);
    const cantidad = Number(row.cantidad) || 1;
    return {
      serviceId: row.service_id,
      titulo: row.titulo,
      categoria: row.categoria || 'General',
      imagenUrl: row.imagen_url,
      precioUnitario,
      cantidad,
      subtotal: roundMoney(precioUnitario * cantidad),
    };
  });

  return summarizeCart(items);
}

export async function hydrateGuestCart(guestItems: GuestCartInputItem[]): Promise<CartSummary> {
  const qtyByService = new Map<number, number>();
  for (const raw of guestItems) {
    const id = Math.floor(Number(raw?.serviceId));
    const qty = clampQuantity(raw?.cantidad);
    if (Number.isFinite(id) && id > 0 && qty > 0) {
      qtyByService.set(id, Math.min(99, (qtyByService.get(id) || 0) + qty));
    }
  }

  const ids = Array.from(qtyByService.keys());
  if (ids.length === 0) return summarizeCart([]);

  const res = await pool.query<{
    id: number;
    titulo: string;
    categoria: string | null;
    imagen_url: string | null;
    precio: string | number;
  }>(
    `SELECT id, titulo, categoria, imagen_url, precio
     FROM services_costs
     WHERE id = ANY($1::int[]) AND activo = true
     ORDER BY orden ASC, id ASC`,
    [ids]
  );

  const items: CartItemView[] = res.rows.map((row) => {
    const precioUnitario = roundMoney(Number(row.precio) || 0);
    const cantidad = qtyByService.get(row.id) || 1;
    return {
      serviceId: row.id,
      titulo: row.titulo,
      categoria: row.categoria || 'General',
      imagenUrl: row.imagen_url,
      precioUnitario,
      cantidad,
      subtotal: roundMoney(precioUnitario * cantidad),
    };
  });

  return summarizeCart(items);
}

async function serviceExistsAndActive(serviceId: number): Promise<boolean> {
  const check = await pool.query('SELECT 1 FROM services_costs WHERE id = $1 AND activo = true LIMIT 1', [serviceId]);
  return check.rows.length > 0;
}

export async function addCartItem(userId: number, serviceId: number, delta = 1): Promise<CartSummary> {
  await ensureCommerceTables();
  const cleanId = Math.floor(Number(serviceId));
  const cleanDelta = clampQuantity(delta);
  if (!Number.isFinite(cleanId) || cleanId <= 0 || cleanDelta <= 0) {
    throw new AppError('Servicio o cantidad inválida.', 400);
  }
  if (!(await serviceExistsAndActive(cleanId))) {
    throw new AppError('El servicio seleccionado no está disponible.', 404);
  }

  await pool.query(
    `INSERT INTO cart_items (user_id, service_id, cantidad, fecha_actualizacion)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id, service_id) DO UPDATE SET
       cantidad = LEAST(99, cart_items.cantidad + EXCLUDED.cantidad),
       fecha_actualizacion = NOW()`,
    [userId, cleanId, cleanDelta]
  );

  return getUserCart(userId);
}

export async function setCartItemQuantity(userId: number, serviceId: number, cantidad: number): Promise<CartSummary> {
  await ensureCommerceTables();
  const cleanId = Math.floor(Number(serviceId));
  const cleanQty = clampQuantity(cantidad);
  if (!Number.isFinite(cleanId) || cleanId <= 0) {
    throw new AppError('Servicio inválido.', 400);
  }

  if (cleanQty <= 0) {
    await pool.query('DELETE FROM cart_items WHERE user_id = $1 AND service_id = $2', [userId, cleanId]);
    return getUserCart(userId);
  }

  if (!(await serviceExistsAndActive(cleanId))) {
    throw new AppError('El servicio seleccionado no está disponible.', 404);
  }

  await pool.query(
    `INSERT INTO cart_items (user_id, service_id, cantidad, fecha_actualizacion)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id, service_id) DO UPDATE SET
       cantidad = EXCLUDED.cantidad,
       fecha_actualizacion = NOW()`,
    [userId, cleanId, cleanQty]
  );

  return getUserCart(userId);
}

export async function removeCartItem(userId: number, serviceId: number): Promise<CartSummary> {
  await ensureCommerceTables();
  const cleanId = Math.floor(Number(serviceId));
  if (Number.isFinite(cleanId) && cleanId > 0) {
    await pool.query('DELETE FROM cart_items WHERE user_id = $1 AND service_id = $2', [userId, cleanId]);
  }
  return getUserCart(userId);
}

export async function clearUserCart(userId: number): Promise<CartSummary> {
  await ensureCommerceTables();
  await pool.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
  return summarizeCart([]);
}

export async function mergeGuestCart(userId: number, guestItems: GuestCartInputItem[]): Promise<CartSummary> {
  await ensureCommerceTables();
  const validItems: GuestCartInputItem[] = [];
  for (const item of guestItems) {
    const serviceId = Math.floor(Number(item?.serviceId));
    const cantidad = clampQuantity(item?.cantidad);
    if (Number.isFinite(serviceId) && serviceId > 0 && cantidad > 0) {
      validItems.push({ serviceId, cantidad });
    }
  }

  if (validItems.length > 0) {
    const ids = validItems.map((i) => i.serviceId);
    const activeRes = await pool.query<{ id: number }>(
      'SELECT id FROM services_costs WHERE id = ANY($1::int[]) AND activo = true',
      [ids]
    );
    const activeIds = new Set(activeRes.rows.map((r) => r.id));

    for (const item of validItems) {
      if (!activeIds.has(item.serviceId)) continue;
      await pool.query(
        `INSERT INTO cart_items (user_id, service_id, cantidad, fecha_actualizacion)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id, service_id) DO UPDATE SET
           cantidad = LEAST(99, cart_items.cantidad + EXCLUDED.cantidad),
           fecha_actualizacion = NOW()`,
        [userId, item.serviceId, item.cantidad]
      );
    }
  }

  return getUserCart(userId);
}

export async function createOrderFromUserCart(
  userId: number,
  options: { telefono?: string; notas?: string } = {}
): Promise<OrderRecord> {
  await ensureCommerceTables();
  const telefono = cleanPhone(options.telefono, 40) || null;
  const notas = cleanText(options.notas, 1000) || null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const cartRes = await client.query<{
      service_id: number;
      titulo: string;
      precio: string | number;
      cantidad: number;
    }>(
      `SELECT c.service_id, s.titulo, s.precio, c.cantidad
       FROM cart_items c
       INNER JOIN services_costs s ON s.id = c.service_id
       WHERE c.user_id = $1 AND s.activo = true
       ORDER BY c.id ASC`,
      [userId]
    );

    if (cartRes.rows.length === 0) {
      await client.query('ROLLBACK');
      throw new AppError('Tu carrito está vacío. Agrega al menos un servicio antes de confirmar.', 400);
    }

    const lineItems = cartRes.rows.map((row) => {
      const precioUnitario = roundMoney(Number(row.precio) || 0);
      const cantidad = Number(row.cantidad) || 1;
      return {
        productId: row.service_id,
        tituloProducto: row.titulo,
        cantidad,
        precioUnitario,
        subtotal: roundMoney(precioUnitario * cantidad),
      };
    });

    const total = roundMoney(lineItems.reduce((sum, item) => sum + item.subtotal, 0));

    const orderRes = await client.query<{
      id: number;
      user_id: number;
      total: string | number;
      estado: OrderStatus;
      telefono_contacto: string | null;
      notas: string | null;
      fecha_creacion: Date;
    }>(
      `INSERT INTO orders (user_id, total, estado, telefono_contacto, notas)
       VALUES ($1, $2, 'pendiente', $3, $4)
       RETURNING id, user_id, total, estado, telefono_contacto, notas, fecha_creacion`,
      [userId, total, telefono, notas]
    );

    const orderRow = orderRes.rows[0];
    const savedItems: OrderItemRecord[] = [];

    for (const item of lineItems) {
      const itemRes = await client.query<{ id: number }>(
        `INSERT INTO order_items (order_id, product_id, titulo_producto, cantidad, precio_unitario)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [orderRow.id, item.productId, item.tituloProducto, item.cantidad, item.precioUnitario]
      );
      savedItems.push({
        id: itemRes.rows[0].id,
        orderId: orderRow.id,
        productId: item.productId,
        tituloProducto: item.tituloProducto,
        cantidad: item.cantidad,
        precioUnitario: item.precioUnitario,
        subtotal: item.subtotal,
      });
    }

    await client.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
    await client.query('COMMIT');

    return {
      id: orderRow.id,
      userId: orderRow.user_id,
      total: roundMoney(Number(orderRow.total)),
      estado: orderRow.estado,
      telefonoContacto: orderRow.telefono_contacto,
      notas: orderRow.notas,
      fechaCreacion: new Date(orderRow.fecha_creacion).toISOString(),
      items: savedItems,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function attachOrderItems(orderRows: Array<{
  id: number;
  user_id: number;
  usuario_nombre?: string;
  usuario_email?: string;
  total: string | number;
  estado: OrderStatus;
  telefono_contacto: string | null;
  notas: string | null;
  fecha_creacion: Date;
}>): Promise<OrderRecord[]> {
  if (orderRows.length === 0) return [];
  const orderIds = orderRows.map((o) => o.id);

  const itemsRes = await pool.query<{
    id: number;
    order_id: number;
    product_id: number | null;
    titulo_producto: string;
    cantidad: number;
    precio_unitario: string | number;
  }>(
    `SELECT id, order_id, product_id, titulo_producto, cantidad, precio_unitario
     FROM order_items
     WHERE order_id = ANY($1::int[])
     ORDER BY id ASC`,
    [orderIds]
  );

  const itemsByOrder = new Map<number, OrderItemRecord[]>();
  for (const row of itemsRes.rows) {
    const precioUnitario = roundMoney(Number(row.precio_unitario) || 0);
    const cantidad = Number(row.cantidad) || 1;
    const list = itemsByOrder.get(row.order_id) || [];
    list.push({
      id: row.id,
      orderId: row.order_id,
      productId: row.product_id,
      tituloProducto: row.titulo_producto,
      cantidad,
      precioUnitario,
      subtotal: roundMoney(precioUnitario * cantidad),
    });
    itemsByOrder.set(row.order_id, list);
  }

  return orderRows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    usuarioNombre: row.usuario_nombre,
    usuarioEmail: row.usuario_email,
    total: roundMoney(Number(row.total) || 0),
    estado: row.estado,
    telefonoContacto: row.telefono_contacto,
    notas: row.notas,
    fechaCreacion: new Date(row.fecha_creacion).toISOString(),
    items: itemsByOrder.get(row.id) || [],
  }));
}

export async function getUserOrders(userId: number): Promise<OrderRecord[]> {
  await ensureCommerceTables();
  const res = await pool.query(
    `SELECT id, user_id, total, estado, telefono_contacto, notas, fecha_creacion
     FROM orders
     WHERE user_id = $1
     ORDER BY fecha_creacion DESC`,
    [userId]
  );
  return attachOrderItems(res.rows);
}

export async function getAllOrders(): Promise<OrderRecord[]> {
  await ensureCommerceTables();
  const res = await pool.query(
    `SELECT o.id, o.user_id, u.nombre AS usuario_nombre, u.email AS usuario_email,
            o.total, o.estado, o.telefono_contacto, o.notas, o.fecha_creacion
     FROM orders o
     INNER JOIN users u ON u.id = o.user_id
     ORDER BY o.fecha_creacion DESC`
  );
  return attachOrderItems(res.rows);
}

export async function updateOrderStatus(orderId: number, estado: OrderStatus): Promise<void> {
  await ensureCommerceTables();
  if (!VALID_ORDER_STATUSES.includes(estado)) {
    throw new AppError('Estado de pedido inválido.', 400);
  }
  await pool.query('UPDATE orders SET estado = $1 WHERE id = $2', [estado, orderId]);
}
