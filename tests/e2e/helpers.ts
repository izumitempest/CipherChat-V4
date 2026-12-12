// Shared steps for the E2E suites: make a room, join it, write in it.
// The assertions inside them are the product's own: the composer is on
// stage only once the room is unlocked AND on the relay.

import { expect, type Page } from "@playwright/test";

export interface Room {
  code: string;
  passphrase: string;
  name: string;
}

/** The composer's field. Visible means the room is unlocked. */
export function composer(page: Page) {
  return page.getByLabel("Message", { exact: true });
}

/** Create a room through the create sheet, with the passphrase the
 *  sheet suggests, and close the invite sheet behind us. */
export async function createRoom(page: Page, name: string): Promise<Room> {
  await page.goto("/?app=1"); // the portfolio fronts /; the product lives one param in
  await page.getByRole("button", { name: "Create a room" }).click();
  await page.getByPlaceholder("e.g. Trip plans").fill(name);
  const passphrase = await page.locator('input[placeholder="room password"]').inputValue();
  await page.getByRole("button", { name: "Create room" }).click();
  await expect(composer(page)).toBeVisible({ timeout: 30_000 });
  const room = { code: await roomCodeFromInvite(page), passphrase, name };
  await page.getByRole("button", { name: "Close" }).click();
  await expect(page.getByText(/\/\?join=/)).toBeHidden();
  return room;
}

/** The room code out of the invite sheet's link box. */
export async function roomCodeFromInvite(page: Page): Promise<string> {
  const linkText = (await page.getByText(/\/\?join=/).first().textContent()) ?? "";
  const code = /join=([A-Za-z0-9]+)/.exec(linkText)?.[1];
  if (!code) throw new Error(`no room code found in invite link: ${linkText}`);
  return code;
}

/** Fill the join sheet and press Enter. The caller asserts what came
 *  of it: the composer, or a refusal. */
export async function submitJoin(page: Page, code: string, passphrase: string): Promise<void> {
  await page.locator("#cc-join-code").fill(code);
  await page.locator("#cc-join-pass").fill(passphrase);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
}

/** Open the join sheet on the landing and try a passphrase. */
export async function tryJoin(page: Page, room: Pick<Room, "code">, passphrase: string): Promise<void> {
  await page.goto("/?app=1");
  await page.getByRole("button", { name: "Join with a link or code" }).click();
  await submitJoin(page, room.code, passphrase);
}

/** Join a room from a fresh context, and wait for the composer. */
export async function joinRoom(page: Page, room: Pick<Room, "code" | "passphrase">): Promise<void> {
  await tryJoin(page, room, room.passphrase);
  // argon2id at 64 MiB, then the join.
  await expect(composer(page)).toBeVisible({ timeout: 45_000 });
}

export async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
}
