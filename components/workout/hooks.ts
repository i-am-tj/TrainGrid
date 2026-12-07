import { useCallback, useEffect, useRef, useState } from "react";
import {
  finishWorkoutAction,
  saveWorkoutAction,
  type WorkoutActionResult,
  type WorkoutRejection,
} from "@/lib/workouts/actions";
import { type ReadableWorkoutLog } from "@/lib/workouts/model";
import {
  isSettled,
  nextWrite,
  pickDraft,
  restorePlan,
  sameProgress,
  saveFailure,
  type Progress,
  type WorkoutDraft,
  type WorkoutWrite,
} from "@/lib/workouts/writes";

/**
 * Each open workout screen keeps its own draft, so one tab never replaces
 * changes another has not saved. The key before that, shared by every tab,
 * is still read.
 */
const sharedKey = (sessionId: string) => `traingrid:workout:${sessionId}`;
const draftKey = (sessionId: string, screen: string) => `${sharedKey(sessionId)}:${screen}`;

function readDraft(key: string): WorkoutDraft | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as WorkoutDraft) : null;
  } catch {
    return null;
  }
}

function writeDraft(key: string, value: WorkoutDraft) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the server copy still saves.
  }
}

function removeDraft(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Nothing to clear.
  }
}

/** Every draft kept in this browser for a session, whichever tab made it. */
function readDrafts(sessionId: string): Array<WorkoutDraft & { key: string }> {
  const shared = sharedKey(sessionId);
  const keys: string[] = [];
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key && (key === shared || key.startsWith(`${shared}:`))) keys.push(key);
    }
  } catch {
    return [];
  }
  return keys.flatMap((key) => {
    const draft = readDraft(key);
    return draft ? [{ ...draft, key }] : [];
  });
}

/**
 * The drafts whose screens are still open, in this tab or another: each open
 * screen holds a lock named after its draft, which the browser releases when
 * the screen closes, reloads or crashes. Empty where locks are unsupported or
 * blocked.
 */
async function draftsInUse(): Promise<Set<string>> {
  try {
    const { held } = await navigator.locks.query();
    return new Set((held ?? []).flatMap(({ name }) => name ?? []));
  } catch {
    return new Set();
  }
}

/** How long a screen that just closed (a reload) may take to let go of its draft. */
const RELEASE_MS = 300;

/** The workout was discarded: nothing kept for it matters any more. */
export function clearWorkoutDrafts(sessionId: string) {
  for (const { key } of readDrafts(sessionId)) removeDraft(key);
}

const QUICK_START_KEY = "traingrid:quick-start-request";

/**
 * The request id for starting a quick workout from Home, kept for this tab
 * until that workout's screen opens. A retry after a dropped response (or
 * after the error page's Try again) sends the same id, so the server returns
 * the workout it may already have started instead of a second one (F18).
 */
export function quickStartRequestId(): string {
  try {
    const kept = window.sessionStorage.getItem(QUICK_START_KEY);
    if (kept) return kept;
    const fresh = crypto.randomUUID();
    window.sessionStorage.setItem(QUICK_START_KEY, fresh);
    return fresh;
  } catch {
    // Storage blocked: a fresh id per visit still stops a double submit.
    return crypto.randomUUID();
  }
}

/** The workout screen for this quick start opened: the next start is a new one. */
export function settleQuickStartRequest(sessionId: string) {
  try {
    if (window.sessionStorage.getItem(QUICK_START_KEY) === sessionId) window.sessionStorage.removeItem(QUICK_START_KEY);
  } catch {
    // Nothing kept.
  }
}

export function readPreference<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = window.localStorage.getItem(`traingrid:${key}`);
    return allowed.includes(value as T) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writePreference(key: string, value: string) {
  try {
    window.localStorage.setItem(`traingrid:${key}`, value);
  } catch {
    // A preference that does not stick is fine.
  }
}

/**
 * offline: not saved yet for a reason that may pass (no signal); it tries again.
 * rejected: TrainGrid refused the changes for good (`rejection` says why); kept
 *   on this phone, and not sent again until the member changes something (REC-05).
 * unreadable: TrainGrid can't read the stored sets and refuses to save over them; saving has stopped (REC-04).
 */
export type SaveState = "idle" | "saving" | "saved" | "offline" | "rejected" | "conflict" | "unreadable";

/** Why TrainGrid refused the changes for good. */
export type SaveRejection = Exclude<WorkoutRejection, "unreadable">;

