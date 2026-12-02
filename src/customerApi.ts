import {
  CLOUDFLARE_API_BASE,
  clearCustomerToken,
  cloudflareRequest,
  getCustomerToken,
  setCustomerToken,
} from './cloudflareApi';

export interface CustomerUser {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: 'customer';
}

export interface CustomerProfile {
  address: string;
  location_link: string;
  latitude?: number | null;
  longitude?: number | null;
  referral_code?: string;
  referred_by?: string;
}

export interface CatalogStore {
  id: string;
  name: string;
  address: string;
  latitude?: number | null;
  longitude?: number | null;
  phone?: string;
  cuisine?: string;
  hours?: string;
  image_url?: string;
  location_link?: string;
  is_open: number;
}

export interface CatalogProduct {
  id: string;
  store_id: string;
  name: string;
  description?: string;
  price_paise: number;
  mrp_paise?: number;
  discount_percent?: number;
  stock: number;
  image_key?: string;
  category?: string;
  store_name?: string;
}

interface AuthResponse {
  success: boolean;
  token: string;
  expiresIn?: number;
  user: { id: string; name: string; email: string; role: string };
}

export async function customerLogin(email: string, password: string): Promise<CustomerUser> {
  const result = await cloudflareRequest<AuthResponse>('/api/auth/login', {
    method: 'POST',
    token: null,
    body: { email: email.trim().toLowerCase(), password },
  });
  if (!result.token || result.user?.role !== 'customer') {
    clearCustomerToken();
    throw new Error('This account does not have Customer access.');
  }
  setCustomerToken(result.token);
  return { ...result.user, role: 'customer' };
}

export async function customerRegister(input: {
  name: string;
  email: string;
  phone: string;
  password: string;
  address: string;
  location_link?: string;
  latitude?: number | null;
  longitude?: number | null;
}): Promise<CustomerUser> {
  const result = await cloudflareRequest<{
    success: boolean;
    token: string;
    user: CustomerUser;
    emailVerificationRequired: false;
    message: string;
  }>('/api/auth/register', {
    method: 'POST',
    token: null,
    body: {
      name: input.name.trim(),
      email: input.email.trim().toLowerCase(),
      phone: input.phone.replace(/\D/g, '').slice(-10),
      password: input.password,
      address: input.address.trim(),
      location_link: input.location_link || '',
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
    },
  });

  if (!result.token || result.user?.role !== 'customer') {
    clearCustomerToken();
    throw new Error('Customer registration did not return a valid session.');
  }
  setCustomerToken(result.token);
  return result.user;
}

export async function getCustomerSession(): Promise<CustomerUser | null> {
  if (!getCustomerToken()) return null;
  try {
    const result = await cloudflareRequest<{ success: boolean; user: CustomerUser }>('/api/auth/me');
    if (result.user?.role !== 'customer') {
      clearCustomerToken();
      return null;
    }
    return result.user;
  } catch {
    clearCustomerToken();
    return null;
  }
}

export function customerLogout(): void {
  clearCustomerToken();
}

export async function getCustomerCatalog(): Promise<{ stores: CatalogStore[]; products: CatalogProduct[] }> {
  return cloudflareRequest('/api/catalog', { token: null });
}

export async function getCustomerProfile(): Promise<{ user: CustomerUser; profile: CustomerProfile | null }> {
  return cloudflareRequest('/api/customer/profile');
}

export async function updateCustomerProfile(profile: {
  name: string;
  phone: string;
  address: string;
  location_link?: string;
  latitude?: number | null;
  longitude?: number | null;
}): Promise<void> {
  await cloudflareRequest('/api/customer/profile', { method: 'PUT', body: profile });
}

export async function getCustomerOrders(): Promise<{ orders: Array<Record<string, unknown>> }> {
  return cloudflareRequest('/api/orders');
}

export interface CustomerCheckoutResult {
  success: boolean;
  checkout_id: string;
  delivery_otp: string;
  delivery_otp_expires_at: string;
  total_paise: number;
  cashback_paise: number;
  payment_method: string;
  payment_status: string;
  orders: Array<Record<string, unknown>>;
  note?: string;
}

export async function createCustomerOrder(input: {
  idempotency_key: string;
  payment_method: 'COD' | 'UPI' | 'WALLET';
  expected_total_paise: number;
  address: string;
  phone: string;
  delivery_latitude?: number | null;
  delivery_longitude?: number | null;
  location_link?: string;
  delivery_slot: string;
  rider_tip: number;
  coupon_code: string;
  utr?: string;
  items: Array<{ store_id: string; product_id: string; quantity: number }>;
}): Promise<CustomerCheckoutResult> {
  return cloudflareRequest<CustomerCheckoutResult>('/api/orders', { method: 'POST', body: input });
}

export async function getCustomerWallet(): Promise<{
  balance_paise: number;
  transactions: Array<Record<string, unknown>>;
  requests: Array<Record<string, unknown>>;
}> {
  return cloudflareRequest('/api/customer/wallet');
}

export async function createWalletRequest(input: {
  type: 'DEPOSIT' | 'WITHDRAWAL';
  amount_paise: number;
  utr?: string;
  payout_upi_id?: string;
}): Promise<{ requestId: string; status: string }> {
  return cloudflareRequest('/api/customer/wallet/requests', { method: 'POST', body: input });
}

