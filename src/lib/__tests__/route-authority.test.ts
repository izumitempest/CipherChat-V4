// THE ROUTES THAT WRITE THE REGISTRY, AT THE TRUST BOUNDARY
//
// route-trust.test.ts covers the join, the roster and the burn. This
// file covers the routes that changed hands:
//
//   - /password never sees the password: it takes the key bundle and
//     the join verifier the creator's browser derived, and nothing else
//   - /evict demands the caller's signature, the same way /leave does
//   - /metrics answers only to its bearer token, and is not there
//     without one
//   - /upgrade takes a bundle within policy, and a join verifier
//
// Same harness as route-trust.test.ts: a real SQLite database in the
// temp folder, and the routes called the way Next calls them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testDb = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs");
  const os = process.getBuiltinModule("node:os");
  const path = process.getBuiltinModule("node:path");
  const { execFileSync } = process.getBuiltinModule("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-route-authority-"));
  const file = path.join(dir, "authority.db");
  process.env.DATABASE_URL = `file:${file}`;
  process.env.RELAY_INTERNAL_TOKEN = "test-relay-secret-key";
  execFileSync(
    process.execPath,
    ["node_modules/prisma/build/index.js", "migrate", "deploy"],
    { cwd: process.cwd(), stdio: "ignore" },
  );
  return { dir, file };
});

import { db } from "@/lib/db";
import { PUT as passwordPut } from "@/app/api/rooms/[roomId]/password/route";
import { POST as evictPost } from "@/app/api/rooms/[roomId]/evict/route";
import { PUT as upgradePut } from "@/app/api/rooms/[roomId]/upgrade/route";
import { GET as metricsGet } from "@/app/api/metrics/route";
import { signEvictProof } from "@/lib/evict-proof";
import { hashCreatorToken } from "@/lib/creator-token";

const ROOM = "AUTHROOM";
const JOIN_VERIFIER = Buffer.from("join-verifier-for-the-authority-room").toString("base64");
const CREATOR_TOKEN = "creator-token-value";
const CALLER = "member-caller";
const TARGET = "member-target";

/** Each request comes from its own address, so the per-IP limiter of
 *  one test never spends the budget of the next. */
let address = 0;
function jsonRequest(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  address += 1;
  return new Request(`http://localhost/api/rooms/${ROOM}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.9.${Math.floor(address / 250)}.${(address % 250) + 1}`,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = Promise.resolve({ roomId: ROOM });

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

/** A v2 bundle within policy, as the creator's browser would send. */
function goodBundle() {
  return JSON.stringify({
    v: 2,
    alg: "argon2id",
    m: 65536,
    t: 3,
    p: 1,
    salt: "x",
    iv: "a",
    ct: "b",
  });
}

async function makeSealedRoom() {
  await db.room.create({
    data: {
      id: ROOM,
      verifier: goodBundle(),
      joinProof: JOIN_VERIFIER,
      creatorToken: await hashCreatorToken(CREATOR_TOKEN),
      epoch: 1,
    },
  });
}

async function makeMember(id: string, pubkey: JsonWebKey) {
  await db.member.create({
    data: { id, roomId: ROOM, pubkey: JSON.stringify(pubkey), alias: id, colorIdx: 0, active: true },
  });
}

/** The relay's presence snapshot, as /evict asks for it. */
function presence(reply: { connected: string[]; offlineSince: Record<string, number> }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(reply), { status: 200 })),
  );
}

/** A coordinator and a silent leaver, both written in the room. */
async function twoMembers() {
  const caller = await newKeyPair();
  const target = await newKeyPair();
  await makeMember(CALLER, caller.pubJwk);
  await makeMember(TARGET, target.pubJwk);
  return { caller, target };
}

/** The relay saying: the caller is live, the target left two minutes ago. */
function callerAloneWithTargetAway() {
  presence({ connected: [CALLER], offlineSince: { [TARGET]: Date.now() - 120_000 } });
}

