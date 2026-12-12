// The REST registry: the server's room lifecycle and member roster.
// This is the only authority for identity. The relay carries frames
// and presence; the registry says who is who.
//
// The slice covers: making a room, joining one, reading the roster,
// catching up on the room's key, and changing the room's lifetime.

import { aliasFromFingerprint, inkFromFingerprint } from "@/lib/identity";
import { signMemberProof } from "@/lib/member-proof";
import { encodeJoinProof, makeJoinProof } from "@/lib/join-proof";
import { createKeyBundleV2, unlockWithBundle } from "@/lib/kdf";
import {
  fetchRoomEpoch,
  fetchRoomRotationVersion,
  roomApi,
  sessionJoinProof,
} from "@/lib/room-api";
import {
  clearCreatorToken,
  loadRoomCards,
  loadRoomSettings,
  loadCreatorToken,
  saveCreatorToken,
  roomWatermarkStore,
  patchRoomCard,
} from "@/lib/local";
import { roomPersona } from "@/lib/room-persona";
import { ROOM_TTL_DEFAULT_SEC } from "@/lib/room-ttl";
import {
  RoomCipher,
  generateSessionEcdh,
  setCipher,
  getCipher,
} from "@/lib/room-protocol";
import { getSession, setSession, type RoomSession } from "@/lib/session";
import type { MemberPublic } from "@/lib/types";
import { addSystemLine } from "@/store/messages";
import { setResealing } from "@/store/desk";
import { isRelayRoomJoined, sendFrames, signalRoom } from "@/store/relay-join";
import { armRoomExpiry } from "@/store/timers";
import type { AppSlice, StoreGet, StoreSet } from "@/store/types";

export const FILE_LIMIT = 2 * 1024 * 1024; // 2 MB; nothing is stored anywhere

/** The seal takes at least this long, on purpose: it is the vault
 *  moment, and a fast seal looks like a machine. */
export const MIN_SEAL_MS = 1700;

const JSON_HEADERS = { "content-type": "application/json" };

/** A room that was made and then not sealed, or not entered, is
 *  nobody's room. Burn it with the token only this device was ever
 *  given, and forget the token. (A half-made room used to be left
 *  behind until its clock ran out, with a creator token for it still
 *  on the device.) */
async function abandonRoom(roomId: string, creatorToken: string): Promise<void> {
  clearCreatorToken(roomId);
  try {
    await fetch(roomApi(roomId, "/burn"), {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ creatorToken }),
    });
  } catch {
    // It keeps its clock, and closes on its own.
  }
}

/* ---------------- catching up on the room's key ---------------- */

/** Ask for the key no more often than this, however many frames under
 *  a key we lack arrive (a busy room sends several a second). */
const KEYREQ_THROTTLE_MS = 5000;
const keyReqLastEmit = new Map<string, number>();
/** Rooms with a fallback re-seal already waiting to run. */
const keyFallbackArmed = new Set<string>();

/** Fetch a version number from the server (0 = none) and rotate into
 *  it. Never throws: a rotation that fails leaves the room as it was. */
async function rotateWithServerVersion(
  roomId: string,
  epoch: number,
  rot: boolean,
): Promise<number> {
  const cipher = getCipher(roomId);
  if (!cipher) return 0;
  const version = await fetchRoomRotationVersion(roomId);
  try {
    const offers = await cipher.rotateTo(epoch, rot, version);
    sendFrames(roomId, offers);
    return offers.length;
  } catch {
    return 0;
  }
}

const rosterRequests = new Map<string, number>();

