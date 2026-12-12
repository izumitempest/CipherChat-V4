// THE RELAY, LIVE
//
// The pure modules say what a join may contain (relay-join.test.ts) and
// what a socket may speak for (relay-binding.test.ts). This file brings
// the real relay up, on its own ports, and talks to it with a real
// socket.io client, because the property that matters is about the
// service as a whole:
//
//   - a join is only as good as its token: no token, a token that does
//     not verify, or a token for another room or member closes the
//     socket. The token used to be optional.
//   - the relay forwards frames and presence and NOTHING else: it names
//     members by id, carries no keys or names, and the events that used
//     to travel in plaintext (typing, spent, early burn, a client's
//     room:burn) do not exist any more
//   - a socket speaks only for the member its token bound it to
//
// The relay runs under bun (it is a bun service and imports TypeScript
// without extensions). Without bun on this machine the file skips,
// and says so.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { Socket, io } from "socket.io-client";
import { makeSocketToken } from "@/lib/socket-token";

const SECRET = "relay-integration-secret";
const ROOM = "LIVEROOM1";

const hasBun = await new Promise<boolean>((resolve) => {
  const probe = spawn(process.env.BUN ?? "bun", ["--version"], { stdio: "ignore" });
  probe.on("error", () => resolve(false));
  probe.on("exit", (code) => resolve(code === 0));
});

