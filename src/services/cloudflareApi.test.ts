import test from "node:test";
import assert from "node:assert/strict";
import { cloudflareRequest, cloudflareSession, CloudflareApiError } from "./cloudflareApi";

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, String(value)); }
  removeItem(key: string): void { this.values.delete(key); }
  clear(): void { this.values.clear(); }
}

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

const customer = {
  id: "customer-test-1",
  uid: "customer-test-1",
  email: "customer@example.test",
  name: "Test Customer",
  role: "customer" as const,
};

function saveOldSession() {
  storage.clear();
  cloudflareSession.set("old-token", customer);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("Customer protected API silently refreshes an expired token and retries once", async () => {
  saveOldSession();
  const requests: Array<{ url: string; authorization: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      authorization: headers.get("Authorization") || "",
      method: init?.method || "GET",
    });
    if (url.endsWith("/api/customer/bootstrap") && requests.length === 1) {
      return jsonResponse({ success: false, message: "Expired" }, 401);
    }
    if (url.endsWith("/api/auth/refresh")) {
      return jsonResponse({ success: true, token: "renewed-token" });
    }
    if (url.endsWith("/api/customer/bootstrap")) {
      return jsonResponse({ success: true, user: customer });
    }
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;

  const result = await cloudflareRequest<{ success: boolean }>("/api/customer/bootstrap");
  assert.equal(result.success, true);
  assert.equal(cloudflareSession.getToken(), "renewed-token");
  assert.equal(requests.length, 3);
  assert.equal(requests[0].authorization, "Bearer old-token");
  assert.equal(requests[1].url.endsWith("/api/auth/refresh"), true);
  assert.equal(requests[1].authorization, "Bearer old-token");
  assert.equal(requests[2].authorization, "Bearer renewed-token");
});

test("Temporary refresh failures preserve the saved Customer session", async () => {
  saveOldSession();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/customer/bootstrap")) {
      return jsonResponse({ success: false, message: "Expired" }, 401);
    }
    if (url.endsWith("/api/auth/refresh")) {
      return jsonResponse({ success: false, message: "Worker unavailable" }, 503);
    }
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;

  await assert.rejects(
    () => cloudflareRequest("/api/customer/bootstrap"),
    (error: unknown) => error instanceof CloudflareApiError && error.status === 503,
  );
  assert.equal(cloudflareSession.getToken(), "old-token");
  assert.equal(cloudflareSession.getUser()?.uid, customer.uid);
});

test("A failed public login does not refresh or erase an existing Customer session", async () => {
  saveOldSession();
  const requests: Array<{ url: string; authorization: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") || "" });
    return jsonResponse({ success: false, message: "Invalid credentials" }, 401);
  }) as typeof fetch;

  await assert.rejects(
    () => cloudflareRequest("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "wrong@example.test", password: "wrong" }),
    }),
    (error: unknown) => error instanceof CloudflareApiError && error.status === 401,
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.endsWith("/api/auth/login"), true);
  assert.equal(requests[0].authorization, "", "Public login must not send the previous session JWT");
  assert.equal(cloudflareSession.getToken(), "old-token");
});

test("A definitively rejected refresh clears only the still-current Customer session", async () => {
  saveOldSession();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/customer/bootstrap")) {
      return jsonResponse({ success: false, message: "Expired" }, 401);
    }
    if (url.endsWith("/api/auth/refresh")) {
      return jsonResponse({ success: false, code: "TOKEN_REVOKED", message: "Revoked" }, 401);
    }
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;

  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const events: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { dispatchEvent: (event: Event) => { events.push(event.type); return true; } },
  });
  try {
    await assert.rejects(() => cloudflareRequest("/api/customer/bootstrap"));
    assert.equal(cloudflareSession.getToken(), "");
    assert.equal(cloudflareSession.getUser(), null);
    assert.deepEqual(events, ["chutki-customer-session-expired"]);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete (globalThis as typeof globalThis & { window?: unknown }).window;
  }
});
