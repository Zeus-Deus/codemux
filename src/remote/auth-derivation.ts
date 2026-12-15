import { argon2idAsync } from "@noble/hashes/argon2";
import { expand } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";

const encoder = new TextEncoder();

// Domain-separation prefix for the Argon2id salt. The trailing NUL is
// load-bearing — it matches Rust's `b"codemux-api-master-v1\0"` byte-for-byte.
const MASTER_SALT_DOMAIN = "codemux-api-master-v1\0";
// HKDF `info` label for the server-visible auth secret.
const AUTH_SECRET_INFO = "codemux-api-auth-secret-v1";

// Argon2id parameters — must equal the Rust `ARGON2_*` constants.
const ARGON2_M_COST_KIB = 65_536;
const ARGON2_T_COST = 3;
const ARGON2_P_COST = 4;
const ARGON2_VERSION = 0x13; // v19 (RFC 9106)
const AUTH_SECRET_LEN = 32;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function base64StandardNoPad(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=+$/, "");
}

/**
 * Derive the server-visible AuthSecret from `(password, email)`. Async so the
 * ~300–500ms Argon2id stretch yields to the event loop instead of freezing the
 * login UI. Deterministic: the same inputs always produce the same output, here
 * and in every other `codemux-api` client.
 */
export async function deriveAuthSecret(
  password: string,
  email: string,
): Promise<string> {
  const domain = encoder.encode(MASTER_SALT_DOMAIN);
  const emailBytes = encoder.encode(normalizeEmail(email));
  const saltInput = new Uint8Array(domain.length + emailBytes.length);
  saltInput.set(domain, 0);
  saltInput.set(emailBytes, domain.length);
  const salt = sha256(saltInput);

  const master = await argon2idAsync(encoder.encode(password), salt, {
    t: ARGON2_T_COST,
    m: ARGON2_M_COST_KIB,
    p: ARGON2_P_COST,
    dkLen: AUTH_SECRET_LEN,
    version: ARGON2_VERSION,
  });

  const authSecret = expand(
    sha256,
    master,
    encoder.encode(AUTH_SECRET_INFO),
    AUTH_SECRET_LEN,
  );
  return base64StandardNoPad(authSecret);
}
