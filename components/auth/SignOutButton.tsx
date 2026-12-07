"use client";

import { useRef, useState, type FormEvent } from "react";
import { createPortal, useFormStatus } from "react-dom";
import { LogoLoader } from "@/components/LogoLoader";
import { Modal } from "@/components/ui/Modal";
import { signOut } from "@/lib/auth/actions";
import { btnDanger, btnPrimary, btnSecondary } from "@/lib/ui";
import { DRAFT_PREFIX, browserStorage, listDrafts, removeDrafts, signOutPlan } from "@/lib/workouts/draft-retention";

function Submit({ className }: { className: string }) {
  const { pending } = useFormStatus();
  return (
    <>
      <button
        type="submit"
        disabled={pending}
        aria-busy={pending}
        className={className}
      >
        {pending ? "Signing you out..." : "Sign out"}
      </button>
      {pending &&
        createPortal(
          <div
            data-testid="signout-loader"
            className="fixed inset-0 z-50 flex items-center justify-center bg-background/90 backdrop-blur-[1px]"
          >
            <LogoLoader size="lg" label="Signing you out..." showLabel />
          </div>,
          document.body,
        )}
    </>
  );
}

/** How many workouts the drafts are for (a workout open in two tabs has two drafts). */
function workoutCount(keys: readonly string[]): number {
  return new Set(keys.map((key) => key.slice(DRAFT_PREFIX.length).split(":")[0])).size;
}

/**
 * Ends the session. Shows progress immediately so the click never feels ignored.
 *
 * Before it does, it tidies what workouts left on this browser (REC-09): drafts
 * TrainGrid already has are removed; if this member has sets TrainGrid doesn't
 * have yet, they choose to keep them here (sent next time that workout is
 * opened on this browser) or to discard them. Another member's drafts on a
 * shared browser are never touched (lib/workouts/draft-retention.ts).
 */
export function SignOutButton({ className, userId }: { className: string; userId: string }) {
  const form = useRef<HTMLFormElement>(null);
  // Set once the member has chosen: the next submit goes straight through.
  const decided = useRef(false);
  const [unsynced, setUnsynced] = useState<string[] | null>(null);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    if (decided.current) return;
    const storage = browserStorage();
    const plan = signOutPlan(listDrafts(storage), userId);
    removeDrafts(storage, plan.synced);
    if (plan.mine.length > 0) {
      event.preventDefault();
      setUnsynced(plan.mine);
    }
  }

  function signOutNow(discard: boolean) {
    if (discard && unsynced) removeDrafts(browserStorage(), unsynced);
    decided.current = true;
    setUnsynced(null);
    form.current?.requestSubmit();
  }

  const count = unsynced ? workoutCount(unsynced) : 0;

  return (
    <>
      <form ref={form} action={signOut} onSubmit={onSubmit}>
        <Submit className={className} />
      </form>
      <Modal
        open={unsynced !== null}
        onClose={() => setUnsynced(null)}
        title="Workout changes not saved yet"
        description={
          <>
            {count === 1 ? "1 workout has" : `${count} workouts have`} sets or notes that haven’t reached
            TrainGrid yet, kept only on this browser.
          </>
        }
        className="max-w-md"
      >
        <div className="space-y-3 text-sm leading-6 text-stone-700">
          <p>
            <span className="font-medium">Keep them</span> and they are sent the next time you open
            that workout on this browser. Until then they stay here, where anyone using this browser
            could find them.
          </p>
          <p>
            <span className="font-medium">Discard them</span> and they’re gone for good. What TrainGrid
            already saved is not affected.
          </p>
        </div>
        <div className="mt-5 flex flex-col gap-2">
          <button type="button" className={btnPrimary} onClick={() => signOutNow(false)}>
            Keep them on this browser and sign out
          </button>
          <button type="button" className={btnDanger} onClick={() => signOutNow(true)}>
            Discard them and sign out
          </button>
          <button type="button" className={btnSecondary} onClick={() => setUnsynced(null)}>
            Cancel
          </button>
        </div>
      </Modal>
    </>
  );
}
