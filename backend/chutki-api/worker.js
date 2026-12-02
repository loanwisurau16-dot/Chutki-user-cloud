import { handleCustomerEmailAuth } from "./customer-email-auth.js";

const encoder = new TextEncoder();

function b64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function unb64(value) {
  const s = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(s + "=".repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: 100000,
    hash: "SHA-256"
  }, key, 256);

  return new Uint8Array(bits);
}

async function makeToken(user, secret) {
  const header = b64(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64(encoder.encode(JSON.stringify({
    sub: user.id,
    role: user.role,
    tv: Number(user.token_version || 0),
    exp: Math.floor(Date.now() / 1000) + 7200
  })));

  const input = header + "." + payload;

  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC", key, encoder.encode(input)
  );

  return input + "." + b64(new Uint8Array(signature));
}

async function verifyToken(token, secret) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;

    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false, ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC", key, unb64(parts[2]),
      encoder.encode(parts[0] + "." + parts[1])
    );

    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(unb64(parts[1])));

    if (!payload.sub || !payload.exp ||
        payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

const responseHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders
  });
}
async function getAuthUser(request, env) {
  const auth = request.headers.get("Authorization") || "";

  if (!auth.startsWith("Bearer ")) {
    return { error: response({ success: false, message: "Unauthorized" }, 401) };
  }

  const payload = await verifyToken(auth.slice(7), env.JWT_SECRET);

  if (!payload) {
    return { error: response({ success: false, message: "Invalid token" }, 401) };
  }

  const user = await env.DB.prepare(
    "SELECT id, name, email, phone, role, status, token_version FROM users WHERE id = ?"
  ).bind(payload.sub).first();

  if (!user || user.status !== "active") {
    return { error: response({ success: false, message: "Account inactive" }, 403) };
  }

  // Tokens issued before Phase 10 are treated as version 0. Password resets
  // increment the DB version, immediately invalidating previously issued tokens.
  if (Number(payload.tv || 0) !== Number(user.token_version || 0)) {
    return { error: response({ success: false, code: "TOKEN_REVOKED", message: "Session expired. Please sign in again." }, 401) };
  }

  return { user };
}

function checkRole(user, allowedRoles) {
  if (!allowedRoles.includes(user.role)) {
    return response({ success: false, message: "Forbidden: insufficient role" }, 403);
  }
  return null;
}

// Rider operational access requires explicit Admin approval.
async function checkRiderOperationalAccess(user, env) {
  const profile = await env.DB.prepare(
    "SELECT approved, suspended FROM rider_profiles WHERE rider_id = ? LIMIT 1"
  ).bind(user.id).first();

  if (!profile) {
    return response({ success: false, code: "RIDER_PROFILE_MISSING", message: "Rider profile not found. Contact Admin." }, 403);
  }
  if (Number(profile.suspended) === 1) {
    return response({ success: false, code: "RIDER_SUSPENDED", message: "Rider account is suspended. Contact Admin." }, 403);
  }
  if (Number(profile.approved) !== 1) {
    return response({ success: false, code: "RIDER_NOT_APPROVED", message: "Rider account is awaiting Admin approval." }, 403);
  }
  return null;
}
export default {
  async fetch(request, env) {
    // Compatibility adapter for the original Kotlin Rider app payload naming.
    const incoming = new URL(request.url);
    const aliases = {
      "/api/rider/duty": "/api/rider/status",
      "/api/rider/kyc": "/api/rider/kyc",
      "/api/rider/agreements/accept": "/api/rider/agreements/accept",
      "/api/payouts": "/api/rider/payouts",
      "/api/settlements": "/api/rider/cod-settlements",
      "/api/orders/accept": "/api/rider/accept-orders",
      "/api/orders/pass": "/api/rider/pass-orders",
      "/api/orders/start-transit": "/api/rider/start-transit",
      "/api/orders/complete": "/api/rider/complete-orders"
    };
    if (aliases[incoming.pathname] && request.method !== "GET") {
      const body = await request.clone().json().catch(() => ({}));
      let target = aliases[incoming.pathname];
      if (incoming.pathname === "/api/rider/duty") {
        body.shiftStartedAt = Number(body.shiftStartedAt || 0);
      } else if (incoming.pathname === "/api/payouts") {
        body.amount_paise = Math.round(Number(body.amount || 0) * 100);
        body.rider_note = "Rider payout request";
      } else if (incoming.pathname === "/api/settlements") {
        body.amount_paise = Math.round(Number(body.amount || 0) * 100);
        body.payment_reference = String(body.utr || body.mode || "PHYSICAL-HANDOVER").trim();
        body.rider_note = "Submitted from Rider app";
        if (body.payment_reference === "PHYSICAL_HANDOVER") body.payment_reference = "PHYSICAL-HANDOVER";
      } else if (incoming.pathname === "/api/orders/accept") {
        body.order_ids = body.orderIds || [];
      } else if (incoming.pathname === "/api/orders/pass") {
        body.order_ids = body.orderIds || [];
        body.reason = String(body.reason || "Rider passed trip");
      } else if (incoming.pathname === "/api/orders/start-transit") {
        body.order_ids = body.orderIds || [];
      } else if (incoming.pathname === "/api/orders/complete") {
        body.order_ids = body.orderIds || [];
        body.delivery_proof_photo = body.deliveryProofPhoto || "";
        body.delivered_at = body.deliveredAt || Date.now();
        body.order_earnings = body.orderEarnings || {};
      }
      const targetUrl = new URL(request.url);
      targetUrl.pathname = target;
      request = new Request(targetUrl.toString(), { method: request.method, headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/profile" && request.method === "PUT") {
      const body = await request.clone().json().catch(() => ({}));
      body.upi_id = body.upi_id || body.upiId || "";
      body.vehicle_type = body.vehicle_type || body.vehicle || "";
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "PUT", headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/location" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      body.latitude = body.latitude ?? body.lat;
      body.longitude = body.longitude ?? body.lng;
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/verify-pickup" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      body.order_id = body.order_id || body.orderId;
      body.pickup_code = body.pickup_code || body.pickupCode;
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
    }
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: responseHeaders });
    }

    const customerEmailAuthResponse = await handleCustomerEmailAuth(request, env);
    if (customerEmailAuthResponse) return customerEmailAuthResponse;

    if (url.pathname === "/api/health" && request.method === "GET") {
      return response({
        success: true,
        service: "Chutki API",
        status: "online"
      });
    }

    if (url.pathname === "/api/db-test" && request.method === "GET") {
      try {
        const result = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ).all();

        return response({
          success: true,
          database: "connected",
          tables: result.results
        });
      } catch {
        return response({ success: false, message: "Database error" }, 500);
      }
    }

    // RIDER REGISTRATION: separate role and default Admin approval required.
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      if (body.upiId || body.vehicle || body.agreementAccepted === true) {
        try {
          const name=String(body.name||"").trim().slice(0,100);
          const email=String(body.email||"").trim().toLowerCase();
          const phone=String(body.phone||"").replace(/\D/g,"").slice(-10);
          const password=String(body.password||"");
          const upi=String(body.upiId||"").trim().slice(0,120);
          const vehicle=String(body.vehicle||"").trim().slice(0,80);
          if(!name||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||phone.length!==10||password.length<10||!upi||!vehicle||body.agreementAccepted!==true||body.privacyPolicyAccepted!==true)
            return response({success:false,message:"Name, email, 10-digit phone, password, UPI, vehicle and accepted agreements are required"},400);
          const id=crypto.randomUUID(),salt=crypto.getRandomValues(new Uint8Array(16));
          const hash=await hashPassword(password,salt),stored=b64(salt)+":"+b64(hash);
          const now=new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO users (id,email,password_hash,name,phone,role,status) VALUES (?,?,?,?,?,'rider','active')").bind(id,email,stored,name,phone),
            env.DB.prepare("INSERT INTO rider_profiles (rider_id,vehicle_type,upi_id,approved,online,suspended,kyc_status) VALUES (?,?,?,0,0,0,'pending')").bind(id,vehicle,upi),
            env.DB.prepare("INSERT INTO rider_agreement_acceptances (id,rider_id,agreement_version,agreement_hash,accepted_at) VALUES (?,?,?,?,?)").bind(crypto.randomUUID(),id,String(body.agreementAcceptedVersion||"1.0"),String(body.agreementAcceptedHash||""),now)
          ]);
          const user={id,email,name,role:"rider",token_version:0};
          const token=await makeToken(user,env.JWT_SECRET);
          return response({success:true,token,expiresIn:7200,user:{id,uid:id,email,name,role:"rider",approved:false}},201);
        } catch(error) {
          if(String(error.message||"").toLowerCase().includes("unique")) return response({success:false,message:"Email already registered"},409);
          return response({success:false,message:"Rider registration failed"},500);
        }
      }
    }
    // CUSTOMER REGISTRATION
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      try {
        const body = await request.json();

        const name = String(body.name || "").trim();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const phone = String(body.phone || "").trim();
        const address = String(body.address || "").trim().slice(0, 500);
        const locationLink = String(body.location_link || "").trim().slice(0, 500);
        const latitude = body.latitude == null ? null : Number(body.latitude);
        const longitude = body.longitude == null ? null : Number(body.longitude);

        if (!name || !email || password.length < 10) {
          return response({
            success: false,
            message: "Name, valid email and password of at least 10 characters required"
          }, 400);
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return response({ success: false, message: "Invalid email" }, 400);
        }

        if (name.length > 100 || email.length > 254 || phone.length > 20 || address.length > 500 || locationLink.length > 500) {
          return response({ success: false, message: "Input too long" }, 400);
        }
        if ((latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) ||
            (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))) {
          return response({ success: false, message: "Invalid delivery coordinates" }, 400);
        }

        const id = crypto.randomUUID();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const passwordHash = await hashPassword(password, salt);

        const storedHash = b64(salt) + ":" + b64(passwordHash);

        await env.DB.prepare(`
          INSERT INTO users
          (id, email, password_hash, name, phone, role, status, email_verification_required)
          VALUES (?, ?, ?, ?, ?, 'customer', 'active', 0)
        `).bind(id, email, storedHash, name, phone || null).run();

        await env.DB.prepare(
          "INSERT INTO customer_profiles(customer_id,address,location_link,referral_code,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)"
        ).bind(id, address, locationLink, "GB" + id.replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase()).run();

        const user = { id, email, name, role: "customer", token_version: 0 };
        const token = await makeToken(user, env.JWT_SECRET);
        return response({
          success: true,
          token,
          expiresIn: 7200,
          user: { id, email, name, role: "customer" },
          emailVerificationRequired: false,
          message: "Customer account created successfully."
        }, 201);

      } catch (error) {
        if (error.message && error.message.toLowerCase().includes("unique")) {
          return response({
            success: false,
            message: "Email already registered"
          }, 409);
        }

        return response({
          success: false,
          message: "Registration failed"
        }, 500);
      }
    }

    // CUSTOMER GOOGLE SIGN-IN. The Worker validates Google's signed ID token and audience.
    if (url.pathname === "/api/auth/google" && request.method === "POST") {
      try {
        const body = await request.json();
        const idToken = String(body.idToken || "");
        if (!idToken || idToken.length > 10000 || !env.GOOGLE_CLIENT_ID) {
          return response({ success: false, message: "Google sign-in is not configured." }, 503);
        }
        const googleResponse = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken));
        if (!googleResponse.ok) return response({ success: false, message: "Google sign-in token is invalid or expired." }, 401);
        const claims = await googleResponse.json();
        const issuer = String(claims.iss || "");
        if (claims.aud !== env.GOOGLE_CLIENT_ID ||
            !["accounts.google.com", "https://accounts.google.com"].includes(issuer) ||
            String(claims.email_verified) !== "true" ||
            !claims.sub || !claims.email) {
          return response({ success: false, message: "Google account could not be verified." }, 401);
        }

        const email = String(claims.email).trim().toLowerCase();
        const name = String(claims.name || claims.given_name || email.split("@")[0]).trim().slice(0, 100);
        let user = await env.DB.prepare("SELECT id,email,name,role,status,token_version FROM users WHERE lower(email)=? LIMIT 1").bind(email).first();
        if (user && (user.role !== "customer" || user.status !== "active")) {
          return response({ success: false, message: "This email is already registered for a different Chutki role." }, 403);
        }
        if (!user) {
          const id = crypto.randomUUID();
          const randomSalt = crypto.getRandomValues(new Uint8Array(16));
          const randomPasswordHash = b64(randomSalt) + ":" + b64(crypto.getRandomValues(new Uint8Array(32)));
          await env.DB.batch([
            env.DB.prepare("INSERT INTO users(id,email,password_hash,name,phone,role,status,email_verified_at,email_verification_required) VALUES(?,?,?, ?,NULL,'customer','active',CURRENT_TIMESTAMP,0)").bind(id,email,randomPasswordHash,name),
            env.DB.prepare("INSERT INTO customer_profiles(customer_id,address,location_link,referral_code,updated_at) VALUES(?,'','',?,CURRENT_TIMESTAMP)").bind(id,"GB"+id.replace(/[^A-Za-z0-9]/g,"").slice(0,6).toUpperCase())
          ]);
          user = { id, email, name, role: "customer", status: "active", token_version: 0 };
        } else {
          await env.DB.prepare("UPDATE users SET email_verified_at=COALESCE(email_verified_at,CURRENT_TIMESTAMP),email_verification_required=0 WHERE id=? AND role='customer'").bind(user.id).run();
          await env.DB.prepare("INSERT OR IGNORE INTO customer_profiles(customer_id,address,location_link,referral_code,updated_at) VALUES(?,'','',?,CURRENT_TIMESTAMP)").bind(user.id,"GB"+String(user.id).replace(/[^A-Za-z0-9]/g,"").slice(0,6).toUpperCase()).run();
        }
        const token = await makeToken(user, env.JWT_SECRET);
        return response({ success: true, token, expiresIn: 7200, user: { id: user.id, name: user.name, email: user.email, role: "customer" } });
      } catch {
        return response({ success: false, message: "Google sign-in failed." }, 500);
      }
    }

    // PUBLIC STORE APPLICATION: password is PBKDF2-hashed before it is stored.
if (url.pathname === "/api/store/applications" && request.method === "POST") {
  try {
    const body = await request.json();
    const name = String(body.name || "").trim().slice(0, 150);
    const email = String(body.email || "").trim().toLowerCase();
    const cuisine = String(body.cuisine || "").trim().slice(0, 100);
    const address = String(body.address || "").trim().slice(0, 500);
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const upiId = String(body.upi_id || "").trim().slice(0, 100);
    const password = String(body.password || "");
    const latitude = Number(body.latitude); const longitude = Number(body.longitude);
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 10 || password.length > 128 || !address || !/^[6-9]\d{9}$/.test(phone)) return response({ success:false, message:"Valid store name, email, 10+ character password, address and Indian mobile number required" },400);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return response({ success:false, message:"Valid store GPS coordinates required" },400);
    if (upiId && !/^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,64}$/.test(upiId)) return response({ success:false, message:"Invalid UPI ID" },400);
    const existing = await env.DB.prepare("SELECT id FROM users WHERE lower(email)=? LIMIT 1").bind(email).first();
    if (existing) return response({ success:false, message:"An account already exists for this email. Contact Admin." },409);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = b64(salt) + ":" + b64(await hashPassword(password,salt));
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO store_applications (id,name,email,phone,cuisine,address,upi_id,latitude,longitude,password_hash,status) VALUES (?,?,?,?,?,?,?,?,?,? ,\u0027PENDING\u0027)").bind(id,name,email,phone,cuisine,address,upiId,latitude,longitude,passwordHash).run();
    return response({ success:true, applicationId:id, status:"PENDING", message:"Application submitted. Admin approval is required before Store login." },201);
  } catch (error) { return response({ success:false, message:"Could not submit store application. If already submitted, contact Admin." },500); }
}
// CUSTOMER LOGIN
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json();

        const identifier = String(body.identifier || body.email || "").trim();
        const email = identifier.toLowerCase();
        const digits = identifier.replace(/\D/g, "").slice(-10);
        const isPhoneLogin = !identifier.includes("@") && /^\d{10}$/.test(digits);
        const password = String(body.password || "");

        if (!identifier || !password || password.length > 128) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const user = isPhoneLogin
          ? await env.DB.prepare(`
              SELECT id, email, password_hash, name, role, status, token_version, email_verification_required
              FROM users WHERE phone = ? AND role = 'rider' LIMIT 1
            `).bind(digits).first()
          : await env.DB.prepare(`
              SELECT id, email, password_hash, name, role, status, token_version, email_verification_required
              FROM users WHERE lower(email) = ? LIMIT 1
            `).bind(email).first();

        if (!user || !user.password_hash ||
            user.status !== "active") {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }
        const [saltText, hashText] = user.password_hash.split(":");

        if (!saltText || !hashText) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const calculated = await hashPassword(password, unb64(saltText));
        const stored = unb64(hashText);

        if (calculated.length !== stored.length) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        let difference = 0;
        for (let i = 0; i < calculated.length; i++) {
          difference |= calculated[i] ^ stored[i];
        }

        if (difference !== 0) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const token = await makeToken(user, env.JWT_SECRET);

        return response({
          success: true,
          token,
          expiresIn: 7200,
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role
          }
        });

      } catch {
        return response({ success: false, message: "Login failed" }, 500);
      }
    }

    // RIDER PASSWORD RESET REQUEST: log a support ticket without revealing whether
    // an email exists. Admin verifies the rider offline before resetting credentials.
    if (url.pathname === "/api/auth/forgot-password" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) {
          return response({ success: false, message: "Enter a valid email address." }, 400);
        }
        const rider = await env.DB.prepare(
          "SELECT id, name, phone FROM users WHERE lower(email) = ? AND role = 'rider' LIMIT 1"
        ).bind(email).first();
        if (rider) {
          await env.DB.prepare(`
            INSERT INTO rider_feedback
              (id, rider_id, name, phone, subject, message, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'open', CURRENT_TIMESTAMP)
          `).bind(
            crypto.randomUUID(),
            rider.id,
            rider.name || "Rider",
            rider.phone || "",
            "Password reset request",
            "Rider requested password reset. Verify identity before admin reset."
          ).run();
        }
        return response({
          success: true,
          message: "If a rider account exists, a password reset request has been sent to Admin support."
        });
      } catch (error) {
        return response({ success: false, message: "Could not submit password reset request." }, 500);
      }
    }

    // AUTHENTICATED USER PROFILE
   if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      try {
        await env.DB.prepare(
          "UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?"
        ).bind(authResult.user.id).run();
        return response({ success: true, message: "Session revoked." });
      } catch {
        return response({ success: false, message: "Could not revoke session." }, 500);
      }
    }

    if (url.pathname === "/api/auth/me" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  return response({
    success: true,
    user: authResult.user
  });
}if (url.pathname === "/api/admin/test" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["admin"]);

  if (roleError) {
    return roleError;
  }

  return response({
    success: true,
    message: "Admin access verified",
    role: authResult.user.role
  });
}

// ADMIN: UPDATE RIDER PROFILE AND OPERATIONAL APPROVAL IN D1.
if (url.pathname === "/api/admin/riders/update" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const riderId = String(body.riderId || "").trim();
    if (!riderId || typeof body.approved !== "boolean" ||
        typeof body.suspended !== "boolean") {
      return response({ success: false, message: "riderId, approved and suspended are required" }, 400);
    }

    const rider = await env.DB.prepare(
      "SELECT id FROM users WHERE id = ? AND role = 'rider' LIMIT 1"
    ).bind(riderId).first();
    if (!rider) return response({ success: false, message: "Rider account not found" }, 404);

    const name = String(body.name || "").trim().slice(0, 100);
    const phone = String(body.phone || "").replace(/[^0-9+]/g, "").slice(0, 20);
    const vehicle = String(body.vehicle || "").trim().slice(0, 80);
    const upiId = String(body.upiId || "").trim().slice(0, 120);
    const adminNote = String(body.adminNote || "").trim().slice(0, 500);
    const approved = body.approved ? 1 : 0;
    const suspended = body.suspended ? 1 : 0;
    const online = suspended ? 0 : (body.online === true ? 1 : 0);

    const result = await env.DB.batch([
      env.DB.prepare(
        "UPDATE users SET name = ?, phone = ? WHERE id = ? AND role = 'rider'"
      ).bind(name, phone, riderId),
      env.DB.prepare(
        "UPDATE rider_profiles SET vehicle_type = ?, upi_id = ?, approved = ?, online = ?, suspended = ?, admin_note = ?, updated_at = CURRENT_TIMESTAMP WHERE rider_id = ?"
      ).bind(vehicle, upiId, approved, online, suspended, adminNote, riderId)
    ]);

    if (!result?.[0]?.success || !result?.[1]?.success ||
        (result?.[1]?.meta && result[1].meta.changes === 0)) {
      return response({ success: false, message: "Rider profile update was not applied" }, 500);
    }

    return response({
      success: true,
      message: approved
        ? "Rider approved and profile saved in Cloudflare D1."
        : "Rider approval updated and profile saved in Cloudflare D1.",
      rider: { id: riderId, approved: approved === 1, online: online === 1, suspended: suspended === 1 }
    });
  } catch (error) {
    return response({ success: false, message: "Could not update rider profile" }, 500);
  }
}

// ADMIN: RESET RIDER PASSWORD. The new password is supplied by the Admin,
// hashed with the same PBKDF2 format as login, and never returned by the API.
if (url.pathname === "/api/admin/riders/reset-password" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const riderId = String(body.riderId || "").trim();
    const newPassword = String(body.newPassword || "");

    if (!riderId || newPassword.length < 12 || newPassword.length > 128) {
      return response({ success: false, message: "riderId and a new password of 12 to 128 characters are required" }, 400);
    }

    const rider = await env.DB.prepare(
      "SELECT id, role, status FROM users WHERE id = ? LIMIT 1"
    ).bind(riderId).first();

    if (!rider || rider.role !== "rider") {
      return response({ success: false, message: "Rider account not found" }, 404);
    }
    if (rider.status !== "active") {
      return response({ success: false, message: "Rider account is inactive; activate it before resetting its password" }, 409);
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(newPassword, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);

    const update = await env.DB.prepare(`
      UPDATE users
      SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1
      WHERE id = ? AND role = 'rider'
    `).bind(storedHash, riderId).run();

    if (!update.success || (update.meta && update.meta.changes === 0)) {
      return response({ success: false, message: "Password reset was not applied" }, 500);
    }

    return response({
      success: true,
      message: "Rider password reset successfully. Existing rider sessions have been revoked; sign in with the new password."
    });
  } catch (error) {
    return response({ success: false, message: "Could not reset rider password" }, 500);
  }
}

