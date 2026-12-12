// The transport: one relay socket, registered once, and everything
// that arrives on it.
//
// The relay is blind. It carries ciphertext and presence, and names
// members by id and nothing else. Everything that means something (who
// a member is, whether a letter is authentic, whether a departure
// really happened) is settled here, against the REST registry or the
// room cipher.
//
// The relay's own events are suggestions. A member:left event does not
// evict anybody until the registry agrees.
//
// The relay only hears a socket that is in the room, so the first job
// after every (re)connect is to put each open session back into its
// room: token first, join second (store/relay-join.ts). Until a room is
// back, nothing is sent to it.
//
// The receive pipeline, the part that turns a frame into a letter, is
// in receive.ts.

import { fetchRoomEpoch, fetchRoomRotationVersion, roomApi } from "@/lib/room-api";
import { getRelay } from "@/lib/relay";
import { getCipher } from "@/lib/room-protocol";
import { getSession, sessionRoomIds } from "@/lib/session";
import { stillSilentAtExpiry } from "@/lib/silent-grace";
import { WIRE_VERSION, type WireFrame } from "@/lib/protocol";
import type { WireEnvelope } from "@/lib/types";
import { addSystemLine, patchView } from "@/store/messages";
import { touchCard } from "@/store/desk";
import {
  announceRoom,
  forgetRelayRooms,
  isRelayRoomJoined,
  rejoinRoom,
  sendFrames,
  watchRelayRooms,
} from "@/store/relay-join";
import {
  cancelDeliveryClock,
  cancelGraceTimer,
  clearAllGrace,
  clearRoomGrace,
  clearTyping,
  startGraceTimer,
  typingThrottled,
} from "@/store/timers";
import { receiveFrame, receiveLegacyEnvelope } from "@/store/receive";
import type { AppSlice, StoreGet, StoreSet } from "@/store/types";

const JSON_HEADERS = { "content-type": "application/json" };

/** A room event names its room and, at most, member ids. Anything else
 *  is not shaped like something the relay sends, and is dropped. */
function roomIdOf(data: unknown): string | null {
  const roomId = (data as { roomId?: unknown } | null)?.roomId;
  return typeof roomId === "string" ? roomId : null;
}

function memberIdOf(data: unknown): string | null {
  const memberId = (data as { memberId?: unknown } | null)?.memberId;
  return typeof memberId === "string" ? memberId : null;
}

export const transportSlice: AppSlice = (set, get) => ({
  /* --------------------------------------------- typing ------- */

  emitTyping: (roomId) => {
    const session = getSession(roomId);
    const cipher = getCipher(roomId);
    if (!session || !cipher) return;
    if (typingThrottled(roomId)) return;
    // Typing rides the same uniform encrypted frames as everything
    // else; the relay cannot even tell WHEN someone is typing.
    void cipher.sealTyping().then(
      (frames) => sendFrames(roomId, frames),
      () => {
        // The room changed under the seal: nothing to send.
      },
    );
  },
});

/* -------------------- departures -------------------- */

/** The room's re-seal after a confirmed departure, for the member the
 *  room expects to run it. The new version sits in the server's
 *  rotation epoch and takes the number the server handed out, so two
 *  members rotating at once cannot land on the same one. */
async function reSealAfterDeparture(set: StoreSet, roomId: string): Promise<void> {
  const cipher = getCipher(roomId);
  const session = getSession(roomId);
  if (!cipher || !session) return;
  try {
    const [epoch, version] = await Promise.all([
      fetchRoomEpoch(roomId),
      fetchRoomRotationVersion(roomId),
    ]);
    if (getCipher(roomId) !== cipher) return; // the room closed while asking
    const offerFrames = await cipher.rotateAsCoordinator(epoch, version);
    if (offerFrames.length === 0) return;
    sendFrames(roomId, offerFrames);
    addSystemLine(set, roomId, "The room re-sealed for those who remain.");
  } catch {
    // The room changed under the rotation: nothing moved.
  }
}

/** A departure this member confirmed while its socket was out of the
 *  room. The re-seal it owes waits for the room to come back: offers
 *  sent to a room the socket is not in are dropped, and the rotator
 *  would be alone on a new key. */
const reSealOwed = new Set<string>();

