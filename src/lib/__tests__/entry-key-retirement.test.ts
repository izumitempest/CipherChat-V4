// THE ENTRY KEY, RETIRED
//
// A password change replaces the entry key on the creator's side. For
// as long as the other members stay without re-entering with the new
// password, they keep wrapping their key offers in the entry key they
// hold, the old one. If the creator's cipher had simply dropped the old
// key, it could not open those offers any more: the room would split at
// its next rotation, with the creator on one key and everyone else on
// another.
//
// So the old entry key is retired, not dropped. The properties:
//
//   - whatever was wrapped in a retired key still opens, for the grace
//     window, and nothing is ever sealed with it again
//   - a key that was never this cipher's opens nothing
//   - after the grace window the retired key opens nothing either
//   - in a room still on its password-derived key, the new entry key is
//     the room key, for sealing as well as opening

import { describe, it, expect } from "vitest";
import { makeRoom, randomAesKey } from "./helpers";

const ROOM = "ENTRYKEY";

describe("the entry key, retired", () => {
  it("an offer wrapped in the entry key that was just replaced still opens", async () => {
    const e1 = await randomAesKey();
    const e2 = await randomAesKey();
    const [alice, bob] = await makeRoom(ROOM, ["m-alice", "m-bob"], e1);

    // The room has rotated; Alice holds the current key and hands it on
    // in a frame wrapped in the entry key everybody holds.
    await alice.cipher.rotateTo(1, false);
    const delivery = await alice.cipher.deliverKeyTo("m-bob");
    expect(delivery).toHaveLength(1);

    // Bob's entry key changes before he opens it.
    bob.cipher.replaceEntryKey(e2);
    expect(await bob.cipher.open(delivery[0])).toMatchObject({ type: "offer-installed" });
    expect(bob.cipher.kv).toBe(alice.cipher.kv);
  });

  it("nothing is sealed with the retired key once it is retired", async () => {
    const e1 = await randomAesKey();
    const e2 = await randomAesKey();
    const [alice, bob, carol] = await makeRoom(ROOM, ["m-alice", "m-bob", "m-carol"], e1);

    // Bob and Carol moved to the new entry key; Alice did not.
    bob.cipher.replaceEntryKey(e2);
    carol.cipher.replaceEntryKey(e2);

    const offers = await bob.cipher.rotateTo(1, false);
    // Wrapped in the key Bob seals with now, the new one.
    const forCarol = offers.find((f) => f.to === "m-carol");
    const forAlice = offers.find((f) => f.to === "m-alice");
    expect(forCarol).toBeDefined();
    expect(forAlice).toBeDefined();
    expect(await carol.cipher.open(forCarol!)).toMatchObject({ type: "offer-installed" });
    // Alice still holds the old entry key and no retired one: she
    // cannot open it. That is the stale member's state, and the reason
    // a member whose password changed is asked to come back with the
    // new one rather than left in place.
    expect((await alice.cipher.open(forAlice!)).type).toBe("reject");
  });

  it("the retired key opens nothing after the grace window", async () => {
    const e1 = await randomAesKey();
    const e2 = await randomAesKey();
    let t = 1_000_000;
    const graceMs = 60_000;
    const [alice, bob] = await makeRoom(ROOM, ["m-alice", "m-bob"], e1, {
      now: () => t,
      graceMs,
    });
    await alice.cipher.rotateTo(1, false);
    const first = await alice.cipher.deliverKeyTo("m-bob"); // wrapped in e1
    bob.cipher.replaceEntryKey(e2); // retires e1, now

    // Inside the window the retired key still opens what it wrapped.
    t += graceMs - 1;
    expect(await bob.cipher.open(first[0])).toMatchObject({ type: "offer-installed" });

    // After the window: another delivery, wrapped in the same old key
    // (Alice never changed hers), opens nothing.
    t += 2;
    await alice.cipher.rotateTo(2, false);
    const second = await alice.cipher.deliverKeyTo("m-bob");
    expect((await bob.cipher.open(second[0])).type).toBe("reject");
  });

  it("two keys back is as far as the retired ones go", async () => {
    const e1 = await randomAesKey();
    const e2 = await randomAesKey();
    const e3 = await randomAesKey();
    const e4 = await randomAesKey();
    const [alice, bob] = await makeRoom(ROOM, ["m-alice", "m-bob"], e1);

    await alice.cipher.rotateTo(1, false);
    const underE1 = await alice.cipher.deliverKeyTo("m-bob");
    alice.cipher.replaceEntryKey(e2);
    await alice.cipher.rotateTo(2, false);
    const underE2 = await alice.cipher.deliverKeyTo("m-bob");
    alice.cipher.replaceEntryKey(e3);

    // Bob has been through three changes since e1.
    bob.cipher.replaceEntryKey(e2);
    bob.cipher.replaceEntryKey(e3);
    bob.cipher.replaceEntryKey(e4);

    // The latest two retired keys open what they wrapped...
    expect(await bob.cipher.open(underE2[0])).toMatchObject({ type: "offer-installed" });
    // ...and the third back does not.
    expect((await bob.cipher.open(underE1[0])).type).toBe("reject");
  });

  it("a room still on its password-derived key seals with the new entry key", async () => {
    const e1 = await randomAesKey();
    const e2 = await randomAesKey();
    const [alice, bob, carol] = await makeRoom(ROOM, ["m-alice", "m-bob", "m-carol"], e1);

    // Alice changes the entry key (a password change): kv 1 is now the
    // new key for her.
    alice.cipher.replaceEntryKey(e2);
    const letter = await alice.cipher.sealText({ text: "under the new password's key" });

    // A member who moved to the new entry key reads it...
    carol.cipher.replaceEntryKey(e2);
    expect((await carol.cipher.open(letter[0])).type).toBe("text");
    // ...and one who did not cannot. This is why the store re-seals the
    // room under a random key BEFORE the entry key changes: so that
    // nobody is left holding a key the others no longer use.
    expect((await bob.cipher.open(letter[0])).type).toBe("reject");
  });
});
