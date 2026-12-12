import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { IpRateLimiter, clientIp } from "@/lib/rate-limit";
import { verifyLeaveProof } from "@/lib/leave-proof";
import { roomExpired } from "@/lib/room-ttl";
import { readJsonBody } from "@/lib/api-body";

// POST /api/rooms/:roomId/leave. A member leaves, PROVING POSSESSION of
// the room signing key: the request carries {memberId, ts, sig}, and we
// verify the signature against the pubkey registered for that member
// before writing anyone out. A bare memberId (a server-issued handle a
// relay observer or invite-code holder could have learned) is no longer
// enough to rotate the room out from under everyone. The room epoch is
// bumped so every remaining member re-seals the room under a fresh
// random key (delivered pairwise over ECDH; see room-protocol.ts). The
// leaver keeps no key that opens what comes next.
const leaveLimiter = new IpRateLimiter({ limit: 20, windowMs: 60_000 });

export async function POST(
  request: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  if (!leaveLimiter.allow(clientIp(request))) {
    return NextResponse.json({ error: "slow-down" }, { status: 429 });
  }
  const { roomId } = await params;
  const read = await readJsonBody<{
    memberId?: string;
    ts?: number;
    sig?: string;
  }>(request);
  if (!read.ok) {
    if (read.reason === "too-large") {
      return NextResponse.json({ error: "body-too-large" }, { status: 413 });
    }
    return NextResponse.json({ error: "invalid-proof" }, { status: 400 });
  }
  const body = read.body;
  if (!body?.memberId || typeof body.ts !== "number" || typeof body.sig !== "string") {
    return NextResponse.json({ error: "invalid-proof" }, { status: 400 });
  }
  const room = await db.room.findUnique({ where: { id: roomId } });
  if (!room || room.burned || roomExpired(room.expiresAt)) {
    return NextResponse.json({ ok: true, epoch: room?.epoch ?? 0 });
  }
  const member = await db.member.findFirst({
    where: { id: body.memberId, roomId },
  });
  if (!member) {
    return NextResponse.json({ ok: true, epoch: room.epoch });
  }
  let pubkey: unknown;
  try {
    pubkey = JSON.parse(member.pubkey);
  } catch {
    return NextResponse.json({ error: "bad-proof" }, { status: 403 });
  }
  if (!(await verifyLeaveProof(pubkey, body.sig, roomId, body.memberId, body.ts))) {
    return NextResponse.json({ error: "bad-proof" }, { status: 403 });
  }
  // Idempotent: replaying a captured proof against an already-inactive
  // member is a no-op. The epoch bumps at most once per departure
  // (nuisance rotation would require a VALID signature from the
  // member's own key, i.e. the victim's own leave button).
  if (member.active) {
    // Write-out + epoch bump commit together (the rotation ledger
    // must never lag the departure it pays for).
    const updated = await db.$transaction([
      db.member.updateMany({
        where: { id: member.id, roomId },
        data: { active: false },
      }),
      db.room.update({
        where: { id: roomId },
        data: { epoch: { increment: 1 } },
      }),
    ]);
    return NextResponse.json({ ok: true, epoch: updated[1].epoch });
  }
  return NextResponse.json({ ok: true, epoch: room.epoch });
}
