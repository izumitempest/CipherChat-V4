// The room's clock.
//
// A room can be given a lifetime, and the client is one of the two
// authorities that close it (the server sweeps, the client drops the
// keys). The clock used to be an effect of the chat screen, so a room
// that ran out behind the desk kept its keys until its next visit. It
// is armed by the store now, wherever the screen is.

import { afterEach, describe, expect, it, vi } from "vitest";
import { armRoomExpiry, stopRoomExpiry } from "../timers";
import type { StoreGet } from "@/store/types";

const ROOM = "CLOCKEDROOM";

/** A store with the one action the clock calls. */
function storeClosing(closed: string[]): StoreGet {
  return (() => ({
    closeExpiredRoom: (roomId: string) => {
      closed.push(roomId);
    },
  })) as unknown as StoreGet;
}

describe("the room's clock", () => {
  afterEach(() => {
    stopRoomExpiry(ROOM);
    vi.useRealTimers();
  });

  it("closes the room at its deadline", () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    armRoomExpiry(storeClosing(closed), ROOM, Date.now() + 1_000);
    vi.advanceTimersByTime(999);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(2);
    expect(closed).toEqual([ROOM]);
    // Once. The clock does not ring twice.
    vi.advanceTimersByTime(60_000);
    expect(closed).toEqual([ROOM]);
  });

  it("arms nothing for a room that lives until it is burned", () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    armRoomExpiry(storeClosing(closed), ROOM, undefined);
    vi.advanceTimersByTime(365 * 24 * 60 * 60 * 1000);
    expect(closed).toEqual([]);
  });

  it("a deadline that already passed closes the room now", () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    armRoomExpiry(storeClosing(closed), ROOM, Date.now() - 1);
    expect(closed).toEqual([ROOM]);
  });

  it("arming again moves the deadline: the first one is cancelled", () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    const get = storeClosing(closed);
    armRoomExpiry(get, ROOM, Date.now() + 1_000);
    // The creator gives the room more time.
    armRoomExpiry(get, ROOM, Date.now() + 60_000);
    vi.advanceTimersByTime(5_000);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(56_000);
    expect(closed).toEqual([ROOM]);
  });

  it("outlives setTimeout's own limit: a thirty-day room still closes", () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    armRoomExpiry(storeClosing(closed), ROOM, Date.now() + 30 * 24 * 60 * 60 * 1000);
    // Past the largest delay setTimeout takes (about 24.8 days)...
    vi.advanceTimersByTime(25 * 24 * 60 * 60 * 1000);
    expect(closed).toEqual([]);
    // ...and to the deadline: it re-arms itself in pieces.
    vi.advanceTimersByTime(5 * 24 * 60 * 60 * 1000);
    expect(closed).toEqual([ROOM]);
  });

  it("stepping out of the room stops it", () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    armRoomExpiry(storeClosing(closed), ROOM, Date.now() + 1_000);
    stopRoomExpiry(ROOM);
    vi.advanceTimersByTime(5_000);
    expect(closed).toEqual([]);
  });
});
