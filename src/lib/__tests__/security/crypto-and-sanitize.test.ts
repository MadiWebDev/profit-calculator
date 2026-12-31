import { describe, it, expect } from "vitest";
import { encryptV2, decryptV2, decryptAny, loadKeyring, isV2Ciphertext } from "@/lib/encryption-v2";
import { sanitizeMongo, containsMongoOperator } from "@/lib/sanitize-mongo";
import { neutralizeCsvCell, toCsv } from "@/lib/csv-injection";

const KEYRING = loadKeyring({
  ...process.env,
  ENCRYPTION_KEYS_JSON: JSON.stringify({ v1: "a".repeat(64), v2: "b".repeat(64) }),
  ENCRYPTION_CURRENT_KEY_ID: "v2",
} as NodeJS.ProcessEnv);

describe("AES-256-GCM versioned encryption (R3)", () => {
  it("round-trips and tags the key version", () => {
    const ct = encryptV2("shopify-token-123", KEYRING);
    expect(isV2Ciphertext(ct)).toBe(true);
    expect(ct.startsWith("v2:v2:")).toBe(true);
    expect(decryptV2(ct, KEYRING)).toBe("shopify-token-123");
  });
  it("tampered ciphertext fails closed (null, never throws)", () => {
    const ct = encryptV2("secret", KEYRING);
    const tampered = ct.slice(0, -4) + "AAAA";
    expect(decryptV2(tampered, KEYRING)).toBeNull();
    expect(decryptV2("v2:v9:bad:bad:bad", KEYRING)).toBeNull();
  });
  it("decryptAny handles v2; legacy format without a key returns null", () => {
    expect(decryptAny(encryptV2("x", KEYRING), KEYRING)).toBe("x");
    expect(decryptAny(null, KEYRING)).toBeNull();
  });
});

describe("ENCRYPTION_KEY passphrase fallback (2FA setup fix)", () => {
  const env = (over: Record<string, string | undefined>) =>
    ({ ...process.env, ENCRYPTION_KEYS_JSON: undefined, ENCRYPTION_CURRENT_KEY_ID: undefined, ...over }) as NodeJS.ProcessEnv;

  it("passphrase ENCRYPTION_KEY round-trips (derived via SHA-256)", () => {
    const ring = loadKeyring(env({ ENCRYPTION_KEY: "a-long-owner-passphrase-32-chars!!" }));
    expect(ring.current).toBe("v1");
    const ct = encryptV2("totp-secret", ring);
    expect(ct.startsWith("v2:v1:")).toBe(true);
    expect(decryptV2(ct, ring)).toBe("totp-secret");
    // Same passphrase in a fresh keyring decrypts (stable derivation).
    const ring2 = loadKeyring(env({ ENCRYPTION_KEY: "a-long-owner-passphrase-32-chars!!" }));
    expect(decryptV2(ct, ring2)).toBe("totp-secret");
  });

  it("64-hex ENCRYPTION_KEY is used as the raw key, unchanged", () => {
    const ring = loadKeyring(env({ ENCRYPTION_KEY: "a".repeat(64) }));
    expect(ring.keys.v1.equals(Buffer.from("a".repeat(64), "hex"))).toBe(true);
    expect(decryptV2(encryptV2("x", ring), ring)).toBe("x");
  });

  it("passphrase-derived key differs from hex interpretation of same string", () => {
    // 64 hex chars: raw-key path. Appending one char makes it a passphrase:
    // derived key must not equal the raw bytes of the hex prefix.
    const hexRing = loadKeyring(env({ ENCRYPTION_KEY: "ab".repeat(32) }));
    const passRing = loadKeyring(env({ ENCRYPTION_KEY: "ab".repeat(32) + "!" }));
    expect(passRing.keys.v1.equals(hexRing.keys.v1)).toBe(false);
    expect(decryptV2(encryptV2("x", passRing), hexRing)).toBeNull();
  });

  it("missing/blank ENCRYPTION_KEY still throws on encrypt, decrypt returns null", () => {
    for (const ring of [loadKeyring(env({ ENCRYPTION_KEY: undefined })), loadKeyring(env({ ENCRYPTION_KEY: "   " }))]) {
      expect(() => encryptV2("x", ring)).toThrow(/no current key/);
      expect(decryptV2("v2:v1:bad:bad:bad", ring)).toBeNull();
    }
  });

  it("ENCRYPTION_KEYS_JSON stays strict-hex and wins over ENCRYPTION_KEY", () => {
    const ring = loadKeyring(env({
      ENCRYPTION_KEYS_JSON: JSON.stringify({ v1: "not-hex-passphrase" }),
      ENCRYPTION_KEY: "fallback-passphrase-32-characters!",
    }));
    // Invalid JSON entry ignored; passphrase fallback still applies.
    expect(decryptV2(encryptV2("x", ring), ring)).toBe("x");
    const ring2 = loadKeyring(env({
      ENCRYPTION_KEYS_JSON: JSON.stringify({ v1: "c".repeat(64) }),
      ENCRYPTION_KEY: "ignored-passphrase-32-characters!!",
    }));
    expect(ring2.keys.v1.equals(Buffer.from("c".repeat(64), "hex"))).toBe(true);
  });
});

describe("Mongo sanitizer (R5)", () => {
  it("strips $ operators and dotted keys, preserves safe fields", () => {
    const dirty = { name: "a", password: { $ne: "" }, "a.b": 1, nested: { $gt: 5, ok: 1 } };
    const clean = sanitizeMongo(dirty);
    expect(clean).toEqual({ name: "a", password: {}, nested: { ok: 1 } });
    expect(containsMongoOperator(dirty)).toBe(true);
    expect(containsMongoOperator(clean)).toBe(false);
  });
  it("does not mutate the input", () => {
    const dirty = { q: { $ne: 1 } };
    sanitizeMongo(dirty);
    expect(dirty.q).toEqual({ $ne: 1 });
  });
});

describe("CSV injection (R7)", () => {
  it("neutralizes formula cells, including whitespace-smuggled ones", () => {
    expect(neutralizeCsvCell("=2+2")).toBe("'=2+2");
    expect(neutralizeCsvCell("  @SUM(A1:A9)")).toBe("'@SUM(A1:A9)");
    expect(neutralizeCsvCell("-2+3")).toBe("'-2+3");
    expect(neutralizeCsvCell("hello")).toBe("hello");
    expect(neutralizeCsvCell(42)).toBe("42");
  });
  it("toCsv neutralizes every cell in a row", () => {
    const csv = toCsv(["name", "note"], [["x", "=cmd"]]);
    expect(csv).toContain("'=cmd");
    expect(csv).not.toContain(",=cmd");
  });
});
