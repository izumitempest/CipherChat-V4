// The hardening round, end to end.
//
// Each test here is one fix from the 2026-12 audit (bugs/BUGS.md B46
// on), driven through the whole stack the way the golden path is: what
// one browser encrypted, another must decrypt and render. The unit
// suites prove the properties of each part; these prove the parts find
// each other.
//
//   the edge          the permissions policy lets the app's own
//                     microphone; /api/metrics is not there
//   the relay         a join with no token closes the socket
//   reconnect         the room is joined again after the line returns
//   password change   the room keeps talking; the old password is dead
//   re-key            a real re-seal, with the password still opening
//   the desk          a room left and re-entered is on the desk again
//   the porch         the create form opens once
//   three members     one leaves, the other two keep talking
//   the keyboard      Space on "Dismiss" dismisses, and opens nothing
//   a silent exit     a closed window is written out after the grace

import { test, expect, type Page } from "@playwright/test";
import { composer, createRoom, joinRoom, send, submitJoin, tryJoin } from "./helpers";

/** The room's settings sheet, opened from the header. */
async function openSettings(page: Page): Promise<void> {
  await page.getByLabel("Room settings").click();
  await expect(page.getByText("Room settings", { exact: true }).last()).toBeVisible();
}

/** Leave the room through its settings sheet. */
async function leaveRoom(page: Page): Promise<void> {
  await openSettings(page);
  await page.getByRole("button", { name: "Leave room" }).click();
  await expect(composer(page)).toBeHidden({ timeout: 20_000 });
}

test.describe("the edge", () => {
  test("the app's own microphone is allowed, everything else is shut, and metrics is not there", async ({
    request,
  }) => {
    const page = await request.get("/?app=1");
    expect(page.status()).toBe(200);
    const policy = page.headers()["permissions-policy"] ?? "";
    // Voice notes are the app's own; `microphone=()` (what this used to
    // be) forbids the page the microphone outright.
    expect(policy).toContain("microphone=(self)");
    expect(policy).toContain("camera=()");
    expect(policy).toContain("geolocation=()");
    expect(policy).toContain("payment=()");
    expect(policy).toContain("usb=()");
    // The nonce is fresh per request and named by the policy, and the
    // password's WebAssembly is let through (argon2id, via hash-wasm).
    const csp = page.headers()["content-security-policy"] ?? "";
    expect(csp).toMatch(/'nonce-[A-Za-z0-9+/=]{16,}'/);
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(page.headers()["x-content-type-options"]).toBe("nosniff");
    expect(page.headers()["x-frame-options"]).toBe("DENY");

    // No METRICS_TOKEN is configured for this stack, so the route is
    // not there: with a credential, without one, it is all the same 404.
    expect((await request.get("/api/metrics")).status()).toBe(404);
    expect(
      (await request.get("/api/metrics", { headers: { authorization: "Bearer anything" } })).status(),
    ).toBe(404);
  });

  test("nothing the page runs is blocked by its own policy", async ({ page }) => {
    // Every violation the browser reports, from before the first
    // script. The policy is only as good as what it lets the app do:
    // it blocked argon2id's WebAssembly for as long as anyone ran a
    // production build, so no room could be made or entered, and it
    // blocked the theme script, so a saved theme flashed.
    const reported: string[] = [];
    page.on("console", (message) => {
      const text = message.text();
      if (
        text.startsWith("CSP-VIOLATION ") ||
        (message.type() === "error" && text.includes("Content Security Policy"))
      ) {
        reported.push(text.slice(0, 300));
      }
    });
    await page.addInitScript(() => {
      window.addEventListener("securitypolicyviolation", (event) => {
        console.log(`CSP-VIOLATION ${event.violatedDirective} ${event.blockedURI}`);
      });
    });

    // A room made and written in: the password derived (WebAssembly),
    // the page hydrated, a letter sealed and sent.
    await createRoom(page, "Under the policy");
    await send(page, "nothing blocked");
    await expect(page.getByText("nothing blocked").first()).toBeVisible({ timeout: 15_000 });

    expect(reported).toEqual([]);
  });
});

