// CipherChat crypto. Everything that matters happens in this tab.
//
//  Room key:  a v3 room has an entry key derived from the password
//             (argon2id, see kdf.ts) and random room keys delivered
//             pairwise over ECDH and rotated on every departure
//             (room-protocol.ts). The PBKDF2 derivation below is the
//             legacy one, for rooms sealed before v2. The password
//             never leaves the browser.
//  Identity:  ECDSA P-256, one signing key per room per device, derived
//             from the device seed (room-identity.ts). Every message is
//             signed, and the signature is checked before the frame is
//             shown.
//  Forgery:   A message whose signature does not verify against the
//             sender's registered key is rejected with a quiet system line.

const PBKDF2_ITERATIONS = 750_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* ---------------- base64 helpers ---------------- */

export function toB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function fromB64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Compare two strings without leaking where they differ. The length
 *  is not hidden, the contents are. */
export function equalInConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------------- room key derivation ---------------- */

export async function deriveRoomKey(
  roomId: string,
  epoch: number,
  password: string,
): Promise<CryptoKey> {
  const raw = await deriveRoomKeyBits(roomId, epoch, password);
  return crypto.subtle.importKey(
    "raw",
    raw as unknown as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

/** The raw legacy room key bytes, for the paths that need them
 *  outside the CryptoKey (the join verifier). Same derivation as
 *  deriveRoomKey, same key. */
export async function deriveRoomKeyBits(
  roomId: string,
  epoch: number,
  password: string,
): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: encoder.encode(`cipherchat:v1:${roomId}:${epoch}`),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

/* ---------------- verifier (wrong-password detection) ---------------- */

export async function makeVerifier(
  key: CryptoKey,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(
    JSON.stringify({ check: "cipherchat-verify-v1" }),
  );
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext,
  );
  return JSON.stringify({ iv: toB64(iv), ct: toB64(new Uint8Array(ct)) });
}

export async function checkVerifier(
  key: CryptoKey,
  blob: string,
): Promise<boolean> {
  try {
    const { iv, ct } = JSON.parse(blob);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(iv) },
      key,
      fromB64(ct),
    );
    const parsed = JSON.parse(decoder.decode(plaintext));
    // v1 and v2 bundles both carry a known-plaintext check; either is
    // accepted here so cross-checks keep working across the upgrade.
    return (
      parsed?.check === "cipherchat-verify-v1" || parsed?.check === "cipherchat-verify-v2"
    );
  } catch {
    return false;
  }
}

/* ---------------- message encryption ---------------- */

export async function encryptJson(
  key: CryptoKey,
  value: unknown,
): Promise<{ iv: string; ct: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(JSON.stringify(value)),
  );
  return { iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

export async function decryptJson<T>(
  key: CryptoKey,
  iv: string,
  ct: string,
): Promise<T | null> {
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(iv) },
      key,
      fromB64(ct),
    );
    return JSON.parse(decoder.decode(plaintext)) as T;
  } catch {
    return null;
  }
}

/* ---------------- signatures ---------------- */

export function canonicalFor(payload: {
  roomId: string;
  epoch: number;
  senderId: string;
  ts: number;
  kind: string;
  text: string;
  fileSha?: string;
}): string {
  return [
    "v1",
    payload.roomId,
    payload.epoch,
    payload.senderId,
    payload.ts,
    payload.kind,
    payload.text ?? "",
    payload.fileSha ?? "",
  ].join("|");
}

/** Canonical string for an early-burn announcement. Only the author's
 *  key can produce a valid signature over it, so no one can burn
 *  someone else's letter. */
export function burnCanonical(
  roomId: string,
  senderId: string,
  messageId: string,
): string {
  return ["v1", "burn", roomId, senderId, messageId].join("|");
}

/** Sign a canonical string with a room's ECDSA P-256 key.
 *  Accepts either a JWK (used by tests and by extractable flows) or a
 *  non-extractable CryptoKey from the vault path, in which case the
 *  signing material never exists as JSON. */
export async function signCanonical(
  priv: JsonWebKey | CryptoKey,
  canonical: string,
): Promise<string> {
  const key =
    priv instanceof CryptoKey
      ? priv
      : await crypto.subtle.importKey(
          "jwk",
          priv,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        );
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(canonical),
  );
  return toB64(new Uint8Array(sig));
}

export async function verifyCanonical(
  pubJwk: JsonWebKey,
  canonical: string,
  sigB64: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      pubJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      fromB64(sigB64),
      encoder.encode(canonical),
    );
  } catch {
    return false;
  }
}

export async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
