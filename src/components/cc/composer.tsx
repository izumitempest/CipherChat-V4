// The composer. A floating slip of paper over the conversation:
// backdrop-blur (one of exactly two blurred surfaces), auto-growing
// input, attach, TTL cycle, send. When the connection drops, the
// send button becomes "Reconnecting…": you never type into a void
// silently.

"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUp, Eye, Hourglass, Mic, Paperclip, Reply, Square, X } from "lucide-react";
import { toast } from "sonner";
import { FILE_LIMIT, useApp } from "@/store/app";
import { getSession } from "@/lib/session";
import { ttlHintSeen } from "@/lib/local";
import { getDraft, setDraft } from "@/lib/drafts";
import { imageHasMetadata, imageNeedsScan, reencodeImage } from "@/lib/media";
import { useIsDesktop } from "@/hooks/use-is-desktop";
import { TTL_STEPS, isCustomTtl, makeReplySnapshot, type MessageView, type TtlChoice } from "@/lib/types";
import { fmtBytes, fmtTtlLong, fmtTtlShort } from "@/lib/format";
import { TtlPicker } from "@/components/cc/ttl-picker";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { SheetGrabber } from "@/components/cc/sheet-grabber";
import { cn } from "@/lib/utils";

export interface Attachment {
  name: string;
  mime: string;
  size: number;
  dataB64: string;
}

export const MESSAGE_CHAR_LIMIT = 4000;

