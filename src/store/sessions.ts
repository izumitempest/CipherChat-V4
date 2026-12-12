// The room sessions: entering a room, leaving it, burning it, and
// the teardown that takes a room's keys, drafts and clocks with it.
//
// A session holds the room key (in the cipher), the password, and the
// member's identity. None of it survives a reload, a burn, or the
// panic gesture.

import { dropDraft } from "@/lib/drafts";
import { dropLegacyKeys } from "@/lib/legacy";
import { createKeyBundleV2 } from "@/lib/kdf";
import {
  clearCreatorToken,
  loadRoomCards,
  loadRoomSettings,
  patchRoomCard,
  removeRoomCard,
  saveRoomSettings,
  upsertRoomCard,
} from "@/lib/local";
import { fetchRoomEpoch, fetchRoomRotationVersion, roomApi } from "@/lib/room-api";
import { getRelay } from "@/lib/relay";
import { releaseRoomPersona } from "@/lib/room-persona";
import { dropCipher, getCipher, type RoomCipher } from "@/lib/room-protocol";
import { dropSession, getSession, sessionRoomIds } from "@/lib/session";
import { fmtTtlRemaining } from "@/lib/format";
import { addSystemLine, cancelBurning, clearRoomPayloads } from "@/store/messages";
import { setResealing } from "@/store/desk";
import { forgetKeyBookkeeping } from "@/store/registry";
import { forgetReceiveRoom } from "@/store/receive";
import {
  announceRoom,
  forgetRelayRoom,
  isRelayRoomJoined,
  rejoinRoom,
  sendFrames,
  stopRejoining,
} from "@/store/relay-join";
import {
  armRoomExpiry,
  cancelBurns,
  clearRoomGrace,
  clearTypingTimers,
  startCoverFor,
  startRotationFor,
  stopCoverFor,
  stopRotationFor,
  stopRoomExpiry,
} from "@/store/timers";
import { forgetTransportRoom } from "@/store/transport";
import type { AppSlice, StoreGet, StoreSet } from "@/store/types";

const JSON_HEADERS = { "content-type": "application/json" };

/** Everything a room holds goes at once: the clocks, the keys, the
 *  drafts, the grace timers, the file bytes, its place on the relay,
 *  and its entries in every bookkeeping map. */
function teardownRoom(set: StoreSet, roomId: string, messages: { id: string }[]): void {
  cancelBurns(roomId, messages);
  cancelBurning(roomId, messages);
  stopRoomExpiry(roomId);
  stopCoverFor(roomId);
  stopRotationFor(roomId);
  clearTypingTimers(roomId);
  dropSession(roomId);
  dropCipher(roomId);
  // Legacy epoch keys are cached in a module map the session/cipher
  // teardown cannot see; the teardown must drop them too, or pre-v2
  // rooms stayed decryptable after the room was gone.
  dropLegacyKeys(roomId);
  releaseRoomPersona(roomId);
  clearRoomGrace(roomId);
  dropDraft(roomId);
  forgetKeyBookkeeping(roomId);
  forgetTransportRoom(roomId);
  forgetReceiveRoom(roomId);
  stopRejoining(roomId);
  forgetRelayRoom(roomId);
  set((s) => {
    const resealing = { ...s.resealing };
    delete resealing[roomId];
    return { resealing };
  });
}

/** Step out of a room: nothing of it stays in state, and the screen
 *  that was showing it lands on the desk. */
function stepOutOfRoom(set: StoreSet, roomId: string): void {
  set((s) => {
    const wasActive = s.activeRoomId === roomId;
    const typing = { ...s.typing };
    delete typing[roomId];
    return {
      roomCards: loadRoomCards(),
      activeRoomId: wasActive ? null : s.activeRoomId,
      screen: wasActive ? "rooms" : s.screen,
      messages: { ...s.messages, [roomId]: [] },
      filePayloads: clearRoomPayloads(s.filePayloads, roomId),
      typing,
    };
  });
}

/** Put a session's room back on the relay, and take the registry's
 *  verdict if it has one: the room is gone, or this session can no
 *  longer open it. */
function rejoinOrClose(get: StoreGet, roomId: string): void {
  rejoinRoom(roomId, (outcome) => {
    if (outcome.kind === "gone") get().closeExpiredRoom(roomId);
    else get().lockRoom(roomId);
  });
}

