// Putting a session's socket into its relay room, and knowing which
// rooms it is in.
//
// The relay admits a join only with a socket token (see
// lib/relay-join.ts): the registry mints one for a member who proved
// the password, and it names the room and the member. So a join is
// never a bare emit. It is the token request first and the emit second,
// and two things can stand in the way:
//
//   - the registry wrote the member out while this tab was away (the
//     silent-eviction grace ran its course). The session still holds
//     the password, so it registers again, exactly as a member
//     returning to the room does, and asks for the token after.
//   - the REST tier is unreachable or throttled. rejoinRoom retries
//     with a backoff. Without that, a socket that came back with no
//     room would sit there accepting letters nobody receives.
//
// The relay drops every room-scoped event from a socket that is not in
// the room, and socket.io's own buffer flushes on reconnect BEFORE the
// join does (the join has to fetch a token first). So nothing is sent
// to a room this socket is not in: the composer is disabled until the
// room is back (relayRooms in the store), and every background sender
// asks isRelayRoomJoined first.

import { roomApi, sessionJoinProof } from "@/lib/room-api";
import type { WireFrame } from "@/lib/protocol";
import { getRelay } from "@/lib/relay";
import { getCipher } from "@/lib/room-protocol";
import { getSession } from "@/lib/session";

/** The rooms this socket is in, per the relay. Cleared when the socket
 *  drops (a reconnect starts every room over: the relay forgets the
 *  socket with it). */
const relayRooms = new Set<string>();

/** Who is told when the set changes. The store, once the relay is
 *  wired, so the composer can follow it. */
let roomsWatcher: ((rooms: Record<string, boolean>) => void) | null = null;

export function watchRelayRooms(watcher: (rooms: Record<string, boolean>) => void): void {
  roomsWatcher = watcher;
}

function roomsChanged(): void {
  roomsWatcher?.(Object.fromEntries([...relayRooms].map((id) => [id, true])));
}

export function isRelayRoomJoined(roomId: string): boolean {
  return relayRooms.has(roomId);
}

/** Forget every room: the socket dropped, or the page is closing. */
export function forgetRelayRooms(): void {
  if (relayRooms.size === 0) return;
  relayRooms.clear();
  roomsChanged();
}

/** Forget one room: it closed, or it was left. */
export function forgetRelayRoom(roomId: string): void {
  if (!relayRooms.delete(roomId)) return;
  roomsChanged();
}

export type RelayJoinOutcome =
  /** the join went out; the relay answers it with room:state */
  | { kind: "joined" }
  /** the room is gone: burned, expired or swept */
  | { kind: "gone" }
  /** the room lives, but what this session holds no longer opens it
   *  (the password changed while the tab was away) */
  | { kind: "locked" }
  /** the registry could not be asked; try again */
  | { kind: "retry" };

type TokenResult =
  | { kind: "token"; token: string }
  | { kind: "unregistered" }
  | { kind: "gone" }
  | { kind: "locked" }
  | { kind: "retry" };

/** How registering again went: it worked, or it failed for the reason
 *  the join would have failed. */
type RegisterOutcome =
  | { ok: true }
  | { ok: false; outcome: Exclude<RelayJoinOutcome, { kind: "joined" }> };

const JSON_HEADERS = { "content-type": "application/json" };

/** Ask the registry for a socket token. The roster's rule applies here
 *  too: a room with a join verifier answers only to a join proof. */
async function requestSocketToken(roomId: string, memberId: string): Promise<TokenResult> {
  try {
    const proof = await sessionJoinProof(roomId);
    const res = await fetch(roomApi(roomId, "/socket-token"), {
      method: "POST",
      headers: proof ? { ...JSON_HEADERS, "x-join-proof": proof } : JSON_HEADERS,
      body: JSON.stringify({ memberId }),
    });
    if (res.status === 404) {
      // Two 404s share this route: no such room, and no such member.
      const err = (await res.json().catch(() => null)) as { error?: string } | null;
      return { kind: err?.error === "member-not-found" ? "unregistered" : "gone" };
    }
    if (res.status === 403) return { kind: "locked" };
    if (!res.ok) return { kind: "retry" };
    const json = (await res.json().catch(() => null)) as { token?: unknown } | null;
    return typeof json?.token === "string" && json.token
      ? { kind: "token", token: json.token }
      : { kind: "retry" };
  } catch {
    return { kind: "retry" };
  }
}

/** Register the session's member again. The row is keyed by pubkey, so
 *  this finds the row the session already has (written out by a silent
 *  eviction) and reactivates it, against a member proof signed with the
 *  session's own key. */