/** Forget a room's bookkeeping (it closed, or it was left). */
export function forgetTransportRoom(roomId: string): void {
  reSealOwed.delete(roomId);
  const prefix = `${roomId}:`;
  for (const key of [...keyAnswers.keys()]) {
    if (key.startsWith(prefix)) keyAnswers.delete(key);
  }
}

/** The shared body of every confirmed departure, clean leave or
 *  silent expiry alike. REST is the identity authority: the relay
 *  event only SUGGESTS the departure; the registry confirms it
 *  before anyone is evicted or any key rotates. */
async function confirmDeparture(
  set: StoreSet,
  get: StoreGet,
  roomId: string,
  memberId: string,
  kind: "left" | "expired",
): Promise<void> {
  const session = getSession(roomId);
  if (!session) return;

  // The name comes from the registry, as everything about a member
  // does: the relay no longer carries it.
  const cipher = getCipher(roomId);
  const alias =
    (get().members[roomId] ?? []).find((m) => m.memberId === memberId)?.alias ??
    cipher?.registry.get(memberId)?.alias ??
    "Someone";

  await get().refreshMembers(roomId).catch(() => undefined);
  if (!getSession(roomId)) return; // the roster said the room is gone
  const stillMember = (get().members[roomId] ?? []).some(
    (m) => m.memberId === memberId,
  );
  clearTyping(set, roomId, memberId);
  cancelGraceTimer(roomId, memberId);
  if (stillMember) return; // forged or racy: the "leaver" is still registered

  // Evict the leaver everywhere.
  set((s) => ({
    members: {
      ...s.members,
      [roomId]: (s.members[roomId] ?? []).filter((m) => m.memberId !== memberId),
    },
  }));
  cipher?.registry.delete(memberId);
  addSystemLine(
    set,
    roomId,
    kind === "left" ? `${alias} left.` : `${alias} drifted away.`,
  );

  // Those who stay re-seal the room: if this client is the
  // deterministic coordinator, generate a RANDOM new key and deliver
  // it pairwise over ECDH. The leaver never receives it: not through
  // the password, not through the wire.
  if (!cipher || cipher.expectedCoordinator() !== session.memberId) return;
  if (isRelayRoomJoined(roomId)) {
    await reSealAfterDeparture(set, roomId);
  } else {
    reSealOwed.add(roomId);
  }
}

/** Ask again this long after an eviction request never landed. */
const EVICT_RETRY_MS = 30_000;

async function fireSilentEviction(
  set: StoreSet,
  get: StoreGet,
  roomId: string,
  memberId: string,
): Promise<void> {
  const session = getSession(roomId);
  const cipher = getCipher(roomId);
  if (!session || !cipher || session.memberId === memberId) return;

  const member = (get().members[roomId] ?? []).find((m) => m.memberId === memberId);
  const registryEntry = cipher.registry.get(memberId);
  const okToAct = stillSilentAtExpiry({
    selfConnected: getRelay().connected && isRelayRoomJoined(roomId),
    memberPresent: !!member && !!registryEntry,
    // The member's own connected STATE (false = quietly gone), not a
    // comparison result. The UI list and the cipher registry are kept
    // in sync by the same presence handler.
    memberConnected: member?.connected ?? registryEntry?.connected ?? true,
    isCoordinator: cipher.expectedCoordinator() === session.memberId,
  });
  if (!okToAct || !member) return;

  // Proof of possession, like a departure: this member's own room key
  // over the room, the caller, the target and the time. Two bare
  // member ids used to be enough to ask the server to write somebody
  // out and rotate the room.
  const proof = await cipher.signEvictionProof(memberId);
  try {
    const res = await fetch(roomApi(roomId, "/evict"), {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        memberId,
        callerId: session.memberId,
        ts: proof.ts,
        sig: proof.sig,
      }),
    });
    if (!res.ok) return; // the server's facts disagreed; let it be

    // Announce to the room. Receivers REST-confirm before acting,
    // exactly as with member:left: the relay event carries no
    // authority of its own.
    announceRoom(roomId, "member:expired", { memberId });
    // Our own emit does not echo back; run the confirmation locally.
    await confirmDeparture(set, get, roomId, memberId, "expired");
  } catch {
    // The request never landed. Ask again in a while: one dropped
    // request used to be the end of it until somebody re-entered.
    startGraceTimer(
      roomId,
      memberId,
      (r, m) => {
        void fireSilentEviction(set, get, r, m);
      },
      EVICT_RETRY_MS,
    );
  }
}

