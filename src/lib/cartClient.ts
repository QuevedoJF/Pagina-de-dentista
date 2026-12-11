export interface GuestCartItem {
  serviceId: number;
  cantidad: number;
}

export interface CartItemView {
  serviceId: number;
  titulo: string;
  categoria: string;
  imagenUrl: string | null;
  precioUnitario: number;
  cantidad: number;
  subtotal: number;
}

export interface CartState {
  authenticated: boolean;
  items: CartItemView[];
  totalItems: number;
  total: number;
}

const STORAGE_KEY = 'clinica_dental_cart_v1';

export function isUserAuthenticated(): boolean {
  return document.body?.dataset?.authenticated === 'true';
}

export function readGuestCart(): GuestCartItem[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => ({
        serviceId: Math.floor(Number(item?.serviceId)),
        cantidad: Math.min(99, Math.max(1, Math.floor(Number(item?.cantidad) || 1))),
      }))
      .filter((item) => Number.isFinite(item.serviceId) && item.serviceId > 0);
  } catch {
    return [];
  }
}

export function writeGuestCart(items: GuestCartItem[]): void {
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    }
  } catch {
    // Ignorar errores de almacenamiento privado
  }
}

export function clearGuestCartStorage(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

export function updateCartBadges(count: number): void {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  document.querySelectorAll<HTMLElement>('[data-cart-count]').forEach((badge) => {
    badge.textContent = String(safeCount);
    if (safeCount > 0) {
      badge.classList.remove('hidden');
      badge.classList.add('inline-flex');
    } else {
      badge.classList.add('hidden');
      badge.classList.remove('inline-flex');
    }
  });
  window.dispatchEvent(new CustomEvent('cart:updated', { detail: { totalItems: safeCount } }));
}

export async function syncAndLoadCart(options: { hydrateGuest?: boolean } = {}): Promise<CartState> {
  const authed = isUserAuthenticated();
  const guestItems = readGuestCart();

  if (authed) {
    let data: CartState;
    if (guestItems.length > 0) {
      const res = await fetch('/api/cart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'merge', items: guestItems }),
      });
      if (!res.ok) throw new Error('No se pudo sincronizar el carrito.');
      data = await res.json();
      clearGuestCartStorage();
    } else {
      const res = await fetch('/api/cart', { cache: 'no-store' });
      if (!res.ok) throw new Error('No se pudo cargar el carrito.');
      data = await res.json();
    }
    updateCartBadges(data.totalItems);
    return data;
  }

  const localTotalItems = guestItems.reduce((sum, item) => sum + item.cantidad, 0);
  updateCartBadges(localTotalItems);

  if (!options.hydrateGuest || guestItems.length === 0) {
    return { authenticated: false, items: [], totalItems: localTotalItems, total: 0 };
  }

  const res = await fetch('/api/cart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'hydrate', items: guestItems }),
  });
  if (!res.ok) throw new Error('No se pudieron cargar los detalles del carrito.');
  const hydrated: CartState = await res.json();

  // Mantiene en localStorage solo los servicios activos reales
  writeGuestCart(hydrated.items.map((item) => ({ serviceId: item.serviceId, cantidad: item.cantidad })));
  updateCartBadges(hydrated.totalItems);
  return hydrated;
}

export async function addServiceToCart(serviceId: number, cantidad = 1): Promise<number> {
  const cleanId = Math.floor(Number(serviceId));
  const cleanQty = Math.min(99, Math.max(1, Math.floor(Number(cantidad) || 1)));

  if (isUserAuthenticated()) {
    const res = await fetch('/api/cart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', serviceId: cleanId, cantidad: cleanQty }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'No se pudo agregar al carrito.');
    }
    const data: CartState = await res.json();
    updateCartBadges(data.totalItems);
    return data.totalItems;
  }

  const current = readGuestCart();
  const existing = current.find((i) => i.serviceId === cleanId);
  if (existing) {
    existing.cantidad = Math.min(99, existing.cantidad + cleanQty);
  } else {
    current.push({ serviceId: cleanId, cantidad: cleanQty });
  }
  writeGuestCart(current);
  const totalItems = current.reduce((sum, i) => sum + i.cantidad, 0);
  updateCartBadges(totalItems);
  return totalItems;
}

export async function updateCartItemQuantity(serviceId: number, cantidad: number): Promise<CartState> {
  const cleanId = Math.floor(Number(serviceId));
  const cleanQty = Math.min(99, Math.max(0, Math.floor(Number(cantidad) || 0)));

  if (isUserAuthenticated()) {
    const res = await fetch('/api/cart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'update', serviceId: cleanId, cantidad: cleanQty }),
    });
    if (!res.ok) throw new Error('No se pudo actualizar la cantidad.');
    const data: CartState = await res.json();
    updateCartBadges(data.totalItems);
    return data;
  }

  let current = readGuestCart();
  if (cleanQty <= 0) {
    current = current.filter((i) => i.serviceId !== cleanId);
  } else {
    const existing = current.find((i) => i.serviceId === cleanId);
    if (existing) existing.cantidad = cleanQty;
    else current.push({ serviceId: cleanId, cantidad: cleanQty });
  }
  writeGuestCart(current);
  return syncAndLoadCart({ hydrateGuest: true });
}

export async function removeCartItem(serviceId: number): Promise<CartState> {
  return updateCartItemQuantity(serviceId, 0);
}

export async function clearAllCart(): Promise<CartState> {
  if (isUserAuthenticated()) {
    const res = await fetch('/api/cart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'clear' }),
    });
    if (!res.ok) throw new Error('No se pudo vaciar el carrito.');
    const data: CartState = await res.json();
    updateCartBadges(0);
    return data;
  }

  clearGuestCartStorage();
  updateCartBadges(0);
  return { authenticated: false, items: [], totalItems: 0, total: 0 };
}

export function formatCurrency(amount: number): string {
  return `$${Number(amount || 0).toLocaleString('es-MX', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
