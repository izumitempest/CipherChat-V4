// Proof-of-possession for a silent-eviction request.
//
// POST /evict writes a member out of the registry and bumps the epoch,
// exactly like /leave, so it must not accept two bare memberIds. The
// route consults the relay's live presence (the caller has to be
// connected, the target gone long enough), but presence is one socket
// away: a forged join used to put a caller in the room. The coordinator
// now signs the request with the same room key it signs departures
// with, over a string that binds the room, the caller, the target and
// the time. A request only verifies for the member who made it, and
// only for the member it names.
//
// Same shape as the leave proof, different domain prefix:
// `cc-evict-v1` never replays as `cc-leave-v1`.
//
// Pure module with an injectable clock (`now`), so the properties are
// unit-testable. Signing and verification reuse the WebCrypto ECDSA
// P-256 SHA-256 helpers from crypto.ts.

import { signCanonical, verifyCanonical } from "./crypto";

/** Replay window for an eviction proof. A captured {ts, sig} is
 *  refused outside it. Inside it, a replay is harmless: the first
 *  request already wrote the target out, and the second finds no
 *  active target to evict. */
export const EVICT_PROOF_TOLERANCE_MS = 10 * 60_000;

/** The exact bytes an eviction signature covers. */
export function evictProofInput(
  roomId: string,
  callerId: string,
  memberId: string,
  ts: number,
): string {
  return `cc-evict-v1:${roomId}:${callerId}:${memberId}:${ts}`;
}

/** Sign an eviction proof with the caller's room signing key.
 *  Accepts either a JWK (tests) or a non-extractable CryptoKey (vault
 *  path); the signing material's form matches where it came from. */
export async function signEvictProof(
  priv: JsonWebKey | CryptoKey,
  roomId: string,
  callerId: string,
  memberId: string,
  ts: number = Date.now(),
): Promise<{ ts: number; sig: string }> {
  const sig = await signCanonical(priv, evictProofInput(roomId, callerId, memberId, ts));
  return { ts, sig };
}

/** Verify an eviction proof against the caller's registered pubkey.
 *  Returns false (never throws) for a non-JWK pubkey, malformed
 *  base64, a wrong signature, or a timestamp outside the tolerance
 *  window. */
export async function verifyEvictProof(
  pubJwk: unknown,
  sigB64: string,
  roomId: string,
  callerId: string,
  memberId: string,
  ts: number,
  now: number = Date.now(),
): Promise<boolean> {
  if (!pubJwk || typeof pubJwk !== "object") return false;
  if (typeof sigB64 !== "string" || !Number.isFinite(ts)) return false;
  if (typeof callerId !== "string" || typeof memberId !== "string") return false;
  // The window is signed-time vs verifier-time; a stale or future
  // proof is refused before any crypto runs.
  if (Math.abs(now - ts) > EVICT_PROOF_TOLERANCE_MS) return false;
  return verifyCanonical(
    pubJwk as JsonWebKey,
    evictProofInput(roomId, callerId, memberId, ts),
    sigB64,
  );
}