/* -------------------- key requests -------------------- */

/** Answering a key request: at most this often per asking member, so a
 *  request repeated by a flapping socket does not get a frame each time. */
const KEY_ANSWER_THROTTLE_MS = 3_000;
const keyAnswers = new Map<string, number>();

/* ==================================================================
   Relay wiring: one socket, registered once, drives the whole house
   ================================================================== */

/** After a socket drop that lasted longer than this, the roster is read
 *  again on the way back: members may have come and gone. */
const ROSTER_REFRESH_AFTER_MS = 10_000;

/** The relay closing the socket itself (a refused join) is not a
 *  network drop: socket.io will not reconnect on its own after it. */
const KICK_FIRST_WAIT_MS = 2_000;
const KICK_MAX_WAIT_MS = 30_000;
/** A connection that lasted this long clears the kick count. */
const KICK_STABLE_MS = 30_000;

/** Put every open session back into its relay room, and read the
 *  roster again for each. */
function rejoinEveryRoom(set: StoreSet, get: StoreGet, rereadRoster: boolean): void {
  for (const roomId of sessionRoomIds()) {
    if (!getCipher(roomId)) continue;
    rejoinRoom(roomId, (outcome) => {
      if (outcome.kind === "gone") get().closeExpiredRoom(roomId);
      else get().lockRoom(roomId);
    });
    if (rereadRoster) void get().refreshMembers(roomId);
  }
}

