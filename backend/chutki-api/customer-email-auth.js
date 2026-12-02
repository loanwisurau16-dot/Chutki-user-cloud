const enc = new TextEncoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function digest(value) {
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

async function sendEmail(env, to, subject, html) {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM) {
    throw new Error("Email provider is not configured");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ from: env.RESEND_FROM, to: [to], subject, html })
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Email provider rejected the message (${response.status}): ${detail.slice(0, 300)}`);
  }
  return response.json();
}

async function issueToken(env, user, purpose) {
  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND created_at >= datetime('now','-15 minutes')"
  ).bind(user.id, purpose).first();
  if (Number(recent?.n || 0) >= 3) {
    return { limited: true };
  }

  const raw = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await digest(raw);
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + (purpose === "VERIFY_EMAIL" ? 24 : 1) * 60 * 60 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE customer_auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND purpose=? AND used_at IS NULL").bind(user.id, purpose),
    env.DB.prepare("INSERT INTO customer_auth_tokens(id,user_id,purpose,token_hash,expires_at) VALUES(?,?,?,?,?)").bind(id, user.id, purpose, tokenHash, expiresAt)
  ]);

  const base = String(env.CUSTOMER_APP_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("CUSTOMER_APP_URL is not configured");
  const url = new URL(base);
  if (purpose === "VERIFY_EMAIL") url.searchParams.set("emailVerificationToken", raw);
  else url.searchParams.set("passwordResetToken", raw);
  const isVerify = purpose === "VERIFY_EMAIL";
  const subject = isVerify ? "Verify your Chutki email" : "Reset your Chutki password";
  const action = isVerify ? "Verify email" : "Reset password";
  const expiry = isVerify ? "24 hours" : "1 hour";
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1f2933"><h2>${action}</h2><p>Hello ${String(user.name || "Customer").replace(/[&<>"]/g, "")},</p><p>Use the button below to ${isVerify ? "verify your email address" : "set a new password"}.</p><p><a href="${url.toString()}" style="display:inline-block;background:#2e9e4f;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">${action}</a></p><p>This link expires in ${expiry}. If you did not request this, ignore this email.</p></body></html>`;
  await sendEmail(env, user.email, subject, html);
  return { sent: true };
}

export async function sendCustomerVerificationEmail(env, user) {
  return issueToken(env, user, "VERIFY_EMAIL");
}

async function createPasswordResetSupportTicket(env, user) {
  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM customer_feedback WHERE customer_id=? AND subject='Password reset request' AND created_at >= datetime('now','-15 minutes')"
  ).bind(user.id).first();
  if (Number(recent?.n || 0) < 3) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE customer_auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND purpose='RESET_PASSWORD' AND used_at IS NULL"
      ).bind(user.id),
      env.DB.prepare(
        "INSERT INTO customer_feedback(id,customer_id,subject,message,status) VALUES(?,?,?,?,?)"
      ).bind(
        crypto.randomUUID(),
        user.id,
        "Password reset request",
        "Customer requested a password reset. Automated email delivery is unavailable; Admin must verify the customer and assist manually.",
        "OPEN"
      )
    ]);
  }
  return json({
    success: true,
    message: "If a customer account exists, your password reset request has been sent to Admin support."
  });
}

