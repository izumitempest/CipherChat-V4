import { describe, expect, it } from "vitest";
import { makeSocketToken, SOCKET_TOKEN_TTL_MS, verifySocketToken } from "@/lib/socket-token";

const SECRET = "test-secret-key";

describe("socket token", () => {
  it("creates and verifies a valid token", async () => {
    const token = await makeSocketToken(SECRET, "ROOM1", "member-abc");
    const payload = await verifySocketToken(SECRET, token);
    expect(payload).toEqual({ roomId: "ROOM1", memberId: "member-abc" });
  });

  it("rejects a token with wrong secret", async () => {
    const token = await makeSocketToken(SECRET, "ROOM1", "member-abc");
    const payload = await verifySocketToken("wrong-secret", token);
    expect(payload).toBeNull();
  });

  it("rejects a tampered token", async () => {
    const token = await makeSocketToken(SECRET, "ROOM1", "member-abc");
    const tampered = token.slice(0, -5) + "XXXXX";
    const payload = await verifySocketToken(SECRET, tampered);
    expect(payload).toBeNull();
  });

  it("rejects an expired token", async () => {
    const token = await makeSocketToken(SECRET, "ROOM1", "member-abc", 1);
    await new Promise((r) => setTimeout(r, 10));
    const payload = await verifySocketToken(SECRET, token);
    expect(payload).toBeNull();
  });

  it("rejects a malformed token", async () => {
    expect(await verifySocketToken(SECRET, "not-a-token")).toBeNull();
    expect(await verifySocketToken(SECRET, "a.b")).toBeNull();
    expect(await verifySocketToken(SECRET, "")).toBeNull();
  });

  it("token TTL default is 5 minutes", () => {
    expect(SOCKET_TOKEN_TTL_MS).toBe(5 * 60_000);
  });

  it("accepts a token valid at the boundary", async () => {
    const token = await makeSocketToken(SECRET, "ROOM1", "member-abc", 10_000);
    const payload = await verifySocketToken(SECRET, token, Date.now() + 5_000);
    expect(payload).toEqual({ roomId: "ROOM1", memberId: "member-abc" });
  });

  it("verifies nothing without a secret, however the token was made", async () => {
    // An HMAC keyed with the empty string is an HMAC anybody can
    // compute. A relay started with no RELAY_INTERNAL_TOKEN must not
    // fall through to it: the token is the whole of its authentication.
    const { createHmac } = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");
    const b64url = (s: string) => Buffer.from(s).toString("base64url");
    const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const now = Date.now();
    const payload = b64url(
      JSON.stringify({ roomId: "ROOM1", memberId: "member-victim", iat: now, exp: now + 60_000 }),
    );
    // Signed with the empty key, by a library that allows one.
    const sig = createHmac("sha256", "").update(`${header}.${payload}`).digest("base64url");
    const forged = `${header}.${payload}.${sig}`;
    expect(await verifySocketToken("", forged)).toBeNull();
    expect(await verifySocketToken("", "")).toBeNull();
    expect(await verifySocketToken("", "not.a.token")).toBeNull();
    expect(await verifySocketToken("", undefined as unknown as string)).toBeNull();
    // And under any real secret it is simply the wrong signature.
    expect(await verifySocketToken(SECRET, forged)).toBeNull();
  });

  it("cannot make a token without a secret either", async () => {
    await expect(makeSocketToken("", "ROOM1", "member-abc")).rejects.toThrow();
  });

  it("does not verify a token whose signature was made for another payload", async () => {
    // The signature covers the encoded payload as sent: a token is not
    // a container whose claims can be swapped.
    const a = await makeSocketToken(SECRET, "ROOM1", "member-abc");
    const b = await makeSocketToken(SECRET, "ROOM1", "member-other");
    const [headerA, payloadA] = a.split(".");
    const [, , sigB] = b.split(".");
    const swapped = `${headerA}.${payloadA}.${sigB}`;
    expect(await verifySocketToken(SECRET, swapped)).toBeNull();
  });
});