/**
 * Saves progress twice: at once to this browser, and to TrainGrid a moment
 * after the last change. A failed save (no signal in the gym) leaves the
 * change marked unsaved and tries again when the connection returns, every
 * 15 seconds meanwhile, and whenever the screen is hidden. A save TrainGrid
 * refuses for good (too big, invalid, the workout is gone: state "rejected")
 * is kept here too, but not sent again on its own: sending the same thing
 * cannot help. The member's next change is sent as usual.
 *
 * Every write names the version it builds on, the log's `updated_at` as this
 * screen last saw it, and has its own id (lib/workouts/writes.ts). One whose
 * reply was lost stays unconfirmed, here and in the draft, until a reply
 * settles it: TrainGrid recognises it if it is sent again, and lets the next
 * change go on top of it. If anybody else saved in between (another tab or
 * another device), nothing is overwritten: `conflict` holds the newer log and
 * saving stops until the member picks a version (keepMine, or adopt the other
 * one). If TrainGrid can't read the stored sets, saving stops for good
 * (state "unreadable"): nothing here is sent over them.
 */
export function useAutosave({
  sessionId,
  owner,
  enabled,
  progress,
  version,
}: {
  sessionId: string;
  /** The signed-in member's id, written into each draft (REC-09). */
  owner: string;
  enabled: boolean;
  progress: Progress;
  /** The log's updated_at when the screen loaded; null before the workout starts. */
  version: string | null;
}) {
  const [state, setState] = useState<SaveState>("idle");
  const [conflict, setConflict] = useState<ReadableWorkoutLog | null>(null);
  const [rejection, setRejection] = useState<SaveRejection | null>(null);
  const latest = useRef(progress);
  const base = useRef(version);
  const dirty = useRef(false);
  const blocked = useRef<ReadableWorkoutLog | null>(null);
  // The stored sets can't be read: nothing more is sent.
  const stopped = useRef(false);
  // These values were refused for good: nothing is sent until they change.
  const rejected = useRef<SaveRejection | null>(null);
  // The last write TrainGrid has not confirmed or refused.
  const unconfirmed = useRef<WorkoutWrite | null>(null);
  // The write in progress, so only one goes to TrainGrid at a time.
  const running = useRef<Promise<unknown> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  // What was last seen, so only a real change is written (never a re-run of
  // the effect, which would overwrite the browser's newer copy with the page's).
  const seen = useRef(progress);
  // This screen's own id, for its draft. Not kept: a reload is a new screen,
  // which takes over the draft (restore).
  const screen = useRef<string | null>(null);
  const ownKey = useCallback(() => draftKey(sessionId, (screen.current ??= crypto.randomUUID())), [sessionId]);
  /** Writes this screen's draft, always naming its member. */
  const writeOwn = useCallback((value: WorkoutDraft) => writeDraft(ownKey(), { ...value, owner }), [ownKey, owner]);

  // While this screen is open, its draft is its own: no other screen takes it over.
  useEffect(() => {
    const closed = new AbortController();
    try {
      navigator.locks
        .request(ownKey(), { signal: closed.signal }, () => {
          if (closed.signal.aborted) return;
          return new Promise<void>((release) => closed.signal.addEventListener("abort", () => release()));
        })
        .catch(() => undefined);
    } catch {
      // Not supported: drafts are taken over as if every other screen were closed.
    }
    return () => closed.abort();
  }, [ownKey]);

  /** Keeps everything this screen has. */
  const keep = useCallback(
    (values: Progress, pending: boolean) => {
      const existing = readDraft(ownKey());
      writeOwn({
        ...existing,
        ...values,
        savedAt: Date.now(),
        base: base.current,
        pending,
        write: unconfirmed.current,
      });
    },
    [ownKey, writeOwn],
  );

  /**
   * Updates the draft, unless it is gone: another screen took it over (this
   * one was closed, or the workout was opened again), and bringing it back
   * would offer its changes twice. The next change made here keeps a new one.
   */
  const remember = useCallback(
    (patch: Partial<WorkoutDraft>) => {
      const existing = readDraft(ownKey());
      if (existing) writeOwn({ ...existing, ...patch });
    },
    [ownKey, writeOwn],
  );

  /** What is unconfirmed, always together with the values it was made from. */
  const rememberWrite = useCallback(
    () =>
      remember({
        ...latest.current,
        base: base.current,
        write: unconfirmed.current,
        pending: dirty.current || unconfirmed.current !== null,
      }),
    [remember],
  );

  const raise = useCallback((newer: ReadableWorkoutLog) => {
    window.clearTimeout(timer.current);
    blocked.current = newer;
    dirty.current = true;
    setConflict(newer);
    setState("conflict");
  }, []);

  /** The member changed something (or chose to send it again): a refused save may be sent. */
  const allowAgain = useCallback(() => {
    if (!rejected.current) return;
    rejected.current = null;
    setRejection(null);
  }, []);

  const exclusive = useCallback(async <T,>(task: () => Promise<T>): Promise<T> => {
    while (running.current) await running.current.catch(() => undefined);
    const current = task();
    running.current = current;
    try {
      return await current;
    } finally {
      running.current = null;
    }
  }, []);

  /**
   * Records what the reply to a write (or its loss) says. True: TrainGrid has
   * it. False: a conflict that is not one (the log already holds exactly what
   * this screen does), so the same intent can be sent again on the new
   * version. Null: not settled; `unconfirmed` and `blocked` say why.
   */
  const settle = useCallback(
    (write: WorkoutWrite, before: WorkoutWrite | null, result: WorkoutActionResult<string> | null): boolean | null => {
      if (result?.ok) {
        base.current = result.value;
        unconfirmed.current = null;
        if (!sameProgress(write.progress, latest.current)) dirty.current = true;
        rememberWrite();
        return true;
      }
      if (result?.reason === "conflict") {
        if (result.latest.status === "in_progress" && sameProgress(result.latest, latest.current)) {
          base.current = result.latest.updatedAt;
          unconfirmed.current = null;
          rememberWrite();
          return false;
        }
        raise(result.latest);
        return null;
      }
      const kind = saveFailure(result);
      if (kind === "unreadable") {
        window.clearTimeout(timer.current);
        stopped.current = true;
        setState("unreadable");
      }
      if (kind === "rejected") {
        window.clearTimeout(timer.current);
        // Not on TrainGrid: the draft keeps them as unsaved.
        dirty.current = true;
        rejected.current = result!.reason as SaveRejection;
        setRejection(rejected.current);
        setState("rejected");
      }
      // Refused outright: it did not reach the log, so nothing builds on it.
      if (kind !== "retry" && write !== before) {
        unconfirmed.current = before;
        rememberWrite();
      }
      return null;
    },
    [raise, rememberWrite],
  );

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    // A write in progress sends later changes when it ends (see the loop).
    if (running.current || blocked.current || stopped.current || rejected.current) return;
    await exclusive(async () => {
      while (dirty.current && !blocked.current && !stopped.current && !rejected.current) {
        const expected = base.current;
        if (expected === null) return;
        dirty.current = false;
        setState("saving");
        const before = unconfirmed.current;
        const write = nextWrite(before, { kind: "save", expected, progress: latest.current }, () => crypto.randomUUID());
        unconfirmed.current = write;
        // Kept before it is sent: a reload while it is on its way still knows it.
        rememberWrite();
        const check = { expectedUpdatedAt: write.expected, operation: write.id, after: write.after };
        const result = await saveWorkoutAction(sessionId, write.progress, check).catch(() => null);
        if (settle(write, before, result) !== null) {
          setState("saved");
          continue;
        }
        dirty.current = true;
        if (rejected.current) setState("rejected");
        else if (!blocked.current && !stopped.current) setState("offline");
        return;
      }
    });
  }, [sessionId, exclusive, rememberWrite, settle]);

  const { unit, entries, notes } = progress;
  useEffect(() => {
    latest.current = { unit, entries, notes };
    const previous = seen.current;
    seen.current = { unit, entries, notes };
    if (!enabled) return;
    if (previous.unit === unit && previous.entries === entries && previous.notes === notes) return;
    keep({ unit, entries, notes }, true);
    dirty.current = true;
    // Something new to send: what was refused may not be refused now.
    allowAgain();
    window.clearTimeout(timer.current);
    if (!blocked.current) timer.current = window.setTimeout(() => void flush(), 900);
  }, [enabled, unit, entries, notes, flush, keep, allowAgain]);

  useEffect(() => {
    if (!enabled) return;
    const onHidden = () => {
      if (document.visibilityState === "hidden") void flush();
    };
    const onOnline = () => void flush();
    // flush() sends nothing that was refused for good (rejected): only temporary failures are retried.
    const retry = window.setInterval(() => {
      if (dirty.current && !running.current && !rejected.current) void flush();
    }, 15_000);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("online", onOnline);
    window.addEventListener("pagehide", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onOnline);
      window.clearInterval(retry);
    };
  }, [enabled, flush]);

  /** Marks the current state as needing a save. */
  const markDirty = useCallback(() => {
    dirty.current = true;
    allowAgain();
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), 300);
  }, [allowAgain, flush]);

  /**
   * Takes over the draft this browser kept for the workout, if any, and
   * starts saving from it (restorePlan). When its values are to be shown
   * instead of the page's, `show` puts them on the screen and returns the same
   * objects it renders, so they are not mistaken for a new change: sending the
   * draft again must stay the same write. Drafts of screens still open are
   * left to them: they send their own changes, and sending them from here too
   * would make each other's writes conflicts.
   */
  const restore = useCallback(
    async (
      server: ReadableWorkoutLog,
      signal: AbortSignal,
      show: (draft: WorkoutDraft) => Progress,
    ): Promise<{ draft: WorkoutDraft; shown: Progress | null; saved: boolean } | null> => {
      let inUse = await draftsInUse();
      if (readDrafts(sessionId).some((draft) => draft.key !== ownKey() && inUse.has(draft.key) && !isSettled(draft, server))) {
        // Still open, or the screen this one replaces, not quite gone.
        await new Promise((resolve) => window.setTimeout(resolve, RELEASE_MS));
        inUse = await draftsInUse();
      }
      // Already changed here meanwhile: those changes stay, and the draft waits for the next time.
      if (signal.aborted || dirty.current || running.current || base.current !== server.updatedAt) return null;
      const drafts = readDrafts(sessionId).filter(({ key }) => key === ownKey() || !inUse.has(key));
      const picked = pickDraft(drafts, server);
      if (!picked) return null;
      const { key, ...draft } = picked;
      // Another tab's unsaved changes stay where they are; saved copies go.
      for (const other of drafts) {
        if (other.key !== key && other.key !== ownKey() && isSettled(other, server)) removeDraft(other.key);
      }
      const plan = restorePlan(draft, server);
      if (key !== ownKey()) {
        // Taken over: kept under this screen's key before the other goes.
        writeOwn(draft);
        removeDraft(key);
      }
      if (plan === "ignore") {
        // The page's values at the page's version; the rest timer is still wanted while the workout runs.
        const { unit, entries, notes, updatedAt } = server;
        if (server.status === "completed") removeDraft(ownKey());
        else writeOwn({ ...draft, unit, entries, notes, savedAt: Date.now(), base: updatedAt, pending: false, write: null });
        return { draft, shown: null, saved: true };
      }
      // A draft from before versions builds on none: nothing is sent, and it asks
      // again after a reload, until the member chooses.
      base.current = draft.base ?? null;
      unconfirmed.current = draft.write ?? null;
      // Only Finish sends an unconfirmed finish again. The sets in it are on TrainGrid: nothing to save.
      if (plan === "resend" && draft.write?.kind === "finish" && sameProgress(draft, server)) {
        return { draft, shown: null, saved: true };
      }
      const shown = show(draft);
      seen.current = shown;
      latest.current = shown;
      keep(shown, plan !== "ahead");
      if (plan === "ask") raise(server);
      else if (plan === "resend") markDirty();
      return { draft, shown, saved: plan === "ahead" };
    },
    [keep, markDirty, ownKey, raise, sessionId, writeOwn],
  );

  /**
   * The screen now shows `values` from TrainGrid at `newVersion` (the workout
   * just started, or the member chose the other version). Nothing to save.
   * Pass the same objects the screen renders, so they are not mistaken for a
   * change.
   */
  const adopt = useCallback(
    (values: Progress, newVersion: string) => {
      window.clearTimeout(timer.current);
      seen.current = values;
      latest.current = values;
      base.current = newVersion;
      dirty.current = false;
      blocked.current = null;
      unconfirmed.current = null;
      setConflict(null);
      allowAgain();
      keep(values, false);
      setState("saved");
    },
    [allowAgain, keep],
  );

  /** The member keeps this screen's version: it replaces the other one. */
  const keepMine = useCallback(() => {
    const newer = blocked.current;
    if (!newer) return;
    base.current = newer.updatedAt;
    blocked.current = null;
    // Refused, with everything before it: the other version is now the base.
    unconfirmed.current = null;
    setConflict(null);
    dirty.current = true;
    keep(latest.current, true);
    void flush();
  }, [flush, keep]);

  /**
   * Finishes the workout, in turn with the saves and on the current version.
   * It sends the whole state, so pending changes go with it. Tapping Finish
   * again after a lost reply sends the same write, with its first finish time.
   */
  const finish = useCallback(
    async (finishedAt: string, name: string | undefined): Promise<WorkoutActionResult<ReadableWorkoutLog> | null> => {
      window.clearTimeout(timer.current);
      // The member asked: sent even if saving these values was refused (it says again if so).
      allowAgain();
      return exclusive(async () => {
        const wasDirty = dirty.current;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (blocked.current) return { ok: false, reason: "conflict", latest: blocked.current };
          if (stopped.current) return { ok: false, reason: "unreadable" };
          const expected = base.current;
          if (expected === null) return null;
          dirty.current = false;
          const before = unconfirmed.current;
          const intent = { kind: "finish" as const, expected, progress: latest.current, finishedAt, name };
          const write = nextWrite(before, intent, () => crypto.randomUUID());
          unconfirmed.current = write;
          keep(latest.current, true);
          const check = { expectedUpdatedAt: write.expected, operation: write.id, after: write.after };
          if (write.kind === "save") {
            // Too many unconfirmed writes to list another: settle this one, then finish.
            const saved = await saveWorkoutAction(sessionId, write.progress, check).catch(() => null);
            if (settle(write, before, saved) !== null) continue;
            dirty.current = true;
            return saved?.ok ? null : saved;
          }
          const result = await finishWorkoutAction(
            sessionId, write.progress, write.finishedAt ?? finishedAt, check, write.name,
          ).catch(() => null);
          const settled = settle(write, before, result?.ok ? { ok: true, value: result.value.updatedAt } : result);
          if (settled) {
            // Anything changed while it was on its way is saved next; otherwise nothing is left to keep.
            if (dirty.current) timer.current = window.setTimeout(() => void flush(), 900);
            else removeDraft(ownKey());
            return result;
          }
          if (settled === null) {
            dirty.current ||= wasDirty;
            return result;
          }
        }
        dirty.current ||= wasDirty;
        return null;
      });
    },
    [allowAgain, exclusive, flush, keep, ownKey, sessionId, settle],
  );

  /** Keeps the rest timer with the draft, so a reload or a locked screen keeps it. */
  const rememberRest = useCallback(
    (endsAt: number | null, total: number | null) => remember({ restEndsAt: endsAt, restTotal: total }),
    [remember],
  );

  /** True while a change has not reached TrainGrid yet. */
  const hasUnsaved = useCallback(
    () => dirty.current || running.current !== null || blocked.current !== null || unconfirmed.current !== null,
    [],
  );

  return { state, conflict, rejection, flush, restore, adopt, keepMine, finish, rememberRest, hasUnsaved };
}