beforeEach(async () => {
  await db.member.deleteMany({ where: { roomId: ROOM } });
  await db.room.deleteMany({ where: { id: ROOM } });
  await makeSealedRoom();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the password route", () => {
  it("refuses the old shape: a password is not something this route takes", async () => {
    const res = await passwordPut(
      jsonRequest("/password", "PUT", { password: "the-new-password", creatorToken: CREATOR_TOKEN }),
      { params },
    );
    expect(res.status).toBe(400);
    const room = await db.room.findUnique({ where: { id: ROOM } });
    expect(room!.verifier).toBe(goodBundle());
    expect(room!.joinProof).toBe(JOIN_VERIFIER);
  });

  it("refuses a bundle outside the KDF policy", async () => {
    // m=8/t=1 makes every future offline guess about a thousand times
    // cheaper than policy.
    const cheap = JSON.stringify({ v: 2, alg: "argon2id", m: 8, t: 1, p: 1 });
    const res = await passwordPut(
      jsonRequest("/password", "PUT", {
        verifier: cheap,
        joinProof: "new-join-verifier",
        creatorToken: CREATOR_TOKEN,
      }),
      { params },
    );
    expect(res.status).toBe(400);
    expect(await db.room.findUnique({ where: { id: ROOM } })).toMatchObject({
      joinProof: JOIN_VERIFIER,
    });
  });

  it("refuses the change without the creator token, and with a wrong one", async () => {
    for (const token of [undefined, "not-the-token"]) {
      const res = await passwordPut(
        jsonRequest("/password", "PUT", {
          verifier: goodBundle(),
          joinProof: "new-join-verifier",
          creatorToken: token,
        }),
        { params },
      );
      expect(res.status).toBe(403);
    }
  });

  it("refuses a new bundle with no join verifier: that would reopen the room", async () => {
    const res = await passwordPut(
      jsonRequest("/password", "PUT", {
        verifier: goodBundle(),
        creatorToken: CREATOR_TOKEN,
      }),
      { params },
    );
    expect(res.status).toBe(400);
    const room = await db.room.findUnique({ where: { id: ROOM } });
    expect(room!.joinProof).toBe(JOIN_VERIFIER);
  });

  it("stores the bundle and the verifier the browser derived, together", async () => {
    const res = await passwordPut(
      jsonRequest("/password", "PUT", {
        verifier: goodBundle(),
        joinProof: "new-join-verifier",
        creatorToken: CREATOR_TOKEN,
      }),
      { params },
    );
    expect(res.status).toBe(200);
    const room = await db.room.findUnique({ where: { id: ROOM } });
    expect(room!.verifier).toBe(goodBundle());
    expect(room!.joinProof).toBe("new-join-verifier");
  });

  it("answers not-found for a room that does not exist", async () => {
    const res = await passwordPut(
      new Request("http://localhost/api/rooms/NOSUCHROOM/password", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          verifier: goodBundle(),
          joinProof: "v",
          creatorToken: CREATOR_TOKEN,
        }),
      }),
      { params: Promise.resolve({ roomId: "NOSUCHROOM" }) },
    );
    expect(res.status).toBe(404);
  });
});

describe("the evict route", () => {
  it("refuses two bare member ids", async () => {
    await twoMembers();
    callerAloneWithTargetAway();
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: CALLER }),
      { params },
    );
    expect(res.status).toBe(400);
    const target = await db.member.findFirst({ where: { id: TARGET, roomId: ROOM } });
    expect(target!.active).toBe(true);
    expect((await db.room.findUnique({ where: { id: ROOM } }))!.epoch).toBe(1);
  });

  it("refuses a request signed with a key that is not the caller's", async () => {
    await twoMembers();
    callerAloneWithTargetAway();
    // Somebody who learned both ids asks for the eviction, with a
    // perfectly well-formed proof of their own.
    const impostor = await newKeyPair();
    const proof = await signEvictProof(impostor.privJwk, ROOM, CALLER, TARGET);
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: CALLER, ...proof }),
      { params },
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("bad-proof");
    expect((await db.member.findFirst({ where: { id: TARGET, roomId: ROOM } }))!.active).toBe(true);
  });

  it("refuses a proof that names a different target than the request", async () => {
    const { caller } = await twoMembers();
    callerAloneWithTargetAway();
    const proof = await signEvictProof(caller.privJwk, ROOM, CALLER, "someone-else");
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: CALLER, ...proof }),
      { params },
    );
    expect(res.status).toBe(403);
  });

  it("refuses a proof that has gone stale", async () => {
    const { caller } = await twoMembers();
    callerAloneWithTargetAway();
    const staleAt = Date.now() - 11 * 60_000;
    const proof = await signEvictProof(caller.privJwk, ROOM, CALLER, TARGET, staleAt);
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: CALLER, ...proof }),
      { params },
    );
    expect(res.status).toBe(403);
  });

  it("writes the silent leaver out and bumps the epoch on a good proof", async () => {
    const { caller } = await twoMembers();
    callerAloneWithTargetAway();
    const proof = await signEvictProof(caller.privJwk, ROOM, CALLER, TARGET);
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: CALLER, ...proof }),
      { params },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).epoch).toBe(2);
    expect((await db.member.findFirst({ where: { id: TARGET, roomId: ROOM } }))!.active).toBe(false);
    expect((await db.room.findUnique({ where: { id: ROOM } }))!.epoch).toBe(2);
  });

  it("still defers to the relay when the target is not really away", async () => {
    const { caller } = await twoMembers();
    presence({ connected: [CALLER, TARGET], offlineSince: {} });
    const proof = await signEvictProof(caller.privJwk, ROOM, CALLER, TARGET);
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: CALLER, ...proof }),
      { params },
    );
    expect(res.status).toBe(409);
    expect((await db.member.findFirst({ where: { id: TARGET, roomId: ROOM } }))!.active).toBe(true);
  });

  it("tells a stranger nothing: an unknown caller is a conflict, not a proof check", async () => {
    await twoMembers();
    presence({ connected: [], offlineSince: {} });
    const outsider = await newKeyPair();
    const proof = await signEvictProof(outsider.privJwk, ROOM, "member-nobody", TARGET);
    const res = await evictPost(
      jsonRequest("/evict", "POST", { memberId: TARGET, callerId: "member-nobody", ...proof }),
      { params },
    );
    expect(res.status).toBe(409);
    expect((await db.member.findFirst({ where: { id: TARGET, roomId: ROOM } }))!.active).toBe(true);
  });
});

