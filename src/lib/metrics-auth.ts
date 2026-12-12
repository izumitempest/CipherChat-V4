// The bearer check for /api/metrics.
//
// The metrics say how busy the service is (rooms, members, burns): an
// operator's business and nobody else's. With METRICS_TOKEN set the
// route answers only to `Authorization: Bearer <token>`; with it unset
// the route does not exist. The route used to be open to anyone.
//
// Pure, so the rules are testable without a request or an env.

import { equalInConstantTime } from "./crypto";
import { sha256Hex } from "./identity";

/** The token an Authorization header carries, or null. Only the
 *  `Bearer` scheme, exactly one token after it; anything else is no
 *  credential at all. */
export function bearerOf(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

/** Does the presented Authorization header hold the metrics token?
 *  Never true without a configured token (an unset token must not
 *  match an empty or missing header), and compared by digest, in
 *  constant time, when there is one. */
export async function metricsAuthorized(
  secret: string | undefined,
  authorization: string | null,
): Promise<boolean> {
  if (!secret) return false;
  const presented = bearerOf(authorization);
  if (presented === null) return false;
  const [a, b] = await Promise.all([sha256Hex(secret), sha256Hex(presented)]);
  return equalInConstantTime(a, b);
}
