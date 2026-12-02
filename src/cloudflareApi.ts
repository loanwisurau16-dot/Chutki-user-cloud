/**
 * Chutki Customer — Cloudflare Worker API client.
 *
 * This module is transport-only. It deliberately does not invent customer
 * endpoint paths or authentication flows. Feature services should call it
 * only after their Worker route contract has been verified.
 */

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiRequestOptions {
  method?: ApiMethod;
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface ApiErrorPayload {
  success?: boolean;
  ok?: boolean;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

const DEFAULT_API_BASE = 'https://chutki-api.nurhussainpramanik15.workers.dev';
const TOKEN_KEY = 'chutki_customer_jwt';

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

export const CLOUDFLARE_API_BASE = normalizeBaseUrl(
  import.meta.env.VITE_CLOUDFLARE_API_BASE_URL || DEFAULT_API_BASE
);

export function getCustomerToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage.getItem(TOKEN_KEY);
}

export function setCustomerToken(token: string): void {
  if (!token.trim()) throw new Error('A non-empty customer token is required.');
  if (typeof window === 'undefined') throw new Error('Customer sessions require a browser context.');
  window.sessionStorage.setItem(TOKEN_KEY, token);
}

export function clearCustomerToken(): void {
  if (typeof window !== 'undefined') window.sessionStorage.removeItem(TOKEN_KEY);
}

export async function cloudflareRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('API path must be an absolute path on the configured Worker.');
  }

  const method = options.method || 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers || {}),
  };

  const token = options.token === undefined ? getCustomerToken() : options.token;
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${CLOUDFLARE_API_BASE}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal ? { signal: options.signal } : {}),
    cache: 'no-store',
  });

  const payload = await response.json().catch(() => null) as ApiErrorPayload | null;
  const explicitlyFailed = payload?.success === false || payload?.ok === false;

  if (!response.ok || explicitlyFailed) {
    if (response.status === 401) clearCustomerToken();
    const message = payload?.message || payload?.error ||
      `Cloudflare API request failed (${response.status}).`;
    throw new Error(message);
  }

  if (payload === null) {
    throw new Error('Cloudflare API returned an empty or invalid JSON response.');
  }

  return payload as T;
}
