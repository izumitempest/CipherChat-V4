import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { metricsAuthorized } from "@/lib/metrics-auth";

// GET /api/metrics. Simple Prometheus-style text exposition of basic
// operational counters. For a self-hosted product this is enough to
// scrape with a simple Prometheus config or read directly.
//
// Values are point-in-time reads from the database; they reset on
// restart (no persistent counter table). For trend analysis, scrape
// and store externally.
//
// Behind a bearer token (METRICS_TOKEN, see lib/metrics-auth.ts). With
// no token configured the route is not there: 404, the same answer a
// wrong token gets, so the route's existence is not advertised.
export async function GET(request: Request) {
  const authorized = await metricsAuthorized(
    process.env.METRICS_TOKEN,
    request.headers.get("authorization"),
  );
  if (!authorized) {
    return new NextResponse("Not Found", { status: 404 });
  }

  const now = new Date();
  const [roomCount, liveRooms, memberCount, activeMembers, burnedCount, expiredCount] =
    await Promise.all([
      db.room.count(),
      db.room.count({
        where: { burned: false, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      }),
      db.member.count(),
      db.member.count({ where: { active: true } }),
      db.room.count({ where: { burned: true } }),
      db.room.count({
        where: { expiresAt: { lt: now }, burned: false },
      }),
    ]);

  const lines = [
    `# HELP cipherchat_rooms_total Number of room rows in the registry.`,
    `# TYPE cipherchat_rooms_total gauge`,
    `cipherchat_rooms_total ${roomCount}`,
    ``,
    `# HELP cipherchat_rooms_live Rooms that exist right now: not burned, not expired.`,
    `# TYPE cipherchat_rooms_live gauge`,
    `cipherchat_rooms_live ${liveRooms}`,
    ``,
    `# HELP cipherchat_members_total Number of member rows in the registry.`,
    `# TYPE cipherchat_members_total gauge`,
    `cipherchat_members_total ${memberCount}`,
    ``,
    `# HELP cipherchat_members_active Member rows still written in a room (not left, not evicted).`,
    `# TYPE cipherchat_members_active gauge`,
    `cipherchat_members_active ${activeMembers}`,
    ``,
    `# HELP cipherchat_rooms_burned_total Number of burned rooms.`,
    `# TYPE cipherchat_rooms_burned_total gauge`,
    `cipherchat_rooms_burned_total ${burnedCount}`,
    ``,
    `# HELP cipherchat_rooms_expired_total Expired rooms not yet swept.`,
    `# TYPE cipherchat_rooms_expired_total gauge`,
    `cipherchat_rooms_expired_total ${expiredCount}`,
    ``,
  ];

  return new NextResponse(lines.join("\n"), {
    headers: {
      "content-type": "text/plain; version=0.0.4",
      // The numbers are for the scraper, not for any cache in between.
      "cache-control": "no-store",
    },
  });
}
