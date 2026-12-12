// The store's wiring. The store is assembled from slices now, so the
// risk is a slice that forgets an action: the state would name it and
// the store would not have it, and the first call would be a crash in
// the room, not a red test.
//
// This test walks the state and checks that every action is there,
// and that the list below and the store name exactly the same actions.

import { describe, expect, it } from "vitest";
import { useApp } from "@/store/app";

/** Every action the state names. Kept by hand on purpose: a slice
 *  that adds an action has to add it here too, and a slice that
 *  drops one fails this test. */
const ACTIONS = [
  "init",
  "navigate",
  "syncHash",
  "createRoom",
  "joinRoom",
  "enterRoom",
  "adjustRoomTtl",
  "closeExpiredRoom",
  "lockRoom",
  "sendMessage",
  "retryMessage",
  "emitTyping",
  "spendViewOnce",
  "reactToMessage",
  "burnMessage",
  "burnRoom",
  "finishRoomBurn",
  "leaveRoom",
  "renameRoom",
  "panicLock",
  "setCoverTraffic",
  "setDefaultTtl",
  "changePassword",
  "upgradeRoom",
  "rekeyRoom",
  "markVerified",
  "refreshMembers",
  "requestCurrentKey",
  "consumePorchCreate",
] as const;

describe("the store", () => {
  it("has every action the state names", () => {
    const state = useApp.getState();
    for (const name of ACTIONS) {
      expect(typeof state[name], name).toBe("function");
    }
  });

  it("names no action the list above does not", () => {
    // The other half of the bargain: an action a slice adds without
    // coming back to this file is caught here, not in the room.
    const live = Object.entries(useApp.getState())
      .filter(([, value]) => typeof value === "function")
      .map(([key]) => key);
    expect(live.sort()).toEqual([...ACTIONS].sort());
  });

  it("starts empty, with no room in it", () => {
    const state = useApp.getState();
    expect(state.ready).toBe(false);
    expect(state.activeRoomId).toBeNull();
    expect(state.messages).toEqual({});
    expect(state.filePayloads).toEqual({});
    expect(state.members).toEqual({});
    expect(state.typing).toEqual({});
    expect(state.relayOnline).toBe(false);
    expect(state.relayRooms).toEqual({});
    expect(state.resealing).toEqual({});
  });

  it("keeps a letter off the wire when no session is behind the open room", async () => {
    // activeRoomId with no session under it: the room closed while its
    // slip stayed open, say. Nothing is sealed, nothing is kept.
    useApp.setState({ activeRoomId: "NOSUCHROOM", messages: {} });
    try {
      await expect(useApp.getState().sendMessage("hello")).resolves.toEqual({
        ok: false,
        reason: "offline",
      });
      expect(useApp.getState().messages).toEqual({});
    } finally {
      useApp.setState({ activeRoomId: null });
    }
  });
});