export function Composer({
  onTtlArmed,
  replyTarget,
  onCancelReply,
}: {
  onTtlArmed?: () => void;
  /** the message being answered, if any. Shown as a quote above the
   *  input and encrypted into the reply when it leaves */
  replyTarget?: MessageView | null;
  onCancelReply?: () => void;
}) {
  const roomId = useApp((s) => s.activeRoomId);
  const sendMessage = useApp((s) => s.sendMessage);
  const emitTyping = useApp((s) => s.emitTyping);
  const relayOnline = useApp((s) => s.relayOnline);
  // Connected is not the whole of it: after a reconnect the room is
  // joined again a moment later (a token is fetched first), and the
  // relay drops everything from a socket that is not in the room.
  const roomOnRelay = useApp((s) => (roomId ? s.relayRooms[roomId] : false));
  const resealing = useApp((s) => (roomId ? s.resealing[roomId] : false));
  const isDesktop = useIsDesktop();

  // The draft belongs to the ROOM, not the composer: switching rooms
  // swaps in each room's letter-in-progress (memory-only, like the
  // keys. A refresh wipes it with everything else).
  const [text, setText] = useState(() => (roomId ? getDraft(roomId) : ""));
  // A restored letter-in-progress announces itself once with a soft
  // forest ring, set at mount (a room switch remounts the composer)
  // and on any later render-time swap, cleared when the pulse ends.
  const [draftCue, setDraftCue] = useState(() =>
    !!(roomId ? getDraft(roomId) : "").trim(),
  );
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [viewOnce, setViewOnce] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // Keyed by room: fresh state per room, seeded from its local setting.
  const [ttl, setTtl] = useState<TtlChoice>(() =>
    roomId ? (getSession(roomId)?.defaultTtl ?? 0) : 0,
  );
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /* Voice notes (round 33): captured by MediaRecorder, sent through
   * the SAME attachment pipeline as any picked file (the fixed-cost
   * 45-frame wire shape in room-protocol.ts does not care about
   * content type). The recorder caps itself at VOICE_NOTE_MAX_SEC.
   * MediaRecorder output carries no EXIF-style metadata, so the
   * image-scrub branch in pickFile correctly ignores it. */
  const [recording, setRecording] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const recRef = useRef<MediaRecorder | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recTimerRef = useRef<number | null>(null);
  const recStreamRef = useRef<MediaStream | null>(null);

  const VOICE_NOTE_MAX_SEC = 90; // well under FILE_LIMIT at voice bitrates

  function stopRecordingTimer() {
    if (recTimerRef.current !== null) {
      window.clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
  }

  function releaseMic() {
    recStreamRef.current?.getTracks().forEach((t) => t.stop());
    recStreamRef.current = null;
  }

  async function startRecording() {
    if (disabled || attachment || recording) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      toast("No microphone. Check the browser's permission for this site.");
      return;
    }
    // Prefer opus-in-webm, then Safari's mp4, then the browser default.
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : MediaRecorder.isTypeSupported("audio/mp4")
        ? "audio/mp4"
        : "";
    const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    recRef.current = rec;
    recChunksRef.current = [];
    recStreamRef.current = stream;
    rec.ondataavailable = (e: BlobEvent) => {
      if (e.data.size > 0) recChunksRef.current.push(e.data);
    };
    rec.onstop = () => {
      stopRecordingTimer();
      releaseMic();
      const chunks = recChunksRef.current;
      recChunksRef.current = [];
      recRef.current = null;
      setRecording(false);
      if (chunks.length === 0) return; // cancelled with nothing recorded
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
      const name = `voice-note ${new Date().toISOString().slice(0, 19).replace("T", " ")}.${ext}`;
      void pickFile(new File([blob], name, { type: blob.type }));
    };
    rec.start();
    setRecording(true);
    setRecordSec(0);
    let s = 0;
    recTimerRef.current = window.setInterval(() => {
      s += 1;
      setRecordSec(s);
      if (s >= VOICE_NOTE_MAX_SEC) stopRecording(); // auto-close at the cap
    }, 1000);
  }

  function stopRecording() {
    recRef.current?.stop();
  }

  function cancelRecording() {
    recChunksRef.current = []; // drop everything the recorder buffered
    recRef.current?.stop();
  }

  // Safety: a component unmount (room switch, close) frees the mic.
  useEffect(() => {
    return () => {
      stopRecordingTimer();
      releaseMic();
      if (recRef.current?.state === "recording") recRef.current.stop();
    };
  }, []);
  /* One dispatch, one flourish: two small flecks rise from the send
   * button as the letter leaves. Cleared by the pseudo-elements'
   * animationend, which lands on the button itself. */
  const [bursting, setBursting] = useState(false);

  // Beginning an answer centres the composer. The cursor goes to
  // the input on every reply (touch included: the reply IS an intent
  // to write).
  useEffect(() => {
    if (replyTarget) inputRef.current?.focus();
  }, [replyTarget]);

  // A room switch swaps in that room's letter-in-progress and its own
  // expiry setting, adjusted during render (the sanctioned no-effect
  // pattern for prop-driven state), while the cursor courtesy is a
  // DOM effect below. Touch keyboards stay closed: nothing should
  // jump at you on a phone.
  const [prevRoomId, setPrevRoomId] = useState(roomId);
  if (prevRoomId !== roomId) {
    setPrevRoomId(roomId);
    const next = roomId ? getDraft(roomId) : "";
    setText(next);
    setTtl(roomId ? (getSession(roomId)?.defaultTtl ?? 0) : 0);
    setDraftCue(!!next.trim());
  }

  useEffect(() => {
    if (roomId && isDesktop) inputRef.current?.focus();
  }, [roomId, isDesktop]);

  // Auto-grow: 1 to 3 lines.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    const h = Math.min(el.scrollHeight, 66);
    el.style.height = `${Math.max(24, h)}px`;
  }, [text]);

  const disabled = !relayOnline || !roomOnRelay || !!resealing;
  const canSend = !disabled && (text.trim().length > 0 || !!attachment);

  // The lifetime chooser: a small anchored popover on the desk,
  // a bottom sheet in the hand. Either way, the same picker.
  const [ttlOpen, setTtlOpen] = useState(false);

  function chooseTtl(next: number) {
    setTtl(next);
    if (next !== 0) {
      // The first time a timer is armed, the quiet strip above the
      // composer explains what expiry means, instead of a toast.
      if (!ttlHintSeen() && onTtlArmed) onTtlArmed();
      else if (ttl !== next) toast(`Messages now expire in ${fmtTtlLong(next)}`);
    }
  }

  // The hourglass, seated bare in the hand, anchored under
  // a popover at the desk.
  const ttlTrigger = (
    <button
      type="button"
      onClick={() => setTtlOpen(true)}
      disabled={disabled}
      aria-label={
        ttl === 0
          ? "Set message expiry: off"
          : `Message expiry ${fmtTtlLong(ttl)}. Tap to change`
      }
      aria-pressed={ttl !== 0}
      className={cn(
        "flex h-11 shrink-0 items-center gap-1.5 rounded-[6px] border px-2 font-sans text-[12px] font-medium transition duration-150 active:translate-y-px disabled:pointer-events-none disabled:opacity-50",
        ttl !== 0
          ? "border-terracotta/40 text-terracotta hover:border-terracotta/60"
          : "border-hairline text-mute hover:border-forest/25 hover:text-charcoal",
      )}
    >
      <Hourglass className="size-3.5" aria-hidden />
      <span className={ttl === 0 ? "sr-only" : undefined}>
        {isCustomTtl(ttl) ? fmtTtlShort(ttl) : TTL_STEPS.find((s) => s.value === ttl)?.short}
      </span>
    </button>
  );

  async function pickFile(file: File | undefined) {
    if (!file) return;
    if (file.size > FILE_LIMIT) {
      toast(`Files can be up to ${fmtBytes(FILE_LIMIT)}`);
      return;
    }
    // A photo must not carry its own return address: images with
    // EXIF/XMP metadata are re-encoded through a canvas (pixels only)
    // before they are attached, and a file whose metadata cannot be
    // stripped is not attached at all. The failure mode is a
    // notice, never a silent send of location data.
    let bytes = new Uint8Array(await file.arrayBuffer());
    let mime = file.type || "application/octet-stream";
    let size = file.size;
    if (imageNeedsScan(mime) && imageHasMetadata(bytes, mime)) {
      const clean = await reencodeImage(file);
      if (!clean || clean.size > FILE_LIMIT) {
        toast("This image carries hidden metadata we couldn't strip. It wasn't attached.");
        return;
      }
      bytes = new Uint8Array(await clean.arrayBuffer());
      mime = clean.type || mime;
      size = clean.size;
    }
    let s = "";
    const CHUNK = 8192;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    setAttachment({
      name: file.name,
      mime,
      size,
      dataB64: btoa(s),
    });
  }

  /** Files can arrive three ways: the paperclip, a paste, a drop. */
  function takeEventFiles(list: FileList | null) {
    const file = list?.[0];
    if (file) void pickFile(file);
  }

  async function submit() {
    if (!canSend || !roomId) return;
    setBursting(true);
    const file = attachment
      ? { ...attachment, viewOnce }
      : undefined;
    const sending = text;
    const ttlNow = ttl;
    const wasViewOnce = viewOnce;
    const reply = replyTarget ? makeReplySnapshot(replyTarget) : undefined;
    setText("");
    setAttachment(null);
    setViewOnce(false);
    setDraft(roomId, ""); // the letter left with its sender
    inputRef.current?.focus();
    const result = await sendMessage(sending, file, ttlNow, reply);
    if (result.ok) {
      onCancelReply?.(); // and with its quote
      return;
    }
    // The letter did not leave: the room is not on the relay, or the
    // seal broke. It comes back to the slip, words, file and quote
    // alike. (The slip used to be cleared first, so a letter that
    // failed was simply gone.)
    setText((current) => (current.trim() ? current : sending));
    if (file) {
      setAttachment((current) => current ?? file);
    }
    setViewOnce(wasViewOnce);
    if (!getDraft(roomId)?.trim()) setDraft(roomId, sending);
    toast(
      result.reason === "seal"
        ? "The message couldn't be sealed. It's still on the slip."
        : "The room isn't connected. It's still on the slip.",
    );
  }

  const nearLimit = text.length > MESSAGE_CHAR_LIMIT - 200;
  const charsLeft = MESSAGE_CHAR_LIMIT - text.length;

  return (
    <div
      className={cn(
        "composer-blur sticky bottom-0 z-20 border-t shadow-float",
        dragOver ? "border-forest/45" : "border-hairline",
      )}
      onDragOver={(e) => {
        if (disabled) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (disabled) return;
        takeEventFiles(e.dataTransfer.files);
      }}
    >
      {/* the drop slip: paper waiting to receive */}
      {dragOver ? (
        <div className="mx-auto w-full max-w-[720px] px-3 pt-3">
          <div className="settle flex h-16 items-center justify-center rounded-[12px] border border-dashed border-forest/40 bg-wash font-sans text-[13px] font-medium text-forest">
            <Paperclip className="mr-2 size-4" aria-hidden />
            Release to attach
          </div>
        </div>
      ) : null}
      <div className="mx-auto w-full max-w-[720px] px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
        {/* the reply slip: the quoted words above the input */}
        {replyTarget ? (
          <div className="settle mb-2 flex items-start gap-2.5 rounded-[10px] border border-hairline bg-side px-2.5 py-2">
            <Reply
              className="mt-1 size-3.5 shrink-0 text-mute"
              aria-hidden
            />
            <div className="min-w-0 flex-1 border-l-2 border-forest/40 pl-2.5">
              <p className="truncate font-sans text-[11.5px] font-semibold leading-[15px] text-forest">
                {replyTarget.self ? "You" : (replyTarget.senderAlias ?? "Someone")}
              </p>
              <p className="truncate font-sans text-[12px] leading-[17px] text-mute">
                {replyTarget.viewOnce
                  ? "Sealed message"
                  : replyTarget.kind === "file" && replyTarget.file
                    ? replyTarget.file.name
                    : (replyTarget.text ?? "").replace(/\s+/g, " ").trim()}
              </p>
            </div>
            <button
              type="button"
              aria-label="Cancel reply"
              onClick={onCancelReply}
              className="relative flex size-8 shrink-0 items-center justify-center rounded-[8px] text-mute transition-colors duration-150 hover:bg-wash hover:text-charcoal before:absolute before:-inset-2 before:content-['']"
            >
              <X className="size-4" />
            </button>
          </div>
        ) : null}

        {/* attachment slip */}
        {attachment ? (
          <div className="settle mb-2 flex items-center gap-2.5 rounded-[10px] border border-hairline bg-side px-2.5 py-2">
            <span
              className="flex size-8 shrink-0 items-center justify-center rounded-[8px] bg-paper text-mute"
              aria-hidden
            >
              <Paperclip className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1 truncate font-sans text-[12.5px] text-charcoal">
              {attachment.name}
              <span className="text-mute"> · {fmtBytes(attachment.size)}</span>
            </span>
            <button
              type="button"
              onClick={() => setViewOnce((v) => !v)}
              aria-pressed={viewOnce}
              className={cn(
                "relative flex h-8 items-center gap-1.5 rounded-[6px] border px-2 font-sans text-[12px] font-medium transition-colors duration-150 before:absolute before:-inset-x-1.5 before:-inset-y-2 before:content-['']",
                viewOnce
                  ? "border-terracotta/40 text-terracotta hover:border-terracotta/60"
                  : "border-hairline text-mute hover:border-forest/25 hover:text-charcoal",
              )}
            >
              <Eye className="size-3.5" aria-hidden />
              View once
            </button>
            <button
              type="button"
              aria-label="Remove attachment"
              onClick={() => setAttachment(null)}
              className="relative flex size-8 items-center justify-center rounded-[8px] text-mute transition-colors duration-150 hover:bg-wash hover:text-charcoal before:absolute before:-inset-2 before:content-['']"
            >
              <X className="size-4" />
            </button>
          </div>
        ) : null}

        <div className="flex items-end gap-1.5">
          <button
            type="button"
            aria-label="Attach a file"
            disabled={disabled || recording}
            onClick={() => fileRef.current?.click()}
            className="group flex size-11 shrink-0 items-center justify-center rounded-[12px] text-mute transition-colors duration-150 hover:bg-wash hover:text-charcoal disabled:pointer-events-none disabled:opacity-50"
          >
            <Paperclip className="size-[18px] transition-transform duration-150 group-hover:rotate-[10deg]" />
          </button>
          <input
            ref={fileRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              pickFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

          {recording ? (
            <div className="flex h-11 shrink-0 items-center gap-2 rounded-[12px] border border-terracotta/40 bg-side px-3 font-sans text-[12.5px] font-medium text-terracotta">
              <span className="dot-pulse size-1.5 rounded-full bg-terracotta" aria-hidden />
              <span className="tabular-nums">
                {Math.floor(recordSec / 60)}:{String(recordSec % 60).padStart(2, "0")}
              </span>
              <button
                type="button"
                onClick={cancelRecording}
                aria-label="Discard recording"
                className="flex h-7 items-center rounded-[6px] px-1.5 text-mute transition-colors duration-150 hover:bg-wash hover:text-charcoal"
              >
                Discard
              </button>
              <button
                type="button"
                onClick={stopRecording}
                aria-label="Stop recording"
                className="flex size-7 items-center justify-center rounded-[8px] bg-terracotta text-paper transition duration-150 hover:opacity-90 active:scale-[0.96]"
              >
                <Square className="size-3" strokeWidth={2.5} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Record a voice note"
              disabled={disabled || !!attachment}
              onClick={startRecording}
              className="flex size-11 shrink-0 items-center justify-center rounded-[12px] text-mute transition-colors duration-150 hover:bg-wash hover:text-charcoal disabled:pointer-events-none disabled:opacity-50"
            >
              <Mic className="size-[18px]" />
            </button>
          )}

          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            disabled={disabled}
            maxLength={MESSAGE_CHAR_LIMIT}
            onChange={(e) => {
              setText(e.target.value);
              if (roomId) setDraft(roomId, e.target.value);
              if (e.target.value.trim()) emitTyping(roomId ?? "");
            }}
            onPaste={(e) => {
              const files = e.clipboardData?.files;
              if (files && files.length > 0) {
                e.preventDefault();
                takeEventFiles(files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
                return;
              }
              // While answering, Escape's first duty is to release the
              // quote. The room keeps the writer (the window-level
              // handler must not see this key).
              if (e.key === "Escape" && replyTarget) {
                e.preventDefault();
                e.stopPropagation();
                onCancelReply?.();
              }
            }}
            onAnimationEnd={() => setDraftCue(false)}
            placeholder="Write a message…"
            aria-label="Message"
            aria-describedby={nearLimit ? "cc-char-count" : undefined}
            className={cn(
              "max-h-[66px] min-h-[44px] flex-1 resize-none rounded-[12px] border border-hairline bg-paper px-3.5 py-[11px] font-serif text-[15.5px] leading-[22px] text-charcoal transition-colors duration-150 placeholder:text-mute/70 focus:border-forest/45 focus:outline-none focus:ring-2 focus:ring-forest/15 disabled:cursor-not-allowed disabled:opacity-50",
              draftCue && "draft-restored",
            )}
          />

          {isDesktop ? (
            <Popover open={ttlOpen} onOpenChange={setTtlOpen}>
              <PopoverAnchor asChild>
                {ttlTrigger}
              </PopoverAnchor>
              <PopoverContent
                align="end"
                className="w-[320px] rounded-[14px] border-hairline bg-paper p-3.5 shadow-float"
              >
                <p className="mb-2.5 font-sans text-[13px] font-medium tracking-[0.01em] text-charcoal">
                  Message expiry
                </p>
                <TtlPicker value={ttl} onChange={chooseTtl} />
              </PopoverContent>
            </Popover>
          ) : (
            <>
              {ttlTrigger}
              <Sheet open={ttlOpen} onOpenChange={setTtlOpen}>
                <SheetContent
                  side="bottom"
                  aria-describedby={undefined}
                  className="rounded-t-[18px] border-t border-hairline bg-paper px-5 pb-8 pt-2"
                >
                  <SheetGrabber />
                  {/* Screen-reader title for the sheet (visually the
                      label below carries it). */}
                  <SheetTitle className="sr-only">Message expiry</SheetTitle>
                  <p className="mb-2.5 font-sans text-[13px] font-medium tracking-[0.01em] text-charcoal">
                    Message expiry
                  </p>
                  <TtlPicker value={ttl} onChange={chooseTtl} />
                </SheetContent>
              </Sheet>
            </>
          )}

          {disabled ? (
            <span
              className="flex h-11 shrink-0 items-center gap-2 rounded-[12px] border border-hairline bg-side px-3 font-sans text-[12.5px] font-medium text-mute"
              role="status"
            >
              <span className="dot-pulse size-1.5 rounded-full bg-mute" aria-hidden />
              {resealing ? "Re-sealing" : "Reconnecting"}
            </span>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={!canSend}
              aria-label="Send message"
              onAnimationEnd={() => setBursting(false)}
              className={cn(
                "relative flex size-11 shrink-0 items-center justify-center rounded-[12px] bg-forest text-paper transition duration-150 hover:bg-forest-deep active:scale-[0.96] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-forest/45 focus-visible:ring-offset-2 focus-visible:ring-offset-paper disabled:pointer-events-none disabled:opacity-50",
                bursting && "send-burst",
              )}
            >
              <ArrowUp className="size-[18px]" strokeWidth={2.25} />
            </button>
          )}
        </div>
        {nearLimit ? (
          <p
            id="cc-char-count"
            className={cn(
              "t-meta mt-1.5 text-right",
              charsLeft <= 0 && "text-terracotta/70",
            )}
            aria-live="polite"
          >
            {charsLeft <= 0
              ? "At the limit, the message is as long as a letter can be"
              : `${charsLeft} characters left`}
          </p>
        ) : null}
      </div>
    </div>
  );
}