type WakeLockSentinelLike = { release: () => Promise<void> };

/** Keeps the screen on while `active`, re-acquiring it when the page is shown again. */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;
    let sentinel: WakeLockSentinelLike | null = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        const lock = await nav.wakeLock!.request("screen");
        if (cancelled) void lock.release();
        else sentinel = lock;
      } catch {
        // Battery saver or an unsupported browser: the screen may dim.
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    void acquire();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      void sentinel?.release().catch(() => undefined);
    };
  }, [active]);
}

/** The current time, ticking every `ms` while `active`. Null until mounted (no hydration mismatch). */
export function useNow(active: boolean, ms = 1000): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, ms);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [active, ms]);
  return now;
}

/** A light tap on phones that support vibration. */
export function haptic(pattern: number | number[] = 12) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Not supported.
  }
}

/**
 * A short two-note chime for the end of a rest. The audio context has to be
 * created during a tap (browser autoplay rules), so `prime()` is called when
 * a set is logged and `chime()` later when the timer runs out.
 */
export function useChime() {
  const context = useRef<AudioContext | null>(null);

  const prime = useCallback(() => {
    try {
      if (!context.current) {
        const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) return;
        context.current = new Ctor();
      }
      if (context.current.state === "suspended") void context.current.resume();
    } catch {
      context.current = null;
    }
  }, []);

  const chime = useCallback(() => {
    const ctx = context.current;
    if (!ctx) return;
    try {
      const start = ctx.currentTime + 0.02;
      [880, 1175].forEach((frequency, index) => {
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency;
        const at = start + index * 0.18;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.25, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
        oscillator.connect(gain).connect(ctx.destination);
        oscillator.start(at);
        oscillator.stop(at + 0.32);
      });
    } catch {
      // No sound; the vibration and the screen still say it.
    }
  }, []);

  useEffect(() => () => void context.current?.close().catch(() => undefined), []);

  return { prime, chime };
}