export function wireRelay(
  set: StoreSet,
  get: StoreGet,
): void {
  const relay = getRelay();

  // The composer follows this: a room is writable only while its
  // socket is in it.
  watchRelayRooms((rooms) => set({ relayRooms: rooms }));

  let connectedAt = 0;
  let droppedAt = 0;
  let kicks = 0;

  relay.on("connect", () => {
    connectedAt = Date.now();
    kicks = 0;
    set({ relayOnline: true });
    // The socket is new to the relay: every room is joined again, with
    // a fresh token, before anything is sent anywhere.
    rejoinEveryRoom(set, get, Date.now() - droppedAt > ROSTER_REFRESH_AFTER_MS);
  });

  relay.on("disconnect", () => {
    droppedAt = Date.now();
    set({ relayOnline: false });
    // No room is joined any more, and we cannot be the connection
    // authority while offline ourselves; the room:state after
    // reconnect re-arms whatever still matters.
    forgetRelayRooms();
    clearAllGrace();
    if (relay.active) return;
    // The relay closed this socket itself: it refused a join (a token
    // that did not verify, most often one that aged out between the
    // request and the emit). Without this the app sat offline until a
    // reload; with it, each attempt fetches a fresh token, and the
    // waits grow so a refusal that keeps happening stays quiet.
    if (Date.now() - connectedAt > KICK_STABLE_MS) kicks = 0;
    kicks += 1;
    const wait = Math.min(KICK_MAX_WAIT_MS, KICK_FIRST_WAIT_MS * 2 ** Math.min(kicks - 1, 4));
    setTimeout(() => {
      if (!relay.connected) relay.connect();
    }, wait);
  });

  relay.on("room:state", (data: { roomId?: unknown; members?: unknown }) => {
    const roomId = roomIdOf(data);
    if (!roomId || !getSession(roomId)) return;
    // The relay authenticates nothing: room:state only updates
    // PRESENCE. Identity (pubkeys, ECDH keys) comes exclusively from
    // the REST registry, which is keyed by pubkey and cannot be
    // poisoned by a forged join.
    //
    // The relay sees exactly who is live right now: registry members
    // absent from its list are OFFLINE (the away-dot after a
    // refresh), the starting point of the silent-departure grace.
    const liveIds = new Set(
      Array.isArray(data.members)
        ? data.members.flatMap((m) => {
            const id = memberIdOf(m);
            return id ? [id] : [];
          })
        : [],
    );
    set((s) => {
      const registry = s.members[roomId] ?? [];
      if (!registry.length) return {};
      return {
        members: {
          ...s.members,
          [roomId]: registry.map((m) => ({ ...m, connected: liveIds.has(m.memberId) })),
        },
      };
    });

    const cipher = getCipher(roomId);
    if (cipher) {
      for (const id of liveIds) {
        const cur = cipher.registry.get(id);
        if (cur) cipher.registry.set(id, { ...cur, connected: true });
      }
      // Unknown members wait for the REST refresh that member:joined
      // triggers: a forged relay join never enters the registry.
      for (const [id, cur] of cipher.registry) {
        if (!liveIds.has(id)) {
          cipher.registry.set(id, { ...cur, connected: false });
          startGraceTimer(roomId, id, (r, m) => {
            void fireSilentEviction(set, get, r, m);
          });
        }
      }
    }

    // A re-seal owed from a departure confirmed while this socket was
    // out of the room runs now that the offers can reach it.
    if (reSealOwed.delete(roomId)) {
      void reSealAfterDeparture(set, roomId);
      return;
    }
    // The room may have re-sealed while this session was away (it
    // joined, or came back, with nobody online to hand the key over):
    // the ledger says so, and the session is still on the
    // password-derived key.
    const session = getSession(roomId);
    if (!cipher || !session || cipher.kv > 1) return;
    const behind =
      (session.serverEpoch ?? 1) > 1
        ? Promise.resolve(true)
        : fetchRoomEpoch(roomId).then((epoch) => {
            if (getSession(roomId) === session) session.serverEpoch = epoch;
            return epoch > 1;
          });
    void behind.then((yes) => {
      if (yes) get().requestCurrentKey(roomId);
    });
  });

  relay.on("member:joined", async (data: { rejoined?: unknown } | null) => {
    const roomId = roomIdOf(data);
    const memberId = memberIdOf(data);
    if (!roomId || !memberId) return;
    const session = getSession(roomId);
    if (!session || memberId === session.memberId) return;

    // The relay join broadcast carries NO identity; key material from
    // it is never trusted. The REST registry (keyed by pubkey, so a
    // forged memberId cannot overwrite a real member) is the only
    // identity authority: refresh from it, then act on what it
    // confirms.
    await get().refreshMembers(roomId).catch(() => undefined);
    if (!getSession(roomId)) return; // the roster said the room is gone
    const confirmed = (get().members[roomId] ?? []).find((m) => m.memberId === memberId);
    if (!confirmed) {
      return; // forged or unconfirmed join: no registry entry, no key
    }

    set((s) => ({
      members: {
        ...s.members,
        [roomId]: (s.members[roomId] ?? []).map((m) =>
          m.memberId === confirmed.memberId ? { ...m, connected: true } : m,
        ),
      },
    }));

    const cipher = getCipher(roomId);
    if (cipher && confirmed.ecdhPub) {
      const cur = cipher.registry.get(confirmed.memberId);
      cipher.registry.set(confirmed.memberId, {
        pubkey: confirmed.pubkey,
        ecdhPubB64: confirmed.ecdhPub ?? cur?.ecdhPubB64,
        connected: true,
        joinedAt: typeof confirmed.joinedAt === "number" ? confirmed.joinedAt : cur?.joinedAt,
        alias: confirmed.alias,
        colorIdx: confirmed.colorIdx,
      });
      // If the room has rotated past the password-derived key, hand
      // the newcomer the CURRENT key, ECDH-wrapped and sealed under the
      // entry key, so only a joiner who proved the password can open
      // it. Every member sends; the joiner keeps the highest.
      if (cipher.kv > 1) {
        void cipher.deliverKeyTo(confirmed.memberId).then(
          (frames) => sendFrames(roomId, frames),
          () => {
            // The room changed under the seal: nothing to send.
          },
        );
      }
    }
    addSystemLine(
      set,
      roomId,
      data?.rejoined === true ? `${confirmed.alias} returned.` : `${confirmed.alias} joined.`,
    );
    touchCard(set, roomId, get().activeRoomId !== roomId);
    // A return within the grace window cancels any pending
    // silent-eviction clock for them.
    cancelGraceTimer(roomId, memberId);
  });

  relay.on("member:presence", (data: { connected?: unknown } | null) => {
    const roomId = roomIdOf(data);
    const memberId = memberIdOf(data);
    const connected = data?.connected;
    if (!roomId || !memberId || !getSession(roomId) || typeof connected !== "boolean") {
      return;
    }
    set((s) => ({
      members: {
        ...s.members,
        [roomId]: (s.members[roomId] ?? []).map((m) =>
          m.memberId === memberId ? { ...m, connected } : m,
        ),
      },
    }));
    const cipher = getCipher(roomId);
    if (cipher) {
      const cur = cipher.registry.get(memberId);
      if (cur) cipher.registry.set(memberId, { ...cur, connected });
    }
    // Connected again: the grace clock for this member stops.
    // Quietly gone: it starts (never for ourselves: our own
    // disconnects are visible to us, not departures).
    if (connected) cancelGraceTimer(roomId, memberId);
    else {
      startGraceTimer(roomId, memberId, (r, m) => {
        void fireSilentEviction(set, get, r, m);
      });
    }
  });

  // A member left, or was written out by the coordinator's grace
  // eviction. Either way the relay event is unauthenticated:
  // confirmDeparture() re-checks the REST registry before evicting or
  // rotating, so a forged event cannot force a rotation or evict a
  // live member.
  relay.on("member:left", (data: unknown) => {
    const roomId = roomIdOf(data);
    const memberId = memberIdOf(data);
    if (!roomId || !memberId || !getSession(roomId)) return;
    void confirmDeparture(set, get, roomId, memberId, "left");
  });

  relay.on("member:expired", (data: unknown) => {
    const roomId = roomIdOf(data);
    const memberId = memberIdOf(data);
    if (!roomId || !memberId || !getSession(roomId)) return;
    void confirmDeparture(set, get, roomId, memberId, "expired");
  });

  // The relay took a frame. For a letter, that is the moment it goes
  // from "Sending" to "sent", and its delivery clock stops. (A frame
  // the relay drops for the sender's budget never gets one: see
  // DELIVERY_TIMEOUT_MS.)
  relay.on("message:ack", (data: { id?: unknown } | null) => {
    const roomId = roomIdOf(data);
    const id = data?.id;
    if (typeof id !== "string") return;
    cancelDeliveryClock(id);
    if (!roomId) return;
    // Acks arrive for every chunk of a file too; only a letter still
    // waiting for its first one changes.
    if ((get().messages[roomId] ?? []).some((m) => m.id === id && m.status === "sending")) {
      patchView(set, roomId, id, { status: "sent" });
    }
  });

  // Typing whispers, spent notices and early burns do not travel as
  // relay events any more: they were unauthenticated side doors into a
  // member's name and into view-once files. They ride the encrypted
  // frames (receive.ts), where the cipher checks them.

  relay.on("room:burned", (data: unknown) => {
    const roomId = roomIdOf(data);
    if (!roomId || !getSession(roomId)) return;
    clearRoomGrace(roomId);
    set({ burn: { roomId } });
  });

  relay.on("message:new", async (data: { envelope?: unknown } | null) => {
    const roomId = roomIdOf(data);
    const envelope = data?.envelope;
    if (!roomId || !envelope) return;
    const session = getSession(roomId);
    if (!session) return;

    if ((envelope as WireFrame).v === WIRE_VERSION) {
      await receiveFrame(set, get, roomId, envelope as WireFrame);
      return;
    }
    // A frame carrying a protocol version this build does not speak
    // is dropped, not decoded. v2's signing string cannot tell two
    // different bodies apart, so verifying v2 frames would keep that
    // hole open. An old tab and a new tab do not hear each other.
    if (typeof (envelope as WireFrame).v === "number") return;
    // v1 envelopes only decode in v1 rooms; a v2 room accepting
    // them would let any password-holder bypass replay defense,
    // uniform padding and the registry gate.
    if (!session.legacy) return;
    await receiveLegacyEnvelope(set, get, roomId, envelope as WireEnvelope);
  });

  // A member who is stuck on an old key version asks for delivery.
  // Answer with the current key, wrapped so only password-holders can
  // open it. (The relay rate-limits these.)
  relay.on("key:request", (data: { from?: unknown } | null) => {
    const roomId = roomIdOf(data);
    const from = typeof data?.from === "string" ? data.from : null;
    if (!roomId || !from) return;
    const session = getSession(roomId);
    const cipher = getCipher(roomId);
    if (!session || !cipher || cipher.kv <= 1 || from === session.memberId) return;
    if (!cipher.registry.has(from)) return;
    const key = `${roomId}:${from}`;
    const last = keyAnswers.get(key) ?? 0;
    if (Date.now() - last < KEY_ANSWER_THROTTLE_MS) return;
    keyAnswers.set(key, Date.now());
    void cipher.deliverKeyTo(from).then(
      (frames) => sendFrames(roomId, frames),
      () => {
        // The room changed under the seal: nothing to send.
      },
    );
  });
}