export async function handleCustomerEmailAuth(request, env) {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/api/auth/customer/resend-verification") {
    try {
      const body = await request.json().catch(() => ({}));
      const email = String(body.email || "").trim().toLowerCase();
      const user = email ? await env.DB.prepare(
        "SELECT id,name,email FROM users WHERE lower(email)=? AND role='customer' AND status='active' AND email_verification_required=1 LIMIT 1"
      ).bind(email).first() : null;
      if (user) {
        const result = await issueToken(env, user, "VERIFY_EMAIL");
        if (result.limited) return json({ success: true, message: "If verification is pending, a new email will be sent shortly." });
      }
      return json({ success: true, message: "If verification is pending, a new email will be sent shortly." });
    } catch {
      return json({ success: false, message: "Could not send verification email. Check email provider configuration." }, 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/auth/customer/verify-email") {
    try {
      const body = await request.json();
      const token = String(body.token || "");
      if (token.length < 32 || token.length > 200) return json({ success: false, message: "Invalid or expired verification link." }, 400);
      const hash = await digest(token);
      const row = await env.DB.prepare(
        "SELECT t.id,t.user_id FROM customer_auth_tokens t INNER JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.purpose='VERIFY_EMAIL' AND t.used_at IS NULL AND datetime(t.expires_at)>CURRENT_TIMESTAMP AND u.role='customer' AND u.status='active' LIMIT 1"
      ).bind(hash).first();
      if (!row) return json({ success: false, message: "Invalid or expired verification link." }, 400);
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET email_verified_at=CURRENT_TIMESTAMP,email_verification_required=0 WHERE id=? AND role='customer'").bind(row.user_id),
        env.DB.prepare("UPDATE customer_auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND purpose='VERIFY_EMAIL' AND used_at IS NULL").bind(row.user_id)
      ]);
      return json({ success: true, message: "Email verified. You can now sign in." });
    } catch {
      return json({ success: false, message: "Email verification failed." }, 500);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/auth/forgot-password") {
    try {
      const body = await request.json();
      const email = String(body.email || "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json({ success: false, message: "Enter a valid email address." }, 400);
      const matching = await env.DB.prepare("SELECT id,name,email,role FROM users WHERE lower(email)=? AND status='active' LIMIT 1").bind(email).first();
      if (matching?.role === "rider") return null; // Preserve the existing Rider-to-Admin support workflow.
      const user = matching?.role === "customer" ? matching : null;
      if (!user) {
        return json({ success: true, message: "If a customer account exists, a reset link will be sent." });
      }
      if (!env.RESEND_API_KEY || !env.RESEND_FROM || !env.CUSTOMER_APP_URL) {
        return createPasswordResetSupportTicket(env, user);
      }
      try {
        const result = await issueToken(env, user, "RESET_PASSWORD");
        if (result.limited) return json({ success: true, message: "If a customer account exists, a reset link will be sent." });
        return json({ success: true, message: "If a customer account exists, a reset link will be sent." });
      } catch {
        return createPasswordResetSupportTicket(env, user);
      }
    } catch {
      return json({ success: false, message: "Could not process the password reset request." }, 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/api/auth/customer/reset-password") {
    try {
      const body = await request.json();
      const token = String(body.token || "");
      const password = String(body.password || "");
      if (token.length < 32 || token.length > 200 || password.length < 10 || password.length > 128) {
        return json({ success: false, message: "A valid reset link and password of at least 10 characters are required." }, 400);
      }
      const hash = await digest(token);
      const row = await env.DB.prepare(
        "SELECT t.id,t.user_id FROM customer_auth_tokens t INNER JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.purpose='RESET_PASSWORD' AND t.used_at IS NULL AND datetime(t.expires_at)>CURRENT_TIMESTAMP AND u.role='customer' AND u.status='active' LIMIT 1"
      ).bind(hash).first();
      if (!row) return json({ success: false, message: "Invalid or expired password reset link." }, 400);
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
      const saltText = b64url(salt);
      const hashText = b64url(new Uint8Array(bits));
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET password_hash=?,token_version=COALESCE(token_version,0)+1 WHERE id=? AND role='customer'").bind(saltText + ":" + hashText, row.user_id),
        env.DB.prepare("UPDATE customer_auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE user_id=? AND purpose='RESET_PASSWORD' AND used_at IS NULL").bind(row.user_id)
      ]);
      return json({ success: true, message: "Password updated. Sign in again." });
    } catch {
      return json({ success: false, message: "Could not reset password." }, 500);
    }
  }
  return null;
}