export async function getCustomerFavorites(): Promise<{ favorites: Array<Record<string, unknown>> }> {
  return cloudflareRequest('/api/customer/favorites');
}

export async function addCustomerFavorite(product_id: string): Promise<void> {
  await cloudflareRequest('/api/customer/favorites', { method: 'POST', body: { product_id } });
}

export async function removeCustomerFavorite(product_id: string): Promise<void> {
  await cloudflareRequest('/api/customer/favorites', { method: 'DELETE', body: { product_id } });
}

export async function getCustomerRefunds(): Promise<{ refunds: Array<Record<string, unknown>> }> {
  return cloudflareRequest('/api/customer/refunds');
}

export async function requestCustomerRefund(order_id: string, reason: string): Promise<{ refundId: string; status: string }> {
  return cloudflareRequest('/api/customer/refunds', { method: 'POST', body: { order_id, reason } });
}

export async function submitCustomerFeedback(subject: string, message: string): Promise<{ feedbackId: string }> {
  return cloudflareRequest('/api/customer/feedback', { method: 'POST', body: { subject, message } });
}


export async function getCustomerAssignedRiders(): Promise<{ riders: Record<string, Record<string, unknown>> }> {
  return cloudflareRequest('/api/customer/assigned-riders');
}

export async function getCustomerSavedStores(): Promise<{ stores: Array<Record<string, unknown>> }> {
  return cloudflareRequest('/api/customer/saved-stores');
}

export async function addCustomerSavedStore(store_id: string): Promise<void> {
  await cloudflareRequest('/api/customer/saved-stores', { method: 'POST', body: { store_id } });
}

export async function removeCustomerSavedStore(store_id: string): Promise<void> {
  await cloudflareRequest('/api/customer/saved-stores', { method: 'DELETE', body: { store_id } });
}

export async function getCustomerAccountDeletion(): Promise<{ request: { requested_at: string; scheduled_for: string; cancelled_at: string | null } | null }> {
  return cloudflareRequest('/api/customer/account-deletion');
}

export async function scheduleCustomerAccountDeletion(): Promise<{ scheduled_for: string }> {
  return cloudflareRequest('/api/customer/account-deletion', { method: 'POST', body: {} });
}

export async function cancelCustomerAccountDeletion(): Promise<void> {
  await cloudflareRequest('/api/customer/account-deletion', { method: 'DELETE', body: {} });
}



export async function activateCustomerMembership(amount_paise: number, validity_days: number): Promise<{ expires_at: string }> {
  return cloudflareRequest('/api/customer/membership/activate', { method: 'POST', body: { amount_paise, validity_days } });
}

export async function addCustomerRiderTip(order_id: string, amount_paise: number, pay_via: 'WALLET' | 'DOORSTEP'): Promise<void> {
  await cloudflareRequest('/api/customer/rider-tip', { method: 'POST', body: { order_id, amount_paise, pay_via } });
}

export async function cancelCustomerOrders(order_ids: string[], reason: string): Promise<void> {
  await cloudflareRequest('/api/orders/cancel', { method: 'POST', body: { order_ids, reason } });
}


export { CLOUDFLARE_API_BASE };


export async function requestCustomerVerification(email: string): Promise<{ message: string }> {
  return cloudflareRequest<{ message: string }>('/api/auth/customer/resend-verification', {
    method: 'POST',
    token: null,
    body: { email: email.trim().toLowerCase() },
  });
}

export async function verifyCustomerEmail(token: string): Promise<{ message: string }> {
  return cloudflareRequest<{ message: string }>('/api/auth/customer/verify-email', {
    method: 'POST',
    token: null,
    body: { token },
  });
}

export async function requestCustomerPasswordReset(email: string): Promise<{ message: string }> {
  return cloudflareRequest<{ message: string }>('/api/auth/forgot-password', {
    method: 'POST',
    token: null,
    body: { email: email.trim().toLowerCase() },
  });
}

export async function resetCustomerPassword(token: string, password: string): Promise<{ message: string }> {
  return cloudflareRequest<{ message: string }>('/api/auth/customer/reset-password', {
    method: 'POST',
    token: null,
    body: { token, password },
  });
}


export async function customerGoogleLogin(idToken: string): Promise<CustomerUser> {
  const result = await cloudflareRequest<AuthResponse>('/api/auth/google', {
    method: 'POST',
    token: null,
    body: { idToken },
  });
  if (!result.token || result.user?.role !== 'customer') {
    throw new Error('Google account does not have Customer access.');
  }
  setCustomerToken(result.token);
  return { ...result.user, role: 'customer' };
}


export async function getCustomerFeedbacks(): Promise<{ feedback: Array<Record<string, unknown>> }> {
  return cloudflareRequest('/api/customer/feedback');
}


export async function getCustomerPublicSettings(): Promise<{ settings: Record<string, unknown> }> {
  return cloudflareRequest('/api/public-settings', { token: null });
}

export async function rateCustomerRider(order_id: string, rating: number, comment: string): Promise<void> {
  await cloudflareRequest('/api/orders/rider-rating', { method: 'POST', body: { order_id, rating, comment } });
}