export const registrySlice: AppSlice = (set, get) => ({
  /* ----------------------------------------------- create ---- */

  createRoom: async (localName, password, ttlSec) => {
    const deriveIdentity = get().deriveIdentity;
    if (!deriveIdentity) return { ok: false, reason: "error" };
    // Nothing below is allowed to throw out of here, and the sealing
    // screen always comes down: a failed call or an error halfway
    // through used to leave it up for good.
    try {
      let res: Response;
      try {
        res = await fetch("/api/rooms", {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ ttlSec: ttlSec ?? ROOM_TTL_DEFAULT_SEC }),
        });
      } catch {
        // The request never landed. No room was made.
        return { ok: false, reason: "error" };
      }
      // A server that says no is a server that said no. The old code
      // pushed on with whatever the body held, so a rate-limited
      // response left the client sealing a room that does not exist.
      if (!res.ok) return { ok: false, reason: "error" };
      const made = (await res.json().catch(() => null)) as {
        roomId?: string;
        creatorToken?: string;
        expiresAt?: string | null;
      } | null;
      if (!made?.roomId || !made.creatorToken) return { ok: false, reason: "error" };
      const { roomId, creatorToken } = made;
      const expiresMs = made.expiresAt ? Date.parse(made.expiresAt) : undefined;
      saveCreatorToken(roomId, creatorToken);

      set({ sealing: { roomId, label: "Sealing the room" } });
      const started = Date.now();

      try {
        // This room's own signing identity + session ECDH pair, and the
        // argon2id key bundle (random salt, versioned, memory-hard). The
        // bundle comes with a join verifier: an HMAC over the derivation
        // output, bound to this room, which the server keeps and never
        // publishes. It is what tells a password holder from somebody
        // holding only the link.
        const [identity, ecdh, bundle] = await Promise.all([
          deriveIdentity(roomId),
          generateSessionEcdh(),
          createKeyBundleV2(password, roomId),
        ]);

        const [sealRes] = await Promise.all([
          fetch(roomApi(roomId, "/verifier"), {
            method: "PUT",
            headers: JSON_HEADERS,
            // Creator-token gated server-side: an unauthenticated first
            // write once let a stranger win the seal race (the deliberate
            // MIN_SEAL_MS pause widens the window) and lock the room under
            // a password of their own.
            body: JSON.stringify({
              verifier: JSON.stringify(bundle.bundle),
              creatorToken,
              joinProof: bundle.joinVerifier,
            }),
          }).catch(() => null),
          new Promise((r) => setTimeout(r, MIN_SEAL_MS - (Date.now() - started))),
        ]);
        // The seal has to land. A room with no verifier cannot be
        // unlocked by anybody, so a failed seal must not leave the creator
        // sitting in it.
        if (!sealRes || !sealRes.ok) throw new Error("seal");

        const alias = aliasFromFingerprint(identity.fingerprintHex);
        const colorIdx = inkFromFingerprint(identity.fingerprintHex);
        // The member proof: the registry update path writes a row that
        // already exists, so it asks for proof of the registered key. The
        // first join needs none, but signing costs one ECDSA operation
        // and keeps the two paths identical.
        const memberProof = await signMemberProof(
          identity.privKey,
          roomId,
          ecdh.pubRawB64,
        );
        const joinProof = encodeJoinProof(await makeJoinProof(bundle.joinVerifier, roomId));
        const joinRes = await fetch(roomApi(roomId, "/members"), {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            pubkey: identity.pubJwk,
            ecdhPub: ecdh.pubRawB64,
            alias,
            colorIdx,
            proof: memberProof,
            joinProof,
          }),
        }).catch(() => null);
        if (!joinRes || !joinRes.ok) throw new Error("members");
        const joined = (await joinRes.json().catch(() => null)) as {
          memberId?: string;
        } | null;
        if (!joined?.memberId) throw new Error("members");

        const cipher = new RoomCipher({
          roomId,
          selfId: joined.memberId,
          sig: { priv: identity.privKey, pubJwk: identity.pubJwk },
          ecdh,
          entryKey: bundle.key,
          watermarks: roomWatermarkStore(roomId),
        });
        setCipher(roomId, cipher);

        const session: RoomSession = {
          roomId,
          memberId: joined.memberId,
          alias,
          colorIdx,
          kv: 1,
          // Kept in the memory-only session: the invite sheet re-shares
          // it (masked, toggle to reveal) for as long as the room is open.
          password,
          creatorToken,
          expiresAt: expiresMs,
          defaultTtl: loadRoomSettings(roomId).defaultTtl,
          coverTraffic: loadRoomSettings(roomId).coverTraffic ?? false,
          legacy: false,
          joinVerifier: bundle.joinVerifier,
          serverEpoch: 1,
        };
        setSession(session);
        await get().enterRoom(session, localName || "New room", false);
        return { ok: true };
      } catch {
        await abandonRoom(roomId, creatorToken);
        return { ok: false, reason: "error" };
      } finally {
        set((s) => (s.sealing ? { sealing: null } : {}));
      }
    } catch {
      return { ok: false, reason: "error" };
    }
  },

  /* ------------------------------------------------- join ---- */

  joinRoom: async (code, password, localName) => {
    const deriveIdentity = get().deriveIdentity;
    if (!deriveIdentity) return { ok: false, reason: "error" };
    try {
      let infoRes: Response;
      try {
        infoRes = await fetch(roomApi(code));
      } catch {
        // The request never landed. Nothing was joined.
        return { ok: false, reason: "error" };
      }
      if (!infoRes.ok) {
        const info = await infoRes.json().catch(() => ({}));
        return {
          ok: false,
          reason: info?.burned ? "burned" : info?.expired ? "expired" : "not-found",
        };
      }
      const info = await infoRes.json().catch(() => null);
      if (!info || typeof info.verifier !== "string") return { ok: false, reason: "not-found" };
      if (typeof info.memberCount === "number" && info.memberCount >= (info.memberCap ?? 0)) {
        return { ok: false, reason: "room-full" };
      }

      // The sealing screen stays up for the whole unlock, however it ends.
      set({ sealing: { roomId: code, label: "Sealing the room" } });
      try {
        const started = Date.now();
        // The entry key (version 1): argon2id for new rooms, PBKDF2 for
        // rooms created before the upgrade. The bundle decides. The join
        // verifier comes with it: an HMAC over the same derivation output,
        // bound to this room, which proves to the server that the password
        // was right without sending the password or the key.
        const unlocked = await unlockWithBundle(password, info.verifier, code, info.epoch);
        await new Promise((r) =>
          setTimeout(r, Math.max(0, MIN_SEAL_MS - (Date.now() - started))),
        );

        if (!unlocked) return { ok: false, reason: "wrong-password" };

        const { key: entryKey, joinVerifier } = unlocked;

        const [identity, ecdh] = await Promise.all([
          deriveIdentity(code),
          generateSessionEcdh(),
        ]);
        const alias = aliasFromFingerprint(identity.fingerprintHex);
        const colorIdx = inkFromFingerprint(identity.fingerprintHex);
        const memberProof = await signMemberProof(
          identity.privKey,
          code,
          ecdh.pubRawB64,
        );
        const joinProof = encodeJoinProof(await makeJoinProof(joinVerifier, code));
        const joinRes = await fetch(roomApi(code, "/members"), {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            pubkey: identity.pubJwk,
            ecdhPub: ecdh.pubRawB64,
            alias,
            colorIdx,
            proof: memberProof,
            joinProof,
          }),
        }).catch(() => null);
        if (!joinRes) return { ok: false, reason: "error" };
        if (!joinRes.ok) {
          if (joinRes.status === 403) {
            const err = (await joinRes.json().catch(() => null)) as { error?: string } | null;
            if (err?.error === "proof-required") return { ok: false, reason: "not-member" };
            if (err?.error === "join-proof-required") {
              return { ok: false, reason: "wrong-password" };
            }
            return { ok: false, reason: "room-full" };
          }
          return { ok: false, reason: "error" };
        }
        const joined = (await joinRes.json().catch(() => null)) as {
          memberId?: string;
          rejoined?: boolean;
          epoch?: number;
        } | null;
        if (!joined?.memberId) return { ok: false, reason: "error" };

        const cipher = new RoomCipher({
          roomId: code,
          selfId: joined.memberId,
          sig: { priv: identity.privKey, pubJwk: identity.pubJwk },
          ecdh,
          entryKey,
          watermarks: roomWatermarkStore(code),
        });
        setCipher(code, cipher);

        // v1 rooms (versionless key bundles) keep the legacy receive path;
        // v2 rooms refuse v1 envelopes outright.
        let legacyRoom = true;
        try {
          legacyRoom = JSON.parse(info.verifier)?.v !== 2;
        } catch {
          legacyRoom = true;
        }

        const session: RoomSession = {
          roomId: code,
          memberId: joined.memberId,
          alias,
          colorIdx,
          kv: 1, // the current key arrives via ECDH offers if the room has rotated
          password,
          creatorToken: loadCreatorToken(code),
          expiresAt: info.expiresAt ? Date.parse(info.expiresAt) : undefined,
          defaultTtl: loadRoomSettings(code).defaultTtl,
          coverTraffic: loadRoomSettings(code).coverTraffic ?? false,
          legacy: legacyRoom,
          joinVerifier,
          // The server's epoch is the rotation LEDGER (it persists; keys
          // do not). A room that has rotated has more than one, and this
          // session starts on the password-derived key: once it is on
          // the relay it asks for the current key (see rejoinRoom).
          serverEpoch: typeof joined.epoch === "number" ? joined.epoch : info.epoch,
        };
        setSession(session);
        const name =
          localName ||
          get().roomCards.find((c) => c.roomId === code)?.localName ||
          `Room ${code.slice(0, 4)}`;
        await get().enterRoom(session, name, !!joined.rejoined);

        // A second window of this browser joined under its own persona:
        // say so, once, so the different nameplate is an explained thing
        // rather than a surprise.
        if (roomPersona(code) === "tab") {
          addSystemLine(
            set,
            code,
            "Second window of this browser: it speaks here under its own name.",
          );
        }
        return { ok: true };
      } finally {
        set((s) => (s.sealing ? { sealing: null } : {}));
      }
    } catch {
      return { ok: false, reason: "error" };
    }
  },

  /* ------------------------------------------------ roster ---- */

  refreshMembers: async (roomId) => {
    const session = getSession(roomId);
    if (!session) return;
    // The roster is behind the join proof: a password holder, not a
    // link holder. See join-proof.ts.
    const proof = await sessionJoinProof(roomId);
    // Answers can come back out of order. The last REQUEST wins, not
    // the last response: a slower, older answer must not overwrite a
    // newer one (it used to, and it deleted members the newer answer
    // had just added).
    const seq = (rosterRequests.get(roomId) ?? 0) + 1;
    rosterRequests.set(roomId, seq);
    try {
      const res = await fetch(roomApi(roomId, "/members"), {
        headers: proof ? { "x-join-proof": proof } : undefined,
      });
      if (rosterRequests.get(roomId) !== seq) return;
      if (res.status === 404) {
        // The room is gone (burned, expired, swept) while this tab had
        // it open. There is nothing left to be a member of.
        get().closeExpiredRoom(roomId);
        return;
      }
      if (res.status === 403) {
        // The registry no longer accepts this session's proof of the
        // password: the room's password changed while this tab held the
        // old one (or a legacy room was sealed, finally). The session
        // cannot rejoin, cannot fetch a socket token, and could not
        // follow the next re-seal, so it ends here, as a locked room
        // with the password field as the way back. It used to be told
        // so in a line and left in place, reading until it split.
        get().lockRoom(roomId);
        return;
      }
      if (!res.ok) return;
      const roster = (await res.json().catch(() => null)) as {
        members?: unknown;
      } | null;
      if (rosterRequests.get(roomId) !== seq) return;
      if (!getSession(roomId)) return; // the room closed while we asked
      if (!Array.isArray(roster?.members)) return;
      const members = roster.members as MemberPublic[];
      set((s) => ({ members: { ...s.members, [roomId]: members } }));
      // The desk shows the count a room last had. It used to be
      // written once, on entry, as 1.
      const card = get().roomCards.find((c) => c.roomId === roomId);
      if (card && card.lastMembers !== members.length) {
        patchRoomCard(roomId, { lastMembers: members.length });
        set({ roomCards: loadRoomCards() });
      }

      // Keep the cipher's registry in sync; it is the eviction gate.
      const cipher = getCipher(roomId);
      if (cipher) {
        const seen = new Set<string>();
        for (const m of members) {
          seen.add(m.memberId);
          const cur = cipher.registry.get(m.memberId);
          cipher.registry.set(m.memberId, {
            pubkey: m.pubkey,
            ecdhPubB64: m.ecdhPub ?? cur?.ecdhPubB64,
            connected: cur?.connected ?? true,
            joinedAt: typeof m.joinedAt === "number" ? m.joinedAt : cur?.joinedAt,
            alias: m.alias,
            colorIdx: m.colorIdx,
          });
        }
        for (const id of [...cipher.registry.keys()]) {
          if (!seen.has(id)) cipher.registry.delete(id);
        }
      }
    } catch {
      // Offline: the registry stays as it is.
    }
  },

  /* ------------------------------------------ room lifetime --- */

  adjustRoomTtl: async (roomId, ttlSec) => {
    const session = getSession(roomId);
    const token = session?.creatorToken ?? loadCreatorToken(roomId);
    if (!token) return { ok: false, reason: "not-creator" };
    try {
      const res = await fetch(roomApi(roomId), {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ creatorToken: token, ttlSec }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return { ok: false, reason: body?.error ?? "error" };
      }
      const { expiresAt } = await res.json();
      const ms = expiresAt ? Date.parse(expiresAt) : undefined;
      if (session) session.expiresAt = ms;
      patchRoomCard(roomId, { expiresAt: ms });
      set({ roomCards: loadRoomCards() });
      // The room's clock follows its new lifetime.
      armRoomExpiry(get, roomId, ms);
      return { ok: true };
    } catch {
      return { ok: false, reason: "error" };
    }
  },

  /** Upgrade a legacy room (sealed before join proof existed) to
   *  protocol v2: store a fresh argon2id bundle and join verifier so
   *  joining thereafter requires proof of the password. Creator-only. */
  upgradeRoom: async (roomId, verifier, joinProof, creatorToken) => {
    const session = getSession(roomId);
    const token = creatorToken ?? session?.creatorToken ?? loadCreatorToken(roomId);
    if (!token) {
      return { ok: false, reason: "not-creator" };
    }
    try {
      const res = await fetch(roomApi(roomId, "/upgrade"), {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ verifier, creatorToken: token, joinProof }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return { ok: false, reason: body?.error ?? "error" };
      }
      const json = await res.json();
      if (json.alreadyUpgraded) {
        return { ok: true, alreadyUpgraded: true };
      }
      if (session) {
        session.joinVerifier = joinProof;
        session.legacy = false;
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: "error" };
    }
  },

  /* ------------------------------ the current key ---------------- */

  requestCurrentKey: (roomId, behind) => {
    const cipher = getCipher(roomId);
    const session = getSession(roomId);
    // Nothing to ask over: the socket is not in the room yet. The
    // frames that showed the gap will come again, or a pending frame
    // will ask again once the room is back.
    if (!cipher || !session || !isRelayRoomJoined(roomId)) return;

    if (behind) {
      // A frame arrived under a key this session does not hold. Somebody
      // in the room sent it, so a holder is around: ask, keep asking,
      // and wait for the answer. The composer stays closed while the
      // room cannot be read, and no further than the wait's limit.
      noteWaitingForKey(set, get, roomId);
      return;
    }

    // Not behind anything, but the room's ledger says it has re-sealed
    // and this session is still on the password-derived key (it joined,
    // or came back, while nobody was online to hand the key over).
    // Ask once; and if the room stays quiet, re-seal on our own after a
    // randomized delay, so a leaver's key stops working. Two members
    // falling back at once each take a version the server numbered, so
    // they cannot land on the same one.
    signalRoom(roomId, "key:request", { from: session.memberId });
    if (cipher.kv > 1 || keyFallbackArmed.has(roomId)) return;
    keyFallbackArmed.add(roomId);
    setTimeout(async () => {
      keyFallbackArmed.delete(roomId);
      const c = getCipher(roomId);
      if (!c || !getSession(roomId) || c.kv > 1 || !isRelayRoomJoined(roomId)) return;
      const epoch = await fetchRoomEpoch(roomId);
      if (!getCipher(roomId) || getCipher(roomId)!.kv > 1) return;
      if ((await rotateWithServerVersion(roomId, epoch, false)) > 0) {
        addSystemLine(set, roomId, "The room re-sealed for those who remain.");
      }
    }, 5000 + Math.floor(Math.random() * 3000));
  },
});