async function registerAgain(roomId: string): Promise<RegisterOutcome> {
  const session = getSession(roomId);
  const cipher = getCipher(roomId);
  if (!session || !cipher) return { ok: false, outcome: { kind: "gone" } };
  try {
    const ecdhPub = cipher.ecdh.pubRawB64;
    const proof = await cipher.signMemberUpdate(ecdhPub);
    const joinProof = await sessionJoinProof(roomId);
    const res = await fetch(roomApi(roomId, "/members"), {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        pubkey: cipher.sigPubJwk,
        ecdhPub,
        proof,
        joinProof: joinProof ?? undefined,
      }),
    });
    if (res.status === 404) return { ok: false, outcome: { kind: "gone" } };
    if (res.status === 403) return { ok: false, outcome: { kind: "locked" } };
    if (!res.ok) return { ok: false, outcome: { kind: "retry" } };
    const json = (await res.json().catch(() => null)) as { memberId?: unknown } | null;
    // A different id would mean the registry was rebuilt, and this
    // session's keys belong to the room that was there before.
    if (json?.memberId !== session.memberId) {
      return { ok: false, outcome: { kind: "gone" } };
    }
    return { ok: true };
  } catch {
    return { ok: false, outcome: { kind: "retry" } };
  }
}

/** Put a session's socket into its relay room: token first, then the
 *  join. The relay answers the join with room:state (and closes the
 *  socket if the token does not verify, which the transport sees as a
 *  disconnect and handles like any other). */
export async function joinRelayRoom(roomId: string): Promise<RelayJoinOutcome> {
  const session = getSession(roomId);
  const cipher = getCipher(roomId);
  if (!session || !cipher) return { kind: "gone" };

  let token = await requestSocketToken(roomId, session.memberId);
  if (token.kind === "unregistered") {
    const again = await registerAgain(roomId);
    if (!again.ok) return again.outcome;
    token = await requestSocketToken(roomId, session.memberId);
    // Registered, and still not found: a race, not a verdict.
    if (token.kind === "unregistered") token = { kind: "retry" };
  }
  if (token.kind !== "token") return token;

  getRelay().emit("room:join", {
    roomId,
    memberId: session.memberId,
    rejoined: true,
    socketToken: token.token,
  });
  if (!relayRooms.has(roomId)) {
    relayRooms.add(roomId);
    roomsChanged();
  }
  return { kind: "joined" };
}

/* -------------------- rejoining, with a backoff -------------------- */

const REJOIN_FIRST_RETRY_MS = 1_500;
const REJOIN_MAX_RETRY_MS = 15_000;

/** One retry loop per room. A newer call, or stopRejoining, makes the
 *  loop that was running quietly end at its next step. */
const rejoinGeneration = new Map<string, number>();

/** Stop retrying a room: it closed, or it was left. */
export function stopRejoining(roomId: string): void {
  rejoinGeneration.set(roomId, (rejoinGeneration.get(roomId) ?? 0) + 1);
}

/** Join a room, and keep trying while the registry cannot be asked.
 *  A verdict about the room itself (gone, or locked) goes to onSettled
 *  once; a loop that was superseded says nothing. */
export function rejoinRoom(
  roomId: string,
  onSettled: (outcome: Exclude<RelayJoinOutcome, { kind: "joined" } | { kind: "retry" }>) => void,
): void {
  const session = getSession(roomId);
  if (!session) return;
  const generation = (rejoinGeneration.get(roomId) ?? 0) + 1;
  rejoinGeneration.set(roomId, generation);
  let wait = REJOIN_FIRST_RETRY_MS;
  const attempt = async (): Promise<void> => {
    const outcome = await joinRelayRoom(roomId);
    if (rejoinGeneration.get(roomId) !== generation) return;
    if (outcome.kind === "joined") return;
    if (outcome.kind === "retry") {
      setTimeout(() => {
        void attempt();
      }, wait);
      wait = Math.min(wait * 2, REJOIN_MAX_RETRY_MS);
      return;
    }
    onSettled(outcome);
  };
  void attempt();
}

/* -------------------- sending to a room -------------------- */

/** Send a room-scoped event, if this socket is in the room. The relay
 *  ignores it otherwise, so there is no reason to send it. */
export function signalRoom(
  roomId: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  if (!relayRooms.has(roomId)) return;
  getRelay().emit(event, { roomId, ...payload });
}

/** Send sealed frames to a room. */
export function sendFrames(roomId: string, frames: WireFrame[]): void {
  for (const envelope of frames) signalRoom(roomId, "message:send", { envelope });
}

/** Announce something about this socket's own membership (a leave, an
 *  eviction it confirmed). Unlike signalRoom this goes out whenever the
 *  socket is up: a room being left is often mid-rejoin, and the
 *  announcement is what makes the others rotate. The relay still
 *  ignores it from a socket that is not in the room. */
export function announceRoom(
  roomId: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  const relay = getRelay();
  if (!relay.connected) return;
  relay.emit(event, { roomId, ...payload });
}