describe("the metrics route", () => {
  const saved = process.env.METRICS_TOKEN;
  afterEach(() => {
    if (saved === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = saved;
  });

  const call = (authorization?: string) =>
    metricsGet(
      new Request("http://localhost/api/metrics", {
        headers: authorization ? { authorization } : {},
      }),
    );

  it("is not there when no token is configured", async () => {
    delete process.env.METRICS_TOKEN;
    expect((await call()).status).toBe(404);
    expect((await call("Bearer anything")).status).toBe(404);
    expect((await call("Bearer ")).status).toBe(404);
  });

  it("keeps out everything but its bearer token", async () => {
    process.env.METRICS_TOKEN = "metrics-secret";
    expect((await call()).status).toBe(404);
    expect((await call("Bearer wrong")).status).toBe(404);
    expect((await call("Basic bWV0cmljcy1zZWNyZXQ=")).status).toBe(404);
    const ok = await call("Bearer metrics-secret");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });

  it("counts the rooms and the members still written in them", async () => {
    process.env.METRICS_TOKEN = "metrics-secret";
    await twoMembers();
    // A third member, with a key of its own (the registry keys members
    // by pubkey), who has since been written out.
    const gone = await newKeyPair();
    await makeMember("member-gone", gone.pubJwk);
    await db.member.update({ where: { id: "member-gone" }, data: { active: false } });
    const text = await (await call("Bearer metrics-secret")).text();
    expect(text).toContain("cipherchat_rooms_total 1");
    expect(text).toContain("cipherchat_rooms_live 1");
    expect(text).toContain("cipherchat_members_total 3");
    expect(text).toContain("cipherchat_members_active 2");
    expect(text).toContain("cipherchat_rooms_burned_total 0");
  });
});

describe("the upgrade route, held to the same policy", () => {
  beforeEach(async () => {
    await db.room.update({
      where: { id: ROOM },
      data: {
        verifier: JSON.stringify({ v: 1, salt: "legacy", salt2: "x" }),
        joinProof: null,
      },
    });
  });

  it("refuses a bundle outside the KDF policy", async () => {
    const res = await upgradePut(
      jsonRequest("/upgrade", "PUT", {
        verifier: JSON.stringify({ v: 2, alg: "argon2id", m: 8, t: 1, p: 1 }),
        creatorToken: CREATOR_TOKEN,
        joinProof: "join-proof-value",
      }),
      { params },
    );
    expect(res.status).toBe(400);
    expect((await db.room.findUnique({ where: { id: ROOM } }))!.joinProof).toBeNull();
  });

  it("refuses an upgrade with no join verifier, and changes nothing", async () => {
    const res = await upgradePut(
      jsonRequest("/upgrade", "PUT", {
        verifier: goodBundle(),
        creatorToken: CREATOR_TOKEN,
      }),
      { params },
    );
    expect(res.status).toBe(400);
    const room = await db.room.findUnique({ where: { id: ROOM } });
    expect(room!.joinProof).toBeNull();
    expect(JSON.parse(room!.verifier ?? "").v).toBe(1);
  });

  it("upgrades with a bundle within policy and a verifier", async () => {
    const res = await upgradePut(
      jsonRequest("/upgrade", "PUT", {
        verifier: goodBundle(),
        creatorToken: CREATOR_TOKEN,
        joinProof: "join-proof-value",
      }),
      { params },
    );
    expect(res.status).toBe(200);
    const room = await db.room.findUnique({ where: { id: ROOM } });
    expect(room!.verifier).toBe(goodBundle());
    expect(room!.joinProof).toBe("join-proof-value");
  });
});
