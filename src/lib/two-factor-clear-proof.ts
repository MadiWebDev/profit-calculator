/**
 * Server-issued "clear proof" for the 2FA session flags.
 *
 * Why this exists: the session flags twoFactorPending /
 * twoFactorSetupRequired live in the JWT, and the client asks for them
 * to be cleared via useSession().update(). Honouring that request on
 * the client's word alone meant anyone holding a pending session
 * (password only, no code) could clear the flags with a crafted
 * session update and bypass 2FA entirely.
 *
 * Now the server issues a short-lived HMAC-signed proof ONLY after a
 * real check succeeds (TOTP/recovery verify, trusted-device check, or
 * 2FA enable), and both jwt callbacks (edge base in auth.config.ts and
 * Node in auth.ts, which delegates to the base) clear flags only when
 * a valid proof for that exact user and scope is presented:
 *   scope "pending" — may clear twoFactorPending only
 *   scope "setup"   — may clear twoFactorPending AND
 *                     twoFactorSetupRequired (enable completion only)
 *
 * Edge-safe: Web Crypto (crypto.subtle) only, no Node imports, so the
 * middleware runtime verifies exactly the same way as Node. The
 * signature is plain hex HMAC-SHA256 of the payload with
 * AUTH_SECRET/NEXTAUTH_SECRET — byte-identical to Node's
 * createHmac("sha256", secret).update(payload).digest("hex") — which
 * the tests prove in both directions.
 *
 * Replay limit (honest): proofs are not single-use. Within the
 * <=5-minute window a proof could be replayed, but only to re-clear
 * the same user's same flags, and only by someone already holding
 * that user's valid (pending) session — i.e. no wider access than
 * the successful check already granted. There is no server-side
 * nonce store that both runtimes could consume, so we do not claim
 * single-use.
 *
 * Fail closed: missing secret, malformed token, wrong user, wrong
 * scope, tampering, or expiry all verify as null and clear nothing.
 */

export type TwoFactorClearScope = "pending" | "setup";

export const TWO_FACTOR_CLEAR_PROOF_TTL_MS = 5 * 60 * 1000;

function secret(): string {
  return process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || "";
}

function base64UrlEncode(text: string): string {
  // Payload is ASCII by construction (userId is URI-encoded, the rest
  // is fixed words, digits and hex), so btoa is safe here.
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(token: string): string | null {
  try {
    const b64 = token.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return atob(padded);
  } catch {
    return null;
  }
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacKey(): Promise<CryptoKey | null> {
  const s = secret();
  if (!s || !globalThis.crypto?.subtle) return null;
  return globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(s),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function payloadFor(userId: string, scope: TwoFactorClearScope, expMs: number): string {
  return `2faclear:${encodeURIComponent(userId)}:${scope}:${expMs}`;
}

/**
 * Issue a proof. Server-side only (call sites are API routes after a
 * successful check). Throws if no secret is configured — callers must
 * fail the request rather than claim success without a proof.
 * ttlMs is clamped to the 5-minute maximum.
 */
export async function signTwoFactorClearProof(
  userId: string,
  scope: TwoFactorClearScope,
  ttlMs: number = TWO_FACTOR_CLEAR_PROOF_TTL_MS,
): Promise<string> {
  const key = await hmacKey();
  if (!key) throw new Error("AUTH_SECRET is required for 2FA clear proofs");
  const exp = Date.now() + Math.min(ttlMs, TWO_FACTOR_CLEAR_PROOF_TTL_MS);
  const payload = payloadFor(userId, scope, exp);
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return base64UrlEncode(`${payload}:${bytesToHex(sig)}`);
}

/**
 * Verify a proof for this user. Returns the scope it authorizes, or
 * null for anything invalid. Never throws.
 */
export async function verifyTwoFactorClearProof(
  proof: unknown,
  userId: unknown,
): Promise<TwoFactorClearScope | null> {
  try {
    if (typeof proof !== "string" || !proof || typeof userId !== "string" || !userId) return null;
    const decoded = base64UrlDecode(proof);
    if (!decoded) return null;
    const parts = decoded.split(":");
    if (parts.length !== 5 || parts[0] !== "2faclear") return null;
    const [, uidEnc, scope, expStr, sigHex] = parts;
    if (scope !== "pending" && scope !== "setup") return null;
    let uid: string;
    try {
      uid = decodeURIComponent(uidEnc);
    } catch {
      return null;
    }
    if (uid !== userId) return null;
    const exp = Number(expStr);
    const now = Date.now();
    if (!Number.isFinite(exp) || exp <= now) return null;
    // Defence in depth: never honour a proof minted far into the
    // future, even if correctly signed.
    if (exp > now + TWO_FACTOR_CLEAR_PROOF_TTL_MS + 60 * 1000) return null;
    const sig = hexToBytes(sigHex);
    if (!sig) return null;
    const key = await hmacKey();
    if (!key) return null;
    const payload = payloadFor(uid, scope, exp);
    // Rebuild from parsed fields so a non-canonical encoding of the
    // same fields cannot verify against a different signed payload.
    if (decoded !== `${payload}:${sigHex}`) return null;
    const ok = await globalThis.crypto.subtle.verify(
      "HMAC",
      key,
      sig as BufferSource,
      new TextEncoder().encode(payload),
    );
    return ok ? scope : null;
  } catch {
    return null;
  }
}