// ADMIN: VIEW RIDER EARNINGS
if (
  url.pathname === "/api/admin/rider-earnings" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const result = await env.DB.prepare(`
      SELECT
        de.id,
        de.rider_id,
        u.name AS rider_name,
        u.email AS rider_email,
        de.order_id,
        de.amount_paise,
        de.status,
        de.created_at
      FROM delivery_earnings de
      JOIN users u ON u.id = de.rider_id
      ORDER BY de.created_at DESC
      LIMIT 100
    `).all();

    return response({
      success: true,
      earnings: result.results || [],
      count: (result.results || []).length
    });
  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch rider earnings"
    }, 500);
  }
}
// ADMIN: CREATE STORE OWNER
if (
  url.pathname === "/api/admin/create-store-owner" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) {
    return roleError;
  }

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const phone = String(body.phone || "").trim();
    const password = String(body.password || "");

    if (!name || !email || password.length < 10) {
      return response({
        success: false,
        message: "Name, valid email and password of at least 10 characters required"
      }, 400);
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response({
        success: false,
        message: "Invalid email"
      }, 400);
    }

    const id = crypto.randomUUID();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(password, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);

    await env.DB.prepare(`
      INSERT INTO users
      (id, email, password_hash, name, phone, role, status)
      VALUES (?, ?, ?, ?, ?, 'store', 'active')
    `).bind(
      id, email, storedHash, name, phone
    ).run();

    return response({
      success: true,
      message: "Store owner account created",
      userId: id,
      role: "store"
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Account creation failed"
    }, 500);
  }
}
// STORE: CREATE STORE PROFILE
if (url.pathname === "/api/store/profile" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) {
    return roleError;
  }

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const address = String(body.address || "").trim();
    const latitude = body.latitude == null ? null : Number(body.latitude);
    const longitude = body.longitude == null ? null : Number(body.longitude);

    if (!name || !address) {
      return response({
        success: false,
        message: "Store name and address are required"
      }, 400);
    }

    const existing = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ?"
    ).bind(authResult.user.id).first();

    if (existing) {
      return response({
        success: false,
        message: "Store profile already exists",
        storeId: existing.id
      }, 409);
    }

    const storeId = crypto.randomUUID();

    await env.DB.prepare(`
      INSERT INTO stores
      (id, owner_id, name, address, latitude, longitude, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `).bind(
      storeId,
      authResult.user.id,
      name,
      address,
      latitude,
      longitude
    ).run();

    return response({
      success: true,
      message: "Store profile created",
      storeId,
      status: "pending"
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Store profile creation failed"
    }, 500);
  }
}
// STORE: GET OWN PROFILE
if (url.pathname === "/api/store/profile" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) {
    return roleError;
  }

  try {
    const store = await env.DB.prepare(`
      SELECT id, owner_id, name, address, latitude, longitude, status, created_at,
             phone, cuisine, upi_id, hours, image_url, location_link, admin_note,
             approved, is_open, suspended
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    return response({
      success: true,
      store: store
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch store profile"
    }, 500);
  }
}
// STORE: UPDATE OWN PROFILE
if (url.pathname === "/api/store/profile" && request.method === "PUT") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const address = String(body.address || "").trim();
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    const phone = String(body.phone || "").replace(/\\D/g, "").slice(-10);
    const cuisine = String(body.cuisine || "").trim().slice(0, 100);
    const upiId = String(body.upi_id || "").trim().slice(0, 100);
    const hours = String(body.hours || "").trim().slice(0, 100);
    const imageUrl = String(body.image_url || "").trim().slice(0, 1000);
    const locationLink = String(body.location_link || "").trim().slice(0, 1000);

    if (!name || !address || name.length > 150 || address.length > 500) {
      return response({ success: false, message: "Valid store name and address required" }, 400);
    }
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return response({ success: false, message: "Valid latitude and longitude required" }, 400);
    }
    if (phone && !/^[6-9]\\d{9}$/.test(phone)) {
      return response({ success: false, message: "Enter a valid 10-digit Indian mobile number" }, 400);
    }
    if (upiId && !/^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,64}$/.test(upiId)) {
      return response({ success: false, message: "Enter a valid UPI ID" }, 400);
    }

    const result = await env.DB.prepare(`
      UPDATE stores
      SET name=?, address=?, latitude=?, longitude=?, phone=?, cuisine=?,
          upi_id=?, hours=?, image_url=?, location_link=?, updated_at=?
      WHERE owner_id=?
    `).bind(
      name, address, latitude, longitude, phone || null, cuisine || null,
      upiId || null, hours || null, imageUrl || null, locationLink || null,
      new Date().toISOString(), authResult.user.id
    ).run();

    if (result.meta.changes === 0) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    return response({
      success: true,
      message: "Store profile updated"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Store profile update failed"
    }, 500);
  }
}
// STORE: TOGGLE OWN STORE OPEN/CLOSED. Approval and suspension remain Admin controlled.
if (url.pathname === "/api/store/open-status" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    if (typeof body.is_open !== "boolean") {
      return response({ success: false, message: "is_open must be true or false" }, 400);
    }
    const store = await env.DB.prepare("SELECT id,approved,suspended,status FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    if (Number(store.approved) !== 1 || Number(store.suspended) === 1 || String(store.status).toLowerCase() !== "active") {
      return response({ success: false, message: "Only an active, approved store can change open status" }, 403);
    }
    await env.DB.prepare("UPDATE stores SET is_open=?,updated_at=? WHERE id=?").bind(body.is_open ? 1 : 0, new Date().toISOString(), store.id).run();
    return response({ success: true, is_open: body.is_open });
  } catch (error) {
    return response({ success: false, message: "Could not update store availability" }, 500);
  }
}

// STORE: REJECT AN ORDER BEFORE PICKUP ONLY. After pickup, cancellation is Admin-only.
if (url.pathname === "/api/store/orders/reject" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const reason = String(body.reason || "").trim().slice(0, 500);
    if (!orderId || reason.length < 3) return response({ success: false, message: "Order ID and rejection reason are required" }, 400);
    const store = await env.DB.prepare("SELECT id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    const order = await env.DB.prepare("SELECT status,cancellation_locked FROM orders WHERE id=? AND store_id=? LIMIT 1").bind(orderId, store.id).first();
    if (!order) return response({ success: false, message: "Order not found" }, 404);
    const status = String(order.status || "").toLowerCase();
    if (Number(order.cancellation_locked) === 1 || !["placed", "confirmed", "preparing"].includes(status)) {
      return response({ success: false, message: "This order can no longer be rejected by the store; contact Admin" }, 409);
    }
    const now = new Date().toISOString();
    const update = await env.DB.prepare("UPDATE orders SET status='cancelled',cancelled_by='store',cancel_reason=?,updated_at=? WHERE id=? AND store_id=? AND status=? AND cancellation_locked=0").bind(reason, now, orderId, store.id, order.status).run();
    if (Number(update?.meta?.changes || 0) !== 1) return response({ success: false, message: "Order changed. Refresh and retry." }, 409);
    await env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(), orderId, authResult.user.id, order.status, "cancelled", reason, now).run();
    return response({ success: true, order_id: orderId, status: "cancelled" });
  } catch (error) {
    return response({ success: false, message: "Could not reject order" }, 500);
  }
}

// STORE: PRODUCT MANAGEMENT
const productPath = url.pathname;
const productPrefix = "/api/store/products";

if (
  productPath === productPrefix ||
  productPath.startsWith(productPrefix + "/")
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const store = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ? AND status = 'active' LIMIT 1"
    ).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Active store not found"
      }, 404);
    }

    // GET: LIST STORE PRODUCTS
    if (productPath === productPrefix && request.method === "GET") {
      const result = await env.DB.prepare(`
        SELECT id, name, description, price_paise, stock, image_key, active, created_at
        FROM products
        WHERE store_id = ? AND active = 1
        ORDER BY created_at DESC
      `).bind(store.id).all();

      return response({
        success: true,
        products: result.results
      });
    }

    // POST: ADD PRODUCT
    if (productPath === productPrefix && request.method === "POST") {
      const body = await request.json();

      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const price = Number(body.price);
      const stock = Number(body.stock);
      const imageKey = String(body.image_key || "").trim();

      if (
        !name || name.length > 150 ||
        !Number.isFinite(price) || price <= 0 ||
        !Number.isInteger(stock) || stock < 0 ||
        description.length > 2000 ||
        imageKey.length > 500
      ) {
        return response({
          success: false,
          message: "Valid name, price and stock required"
        }, 400);
      }

      const id = crypto.randomUUID();
      const pricePaise = Math.round(price * 100);

      await env.DB.prepare(`
        INSERT INTO products
        (id, store_id, name, description, price_paise, stock, image_key, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `).bind(
        id, store.id, name, description,
        pricePaise, stock, imageKey || null
      ).run();

      return response({
        success: true,
        message: "Product added successfully",
        productId: id
      }, 201);
    }

    const productId = productPath.slice(productPrefix.length + 1);

    if (!productId || productId.includes("/")) {
      return response({
        success: false,
        message: "Invalid product ID"
      }, 400);
    }

    // PUT: UPDATE PRODUCT
    if (request.method === "PUT") {
      const body = await request.json();

      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const price = Number(body.price);
      const stock = Number(body.stock);
      const imageKey = String(body.image_key || "").trim();

      if (
        !name || name.length > 150 ||
        !Number.isFinite(price) || price <= 0 ||
        !Number.isInteger(stock) || stock < 0 ||
        description.length > 2000 ||
        imageKey.length > 500
      ) {
        return response({
          success: false,
          message: "Valid name, price and stock required"
        }, 400);
      }

      const result = await env.DB.prepare(`
        UPDATE products
        SET name = ?, description = ?, price_paise = ?,
            stock = ?, image_key = ?
        WHERE id = ? AND store_id = ? AND active = 1
      `).bind(
        name, description, Math.round(price * 100),
        stock, imageKey || null, productId, store.id
      ).run();

      if (result.meta.changes === 0) {
        return response({
          success: false,
          message: "Product not found"
        }, 404);
      }

      return response({
        success: true,
        message: "Product updated successfully"
      });
    }

    // DELETE: DEACTIVATE PRODUCT
    if (request.method === "DELETE") {
      const result = await env.DB.prepare(`
        UPDATE products
        SET active = 0
        WHERE id = ? AND store_id = ? AND active = 1
      `).bind(productId, store.id).run();

      if (result.meta.changes === 0) {
        return response({
          success: false,
          message: "Product not found"
        }, 404);
      }

      return response({
        success: true,
        message: "Product deactivated successfully"
      });
    }

    return response({
      success: false,
      message: "Method not allowed"
    }, 405);

  } catch (error) {
    return response({
      success: false,
      message: "Product operation failed"
    }, 500);
  }
}

// CUSTOMER: SERVER-AUTHORITATIVE, MULTI-STORE CHECKOUT.
if (url.pathname === "/api/orders" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["customer"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const key = String(body.idempotency_key || "").trim();
    const method = String(body.payment_method || "").toUpperCase();
    const address = String(body.address || "").trim().slice(0,500);
    const phone = String(body.phone || "").replace(/\D/g,"").slice(-10);
    const lat = body.delivery_latitude == null ? null : Number(body.delivery_latitude);
    const lng = body.delivery_longitude == null ? null : Number(body.delivery_longitude);
    const slot = String(body.delivery_slot || "EXPRESS_15").slice(0,60);
    const expected = Number(body.expected_total_paise);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(key)) return response({success:false,message:"Checkout session expired. Please retry."},400);
    if (!["COD","UPI","WALLET"].includes(method)) return response({success:false,message:"Card payments are not connected yet. Choose COD, UPI or Wallet."},400);
    if (address.length<6 || !/^[6-9][0-9]{9}$/.test(phone)) return response({success:false,message:"Valid delivery address and 10-digit mobile number are required."},400);
    if ((lat!==null&&(!Number.isFinite(lat)||lat < -90||lat>90))||(lng!==null&&(!Number.isFinite(lng)||lng < -180||lng>180))||((lat===null)!==(lng===null))) return response({success:false,message:"Invalid delivery location."},400);
    if (!Array.isArray(body.items)||body.items.length<1||body.items.length>60) return response({success:false,message:"Cart must contain between 1 and 60 items."},400);
    if (!Number.isSafeInteger(expected)||expected<1) return response({success:false,message:"Invalid checkout total. Refresh the cart."},400);

    const deriveDeliveryOtp=async(checkoutId)=>{
      const hmacKey=await crypto.subtle.importKey("raw",new TextEncoder().encode(String(env.JWT_SECRET||"")), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
      const signature=await crypto.subtle.sign("HMAC",hmacKey,new TextEncoder().encode(checkoutId));
      const value=new DataView(signature).getUint32(0,false);
      return String(value%9000+1000);
    };
    const prior=await env.DB.prepare("SELECT id,total_paise,payment_method,cashback_paise FROM customer_checkout_requests WHERE customer_id=? AND idempotency_key=? LIMIT 1").bind(authResult.user.id,key).first();
    if(prior){
      const deliveryOtp=await deriveDeliveryOtp(prior.id);
      const expiryRow=await env.DB.prepare("SELECT delivery_otp_expires_at FROM orders WHERE checkout_request_id=? LIMIT 1").bind(prior.id).first();
      let expiry=expiryRow?.delivery_otp_expires_at||"";
      if(!expiry||Date.parse(expiry)<=Date.now()){
        const renewed=new Date(Date.now()+24*60*60*1000).toISOString();
        const otpBuffer=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(deliveryOtp));
        const otpHash=Array.from(new Uint8Array(otpBuffer)).map(b=>b.toString(16).padStart(2,"0")).join("");
        await env.DB.prepare("UPDATE orders SET delivery_otp_hash=?,delivery_otp_expires_at=? WHERE checkout_request_id=? AND LOWER(status) NOT IN ('delivered','cancelled')").bind(otpHash,renewed,prior.id).run();
        expiry=renewed;
      }
      const orders=await env.DB.prepare("SELECT o.id,o.store_id,s.name AS store_name,o.status,o.subtotal_paise,o.delivery_fee_paise,o.total_paise,o.payment_status,o.payment_method,o.created_at FROM orders o LEFT JOIN stores s ON s.id=o.store_id WHERE o.checkout_request_id=? ORDER BY o.created_at,o.store_id").bind(prior.id).all();
      return response({success:true,idempotent:true,checkout_id:prior.id,delivery_otp:deliveryOtp,delivery_otp_expires_at:expiry,total_paise:prior.total_paise,payment_method:prior.payment_method,cashback_paise:Number(prior.cashback_paise||0),orders:orders.results||[]});
    }

    const map=new Map();
    for(const raw of body.items){
      const storeId=String(raw.store_id||"").trim(), productId=String(raw.product_id||"").trim(), qty=Number(raw.quantity);
      if(!storeId||!productId||!Number.isInteger(qty)||qty<1||qty>100) return response({success:false,message:"Cart contains an invalid product or quantity."},400);
      const k=storeId+"::"+productId, total=(map.get(k)||0)+qty;
      if(total>100) return response({success:false,message:"Maximum 100 units per product."},400);
      map.set(k,total);
    }
    const items=Array.from(map.entries()).map(([k,quantity])=>{const [store_id,product_id]=k.split("::");return {store_id,product_id,quantity};});
    const storeIds=[...new Set(items.map(x=>x.store_id))];
    if(storeIds.length>10) return response({success:false,message:"Maximum 10 stores per checkout."},400);

    const storeRows=await env.DB.prepare("SELECT id,name,is_open FROM stores WHERE id IN ("+storeIds.map(()=>"?").join(",")+") AND status='active' AND approved=1 AND suspended=0").bind(...storeIds).all();
    if((storeRows.results||[]).length!==storeIds.length || (storeRows.results||[]).some(s=>Number(s.is_open)!==1)) return response({success:false,message:"One or more stores are not approved or currently open."},409);

    const priced=[];
    for(const item of items){
      const p=await env.DB.prepare("SELECT id,store_id,name,price_paise,stock FROM products WHERE id=? AND store_id=? AND active=1 AND available=1 AND admin_approved=1 AND lower(COALESCE(approval_status,''))='approved' LIMIT 1").bind(item.product_id,item.store_id).first();
      if(!p) return response({success:false,message:"A product is no longer approved or available.",product_id:item.product_id},409);
      if(Number(p.stock)<item.quantity) return response({success:false,message:"Insufficient stock for "+p.name,available_stock:Number(p.stock)},409);
      const line=Number(p.price_paise)*item.quantity;
      if(!Number.isSafeInteger(line)||line<0) return response({success:false,message:"Invalid product price."},409);
      priced.push({...item,name:p.name,unit_price_paise:Number(p.price_paise),line_total_paise:line});
    }
    const subtotals=new Map(); let subtotalPaise=0;
    for(const item of priced){subtotals.set(item.store_id,(subtotals.get(item.store_id)||0)+item.line_total_paise);subtotalPaise+=item.line_total_paise;}
    if(!Number.isSafeInteger(subtotalPaise)||subtotalPaise<1) return response({success:false,message:"Order subtotal is invalid."},400);

    const settingsRow=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first();
    let publicSettings={};
    try{publicSettings=settingsRow?.value_json?JSON.parse(settingsRow.value_json):{};}catch{publicSettings={};}
    const cfg=publicSettings&&typeof publicSettings==="object"&&!Array.isArray(publicSettings)?publicSettings:{};
    const numberSetting=(name,fallback)=>Number.isFinite(Number(cfg[name]))?Number(cfg[name]):fallback;
    const enabled=(name,fallback=true)=>cfg[name]===undefined?fallback:cfg[name]===true;
    const allowCod=enabled("allowCod",true), allowUpi=enabled("allowUpi",true), allowWallet=enabled("allowWalletPayment",true);
    if(method==="COD"&&!allowCod) return response({success:false,message:"Cash on Delivery is disabled by Admin."},403);
    if(method==="UPI"&&!allowUpi) return response({success:false,message:"UPI payment is disabled by Admin."},403);
    if(method==="WALLET"&&!allowWallet) return response({success:false,message:"Wallet payment is disabled by Admin."},403);
    const minOrderPaise=Math.max(0,Math.round(numberSetting("minOrderAmount",0)*100));
    if(subtotalPaise<minOrderPaise) return response({success:false,message:"Minimum order amount is ₹"+numberSetting("minOrderAmount",0)},409);
    const deliveryChargePaise=Math.max(0,Math.round(numberSetting("deliveryCharge",25)*100));
    const freeDeliveryAbovePaise=Math.max(0,Math.round(numberSetting("freeDeliveryAbove",299)*100));
    const actualDeliveryFee=subtotalPaise>=freeDeliveryAbovePaise?0:deliveryChargePaise;
    const handlingFeePaise=Math.max(0,Math.round(numberSetting("handlingFee",0)*100));
    const requestedTip=Math.max(0,Math.round(Number(body.rider_tip||0)*100));
    const riderTipPaise=enabled("allowRiderTip",true)?Math.min(50000,requestedTip):0;
    const couponCode=String(body.coupon_code||"").trim().toUpperCase();
    const activeCoupon=String(cfg.activeCouponCode||"GOSSAIGAON20").trim().toUpperCase();
    const couponMinPaise=Math.max(0,Math.round(numberSetting("couponMinOrder",100)*100));
    const couponValuePaise=Math.max(0,Math.round(numberSetting("activeCouponDiscount",20)*100));
    const couponDiscountPaise=enabled("allowCoupons",true)&&couponCode&&couponCode===activeCoupon&&subtotalPaise>=couponMinPaise?Math.min(couponValuePaise,subtotalPaise):0;
    const totalPaise=subtotalPaise+actualDeliveryFee+handlingFeePaise+riderTipPaise-couponDiscountPaise;
    if(!Number.isSafeInteger(totalPaise)||totalPaise<1) return response({success:false,message:"Order total is invalid."},400);
    if(expected!==totalPaise) return response({success:false,code:"CHECKOUT_PRICE_MISMATCH",message:"Checkout total changed. Review the updated delivery fee, coupon and tip before placing the order.",server_total_paise:totalPaise,pricing:{subtotal_paise:subtotalPaise,delivery_fee_paise:actualDeliveryFee,handling_fee_paise:handlingFeePaise,rider_tip_paise:riderTipPaise,discount_paise:couponDiscountPaise}},409);
    const cashbackPaise=method==="WALLET"&&enabled("allowCashback",true)?Math.max(0,Math.round((subtotalPaise-couponDiscountPaise)*numberSetting("cashbackPercent",5)/100)):0;

    const utr=String(body.utr||"").replace(/\s/g,"").slice(0,40);
    if(method==="UPI"&&!/^[0-9]{12}$/.test(utr)) return response({success:false,message:"Enter a valid 12-digit UPI UTR."},400);
    if(method!=="UPI"&&utr) return response({success:false,message:"UTR is only accepted for UPI orders."},400);

    const checkoutId=crypto.randomUUID(), now=new Date().toISOString();
    const deliveryOtp=await deriveDeliveryOtp(checkoutId);
    const otpHashBuffer=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(deliveryOtp));
    const deliveryOtpHash=Array.from(new Uint8Array(otpHashBuffer)).map(b=>b.toString(16).padStart(2,"0")).join("");
    const deliveryOtpExpiresAt=new Date(Date.now()+24*60*60*1000).toISOString();
    const payStatus=method==="WALLET"?"paid":method==="UPI"?"pending_verification":"pending";
    const storeMarks=storeIds.map(()=>"?").join(",");
    const productGuard=priced.map(()=>"(id=? AND store_id=? AND stock>=?)").join(" OR ");
    const guardParams=[checkoutId,authResult.user.id,key,method.toLowerCase(),method==="UPI"?utr:"",totalPaise,cashbackPaise,now,...storeIds,storeIds.length];
    for(const item of priced) guardParams.push(item.product_id,item.store_id,item.quantity);
    guardParams.push(priced.length);
    if(method==="WALLET") guardParams.push(authResult.user.id,totalPaise);
    if(method==="UPI") guardParams.push(utr);
    const guardSql="INSERT INTO customer_checkout_requests(id,customer_id,idempotency_key,payment_method,transaction_id,total_paise,cashback_paise,created_at) SELECT ?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM stores WHERE id IN ("+storeMarks+") AND status='active' AND approved=1 AND suspended=0 AND is_open=1)=? AND (SELECT COUNT(*) FROM products WHERE active=1 AND available=1 AND admin_approved=1 AND lower(COALESCE(approval_status,''))='approved' AND ("+productGuard+"))=?"+
      (method==="WALLET"?" AND EXISTS(SELECT 1 FROM wallet_accounts WHERE customer_id=? AND balance_paise>=?)":"")+
      (method==="UPI"?" AND NOT EXISTS(SELECT 1 FROM orders WHERE transaction_id=? AND payment_method='upi')":"");

    const orderInsertSql="INSERT INTO orders(id,customer_id,store_id,status,subtotal_paise,delivery_fee_paise,total_paise,payment_status,payment_method,delivery_latitude,delivery_longitude,created_at,updated_at,transaction_id,delivery_otp_hash,delivery_otp_expires_at,checkout_request_id,batch_group_id,customer_address,customer_phone,delivery_slot,discount_paise,handling_fee_paise,rider_tip_paise,coupon_code) SELECT ?,?,?, 'pending', "+Array(21).fill("?").join(",")+" WHERE EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?)";
    const statements=[env.DB.prepare(guardSql).bind(...guardParams)];
    let firstStore=true, remainingCoupon=couponDiscountPaise;
    for(const storeId of storeIds){
      const orderId=crypto.randomUUID(), subtotal=subtotals.get(storeId)||0;
      const isFirst=firstStore; firstStore=false;
      const storeCoupon=Math.min(remainingCoupon,subtotal); remainingCoupon-=storeCoupon;
      const storeDelivery=isFirst?actualDeliveryFee:0;
      const storeHandling=isFirst?handlingFeePaise:0;
      const storeTip=isFirst?riderTipPaise:0;
      const storeTotal=subtotal+storeDelivery+storeHandling+storeTip-storeCoupon;
      statements.push(env.DB.prepare(orderInsertSql).bind(
        orderId,authResult.user.id,storeId,subtotal,storeDelivery,storeTotal,payStatus,method.toLowerCase(),lat,lng,now,now,method==="UPI"?utr:"",deliveryOtpHash,deliveryOtpExpiresAt,checkoutId,checkoutId,address,phone,slot,storeCoupon,storeHandling,storeTip,storeCoupon?couponCode:"",checkoutId,authResult.user.id
      ));
      for(const item of priced.filter(x=>x.store_id===storeId)){
        statements.push(env.DB.prepare("INSERT INTO order_items(id,order_id,product_id,product_name,quantity,unit_price_paise) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM orders WHERE id=? AND checkout_request_id=?)").bind(crypto.randomUUID(),orderId,item.product_id,item.name,item.quantity,item.unit_price_paise,orderId,checkoutId));
        statements.push(env.DB.prepare("UPDATE products SET stock=stock-?,updated_at=? WHERE id=? AND store_id=? AND stock>=? AND EXISTS(SELECT 1 FROM orders WHERE id=? AND checkout_request_id=?)").bind(item.quantity,now,item.product_id,storeId,item.quantity,orderId,checkoutId));
      }
      statements.push(env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) SELECT ?,?,?,NULL,'pending','Customer checkout created',? WHERE EXISTS(SELECT 1 FROM orders WHERE id=? AND checkout_request_id=?)").bind(crypto.randomUUID(),orderId,authResult.user.id,now,orderId,checkoutId));
    }
    if(method==="WALLET"){
      statements.push(env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=? AND EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?)").bind(totalPaise,now,authResult.user.id,totalPaise,checkoutId,authResult.user.id));
      statements.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'DEBIT',?,'Paid for Chutki multi-store order','ORDER',?,?,? WHERE EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?)").bind(crypto.randomUUID(),authResult.user.id,totalPaise,checkoutId,authResult.user.id,now,checkoutId,authResult.user.id));
      if(cashbackPaise>0){
        statements.push(env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise+?,updated_at=? WHERE customer_id=? AND EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?)").bind(cashbackPaise,now,authResult.user.id,checkoutId,authResult.user.id));
        statements.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,'Chutki order cashback','ORDER_CASHBACK',?,?,? WHERE EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?)").bind(crypto.randomUUID(),authResult.user.id,cashbackPaise,checkoutId,authResult.user.id,now,checkoutId,authResult.user.id));
      }
    }
    statements.push(env.DB.prepare("UPDATE users SET phone=? WHERE id=? AND role='customer' AND EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?)").bind(phone,authResult.user.id,checkoutId,authResult.user.id));
    statements.push(env.DB.prepare("INSERT INTO customer_profiles(customer_id,address,location_link,updated_at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM customer_checkout_requests WHERE id=? AND customer_id=?) ON CONFLICT(customer_id) DO UPDATE SET address=excluded.address,location_link=excluded.location_link,updated_at=excluded.updated_at").bind(authResult.user.id,address,String(body.location_link||"").slice(0,500),now,checkoutId,authResult.user.id));

    const results=await env.DB.batch(statements);
    if(Number(results[0]?.meta?.changes||0)!==1){
      if(method==="UPI"){
        const duplicate=await env.DB.prepare("SELECT id FROM orders WHERE transaction_id=? AND payment_method='upi' LIMIT 1").bind(utr).first();
        if(duplicate) return response({success:false,message:"This UPI UTR has already been used."},409);
      }
      if(method==="WALLET") return response({success:false,message:"Insufficient wallet balance or stock changed. Refresh and retry."},409);
      return response({success:false,message:"Store availability or product stock changed. Refresh and retry."},409);
    }
    const created=await env.DB.prepare("SELECT o.id,o.store_id,s.name AS store_name,o.status,o.subtotal_paise,o.delivery_fee_paise,o.total_paise,o.payment_status,o.payment_method,o.transaction_id,o.created_at FROM orders o LEFT JOIN stores s ON s.id=o.store_id WHERE o.checkout_request_id=? ORDER BY o.created_at,o.store_id").bind(checkoutId).all();
    return response({success:true,message:"Order placed successfully.",checkout_id:checkoutId,batch_group_id:checkoutId,delivery_otp:deliveryOtp,delivery_otp_expires_at:deliveryOtpExpiresAt,total_paise:totalPaise,cashback_paise:cashbackPaise,payment_method:method.toLowerCase(),payment_status:payStatus,pricing:{subtotal_paise:subtotalPaise,delivery_fee_paise:actualDeliveryFee,handling_fee_paise:handlingFeePaise,rider_tip_paise:riderTipPaise,discount_paise:couponDiscountPaise},orders:created.results||[],note:method==="UPI"?"UPI is pending manual Admin verification. Cashback is credited only after payment verification.":method==="WALLET"?"Wallet debit and eligible cashback were committed atomically.":"Cash on delivery selected."},201);
  } catch(error) {
    const msg=String(error?.message||"");
    if(msg.toLowerCase().includes("unique")) return response({success:false,message:"This checkout or UPI transaction was already submitted. Refresh order history."},409);
    return response({success:false,message:"Order creation failed. Please retry."},500);
  }
}

// CUSTOMER: ORDER HISTORY
if (
  url.pathname === "/api/orders" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["customer"]);
  if (roleError) return roleError;

  try {
    const result = await env.DB.prepare(`
      SELECT
        o.id,
        o.store_id,
        s.name AS store_name,
        o.rider_id,
        o.status,
        o.subtotal_paise,
        o.delivery_fee_paise,
        o.total_paise,
        o.payment_status,
        o.payment_method,
        o.transaction_id,
        o.payment_reference,
        o.delivery_latitude,
        o.delivery_longitude,
        o.customer_address,
        o.customer_phone,
        o.batch_group_id,
        o.checkout_request_id,
        o.delivery_slot,
        o.discount_paise,
        o.handling_fee_paise,
        o.rider_tip_paise,
        o.coupon_code,
        o.delivery_otp_expires_at,
        o.created_at,
        o.updated_at
      FROM orders o
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE o.customer_id = ?
      ORDER BY o.created_at DESC
      LIMIT 50
    `).bind(authResult.user.id).all();

    const orders = [];

    for (const order of result.results || []) {
      const itemResult = await env.DB.prepare(`
        SELECT
          product_id,
          product_name,
          quantity,
          oi.unit_price_paise,
          p.image_key
        FROM order_items oi
        LEFT JOIN products p ON p.id=oi.product_id
        WHERE oi.order_id = ?
      `).bind(order.id).all();
      let deliveryOtp = "";
      if (order.checkout_request_id && !["delivered","cancelled"].includes(String(order.status||"").toLowerCase())) {
        const hmacKey = await crypto.subtle.importKey("raw",new TextEncoder().encode(String(env.JWT_SECRET||"")),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
        const signature = await crypto.subtle.sign("HMAC",hmacKey,new TextEncoder().encode(String(order.checkout_request_id)));
        const otpValue = new DataView(signature).getUint32(0,false);
        deliveryOtp = String(otpValue%9000+1000);
        if (!order.delivery_otp_expires_at || Date.parse(order.delivery_otp_expires_at)<=Date.now()) {
          const renewed = new Date(Date.now()+24*60*60*1000).toISOString();
          const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(deliveryOtp));
          const hash = Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,"0")).join("");
          await env.DB.prepare("UPDATE orders SET delivery_otp_hash=?,delivery_otp_expires_at=? WHERE checkout_request_id=? AND LOWER(status) NOT IN ('delivered','cancelled')").bind(hash,renewed,order.checkout_request_id).run();
          order.delivery_otp_expires_at = renewed;
        }
      }
      orders.push({
        ...order,
        delivery_otp: deliveryOtp,
        items: itemResult.results || []
      });
    }

    return response({
      success: true,
      count: orders.length,
      orders
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch order history"
    }, 500);
  }
}

// STORE: VIEW OWN ORDERS
if (
  url.pathname === "/api/store/orders" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const store = await env.DB.prepare(`
      SELECT id
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    const result = await env.DB.prepare(`
      SELECT
        o.id,
        o.customer_id,
        u.name AS customer_name,
        u.phone AS customer_phone,
        o.customer_address,
        o.status,
        o.subtotal_paise,
        o.delivery_fee_paise,
        o.total_paise,
        o.payment_status,
        o.payment_method,
        o.created_at,
        o.updated_at,
        o.rider_id,
        o.pickup_verified_at
      FROM orders o
      LEFT JOIN users u ON u.id = o.customer_id
      WHERE o.store_id = ?
      ORDER BY created_at DESC
      LIMIT 100
    `).bind(store.id).all();

    const orders = [];

    for (const order of result.results || []) {
      const itemResult = await env.DB.prepare(`
        SELECT
          product_id,
          product_name,
          quantity,
          unit_price_paise
        FROM order_items
        WHERE order_id = ?
      `).bind(order.id).all();

      orders.push({
        ...order,
        items: itemResult.results || []
      });
    }

    return response({
      success: true,
      count: orders.length,
      orders
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch store orders"
    }, 500);
  }
}

// STORE: UPDATE ORDER PREPARATION STATUS. Pickup readiness remains a separate
// operation so the store must explicitly generate and share a one-time code.
if (url.pathname === "/api/store/orders/status" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const nextStatus = String(body.status || "").trim().toLowerCase();
    if (!orderId || !["confirmed", "preparing"].includes(nextStatus)) {
      return response({ success: false, message: "Valid order ID and status (confirmed/preparing) required" }, 400);
    }
    const store = await env.DB.prepare("SELECT id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    const current = await env.DB.prepare("SELECT status FROM orders WHERE id=? AND store_id=? LIMIT 1").bind(orderId, store.id).first();
    if (!current) return response({ success: false, message: "Order not found" }, 404);
    const allowed = nextStatus === "confirmed" ? ["placed"] : ["confirmed", "preparing"];
    if (!allowed.includes(String(current.status || "").toLowerCase())) {
      return response({ success: false, message: "Order cannot move to the requested status", current_status: current.status }, 409);
    }
    const now = new Date().toISOString();
    const update = await env.DB.prepare("UPDATE orders SET status=?,updated_at=? WHERE id=? AND store_id=? AND status=?").bind(nextStatus, now, orderId, store.id, current.status).run();
    if (Number(update?.meta?.changes || 0) !== 1) return response({ success: false, message: "Order changed. Refresh and retry." }, 409);
    await env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(), orderId, authResult.user.id, current.status, nextStatus, "Store updated order preparation status", now).run();
    return response({ success: true, order_id: orderId, status: nextStatus });
  } catch (error) {
    return response({ success: false, message: "Could not update order status" }, 500);
  }
}

 // STORE: MARK ORDER READY FOR PICKUP
