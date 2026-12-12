// Shared room API helpers, used by the registry, the sessions and the
// transport. They live here, and not in a store slice, so the modules
// that need them never import each other just for a URL builder.

import { encodeJoinProof, makeJoinProof } from "@/lib/join-proof";
import { getSession } from "@/lib/session";

/** Same-origin registry API path for a room. The roomId is
 *  user-supplied (it arrives in the invite hash), so it is ALWAYS
 *  percent-encoded: a crafted id (`../`, `?`, `#`) must never steer
 *  the request path. */
export function roomApi(roomId: string, path = ""): string {
  return `/api/rooms/${encodeURIComponent(roomId)}${path}`;
}

/** A fresh join proof for a room's session: the header the roster and
 *  the socket-token route ask for. Null when the session has no join
 *  verifier (a room sealed before the proof existed). */
export async function sessionJoinProof(roomId: string): Promise<string | null> {
  const session = getSession(roomId);
  if (!session?.joinVerifier) return null;
  return encodeJoinProof(await makeJoinProof(session.joinVerifier, roomId));
}

/** The server's rotation ledger for a room: the epoch a new key
 *  version should sit in. Zero when the room cannot be reached, which
 *  leaves the version in this client's own range. */
export async function fetchRoomEpoch(roomId: string): Promise<number> {
  try {
    const res = await fetch(roomApi(roomId));
    if (!res.ok) return 0;
    const info = (await res.json().catch(() => null)) as { epoch?: unknown } | null;
    return typeof info?.epoch === "number" && Number.isFinite(info.epoch) ? info.epoch : 0;
  } catch {
    return 0;
  }
}

/** Fetch the server-assigned rotation version for a room. Returns 0
 *  when the room cannot be reached, has no versions issued yet, or
 *  the caller lacks a join proof. Zero means "use self-assignment". */
export async function fetchRoomRotationVersion(roomId: string): Promise<number> {
  try {
    const proof = await sessionJoinProof(roomId);
    const res = await fetch(roomApi(roomId, "/rotation-version"), {
      headers: proof ? { "x-join-proof": proof } : undefined,
    });
    if (!res.ok) return 0;
    const info = (await res.json().catch(() => null)) as { version?: unknown } | null;
    return typeof info?.version === "number" && Number.isFinite(info.version)
      ? info.version
      : 0;
  } catch {
    return 0;
  }
}
