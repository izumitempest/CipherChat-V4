// WHAT A RELAY SOCKET MAY JOIN WITH
//
// The relay used to take nearly any join: a join was a roomId of any
// type, a memberId it was handed, and no token at all. The token is
// the whole of the relay's authentication now, so the shape of the
// request is checked before any of it is believed, and the token has
// to say exactly what the join claims.
//
// See lib/relay-join.ts.

import { describe, it, expect } from "vitest";
import { isMemberId, parseJoinRequest, tokenMatchesJoin } from "@/lib/relay-join";

const GOOD = {
  roomId: "ABC123",
  memberId: "member-abc",
  socketToken: "a.b.c",
  rejoined: true,
};

describe("the join request", () => {
  it("a well-shaped join parses, with only the fields the relay uses", () => {
    const join = parseJoinRequest({ ...GOOD, alias: "Somebody", pubkey: {}, ecdhPub: "KEY" });
    expect(join).toEqual({
      roomId: "ABC123",
      memberId: "member-abc",
      rejoined: true,
      socketToken: "a.b.c",
    });
  });

  it("a room code typed in lower case is normalised", () => {
    expect(parseJoinRequest({ ...GOOD, roomId: "abc123" })?.roomId).toBe("ABC123");
  });

  it("rejoined is only true when it says so", () => {
    expect(parseJoinRequest({ ...GOOD, rejoined: "yes" })?.rejoined).toBe(false);
    expect(parseJoinRequest({ ...GOOD, rejoined: 1 })?.rejoined).toBe(false);
    expect(parseJoinRequest(GOOD)?.rejoined).toBe(true);
  });

  it("refuses a request that is not shaped like one at all", () => {
    expect(parseJoinRequest(null)).toBeNull();
    expect(parseJoinRequest(undefined)).toBeNull();
    expect(parseJoinRequest("room:join")).toBeNull();
    expect(parseJoinRequest(42)).toBeNull();
    expect(parseJoinRequest({})).toBeNull();
  });

  it("refuses a room id that is not the registry's own shape", () => {
    // An object as the room id used to key the relay's room map.
    expect(parseJoinRequest({ ...GOOD, roomId: {} })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, roomId: ["ABC123"] })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, roomId: "" })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, roomId: "ABC" })).toBeNull(); // too short
    expect(parseJoinRequest({ ...GOOD, roomId: "A".repeat(17) })).toBeNull(); // too long
    expect(parseJoinRequest({ ...GOOD, roomId: "ABC-123" })).toBeNull(); // not base-32
    expect(parseJoinRequest({ ...GOOD, roomId: "ROOM:123" })).toBeNull(); // the key separator
  });

  it("refuses a member id that could break the relay's composite keys", () => {
    // A colon in a member id would split "room:member" into the wrong
    // pair on the way back out of the relay's maps.
    expect(parseJoinRequest({ ...GOOD, memberId: "a:b" })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, memberId: undefined })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, memberId: "" })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, memberId: "x".repeat(65) })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, memberId: 7 as unknown as string })).toBeNull();
  });

  it("takes a member id however the registry issued it", () => {
    // A cuid, a UUID, and a hand-made id with a hyphen or underscore.
    for (const id of ["cmg9k2j3p0001xyzabc123def", "3f2a9c1e-77bb-4d1a-9a0e-51c2d7e8f910", "member-a", "member_b"]) {
      expect(parseJoinRequest({ ...GOOD, memberId: id })?.memberId, id).toBe(id);
    }
  });

  it("refuses a join with no token, or a token that is not a string or is absurdly long", () => {
    const { socketToken: _dropped, ...withoutToken } = GOOD;
    expect(parseJoinRequest(withoutToken)).toBeNull();
    expect(parseJoinRequest({ ...GOOD, socketToken: "" })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, socketToken: 123 as unknown as string })).toBeNull();
    expect(parseJoinRequest({ ...GOOD, socketToken: "x".repeat(2049) })).toBeNull();
  });
});

describe("the token against the join", () => {
  const join = parseJoinRequest(GOOD)!;

  it("holds when the token names the same room and the same member", () => {
    expect(tokenMatchesJoin({ roomId: "ABC123", memberId: "member-abc" }, join)).toBe(true);
  });

  it("fails when the token is for another room, or another member", () => {
    // A token for one room is not a ticket to another.
    expect(tokenMatchesJoin({ roomId: "OTHER1", memberId: "member-abc" }, join)).toBe(false);
    // And a socket may not borrow a member id the registry never bound to it.
    expect(tokenMatchesJoin({ roomId: "ABC123", memberId: "member-other" }, join)).toBe(false);
  });

  it("fails when there is no token at all", () => {
    expect(tokenMatchesJoin(null, join)).toBe(false);
  });
});

describe("member ids", () => {
  it("recognises the registry's shape and nothing else", () => {
    expect(isMemberId("cmg9k2j3p0001xyzabc123def")).toBe(true);
    expect(isMemberId("member-abc")).toBe(true);
    expect(isMemberId("A1")).toBe(true);
    expect(isMemberId("")).toBe(false);
    expect(isMemberId("a:b")).toBe(false);
    expect(isMemberId("a b")).toBe(false);
    expect(isMemberId(null)).toBe(false);
    expect(isMemberId(7)).toBe(false);
  });
});