if (
  url.pathname === "/api/store/orders/ready-for-pickup" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();

    if (!orderId) {
      return response({
        success: false,
        message: "Order ID is required"
      }, 400);
    }

    const store = await env.DB.prepare(`
      SELECT id
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    const order = await env.DB.prepare(`
      SELECT id, status
      FROM orders
      WHERE id = ? AND store_id = ?
      LIMIT 1
    `).bind(orderId, store.id).first();

    if (!order) {
      return response({
        success: false,
        message: "Order not found"
      }, 404);
    }

    if (!["confirmed", "preparing"].includes(order.status)) {
      return response({
        success: false,
        message: "Order must be confirmed or preparing before marking ready",
        current_status: order.status
      }, 409);
    }

    const now = new Date().toISOString();

// Generate a cryptographically random one-time pickup code. Never derive it
// from the order ID: order IDs may be visible to customers and riders.
const pickupCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 9000 + 1000);

const hashBuffer = await crypto.subtle.digest(
  "SHA-256",
  new TextEncoder().encode(pickupCode)
);

const pickupCodeHash = Array.from(new Uint8Array(hashBuffer))
  .map(b => b.toString(16).padStart(2, "0"))
  .join("");

const update = await env.DB.prepare(`
  UPDATE orders
  SET status = 'ready_for_pickup',
      pickup_code_hash = ?,
      updated_at = ?
  WHERE id = ?
    AND store_id = ?
    AND status = ?
`).bind(
  pickupCodeHash,
  now,
  orderId,
  store.id,
  order.status
).run();
    if (update.meta.changes !== 1) {
      return response({
        success: false,
        message: "Order status changed. Refresh and try again."
      }, 409);
    }

    await env.DB.prepare(`
      INSERT INTO order_events
      (id, order_id, actor_id, old_status, new_status, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      orderId,
      authResult.user.id,
      order.status,
      "ready_for_pickup",
      "Store marked order ready for pickup",
      now
    ).run();

    return response({
      success: true,
      message: "Order marked Ready for Pickup",
      order_id: orderId,
      status: "ready_for_pickup",
      pickup_code: pickupCode
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not update order status"
    }, 500);
  }
}
// RIDER: VERIFY PICKUP CODE
if (
  url.pathname === "/api/rider/verify-pickup" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const pickupCode = String(body.pickup_code || "").trim();

    if (!orderId || !/^\d{4}$/.test(pickupCode)) {
      return response({
        success: false,
        message: "Valid order ID and 4-digit pickup code required"
      }, 400);
    }

    const order = await env.DB.prepare(`
      SELECT id, store_id, rider_id, status, pickup_code_hash
      FROM orders
      WHERE id = ?
        AND rider_id = ?
      LIMIT 1
    `).bind(orderId, authResult.user.id).first();

    if (!order) {
      return response({
        success: false,
        message: "Order is not assigned to your rider account"
      }, 403);
    }

    if (order.status !== "ready_for_pickup") {
      return response({
        success: false,
        message: "Order not ready for pickup"
      }, 409);
    }

    if (!order.pickup_code_hash) {
      return response({
        success: false,
        message: "Pickup code unavailable"
      }, 400);
    }

    const hashBuffer = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(pickupCode)
    );

    const submittedHash = Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");

    if (submittedHash !== order.pickup_code_hash) {
      return response({
        success: false,
        message: "Incorrect pickup code"
      }, 403);
    }

    const now = new Date().toISOString();

    const update = await env.DB.prepare(`
      UPDATE orders
      SET status = 'picked_up',
          pickup_code_hash = NULL,
          updated_at = ?
      WHERE id = ?
        AND rider_id = ?
        AND status = 'ready_for_pickup'
        AND pickup_code_hash = ?
    `).bind(
      now,
      orderId,
      authResult.user.id,
      order.pickup_code_hash
    ).run();

    if (update.meta.changes !== 1) {
      return response({
        success: false,
        message: "Order already picked up or changed"
      }, 409);
    }

    await env.DB.prepare(`
      INSERT INTO order_events
      (id, order_id, actor_id, old_status, new_status, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      orderId,
      authResult.user.id,
      "ready_for_pickup",
      "picked_up",
      "Pickup code verified by rider",
      now
    ).run();

    return response({
      success: true,
      message: "Pickup verified successfully",
      order_id: orderId,
      status: "picked_up"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not verify pickup code"
    }, 500);
  }
}
// RIDER: MARK ORDER DELIVERED
if (
  url.pathname === "/api/rider/complete-delivery" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();

    if (!orderId) {
      return response({
        success: false,
        message: "Order ID is required"
      }, 400);
    }
const deliveryInfo = await env.DB.prepare(`
  SELECT o.delivery_latitude, o.delivery_longitude,
         s.latitude AS store_latitude,
         s.longitude AS store_longitude
  FROM orders o
  JOIN stores s ON s.id = o.store_id
  WHERE o.id = ? AND o.rider_id = ?
    AND o.status = 'picked_up'
  LIMIT 1
`).bind(orderId, authResult.user.id).first();

if (!deliveryInfo) {
  return response({
    success: false,
    message: "Order location not found"
  }, 404);
}

const settings = await env.DB.prepare(`
  SELECT key, value FROM app_settings
  WHERE key IN (
    'rider_earning_minimum_paise',
    'rider_earning_included_km',
    'rider_earning_extra_per_km_paise'
  )
`).all();

const earningSettings = {};
for (const item of settings.results || []) {
  earningSettings[item.key] = Number(item.value);
}

const toRad = value => value * Math.PI / 180;
const dLat = toRad(
  deliveryInfo.delivery_latitude - deliveryInfo.store_latitude
);
const dLon = toRad(
  deliveryInfo.delivery_longitude - deliveryInfo.store_longitude
);

const a =
  Math.sin(dLat / 2) ** 2 +
  Math.cos(toRad(deliveryInfo.store_latitude)) *
  Math.cos(toRad(deliveryInfo.delivery_latitude)) *
  Math.sin(dLon / 2) ** 2;

const distanceKm = 6371 * 2 *
  Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

const minimumPaise =
  earningSettings.rider_earning_minimum_paise ?? 2000;
const includedKm =
  earningSettings.rider_earning_included_km ?? 2;
const extraPerKmPaise =
  earningSettings.rider_earning_extra_per_km_paise ?? 600;

const extraKm = Math.ceil(Math.max(0, distanceKm - includedKm));
const riderEarningPaise = minimumPaise + extraKm * extraPerKmPaise;

    const now = new Date().toISOString();

    const update = await env.DB.prepare(`
      UPDATE orders
      SET status = 'delivered',
          updated_at = ?
      WHERE id = ?
        AND rider_id = ?
        AND status = 'picked_up'
    `).bind(
      now,
      orderId,
      authResult.user.id
    ).run();

    if (update.meta.changes !== 1) {
      return response({
        success: false,
        message: "Order not assigned to you or not picked up"
      }, 409);
    }
await env.DB.prepare(`
  INSERT INTO delivery_earnings
  (id, rider_id, order_id, amount_paise, status, created_at)
  VALUES (?, ?, ?, ?, 'pending', ?)
`).bind(
  crypto.randomUUID(),
  authResult.user.id,
  orderId,
  riderEarningPaise,
  now
).run();
    await env.DB.prepare(`
      INSERT INTO order_events
      (id, order_id, actor_id, old_status, new_status, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      orderId,
      authResult.user.id,
      "picked_up",
      "delivered",
      "Rider marked order delivered",
      now
    ).run();

    return response({
      success: true,
      message: "Order delivered successfully",
      order_id: orderId,
      status: "delivered"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not complete delivery"
    }, 500);
  }
}
// RIDER: UPDATE BASIC PROFILE DETAILS (Cloudflare D1)
if (url.pathname === "/api/rider/profile" && request.method === "PUT") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const name = String(body.name || "").trim().slice(0, 80);
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const upiId = String(body.upi_id || "").trim().slice(0, 120);
    const vehicleType = String(body.vehicle_type || "").trim().slice(0, 40);
    const vehicleNumber = String(body.vehicle_number || "").trim().toUpperCase().slice(0, 24);
    if (!name || phone.length !== 10 || !upiId || !vehicleType) {
      return response({ success: false, message: "Name, valid 10-digit phone, UPI ID and vehicle type are required" }, 400);
    }
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET name = ?, phone = ? WHERE id = ? AND role = 'rider'").bind(name, phone, authResult.user.id),
      env.DB.prepare("INSERT OR IGNORE INTO rider_profiles (rider_id) VALUES (?)").bind(authResult.user.id),
      env.DB.prepare("UPDATE rider_profiles SET vehicle_type = ?, vehicle_number = ?, upi_id = ?, updated_at = ? WHERE rider_id = ?").bind(vehicleType, vehicleNumber || null, upiId, now, authResult.user.id)
    ]);
    return response({ success: true, message: "Rider profile updated. It is now visible in Admin Panel." });
  } catch (error) {
    return response({ success: false, message: "Could not update rider profile" }, 500);
  }
}