test.describe("the relay", () => {
  // A bare engine.io client over polling, in the test runner's own
  // fetch: open a session, CONNECT the socket.io namespace, and speak
  // raw packets. The point is to be exactly NOT the app.
  const SEPARATOR = "\x1e";

  function relayBase(baseURL?: string): string {
    return (baseURL ?? "http://127.0.0.1:81").replace(/\/$/, "");
  }

  async function openSession(base: string): Promise<string> {
    const res = await fetch(`${base}/relay/?EIO=4&transport=polling`);
    const body = await res.text();
    const sid = /"sid":"([^"]+)"/.exec(body)?.[1];
    if (!sid) throw new Error(`the relay did not open a session: ${res.status} ${body.slice(0, 200)}`);
    return sid;
  }

  async function post(base: string, sid: string, packet: string): Promise<string> {
    const res = await fetch(`${base}/relay/?EIO=4&transport=polling&sid=${sid}`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: packet,
    });
    return res.text();
  }

  async function poll(base: string, sid: string, ms: number): Promise<{ status: number; packets: string[] }> {
    const res = await fetch(`${base}/relay/?EIO=4&transport=polling&sid=${sid}`, {
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text();
    return { status: res.status, packets: text ? text.split(SEPARATOR).filter(Boolean) : [] };
  }

  test("a join with no token closes the socket", async ({ baseURL }) => {
    const base = relayBase(baseURL);
    const sid = await openSession(base);
    expect(await post(base, sid, "40")).toBe("ok");
    // The namespace connection is acknowledged: this socket is live.
    const hello = await poll(base, sid, 10_000);
    expect(hello.packets.some((p) => p.startsWith("40"))).toBe(true);

    // What the app used to be allowed to say: a room, a member, nothing
    // else. The relay used to seat it.
    const join = JSON.stringify({ roomId: "NOPE12", memberId: "somebody" });
    expect(await post(base, sid, `42["room:join",${join}]`)).toBe("ok");

    // The relay closes the socket: a disconnect packet, or a session
    // that no longer exists. A socket that was merely ignored would sit
    // here and long-poll until its ping timed out.
    let closed = false;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !closed) {
      const round = await poll(base, sid, 5_000).catch(() => ({ status: 0, packets: [] as string[] }));
      if (round.status === 400 || round.packets.some((p) => p.startsWith("41"))) closed = true;
    }
    expect(closed).toBe(true);
  });
});

