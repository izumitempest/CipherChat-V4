// S5: the room. S8: the empty room, which is the product speaking,
// not an apology. And the locked state, which is a first-class moment:
// never an error, never a dead end.

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Copy, Hourglass, Lock, X } from "lucide-react";
import { toast } from "sonner";
import { ChatHeader } from "@/components/cc/chat-header";
import { Composer } from "@/components/cc/composer";
import { MessageBubble, SystemLine, useMessageGroups } from "@/components/cc/bubble";
import { InviteSheet } from "@/components/cc/invite-sheet";
import { VerificationSheet } from "@/components/cc/verification-sheet";
import { SettingsSheet } from "@/components/cc/settings-sheet";
import { FileViewer } from "@/components/cc/file-viewer";
import { Field, PasswordField } from "@/components/cc/fields";
import { PrimaryAction, QuietAction } from "@/components/cc/actions";
import { InkMark } from "@/components/cc/mark";
import { getSession } from "@/lib/session";
import { roomPersona } from "@/lib/room-persona";
import { markTtlHintSeen, ttlHintSeen } from "@/lib/local";
import { useIsDesktop } from "@/hooks/use-is-desktop";
import { useApp, type TypingSignal } from "@/store/app";
import { fmtTime } from "@/lib/format";
import type { MessageView, MemberPublic } from "@/lib/types";
import { cn } from "@/lib/utils";

const EMPTY_MESSAGES: MessageView[] = [];
const EMPTY_MEMBERS: MemberPublic[] = [];
const EMPTY_TYPING: TypingSignal[] = [];

/** Messages quiet down across a gap wider than this. */
const TIME_GAP_MS = 30 * 60 * 1000;

/** How many letters the document holds at once. The room keeps more
 *  in memory; the DOM holds this many, plus the ones the reader
 *  scrolls back to. Kept low so the DOM never holds thousands of
 *  nodes. */
const WINDOW = 40;
/** The window never grows past this, no matter how far back the
 *  reader scrolls. Older messages stay in memory (up to MESSAGE_CAP,
 *  file bytes included, under the room's byte budget) but leave the
 *  DOM. */
const MAX_WINDOW = WINDOW * 3;

export function ChatScreen({ roomId }: { roomId: string }) {
  // Subscribe to the room's message memory: entering a room resets it,
  // which re-renders this check with a live session in place.
  useApp((s) => s.messages[roomId]);
  const session = getSession(roomId);

  if (!session) {
    return <LockedRoomView roomId={roomId} />;
  }
  return <ActiveRoom roomId={roomId} />;
}

/* ------------------------------------------------ S5 / S8 ---- */

