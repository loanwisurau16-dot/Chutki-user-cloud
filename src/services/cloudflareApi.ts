const DEFAULT_API_BASE = "https://chutki-api.nurhussainpramanik15.workers.dev";
const TOKEN_KEY = "chutki_cloudflare_jwt_v1";
const USER_KEY = "chutki_cloudflare_user_v1";

export interface CloudflareUser {
  id: string;
  uid: string;
  email: string;
  name: string;
  role: "customer" | "rider" | "store" | "admin";
}

export interface CustomerBootstrap {
  success: true;
  user: CloudflareUser;
  profile: Record<string, unknown>;
  stores: Record<string, Record<string, unknown>>;
  menus: Record<string, Record<string, Record<string, unknown>>>;
  orders: Record<string, Record<string, unknown>>;
  walletTransactions: Record<string, Record<string, unknown>>;
  settings: Record<string, unknown>;
  deliveryPartners?: Record<string, Record<string, unknown>>;
  feedbacks?: Record<string, Record<string, unknown>>;
}

export class CloudflareApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.code = code;
  }
}

const apiBase = (): string =>
  String(import.meta.env.VITE_CLOUDFLARE_API_BASE_URL || DEFAULT_API_BASE).replace(/\/+$/, "");

export const cloudflareSession = {
  getToken(): string {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
  },
  getUser(): CloudflareUser | null {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) as CloudflareUser : null;
    } catch { return null; }
  },
  set(token: string, user: CloudflareUser): void {
    if (!token || user.role !== "customer") throw new Error("A customer JWT session is required.");
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  },
  clear(): void {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    } catch { /* storage may be unavailable */ }
  },
};

export async function cloudflareRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const token = cloudflareSession.getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);

  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, { ...options, headers });
  } catch {
    throw new CloudflareApiError("Cloudflare API se connection nahi ho paya. Network check karein.", 0);
  }
  const payload = await response.json().catch(() => ({})) as {
    success?: boolean;
    message?: string;
    error?: string;
    code?: string;
  };
  if (!response.ok || payload.success === false) {
    if (response.status === 401) cloudflareSession.clear();
    throw new CloudflareApiError(payload.message || payload.error || `Request failed (${response.status})`, response.status, payload.code);
  }
  return payload as T;
}

export async function customerLogin(email: string, password: string) {
  const result = await cloudflareRequest<{
    success: true;
    token: string;
    user: CloudflareUser;
    expiresIn: number;
  }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  if (result.user?.role !== "customer" || !result.token) {
    throw new CloudflareApiError("Ye account Customer role ka nahi hai.", 403);
  }
  // Login API compatibility: older Worker responses returned id but omitted uid.
  const normalizedUser = { ...result.user, uid: result.user.uid || result.user.id };
  cloudflareSession.set(result.token, normalizedUser);
  return { ...result, user: normalizedUser };
}

export async function customerRegister(input: {
  name: string;
  email: string;
  password: string;
  phone: string;
  address: string;
  lat?: number | null;
  lng?: number | null;
  locationLink?: string;
  referralCode?: string;
}) {
  const result = await cloudflareRequest<{
    success: true;
    requiresEmailVerification?: boolean;
    verificationEmailSent?: boolean;
    email?: string;
    message?: string;
    token?: string;
    user?: CloudflareUser;
    expiresIn?: number;
  }>("/api/auth/register", {
    method: "POST",
    body: JSON.stringify(input),
  });

  // Production Worker creates the account first, then requires a 6-digit code.
  // Keep compatibility with older token-first registration responses.
  if (result.token && result.user?.role === "customer") {
    const normalizedUser = { ...result.user, uid: result.user.uid || result.user.id };
    cloudflareSession.set(result.token, normalizedUser);
    return { ...result, user: normalizedUser, requiresEmailVerification: false };
  }
  if (!result.requiresEmailVerification) {
    throw new CloudflareApiError(result.message || "Customer registration response was incomplete.", 500);
  }
  return result;
}

export async function resendCustomerVerification(email: string) {
  return cloudflareRequest<{ success: true; message: string }>("/api/auth/resend-verification", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export async function verifyCustomerEmail(email: string, code: string) {
  const result = await cloudflareRequest<{
    success: true;
    token: string;
    user: CloudflareUser;
    expiresIn: number;
  }>("/api/auth/verify-email", {
    method: "POST",
    body: JSON.stringify({ email, code }),
  });
  if (!result.token || result.user?.role !== "customer") {
    throw new CloudflareApiError("Email verification did not return a valid customer session.", 500);
  }
  const normalizedUser = { ...result.user, uid: result.user.uid || result.user.id };
  cloudflareSession.set(result.token, normalizedUser);
  return normalizedUser;
}

export async function requestCustomerPasswordReset(email: string) {
  return cloudflareRequest<{ success: true; message: string }>("/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export async function resetCustomerPassword(email: string, code: string, newPassword: string) {
  const result = await cloudflareRequest<{ success: true; message: string }>("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ email, code, newPassword }),
  });
  cloudflareSession.clear();
  return result;
}

export const getCustomerBootstrap = () =>
  cloudflareRequest<CustomerBootstrap>("/api/customer/bootstrap");

export const updateCustomerProfile = (patch: Record<string, unknown>) =>
  cloudflareRequest<{ success: true; profile: Record<string, unknown> }>("/api/customer/profile", {
    method: "PUT",
    body: JSON.stringify(patch),
  });

export const logoutCustomer = (): void => cloudflareSession.clear();

export const customerAction = (action: string, payload: Record<string, unknown> = {}) =>
  cloudflareRequest<{ success: true; [key: string]: unknown }>("/api/customer/action", {
    method: "POST",
    body: JSON.stringify({ action, ...payload }),
  });
