import { describe, it, expect } from "vitest";
import { randomBytes } from "crypto";
import { decryptToken, encryptToken } from "./crypto";

const key = randomBytes(32).toString("base64");

describe("token crypto", () => {
  it("roundtrips a token", () => {
    const encrypted = encryptToken("mb-access-token-123", key);
    expect(encrypted).not.toContain("mb-access-token-123");
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(decryptToken(encrypted, key)).toBe("mb-access-token-123");
  });

  it("uses a fresh IV per encryption", () => {
    expect(encryptToken("same", key)).not.toBe(encryptToken("same", key));
  });

  it("accepts a 64-char hex key", () => {
    const hexKey = randomBytes(32).toString("hex");
    expect(decryptToken(encryptToken("x", hexKey), hexKey)).toBe("x");
  });

  it("rejects tampered ciphertext (GCM auth tag)", () => {
    const parts = encryptToken("secret", key).split(".");
    const data = Buffer.from(parts[3], "base64url");
    data[0] ^= 0xff;
    parts[3] = data.toString("base64url");
    expect(() => decryptToken(parts.join("."), key)).toThrow();
  });

  it("rejects a wrong key and a malformed key", () => {
    const encrypted = encryptToken("secret", key);
    expect(() => decryptToken(encrypted, randomBytes(32).toString("base64"))).toThrow();
    expect(() => encryptToken("x", "too-short")).toThrow(/32 bytes/);
  });
});