/** A port nobody is listening on, handed to the relay. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

describe.skipIf(!hasBun)("the relay, live", () => {
  let child: ChildProcess | null = null;
  let relayUrl = "";
  let internal = "";
  const sockets: Socket[] = [];

  beforeAll(async () => {
    const port = await freePort();
    const internalPort = await freePort();
    relayUrl = `http://127.0.0.1:${port}`;
    internal = `http://127.0.0.1:${internalPort}`;
    child = spawn(
      process.env.BUN ?? "bun",
      ["run", "mini-services/relay-service/index.ts"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          RELAY_INTERNAL_TOKEN: SECRET,
          RELAY_PORT: String(port),
          RELAY_INTERNAL_PORT: String(internalPort),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    // The relay is up when its internal port answers.
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error("the relay exited before it listened");
      if (Date.now() > deadline) throw new Error("the relay never came up");
      try {
        const res = await fetch(`${internal}/presence/${ROOM}`, {
          headers: { "x-internal-token": SECRET },
          signal: AbortSignal.timeout(1000),
        });
        if (res.status === 200) break;
      } catch {
        // not yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        child!.once("exit", resolve);
        setTimeout(resolve, 3000);
      });
    }
  });

  // Every socket is closed after its case, and the case is not over
  // until the relay agrees the room is empty: the next case starts
  // from nothing, with no half-closed socket still seated in it.
  afterEach(async () => {
    for (const s of sockets) s.disconnect();
    sockets.length = 0;
    const deadline = Date.now() + 5_000;
    for (;;) {
      const res = await fetch(`${internal}/presence/${ROOM}`, {
        headers: { "x-internal-token": SECRET },
      });
      const snapshot = (await res.json()) as { connected: string[] };
      if (snapshot.connected.length === 0) return;
      if (Date.now() > deadline) throw new Error("the room never emptied");
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  /** A fresh socket to the relay, connected. */
  async function connect(): Promise<Socket> {
    const socket = io(relayUrl, { forceNew: true, reconnection: false, timeout: 5_000 });
    sockets.push(socket);
    await once(socket, "connect");
    return socket;
  }

  function once<T>(socket: Socket, event: string, ms = 5_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        socket.off(event, handler);
        reject(new Error(`timed out waiting for "${event}"`));
      }, ms);
      const handler = (data: T) => {
        clearTimeout(t);
        resolve(data);
      };
      socket.once(event, handler);
    });
  }

  /** True when nothing named `event` arrives within the window. */
  function silence(socket: Socket, events: string[], ms = 400): Promise<boolean> {
    return new Promise((resolve) => {
      let heard = false;
      const heardIt = () => {
        heard = true;
      };
      for (const e of events) socket.once(e, heardIt);
      setTimeout(() => {
        for (const e of events) socket.off(e, heardIt);
        resolve(!heard);
      }, ms);
    });
  }

  /** A joined socket for `memberId`, holding a good token, and the
   *  room state the relay answered the join with. */
  async function joinAs(memberId: string): Promise<{
    socket: Socket;
    state: { roomId: string; members: { memberId: string }[] };
  }> {
    const socket = await connect();
    const token = await makeSocketToken(SECRET, ROOM, memberId);
    const state = once<{ roomId: string; members: { memberId: string }[] }>(socket, "room:state");
    socket.emit("room:join", { roomId: ROOM, memberId, rejoined: false, socketToken: token });
    return { socket, state: await state };
  }

  it("is brought up beside the test", async () => {
    const res = await fetch(`${internal}/presence/${ROOM}`, {
      headers: { "x-internal-token": SECRET },
    });
    expect(res.status).toBe(200);
  });

  describe("the join is only as good as its token", () => {
    it("closes the socket of a join with no token", async () => {
      const socket = await connect();
      const gone = once<string>(socket, "disconnect");
      socket.emit("room:join", { roomId: ROOM, memberId: "member-a" });
      // socket.io's own name for "the server closed this socket".
      expect(await gone).toBe("io server disconnect");
    });

    it("closes the socket of a token that does not verify", async () => {
      const socket = await connect();
      const gone = once<string>(socket, "disconnect");
      const forged = await makeSocketToken("another-secret-entirely", ROOM, "member-a");
      socket.emit("room:join", { roomId: ROOM, memberId: "member-a", socketToken: forged });
      expect(await gone).toBe("io server disconnect");
    });

    it("closes the socket of a token made for another room", async () => {
      const socket = await connect();
      const gone = once<string>(socket, "disconnect");
      const elsewhere = await makeSocketToken(SECRET, "OTHERROOM", "member-a");
      socket.emit("room:join", { roomId: ROOM, memberId: "member-a", socketToken: elsewhere });
      expect(await gone).toBe("io server disconnect");
    });

    it("closes the socket of a member borrowing another member's token", async () => {
      const socket = await connect();
      const gone = once<string>(socket, "disconnect");
      const theirs = await makeSocketToken(SECRET, ROOM, "member-b");
      socket.emit("room:join", { roomId: ROOM, memberId: "member-a", socketToken: theirs });
      expect(await gone).toBe("io server disconnect");
    });

    it("closes the socket of a token that has aged out", async () => {
      const socket = await connect();
      const gone = once<string>(socket, "disconnect");
      const expired = await makeSocketToken(SECRET, ROOM, "member-a", -1);
      socket.emit("room:join", { roomId: ROOM, memberId: "member-a", socketToken: expired });
      expect(await gone).toBe("io server disconnect");
    });

    it("closes the socket of a join that is not shaped like one at all", async () => {
      for (const bad of [
        { roomId: { poison: true }, memberId: "member-a", socketToken: "x.y.z" },
        { roomId: ROOM, memberId: "a:b", socketToken: "x.y.z" },
        "room:join",
      ]) {
        const socket = await connect();
        const gone = once<string>(socket, "disconnect");
        socket.emit("room:join", bad);
        expect(await gone).toBe("io server disconnect");
      }
    });

    it("admits a join with a good token, and answers with the room by member ids", async () => {
      const { state } = await joinAs("member-a");
      expect(state.roomId).toBe(ROOM);
      // Ids, and nothing else about anybody: no names, no keys.
      expect(state.members).toEqual([{ memberId: "member-a" }]);
    });
  });

  describe("what the relay carries", () => {
    it("announces a newcomer by id, and by nothing else", async () => {
      const { socket: a } = await joinAs("member-a");
      const joined = once<Record<string, unknown>>(a, "member:joined");
      await joinAs("member-b");
      expect(await joined).toEqual({
        roomId: ROOM,
        memberId: "member-b",
        rejoined: false,
      });
    });

    it("delivers a frame to the others and acks it to the sender", async () => {
      const { socket: a } = await joinAs("member-a");
      const { socket: b } = await joinAs("member-b");
      const received = once<{ roomId: string; envelope: unknown }>(b, "message:new");
      const ack = once<{ id: string; roomId: string }>(a, "message:ack");
      const envelope = { v: 3, id: "frame-1", kv: 1, from: "member-a" };
      a.emit("message:send", { roomId: ROOM, envelope });
      expect((await received).envelope).toEqual(envelope);
      expect(await ack).toMatchObject({ id: "frame-1", roomId: ROOM });
    });

    it("drops a frame from a socket that never joined the room, and acks nothing", async () => {
      const { socket: a } = await joinAs("member-a");
      const stranger = await connect();
      const quiet = silence(a, ["message:new"]);
      const unacked = silence(stranger, ["message:ack"]);
      stranger.emit("message:send", { roomId: ROOM, envelope: { id: "x" } });
      expect(await quiet).toBe(true);
      expect(await unacked).toBe(true);
    });

    it("drops a frame that is over the size cap, and closes the socket that sent it", async () => {
      const { socket: a } = await joinAs("member-a");
      const gone = once<string>(a, "disconnect");
      a.emit("message:send", {
        roomId: ROOM,
        envelope: { id: "huge", payload: "x".repeat(200 * 1024) },
      });
      expect(await gone).toBe("io server disconnect");
    });

    it("carries a key request to the room, naming the asker by its bound id", async () => {
      const { socket: a } = await joinAs("member-a");
      const { socket: b } = await joinAs("member-b");
      const asked = once<{ roomId: string; from: string }>(a, "key:request");
      // B may not ask as somebody else: the relay names the member the
      // token bound this socket to.
      b.emit("key:request", { roomId: ROOM, from: "member-a" });
      expect(await asked).toEqual({ roomId: ROOM, from: "member-b" });
    });

    it("names the target of an eviction, and the member asking", async () => {
      const { socket: a } = await joinAs("member-a");
      const { socket: b } = await joinAs("member-b");
      const announced = once<Record<string, unknown>>(b, "member:expired");
      a.emit("member:expired", { roomId: ROOM, memberId: "member-b" });
      expect(await announced).toEqual({
        roomId: ROOM,
        memberId: "member-b",
        callerId: "member-a",
      });
    });

    it("speaks for the socket's own member on a leave, never for an id it typed", async () => {
      const { socket: a } = await joinAs("member-a");
      const { socket: b } = await joinAs("member-b");
      const left = once<Record<string, unknown>>(b, "member:left");
      // A announces that B left. B did not.
      a.emit("member:leave", { roomId: ROOM, memberId: "member-b" });
      expect(await left).toEqual({ roomId: ROOM, memberId: "member-a" });
    });

    it("reports a silent departure as presence, and nothing more", async () => {
      const { socket: a } = await joinAs("member-a");
      const { socket: b } = await joinAs("member-b");
      const away = once<Record<string, unknown>>(a, "member:presence");
      b.disconnect();
      expect(await away).toEqual({
        roomId: ROOM,
        memberId: "member-b",
        connected: false,
      });
      // And the internal clock behind the eviction grace was started.
      const res = await fetch(`${internal}/presence/${ROOM}`, {
        headers: { "x-internal-token": SECRET },
      });
      const snapshot = (await res.json()) as {
        connected: string[];
        offlineSince: Record<string, number>;
      };
      expect(snapshot.connected).toEqual(["member-a"]);
      expect(typeof snapshot.offlineSince["member-b"]).toBe("number");
    });

    it("no longer has the events that travelled in plaintext", async () => {
      const { socket: a } = await joinAs("member-a");
      const { socket: b } = await joinAs("member-b");
      const quiet = silence(b, [
        "member:typing",
        "message:spent",
        "message:burn",
        "room:burned",
      ]);
      a.emit("member:typing", { roomId: ROOM, memberId: "member-b", alias: "Somebody" });
      a.emit("message:spent", { roomId: ROOM, messageId: "m1" });
      a.emit("message:burn", { roomId: ROOM, messageId: "m1", senderId: "member-b" });
      // A client cannot burn the room: the server's terminate call is
      // the only thing that says "room:burned", and a socket that tries
      // is left connected, having achieved nothing.
      const stays = silence(a, ["room:burned"]);
      a.emit("room:burn", { roomId: ROOM });
      expect(await quiet).toBe(true);
      expect(await stays).toBe(true);
      expect(a.connected).toBe(true);
    });

    it("burns the room only on the server's say-so, over the token-guarded port", async () => {
      const { socket: a } = await joinAs("member-a");
      // Without the internal token, nobody can terminate anything.
      const refused = await fetch(`${internal}/terminate/${ROOM}`, { method: "POST" });
      expect(refused.status).toBe(403);
      const alive = silence(a, ["room:burned"]);
      expect(await alive).toBe(true);

      // The listener goes up first: the relay announces the burn before
      // it answers the call.
      const burned = once(a, "room:burned");
      const res = await fetch(`${internal}/terminate/${ROOM}`, {
        method: "POST",
        headers: { "x-internal-token": SECRET },
      });
      expect(res.status).toBe(200);
      expect(await burned).toEqual({ roomId: ROOM });
    });
  });

  describe("the internal port", () => {
    it("answers nothing without the token, and refuses an empty one", async () => {
      expect((await fetch(`${internal}/presence/${ROOM}`)).status).toBe(403);
      const empty = await fetch(`${internal}/presence/${ROOM}`, {
        headers: { "x-internal-token": "" },
      });
      expect(empty.status).toBe(403);
      const wrong = await fetch(`${internal}/presence/${ROOM}`, {
        headers: { "x-internal-token": "not-the-token" },
      });
      expect(wrong.status).toBe(403);
    });

    it("answers 404 off its two paths", async () => {
      const res = await fetch(`${internal}/anything`, {
        headers: { "x-internal-token": SECRET },
      });
      expect(res.status).toBe(404);
    });
  });
});