function ActiveRoom({ roomId }: { roomId: string }) {
  const messages = useApp((s) => s.messages[roomId] ?? EMPTY_MESSAGES);
  const members = useApp((s) => s.members[roomId] ?? EMPTY_MEMBERS);
  const navigate = useApp((s) => s.navigate);
  const spendViewOnce = useApp((s) => s.spendViewOnce);
  const burnMessage = useApp((s) => s.burnMessage);
  const retryMessage = useApp((s) => s.retryMessage);
  const relayOnline = useApp((s) => s.relayOnline);
  const isDesktop = useIsDesktop();
  const session = getSession(roomId);
  const isCreator = !!session?.creatorToken;

  /* The line-down note is held through its exit by render-time state
   * (the sanctioned no-effect pattern) and released on animation end,
   * never by a timer. It unrolls in, rolls away, and never shoves the
   * letters beneath it. */
  const [lineNote, setLineNote] = useState<"gone" | "down" | "lifting">(
    relayOnline ? "gone" : "down",
  );
  if (!relayOnline && lineNote !== "down") setLineNote("down");
  if (relayOnline && lineNote === "down") setLineNote("lifting");

  const [inviteOpen, setInviteOpen] = useState(() => {
    // After creating a room, the natural next verb is the invite. A
    // second window of this browser holds the creator token too
    // (localStorage is shared), but it did not create the room: the
    // persona gate keeps the sheet from opening over its composer.
    const key = `cc.inviteShown.${roomId}`;
    return (
      isCreator && roomPersona(roomId) === "primary" && !sessionStorage.getItem(key)
    );
  });
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [viewing, setViewing] = useState<MessageView | null>(null);
  /* The message being answered. Memory-only like everything else:
   *  a room switch releases it with the rest of the room's state. */
  const [replyTarget, setReplyTarget] = useState<MessageView | null>(null);
  const [replyRoomChecked, setReplyRoomChecked] = useState(roomId);
  if (roomId !== replyRoomChecked) {
    setReplyRoomChecked(roomId);
    setReplyTarget(null);
  }
  // The timer explained once; the flag lives on this device.
  const [hintRoom, setHintRoom] = useState<string | null>(() =>
    !ttlHintSeen() && (getSession(roomId)?.defaultTtl ?? 0) > 0
      ? roomId
      : null,
  );
  // Adjusting state when the room prop changes: the sanctioned way,
  // no effect needed. A room that already expires its letters
  // explains itself once, quietly.
  const [hintRoomChecked, setHintRoomChecked] = useState(roomId);
  if (roomId !== hintRoomChecked) {
    setHintRoomChecked(roomId);
    setHintRoom(
      !ttlHintSeen() && (getSession(roomId)?.defaultTtl ?? 0) > 0
        ? roomId
        : null,
    );
  }
  const ttlHint = hintRoom === roomId;

  const scrollRef = useRef<HTMLDivElement>(null);
  const groups = useMessageGroups(messages);

  /* The DOM window. The room keeps every letter in memory (up to the
   * memory cap), but the document holds only the last WINDOW of them,
   * plus the ones the reader scrolled back to. A long room does not
   * turn into ten thousand nodes. */
  const [windowSize, setWindowSize] = useState(WINDOW);
  const visibleGroups = useMemo(
    () => groups.slice(Math.max(0, groups.length - windowSize)),
    [groups, windowSize],
  );
  const hiddenAbove = groups.length - visibleGroups.length;
  // File bytes are NOT dropped for leaving this window: a letter the
  // reader scrolled away from and back to would come back without its
  // file. They leave with their message (a burn, the memory cap) or
  // with the room's byte budget (store/messages.ts), never with the
  // scrollbar.
  // The height before the window grows, so the reader's place in the
  // log can be kept when the older lines arrive.
  const growAnchorRef = useRef<number | null>(null);

  /* The jump affordance, present only when the newest line is out
   * of sight. Counts what arrived below the fold while reading. */
  const [showJump, setShowJump] = useState(false);
  const [newBelow, setNewBelow] = useState(0);
  const nearBottomRef = useRef(true);
  const prevCountRef = useRef(messages.length);

  const readScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    nearBottomRef.current = near;
    setShowJump(!near && el.scrollHeight > el.clientHeight + 80);
    if (near) setNewBelow(0);
    // Back at the top: bring the older lines in. The window is capped
    // so a long room never turns into thousands of DOM nodes.
    if (el.scrollTop < 120 && hiddenAbove > 0 && windowSize < MAX_WINDOW) {
      growAnchorRef.current = el.scrollHeight;
      setWindowSize((n) => Math.min(MAX_WINDOW, n + WINDOW));
    }
  }, [hiddenAbove, windowSize]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", readScroll, { passive: true });
    return () => el.removeEventListener("scroll", readScroll);
  }, [readScroll]);

  /* The room's clock, watched while you sit in it: when the time
   * runs out, the room closes itself: a quiet word, then the desk.
   * (The server refuses re-entry on its own; this is the in-room
   * courtesy, so nobody types into a room that's already gone.) */
  const closeExpiredRoom = useApp((s) => s.closeExpiredRoom);
  const expiresAt = session?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    if (expiresAt <= Date.now()) {
      closeExpiredRoom(roomId);
      return;
    }
    const t = setInterval(() => {
      if (expiresAt <= Date.now()) {
        clearInterval(t);
        toast(`This room's time ran out`, {
          description: "It's closed for everyone - the letters went with it.",
        });
        closeExpiredRoom(roomId);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [roomId, expiresAt, closeExpiredRoom]);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
    setNewBelow(0);
  }, []);

  // Fresh scroll to the newest line as messages arrive.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const grew = messages.length - prevCountRef.current;
    prevCountRef.current = messages.length;
    const last = messages[messages.length - 1];
    // Something arrived below the fold while reading: count it,
    // stay put, and let the pill carry the news.
    if (grew > 0 && !nearBottomRef.current && last && !last.self && last.kind !== "system") {
      setNewBelow((n) => n + grew);
      return;
    }
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (nearBottom || last?.self) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  // Mark the invite as shown (an external-system update; the
  // auto-open itself is decided by the initial state above).
  useEffect(() => {
    if (inviteOpen && isCreator) {
      sessionStorage.setItem(`cc.inviteShown.${roomId}`, "1");
    }
  }, [inviteOpen, isCreator, roomId]);

  // Escape from a quiet composer returns to the desk. Sheets, menus,
  // dialogs and the file viewer own the key first (they prevent it);
  // a composer holding words, or a reply in progress, never loses
  // them to a stray Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[data-state="open"], [role="dialog"]')) return;
      if (replyTarget) return;
      const composer = document.querySelector(
        'textarea[aria-label="Message"]',
      ) as HTMLTextAreaElement | null;
      if (composer && composer.value.trim().length > 0) return;
      navigate("rooms");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, replyTarget]);

  // A letter that burns while being read must not linger on screen:
  // the viewer follows the message out, decided during render (the
  // sanctioned adjustment pattern). Likewise the reply target: you
  // cannot answer what is no longer here. (The viewing copy was
  // taken at open time; the blob URL is revoked by the viewer's own
  // lifecycle on unmount/message switch.)
  if (
    viewing &&
    !messages.some((m) => m.id === viewing.id && m.status !== "burning")
  ) {
    setViewing(null);
  }
  if (
    replyTarget &&
    !messages.some((m) => m.id === replyTarget.id && m.status !== "burning")
  ) {
    setReplyTarget(null);
  }

  /* Jump to a quoted message: scroll it into the middle of the
   * view and let it announce itself with a soft ring of forest,
   * once. If the original is no longer in this session's memory
   * (expired, burned, or from before we joined), say so quietly. */
  const pendingJumpRef = useRef<string | null>(null);
  const jumpToMessage = useCallback(
    (id: string) => {
      const index = groups.findIndex((g) => g.message.id === id);
      if (index < 0) {
        toast("That message is no longer in this session");
        return;
      }
      // The target may sit above the window: widen the window to
      // reach it, then the effect below does the scrolling.
      const needed = groups.length - index + 10;
      if (needed > windowSize) setWindowSize(needed);
      pendingJumpRef.current = id;
    },
    [groups, windowSize],
  );

  // The jump lands once the target is in the document. The effect runs
  // after every render, because the target arrives when the window
  // widens, which is a render of its own.
  useEffect(() => {
    const id = pendingJumpRef.current;
    if (!id) return;
    const el = scrollRef.current?.querySelector(
      `[data-mid="${CSS.escape(id)}"]`,
    ) as HTMLElement | null;
    if (!el) return;
    pendingJumpRef.current = null;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "center",
    });
    el.classList.remove("quote-flash");
    void el.offsetWidth; // restart the animation on repeated jumps
    el.classList.add("quote-flash");
  });

  // The window grew: keep the reader's place in the log.
  useEffect(() => {
    const el = scrollRef.current;
    const before = growAnchorRef.current;
    if (!el || before === null) return;
    growAnchorRef.current = null;
    const delta = el.scrollHeight - before;
    if (delta > 0) el.scrollTop += delta;
  }, [visibleGroups]);

  const beginReply = useCallback((m: MessageView) => {
    setReplyTarget(m);
    setViewing(null);
  }, []);

  const dismissTtlHint = useCallback(() => {
    setHintRoom(null);
    markTtlHintSeen();
  }, []);

  // A room that already expires its letters explains itself once.
  // (Handled during render above: the state adjusts when the room
  // prop changes, which is the sanctioned no-effect pattern.)

  // The hint never lingers: it states its fact and leaves.
  useEffect(() => {
    if (!ttlHint) return;
    const t = setTimeout(dismissTtlHint, 10_000);
    return () => clearTimeout(t);
  }, [ttlHint, dismissTtlHint]);
  const solo = members.filter((m) => m.connected !== false).length <= 1;
  /* Empty means no LETTERS: system lines (the room's closing note,
     the rotation notes) don't make a conversation. A fresh TTL room
     always carries its entry line, and the desk's empty states must
     still take their seat around it. */
  const empty = !messages.some((m) => m.kind !== "system");

  async function copyInviteLink() {
    const link = `${window.location.origin}/?join=${roomId}`;
    try {
      await navigator.clipboard.writeText(link);
      toast("Invite link copied", {
        description: "Send the password through a different channel.",
      });
    } catch {
      setInviteOpen(true);
    }
  }

  return (
    <div className="screen-in flex h-full min-h-0 flex-col bg-paper">
      <ChatHeader
        roomId={roomId}
        onInvite={() => setInviteOpen(true)}
        onVerify={() => setVerifyOpen(true)}
        onSettings={() => setSettingsOpen(true)}
      />

      {/* The line is down; letters pause. Quiet and factual, like
          the system lines it sits above; it leaves when the courier
          returns. */}
      {lineNote !== "gone" ? (
        <div
          role="status"
          onAnimationEnd={() => {
            if (lineNote === "lifting") setLineNote("gone");
          }}
          className={cn(
            /* Padding lives on the inner row: a border-box element's
               height floors at its padding box, so the animated outer
               strip stays padding-free to collapse all the way. */
            "mx-auto w-full max-w-[720px] overflow-hidden",
            lineNote === "down" ? "strip-in" : "strip-out",
          )}
        >
          <div className="flex items-center gap-2 px-5 pb-1.5 pt-2">
            <span
              className="still-trying size-1.5 shrink-0 rounded-full bg-terracotta"
              aria-hidden
            />
            <p className="t-meta min-w-0 flex-1 text-terracotta/85">
              The line is down - letters pause until it returns.
            </p>
          </div>
        </div>
      ) : null}

      {session?.legacy ? (
        <div className="mx-auto w-full max-w-[720px] px-4 pb-1 pt-1">
          <div className="flex items-center gap-2 rounded-[8px] border border-hairline bg-wash px-3 py-2">
            <span className="size-1.5 shrink-0 rounded-full bg-terracotta" aria-hidden />
            <p className="t-meta min-w-0 flex-1 text-terracotta/90">
              Legacy room: joined before password proof existed. The
              roster is visible to anyone with the link, and aliases
              are not checked against identities. Verify fingerprints
              out of band.
            </p>
          </div>
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          className="h-full overflow-y-auto overscroll-contain scroll-quiet"
          role="log"
          aria-live="polite"
          // Only new messages are announced. Without this, every
          // change inside the log (a ticking countdown, a reaction
          // count) was read out again.
          aria-relevant="additions"
          aria-label="Messages"
        >
          <div className="mx-auto w-full max-w-[720px] px-4 pb-5 pt-4">
            {empty ? (
              <>
                {/* System lines stay in the log: the room's closing
                    note still reads, above the quiet of no letters. */}
                <TimeAwareMessages
                  groups={visibleGroups.filter((g) => g.message.kind === "system")}
                  onOpenFile={() => {}}
                  onBurnMessage={() => {}}
                />                {solo && isCreator ? (
                  /* The creator's empty room: the verb is the invite.
                     Behind the copy, the ghost of the drop,
                     the mark the room will carry, waiting. */
                  <div className="settle relative flex flex-col items-center px-6 pb-16 pt-[16vh] text-center">
                    <InkMark
                      variant="ghost"
                      size={150}
                      draw
                      className="ghost-drift pointer-events-none absolute inset-0 m-auto text-forest opacity-[0.06]"
                    />
                    <div className="relative flex w-full flex-col items-center">
                      <p className="t-body max-w-[300px]">
                        Invite someone to begin.
                      </p>
                      <p className="mt-1.5 max-w-[320px] font-sans text-[13px] leading-[19px] text-mute">
                        Share the link - and send the password through a different
                        channel.
                      </p>
                      <PrimaryAction className="mt-7" onClick={copyInviteLink}>
                        <Copy className="size-4" aria-hidden />
                        Copy invite link
                      </PrimaryAction>
                      <QuietAction className="mt-2" onClick={() => setInviteOpen(true)}>
                        Show the password
                      </QuietAction>
                    </div>
                  </div>
                ) : (
                  /* S8: the joiner's empty room: the product statement,
                     over the same quiet watermark. */
                  <div className="settle relative flex flex-col items-center px-6 pb-16 pt-[16vh] text-center">
                    <InkMark
                      variant="ghost"
                      size={150}
                      draw
                      className="ghost-drift pointer-events-none absolute inset-0 m-auto text-forest opacity-[0.06]"
                    />
                    <div className="relative flex w-full flex-col items-center">
                      <p className="t-body max-w-[340px]">
                        You won&rsquo;t see messages from before you joined.
                        That&rsquo;s how this works.
                      </p>
                      <p className="mt-1.5 max-w-[320px] font-sans text-[13px] leading-[19px] text-mute">
                        Everything from this moment on is encrypted and, if set to
                        expire, will destroy itself.
                      </p>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <TimeAwareMessages
                groups={visibleGroups}
                onOpenFile={(m) => setViewing(m)}
                onBurnMessage={(m) => void burnMessage(roomId, m.id)}
                onRetryMessage={(m) => void retryMessage(roomId, m.id)}
                onReplyMessage={beginReply}
                onJumpToMessage={jumpToMessage}
              />
            )}
          </div>
        </div>

        {showJump ? (
          <button
            type="button"
            onClick={jumpToLatest}
            aria-label={
              newBelow > 0
                ? `Scroll to ${newBelow} new ${newBelow === 1 ? "message" : "messages"}`
                : "Scroll to the latest messages"
            }
            className="settle absolute bottom-3 left-1/2 flex h-11 -translate-x-1/2 items-center gap-1.5 rounded-full border border-hairline bg-side px-4 font-sans text-[12.5px] font-medium text-charcoal shadow-float transition duration-150 hover:-translate-y-px hover:border-forest/30 hover:bg-wash active:translate-y-0 active:scale-[0.97]"
          >
            {newBelow > 0 ? (
              <>
                <span className="size-1.5 rounded-full bg-forest" aria-hidden />
                {newBelow} new {newBelow === 1 ? "message" : "messages"}
              </>
            ) : (
              <>
                <ChevronDown className="size-4 text-forest" aria-hidden />
                Latest
              </>
            )}
          </button>
        ) : null}
      </div>

      {/* Reserved strip: someone is writing, quietly. The space is
          always there so nothing jumps when a whisper begins. */}
      <TypingLine roomId={roomId} />

      {ttlHint ? (
        <div className="settle mx-auto flex w-full max-w-[720px] items-center gap-2 px-5 pb-1.5 pt-2">
          <Hourglass className="size-3.5 shrink-0 text-terracotta" aria-hidden />
          <p className="t-meta min-w-0 flex-1">
            Messages set to expire burn themselves when the clock runs out -
            for everyone.
          </p>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={dismissTtlHint}
            className="relative flex size-8 shrink-0 items-center justify-center rounded-[8px] text-mute transition-colors duration-150 hover:bg-wash hover:text-charcoal before:absolute before:-inset-1.5 before:content-['']"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      <Composer
        key={roomId}
        onTtlArmed={() => setHintRoom(roomId)}
        replyTarget={replyTarget}
        onCancelReply={() => setReplyTarget(null)}
      />

      <InviteSheet roomId={roomId} open={inviteOpen} onOpenChange={setInviteOpen} />
      <VerificationSheet roomId={roomId} open={verifyOpen} onOpenChange={setVerifyOpen} />
      <SettingsSheet roomId={roomId} open={settingsOpen} onOpenChange={setSettingsOpen} />
      <FileViewer
        message={viewing}
        onClose={() => setViewing(null)}
        onSpent={(m) => m.viewOnce && spendViewOnce(roomId, m.id)}
      />
    </div>
  );
}

/* ------------------------------------------ message flow ---- */

/** Messages between long silences get a quiet timestamp divider. */
function TimeAwareMessages({
  groups,
  onOpenFile,
  onBurnMessage,
  onRetryMessage,
  onReplyMessage,
  onJumpToMessage,
}: {
  groups: ReturnType<typeof useMessageGroups>;
  onOpenFile: (m: MessageView) => void;
  onBurnMessage: (m: MessageView) => void;
  /** A letter the relay never took: seal it again and send it anew. */
  onRetryMessage?: (m: MessageView) => void;
  onReplyMessage?: (m: MessageView) => void;
  onJumpToMessage?: (id: string) => void;
}) {
  const rendered: React.ReactNode[] = [];
  let lastTs: number | null = null;
  for (const { message, position } of groups) {
    if (message.kind !== "system") {
      if (lastTs !== null && message.ts - lastTs > TIME_GAP_MS) {
        rendered.push(<TimeDivider key={`d-${message.id}`} ts={message.ts} />);
      }
      lastTs = message.ts;
    }
    rendered.push(
      message.kind === "system" ? (
        <SystemLine key={message.id} text={message.text ?? ""} />
      ) : (
        <MessageBubble
          key={message.id}
          message={message}
          position={position}
          onOpenFile={onOpenFile}
          onBurn={() => onBurnMessage(message)}
          onRetry={
            onRetryMessage && message.status === "failed"
              ? () => onRetryMessage(message)
              : undefined
          }
          onReply={
            onReplyMessage &&
            message.status !== "sending" &&
            message.status !== "failed" &&
            message.status !== "burning"
              ? () => onReplyMessage(message)
              : undefined
          }
          onJumpToMessage={onJumpToMessage}
        />
      ),
    );
  }
  return <>{rendered}</>;
}

function TimeDivider({ ts }: { ts: number }) {
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  const label = sameDay
    ? fmtTime(ts)
    : `${d.toLocaleDateString([], { weekday: "short" })} · ${fmtTime(ts)}`;
  return (
    <p className="t-meta py-2.5 text-center" role="separator">
      {label}
    </p>
  );
}

/* --------------------------------------------- the whisper ---- */

function TypingLine({ roomId }: { roomId: string }) {
  const typing = useApp((s) => s.typing[roomId] ?? EMPTY_TYPING);
  const members = useApp((s) => s.members[roomId] ?? EMPTY_MEMBERS);

  const named = typing.map((t) => ({
    alias: t.alias,
    colorIdx: members.find((m) => m.memberId === t.memberId)?.colorIdx ?? 0,
  }));

  let content: React.ReactNode = null;
  if (named.length === 1) {
    content = (
      <>
        <TypingAlias {...named[0]} /> is writing…
      </>
    );
  } else if (named.length === 2) {
    content = (
      <>
        <TypingAlias {...named[0]} /> and <TypingAlias {...named[1]} /> are
        writing…
      </>
    );
  } else if (named.length > 2) {
    content = <>Several people are writing…</>;
  }

  return (
    <div className="mx-auto flex h-[26px] w-full max-w-[720px] items-center justify-center px-5">
      {content ? (
        <p className="t-meta settle" aria-live="polite">
          {/* Three flecks of the writer's ink, rising and fading,
             the same vanishing the mark carries, small enough to
             stay a whisper. Decoration only; the sentence stays
             the aria-live text. */}
          <span
            className="mr-1.5 inline-flex items-center gap-[4px]"
            aria-hidden
          >
            <InkMark variant="fleck" size={11} className="whisper-fleck text-mute" />
            <InkMark
              variant="fleck"
              size={11}
              className="whisper-fleck text-mute"
              style={{ animationDelay: "200ms" }}
            />
            <InkMark
              variant="fleck"
              size={11}
              className="whisper-fleck text-mute"
              style={{ animationDelay: "400ms" }}
            />
          </span>
          {content}
        </p>
      ) : null}
    </div>
  );
}

function TypingAlias({ alias, colorIdx }: { alias: string; colorIdx: number }) {
  return (
    <span className="font-medium" style={{ color: `var(--ink-${colorIdx})` }}>
      {alias}
    </span>
  );
}

/* --------------------------------------------- locked room ---- */

function LockedRoomView({ roomId }: { roomId: string }) {
  const card = useApp((s) => s.roomCards.find((c) => c.roomId === roomId));
  const joinRoom = useApp((s) => s.joinRoom);
  const navigate = useApp((s) => s.navigate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The re-entered password never becomes React state and never
  // appears as the field's value attribute. It exists only as the
  // DOM property, read once here at submit.
  const passRef = useRef<HTMLInputElement>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const password = passRef.current?.value ?? "";
    if (busy || !password.trim()) return;
    setBusy(true);
    setError(null);
    let res: Awaited<ReturnType<typeof joinRoom>>;
    try {
      res = await joinRoom(roomId, password.trim());
    } catch {
      // A transport failure (offline, proxy hiccup) used to reject
      // unhandled and strand the form on "Unlocking" forever.
      setBusy(false);
      setError("The room could not be reached. Check your connection and try again.");
      return;
    }
    setBusy(false);
    if (!res.ok) {
      setError(
        res.reason === "wrong-password"
          ? "That password doesn't match this room."
          : res.reason === "not-found" || res.reason === "burned"
            ? "This room doesn't exist, or it has been burned."
            : res.reason === "not-member"
              ? "This room already has a member record for this device's key, and the key doesn't match. Join from the browser you joined with."
            : "Something went wrong. Try again.",
      );
      return;
    }
    // Unlocked: the entry key is derived; the plaintext has no
    // further business in this (or any) input.
    if (passRef.current) passRef.current.value = "";
  }

  return (
    <div className="screen-in flex h-full flex-col bg-paper">
      <ChatHeader
        roomId={roomId}
        onInvite={() => toast("Unlock the room first")}
        onVerify={() => toast("Unlock the room first")}
        onSettings={() => toast("Unlock the room first")}
      />
      <main className="flex flex-1 flex-col items-center justify-center px-6">
        <form
          onSubmit={submit}
          className="settle w-full max-w-[340px] rounded-[18px] border border-hairline bg-side p-6"
        >
          <span className="flex size-11 items-center justify-center rounded-[12px] border border-hairline bg-paper text-mute">
            <Lock className="size-5" aria-hidden />
          </span>
          <p className="t-title mt-4">{card?.localName ?? "Room"}</p>
          <p className="mt-1.5 font-sans text-[13px] leading-[19px] text-mute">
            This room is locked. Keys live only in memory - re-enter the
            password to return.
          </p>
          {/* The card settles as one; the way back in follows a beat
              later: the locked moment gets the same choreography as
              every other entrance in the app. */}
          <div className="settle mt-5 space-y-4" style={{ animationDelay: "120ms" }}>
            <Field label="Room password" htmlFor="cc-locked-pass" error={error}>
              <PasswordField
                ref={passRef}
                id="cc-locked-pass"
                placeholder="room password"
                autoFocus
                required
              />
            </Field>
            <PrimaryAction type="submit" full busy={busy}>
              {busy ? "Unlocking" : "Unlock"}
            </PrimaryAction>
            <QuietAction className="w-full" onClick={() => navigate("rooms")}>
              Back to your rooms
            </QuietAction>
          </div>
        </form>
      </main>
    </div>
  );
}
