import { cookies } from "next/headers";
import { randomBytes, createHmac, timingSafeEqual } from "crypto";

const SECRET = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || process.env.ENCRYPTION_KEY || "profitcalc-oauth-secret-fallback-key";

/** Issue a one-time nonce cookie; returns the nonce to embed in `state`. */
export async function issueOAuthNonce(cookieName: string): Promise<string> {
  const nonce = randomBytes(32).toString("hex");
  try {
    const store = await cookies();
    store.set(cookieName, nonce, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 600, // 10 minutes
    });
  } catch {
    // Non-fatal if called in an environment without cookies() support
  }
  return nonce;
}

/** Encode a payload + nonce as the OAuth `state` param with cryptographic signature. */
export function encodeOAuthState(
  payload: Record<string, unknown>,
  nonce: string
): string {
  const ts = Date.now();
  const raw = JSON.stringify({ ...payload, nonce, ts });
  const sig = createHmac("sha256", SECRET).update(raw).digest("hex");
  return Buffer.from(JSON.stringify({ d: raw, s: sig })).toString("base64url");
}

interface StateWithNonce {
  nonce?: string;
  ts?: number;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Verify the `state`: HMAC signature AND the one-time nonce cookie are
 * both required. The cookie is what binds the callback to the browser
 * that started the flow (CSRF defence); the HMAC alone only proves we
 * minted the state for *someone*, so accepting a missing/replayed
 * cookie would let an attacker replay a captured state into their own
 * session. The cookie is deleted on every verification attempt that
 * finds it, making each nonce single-use. Unsigned/legacy state is
 * rejected — every caller issues via issueOAuthNonce+encodeOAuthState.
 */
export async function verifyOAuthState<T extends Record<string, unknown>>(
  cookieName: string,
  state: string | null
): Promise<(T & StateWithNonce) | null> {
  if (!state) return null;
  try {
    const rawState = Buffer.from(state, "base64url").toString("utf8");
    const parsed = JSON.parse(rawState);

    if (!parsed || typeof parsed.d !== "string" || typeof parsed.s !== "string") {
      return null;
    }
    const expectedSig = createHmac("sha256", SECRET).update(parsed.d).digest("hex");
    if (!safeEqual(expectedSig, parsed.s)) return null;

    const decoded = JSON.parse(parsed.d) as T & StateWithNonce;
    if (!decoded || typeof decoded.nonce !== "string" || !decoded.nonce) return null;
    // Expiry (15 minutes max); a missing/future timestamp is not fresh.
    if (
      typeof decoded.ts !== "number" ||
      Date.now() - decoded.ts > 15 * 60 * 1000 ||
      decoded.ts > Date.now() + 60 * 1000
    ) {
      return null;
    }

    const store = await cookies();
    const cookieNonce = store.get(cookieName)?.value;
    if (!cookieNonce) return null; // cookie required — no fallback
    store.delete(cookieName); // single-use, even on mismatch
    if (!safeEqual(cookieNonce, decoded.nonce)) return null;

    return decoded;
  } catch {
    return null;
  }
}