test.describe("the room, after the line moves", () => {
  test("reconnect: the room is joined again after the line goes down and comes back", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const room = await createRoom(a, "Reconnect");
    await joinRoom(b, room);
    await send(a, "before the drop");
    await expect(b.getByText("before the drop")).toBeVisible({ timeout: 15_000 });

    // The line goes down for B. The composer closes: nothing may be
    // typed into a room the socket is not in.
    await ctxB.setOffline(true);
    await expect(b.getByText("Reconnecting", { exact: true })).toBeVisible({ timeout: 100_000 });
    await expect(composer(b)).toBeDisabled();

    // ...and comes back. A socket.io client does not notice a dead line
    // until its ping goes unanswered, so this is the slow part.
    await ctxB.setOffline(false);
    await expect(composer(b)).toBeEnabled({ timeout: 30_000 });
    await expect(b.getByText("Reconnecting", { exact: true })).toBeHidden({ timeout: 30_000 });

    // The room is back on the relay, with a fresh token: letters cross.
    await send(b, "back on the line");
    await expect(a.getByText("back on the line")).toBeVisible({ timeout: 20_000 });
    await send(a, "and heard");
    await expect(b.getByText("and heard")).toBeVisible({ timeout: 20_000 });

    await ctxA.close();
    await ctxB.close();
  });

  test("password change: the room keeps talking, the old password is dead, and a returning member needs the new one", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const c = await ctxC.newPage();
    const room = await createRoom(a, "New lock");
    await joinRoom(b, room);
    const newPassword = "a different passphrase entirely";

    await openSettings(a);
    await a.locator("#cc-room-password").fill(newPassword);
    await a.getByRole("button", { name: "Change password" }).click();
    await expect(a.getByText("Password changed", { exact: true })).toBeVisible({ timeout: 30_000 });
    await a.getByRole("button", { name: "Close" }).click();

    // The members who are in the room keep talking, both ways. (The
    // room was on its password-derived key; the creator's key just
    // changed under it.)
    await send(b, "still inside after the change");
    await expect(a.getByText("still inside after the change")).toBeVisible({ timeout: 20_000 });
    await send(a, "and the creator is heard");
    await expect(b.getByText("and the creator is heard")).toBeVisible({ timeout: 20_000 });

    // The old password no longer opens the door.
    await tryJoin(c, room, room.passphrase);
    await expect(c.getByText("That password doesn't match this room.")).toBeVisible({
      timeout: 45_000,
    });

    // The new one does, and the newcomer reads the room.
    await submitJoin(c, room.code, newPassword);
    await expect(composer(c)).toBeVisible({ timeout: 45_000 });
    await send(a, "a third voice is heard");
    await expect(c.getByText("a third voice is heard")).toBeVisible({ timeout: 20_000 });

    // B's proof of the password went stale with the change. B is asked
    // for the new one: the room locks for B, the old password does not
    // open it, the new one does.
    await b.reload();
    await expect(b.locator("#cc-locked-pass")).toBeVisible({ timeout: 30_000 });
    await b.locator("#cc-locked-pass").fill(room.passphrase);
    await b.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(b.getByText("That password doesn't match this room.")).toBeVisible({
      timeout: 45_000,
    });
    await b.locator("#cc-locked-pass").fill(newPassword);
    await b.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(composer(b)).toBeVisible({ timeout: 45_000 });
    await send(a, "and B is back with the new password");
    await expect(b.getByText("and B is back with the new password")).toBeVisible({
      timeout: 20_000,
    });

    await ctxA.close();
    await ctxB.close();
    await ctxC.close();
  });

  test("re-key: a real re-seal, and the password still opens the room", async ({ browser }) => {
    test.setTimeout(300_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const c = await ctxC.newPage();
    const room = await createRoom(a, "Re-seal");
    await joinRoom(b, room);
    await send(b, "before the re-key");
    await expect(a.getByText("before the re-key")).toBeVisible({ timeout: 15_000 });

    await openSettings(a);
    await a.getByRole("button", { name: "Re-key room" }).click();
    await expect(a.getByText("Room re-sealed", { exact: true })).toBeVisible({ timeout: 30_000 });
    await a.getByRole("button", { name: "Close" }).click();

    // Everyone online moved to the new key together: letters cross both
    // ways. (Before the fix the other members were left on a key the
    // creator no longer used, and read nothing.)
    await send(a, "after the re-key, from the creator");
    await expect(b.getByText("after the re-key, from the creator")).toBeVisible({ timeout: 20_000 });
    await send(b, "after the re-key, from the member");
    await expect(a.getByText("after the re-key, from the member")).toBeVisible({ timeout: 20_000 });

    // The password did not change: a newcomer still gets in, and is
    // handed the current key.
    await joinRoom(c, room);
    await send(b, "a third voice after the re-key");
    await expect(c.getByText("a third voice after the re-key")).toBeVisible({ timeout: 20_000 });

    await ctxA.close();
    await ctxB.close();
    await ctxC.close();
  });
});

test.describe("the desk", () => {
  test("a room left and entered again is on the desk, and the desk remembers how many were in it", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const c = await ctxC.newPage();
    const room = await createRoom(a, "Come and go");
    await joinRoom(b, room);
    await joinRoom(c, room);

    await leaveRoom(b);
    // Back in, through the invite link. B never sees the creator's
    // name for the room (names are local), so the card is found by the
    // only thing on it that is the room's: who is in it.
    await joinRoom(b, room);
    await b.evaluate(() => {
      window.location.hash = "#/rooms";
    });
    const card = b.getByRole("button", { name: /\d+ members?/ });
    // The card has to be made again. (It used not to be: the room was
    // on the relay and nowhere on the desk.)
    await expect(card).toBeVisible({ timeout: 15_000 });

    // Three were in it. After a refresh the keys are gone, the card is
    // locked, and it still knows the number (it used to say one, for
    // as long as nobody spoke).
    await b.reload();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card).toContainText("3 members");
    await expect(card.getByLabel("Locked room")).toBeVisible();

    await ctxA.close();
    await ctxB.close();
    await ctxC.close();
  });
});

