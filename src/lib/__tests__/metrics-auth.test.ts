// THE METRICS BEARER CHECK
//
// /api/metrics used to be open to anyone. It says how busy the service
// is, which is the operator's business. The rules, in lib/metrics-auth.ts:
//
//   - with no token configured, the route is off: nothing gets in, not
//     even an empty header
//   - with one configured, only `Authorization: Bearer <token>` gets in
//   - a wrong token, a missing header, or another scheme, is a refusal

import { describe, it, expect } from "vitest";
import { bearerOf, metricsAuthorized } from "@/lib/metrics-auth";

const SECRET = "metrics-secret-token";

describe("the metrics bearer check", () => {
  it("the Authorization header yields its bearer, and only a bearer", () => {
    expect(bearerOf("Bearer abc")).toBe("abc");
    expect(bearerOf("Bearer   abc  ")).toBe("abc");
    expect(bearerOf("bearer abc")).toBe("abc"); // the scheme is case-insensitive
    expect(bearerOf("BEARER abc")).toBe("abc");
    expect(bearerOf(null)).toBeNull();
    expect(bearerOf("")).toBeNull();
    expect(bearerOf("Basic dXNlcjpwYXNz")).toBeNull();
    expect(bearerOf("Bearer")).toBeNull();
    expect(bearerOf("Bearer ")).toBeNull();
    expect(bearerOf("Bearer a b")).toBeNull(); // one token, no more
  });

  it("is off without a configured token: nothing gets in", async () => {
    expect(await metricsAuthorized(undefined, `Bearer ${SECRET}`)).toBe(false);
    // An unset token must never match an empty bearer.
    expect(await metricsAuthorized("", "Bearer ")).toBe(false);
    expect(await metricsAuthorized("", null)).toBe(false);
  });

  it("lets the right token in, with the Bearer scheme", async () => {
    expect(await metricsAuthorized(SECRET, `Bearer ${SECRET}`)).toBe(true);
  });

  it("keeps everything else out", async () => {
    expect(await metricsAuthorized(SECRET, null)).toBe(false);
    expect(await metricsAuthorized(SECRET, "")).toBe(false);
    expect(await metricsAuthorized(SECRET, "Bearer wrong-token")).toBe(false);
    expect(await metricsAuthorized(SECRET, SECRET)).toBe(false); // no scheme
    expect(await metricsAuthorized(SECRET, `Basic ${SECRET}`)).toBe(false);
    expect(await metricsAuthorized(SECRET, `Bearer ${SECRET}x`)).toBe(false);
    expect(await metricsAuthorized(SECRET, `Bearer ${SECRET.toUpperCase()}`)).toBe(false);
  });

  it("does not care how the token compares, only whether it does", async () => {
    // A token that shares a long prefix with the secret is still wrong.
    const almost = `${SECRET.slice(0, -1)}z`;
    expect(await metricsAuthorized(SECRET, `Bearer ${almost}`)).toBe(false);
  });
});
