import { createServer } from "http";
import { timingSafeEqual } from "node:crypto";
import { Server, Socket } from "socket.io";
import {
  TokenBucket,
  RELAY_FRAME_RATE,
  RELAY_FRAME_BURST,
  RELAY_BYTE_RATE,
  RELAY_BYTE_BURST,
  RELAY_JOIN_RATE,
  RELAY_JOIN_BURST,
  frameSizeWithinCap,
} from "../../src/lib/rate-limit";
import { SocketMembership } from "../../src/lib/relay-binding";
import { parseJoinRequest, tokenMatchesJoin, isMemberId } from "../../src/lib/relay-join";
import { verifySocketToken } from "../../src/lib/socket-token";

/** Structured JSON logger for the relay. Each log line is a JSON
 *  object with a level, timestamp, and message, plus optional fields.
 *  Easy to ingest with log collectors (Vector, Fluentd, CloudWatch,
 *  etc.). Sensitive fields (message contents, keys) are never logged. */
function relayLog(
  level: "info" | "warn" | "error",
  msg: string,
  fields: Record<string, unknown> = {},
) {
  const line = JSON.stringify({
    level,
    ts: new Date().toISOString(),
    service: "cipherchat-relay",
    msg,
    ...fields,
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/**
 * CipherChat relay: the server only forwards frames.
 *
 * This service holds no database and no message history. It keeps a
 * room-scoped presence table in memory and forwards opaque padded
 * encrypted frames between members. It cannot read anything it relays.
 *
 * Hardening (Task 19.6):
 *   - every socket gets a token bucket: sustained 20 frames/sec with a
 *     bounded burst. Floods are dropped, not relayed
 *   - any socket message over the frame-size cap is a protocol
 *     violation and disconnects the socket (memory-DoS guard)
 *   - a socket may join at most 16 rooms
 *
 * Authentication (the socket token):
 *   - a join is only as good as its socket token. The registry mints a
 *     token for a member who proved the password (POST /socket-token),
 *     keyed with the secret the relay and the registry share, and the
 *     relay binds the socket to the member id INSIDE the token.
 *   - a join with no token, a token that does not verify, or a token
 *     for another room or another member disconnects the socket. The
 *     token used to be optional, and a tokenless join with any member
 *     id was enough to be shown the room's roster and every frame after
 *     it. It is not optional any more.
 *   - the relay keeps no identity material. Public keys come from the
 *     REST registry, which is keyed by pubkey and cannot be poisoned by
 *     a forged join; the relay only ever names members by id.
 *
 * Silent-departure grace (Task 21.1):
 *   - when a member's LAST socket drops we stamp wentOfflineAt, so
 *     the presence snapshot can tell the REST layer not just WHO is
 *     offline but for how long (the eviction grace floor)
 *   - GET /presence/:roomId on the INTERNAL port (3004, token-guarded,
 *     never routed through the gateway) is the authoritative source for
 *     connected sockets that the /evict route consults before writing
 *     anyone out
 *   - member:expired is the coordinator's REST-confirmed announcement
 *     that a silent leaver was evicted. Receivers verify against
 *     the registry before acting, exactly as with member:left
 */

const MAX_ROOMS_PER_SOCKET = 16;
/** members the relay will hold for one room. The app's own cap is
 *  lower (twelve), but the relay does not know that and must not
 *  let a socket plant thousands of member ids in one room. */
const MAX_MEMBERS_PER_ROOM = 64;

/** The shared secret behind every socket token and behind the internal
 *  port. Empty means none was configured: every join is refused and the
 *  internal port answers 403 to everything (fail closed, never
 *  "verify with an empty key"). */
const INTERNAL_TOKEN = process.env.RELAY_INTERNAL_TOKEN ?? "";

/** How long a rate bucket outlives its last use. It has to outlive a
 *  reconnect, or dropping and reopening the socket would hand a member
 *  a fresh budget; it must not be forever, or every member who ever
 *  passed through leaves a permanent entry. */
const BUCKET_IDLE_MS = 10 * 60_000;
/** How long the relay remembers that a member went offline. The
 *  eviction floor is a minute; a day is far past any grace clock that
 *  will still be consulted, and without a horizon a room nobody
 *  terminates keeps one entry per silent departure forever. */
const OFFLINE_MEMORY_MS = 24 * 60 * 60_000;

/** Warn lines a stranger can provoke (refused joins, ignored burns) are
 *  reported once per window with a count, not one line each: a loop of
 *  bad tokens must not be able to fill the log. */
const REPORT_WINDOW_MS = 10_000;
const reported = new Map<string, { count: number; at: number }>();
function reportThrottled(key: string, msg: string, fields: Record<string, unknown>): void {
  const t = Date.now();
  const seen = reported.get(key) ?? { count: 0, at: 0 };
  seen.count += 1;
  if (t - seen.at < REPORT_WINDOW_MS) {
    reported.set(key, seen);
    return;
  }
  reported.set(key, { count: 0, at: t });
  relayLog("warn", msg, { ...fields, sinceLastLine: seen.count });
}

/**
 * Who may open a socket.
 *
 * The relay used to answer every origin ("*"). The relay holds no
 * content, but it does hold the room map and the presence table, and
 * a page on any site could open a socket, join a room it knows the id
 * of, and read the presence and the frames it is sent. The frames are
 * encrypted, so the worst a stranger gets is the room's membership
 * and their traffic shape. Still, the relay has no business serving
 * a page that is not the app.
 *
 * The list comes from RELAY_ALLOWED_ORIGINS (comma separated). With
 * nothing set, the defaults are the local app and the deployed site.
 * The dev origins the QA gateway uses are allowed too, or the preview
 * would not work, and so are the onion addresses, because Tor
 * generates that address at runtime and the operator cannot list it
 * before the first boot.
 */
function allowedOrigins(): string[] {
  const raw = process.env.RELAY_ALLOWED_ORIGINS ?? "";
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length) return list;
  const out = ["http://localhost:3000", "http://127.0.0.1:3000"];
  const site = process.env.CADDY_SITE;
  if (site) {
    out.push(`https://${site}`);
    out.push(`http://${site}`);
  }
  return out;
}

// The origins that cannot be listed by name: the QA gateway and the
// preview tunnels in front of the local dev server, and the onion
// address Tor writes on the first boot.
const PATTERN_ORIGINS = [/\.space-z\.ai$/i, /\.trycloudflare\.com$/i, /\.onion$/i];

function originAllowed(origin: string): boolean {
  if (allowedOrigins().includes(origin)) return true;
  return PATTERN_ORIGINS.some((re) => re.test(origin));
}

const httpServer = createServer();
const io = new Server(httpServer, {
  // DO NOT change the path: Caddy uses it to forward requests.
  path: "/",
  cors: {
    origin: (origin, callback) => {
      // No Origin header: not a browser (a health check, a script).
      if (!origin) {
        callback(null, true);
        return;
      }
      callback(null, originAllowed(origin));
    },
    methods: ["GET", "POST"],
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  maxHttpBufferSize: 1_000_000, // frame-size cap is enforced per message below
});

// roomId -> (memberId -> socket ids). The relay names members by id
// and nothing else: no keys, no aliases. Everything a client needs to
// decide who somebody is comes from the REST registry.
const rooms = new Map<string, Map<string, Set<string>>>();

interface MemberBuckets {
  frames: TokenBucket;
  bytes: TokenBucket;
  /** when a bucket in this map was last used, for the idle sweep */
  touched: number;
}

// Per-member rate buckets, keyed by "roomId:memberId". A member with
// multiple sockets shares one budget instead of one per socket.
const memberBuckets = new Map<string, MemberBuckets>();

function memberBucketKey(roomId: string, memberId: string): string {
  return `${roomId}:${memberId}`;
}

function getOrCreateMemberBuckets(roomId: string, memberId: string): MemberBuckets {
  const key = memberBucketKey(roomId, memberId);
  let b = memberBuckets.get(key);
  if (!b) {
    b = {
      frames: new TokenBucket({
        ratePerSec: RELAY_FRAME_RATE,
        capacity: RELAY_FRAME_BURST,
      }),
      bytes: new TokenBucket({
        ratePerSec: RELAY_BYTE_RATE,
        capacity: RELAY_BYTE_BURST,
      }),
      touched: Date.now(),
    };
    memberBuckets.set(key, b);
  }
  return b;
}

// "roomId:memberId" -> epoch ms when their last socket dropped. Set on
// silent departure, cleared on any return (join / clean leave). This is
// the clock behind the eviction grace floor. REST asks, the relay answers.
const wentOfflineAt = new Map<string, number>();

function presenceKey(roomId: string, memberId: string) {
  return `${roomId}:${memberId}`;
}

/** The members of a room, as the relay knows them: ids, nothing more. */
function roomMembers(roomId: string) {
  const room = rooms.get(roomId);
  if (!room) return [];
  return Array.from(room.keys()).map((memberId) => ({ memberId }));
}

function memberSockets(roomId: string, exceptSocketId?: string): Socket[] {
  const room = rooms.get(roomId);
  if (!room) return [];
  const out: Socket[] = [];
  for (const sockets of room.values()) {
    for (const sid of sockets) {
      if (sid !== exceptSocketId) {
        const s = io.sockets.sockets.get(sid);
        if (s) out.push(s);
      }
    }
  }
  return out;
}

io.on("connection", (socket) => {
  relayLog("info", "socket connected", { socketId: socket.id });
  // The member ids this socket holds, one per room, taken from the
  // socket token at JOIN and kept for the life of the socket. Every
  // later event speaks for the bound id, never for one the client
  // types. A client used to be able to announce that somebody else
  // left, or speak as somebody else.
  const bound = new SocketMembership();
  // This socket's per-room-member buckets: roomId -> {frames, bytes}.
  // All of a member's sockets share one budget, so a member with many
  // sockets cannot multiply their frame or byte rate.
  const socketMemberBuckets = new Map<string, MemberBuckets>();
  // Join attempts: a burst that clears a full set of rooms on
  // reconnect, then a slow drip.
  const joinBucket = new TokenBucket({
    ratePerSec: RELAY_JOIN_RATE,
    capacity: RELAY_JOIN_BURST,
  });

  /** The member id this socket holds for a room, or null when it has
   *  not joined that room. */
  function memberIdFor(roomId: string): string | null {
    return bound.memberIdFor(roomId);
  }

  /** The rate buckets for the member this socket holds in a room.
   *  Looked up (or created) the first time the socket spends there. */
  function memberBucketsFor(roomId: string): MemberBuckets | null {
    const memberId = memberIdFor(roomId);
    if (!memberId) return null;
    let b = socketMemberBuckets.get(roomId);
    if (!b) {
      b = getOrCreateMemberBuckets(roomId, memberId);
      socketMemberBuckets.set(roomId, b);
    }
    b.touched = Date.now();
    return b;
  }

  /** Enforce the per-member frame budget for the room this frame is
   *  being sent to. Returns false when the frame should be dropped. */
  function frameAllowed(roomId: string): boolean {
    const b = memberBucketsFor(roomId);
    return b ? b.frames.tryTake() : false;
  }

  /** Enforce the per-member byte budget for the room this frame is
   *  being sent to, charged with the frame's own size. */
  function bytesAllowed(roomId: string, size: number): boolean {
    const b = memberBucketsFor(roomId);
    return b ? b.bytes.tryTake(size) : false;
  }

  /** Enforce the hard size cap. Violations disconnect the socket.
   *  Returns the frame's size in bytes, or null when the frame is
   *  over the cap. */
  function frameSize(data: unknown): number | null {
    try {
      const json = JSON.stringify(data ?? {});
      if (!frameSizeWithinCap(json)) return null;
      return json.length;
    } catch {
      return null;
    }
  }

  function withinSizeCap(data: unknown): boolean {
    return frameSize(data) !== null;
  }

  socket.on("room:join", async (data: unknown) => {
    if (!withinSizeCap(data)) {
      socket.disconnect(true);
      return;
    }
    // Join churn is rate-limited like everything else a socket sends:
    // every join broadcasts to the room, and every one of those
    // broadcasts makes the clients refresh their roster from REST.
    if (!joinBucket.tryTake()) return;
    const join = parseJoinRequest(data);
    // The token is the whole of the authentication. The registry mints
    // one for a member who proved the password, and it names the room
    // and the member; the join has to claim exactly those two. Anything
    // else is not a member arriving, and the socket is closed rather
    // than left to try again on the same connection.
    const token = join ? await verifySocketToken(INTERNAL_TOKEN, join.socketToken) : null;
    if (socket.disconnected) return;
    if (!join || !token || !tokenMatchesJoin(token, join)) {
      reportThrottled("join", "joins refused: no token, a token that does not verify, or a token for another room or member", {
        socketId: socket.id,
      });
      socket.disconnect(true);
      return;
    }
    const { roomId } = join;
    const memberId = token.memberId;
    // A socket holds ONE member per room. It cannot swap ids inside a
    // room it already holds, and it holds at most MAX_ROOMS_PER_SOCKET.
    const held = memberIdFor(roomId);
    if (held !== null && held !== memberId) return;
    if (held === null && bound.size >= MAX_ROOMS_PER_SOCKET) return;

    let room = rooms.get(roomId);
    if (!room) {
      room = new Map();
      rooms.set(roomId, room);
    }
    let sockets = room.get(memberId);
    const isNewMember = !sockets;
    if (!sockets) {
      if (room.size >= MAX_MEMBERS_PER_ROOM) {
        // The relay's room map is memory. A member id must not be able
        // to grow it without bound: the room keeps the members it has,
        // and the new one is refused.
        relayLog("warn", "room at member cap, join refused", { roomId });
        return;
      }
      sockets = new Set();
      room.set(memberId, sockets);
    }
    sockets.add(socket.id);
    bound.join(roomId, memberId);
    socket.join(`room:${roomId}`);
    wentOfflineAt.delete(presenceKey(roomId, memberId)); // they came back

    socket.emit("room:state", { roomId, members: roomMembers(roomId) });
    if (isNewMember) {
      for (const s of memberSockets(roomId, socket.id)) {
        s.emit("member:joined", { roomId, memberId, rejoined: join.rejoined });
      }
    } else {
      for (const s of memberSockets(roomId, socket.id)) {
        s.emit("member:presence", { roomId, memberId, connected: true });
      }
    }
    relayLog("info", `${isNewMember ? "joined" : "re-joined"} room`, {
      roomId,
      memberId: memberId.slice(-6),
      isNewMember,
    });
  });

  socket.on("message:send", (data: { roomId?: unknown; envelope?: unknown }) => {
    const roomId = typeof data?.roomId === "string" ? data.roomId : "";
    if (!roomId || !data.envelope) return;
    const size = frameSize(data);
    if (size === null) {
      // Protocol violation: hard disconnect (memory-DoS guard).
      relayLog("warn", "oversized frame, disconnecting", { socketId: socket.id });
      socket.disconnect(true);
      return;
    }
    // The sender has to be in the room. A socket that never joined
    // used to be able to push frames into any room it knew the id of.
    if (!memberIdFor(roomId)) return;
    if (!frameAllowed(roomId)) return; // over the member's budget, dropped
    if (!bytesAllowed(roomId, size)) return; // over the member's byte budget, dropped
    const envelope = data.envelope as { id?: string };
    for (const s of memberSockets(roomId, socket.id)) {
      s.emit("message:new", { roomId, envelope: data.envelope });
    }
    socket.emit("message:ack", { id: envelope?.id, roomId });
  });

  // Everything that used to travel as its own plaintext event (typing
  // whispers, spent notices, early burns) rides the encrypted frames
  // now, and has for the whole v3 protocol. Those handlers were
  // unauthenticated side doors into a member's name and into view-once
  // files, so they are gone rather than kept "for older clients": an
  // older client cannot read a v3 room in the first place.

  // A member stuck on an old key version asks for delivery. Members
  // answer with ECDH-wrapped offers; the relay still sees nothing.
  socket.on("key:request", (data: { roomId?: unknown }) => {
    const roomId = typeof data?.roomId === "string" ? data.roomId : "";
    if (!roomId) return;
    const from = memberIdFor(roomId);
    if (!from) return;
    if (!frameAllowed(roomId)) return;
    for (const s of memberSockets(roomId, socket.id)) {
      s.emit("key:request", { roomId, from });
    }
  });

  socket.on("member:leave", (data: { roomId?: unknown }) => {
    const roomId = typeof data?.roomId === "string" ? data.roomId : "";
    if (!roomId) return;
    // The member id is the one this socket holds for the room. A
    // client used to be able to announce that somebody else left,
    // which moved a live member's presence clock.
    const memberId = memberIdFor(roomId);
    if (!memberId) return;
    if (!frameAllowed(roomId)) return; // at least rate-limit the churn
    for (const s of memberSockets(roomId, socket.id)) {
      s.emit("member:left", { roomId, memberId });
    }
    socket.leave(`room:${roomId}`);
    removeFromRoom(roomId, memberId, socket.id);
    bound.leave(roomId);
    // A clean leave is not a silent one, so no grace clock starts.
    wentOfflineAt.delete(presenceKey(roomId, memberId));
  });

  // The coordinator's announcement that a silent leaver was evicted
  // server-side (REST-confirmed before it ever got here). The member
  // the event names is the TARGET, taken from the request; the member
  // asking is the one this socket holds. Receivers re-confirm the
  // target against the registry before evicting or rotating. The relay
  // only forwards and is not an authority.
  socket.on("member:expired", (data: { roomId?: unknown; memberId?: unknown }) => {
    const roomId = typeof data?.roomId === "string" ? data.roomId : "";
    if (!roomId) return;
    const callerId = memberIdFor(roomId);
    if (!callerId) return;
    if (!isMemberId(data.memberId)) return;
    if (!frameAllowed(roomId)) return;
    for (const s of memberSockets(roomId, socket.id)) {
      s.emit("member:expired", { roomId, memberId: data.memberId, callerId });
    }
  });

  // Room termination is NOT a client-facing event. The old handler
  // broadcast "room:burned" and deleted relay room state on any
  // socket's say-so — no token, no signature — which handed anyone
  // holding an invite link (the weakest credential in the system) a
  // one-event kill switch over every member's live session. Authority
  // lives server-side now: REST /burn (creator token) calls the
  // token-guarded /terminate/:roomId below,
  // which is the ONLY thing that emits "room:burned".
  socket.on("room:burn", (data: { roomId?: unknown }) => {
    reportThrottled("burn", "ignored unauthenticated room:burn", {
      socketId: socket.id,
    });
    void data;
  });

  socket.on("disconnect", () => {
    relayLog("info", "socket disconnected", { socketId: socket.id });
    for (const roomId of bound.rooms()) {
      const memberId = bound.leave(roomId) as string;
      const stillConnected = removeFromRoom(roomId, memberId, socket.id);
      if (!stillConnected) {
        // Silent departure: start the grace clock the /evict route
        // will later consult.
        wentOfflineAt.set(presenceKey(roomId, memberId), Date.now());
        for (const s of memberSockets(roomId)) {
          s.emit("member:presence", { roomId, memberId, connected: false });
        }
      }
    }
  });

  socket.on("error", (err) =>
    relayLog("error", "socket error", { socketId: socket.id, error: String(err) }),
  );
});

function removeFromRoom(roomId: string, memberId: string, socketId: string): boolean {
  const room = rooms.get(roomId);
  if (!room) return false;
  const sockets = room.get(memberId);
  if (!sockets) return false;
  sockets.delete(socketId);
  if (sockets.size === 0) {
    room.delete(memberId);
  }
  if (room.size === 0) rooms.delete(roomId);
  return room.has(memberId);
}

// The idle sweep. Two maps grow with use and have no natural end of
// their own: the rate buckets (one per room-member that ever sent a
// frame) and the offline stamps (one per silent departure). Once a
// minute, everything past its horizon goes.
setInterval(() => {
  const t = Date.now();
  for (const [key, b] of memberBuckets) {
    if (t - b.touched > BUCKET_IDLE_MS) memberBuckets.delete(key);
  }
  for (const [key, at] of wentOfflineAt) {
    if (t - at > OFFLINE_MEMORY_MS) wentOfflineAt.delete(key);
  }
}, 60_000).unref();

/** The ports are fixed in deployment (compose publishes these two).
 *  Overridable for one reason: so a test can bring a relay up beside
 *  whatever else is running on this machine. */
const PORT = Number(process.env.RELAY_PORT) || 3003;
httpServer.listen(PORT, () => {
  relayLog("info", "CipherChat blind relay listening", {
    port: PORT,
    tokenArmed: !!INTERNAL_TOKEN,
  });
  if (!INTERNAL_TOKEN) {
    relayLog("error", "RELAY_INTERNAL_TOKEN is not set: every join will be refused");
  }
});

/* ------------------------------------------------------------------ *
 * INTERNAL PRESENCE SNAPSHOT (port 3004): the authoritative source
 * for connected sockets, consulted by the REST /evict route. Not
 * routed through the gateway; guarded by a shared token so only the
 * API tier can ask. Failures on this port never affect message relay.
 * ------------------------------------------------------------------ */

const INTERNAL_PORT = Number(process.env.RELAY_INTERNAL_PORT) || 3004;

/** Auth for the internal ports. Refuses EVERYTHING when the token is
 *  unset (an empty header value must never match an unset token — the
 *  old `!==` comparison let `X-Internal-Token:` with an empty value
 *  through exactly then), and compares in constant time when set. */
function internalTokenOk(header: unknown): boolean {
  if (!INTERNAL_TOKEN || typeof header !== "string") return false;
  const a = Buffer.from(header);
  const b = Buffer.from(INTERNAL_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function terminateRoom(roomId: string) {
  for (const s of memberSockets(roomId)) {
    s.emit("room:burned", { roomId });
  }
  rooms.delete(roomId);
  const prefix = `${roomId}:`;
  for (const key of [...wentOfflineAt.keys()]) {
    if (key.startsWith(prefix)) wentOfflineAt.delete(key);
  }
  // The room is over; its members have nowhere left to spend a budget.
  for (const key of [...memberBuckets.keys()]) {
    if (key.startsWith(prefix)) memberBuckets.delete(key);
  }
  relayLog("info", "room terminated", { roomId });
}

createServer((req, res) => {
  const url = req.url ?? "";

  // POST /terminate/:roomId: the burn path's relay half. The REST
  // /burn route calls this after it has burned the room in the
  // registry, so connected members hear "room:burned" (the event
  // every client already runs its burn sequence on) instead of
  // typing into a dead room until their next poll. Same token guard
  // as presence; never routed through the gateway.
  if (url.startsWith("/terminate/") && req.method === "POST") {
    if (!internalTokenOk(req.headers["x-internal-token"])) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    const roomId = url.slice("/terminate/".length).split("?")[0];
    terminateRoom(roomId);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (!url.startsWith("/presence/")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not-found" }));
    return;
  }
  if (req.method !== "GET" || !internalTokenOk(req.headers["x-internal-token"])) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden" }));
    return;
  }
  const roomId = url.slice("/presence/".length).split("?")[0];
  const room = rooms.get(roomId);
  const connected = room ? Array.from(room.keys()) : [];
  const offlineSince: Record<string, number> = {};
  const prefix = `${roomId}:`;
  for (const [key, ts] of wentOfflineAt) {
    if (key.startsWith(prefix)) offlineSince[key.slice(prefix.length)] = ts;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ roomId, connected, offlineSince }));
}).listen(INTERNAL_PORT, () => {
  relayLog("info", "presence snapshot listening", {
    port: INTERNAL_PORT,
    tokenArmed: !!INTERNAL_TOKEN,
  });
});