/** Re-seal the room from this member: a fresh random key, wrapped
 *  pairwise over ECDH and in the entry key, for everyone else in the
 *  registry. The version sits in the server's rotation epoch and takes
 *  the number the server handed out, so two members re-sealing at once
 *  cannot land on the same one. Callers check that the room is on the
 *  relay first: these offers go out over the socket, into the room, and
 *  a member whose offers were dropped would sit alone on a new key.
 *  Throws when the room closed while the server was being asked. */
async function reSealRoom(roomId: string, cipher: RoomCipher, ceremony: boolean): Promise<void> {
  const [epoch, version] = await Promise.all([
    fetchRoomEpoch(roomId),
    fetchRoomRotationVersion(roomId),
  ]);
  if (getCipher(roomId) !== cipher) throw new Error("the room closed while asking");
  // Not the leave ceremony: receivers install it silently.
  const offers = await cipher.rotateTo(epoch, ceremony, version);
  sendFrames(roomId, offers);
}

export const sessionsSlice: AppSlice = (set, get) => ({
  /* ----------------------------------------------- enter ----- */

  enterRoom: async (session, localName, _rejoined) => {
    const now = Date.now();
    // The card is made here if the desk does not have it (a room left
    // earlier in this session and entered again), not merely touched:
    // touching a card that is not there made nothing, and the room
    // then lived on the relay and nowhere on the desk.
    const existing = get().roomCards.find((c) => c.roomId === session.roomId);
    upsertRoomCard({
      roomId: session.roomId,
      localName,
      createdAt: existing?.createdAt ?? now,
      lastActivity: now,
      lastMembers: 1,
      unread: false,
      unreadCount: 0,
      burned: false,
      locked: false,
      closed: false,
      expiresAt: session.expiresAt,
    });
    set({ roomCards: loadRoomCards() });

    // Fresh message memory: there is no backlog, ever.
    set((s) => ({
      messages: { ...s.messages, [session.roomId]: [] },
      filePayloads: clearRoomPayloads(s.filePayloads, session.roomId),
    }));

    // A room with a clock announces it once, on entry; everyone
    // deserves to know when the door closes.
    if (session.expiresAt && session.expiresAt > Date.now()) {
      addSystemLine(
        set,
        session.roomId,
        `This room closes in ${fmtTtlRemaining(session.expiresAt - Date.now())} - then it's gone for everyone.`,
      );
    }

    await get().refreshMembers(session.roomId);
    // The roster may have said the room is gone (burned, expired,
    // swept) while this tab was on its way in.
    if (!getSession(session.roomId) || !getCipher(session.roomId)) return;

    // The room's clock runs wherever this tab is. It used to run only
    // while the chat screen was open, so a room that timed out behind
    // the desk kept its keys until the next visit.
    armRoomExpiry(get, session.roomId, session.expiresAt);

    // Onto the relay, if the socket is up; if it is still connecting,
    // the connect handler puts every open session into its room.
    if (getRelay().connected) rejoinOrClose(get, session.roomId);

    // Cover traffic: the heartbeat starts only when the room has one; a
    // room entered with the setting off on this device stays silent
    // until the toggle flips in settings.
    if (session.coverTraffic) startCoverFor(session.roomId);
    startRotationFor(session.roomId, (roomId, text) => addSystemLine(set, roomId, text));

    get().navigate("chat", session.roomId);
  },

  /* ------------------------------------------------- burn ---- */

  burnRoom: async (roomId) => {
    const session = getSession(roomId);
    // No creator token: this device cannot burn the room. The server
    // would refuse anyway, so say so here.
    if (!session?.creatorToken) return { ok: false, reason: "refused" };
    try {
      // The REST burn is the authority: it tears the registry down in
      // one transaction, then tells the relay over the token-guarded
      // internal channel, the only path that emits "room:burned".
      const res = await fetch(roomApi(roomId, "/burn"), {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ creatorToken: session.creatorToken }),
      });
      // The server refused the burn (a wrong token, a gone room, a
      // network wall): the room is still alive. Say so instead of
      // showing a burn screen for a room nobody burned.
      if (!res.ok) {
        return { ok: false, reason: "refused" };
      }
    } catch {
      // The request never landed. The room is still alive.
      return { ok: false, reason: "no-answer" };
    }
    set({ burn: { roomId } });
    return { ok: true };
  },

  finishRoomBurn: (roomId) => {
    const messages = get().messages[roomId] ?? [];
    teardownRoom(set, roomId, messages);
    // The room is ash: the token that could burn it is nothing now.
    clearCreatorToken(roomId);
    patchRoomCard(roomId, { burned: true, unread: false, lastActivity: Date.now() });
    set((s) => ({
      burn: null,
      roomCards: loadRoomCards(),
      activeRoomId: s.activeRoomId === roomId ? null : s.activeRoomId,
      messages: { ...s.messages, [roomId]: [] },
      filePayloads: clearRoomPayloads(s.filePayloads, roomId),
    }));
    get().navigate("rooms");
  },

  /* ------------------------------------------------- leave --- */

  leaveRoom: async (roomId) => {
    const session = getSession(roomId);
    if (session) {
      // Proof-of-possession: sign the departure with the room's signing
      // key so nobody can write us out (and rotate the room out from
      // under everyone) with just our memberId.
      const cipher = getCipher(roomId);
      if (cipher) {
        const proof = await cipher.signDepartureProof();
        try {
          await fetch(roomApi(roomId, "/leave"), {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({ memberId: session.memberId, ts: proof.ts, sig: proof.sig }),
          });
        } catch {
          // Best effort: the registry row stays for the grace path.
        }
        // The registry first, the announcement second: receivers ask
        // the registry whether we are really gone, and a leave
        // announced before it is written out reads as forged.
        // (No cipher (locked/refreshed tab): no REST call, no key to
        // sign one with, and no relay room to announce from.)
        announceRoom(roomId, "member:leave", {});
      }
    }
    const messages = get().messages[roomId] ?? [];
    teardownRoom(set, roomId, messages);
    removeRoomCard(roomId);
    set((s) => ({
      roomCards: loadRoomCards(),
      activeRoomId: s.activeRoomId === roomId ? null : s.activeRoomId,
      messages: { ...s.messages, [roomId]: [] },
      filePayloads: clearRoomPayloads(s.filePayloads, roomId),
    }));
    get().navigate("rooms");
  },

  /* ---------------------------------------------- settings --- */

  panicLock: () => {
    // Local-only: no relay announce, no registry write. The other side
    // reads the silence as a departure on the existing grace path,
    // exactly as after a full refresh.
    for (const roomId of sessionRoomIds()) {
      teardownRoom(set, roomId, get().messages[roomId] ?? []);
    }
    set((s) => ({
      roomCards: loadRoomCards(),
      activeRoomId: null,
      messages: Object.fromEntries(Object.keys(s.messages).map((id) => [id, []])),
      filePayloads: {},
      typing: {},
    }));
    get().navigate("rooms");
    // The socket was still in every room it had joined, so the others
    // saw a member who was "connected" and never answered. A full
    // refresh drops the socket; this does the same, and comes back
    // with no rooms. The relay reports the drop, and the grace clocks
    // start where they should.
    const relay = getRelay();
    if (relay.connected) {
      relay.disconnect();
      setTimeout(() => {
        if (!relay.connected) relay.connect();
      }, 250);
    }
  },

  setDefaultTtl: (roomId, ttl) => {
    const session = getSession(roomId);
    if (session) session.defaultTtl = ttl;
    saveRoomSettings(roomId, {
      defaultTtl: ttl,
      coverTraffic: session?.coverTraffic ?? loadRoomSettings(roomId).coverTraffic ?? false,
    });
  },

  /** Toggle the per-room cover traffic flag (RoomSettings on this
   *  device; the wire does not expose it). Stopping or starting the
   *  heartbeat is the scheduler's job, keyed on this value. */
  setCoverTraffic: (roomId, on) => {
    const session = getSession(roomId);
    if (session) session.coverTraffic = on;
    saveRoomSettings(roomId, {
      defaultTtl: session?.defaultTtl ?? 0,
      coverTraffic: on,
    });
    if (on) startCoverFor(roomId);
    else stopCoverFor(roomId);
  },

  /** Creator-only: change the room's password. The new password is
   *  derived here, in the browser, and never leaves it: the server is
   *  sent the key bundle and the join verifier the derivation produced
   *  (what a joiner needs to unlock, and what the server checks a
   *  joiner's proof against), and nothing else. It used to be sent the
   *  password itself, and to derive the bundle, which broke the one
   *  promise the product makes.
   *
   *  The entry key (kv 1) changes with it; keys delivered over ECDH
   *  (kv above 1) do not. Everybody who holds the new password can
   *  join; nobody holding only the old one can.
   *
   *  The members who are in the room keep talking to each other, and
   *  to the creator. That takes one step first when the room is still
   *  on its password-derived key: the room is re-sealed under a random
   *  key, wrapped in the entry key everybody currently holds, BEFORE
   *  the entry key changes. Without it the swap put the creator alone
   *  on the new password's key, and nobody else could read a word. A
   *  member's proof of the password goes stale with the change, so
   *  when they next reconnect, or the roster is read again, the room
   *  locks for them and they come back with the new password. */
  changePassword: async (roomId, newPassword) => {
    const session = getSession(roomId);
    const cipher = getCipher(roomId);
    const token = session?.creatorToken;
    if (!session || !cipher || !token) {
      return { ok: false, reason: "not-creator" };
    }
    let bundle: Awaited<ReturnType<typeof createKeyBundleV2>>;
    try {
      bundle = await createKeyBundleV2(newPassword, roomId);
    } catch {
      return { ok: false, reason: "error" };
    }
    // A room still on its password-derived key has to leave it before
    // the entry key changes under it, and that is a delivery: it needs
    // the room on the relay.
    if (cipher.kv <= 1) {
      if (!getRelay().connected || !isRelayRoomJoined(roomId)) {
        return { ok: false, reason: "offline" };
      }
      try {
        await reSealRoom(roomId, cipher, false);
      } catch {
        return { ok: false, reason: "error" };
      }
    }
    try {
      const res = await fetch(roomApi(roomId, "/password"), {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          verifier: JSON.stringify(bundle.bundle),
          joinProof: bundle.joinVerifier,
          creatorToken: token,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        return { ok: false, reason: body?.error ?? "error" };
      }
    } catch {
      return { ok: false, reason: "no-answer" };
    }
    // The server accepted. Install the new entry key and keep the
    // new password in memory for the rest of this session.
    cipher.replaceEntryKey(bundle.key);
    session.password = newPassword;
    session.joinVerifier = bundle.joinVerifier;
    addSystemLine(
      set,
      roomId,
      "The room's password changed. Members already here keep talking; anyone who comes back needs the new one.",
    );
    return { ok: true };
  },

  /** Creator-only: re-seal the room now. A fresh random room key is
   *  delivered pairwise to everyone who is online, the same re-seal
   *  that runs when a member leaves. The entry key does not change: a
   *  password still opens the room, and a member who was offline takes
   *  the current key when they return.
   *
   *  (It used to replace the entry key with a random one and set
   *  `legacy`, after which no password opened the room and the client
   *  fell back to the pre-v2 receive path.) */
  rekeyRoom: async (roomId) => {
    const session = getSession(roomId);
    const cipher = getCipher(roomId);
    const token = session?.creatorToken;
    if (!session || !cipher || !token) {
      return { ok: false, reason: "not-creator" };
    }
    // The offers go out over the socket, into the room. With the room
    // not on the relay they would be dropped, and this member would
    // sit alone on a new key.
    if (!getRelay().connected || !isRelayRoomJoined(roomId)) {
      return { ok: false, reason: "offline" };
    }
    try {
      await reSealRoom(roomId, cipher, false);
    } catch {
      return { ok: false, reason: "error" };
    }
    addSystemLine(set, roomId, "The room re-sealed for those who remain.");
    return { ok: true };
  },

  closeExpiredRoom: (roomId) => {
    // The desk remembers it as closed for this session, like ash.
    const messages = get().messages[roomId] ?? [];
    // Tell the room we've gone. There is no key to sign a registry
    // leave with that would outlast the room; the relay hears it, and
    // the others confirm against a registry that no longer lists the
    // room.
    announceRoom(roomId, "member:leave", {});
    teardownRoom(set, roomId, messages);
    clearCreatorToken(roomId);
    patchRoomCard(roomId, { closed: true, locked: true });
    stepOutOfRoom(set, roomId);
  },

  lockRoom: (roomId) => {
    // The room lives, but what this session holds no longer opens it:
    // the password changed while the tab was away. The keys go, the
    // card stays on the desk as locked, and the password field is
    // where the way back in is.
    teardownRoom(set, roomId, get().messages[roomId] ?? []);
    patchRoomCard(roomId, { locked: true });
    stepOutOfRoom(set, roomId);
  },
});
