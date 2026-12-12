import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { IpRateLimiter, ROOM_INFO_PER_MIN, clientIp } from "@/lib/rate-limit";
import { roomExpired } from "@/lib/room-ttl";
import { argon2ParamsWithinLimits } from "@/lib/kdf-limits";
import { creatorTokenMatches } from "@/lib/creator-token";
import { readJsonBody } from "@/lib/api-body";

// PUT /api/rooms/:roomId/password. Change the room's password.
// Creator-only: the creator token authorizes the change.
//
// The password itself never arrives here. The creator's browser derives
// the new key bundle (argon2id, random salt) and the join verifier from
// it, and sends those two: the bundle is what a joiner unlocks with, and
// the join verifier is what the server checks a joiner's proof against.
// The server learns nothing about the password or the key. (This route
// used to take the password and derive the bundle itself, which handed
// the server the one secret the whole design keeps from it.)
//
// The bundle's argon2id parameters are validated against the shared
// kdf-limits policy, exactly like the verifier route: a hostile bundle
// must not make every future offline guess cheaper than policy.
//
// The join verifier is mandatory. Without one the room would keep the
// new bundle but fall back to the old rule (anyone with the link may
// join and read the roster), which is the opposite of a password
// change.
//
// Rate-limited like the verifier route: this is a write path that also
// doubles as an existence oracle for the room.
const passwordLimiter = new IpRateLimiter({ limit: ROOM_INFO_PER_MIN, windowMs: 60_000 });

const JOIN_PROOF_MAX = 128;

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  if (!passwordLimiter.allow(clientIp(request))) {
    return NextResponse.json({ error: "slow-down" }, { status: 429 });
  }
  const { roomId } = await params;
  const read = await readJsonBody<{
    verifier?: string;
    joinProof?: string;
    creatorToken?: string;
  }>(request);
  if (!read.ok) {
    if (read.reason === "too-large") {
      return NextResponse.json({ error: "body-too-large" }, { status: 413 });
    }
    return NextResponse.json({ error: "invalid-password" }, { status: 400 });
  }
  const body = read.body;
  if (!body?.verifier || typeof body.verifier !== "string" || body.verifier.length > 512) {
    return NextResponse.json({ error: "invalid-password" }, { status: 400 });
  }
  let bundle: unknown;
  try {
    bundle = JSON.parse(body.verifier);
  } catch {
    bundle = null;
  }
  // New seals must be version-2 argon2id bundles.
  const bundleOk =
    !!bundle &&
    typeof bundle === "object" &&
    (bundle as { v?: unknown }).v === 2 &&
    (bundle as { alg?: unknown }).alg === "argon2id";
  if (!bundleOk) {
    return NextResponse.json({ error: "invalid-password" }, { status: 400 });
  }
  const room = await db.room.findUnique({ where: { id: roomId } });
  if (!room || room.burned || roomExpired(room.expiresAt)) {
    return NextResponse.json({ error: "not-found" }, { status: 404 });
  }
  if (
    typeof body.creatorToken !== "string" ||
    !(await creatorTokenMatches(room.creatorToken, body.creatorToken))
  ) {
    return NextResponse.json({ error: "not-authorized" }, { status: 403 });
  }
  if (!argon2ParamsWithinLimits(bundle as Parameters<typeof argon2ParamsWithinLimits>[0])) {
    return NextResponse.json({ error: "invalid-password" }, { status: 400 });
  }
  if (
    typeof body.joinProof !== "string" ||
    body.joinProof.length === 0 ||
    body.joinProof.length > JOIN_PROOF_MAX
  ) {
    return NextResponse.json({ error: "invalid-password" }, { status: 400 });
  }
  // One write: a bundle without its verifier, or the reverse, would be
  // a room half-changed.
  await db.room.update({
    where: { id: roomId },
    data: { verifier: body.verifier, joinProof: body.joinProof },
  });
  return NextResponse.json({ ok: true });
}
