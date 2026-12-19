/**
 * Versleuteling van integratie-tokens (AES-256-GCM).
 *
 * Moneybird-refresh-tokens zijn langlevend en geven volledige leestoegang tot
 * iemands administratie. Ze worden daarom nooit in platte tekst opgeslagen.
 *
 * Formaat: "v1.<iv>.<authTag>.<ciphertext>" (alle delen base64url).
 * Sleutel: INTEGRATION_TOKEN_KEY — 32 bytes, als base64 of 64 hex-tekens.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";
const IV_BYTES = 12;

function loadKey(rawKey?: string): Buffer {
  const raw = rawKey ?? process.env.INTEGRATION_TOKEN_KEY;
  if (!raw) {
    throw new Error("INTEGRATION_TOKEN_KEY ontbreekt — koppelingen kunnen geen tokens opslaan.");
  }
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("INTEGRATION_TOKEN_KEY moet 32 bytes zijn (base64 of 64 hex-tekens).");
  }
  return key;
}

export function encryptToken(plaintext: string, rawKey?: string): string {
  const key = loadKey(rawKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptToken(payload: string, rawKey?: string): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Onbekend tokenformaat.");
  }
  const [, ivPart, tagPart, dataPart] = parts;
  const key = loadKey(rawKey);
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