/** How long a session waits for the room's current key before the
 *  composer opens again, letters or no letters. */
const KEY_WAIT_LIMIT_MS = 30_000;

/** Rooms currently waiting for a key, and since when. */
const resealWaitSince = new Map<string, number>();

/** Ask the room for the current key (throttled; a live key-holder
 *  answers with an ECDH offer). */
function askForKey(roomId: string): void {
  const session = getSession(roomId);
  if (!session || !isRelayRoomJoined(roomId)) return;
  const now = Date.now();
  if (now - (keyReqLastEmit.get(roomId) ?? 0) < KEYREQ_THROTTLE_MS) return;
  keyReqLastEmit.set(roomId, now);
  signalRoom(roomId, "key:request", { from: session.memberId });
}

/** The room cannot be read until a key arrives: close the composer,
 *  ask every few seconds, and give up honestly after the limit. A wait
 *  with no end used to leave "Re-sealing" up for good.
 *
 *  The roster is read first. A session whose proof of the password has
 *  gone stale (the password changed under it) can never open what the
 *  room sends next, however many times it asks: that read locks the
 *  room, and the way back is the new password. */
function noteWaitingForKey(set: StoreSet, get: StoreGet, roomId: string): void {
  if (resealWaitSince.has(roomId)) return;
  resealWaitSince.set(roomId, Date.now());
  setResealing(set, roomId, true);
  void get().refreshMembers(roomId);
  const started = Date.now();
  const step = () => {
    if (!resealWaitSince.has(roomId)) return; // the key arrived
    if (Date.now() - started >= KEY_WAIT_LIMIT_MS) {
      resealWaitSince.delete(roomId);
      setResealing(set, roomId, false);
      if (getSession(roomId)) {
        addSystemLine(
          set,
          roomId,
          "The room's current key has not arrived: whoever holds it may be offline. Letters sent now may not be readable until it does.",
        );
      }
      return;
    }
    askForKey(roomId);
    setTimeout(step, KEYREQ_THROTTLE_MS);
  };
  step();
}

/** The key arrived (an offer was installed): the wait is over. */
export function keyArrived(set: StoreSet, roomId: string): void {
  resealWaitSince.delete(roomId);
  keyReqLastEmit.delete(roomId);
  setResealing(set, roomId, false);
}

/** Forget a closed room's bookkeeping (called from the session teardown). */
export function forgetKeyBookkeeping(roomId: string): void {
  keyReqLastEmit.delete(roomId);
  keyFallbackArmed.delete(roomId);
  resealWaitSince.delete(roomId);
  rosterRequests.delete(roomId);
}