// RIDER: GET OWN PROFILE (users + rider_profiles)
if (url.pathname === "/api/rider/profile" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;

  try {
    // Safe for older rider accounts created before rider_profiles existed.
    await env.DB.prepare(`
      INSERT OR IGNORE INTO rider_profiles (rider_id)
      VALUES (?)
    `).bind(authResult.user.id).run();

    const rider = await env.DB.prepare(`
      SELECT
        u.id,
        u.name,
        u.email,
        u.phone,
        u.role,
        u.status,
        u.created_at,
        u.current_latitude,
        u.current_longitude,
        rp.vehicle_type,
        rp.vehicle_number,
        rp.upi_id,
        rp.approved,
        rp.online,
        rp.suspended,
        rp.admin_note,
        rp.rating_avg,
        rp.rating_count,
        rp.kyc_status,
        rp.kyc_document_key,
        rp.created_at AS profile_created_at,
        rp.updated_at AS profile_updated_at
      FROM users u
      LEFT JOIN rider_profiles rp ON rp.rider_id = u.id
      WHERE u.id = ? AND u.role = 'rider'
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!rider) {
      return response({ success: false, message: "Rider profile not found" }, 404);
    }

    return response({ success: true, rider });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider profile" }, 500);
  }
}

// RIDER: LIST ONLY THIS RIDER'S ACTIVE ASSIGNED ORDERS
if (url.pathname === "/api/rider/orders" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const result = await env.DB.prepare(`
      SELECT o.id, o.customer_id, cu.name AS customer_name,
        cu.phone AS customer_phone, o.store_id, s.name AS store_name,
        s.address AS store_address, s.latitude AS store_latitude,
        s.longitude AS store_longitude, o.rider_id, o.status,
        o.subtotal_paise, o.delivery_fee_paise, o.total_paise,
        o.payment_status, o.payment_method, o.created_at, o.updated_at,
        o.delivery_latitude, o.delivery_longitude
      FROM orders o
      LEFT JOIN users cu ON cu.id = o.customer_id
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE o.rider_id = ?
        AND LOWER(o.status) NOT IN ('delivered', 'cancelled')
      ORDER BY o.created_at DESC
      LIMIT ?
    `).bind(authResult.user.id, limit).all();

    const orders = [];
    for (const order of (result.results || [])) {
      const itemResult = await env.DB.prepare(`
        SELECT product_id, product_name, quantity, unit_price_paise
        FROM order_items WHERE order_id = ?
      `).bind(order.id).all();
      orders.push({ ...order, items: itemResult.results || [] });
    }

    return response({ success: true, count: orders.length, orders });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider orders" }, 500);
  }
}

// RIDER: GET OWN EARNINGS ONLY
if (url.pathname === "/api/rider/earnings" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const result = await env.DB.prepare(`
      SELECT de.id, de.order_id, de.amount_paise, de.status, de.created_at,
        o.store_id, s.name AS store_name
      FROM delivery_earnings de
      LEFT JOIN orders o ON o.id = de.order_id
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE de.rider_id = ?
      ORDER BY de.created_at DESC
      LIMIT ?
    `).bind(authResult.user.id, limit).all();

    const totals = await env.DB.prepare(`
      SELECT COALESCE(SUM(amount_paise), 0) AS total_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) = 'pending' THEN amount_paise ELSE 0 END), 0) AS pending_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) = 'paid' THEN amount_paise ELSE 0 END), 0) AS paid_paise,
        COUNT(*) AS delivery_count
      FROM delivery_earnings WHERE rider_id = ?
    `).bind(authResult.user.id).first();

    return response({
      success: true,
      totals: totals || { total_paise: 0, pending_paise: 0, paid_paise: 0, delivery_count: 0 },
      count: (result.results || []).length,
      earnings: result.results || []
    });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider earnings" }, 500);
  }
}

// RIDER: UPDATE LOCATION FOR ONE ASSIGNED ORDER AND OPTIONALLY SAVE A TRAIL.
    const orderLocationMatch = url.pathname.match(/^\/api\/orders\/([^/]+)\/location$/);
    if (orderLocationMatch && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;

      try {
        const body = await request.json();
        const orderId = decodeURIComponent(orderLocationMatch[1]);
        const latitude = Number(body.latitude ?? body.lat);
        const longitude = Number(body.longitude ?? body.lng);
        const accuracy = body.accuracy == null ? null : Number(body.accuracy);
        if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
            !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
            (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 10000))) {
          return response({ success: false, message: "Invalid GPS coordinates." }, 400);
        }

        const owned = await env.DB.prepare(
          "SELECT id FROM orders WHERE id = ? AND rider_id = ? LIMIT 1"
        ).bind(orderId, authResult.user.id).first();
        if (!owned) return response({ success: false, message: "Order is not assigned to this rider." }, 403);

        const now = new Date().toISOString();
        const statements = [
          env.DB.prepare(
            "UPDATE orders SET rider_latitude = ?, rider_longitude = ?, rider_accuracy = ?, updated_at = ? WHERE id = ? AND rider_id = ?"
          ).bind(latitude, longitude, accuracy, now, orderId, authResult.user.id),
          env.DB.prepare(
            "UPDATE users SET current_latitude = ?, current_longitude = ? WHERE id = ? AND role = 'rider'"
          ).bind(latitude, longitude, authResult.user.id)
        ];
        if (body.saveTrail !== false) {
          statements.push(env.DB.prepare(
            "INSERT INTO rider_order_location_history (id, order_id, rider_id, latitude, longitude, accuracy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
          ).bind(crypto.randomUUID(), orderId, authResult.user.id, latitude, longitude, accuracy, now));
        }
        await env.DB.batch(statements);
        return response({ success: true, message: "Order location updated." });
      } catch {
        return response({ success: false, message: "Could not update order location." }, 500);
      }
    }

    // RIDER: UPDATE LIVE LOCATION
if (
  url.pathname === "/api/rider/location" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180
    ) {
      return response({
        success: false,
        message: "Invalid GPS coordinates"
      }, 400);
    }

    await env.DB.prepare(`
      UPDATE users
      SET current_latitude = ?,
          current_longitude = ?
      WHERE id = ? AND role = 'rider'
    `).bind(
      latitude,
      longitude,
      authResult.user.id
    ).run();
    const seenAt = new Date().toISOString();
    await env.DB.prepare("UPDATE rider_profiles SET last_seen = ?, gps_accuracy = ?, updated_at = ? WHERE rider_id = ?").bind(seenAt, body.accuracy == null ? null : Number(body.accuracy), seenAt, authResult.user.id).run();

    return response({
      success: true,
      message: "Rider location updated"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not update rider location"
    }, 500);
  }
}

    // PHASE 11: RIDER PAYOUT REQUESTS
    if (url.pathname === "/api/rider/payouts" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        if (request.method === "GET") {
          const [items, balance] = await Promise.all([
            env.DB.prepare(`SELECT id, amount_paise, upi_id_snapshot, status, rider_note, admin_note, reviewed_at, paid_at, payment_reference, created_at, updated_at FROM rider_payout_requests WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100`).bind(authResult.user.id).all(),
            env.DB.prepare(`SELECT COALESCE(SUM(de.amount_paise),0) AS available_paise FROM delivery_earnings de LEFT JOIN rider_payout_allocations a ON a.earning_id = de.id WHERE de.rider_id = ? AND LOWER(de.status) = 'pending' AND a.id IS NULL`).bind(authResult.user.id).first()
          ]);
          return response({ success: true, payouts: items.results || [], available_paise: balance?.available_paise || 0 });
        }
        const body = await request.json();
        const amountPaise = Number(body.amount_paise);
        const note = String(body.rider_note || "").trim();
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 100000000 || note.length > 500) {
          return response({ success: false, message: "A valid amount_paise and note up to 500 characters are required" }, 400);
        }
        const profile = await env.DB.prepare("SELECT upi_id FROM rider_profiles WHERE rider_id = ? LIMIT 1").bind(authResult.user.id).first();
        const upi = String(profile?.upi_id || "").trim();
        if (!upi || upi.length > 120 || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(upi)) {
          return response({ success: false, message: "Add a valid payout UPI ID in your rider profile first" }, 409);
        }
        const eligible = await env.DB.prepare(`SELECT de.id, de.amount_paise FROM delivery_earnings de LEFT JOIN rider_payout_allocations a ON a.earning_id = de.id WHERE de.rider_id = ? AND LOWER(de.status) = 'pending' AND a.id IS NULL ORDER BY de.created_at ASC, de.id ASC`).bind(authResult.user.id).all();
        const selected = [];
        let total = 0;
        for (const row of (eligible.results || [])) {
          if (total + Number(row.amount_paise) <= amountPaise) {
            selected.push(row);
            total += Number(row.amount_paise);
          }
          if (total === amountPaise) break;
        }
        if (total !== amountPaise || selected.length === 0) {
          return response({ success: false, code: "INSUFFICIENT_OR_UNMATCHED_BALANCE", message: "Requested amount must match available, unallocated delivery earnings", available_paise: eligible.results?.reduce((s, x) => s + Number(x.amount_paise || 0), 0) || 0 }, 409);
        }
        const now = new Date().toISOString();
        const payoutId = crypto.randomUUID();
        const statements = [env.DB.prepare(`INSERT INTO rider_payout_requests (id, rider_id, amount_paise, upi_id_snapshot, status, rider_note, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`).bind(payoutId, authResult.user.id, amountPaise, upi, note || null, now, now)];
        for (const earning of selected) statements.push(env.DB.prepare(`INSERT INTO rider_payout_allocations (id, payout_request_id, earning_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), payoutId, earning.id, Number(earning.amount_paise), now));
        await env.DB.batch(statements);
        return response({ success: true, message: "Payout request submitted for Admin review", payout_id: payoutId, amount_paise: amountPaise, allocated_earnings: selected.length }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not process payout request" }, 500);
      }
    }

    // PHASE 11: RIDER COD SETTLEMENT HISTORY / SUBMISSION
    if (url.pathname === "/api/rider/cod-settlements" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT id, amount_paise, payment_reference, rider_note, status, admin_note, verified_at, created_at, updated_at FROM rider_cod_settlements WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100`).bind(authResult.user.id).all();
          return response({ success: true, settlements: result.results || [] });
        }
        const body = await request.json();
        const amountPaise = Number(body.amount_paise);
        const reference = String(body.payment_reference || "").trim();
        const note = String(body.rider_note || "").trim();
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 250000000 || !/^[A-Za-z0-9-]{8,32}$/.test(reference) || note.length > 500) {
          return response({ success: false, message: "Valid amount_paise, UTR/reference (8-32 characters), and note are required" }, 400);
        }
        const duplicate = await env.DB.prepare("SELECT id FROM rider_cod_settlements WHERE payment_reference = ? LIMIT 1").bind(reference).first();
        if (duplicate) return response({ success: false, message: "This payment reference has already been submitted" }, 409);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await env.DB.prepare(`INSERT INTO rider_cod_settlements (id, rider_id, amount_paise, payment_reference, rider_note, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`).bind(id, authResult.user.id, amountPaise, reference, note || null, now, now).run();
        return response({ success: true, message: "COD settlement submitted for verification", settlement_id: id }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not process COD settlement" }, 500);
      }
    }

    // PHASE 11: RIDER SOS
    if (url.pathname === "/api/rider/sos" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT id, order_id, latitude, longitude, message, status, acknowledged_at, resolved_at, created_at FROM rider_sos_events WHERE rider_id = ? ORDER BY created_at DESC LIMIT 50`).bind(authResult.user.id).all();
          return response({ success: true, sos_events: result.results || [] });
        }
        const body = await request.json();
        const orderId = String(body.order_id || "").trim() || null;
        const latitude = body.latitude == null ? null : Number(body.latitude);
        const longitude = body.longitude == null ? null : Number(body.longitude);
        const message = String(body.message || "Emergency assistance requested").trim();
        if (message.length > 1000 || (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) || (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) || ((latitude === null) !== (longitude === null))) {
          return response({ success: false, message: "Invalid SOS message or GPS coordinates" }, 400);
        }
        if (orderId) {
          const owned = await env.DB.prepare("SELECT id FROM orders WHERE id = ? AND rider_id = ? LIMIT 1").bind(orderId, authResult.user.id).first();
          if (!owned) return response({ success: false, message: "Order is not assigned to this rider" }, 403);
        }
        const id = crypto.randomUUID();
        await env.DB.prepare(`INSERT INTO rider_sos_events (id, rider_id, order_id, latitude, longitude, message, status) VALUES (?, ?, ?, ?, ?, ?, 'open')`).bind(id, authResult.user.id, orderId, latitude, longitude, message || null).run();
        return response({ success: true, message: "SOS alert sent to Admin", sos_id: id }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not submit SOS alert" }, 500);
      }
    }

    // PHASE 11: RIDER ONLINE/OFFLINE AUDIT
    if (url.pathname === "/api/rider/status" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        const body = await request.json();
        if (typeof body.online !== "boolean") return response({ success: false, message: "online must be true or false" }, 400);
        if (!body.online) {
          const active = await env.DB.prepare("SELECT id FROM orders WHERE rider_id = ? AND status IN ('picked_up') LIMIT 1").bind(authResult.user.id).first();
          if (active) return response({ success: false, code: "ACTIVE_DELIVERY", message: "Complete the active delivery before going offline" }, 409);
        }
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare("UPDATE rider_profiles SET online = ?, shift_started_at = ?, updated_at = ? WHERE rider_id = ?").bind(body.online ? 1 : 0, body.online ? Number(body.shiftStartedAt || Date.now()) : 0, now, authResult.user.id),
          env.DB.prepare("INSERT INTO rider_status_events (id, rider_id, old_status, new_status, reason, changed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), authResult.user.id, body.online ? "offline" : "online", body.online ? "online" : "offline", "Rider app duty toggle", authResult.user.id, now)
        ]);
        return response({ success: true, online: body.online, message: body.online ? "You are online" : "You are offline" });
      } catch (error) {
        return response({ success: false, message: "Could not update rider status" }, 500);
      }
    }

    // PHASE 11: CUSTOMER RATES A COMPLETED RIDER DELIVERY
    if (url.pathname === "/api/orders/rider-rating" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const body = await request.json();
        const orderId = String(body.order_id || "").trim();
        const rating = Number(body.rating);
        const comment = String(body.comment || "").trim();
        if (!orderId || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length > 1000) return response({ success: false, message: "Order ID, rating from 1 to 5, and comment up to 1000 characters are required" }, 400);
        const order = await env.DB.prepare("SELECT id, rider_id, status FROM orders WHERE id = ? AND customer_id = ? LIMIT 1").bind(orderId, authResult.user.id).first();
        if (!order || !order.rider_id) return response({ success: false, message: "Order or assigned rider not found" }, 404);
        if (String(order.status).toLowerCase() !== "delivered") return response({ success: false, message: "Only delivered orders can be rated" }, 409);
        const id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO rider_ratings (id, order_id, rider_id, customer_id, rating, comment) VALUES (?, ?, ?, ?, ?, ?)").bind(id, orderId, order.rider_id, authResult.user.id, rating, comment || null).run();
        await env.DB.prepare(`UPDATE rider_profiles SET rating_avg = (SELECT AVG(rating) FROM rider_ratings WHERE rider_id = ?), rating_count = (SELECT COUNT(*) FROM rider_ratings WHERE rider_id = ?), updated_at = ? WHERE rider_id = ?`).bind(order.rider_id, order.rider_id, new Date().toISOString(), order.rider_id).run();
        return response({ success: true, message: "Rider rating submitted", rating_id: id }, 201);
      } catch (error) {
        if (String(error?.message || "").toLowerCase().includes("unique")) return response({ success: false, message: "This order has already been rated" }, 409);
        return response({ success: false, message: "Could not submit rider rating" }, 500);
      }
    }

    // PHASE 11: ADMIN PAYOUT QUEUE AND REVIEW
    if (url.pathname === "/api/admin/rider-payout-requests" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT p.*, u.name AS rider_name, u.phone AS rider_phone, u.email AS rider_email FROM rider_payout_requests p JOIN users u ON u.id = p.rider_id ORDER BY CASE p.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, p.created_at DESC LIMIT 200`).all();
          return response({ success: true, payouts: result.results || [] });
        }
        const body = await request.json();
        const payoutId = String(body.payout_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        const adminNote = String(body.admin_note || "").trim();
        const paymentReference = String(body.payment_reference || "").trim();
        if (!payoutId || !["approve", "pay", "reject"].includes(action) || adminNote.length > 1000 || paymentReference.length > 100) return response({ success: false, message: "Invalid payout review request" }, 400);
        const payout = await env.DB.prepare("SELECT id, status FROM rider_payout_requests WHERE id = ? LIMIT 1").bind(payoutId).first();
        if (!payout) return response({ success: false, message: "Payout request not found" }, 404);
        const now = new Date().toISOString();
        if (action === "approve") {
          if (payout.status !== "pending") return response({ success: false, message: "Only pending payouts can be approved" }, 409);
          await env.DB.prepare("UPDATE rider_payout_requests SET status = 'approved', admin_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(adminNote || null, authResult.user.id, now, now, payoutId).run();
        } else if (action === "pay") {
          if (!["pending", "approved"].includes(payout.status) || !paymentReference) return response({ success: false, message: "A pending/approved payout and payment reference are required" }, 409);
          const allocations = await env.DB.prepare("SELECT earning_id FROM rider_payout_allocations WHERE payout_request_id = ?").bind(payoutId).all();
          if (!allocations.results?.length) return response({ success: false, message: "Payout has no earning allocations" }, 409);
          const statements = [env.DB.prepare("UPDATE rider_payout_requests SET status = 'paid', admin_note = ?, reviewed_by = ?, reviewed_at = ?, paid_at = ?, payment_reference = ?, updated_at = ? WHERE id = ? AND status IN ('pending','approved')").bind(adminNote || null, authResult.user.id, now, now, paymentReference, now, payoutId)];
          for (const row of allocations.results) statements.push(env.DB.prepare("UPDATE delivery_earnings SET status = 'paid' WHERE id = ? AND status = 'pending'").bind(row.earning_id));
          await env.DB.batch(statements);
        } else {
          if (!["pending", "approved"].includes(payout.status)) return response({ success: false, message: "Only pending or approved payouts can be rejected" }, 409);
          await env.DB.batch([
            env.DB.prepare("UPDATE rider_payout_requests SET status = 'rejected', admin_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status IN ('pending','approved')").bind(adminNote || null, authResult.user.id, now, now, payoutId),
            env.DB.prepare("DELETE FROM rider_payout_allocations WHERE payout_request_id = ?").bind(payoutId)
          ]);
        }
        return response({ success: true, message: `Payout ${action} action completed` });
      } catch (error) {
        return response({ success: false, message: "Could not review payout request" }, 500);
      }
    }

    // PHASE 11: ADMIN COD SETTLEMENT QUEUE / REVIEW
    if (url.pathname === "/api/admin/rider-cod-settlements" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT c.*, u.name AS rider_name, u.phone AS rider_phone FROM rider_cod_settlements c JOIN users u ON u.id = c.rider_id ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END, c.created_at DESC LIMIT 200`).all();
          return response({ success: true, settlements: result.results || [] });
        }
        const body = await request.json();
        const id = String(body.settlement_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        const note = String(body.admin_note || "").trim();
        if (!id || !["verify", "reject"].includes(action) || note.length > 1000) return response({ success: false, message: "Invalid settlement review request" }, 400);
        const now = new Date().toISOString();
        const result = await env.DB.prepare("UPDATE rider_cod_settlements SET status = ?, admin_note = ?, verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(action === "verify" ? "verified" : "rejected", note || null, authResult.user.id, now, now, id).run();
        if (result.meta.changes !== 1) return response({ success: false, message: "Pending settlement not found or already reviewed" }, 409);
        return response({ success: true, message: action === "verify" ? "COD settlement verified" : "COD settlement rejected" });
      } catch (error) {
        return response({ success: false, message: "Could not review COD settlement" }, 500);
      }
    }

    // PHASE 11: ADMIN SOS QUEUE / REVIEW
    if (url.pathname === "/api/admin/rider-sos" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT s.*, u.name AS rider_name, u.phone AS rider_phone FROM rider_sos_events s JOIN users u ON u.id = s.rider_id ORDER BY CASE s.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, s.created_at DESC LIMIT 200`).all();
          return response({ success: true, sos_events: result.results || [] });
        }
        const body = await request.json();
        const id = String(body.sos_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        if (!id || !["acknowledge", "resolve", "false_alarm"].includes(action)) return response({ success: false, message: "Invalid SOS review request" }, 400);
        const now = new Date().toISOString();
        const status = action === "acknowledge" ? "acknowledged" : action === "resolve" ? "resolved" : "false_alarm";
        const update = await env.DB.prepare(`UPDATE rider_sos_events SET status = ?, acknowledged_by = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_by END, acknowledged_at = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_at END, resolved_at = CASE WHEN ? IN ('resolved','false_alarm') THEN ? ELSE resolved_at END WHERE id = ? AND status IN ('open','acknowledged')`).bind(status, status, authResult.user.id, status, now, status, now, id).run();
        if (update.meta.changes !== 1) return response({ success: false, message: "SOS event not found or already closed" }, 409);
        return response({ success: true, message: `SOS marked ${status}` });
      } catch (error) {
        return response({ success: false, message: "Could not review SOS event" }, 500);
      }
    }

    // PHASE 11: RIDER RATINGS HISTORY
    if (url.pathname === "/api/rider/ratings" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        const result = await env.DB.prepare(`SELECT r.id, r.order_id, r.rating, r.comment, r.created_at, u.name AS customer_name FROM rider_ratings r LEFT JOIN users u ON u.id = r.customer_id WHERE r.rider_id = ? ORDER BY r.created_at DESC LIMIT 100`).bind(authResult.user.id).all();
        return response({ success: true, ratings: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch rider ratings" }, 500);
      }
    }

    // ADMIN: DASHBOARD SUMMARY (read-only)
    if (url.pathname === "/api/admin/dashboard" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const [users, customers, riders, stores, products, orders, pendingEarnings] =
          await Promise.all([
            env.DB.prepare("SELECT COUNT(*) AS total FROM users").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'customer'").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'rider'").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM stores").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM products WHERE active = 1").first(),
            env.DB.prepare(`
              SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
                SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN total_paise ELSE 0 END), 0) AS paid_revenue_paise
              FROM orders
            `).first(),
            env.DB.prepare(`
              SELECT COALESCE(SUM(amount_paise), 0) AS total
              FROM delivery_earnings WHERE status = 'pending'
            `).first()
          ]);

        return response({
          success: true,
          stats: {
            totalUsers: users?.total || 0,
            totalCustomers: customers?.total || 0,
            totalRiders: riders?.total || 0,
            totalStores: stores?.total || 0,
            activeProducts: products?.total || 0,
            totalOrders: orders?.total || 0,
            pendingOrders: orders?.pending || 0,
            deliveredOrders: orders?.delivered || 0,
            cancelledOrders: orders?.cancelled || 0,
            paidRevenuePaise: orders?.paid_revenue_paise || 0,
            pendingRiderEarningsPaise: pendingEarnings?.total || 0
          }
        });
      } catch (error) {
        return response({ success: false, message: "Could not load dashboard summary" }, 500);
      }
    }

    // ADMIN: UPDATE ORDER STATUS (admin-only)
    if (url.pathname === "/api/admin/orders/status" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const body = await request.json();
        const orderId = String(body.orderId || "").trim();
        const requestedStatus = String(body.status || "").trim().toUpperCase();
        const allowedStatuses = {
          PREPARING: "preparing",
          READY_FOR_PICKUP: "ready_for_pickup",
          OUT_FOR_DELIVERY: "out_for_delivery"
        };
        const dbStatus = allowedStatuses[requestedStatus];
        if (!orderId || !dbStatus) {
          return response({ success: false, message: "Invalid order ID or status" }, 400);
        }

        const existing = await env.DB.prepare(
          "SELECT id, status, pickup_code_hash FROM orders WHERE id = ?"
        ).bind(orderId).first();
        if (!existing) {
          return response({ success: false, message: "Order not found" }, 404);
        }
        const currentStatus = String(existing.status || "").toLowerCase();
        if (["delivered", "cancelled", "picked_up"].includes(currentStatus)) {
          return response({ success: false, message: "This order status cannot be changed from the Admin quick-status action" }, 409);
        }

        const now = new Date().toISOString();
        let pickupCode = null;
        let pickupCodeHash = existing.pickup_code_hash || null;

        // Every explicit Admin READY_FOR_PICKUP action rotates the code.
        // Only the SHA-256 hash is stored; plaintext is returned once to Admin.
        if (dbStatus === "ready_for_pickup") {
          pickupCode = String(
            crypto.getRandomValues(new Uint32Array(1))[0] % 1000000
          ).padStart(6, "0");
          const hashBuffer = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(pickupCode)
          );
          pickupCodeHash = Array.from(new Uint8Array(hashBuffer))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        }

        await env.DB.prepare(
          "UPDATE orders SET status = ?, pickup_code_hash = ?, updated_at = ? WHERE id = ?"
        ).bind(dbStatus, pickupCodeHash, now, orderId).run();

        await env.DB.prepare(`
          INSERT INTO order_events
          (id, order_id, actor_id, old_status, new_status, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).bind(
          crypto.randomUUID(),
          orderId,
          authResult.user.id,
          currentStatus,
          dbStatus,
          dbStatus === "ready_for_pickup"
            ? "Admin marked order ready for pickup; pickup code generated or rotated"
            : "Admin updated order status",
          now
        ).run();

        return response({
          success: true,
          order: { id: orderId, status: dbStatus },
          ...(pickupCode ? { pickup_code: pickupCode } : {}),
          message: pickupCode
            ? "Order ready for pickup; new pickup code generated"
            : "Order status updated"
        });
      } catch (error) {
        return response({ success: false, message: "Could not update order status" }, 500);
      }
    }

    // ADMIN: LIST ORDERS (read-only)
    if (url.pathname === "/api/admin/orders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
        const result = await env.DB.prepare(`
          SELECT o.id, o.customer_id, cu.name AS customer_name,
            cu.phone AS customer_phone, o.store_id, s.name AS store_name,
            o.rider_id, ru.name AS rider_name, o.status,
            o.subtotal_paise, o.delivery_fee_paise, o.total_paise,
            o.payment_status, o.payment_method, o.transaction_id, o.payment_reference, o.created_at, o.updated_at,
            o.delivery_latitude, o.delivery_longitude, o.rider_latitude, o.rider_longitude,
            o.order_notes, o.order_notes_updated_at, o.order_notes_updated_by,
            o.emergency_alert, o.bill_printed, o.bill_printed_at
          FROM orders o
          LEFT JOIN users cu ON cu.id = o.customer_id
          LEFT JOIN stores s ON s.id = o.store_id
          LEFT JOIN users ru ON ru.id = o.rider_id
          ORDER BY o.created_at DESC
          LIMIT ?
        `).bind(limit).all();

        const orders = [];
        for (const order of (result.results || [])) {
          const itemResult = await env.DB.prepare(`
            SELECT product_id, product_name, quantity, unit_price_paise
            FROM order_items
            WHERE order_id = ?
          `).bind(order.id).all();

          orders.push({
            ...order,
            items: itemResult.results || []
          });
        }

        return response({ success: true, count: orders.length, orders });
      } catch (error) {
        return response({ success: false, message: "Could not fetch admin orders" }, 500);
      }
    }

    // ADMIN: REVIEW STORE APPLICATIONS.