test.describe("the porch", () => {
  test("the create form opens once for the porch's hand-off, and not again", async ({ page }) => {
    await page.goto("/?app=1&create=1#/new"); // exactly what the porch's seal links to
    await expect(page.getByPlaceholder("e.g. Trip plans")).toBeVisible({ timeout: 30_000 });
    // The hand-off is cleaned from the URL, so a refresh never re-opens it.
    expect(page.url()).not.toContain("create=1");
    await page.getByRole("button", { name: "Close" }).click();
    await expect(page.getByPlaceholder("e.g. Trip plans")).toBeHidden();

    // Away and back: the flag lived for one visit. It used to stay up,
    // and the form sprang open on every return to this screen.
    await page.evaluate(() => {
      window.location.hash = "#/rooms";
    });
    await page.evaluate(() => {
      window.location.hash = "#/new";
    });
    await expect(page.getByRole("button", { name: "Create a room" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByPlaceholder("e.g. Trip plans")).toBeHidden();
  });
});

test.describe("three members", () => {
  test("one leaves, and the other two keep talking under the re-sealed key", async ({ browser }) => {
    test.setTimeout(300_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const c = await ctxC.newPage();
    const room = await createRoom(a, "Three then two");
    await joinRoom(b, room);
    await joinRoom(c, room);
    await send(c, "the third voice, before leaving");
    await expect(a.getByText("the third voice, before leaving")).toBeVisible({ timeout: 15_000 });
    await expect(b.getByText("the third voice, before leaving")).toBeVisible({ timeout: 15_000 });

    await leaveRoom(c);

    // Both remaining members are told, and both are on the new key.
    await expect(a.locator("body")).toContainText(/left\b/, { timeout: 20_000 });
    await expect(b.locator("body")).toContainText(/left\b/, { timeout: 20_000 });
    await send(a, "from A after C left");
    await expect(b.getByText("from A after C left")).toBeVisible({ timeout: 20_000 });
    await send(b, "from B after C left");
    await expect(a.getByText("from B after C left")).toBeVisible({ timeout: 20_000 });

    await ctxA.close();
    await ctxB.close();
    await ctxC.close();
  });
});

test.describe("the keyboard", () => {
  test("Space on a banner's Dismiss dismisses it, and opens nothing", async ({ browser }) => {
    test.setTimeout(300_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const room = await createRoom(a, "A letter elsewhere");
    await joinRoom(b, room);

    // B steps back to the desk, room still open.
    await b.evaluate(() => {
      window.location.hash = "#/rooms";
    });
    await expect(composer(b)).toBeHidden({ timeout: 15_000 });

    // A writes: a banner rises at the top of B's screen.
    await send(a, "a letter while you were away");
    const dismiss = b.getByRole("button", { name: "Dismiss" });
    await expect(dismiss).toBeVisible({ timeout: 20_000 });

    // The keyboard, on the dismiss button. This used to be a button
    // inside a role="button" div, and the outer one read the key first:
    // Space opened the room instead of dismissing.
    await dismiss.focus();
    await b.keyboard.press("Space");
    await expect(dismiss).toBeHidden({ timeout: 10_000 });

    // Still on the desk: nothing opened.
    await expect(composer(b)).toBeHidden();
    expect(new URL(b.url()).hash).toBe("#/rooms");

    await ctxA.close();
    await ctxB.close();
  });
});

test.describe("a silent departure", () => {
  // The slow one, on purpose: the grace window is two minutes of real
  // time, and nothing here is shortened for the test.
  test("a window that simply closes is written out after the grace window, and the room goes on", async ({
    browser,
  }) => {
    test.setTimeout(360_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const c = await ctxC.newPage();
    const room = await createRoom(a, "Silent exit");
    await joinRoom(b, room);
    await joinRoom(c, room);
    await send(c, "before the window closes");
    await expect(a.getByText("before the window closes")).toBeVisible({ timeout: 15_000 });

    // Closed without a leave: no packet says goodbye. The relay's
    // presence clock is all the room has.
    await ctxC.close();

    // Two minutes of grace, then the coordinator asks the server to
    // write the member out (with a proof signed by the room key), and
    // everyone else hears of it.
    await expect(a.getByText(/drifted away\./).first()).toBeVisible({ timeout: 200_000 });
    await expect(b.getByText(/drifted away\./).first()).toBeVisible({ timeout: 30_000 });

    // The room re-sealed without the written-out member: letters cross.
    await send(a, "after the silent exit");
    await expect(b.getByText("after the silent exit")).toBeVisible({ timeout: 20_000 });
    await send(b, "and back after it");
    await expect(a.getByText("and back after it")).toBeVisible({ timeout: 20_000 });

    // The password still opens the door for whoever comes with it.
    const ctxC2 = await browser.newContext();
    const c2 = await ctxC2.newPage();
    await joinRoom(c2, room);
    await send(a, "read by the one who returned");
    await expect(c2.getByText("read by the one who returned")).toBeVisible({ timeout: 20_000 });

    await ctxA.close();
    await ctxB.close();
    await ctxC2.close();
  });
});
