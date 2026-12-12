// What a relay socket may ask to join with.
//
// The relay used to take nearly any join: any roomId (any type at
// all, so a join could key the room map with an object), any memberId
// it was handed, and no token at all. The token is the whole of the
// relay's authentication (the registry mints one only for a member who
// proved the password), so the shape of the request is checked before
// any of it is believed, and the token decides the rest.
//
// Pure, so the property is testable without a live relay.

/** Room ids are the registry's own: 6 to 16 characters of the base-32
 *  alphabet, upper case. (A join is normalised to upper case first:
 *  a human may type a code in lower case.) */
const ROOM_ID = /^[0-9A-Z]{6,16}$/;

/** Member ids are the registry's own (cuids, by default). The shape
 *  is held to what can never break the relay's composite keys, which
 *  are built out of a room id and a member id around a colon: an id
 *  holding the separator would split into the wrong pair on the way
 *  back out. Hyphens and underscores are allowed, so an id from a
 *  registry that issues UUIDs is not refused for its punctuation. */
const MEMBER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The alias is the relay's log line only. The REST roster is the
 *  authority on names, so nothing here has to be generous. */
const ALIAS_MAX = 64;

/** A socket token is three short base64url segments. The cap is far
 *  above any real one and far below a memory worry. */
const SOCKET_TOKEN_MAX = 2048;

export interface ParsedJoin {
  roomId: string;
  /** the member the socket CLAIMS to be. The token decides. */
  memberId: string;
  rejoined: boolean;
  socketToken: string;
}

/** Is this shaped like a member id the registry issues? The relay
 *  repeats member ids (the target of an eviction) but never invents
 *  one, so the shape is checked before it is forwarded. */
export function isMemberId(value: unknown): value is string {
  return typeof value === "string" && MEMBER_ID.test(value);
}

/** The join the client asked for, or null when the request is not
 *  shaped like one at all. Never throws. */
export function parseJoinRequest(data: unknown): ParsedJoin | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (typeof d.roomId !== "string") return null;
  const roomId = d.roomId.toUpperCase();
  if (!ROOM_ID.test(roomId)) return null;
  if (!isMemberId(d.memberId)) return null;
  if (
    typeof d.socketToken !== "string" ||
    d.socketToken.length === 0 ||
    d.socketToken.length > SOCKET_TOKEN_MAX
  ) {
    return null;
  }
  return {
    roomId,
    memberId: d.memberId,
    rejoined: d.rejoined === true,
    socketToken: d.socketToken,
  };
}

/** Does the token the relay verified say what the join claimed? It has
 *  to name the same room and the same member: a token for one room is
 *  not a ticket to another, and a socket may not borrow a member id the
 *  registry never bound to it. */
export function tokenMatchesJoin(
  token: { roomId: string; memberId: string } | null,
  join: ParsedJoin,
): boolean {
  return token !== null && token.roomId === join.roomId && token.memberId === join.memberId;
}