if (url.pathname === "/api/admin/store-applications" && request.method === "GET") {
  const authResult = await getAuthUser(request,env); if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user,["admin"]); if (roleError) return roleError;
  try { const result = await env.DB.prepare("SELECT id,name,email,phone,cuisine,address,upi_id,latitude,longitude,status,created_at FROM store_applications ORDER BY created_at DESC LIMIT 200").all(); return response({success:true,applications:result.results||[]}); }
  catch { return response({success:false,message:"Could not load store applications"},500); }
}
if (url.pathname === "/api/admin/store-applications/review" && request.method === "POST") {
  const authResult = await getAuthUser(request,env); if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user,["admin"]); if (roleError) return roleError;
  try {
    const body = await request.json(); const applicationId=String(body.application_id||"").trim(); const decision=String(body.decision||"").toUpperCase();
    if (!applicationId || !["APPROVE","REJECT"].includes(decision)) return response({success:false,message:"application_id and APPROVE/REJECT decision required"},400);
    const app=await env.DB.prepare("SELECT * FROM store_applications WHERE id=? AND status=\u0027PENDING\u0027").bind(applicationId).first();
    if (!app) return response({success:false,message:"Pending application not found"},404);
    if (decision==="REJECT") { await env.DB.prepare("UPDATE store_applications SET status=\u0027REJECTED\u0027,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status=\u0027PENDING\u0027").bind(authResult.user.id,applicationId).run(); return response({success:true,message:"Store application rejected"}); }
    const duplicate=await env.DB.prepare("SELECT id FROM users WHERE lower(email)=? LIMIT 1").bind(app.email).first();
    if (duplicate) return response({success:false,message:"An account with this email already exists; resolve duplicate before approval"},409);
    const userId=crypto.randomUUID(); const storeId=crypto.randomUUID();
    const results=await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id,email,password_hash,name,phone,role,status) VALUES (?,?,?,?,?,\u0027store\u0027,\u0027active\u0027)").bind(userId,app.email,app.password_hash,app.name,app.phone),
      env.DB.prepare("INSERT INTO stores (id,owner_id,name,address,latitude,longitude,phone,cuisine,upi_id,status,approved,suspended,is_open) VALUES (?,?,?,?,?,?,?,?,?,\u0027pending\u0027,0,0,0)").bind(storeId,userId,app.name,app.address,app.latitude,app.longitude,app.phone,app.cuisine,app.upi_id),
      env.DB.prepare("UPDATE store_applications SET status=\u0027APPROVED\u0027,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status=\u0027PENDING\u0027").bind(authResult.user.id,applicationId)
    ]);
    if (results.some(r=>!r.success)) throw new Error("Approval batch failed");
    return response({success:true,userId,storeId,message:"Store login created; store profile remains pending until operational approval."});
  } catch { return response({success:false,message:"Could not approve store application"},500); }
}
// ADMIN: LIST STORES (read-only)
    if (url.pathname === "/api/admin/stores" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT s.id, s.owner_id, u.name AS owner_name, u.email AS owner_email,
            u.phone AS owner_phone, s.name, s.address, s.latitude, s.longitude,
            s.status, s.created_at
          FROM stores s
          LEFT JOIN users u ON u.id = s.owner_id
          ORDER BY s.created_at DESC
          LIMIT 200
        `).all();
        return response({ success: true, count: (result.results || []).length, stores: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch stores" }, 500);
      }
    }

    // ADMIN: LIST PRODUCTS (read-only)
    if (url.pathname === "/api/admin/products" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT p.id, p.store_id, s.name AS store_name, p.name,
            p.description, p.price_paise, p.stock, p.image_key,
            p.active, p.created_at
          FROM products p
          LEFT JOIN stores s ON s.id = p.store_id
          ORDER BY p.created_at DESC
          LIMIT 300
        `).all();
        return response({ success: true, count: (result.results || []).length, products: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch products" }, 500);
      }
    }

    // ADMIN: ASSIGN RIDER TO ORDER (D1)
    if (url.pathname === "/api/admin/orders/assign-rider" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const body = await request.json();
        const orderId = String(body.orderId || "").trim();
        const riderId = String(body.riderId || "").trim();
        if (!orderId || !riderId) {
          return response({ success: false, message: "orderId and riderId are required" }, 400);
        }

        const order = await env.DB.prepare(
          "SELECT id, status, rider_id FROM orders WHERE id = ?"
        ).bind(orderId).first();
        if (!order) return response({ success: false, message: "Order not found" }, 404);
        const orderStatus = String(order.status || "").toLowerCase();
        if (["delivered", "cancelled"].includes(orderStatus)) {
          return response({ success: false, message: "Delivered or cancelled orders cannot be assigned" }, 409);
        }

        const rider = await env.DB.prepare(
          "SELECT u.id, u.name, u.role, u.status, rp.approved, rp.suspended, rp.cod_assignment_restricted FROM users u LEFT JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.id = ?"
        ).bind(riderId).first();
        if (!rider || rider.role !== "rider") {
          return response({ success: false, message: "Selected rider was not found" }, 404);
        }
        if (String(rider.status || "").toLowerCase() !== "active" || Number(rider.approved) !== 1 || Number(rider.suspended) === 1) {
          return response({ success: false, message: "Selected rider is not approved and active" }, 409);
        }
        if (Number(rider.cod_assignment_restricted) === 1) {
          return response({ success: false, message: "Rider is restricted due to outstanding COD settlement" }, 409);
        }

        const now = new Date().toISOString();
        await env.DB.prepare(
          "UPDATE orders SET rider_id = ?, updated_at = ? WHERE id = ?"
        ).bind(riderId, now, orderId).run();

        await env.DB.prepare(`
          INSERT INTO order_events
          (id, order_id, actor_id, old_status, new_status, note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).bind(
          crypto.randomUUID(), orderId, authResult.user.id,
          orderStatus || null, orderStatus || null,
          "Rider assigned: " + riderId, now
        ).run();

        return response({
          success: true,
          message: "Rider assigned successfully",
          order: { id: orderId, rider_id: riderId },
          rider: { id: rider.id, name: rider.name }
        });
      } catch (error) {
        return response({ success: false, message: "Could not assign rider" }, 500);
      }
    }

    // ADMIN: LIST RIDERS (read-only)
    if (url.pathname === "/api/admin/riders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT u.id, u.name, u.email, u.phone, u.role, u.status,
            u.current_latitude, u.current_longitude, u.created_at,
            rp.vehicle_type, rp.vehicle_number, rp.upi_id,
            rp.approved, rp.online, rp.suspended, rp.admin_note,
            rp.rating_avg, rp.rating_count, rp.kyc_status,
            rp.cod_review_flagged, rp.cod_assignment_restricted, rp.cod_limit_breaches,
            rp.last_cod_breach_at, rp.cod_restriction_reason, rp.cod_auto_cleared_at, rp.cod_settlement_verified_at,
            rp.kyc_document_key, rp.created_at AS profile_created_at,
            rp.updated_at AS profile_updated_at
          FROM users u
          LEFT JOIN rider_profiles rp ON rp.rider_id = u.id
          WHERE u.role = 'rider'
          ORDER BY u.created_at DESC LIMIT 200
        `).all();
        return response({ success: true, count: (result.results || []).length, riders: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch riders" }, 500);
      }
    }

    // ADMIN: LIST CUSTOMERS (read-only)
    if (url.pathname === "/api/admin/customers" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT id, name, email, phone, role, status, created_at
          FROM users
          WHERE role = 'customer'
          ORDER BY created_at DESC
          LIMIT 300
        `).all();
        return response({ success: true, count: (result.results || []).length, customers: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch customers" }, 500);
      }
    }


    // COMPAT: original Kotlin Rider app read-only sync mapped to shared Chutki D1.
    if (url.pathname === "/api/rider/sync" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        const uid = authResult.user.id;
        const [profile, orderRows, storeRows, settingRows, payoutRows, settlementRows, ratingRows, sosRows, kycRow, agreementRow, feedbackRows] = await Promise.all([
          env.DB.prepare("SELECT u.id,u.name,u.email,u.phone,u.current_latitude,u.current_longitude,rp.vehicle_type,rp.vehicle_number,rp.upi_id,rp.approved,rp.online,rp.suspended,rp.admin_note,rp.rating_avg,rp.rating_count,rp.kyc_status,rp.shift_started_at,rp.last_seen,rp.gps_accuracy FROM users u LEFT JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.id=? AND u.role='rider'").bind(uid).first(),
          env.DB.prepare("SELECT o.id,o.customer_id,cu.name AS customer_name,cu.phone AS customer_phone,o.store_id,s.name AS store_name,s.address AS store_address,s.latitude AS store_latitude,s.longitude AS store_longitude,o.rider_id,o.status,o.subtotal_paise,o.delivery_fee_paise,o.total_paise,o.payment_status,o.payment_method,o.created_at,o.updated_at,o.delivery_latitude,o.delivery_longitude,o.rider_accepted_at,o.pickup_verified_at,o.cancellation_locked,o.delivery_otp_hash,o.delivery_otp_expires_at,o.delivery_proof_photo,o.rider_latitude,o.rider_longitude,o.distance_km,o.rider_earning_paise FROM orders o LEFT JOIN users cu ON cu.id=o.customer_id LEFT JOIN stores s ON s.id=o.store_id WHERE o.rider_id=? AND LOWER(o.status) NOT IN ('cancelled') ORDER BY o.created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,name,address,latitude,longitude,status FROM stores WHERE status='active' ORDER BY name LIMIT 300").all(),
          env.DB.prepare("SELECT key,value FROM app_settings").all(),
          env.DB.prepare("SELECT id,amount_paise,upi_id_snapshot,status,created_at,paid_at FROM rider_payout_requests WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,amount_paise,payment_reference,status,created_at FROM rider_cod_settlements WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,order_id,rating,comment,created_at FROM rider_ratings WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,order_id,message,status,created_at FROM rider_sos_events WHERE rider_id=? ORDER BY created_at DESC LIMIT 50").bind(uid).all(),
          env.DB.prepare("SELECT license_number,vehicle_reg_number,id_last4,emergency_contact_name,emergency_contact_phone,status,admin_note,id_document_photo,selfie_photo,submitted_at FROM rider_kyc_submissions WHERE rider_id=?").bind(uid).first(),
          env.DB.prepare("SELECT agreement_version,agreement_hash,accepted_at FROM rider_agreement_acceptances WHERE rider_id=? ORDER BY accepted_at DESC LIMIT 1").bind(uid).first(),
          env.DB.prepare("SELECT id,name,phone,subject,message,status,admin_reply,created_at FROM rider_feedback WHERE rider_id=? ORDER BY created_at DESC LIMIT 50").bind(uid).all()
        ]);
        if(!profile) return response({success:false,message:"Rider profile not found"},404);
        const settings={};
        for(const row of settingRows.results||[]){try{settings[row.key]=JSON.parse(row.value)}catch{settings[row.key]=Number.isFinite(Number(row.value))?Number(row.value):row.value}}
        settings.riderBaseFee=Number(settings.rider_earning_minimum_paise||2000)/100;
        settings.riderPerKmRate=Number(settings.rider_earning_extra_per_km_paise||600)/100;
        settings.riderBaseDistanceKm=Number(settings.rider_earning_included_km||2);
        settings.distanceEarningsEnabled=true;
        const stores=(storeRows.results||[]).map(s=>({id:s.id,name:s.name,address:s.address||"",lat:s.latitude,lng:s.longitude}));
        const orders=[];
        for(const o of orderRows.results||[]){
          const items=await env.DB.prepare("SELECT product_name AS name,quantity AS qty FROM order_items WHERE order_id=?").bind(o.id).all();
          const sm={placed:"PENDING",confirmed:"ACCEPTED",preparing:"PREPARING",ready_for_pickup:"READY_FOR_PICKUP",picked_up:"PICKED_UP",out_for_delivery:"OUT_FOR_DELIVERY",delivered:"DELIVERED",cancelled:"CANCELLED"};
          orders.push({orderId:o.id,customerUid:o.customer_id,restaurantId:o.store_id,phone:o.customer_phone||"",address:"",customerLat:o.delivery_latitude,customerLng:o.delivery_longitude,paymentMode:String(o.payment_method||"COD").toUpperCase(),paymentStatus:String(o.payment_status||"PENDING").toUpperCase(),status:sm[String(o.status||"").toLowerCase()]||String(o.status||"PENDING").toUpperCase(),readyForPickup:String(o.status||"").toLowerCase()==="ready_for_pickup",totalAmount:Number(o.total_paise||0)/100,deliveryCharge:Number(o.delivery_fee_paise||0)/100,deliveryUid:o.rider_id,assignedRiderId:o.rider_id,riderAccepted:!!o.rider_accepted_at,riderAcceptedAt:Date.parse(o.rider_accepted_at||"")||0,readyForPickupAt:String(o.status||"").toLowerCase()==="ready_for_pickup"?(Date.parse(o.updated_at||"")||0):0,pickupVerified:["picked_up","out_for_delivery","delivered"].includes(String(o.status||"").toLowerCase()),cancellationLocked:Number(o.cancellation_locked||0)===1||["picked_up","out_for_delivery","delivered"].includes(String(o.status||"").toLowerCase()),deliveryOtpHash:o.delivery_otp_hash||"",deliveryOtpExpiresAt:Date.parse(o.delivery_otp_expires_at||"")||0,deliveryProofPhoto:o.delivery_proof_photo||"",riderLat:o.rider_latitude,riderLng:o.rider_longitude,distanceKm:o.distance_km,riderEarning:Number(o.rider_earning_paise||0)/100,createdAt:Date.parse(o.created_at||"")||0,updatedAt:Date.parse(o.updated_at||"")||0,items:items.results||[]});
        }
        const payouts=(payoutRows.results||[]).map(p=>({id:p.id,riderUid:uid,riderName:profile.name,riderPhone:profile.phone||"",riderUpiId:p.upi_id_snapshot||profile.upi_id||"",amount:Number(p.amount_paise||0)/100,status:String(p.status||"pending").toUpperCase(),createdAt:Date.parse(p.created_at||"")||0}));
        const settlements=(settlementRows.results||[]).map(s=>({id:s.id,riderUid:uid,riderName:profile.name,amount:Number(s.amount_paise||0)/100,mode:"UPI",utr:s.payment_reference||"",status:String(s.status||"pending").toUpperCase(),createdAt:Date.parse(s.created_at||"")||0}));
        const ratings=(ratingRows.results||[]).map(x=>({id:x.id,customerName:"Customer",rating:x.rating,comment:x.comment||"",createdAt:Date.parse(x.created_at||"")||0}));
        const emergencies=(sosRows.results||[]).map(x=>({id:x.id,orderId:x.order_id||"",riderId:uid,reason:"SOS",description:x.message||"",status:String(x.status||"pending").toUpperCase(),createdAt:Date.parse(x.created_at||"")||0}));
        return response({success:true,rider:{uid:profile.id,name:profile.name,email:profile.email,phone:profile.phone||"",upiId:profile.upi_id||"",vehicle:profile.vehicle_type||profile.vehicle_number||"",approved:Number(profile.approved)===1,online:Number(profile.online)===1,accuracy:profile.gps_accuracy,lastSeen:Date.parse(profile.last_seen||"")||0,shiftStartedAt:Number(profile.shift_started_at||0),suspended:Number(profile.suspended)===1,adminNote:profile.admin_note||"",ratingAvg:Number(profile.rating_avg||5),ratingCount:Number(profile.rating_count||0),lat:profile.current_latitude,lng:profile.current_longitude,kyc:{licenseNumber:kycRow?.license_number||"",vehicleRegNumber:kycRow?.vehicle_reg_number||"",idLast4:kycRow?.id_last4||"",emergencyContactName:kycRow?.emergency_contact_name||"",emergencyContactPhone:kycRow?.emergency_contact_phone||"",kycStatus:String(kycRow?.status||profile.kyc_status||"NOT_SUBMITTED").toUpperCase(),kycNote:kycRow?.admin_note||"",idDocumentPhoto:kycRow?.id_document_photo||"",selfiePhoto:kycRow?.selfie_photo||"",submittedAt:Date.parse(kycRow?.submitted_at||"")||0},agreementAccepted:!!agreementRow,privacyPolicyAccepted:!!agreementRow,agreementAcceptedVersion:agreementRow?.agreement_version||"",agreementAcceptedHash:agreementRow?.agreement_hash||"",agreementAcceptedAt:Date.parse(agreementRow?.accepted_at||"")||0},stores,adminSettings:settings,settings,orders,ratings,feedbacks:(feedbackRows.results||[]).map(f=>({id:f.id,uid:uid,role:"RIDER",name:f.name||profile.name,phone:f.phone||profile.phone||"",subject:f.subject||"",message:f.message,status:f.status,adminReply:f.admin_reply||"",createdAt:Date.parse(f.created_at||"")||0})),emergencies,settlements,payouts});
      } catch(error) { return response({success:false,message:"Could not sync rider data"},500); }
    }


    // RIDER KYC: persist submitted details for Admin review; never approve automatically.
    if(url.pathname==="/api/rider/kyc" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const license=String(b.licenseNumber||"").trim().slice(0,40), reg=String(b.vehicleRegNumber||"").trim().slice(0,40);
      const last4=String(b.idLast4||"").replace(/\D/g,"").slice(-4), contact=String(b.emergencyContactName||"").trim().slice(0,100), phone=String(b.emergencyContactPhone||"").replace(/\D/g,"").slice(-10);
      const idPhoto=String(b.idDocumentPhoto||""), selfie=String(b.selfiePhoto||"");
      if(!license||!reg||last4.length!==4||!contact||phone.length!==10||idPhoto.length>1100000||selfie.length>1100000) return response({success:false,message:"Valid KYC details and photos (max 1.1MB each) are required"},400);
      const now=new Date(Number(b.submittedAt)||Date.now()).toISOString();
      await env.DB.prepare("INSERT INTO rider_kyc_submissions (id,rider_id,license_number,vehicle_reg_number,id_last4,emergency_contact_name,emergency_contact_phone,id_document_photo,selfie_photo,status,submitted_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(rider_id) DO UPDATE SET license_number=excluded.license_number,vehicle_reg_number=excluded.vehicle_reg_number,id_last4=excluded.id_last4,emergency_contact_name=excluded.emergency_contact_name,emergency_contact_phone=excluded.emergency_contact_phone,id_document_photo=excluded.id_document_photo,selfie_photo=excluded.selfie_photo,status='pending',submitted_at=excluded.submitted_at,updated_at=excluded.updated_at").bind(crypto.randomUUID(),a.user.id,license,reg,last4,contact,phone,idPhoto,selfie,now,new Date().toISOString()).run();
      await env.DB.prepare("UPDATE rider_profiles SET kyc_status='pending',updated_at=? WHERE rider_id=?").bind(new Date().toISOString(),a.user.id).run();
      return response({success:true,message:"KYC submitted for Admin review",kycStatus:"PENDING"},201);
    }
    if(url.pathname==="/api/rider/agreements/accept" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const version=String(b.agreementVersion||"").trim(),hash=String(b.agreementHash||"").trim();
      if(!version||version.length>40||hash.length>128)return response({success:false,message:"Agreement version and hash required"},400);
      const at=new Date(Number(b.acceptedAt)||Date.now()).toISOString();
      await env.DB.prepare("INSERT INTO rider_agreement_acceptances (id,rider_id,agreement_version,agreement_hash,agreement_title,privacy_title,accepted_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,version,hash,String(b.agreementTitle||"").slice(0,160),String(b.privacyPolicyTitle||"").slice(0,160),at).run();
      return response({success:true,message:"Agreement acceptance recorded"});
    }
    if(url.pathname==="/api/emergencies" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const ids=Array.isArray(b.orderIds)?b.orderIds.map(String).slice(0,10):[];
      const desc=String(b.description||b.reason||"Emergency assistance requested").trim().slice(0,1000);
      const lat=b.lat==null?null:Number(b.lat),lng=b.lng==null?null:Number(b.lng);
      if((lat!==null&&(!Number.isFinite(lat)||lat < -90||lat>90))||(lng!==null&&(!Number.isFinite(lng)||lng < -180||lng>180)))return response({success:false,message:"Invalid GPS coordinates"},400);
      for(const orderId of ids){const own=await env.DB.prepare("SELECT id FROM orders WHERE id=? AND rider_id=?").bind(orderId,a.user.id).first();if(!own)return response({success:false,message:"An order is not assigned to this rider"},403);}
      const idsToInsert=ids.length?ids:[null];
      const batch=idsToInsert.map(orderId=>env.DB.prepare("INSERT INTO rider_sos_events (id,rider_id,order_id,latitude,longitude,message,status) VALUES (?,?,?,?,?,?,'open')").bind(crypto.randomUUID(),a.user.id,orderId,lat,lng,desc));
      await env.DB.batch(batch);
      return response({success:true,message:"Emergency alert sent to Admin",count:batch.length},201);
    }
    if(url.pathname==="/api/feedbacks" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const subject=String(b.subject||"Support request").trim().slice(0,160),message=String(b.message||"").trim().slice(0,3000);
      if(!message)return response({success:false,message:"Feedback message required"},400);
      await env.DB.prepare("INSERT INTO rider_feedback (id,rider_id,name,phone,subject,message) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,a.user.name,a.user.phone,subject,message).run();
      return response({success:true,message:"Feedback submitted"},201);
    }
    if(url.pathname==="/api/security-logs" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      await env.DB.prepare("INSERT INTO rider_security_logs (id,rider_id,order_id,event_type,attempted_action,result) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,String(b.orderId||"").slice(0,100),String(b.eventType||"unknown").slice(0,100),String(b.attemptedAction||"").slice(0,500),String(b.result||"BLOCKED").slice(0,40)).run();
      return response({success:true},201);
    }


    // RIDER: ACCEPT ASSIGNED ORDERS. Assignment is created by Admin; rider cannot claim another rider's order.
    if(url.pathname==="/api/rider/accept-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})), ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String).filter(x=>x.length&&x.length<100))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const now=new Date().toISOString();
      const accepted=[];
      for(const id of ids){
        const o=await env.DB.prepare("SELECT id,rider_id,status FROM orders WHERE id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider: "+id},403);
        if(!["confirmed","preparing","ready_for_pickup"].includes(o.status))return response({success:false,message:"Order cannot be accepted in current status"},409);
        await env.DB.prepare("UPDATE orders SET rider_accepted_at=?,updated_at=? WHERE id=? AND rider_id=?").bind(now,now,id,a.user.id).run();
        accepted.push(id);
      }
      return response({success:true,acceptedOrderIds:accepted,acceptedAt:now});
    }
    // RIDER: PASS A PRE-PICKUP TRIP TO THE NEXT AVAILABLE APPROVED RIDER.
    if(url.pathname==="/api/rider/pass-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})), ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const rows=[];
      for(const id of ids){const o=await env.DB.prepare("SELECT id,rider_id,status FROM orders WHERE id=?").bind(id).first();if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);if(["picked_up","out_for_delivery","delivered"].includes(o.status))return response({success:false,message:"Picked-up or completed orders cannot be passed"},409);rows.push(o);}
      const lat=Number(b.fallbackLat),lng=Number(b.fallbackLng);
      const candidates=await env.DB.prepare("SELECT u.id,u.current_latitude,u.current_longitude FROM users u JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.role='rider' AND u.status='active' AND rp.approved=1 AND rp.suspended=0 AND rp.online=1 AND u.id<>? AND u.current_latitude IS NOT NULL AND u.current_longitude IS NOT NULL").bind(a.user.id).all();
      const distance=(x,y)=>{const rad=v=>v*Math.PI/180,dl=rad(x.lat-lat),dn=rad(x.lng-lng),h=Math.sin(dl/2)**2+Math.cos(rad(lat))*Math.cos(rad(x.lat))*Math.sin(dn/2)**2;return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));};
      let next=null;
      if(Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180){
        const scored=(candidates.results||[]).map(c=>({id:c.id,lat:Number(c.current_latitude),lng:Number(c.current_longitude)})).filter(c=>Number.isFinite(c.lat)&&Number.isFinite(c.lng)).map(c=>({id:c.id,d:distance(c)})).sort((x,y)=>x.d-y.d);
        next=scored[0]||null;
      }
      if(!next)return response({success:true,reassigned:false,message:"No other approved online rider is currently available"});
      const now=new Date().toISOString();
      for(const o of rows){await env.DB.prepare("UPDATE orders SET rider_id=?,rider_accepted_at=NULL,updated_at=? WHERE id=? AND rider_id=?").bind(next.id,now,o.id,a.user.id).run();await env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),o.id,a.user.id,o.status,o.status,"Rider passed trip: "+String(b.reason||"").slice(0,200),now).run();}
      return response({success:true,reassigned:true,reassignedTo:next.id});
    }
    // RIDER: START THE DELIVERY LEG AFTER VERIFIED PICKUP.
    if(url.pathname==="/api/rider/start-transit" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})),ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const now=new Date().toISOString();
      for(const id of ids){
        const o=await env.DB.prepare("SELECT id,status,rider_id FROM orders WHERE id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        if(o.status!=="picked_up"&&o.status!=="out_for_delivery")return response({success:false,message:"Pickup must be verified before starting transit"},409);
        if(o.status==="picked_up"){await env.DB.prepare("UPDATE orders SET status='out_for_delivery',updated_at=? WHERE id=? AND rider_id=? AND status='picked_up'").bind(now,id,a.user.id).run();await env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,"picked_up","out_for_delivery","Rider started delivery transit",now).run();}
      }
      return response({success:true,status:"out_for_delivery"});
    }


    // RIDER: COMPLETE MULTIPLE ASSIGNED DELIVERIES. Earnings are calculated server-side.
    if(url.pathname==="/api/rider/complete-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})),ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const settingsRows=await env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('rider_earning_minimum_paise','rider_earning_included_km','rider_earning_extra_per_km_paise')").all();
      const cfg={};for(const x of settingsRows.results||[])cfg[x.key]=Number(x.value);
      const min=Number.isFinite(cfg.rider_earning_minimum_paise)?cfg.rider_earning_minimum_paise:2000;
      const included=Number.isFinite(cfg.rider_earning_included_km)?cfg.rider_earning_included_km:2;
      const extra=Number.isFinite(cfg.rider_earning_extra_per_km_paise)?cfg.rider_earning_extra_per_km_paise:600;
      const rad=v=>v*Math.PI/180, distance=(la1,lo1,la2,lo2)=>{const d1=rad(la2-la1),d2=rad(lo2-lo1),h=Math.sin(d1/2)**2+Math.cos(rad(la1))*Math.cos(rad(la2))*Math.sin(d2/2)**2;return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));};
      const now=new Date(Number(b.delivered_at)||Date.now()).toISOString(),proof=String(b.delivery_proof_photo||"").slice(0,1000000),completed=[];
      for(const id of ids){
        const o=await env.DB.prepare("SELECT o.id,o.rider_id,o.status,o.delivery_latitude,o.delivery_longitude,s.latitude AS store_lat,s.longitude AS store_lng FROM orders o JOIN stores s ON s.id=o.store_id WHERE o.id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        if(!["picked_up","out_for_delivery"].includes(o.status))return response({success:false,message:"Order must be picked up before completion"},409);
        if(o.delivery_latitude==null||o.delivery_longitude==null||o.store_lat==null||o.store_lng==null)return response({success:false,message:"Order delivery coordinates are missing; Admin must correct the order"},409);
        const km=distance(Number(o.store_lat),Number(o.store_lng),Number(o.delivery_latitude),Number(o.delivery_longitude));
        const earning=min+Math.ceil(Math.max(0,km-included))*extra;
        const upd=await env.DB.prepare("UPDATE orders SET status='delivered',updated_at=?,delivery_proof_photo=?,distance_km=?,rider_earning_paise=? WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery')").bind(now,proof||null,km,earning,id,a.user.id).run();
        if(upd.meta.changes!==1)return response({success:false,message:"Order status changed during completion; refresh and retry"},409);
        await env.DB.batch([
          env.DB.prepare("INSERT INTO delivery_earnings (id,rider_id,order_id,amount_paise,status,created_at) VALUES (?,?,?,?,'pending',?)").bind(crypto.randomUUID(),a.user.id,id,earning,now),
          env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,o.status,"delivered","Rider marked delivery complete",now)
        ]);
        completed.push({orderId:id,earningPaise:earning,distanceKm:Number(km.toFixed(2))});
      }
      return response({success:true,completed,deliveredAt:now});
    }
    // RIDER: ORDER LIVE LOCATION UPDATE + OPTIONAL TRAIL.
    const orderLocMatch=url.pathname.match(/^\/api\/orders\/([^/]+)\/location$/);
    if(orderLocMatch && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const id=decodeURIComponent(orderLocMatch[1]),b=await request.json().catch(()=>({}));
      const lat=Number(b.lat),lng=Number(b.lng),accuracy=b.accuracy==null?null:Number(b.accuracy);
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)return response({success:false,message:"Invalid GPS coordinates"},400);
      const own=await env.DB.prepare("SELECT id,status FROM orders WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery')").bind(id,a.user.id).first();
      if(!own)return response({success:false,message:"Active order not assigned to this rider"},403);
      const now=new Date(Number(b.timestamp)||Date.now()).toISOString();
      await env.DB.prepare("UPDATE orders SET rider_latitude=?,rider_longitude=?,rider_accuracy=?,updated_at=? WHERE id=? AND rider_id=?").bind(lat,lng,accuracy,now,id,a.user.id).run();
      if(b.saveTrail===true)await env.DB.prepare("INSERT INTO rider_order_location_history (id,order_id,rider_id,latitude,longitude,accuracy,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,lat,lng,accuracy,now).run();
      return response({success:true,orderId:id,updatedAt:now});
    }


    // Original Rider app pickup verification route. The 4-digit code is deterministic from order ID,
    // matching the app's SecurityUtils.getStorePickupCode; only its SHA-256 hash is stored in D1.
    const riderPickupMatch=url.pathname.match(/^\/api\/orders\/([^/]+)\/pickup-verify$/);
    if(riderPickupMatch && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const id=decodeURIComponent(riderPickupMatch[1]),b=await request.json().catch(()=>({}));
      const codeValue=String(b.pickupCode||"").trim();
      if(!/^\d{4}$/.test(codeValue))return response({success:false,message:"4-digit store pickup code required"},400);
      let h=0;for(const ch of id)h=(Math.imul(h,31)+ch.charCodeAt(0))|0;
      const expected=String((h===-2147483648?0:Math.abs(h))%9000+1000);
      if(codeValue!==expected)return response({success:false,message:"Incorrect pickup code"},403);
      const order=await env.DB.prepare("SELECT id,status,rider_id FROM orders WHERE id=? AND rider_id=?").bind(id,a.user.id).first();
      if(!order)return response({success:false,message:"Order is not assigned to this rider"},403);
      if(order.status!=="ready_for_pickup")return response({success:false,message:"Order is not ready for pickup"},409);
      const now=new Date(Number(b.timestamp)||Date.now()).toISOString(),expiry=new Date(Number(b.deliveryOtpExpiresAt)||Date.now()+86400000).toISOString();
      const upd=await env.DB.prepare("UPDATE orders SET status='picked_up',pickup_code_hash=NULL,pickup_verified_at=?,cancellation_locked=1,delivery_otp_expires_at=?,updated_at=? WHERE id=? AND rider_id=? AND status='ready_for_pickup'").bind(now,expiry,now,id,a.user.id).run();
      if(upd.meta.changes!==1)return response({success:false,message:"Order changed; refresh and retry"},409);
      await env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,"ready_for_pickup","picked_up","4-digit pickup code verified by Rider app",now).run();
      return response({success:true,message:"Pickup verified and order locked",orderId:id,status:"picked_up"});
    }




    // ADMIN MUTATIONS: authenticated and D1-backed.
    if (url.pathname === "/api/admin/actions" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      const b = await request.json().catch(() => ({}));
      const now = new Date().toISOString(), actor = authResult.user;
      const id = (v) => String(v || "").trim().slice(0,160);
      const note = (v) => String(v || "").trim().slice(0,1000);
      const audit = (action,targetType,targetId,details={}) => env.DB.prepare(
        "INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)"
      ).bind(crypto.randomUUID(),actor.id,actor.email||"",action,targetType,targetId,JSON.stringify(details));
      try {
        if (b.action === "wallet-request-review") {
          const rid=id(b.requestId),approve=b.approve===true,operationId=crypto.randomUUID();
          const r=await env.DB.prepare("SELECT id,customer_id,type,amount_paise,status,utr FROM wallet_requests WHERE id=?").bind(rid).first();
          if(!r) return response({success:false,message:"Wallet request not found"},404);
          if(String(r.status).toUpperCase()!=="PENDING") return response({success:false,message:"Wallet request already reviewed"},409);
          const amount=Number(r.amount_paise); if(!Number.isSafeInteger(amount)||amount<=0) return response({success:false,message:"Invalid wallet amount"},400);
          const status=approve?"APPROVED":"REJECTED",type=String(r.type).toUpperCase();
          if(!["DEPOSIT","WITHDRAWAL"].includes(type)) return response({success:false,message:"Unsupported wallet request type"},400);
          const updateRequestSql = type==="WITHDRAWAL" && approve
            ? "UPDATE wallet_requests SET status=?,admin_note=?,reviewed_by=?,updated_at=? WHERE id=? AND UPPER(status)='PENDING' AND EXISTS(SELECT 1 FROM wallet_accounts WHERE customer_id=? AND balance_paise>=?)"
            : "UPDATE wallet_requests SET status=?,admin_note=?,reviewed_by=?,updated_at=? WHERE id=? AND UPPER(status)='PENDING'";
          const updateRequest = type==="WITHDRAWAL" && approve
            ? env.DB.prepare(updateRequestSql).bind(status,operationId,actor.email||actor.id,now,rid,r.customer_id,amount)
            : env.DB.prepare(updateRequestSql).bind(status,operationId,actor.email||actor.id,now,rid);
          const stmts=[updateRequest];
          if(type==="DEPOSIT" && approve){
            stmts.push(env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM wallet_requests WHERE id=? AND status='APPROVED' AND admin_note=?) ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(r.customer_id,amount,now,rid,operationId));
            stmts.push(env.DB.prepare("INSERT OR IGNORE INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,?,?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM wallet_requests WHERE id=? AND status='APPROVED' AND admin_note=?)").bind(crypto.randomUUID(),r.customer_id,amount,"Wallet deposit approved (UTR: "+String(r.utr||"")+")","WALLET_REQUEST",rid,actor.id,now,rid,operationId));
          } else if(type==="WITHDRAWAL" && approve){
            stmts.push(env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=? AND changes()=1 AND EXISTS(SELECT 1 FROM wallet_requests WHERE id=? AND status='APPROVED' AND admin_note=?)").bind(amount,now,r.customer_id,amount,rid,operationId));
            stmts.push(env.DB.prepare("INSERT OR IGNORE INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'DEBIT',?,?,?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM wallet_requests WHERE id=? AND status='APPROVED' AND admin_note=?)").bind(crypto.randomUUID(),r.customer_id,amount,"Wallet withdrawal approved","WALLET_REQUEST",rid,actor.id,now,rid,operationId));
          }
          stmts.push(audit("WALLET_REQUEST_"+status,"wallet_request",rid,{amount_paise:amount,type}));
          const out=await env.DB.batch(stmts);
          if(out[0]?.meta?.changes!==1) return response({success:false,message:type==="WITHDRAWAL"&&approve?"Insufficient wallet balance or request already reviewed":"Wallet request changed; refresh and retry"},409);
          return response({success:true,status});
        }
        if (b.action === "wallet-adjust") {
          const uid=id(b.customerId),amount=Math.round(Number(b.amount)*100),kind=String(b.kind||"").toUpperCase();
          if(!uid||!Number.isSafeInteger(amount)||amount<=0||!["CREDIT","DEBIT"].includes(kind)) return response({success:false,message:"Invalid wallet adjustment"},400);
          const txid=crypto.randomUUID(),reason=note(b.reason)||"Admin wallet adjustment";
          if(kind==="CREDIT"){
            await env.DB.batch([
              env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) VALUES(?,?,?) ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(uid,amount,now),
              env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(txid,uid,kind,amount,reason,"ADMIN",txid,actor.id,now),
              audit("WALLET_CREDIT","customer",uid,{amount_paise:amount})
            ]);
          } else {
            const out=await env.DB.batch([
              env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(amount,now,uid,amount),
              env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1").bind(txid,uid,kind,amount,reason,"ADMIN",txid,actor.id,now),
              audit("WALLET_DEBIT","customer",uid,{amount_paise:amount})
            ]);
            if(out[0]?.meta?.changes!==1) return response({success:false,message:"Insufficient wallet balance"},409);
          }
          return response({success:true});
        }
        if (b.action === "store-payout-create") {
          const sid=id(b.storeId),amount=Math.round(Number(b.amount)*100),ref=note(b.reference);
          if(!sid||!Number.isSafeInteger(amount)||amount<=0) return response({success:false,message:"Invalid store payout"},400);
          const pid=crypto.randomUUID();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO store_payouts(id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at) VALUES(?, ?, ?, 'PAID', ?, ?, ?, ?, ?, ?, ?)").bind(pid,sid,amount,ref,String(b.mode||"UPI"),note(b.adminNote),actor.id,now,now,now),
            audit("STORE_PAYOUT_CREATED","store_payout",pid,{storeId:sid,amount_paise:amount})
          ]);
          return response({success:true,payoutId:pid});
        }
        if (b.action === "payout-update") {
          const kind=String(b.kind||"").toLowerCase(),pid=id(b.payoutId),status=String(b.status||"").toUpperCase(),mode=String(b.mode||"UPI").toUpperCase();
          if(!pid||!["rider","store"].includes(kind)||!["PAID","REJECTED","PENDING"].includes(status)||!["UPI","CASH","BANK"].includes(mode)) return response({success:false,message:"Invalid payout update"},400);
          const paymentNote=note(b.adminNote)||(status==="PAID"?"Paid via "+mode:"");
          const sql=kind==="rider"
            ? "UPDATE rider_payout_requests SET status=?,payment_reference=?,admin_note=?,reviewed_by=?,reviewed_at=?,paid_at=CASE WHEN ?='PAID' THEN ? ELSE paid_at END,updated_at=? WHERE id=?"
            : "UPDATE store_payouts SET status=?,payment_reference=?,payment_mode=CASE WHEN ?='PAID' THEN ? ELSE payment_mode END,admin_note=?,paid_at=CASE WHEN ?='PAID' THEN ? ELSE paid_at END,updated_at=? WHERE id=?";
          const statement=kind==="rider"
            ? env.DB.prepare(sql).bind(status.toLowerCase(),note(b.reference),paymentNote,actor.id,now,status,now,now,pid)
            : env.DB.prepare(sql).bind(status,note(b.reference),status,mode,paymentNote,status,now,now,pid);
          const res=await statement.run();
          if(!res.meta.changes) return response({success:false,message:"Payout not found"},404);
          await audit("PAYOUT_"+status,kind+"_payout",pid,{reference:note(b.reference),mode});
          return response({success:true});
        }
        if (b.action === "cod-settlement-record") {
          const riderId=id(b.riderId),amount=Math.round(Number(b.amount)*100),ref=note(b.reference)||"ADMIN_CASH_COLLECT";
          if(!riderId||!Number.isSafeInteger(amount)||amount<=0) return response({success:false,message:"Invalid rider settlement"},400);
          const rid=crypto.randomUUID();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO rider_cod_settlements(id,rider_id,amount_paise,payment_reference,rider_note,status,admin_note,verified_by,verified_at,created_at,updated_at) VALUES(?,?,?,?,?,'verified',?,?,?, ?,?)").bind(rid,riderId,amount,ref,"Admin recorded settlement",note(b.adminNote),actor.email||actor.id,now,now,now),
            env.DB.prepare("UPDATE rider_profiles SET cod_review_flagged=CASE WHEN ?=1 THEN 0 ELSE cod_review_flagged END,cod_assignment_restricted=CASE WHEN ?=1 THEN 0 ELSE cod_assignment_restricted END,cod_restriction_reason=CASE WHEN ?=1 THEN '' ELSE cod_restriction_reason END,cod_settlement_verified_at=CASE WHEN ?=1 THEN ? ELSE cod_settlement_verified_at END,cod_auto_cleared_at=CASE WHEN ?=1 THEN ? ELSE cod_auto_cleared_at END,updated_at=? WHERE rider_id=?").bind(b.clearRestriction?1:0,b.clearRestriction?1:0,b.clearRestriction?1:0,b.clearRestriction?1:0,now,b.clearRestriction?1:0,now,now,riderId),
            audit("COD_SETTLEMENT_RECORDED","rider_cod_settlement",rid,{riderId,amount_paise:amount,reference:ref})
          ]);
          return response({success:true,settlementId:rid});
        }
        if (b.action === "cod-settlement") {
          const sid=id(b.settlementId),status=String(b.status||"APPROVED").toUpperCase();
          if(!sid||!["APPROVED","VERIFIED","REJECTED","PENDING"].includes(status)) return response({success:false,message:"Invalid settlement"},400);
          const dbStatus=status==="APPROVED"||status==="VERIFIED"?"verified":status.toLowerCase();
          const res=await env.DB.prepare("UPDATE rider_cod_settlements SET status=?,admin_note=?,verified_by=?,verified_at=CASE WHEN ?='verified' THEN ? ELSE verified_at END,updated_at=? WHERE id=?").bind(dbStatus,note(b.adminNote),actor.email||actor.id,dbStatus,now,now,sid).run();
          if(!res.meta.changes) return response({success:false,message:"Settlement not found"},404);
          await audit("COD_SETTLEMENT_"+status,"rider_cod_settlement",sid,{});
          return response({success:true});
        }
        if (b.action === "rider-cod-restriction") {
          const uid=id(b.riderId),flag=b.flag===true,restrict=b.restrict===true;
          if(!uid) return response({success:false,message:"Rider ID required"},400);
          const res=await env.DB.prepare("UPDATE rider_profiles SET cod_review_flagged=?,cod_assignment_restricted=?,cod_limit_breaches=?,last_cod_breach_at=?,cod_restriction_reason=?,cod_auto_cleared_at=?,cod_settlement_verified_at=CASE WHEN ?=1 THEN ? ELSE cod_settlement_verified_at END,updated_at=? WHERE rider_id=?").bind(flag?1:0,restrict?1:0,Math.max(0,Number(b.breaches)||0),flag?now:null,note(b.reason),flag?null:now,flag?0:1,now,now,uid).run();
          if(!res.meta.changes) return response({success:false,message:"Rider profile not found"},404);
          await audit(restrict?"RIDER_COD_RESTRICTED":flag?"RIDER_COD_FLAGGED":"RIDER_COD_CLEARED","rider",uid,{reason:note(b.reason)});
          return response({success:true});
        }
        if (b.action === "store-update") {
          const sid=id(b.storeId),v=b.value||{};
          if(!sid) return response({success:false,message:"Store ID required"},400);
          const res=await env.DB.prepare("UPDATE stores SET name=?,address=?,latitude=?,longitude=?,phone=?,cuisine=?,upi_id=?,hours=?,image_url=?,location_link=?,admin_note=?,approved=?,is_open=?,suspended=?,status=CASE WHEN ?=1 THEN 'suspended' WHEN ?=1 THEN 'active' ELSE 'pending' END,updated_at=? WHERE id=?").bind(note(v.name),note(v.address),v.lat==null?null:Number(v.lat),v.lng==null?null:Number(v.lng),note(v.phone),note(v.cuisine),note(v.upiId),note(v.hours),note(v.imageUrl),note(v.locationLink),note(v.adminNote),v.approved?1:0,v.isOpen?1:0,v.suspended?1:0,v.suspended?1:0,v.approved?1:0,now,sid).run();
          if(!res.meta.changes) return response({success:false,message:"Store not found"},404);
          await audit("STORE_UPDATED","store",sid,{});
          return response({success:true});
        }
        if (b.action === "product-save") {
          const sid=id(b.storeId),pid=id(b.productId)||crypto.randomUUID(),v=b.value||{};
          const price=Math.round(Number(v.price)*100),mrp=Math.round(Number(v.mrp||0)*100),stock=Math.max(0,Math.floor(Number(v.stockQty||0)));
          if(!sid||!note(v.name)||!Number.isSafeInteger(price)||price<=0) return response({success:false,message:"Invalid product details"},400);
          const status=String(v.approvalStatus|| (v.adminApproved?"APPROVED":"PENDING")).toUpperCase();
          await env.DB.prepare("INSERT INTO products(id,store_id,name,description,price_paise,mrp_paise,discount_percent,stock,image_key,active,category,search_keywords,available,admin_approved,approval_status,rejection_reason,approved_at,approved_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,price_paise=excluded.price_paise,mrp_paise=excluded.mrp_paise,discount_percent=excluded.discount_percent,stock=excluded.stock,image_key=excluded.image_key,active=excluded.active,category=excluded.category,search_keywords=excluded.search_keywords,available=excluded.available,admin_approved=excluded.admin_approved,approval_status=excluded.approval_status,rejection_reason=excluded.rejection_reason,approved_at=excluded.approved_at,approved_by=excluded.approved_by,updated_at=excluded.updated_at").bind(pid,sid,note(v.name),note(v.description),price,mrp,Math.max(0,Number(v.discountPercent)||0),stock,note(v.imageUrl),v.available===false?0:1,v.category?note(v.category):"",note(v.searchKeywords),v.available===false?0:1,v.adminApproved?1:0,status,note(v.rejectionReason),v.adminApproved?now:null,v.adminApproved?(actor.email||actor.id):null,now).run();
          await audit("PRODUCT_SAVED","product",pid,{storeId:sid});
          return response({success:true,productId:pid});
        }
        if (b.action === "product-review") {
          const pid=id(b.productId),approve=b.approve===true;
          const res=await env.DB.prepare("UPDATE products SET admin_approved=?,approval_status=?,rejection_reason=?,approved_at=?,approved_by=?,rejected_at=?,rejected_by=?,active=?,updated_at=? WHERE id=?").bind(approve?1:0,approve?"APPROVED":"REJECTED",approve?"":note(b.reason),approve?now:null,approve?(actor.email||actor.id):null,approve?null:now,approve?null:(actor.email||actor.id),approve?1:0,now,pid).run();
          if(!res.meta.changes) return response({success:false,message:"Product not found"},404);
          await audit(approve?"PRODUCT_APPROVED":"PRODUCT_REJECTED","product",pid,{reason:note(b.reason)});
          return response({success:true});
        }
        if (b.action === "product-availability") {
          const pid=id(b.productId),available=b.available===true;
          const res=await env.DB.prepare("UPDATE products SET available=?,active=?,updated_at=? WHERE id=?").bind(available?1:0,available?1:0,now,pid).run();
          if(!res.meta.changes) return response({success:false,message:"Product not found"},404);
          await audit("PRODUCT_AVAILABILITY_CHANGED","product",pid,{available});
          return response({success:true});
        }
        if (b.action === "product-delete") {
          const pid=id(b.productId); if(!pid) return response({success:false,message:"Product ID required"},400);
          const res=await env.DB.prepare("DELETE FROM products WHERE id=?").bind(pid).run();
          if(!res.meta.changes) return response({success:false,message:"Product not found"},404);
          await audit("PRODUCT_DELETED","product",pid,{});
          return response({success:true});
        }
        if (b.action === "customer-update") {
          const uid=id(b.customerId),v=b.value||{};
          const hasName=Object.prototype.hasOwnProperty.call(v,"name"),hasPhone=Object.prototype.hasOwnProperty.call(v,"phone");
          const hasReason=Object.prototype.hasOwnProperty.call(v,"restrictionReason"),hasNote=Object.prototype.hasOwnProperty.call(v,"restrictionNote"),hasExpiry=Object.prototype.hasOwnProperty.call(v,"restrictionExpiresAt");
          const res=await env.DB.prepare("UPDATE users SET name=CASE WHEN ?=1 THEN ? ELSE name END,phone=CASE WHEN ?=1 THEN ? ELSE phone END,status=?,restriction_reason=CASE WHEN ?=1 THEN ? ELSE restriction_reason END,restriction_note=CASE WHEN ?=1 THEN ? ELSE restriction_note END,restriction_expires_at=CASE WHEN ?=1 THEN ? ELSE restriction_expires_at END WHERE id=? AND role='customer'").bind(hasName?1:0,note(v.name),hasPhone?1:0,note(v.phone),v.blocked?"blocked":"active",hasReason?1:0,note(v.restrictionReason),hasNote?1:0,note(v.restrictionNote),hasExpiry?1:0,v.restrictionExpiresAt?new Date(Number(v.restrictionExpiresAt)).toISOString():null,uid).run();
          if(!res.meta.changes) return response({success:false,message:"Customer not found"},404);
          await audit("CUSTOMER_UPDATED","customer",uid,{blocked:!!v.blocked,restricted:!!v.restrictionReason});
          return response({success:true});
        }
        if (b.action === "order-cancel-refund") {
          const oid=id(b.orderId),refund=b.refund===true,reason=note(b.reason)||"Cancelled by Admin";
          const o=await env.DB.prepare("SELECT id,customer_id,total_paise,status FROM orders WHERE id=?").bind(oid).first();
          if(!o) return response({success:false,message:"Order not found"},404);
          if(["delivered","cancelled"].includes(String(o.status).toLowerCase())) return response({success:false,message:"Order is already completed or cancelled"},409);
          const stmts=[env.DB.prepare("UPDATE orders SET status='cancelled',payment_status=CASE WHEN ?=1 THEN 'refunded' ELSE payment_status END,cancelled_by='ADMIN',cancel_reason=?,updated_at=? WHERE id=? AND LOWER(status) NOT IN ('delivered','cancelled')").bind(refund?1:0,reason,now,oid)];
          if(refund && o.customer_id && Number(o.total_paise)>0){
            const amount=Number(o.total_paise);
            stmts.push(env.DB.prepare("INSERT OR IGNORE INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),o.customer_id,"CREDIT",amount,"Refund for cancelled order "+oid,"ORDER_REFUND",oid,actor.id,now));
            stmts.push(env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(o.customer_id,amount,now));
          }
          stmts.push(audit("ORDER_CANCELLED","order",oid,{refund,amount_paise:refund?Number(o.total_paise):0}));
          const out=await env.DB.batch(stmts);
          if(out[0]?.meta?.changes!==1) return response({success:false,message:"Order changed; refresh and retry"},409);
          return response({success:true,refunded:refund});
        }
        if (b.action === "order-note-update") {
          const oid=id(b.orderId),value=note(b.note);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET order_notes=?,order_notes_updated_at=?,order_notes_updated_by=?,updated_at=? WHERE id=?").bind(value,now,actor.email||actor.id,now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found"},404);
          await audit("ORDER_NOTE_UPDATED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "upi-payment-review") {
          const oid=id(b.orderId),approve=b.approve===true,reason=note(b.reason)||"UPI proof rejected by Admin";
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET payment_status=?,status=CASE WHEN ?=1 THEN status ELSE 'cancelled' END,cancelled_by=CASE WHEN ?=1 THEN cancelled_by ELSE 'ADMIN_FRAUD_CHECK' END,cancel_reason=CASE WHEN ?=1 THEN cancel_reason ELSE ? END,updated_at=? WHERE id=? AND LOWER(status) NOT IN ('delivered','cancelled')").bind(approve?"paid":"rejected",approve?1:0,approve?1:0,approve?1:0,reason,now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found or no longer reviewable"},409);
          await audit(approve?"UPI_PAYMENT_VERIFIED":"UPI_PAYMENT_REJECTED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "feedback-resolve") {
          const fid=id(b.feedbackId),reply=note(b.reply);
          if(!fid) return response({success:false,message:"Feedback ID required"},400);
          const res=await env.DB.prepare("UPDATE rider_feedback SET status='resolved',admin_reply=? WHERE id=?").bind(reply,fid).run();
          if(!res.meta.changes) return response({success:false,message:"Feedback not found"},404);
          await audit("FEEDBACK_RESOLVED","rider_feedback",fid,{});
          return response({success:true});
        }
        if (b.action === "bill-printed") {
          const oid=id(b.orderId);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET bill_printed=1,bill_printed_at=?,updated_at=? WHERE id=?").bind(now,now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found"},404);
          await audit("ORDER_BILL_PRINTED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "order-emergency-clear") {
          const oid=id(b.orderId);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET emergency_alert=0,updated_at=? WHERE id=?").bind(now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found"},404);
          await audit("ORDER_EMERGENCY_CLEARED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "order-refund") {
          const oid=id(b.orderId);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const order=await env.DB.prepare("SELECT id,customer_id,total_paise,status,payment_status FROM orders WHERE id=?").bind(oid).first();
          if(!order) return response({success:false,message:"Order not found"},404);
          if(String(order.status).toLowerCase()!=="cancelled"||String(order.payment_status).toLowerCase()!=="paid") return response({success:false,message:"Only cancelled, paid orders can be refunded; refresh the order first"},409);
          const amount=Number(order.total_paise);
          if(!Number.isSafeInteger(amount)||amount<=0||!order.customer_id) return response({success:false,message:"Order refund amount or customer is invalid"},400);
          const refundId=crypto.randomUUID();
          const out=await env.DB.batch([
            env.DB.prepare("UPDATE orders SET payment_status='refunded',updated_at=? WHERE id=? AND LOWER(status)='cancelled' AND LOWER(payment_status)='paid'").bind(now,oid),
            env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,?,?, ?,?,? WHERE changes()=1").bind(refundId,order.customer_id,amount,"Refund for cancelled order "+oid,"ORDER_REFUND",oid,actor.id,now),
            env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(order.customer_id,amount,now),
            audit("ORDER_REFUNDED","order",oid,{amount_paise:amount,refundId})
          ]);
          if(out[0]?.meta?.changes!==1) return response({success:false,message:"Order was already refunded or changed; refresh and retry"},409);
          return response({success:true,refundId,amount_paise:amount});
        }
        return response({success:false,message:"Unknown admin action"},400);
      } catch (error) {
        return response({success:false,message:"Admin action failed: "+String(error?.message||error).slice(0,240)},500);
      }
    }

    // ADMIN DASHBOARD DATA (read-only D1 projection for legacy Admin UI panels).
    if (url.pathname === "/api/admin/dashboard-data" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        const [stores, products, customers, settlements, storePayouts, riderPayouts, walletRequests, feedbacks] = await Promise.all([
          env.DB.prepare("SELECT s.id,s.owner_id,s.name,s.address,s.latitude,s.longitude,s.status,s.created_at,s.phone,s.cuisine,s.upi_id,s.hours,s.image_url,s.location_link,s.admin_note,s.approved,s.is_open,s.suspended,u.name AS owner_name,u.email AS owner_email,u.phone AS owner_phone FROM stores s LEFT JOIN users u ON u.id=s.owner_id ORDER BY s.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT p.id,p.store_id,p.name,p.description,p.price_paise,p.mrp_paise,p.discount_percent,p.stock,p.image_key,p.active,p.category,p.search_keywords,p.available,p.admin_approved,p.approval_status,p.rejection_reason,p.approved_at,p.approved_by,p.rejected_at,p.rejected_by,p.updated_at,p.created_at,s.name AS store_name FROM products p LEFT JOIN stores s ON s.id=p.store_id ORDER BY p.created_at DESC LIMIT 1000").all(),
          env.DB.prepare("SELECT u.id,u.name,u.email,u.phone,u.status,u.created_at,u.restriction_reason,u.restriction_note,u.restriction_expires_at,COALESCE(w.balance_paise,0) AS balance_paise FROM users u LEFT JOIN wallet_accounts w ON w.customer_id=u.id WHERE u.role='customer' ORDER BY u.created_at DESC LIMIT 1000").all(),
          env.DB.prepare("SELECT cs.id,cs.rider_id,u.name AS rider_name,u.phone AS rider_phone,cs.amount_paise,cs.payment_reference,cs.rider_note,cs.status,cs.admin_note,cs.created_at,cs.updated_at FROM rider_cod_settlements cs LEFT JOIN users u ON u.id=cs.rider_id ORDER BY cs.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT sp.id,sp.store_id,s.name AS store_name,sp.amount_paise,sp.status,sp.payment_reference,sp.payment_mode,sp.admin_note,sp.created_at,sp.paid_at FROM store_payouts sp LEFT JOIN stores s ON s.id=sp.store_id ORDER BY sp.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT pr.id,pr.rider_id,u.name AS rider_name,u.phone AS rider_phone,pr.amount_paise,pr.upi_id_snapshot,pr.status,pr.rider_note,pr.admin_note,pr.payment_reference,pr.created_at,pr.paid_at FROM rider_payout_requests pr LEFT JOIN users u ON u.id=pr.rider_id ORDER BY pr.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT wr.id,wr.customer_id,u.name AS customer_name,u.phone AS customer_phone,wr.type,wr.amount_paise,wr.utr,wr.payout_upi_id,wr.status,wr.admin_note,wr.created_at FROM wallet_requests wr LEFT JOIN users u ON u.id=wr.customer_id ORDER BY wr.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT f.id,f.rider_id AS user_id,'RIDER' AS role,f.name,f.phone,f.subject,f.message,f.status,f.admin_reply,f.created_at FROM rider_feedback f UNION ALL SELECT cf.id,cf.customer_id AS user_id,'CUSTOMER' AS role,u.name,u.phone,cf.subject,cf.message,cf.status,cf.admin_reply,cf.created_at FROM customer_feedback cf LEFT JOIN users u ON u.id=cf.customer_id ORDER BY created_at DESC LIMIT 500").all()
        ]);
        return response({
          success:true,
          stores:stores.results||[], products:products.results||[], customers:customers.results||[],
          settlements:settlements.results||[], storePayouts:storePayouts.results||[],
          riderPayouts:riderPayouts.results||[], walletRequests:walletRequests.results||[],
          feedbacks:feedbacks.results||[]
        });
      } catch (error) {
        return response({success:false,message:"Could not load Admin dashboard data from D1"},500);
      }
    }

    // ADMIN CONFIG DOCUMENT API (D1). Restricted to non-financial admin configuration.
    if (url.pathname === "/api/admin/documents" && ["GET","POST","DELETE"].includes(request.method)) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      const allowed = (p) => typeof p === "string" && p.length > 0 && p.length <= 240 &&
        /^(admin\/(settings|securityConfig|securityLogs|dismissedThreats|serviceAreaConfig|smartAutoSettleConfig|scheduledReportConfig|reportDispatchLogs|serviceAreas)(\/[^\/]+)*|publicSettings)$/.test(p);
      try {
        if (request.method === "GET") {
          const path = url.searchParams.get("path"), prefix = url.searchParams.get("prefix");
          if (path) {
            if (!allowed(path)) return response({success:false,message:"Document path is not allowed"},400);
            const row = await env.DB.prepare("SELECT path,value_json,updated_by,updated_at FROM admin_documents WHERE path=?").bind(path).first();
            return response({success:true,path,value:row ? JSON.parse(row.value_json) : null,exists:!!row});
          }
          if (prefix === "admin/" || prefix === "publicSettings") {
            const pattern = prefix === "admin/" ? "admin/%" : "publicSettings";
            const rows = await env.DB.prepare("SELECT path,value_json,updated_by,updated_at FROM admin_documents WHERE path LIKE ? ORDER BY path LIMIT 500").bind(pattern).all();
            const documents = {};
            for (const row of rows.results || []) documents[row.path] = JSON.parse(row.value_json);
            return response({success:true,documents});
          }
          return response({success:false,message:"path or allowed prefix is required"},400);
        }
        const body = await request.json().catch(()=>({}));
        const path = String(body.path || "");
        if (!allowed(path)) return response({success:false,message:"Document path is not allowed"},400);
        if (request.method === "POST") {
          if (!Object.prototype.hasOwnProperty.call(body,"value")) return response({success:false,message:"value is required"},400);
          const valueJson = JSON.stringify(body.value);
          if (valueJson.length > 200000) return response({success:false,message:"Document exceeds 200 KB"},413);
          const existing = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(path).first();
          const nextValue = body.mode === "update" && existing ? {...JSON.parse(existing.value_json), ...body.value} : body.value;
          await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP").bind(path,JSON.stringify(nextValue),authResult.user.id).run();
          await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),authResult.user.id,authResult.user.email||"","ADMIN_DOCUMENT_SAVE","document",path,JSON.stringify({path,mode:body.mode||"set"})).run();
          return response({success:true,path,value:nextValue});
        }
        await env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(path).run();
        await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),authResult.user.id,authResult.user.email||"","ADMIN_DOCUMENT_DELETE","document",path,JSON.stringify({path})).run();
        return response({success:true,path});
      } catch (error) {
        return response({success:false,message:"Admin document operation failed"},500);
      }
    }


    // CUSTOMER: PUBLIC SETTINGS. Only the Admin-approved public projection is exposed.
    if (url.pathname === "/api/public-settings" && request.method === "GET") {
      try {
        const row = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first();
        let settings = {};
        try { settings = row?.value_json ? JSON.parse(row.value_json) : {}; } catch { settings = {}; }
        return response({success:true,settings:settings&&typeof settings==="object"&&!Array.isArray(settings)?settings:{}});
      } catch (error) {
        return response({success:false,message:"Could not load public settings"},500);
      }
    }

    // CUSTOMER: PUBLIC APPROVED CATALOG. Never expose pending or suspended inventory.
    if (url.pathname === "/api/catalog" && request.method === "GET") {
      try {
        const [stores, products] = await Promise.all([
          env.DB.prepare("SELECT id,name,address,latitude,longitude,phone,cuisine,hours,image_url,location_link,is_open FROM stores WHERE status='active' AND approved=1 AND suspended=0 ORDER BY name LIMIT 200").all(),
          env.DB.prepare("SELECT p.id,p.store_id,p.name,p.description,p.price_paise,p.mrp_paise,p.discount_percent,p.stock,p.image_key,p.category,p.search_keywords,p.available,s.name AS store_name FROM products p INNER JOIN stores s ON s.id=p.store_id WHERE s.status='active' AND s.approved=1 AND s.suspended=0 AND p.active=1 AND p.available=1 AND p.admin_approved=1 AND lower(COALESCE(p.approval_status,''))='approved' AND p.stock>0 ORDER BY p.category,p.name LIMIT 1000").all()
        ]);
        return response({success:true,stores:stores.results||[],products:products.results||[]});
      } catch (error) {
        return response({success:false,message:"Could not load approved catalog"},500);
      }
    }

    // CUSTOMER: READ OWN PROFILE.
    if (url.pathname === "/api/customer/profile" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const profile = await env.DB.prepare("SELECT address,location_link,referral_code,referred_by FROM customer_profiles WHERE customer_id=? LIMIT 1").bind(authResult.user.id).first();
        const location = await env.DB.prepare("SELECT current_latitude,current_longitude FROM users WHERE id=? AND role='customer' LIMIT 1").bind(authResult.user.id).first();
        return response({success:true,user:{id:authResult.user.id,name:authResult.user.name,email:authResult.user.email,phone:authResult.user.phone,role:authResult.user.role},profile:profile?{...profile,latitude:location?.current_latitude??null,longitude:location?.current_longitude??null}:{address:'',location_link:'',referral_code:'',referred_by:'',latitude:location?.current_latitude??null,longitude:location?.current_longitude??null}});
      } catch (error) {
        return response({success:false,message:"Could not load customer profile"},500);
      }
    }

    // CUSTOMER: UPDATE OWN PROFILE ONLY.
    if (url.pathname === "/api/customer/profile" && request.method === "PUT") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const body = await request.json();
        const name = String(body.name||"").trim().slice(0,100);
        const phone = String(body.phone||"").replace(/[^0-9]/g,"").slice(-10);
        const address = String(body.address||"").trim().slice(0,500);
        const locationLink = String(body.location_link||"").trim().slice(0,500);
        const lat = body.latitude == null ? null : Number(body.latitude);
        const lng = body.longitude == null ? null : Number(body.longitude);
        if (name.length<2 || !/^[6-9][0-9]{9}$/.test(phone) || address.length<5) {
          return response({success:false,message:"Valid name, 10-digit Indian phone and delivery address are required"},400);
        }
        if ((lat!==null && (!Number.isFinite(lat)||lat < -90||lat>90)) || (lng!==null && (!Number.isFinite(lng)||lng < -180||lng>180))) {
          return response({success:false,message:"Invalid delivery coordinates"},400);
        }
        const conflict=await env.DB.prepare("SELECT id FROM users WHERE phone=? AND id<>? LIMIT 1").bind(phone,authResult.user.id).first();
        if(conflict) return response({success:false,message:"Mobile number is already in use"},409);
        const now=new Date().toISOString();
        const referralCode="GB"+String(authResult.user.id).replace(/[^A-Za-z0-9]/g,"").slice(0,6).toUpperCase();
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET name=?,phone=?,current_latitude=?,current_longitude=? WHERE id=? AND role='customer'").bind(name,phone,lat,lng,authResult.user.id),
          env.DB.prepare("INSERT INTO customer_profiles(customer_id,address,location_link,referral_code,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(customer_id) DO UPDATE SET address=excluded.address,location_link=excluded.location_link,referral_code=COALESCE(customer_profiles.referral_code,excluded.referral_code),updated_at=excluded.updated_at").bind(authResult.user.id,address,locationLink,referralCode,now)
        ]);
        return response({success:true,message:"Profile updated"});
      } catch (error) {
        return response({success:false,message:"Could not update customer profile"},500);
      }
    }

    // CUSTOMER: WALLET BALANCE AND LEDGER. All amounts are integer paise.
    if (url.pathname === "/api/customer/wallet" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const [account,transactions,requests]=await Promise.all([
          env.DB.prepare("SELECT balance_paise FROM wallet_accounts WHERE customer_id=?").bind(authResult.user.id).first(),
          env.DB.prepare("SELECT id,type,amount_paise,note,reference_type,reference_id,created_at FROM wallet_transactions WHERE customer_id=? ORDER BY created_at DESC LIMIT 100").bind(authResult.user.id).all(),
          env.DB.prepare("SELECT id,type,amount_paise,utr,payout_upi_id,status,admin_note,created_at,updated_at FROM wallet_requests WHERE customer_id=? ORDER BY created_at DESC LIMIT 50").bind(authResult.user.id).all()
        ]);
        return response({success:true,balance_paise:Number(account?.balance_paise||0),transactions:transactions.results||[],requests:requests.results||[]});
      } catch (error) {
        return response({success:false,message:"Could not load wallet"},500);
      }
    }

    // CUSTOMER: SUBMIT A WALLET REQUEST. Requests remain pending until Admin review.
    if (url.pathname === "/api/customer/wallet/requests" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const body=await request.json();
        const type=String(body.type||"").toUpperCase();
        const amount=Number(body.amount_paise);
        const utr=String(body.utr||"").replace(/\s/g,"").slice(0,40);
        const payoutUpiId=String(body.payout_upi_id||"").trim().slice(0,100);
        if(!["DEPOSIT","WITHDRAWAL"].includes(type)||!Number.isSafeInteger(amount)||amount<100||amount>1000000) {
          return response({success:false,message:"Choose a valid request type and amount between ₹1 and ₹10,000"},400);
        }
        if(type==="DEPOSIT" && !/^[A-Za-z0-9]{8,40}$/.test(utr)) return response({success:false,message:"Enter a valid UTR/reference number"},400);
        if(type==="WITHDRAWAL" && !/^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,64}$/.test(payoutUpiId)) return response({success:false,message:"Enter a valid UPI ID for withdrawal"},400);
        if(type==="DEPOSIT") {
          const duplicate=await env.DB.prepare("SELECT id FROM wallet_requests WHERE lower(utr)=lower(?) AND type='DEPOSIT' AND status IN ('PENDING','APPROVED') LIMIT 1").bind(utr).first();
          if(duplicate) return response({success:false,message:"This UTR has already been submitted"},409);
        }
        const id=crypto.randomUUID();
        let result;
        if(type==="WITHDRAWAL") {
          // Reserve against all pending withdrawals in the same SQL statement.
          // Concurrent requests cannot both spend the same available balance.
          result=await env.DB.prepare("INSERT INTO wallet_requests(id,customer_id,type,amount_paise,utr,payout_upi_id,status,created_at,updated_at) SELECT ?,?,'WITHDRAWAL',?,'',?,'PENDING',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP WHERE COALESCE((SELECT balance_paise FROM wallet_accounts WHERE customer_id=?),0)-COALESCE((SELECT SUM(amount_paise) FROM wallet_requests WHERE customer_id=? AND type='WITHDRAWAL' AND status='PENDING'),0)>=?").bind(id,authResult.user.id,amount,payoutUpiId,authResult.user.id,authResult.user.id,amount).run();
        } else {
          result=await env.DB.prepare("INSERT INTO wallet_requests(id,customer_id,type,amount_paise,utr,payout_upi_id,status,created_at,updated_at) VALUES(?,?,'DEPOSIT',?,?,'','PENDING',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").bind(id,authResult.user.id,amount,utr).run();
        }
        if(Number(result?.meta?.changes||0)!==1) return response({success:false,message:"Insufficient available wallet balance after pending withdrawals"},409);
        return response({success:true,requestId:id,status:"PENDING"},201);
      } catch (error) {
        if(String(error?.message||"").toLowerCase().includes("unique")) return response({success:false,message:"This UTR has already been submitted"},409);
        return response({success:false,message:"Could not submit wallet request"},500);
      }
    }

    // CUSTOMER: FAVORITES.
    if (url.pathname === "/api/customer/favorites" && ["GET","POST","DELETE"].includes(request.method)) {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        if(request.method==="GET") {
          const rows=await env.DB.prepare("SELECT f.product_id,f.created_at,p.name,p.price_paise,p.mrp_paise,p.image_key,p.store_id FROM customer_favorites f INNER JOIN products p ON p.id=f.product_id WHERE f.customer_id=? AND p.active=1 ORDER BY f.created_at DESC LIMIT 300").bind(authResult.user.id).all();
          return response({success:true,favorites:rows.results||[]});
        }
        const body=await request.json();
        const productId=String(body.product_id||"").trim();
        if(!productId) return response({success:false,message:"Product ID is required"},400);
        if(request.method==="POST") {
          const product=await env.DB.prepare("SELECT id FROM products WHERE id=? AND active=1 AND available=1 AND admin_approved=1 AND lower(COALESCE(approval_status,''))='approved' LIMIT 1").bind(productId).first();
          if(!product) return response({success:false,message:"Approved product not found"},404);
          await env.DB.prepare("INSERT OR IGNORE INTO customer_favorites(customer_id,product_id) VALUES(?,?)").bind(authResult.user.id,productId).run();
          return response({success:true});
        }
        await env.DB.prepare("DELETE FROM customer_favorites WHERE customer_id=? AND product_id=?").bind(authResult.user.id,productId).run();
        return response({success:true});
      } catch (error) {
        return response({success:false,message:"Could not update favorites"},500);
      }
    }

    // CUSTOMER: REQUEST A REFUND REVIEW. No client-side wallet credit is allowed.
    if (url.pathname === "/api/customer/refunds" && ["GET","POST"].includes(request.method)) {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        if(request.method==="GET") {
          const rows=await env.DB.prepare("SELECT id,order_id,amount_paise,reason,status,admin_note,created_at,updated_at FROM refund_requests WHERE customer_id=? ORDER BY created_at DESC LIMIT 100").bind(authResult.user.id).all();
          return response({success:true,refunds:rows.results||[]});
        }
        const body=await request.json();
        const orderId=String(body.order_id||"").trim();
        const reason=String(body.reason||"").trim().slice(0,1000);
        if(!orderId||reason.length<5) return response({success:false,message:"Order ID and a reason are required"},400);
        const order=await env.DB.prepare("SELECT id,total_paise,status,payment_status FROM orders WHERE id=? AND customer_id=? LIMIT 1").bind(orderId,authResult.user.id).first();
        if(!order) return response({success:false,message:"Order not found"},404);
        if(!["cancelled","delivered"].includes(String(order.status).toLowerCase())) return response({success:false,message:"Refund review can be requested only for cancelled or delivered orders"},409);
        if(String(order.payment_status).toLowerCase()==="refunded") return response({success:false,message:"This order has already been refunded"},409);
        const id=crypto.randomUUID();
        await env.DB.prepare("INSERT INTO refund_requests(id,order_id,customer_id,amount_paise,reason,status,created_at,updated_at) VALUES(?,?,?,?,?,'PENDING',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").bind(id,orderId,authResult.user.id,Number(order.total_paise||0),reason).run();
        return response({success:true,refundId:id,status:"PENDING"},201);
      } catch (error) {
        return response({success:false,message:"Could not submit refund request"},500);
      }
    }

    // CUSTOMER: READ OWN FEEDBACK.
    if (url.pathname === "/api/customer/feedback" && request.method === "GET") {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        const rows=await env.DB.prepare("SELECT id,subject,message,status,admin_reply,created_at,updated_at FROM customer_feedback WHERE customer_id=? ORDER BY created_at DESC LIMIT 100").bind(authResult.user.id).all();
        return response({success:true,feedback:rows.results||[]});
      } catch (error) {
        return response({success:false,message:"Could not load feedback"},500);
      }
    }

    // CUSTOMER: FEEDBACK.
    if (url.pathname === "/api/customer/feedback" && request.method === "POST") {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        const body=await request.json();
        const subject=String(body.subject||"").trim().slice(0,120);
        const message=String(body.message||"").trim().slice(0,2000);
        if(subject.length<3||message.length<5) return response({success:false,message:"Subject and feedback message are required"},400);
        const id=crypto.randomUUID();
        await env.DB.prepare("INSERT INTO customer_feedback(id,customer_id,subject,message,status,created_at) VALUES(?,?,?,?,'OPEN',CURRENT_TIMESTAMP)").bind(id,authResult.user.id,subject,message).run();
        return response({success:true,feedbackId:id},201);
      } catch (error) {
        return response({success:false,message:"Could not submit feedback"},500);
      }
    }



    // CUSTOMER: ACTIVATE CHUTKI PLUS. Debit and membership are committed together.
    if (url.pathname === "/api/customer/membership/activate" && request.method === "POST") {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        const body=await request.json();
        // Price and validity are controlled only by Admin settings, never by client payload.
        const priceSetting=await env.DB.prepare("SELECT value FROM app_settings WHERE key='chutki_plus_price_paise' LIMIT 1").first();
        const daysSetting=await env.DB.prepare("SELECT value FROM app_settings WHERE key='chutki_plus_validity_days' LIMIT 1").first();
        const amount=Math.round(Number(priceSetting?.value));
        const days=Math.round(Number(daysSetting?.value));
        if(!Number.isSafeInteger(amount)||amount<100||amount>1000000||!Number.isInteger(days)||days<1||days>365) return response({success:false,message:"Chutki Plus is not configured by Admin yet"},503);
        const now=new Date(),nowIso=now.toISOString();
        const existing=await env.DB.prepare("SELECT expires_at,status FROM customer_memberships WHERE customer_id=? LIMIT 1").bind(authResult.user.id).first();
        if(existing && String(existing.status).toUpperCase()==="ACTIVE" && Date.parse(existing.expires_at)>Date.now()) return response({success:false,message:"Chutki Plus is already active"},409);
        const expires=new Date(Date.now()+days*86400000).toISOString();
        const txId=crypto.randomUUID();
        const debit=env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(amount,nowIso,authResult.user.id,amount);
        const ledger=env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'DEBIT',?,'Chutki Plus membership','CUSTOMER_MEMBERSHIP',?, ?, ? WHERE changes()=1").bind(txId,authResult.user.id,amount,authResult.user.id,authResult.user.id,nowIso);
        const membership=env.DB.prepare("INSERT INTO customer_memberships(customer_id,plan_code,starts_at,expires_at,status,updated_at) SELECT ?,'CHUTKI_PLUS',?,?, 'ACTIVE',? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET plan_code='CHUTKI_PLUS',starts_at=excluded.starts_at,expires_at=excluded.expires_at,status='ACTIVE',updated_at=excluded.updated_at").bind(authResult.user.id,nowIso,expires,nowIso);
        const results=await env.DB.batch([debit,ledger,membership]);
        if(Number(results?.[0]?.meta?.changes||0)!==1) return response({success:false,message:"Insufficient wallet balance"},409);
        return response({success:true,starts_at:nowIso,expires_at:expires});
      } catch(error) {
        return response({success:false,message:"Could not activate Chutki Plus"},500);
      }
    }

    // CUSTOMER: ADD A RIDER TIP. Wallet debit, ledger and order amount update are atomic.
    if (url.pathname === "/api/customer/rider-tip" && request.method === "POST") {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        const body=await request.json();
        const orderId=String(body.order_id||"").trim();
        const amount=Math.round(Number(body.amount_paise));
        const payVia=String(body.pay_via||"WALLET").toUpperCase();
        if(!orderId||!Number.isSafeInteger(amount)||amount<500||amount>50000||!["WALLET","DOORSTEP"].includes(payVia)) return response({success:false,message:"Invalid rider tip"},400);
        const order=await env.DB.prepare("SELECT id,rider_id,status FROM orders WHERE id=? AND customer_id=? LIMIT 1").bind(orderId,authResult.user.id).first();
        if(!order||!order.rider_id) return response({success:false,message:"Order or assigned rider not found"},404);
        if(!["delivered","out_for_delivery","picked_up","in_transit"].includes(String(order.status||"").toLowerCase())) return response({success:false,message:"Tip is available only after rider assignment"},409);
        const now=new Date().toISOString(),tipId=crypto.randomUUID();
        const stmts=[];
        if(payVia==="WALLET") {
          stmts.push(env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(amount,now,authResult.user.id,amount));
          stmts.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'DEBIT',?,'Rider tip','RIDER_TIP',?,?,? WHERE changes()=1").bind(tipId,authResult.user.id,amount,orderId,authResult.user.id,now));
        }
        stmts.push(env.DB.prepare("UPDATE orders SET rider_tip_paise=COALESCE(rider_tip_paise,0)+?,total_paise=total_paise+?,updated_at=? WHERE id=? AND customer_id=? AND rider_id IS NOT NULL").bind(amount,amount,now,orderId,authResult.user.id));
        const results=await env.DB.batch(stmts);
        if(payVia==="WALLET" && Number(results?.[0]?.meta?.changes||0)!==1) return response({success:false,message:"Insufficient wallet balance"},409);
        if(Number(results?.[results.length-1]?.meta?.changes||0)!==1) return response({success:false,message:"Order could not be updated"},409);
        return response({success:true,tip_paise:amount});
      } catch(error) {
        return response({success:false,message:"Could not add rider tip"},500);
      }
    }

    // CUSTOMER: CANCEL ONLY ELIGIBLE OWN ORDERS. Pickup/dispatch cancellation is Admin-only.
    if (url.pathname === "/api/orders/cancel" && request.method === "POST") {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        const body=await request.json();
        const ids=Array.isArray(body.order_ids)?[...new Set(body.order_ids.map(x=>String(x).trim()).filter(Boolean))].slice(0,10):[];
        const reason=String(body.reason||"Ordered by mistake").trim().slice(0,120);
        if(!ids.length||reason.length<3) return response({success:false,message:"Order IDs and cancellation reason are required"},400);
        const rows=await env.DB.prepare(`SELECT id,status,cancellation_locked FROM orders WHERE customer_id=? AND id IN (${ids.map(()=>"?").join(",")})`).bind(authResult.user.id,...ids).all();
        if((rows.results||[]).length!==ids.length) return response({success:false,message:"One or more orders were not found"},404);
        if((rows.results||[]).some(o=>Number(o.cancellation_locked||0)===1||!["placed","confirmed"].includes(String(o.status||"").toLowerCase()))) return response({success:false,message:"Order is already preparing, picked up or dispatched. Only Admin can cancel now."},409);
        const now=new Date().toISOString(),stmts=[];
        for(const row of rows.results||[]) {
          stmts.push(env.DB.prepare("UPDATE orders SET status='cancelled',cancelled_by='CUSTOMER',cancel_reason=?,updated_at=? WHERE id=? AND customer_id=? AND status IN ('placed','confirmed') AND cancellation_locked=0").bind(reason,now,row.id,authResult.user.id));
          stmts.push(env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) SELECT ?,?,?,?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),row.id,authResult.user.id,row.status,"cancelled",reason,now));
        }
        const results=await env.DB.batch(stmts);
        for(let n=0;n<results.length;n+=2) if(Number(results[n]?.meta?.changes||0)!==1) return response({success:false,message:"Order status changed during cancellation. Refresh and retry."},409);
        return response({success:true,cancelled_order_ids:ids});
      } catch(error) {
        return response({success:false,message:"Could not cancel order"},500);
      }
    }


    // CUSTOMER: ONLY RIDERS ASSIGNED TO THIS CUSTOMER'S ACTIVE ORDERS.
    if (url.pathname === "/api/customer/assigned-riders" && request.method === "GET") {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        const rows=await env.DB.prepare("SELECT DISTINCT u.id,u.name,u.phone,r.vehicle_type,r.rating_avg,r.rating_count,r.online,r.approved,r.suspended FROM orders o INNER JOIN users u ON u.id=o.rider_id INNER JOIN rider_profiles r ON r.rider_id=u.id WHERE o.customer_id=? AND o.rider_id IS NOT NULL AND lower(o.status) NOT IN ('delivered','cancelled') LIMIT 50").bind(authResult.user.id).all();
        const riders={};
        for(const r of rows.results||[]) riders[r.id]={name:r.name||"Delivery Partner",phone:r.phone||"",vehicle:r.vehicle_type||"",ratingAvg:Number(r.rating_avg||0),ratingCount:Number(r.rating_count||0),online:Number(r.online)===1,approved:Number(r.approved)===1,suspended:Number(r.suspended)===1};
        return response({success:true,riders});
      } catch(error) {
        return response({success:false,message:"Could not load assigned riders"},500);
      }
    }

    // CUSTOMER: SAVED STORES (D1 only; customer can mutate only own rows).
    if (url.pathname === "/api/customer/saved-stores" && ["GET","POST","DELETE"].includes(request.method)) {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        if(request.method==="GET") {
          const rows=await env.DB.prepare("SELECT f.store_id,f.created_at,s.name,s.address,s.image_key,s.latitude,s.longitude FROM customer_store_favorites f INNER JOIN stores s ON s.id=f.store_id WHERE f.customer_id=? AND s.status='active' AND s.approved=1 AND s.suspended=0 ORDER BY f.created_at DESC LIMIT 200").bind(authResult.user.id).all();
          return response({success:true,stores:rows.results||[]});
        }
        const body=await request.json();
        const storeId=String(body.store_id||"").trim();
        if(!storeId) return response({success:false,message:"Store ID is required"},400);
        if(request.method==="POST") {
          const store=await env.DB.prepare("SELECT id FROM stores WHERE id=? AND status='active' AND approved=1 AND suspended=0 LIMIT 1").bind(storeId).first();
          if(!store) return response({success:false,message:"Approved store not found"},404);
          await env.DB.prepare("INSERT OR IGNORE INTO customer_store_favorites(customer_id,store_id) VALUES(?,?)").bind(authResult.user.id,storeId).run();
        } else {
          await env.DB.prepare("DELETE FROM customer_store_favorites WHERE customer_id=? AND store_id=?").bind(authResult.user.id,storeId).run();
        }
        return response({success:true});
      } catch(error) {
        return response({success:false,message:"Could not update saved stores"},500);
      }
    }

    // CUSTOMER: ACCOUNT DELETION REQUEST (30-day grace period; no client-side record deletion).
    if (url.pathname === "/api/customer/account-deletion" && ["GET","POST","DELETE"].includes(request.method)) {
      const authResult=await getAuthUser(request,env);
      if(authResult.error) return authResult.error;
      const roleError=checkRole(authResult.user,["customer"]);
      if(roleError) return roleError;
      try {
        if(request.method==="GET") {
          const row=await env.DB.prepare("SELECT requested_at,scheduled_for,cancelled_at FROM customer_account_deletion_requests WHERE customer_id=? LIMIT 1").bind(authResult.user.id).first();
          return response({success:true,request:row||null});
        }
        if(request.method==="DELETE") {
          await env.DB.prepare("UPDATE customer_account_deletion_requests SET cancelled_at=? WHERE customer_id=? AND cancelled_at IS NULL").bind(new Date().toISOString(),authResult.user.id).run();
          return response({success:true,message:"Account deletion request cancelled"});
        }
        const now=new Date();
        const scheduled=new Date(now.getTime()+30*24*60*60*1000);
        await env.DB.prepare("INSERT INTO customer_account_deletion_requests(customer_id,requested_at,scheduled_for,cancelled_at) VALUES(?,?,?,NULL) ON CONFLICT(customer_id) DO UPDATE SET requested_at=excluded.requested_at,scheduled_for=excluded.scheduled_for,cancelled_at=NULL").bind(authResult.user.id,now.toISOString(),scheduled.toISOString()).run();
        return response({success:true,scheduled_for:scheduled.toISOString()});
      } catch(error) {
        return response({success:false,message:"Could not update account deletion request"},500);
      }
    }

    return response({
      success: false,
      message: "API endpoint not found"
    }, 404);
  }
};