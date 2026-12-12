// THE EVICTION PROOF
//
// POST /evict writes a member out of the registry and bumps the epoch,
// exactly like /leave, so it demands the same proof of possession: the
// caller's own room key over the room, the caller, the target and the
// time. Two bare member ids used to be enough to ask for it, and both
// are server-issued handles a relay observer can learn.
//
// The properties:
//   - a proof verifies for exactly the room, caller and target it was
//     made for, under exactly the caller's key
//   - it is refused outside its time window
//   - it cannot be replayed as a leave proof, or the other way round
//   - malformed input is refused, never thrown

import { describe, it, expect } from "vitest";
import {
  EVICT_PROOF_TOLERANCE_MS,
  evictProofInput,
  signEvictProof,
  verifyEvictProof,
} from "@/lib/evict-proof";
import { leaveProofInput, signLeaveProof } from "@/lib/leave-proof";

const ROOM = "EVICT01";
const CALLER = "member-caller";
const TARGET = "member-target";

async function newKeyPair() {
  const sig = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  return {
    privJwk: await crypto.subtle.exportKey("jwk", sig.privateKey),
    pubJwk: await crypto.subtle.exportKey("jwk", sig.publicKey),
  };
}

describe("the eviction proof", () => {
  it("verifies for the room, caller and target it was made for", async () => {
    const { privJwk, pubJwk } = await newKeyPair();
    const ts = Date.now();
    const { sig } = await signEvictProof(privJwk, ROOM, CALLER, TARGET, ts);
    expect(await verifyEvictProof(pubJwk, sig, ROOM, CALLER, TARGET, ts)).toBe(true);
  });

  it("does not verify for another target, caller or room", async () => {
    const { privJwk, pubJwk } = await newKeyPair();
    const ts = Date.now();
    const { sig } = await signEvictProof(privJwk, ROOM, CALLER, TARGET, ts);
    // The signature says one target; the request names another.
    expect(await verifyEvictProof(pubJwk, sig, ROOM, CALLER, "someone-else", ts)).toBe(false);
    // Signed for a caller it was not.
    expect(await verifyEvictProof(pubJwk, sig, ROOM, "someone-else", TARGET, ts)).toBe(false);
    // And for another room.
    expect(await verifyEvictProof(pubJwk, sig, "OTHERROOM", CALLER, TARGET, ts)).toBe(false);
  });

  it("does not verify under a key other than the caller's", async () => {
    const caller = await newKeyPair();
    const impostor = await newKeyPair();
    const ts = Date.now();
    const { sig } = await signEvictProof(caller.privJwk, ROOM, CALLER, TARGET, ts);
    // The registry holds the caller's key; this is somebody else's.
    expect(await verifyEvictProof(impostor.pubJwk, sig, ROOM, CALLER, TARGET, ts)).toBe(false);
    // And a proof the impostor signed is not the caller's.
    const forged = await signEvictProof(impostor.privJwk, ROOM, CALLER, TARGET, ts);
    expect(await verifyEvictProof(caller.pubJwk, forged.sig, ROOM, CALLER, TARGET, ts)).toBe(false);
  });

  it("is refused outside its time window, in either direction", async () => {
    const { privJwk, pubJwk } = await newKeyPair();
    const now = 1_800_000_000_000;
    const stale = await signEvictProof(privJwk, ROOM, CALLER, TARGET, now - EVICT_PROOF_TOLERANCE_MS - 1);
    expect(await verifyEvictProof(pubJwk, stale.sig, ROOM, CALLER, TARGET, stale.ts, now)).toBe(false);
    const future = await signEvictProof(privJwk, ROOM, CALLER, TARGET, now + EVICT_PROOF_TOLERANCE_MS + 1);
    expect(await verifyEvictProof(pubJwk, future.sig, ROOM, CALLER, TARGET, future.ts, now)).toBe(false);
    // At the edge of the window it still holds.
    const edge = await signEvictProof(privJwk, ROOM, CALLER, TARGET, now - EVICT_PROOF_TOLERANCE_MS);
    expect(await verifyEvictProof(pubJwk, edge.sig, ROOM, CALLER, TARGET, edge.ts, now)).toBe(true);
  });

  it("is not a leave proof, and a leave proof is not one of them", async () => {
    const { privJwk, pubJwk } = await newKeyPair();
    const ts = Date.now();
    const leave = await signLeaveProof(privJwk, ROOM, CALLER, ts);
    const evict = await signEvictProof(privJwk, ROOM, CALLER, TARGET, ts);
    // A captured departure must not be replayable as a request to
    // write somebody else out.
    expect(await verifyEvictProof(pubJwk, leave.sig, ROOM, CALLER, TARGET, ts)).toBe(false);
    expect(leaveProofInput(ROOM, CALLER, ts)).not.toBe(evictProofInput(ROOM, CALLER, TARGET, ts));
    expect(evict.sig).not.toBe(leave.sig);
  });

  it("names the room, the caller, the target and the time, and nothing else", () => {
    expect(evictProofInput(ROOM, CALLER, TARGET, 42)).toBe(`cc-evict-v1:${ROOM}:${CALLER}:${TARGET}:42`);
  });

  it("refuses malformed input without throwing", async () => {
    const { pubJwk } = await newKeyPair();
    expect(await verifyEvictProof(null, "sig", ROOM, CALLER, TARGET, Date.now())).toBe(false);
    expect(await verifyEvictProof("not-a-jwk", "sig", ROOM, CALLER, TARGET, Date.now())).toBe(false);
    expect(await verifyEvictProof(pubJwk, "", ROOM, CALLER, TARGET, Date.now())).toBe(false);
    expect(await verifyEvictProof(pubJwk, "!!!not-base64!!!", ROOM, CALLER, TARGET, Date.now())).toBe(false);
    expect(await verifyEvictProof(pubJwk, "sig", ROOM, CALLER, TARGET, Number.NaN)).toBe(false);
    expect(await verifyEvictProof(pubJwk, "sig", ROOM, CALLER, 7 as unknown as string, Date.now())).toBe(false);
  });
});
