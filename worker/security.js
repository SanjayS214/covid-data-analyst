// =====================================================================
// SECURITY HELPERS (added after Fred's security review)
//   - admin passcode check: constant-time, minimum length, lockout after wrong guesses
//   - AI budget: counts real AI calls per hour (fails CLOSED if storage is missing)
//   - per-visitor rate limits on public routes
//   - safe errors: the browser gets a short message + reference id, details go to the logs
// =====================================================================

export const AI_CALLS_PER_HOUR = 80; // every Gemini call counts, not just requests
const MIN_PASSCODE_LENGTH = 12;
const MAX_FAILED_GUESSES = 5; // per visitor, per 15 minutes
const LOCKOUT_SECONDS = 900;

// An error whose message is safe to show the user.
export class PublicError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
    this.public = true;
  }
}

export function visitorId(request) {
  return request.headers.get("CF-Connecting-IP") || "local";
}

// ---------- admin passcode ----------
async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text))));
}

// Compare two secrets without leaking timing information (both are hashed to 32 bytes first).
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Throws a PublicError unless the request carries the correct admin passcode. */
export async function requireAdmin(request, env, supplied) {
  const secret = env.ADMIN_PASSCODE;
  if (!secret) throw new PublicError("Admin actions are disabled: ADMIN_PASSCODE is not set.", 503);
  if (secret.length < MIN_PASSCODE_LENGTH)
    throw new PublicError(`Admin actions are disabled: ADMIN_PASSCODE must be at least ${MIN_PASSCODE_LENGTH} characters.`, 503);
  if (!env.REPORTS) throw new PublicError("Admin actions are disabled: storage is not set up.", 503);

  const key = `lockout:${visitorId(request)}`;
  const fails = Number(await env.REPORTS.get(key)) || 0;
  if (fails >= MAX_FAILED_GUESSES) throw new PublicError("Too many wrong passcodes. Try again in 15 minutes.", 429);

  const given = supplied ?? request.headers.get("x-admin-passcode") ?? "";
  if (!(await sameSecret(given, secret))) {
    await env.REPORTS.put(key, String(fails + 1), { expirationTtl: LOCKOUT_SECONDS });
    throw new PublicError("Wrong passcode.", 403);
  }
}

// ---------- AI budget (one count per real AI call) ----------
export async function spendAiCall(env) {
  // Fail CLOSED: without storage we can't count, so we don't allow AI calls at all.
  if (!env.REPORTS) throw new PublicError("AI is disabled because usage limits are not configured.", 503);
  const key = `aibudget:${new Date().toISOString().slice(0, 13)}`; // one counter per hour
  const used = Number(await env.REPORTS.get(key)) || 0;
  if (used >= AI_CALLS_PER_HOUR) throw new PublicError("The AI analyst has reached its hourly limit. Please try again later.", 429);
  await env.REPORTS.put(key, String(used + 1), { expirationTtl: 7200 });
}

// ---------- per-visitor rate limit (Cloudflare Rate Limiting binding) ----------
export async function limitVisitor(limiter, request, label) {
  if (!limiter) return; // binding not configured (e.g. in tests); KV budget still applies to AI
  const { success } = await limiter.limit({ key: `${label}:${visitorId(request)}` });
  if (!success) throw new PublicError("Too many requests. Please slow down and try again in a minute.", 429);
}

// ---------- safe error responses ----------
export function errorResponse(err) {
  if (err?.public) return jsonResponse({ error: err.message }, err.status || 400);
  const ref = crypto.randomUUID().slice(0, 8);
  console.error(`[error ${ref}]`, err?.detail || err?.message || err);
  return jsonResponse({ error: `Something went wrong on our side (reference ${ref}).` }, 500);
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}
