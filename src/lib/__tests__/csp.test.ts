// The Content-Security-Policy, as words on a header.
//
// The policy is the browser's side of the nonce bargain (src/proxy.ts
// makes the nonce), and it is also what stood between the app and its
// own password: argon2id runs as WebAssembly, and a `script-src`
// without 'wasm-unsafe-eval' refuses to compile it. In a production
// build no room could be made or entered. Development never saw it
// ('unsafe-eval' covers WebAssembly too), so the words are asserted
// here, for both builds, where it costs nothing to look.

import { describe, expect, it } from "vitest";
import { buildCsp } from "../csp";

const NONCE = "AAAAAAAAAAAAAAAAAAAAAA==";

function directive(csp: string, name: string): string {
  return csp.split("; ").find((part) => part.startsWith(`${name} `)) ?? "";
}

describe("the content security policy", () => {
  it("lets the password's WebAssembly compile, in production and in development", () => {
    for (const dev of [false, true]) {
      expect(directive(buildCsp(NONCE, dev), "script-src")).toContain("'wasm-unsafe-eval'");
    }
  });

  it("in production, JavaScript eval and inline scripts stay shut", () => {
    const scripts = directive(buildCsp(NONCE, false), "script-src");
    expect(scripts).toContain(`'nonce-${NONCE}'`);
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(scripts).not.toContain("'unsafe-inline'");
  });

  it("names the nonce it was given, and only that one", () => {
    expect(buildCsp("BBBBBBBBBBBBBBBBBBBBBB==", false)).toContain("'nonce-BBBBBBBBBBBBBBBBBBBBBB=='");
    expect(buildCsp("BBBBBBBBBBBBBBBBBBBBBB==", false)).not.toContain(NONCE);
  });

  it("shuts the doors that cost nothing: objects, frames, base tags", () => {
    const csp = buildCsp(NONCE, false);
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
    expect(directive(csp, "frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive(csp, "base-uri")).toBe("base-uri 'none'");
    expect(directive(csp, "form-action")).toBe("form-action 'self'");
  });
});
