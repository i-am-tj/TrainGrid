import type { ReactNode } from "react";
import { textLink } from "@/lib/ui";

/**
 * Says that a stored workout record can't be read (REC-04), instead of
 * showing it as a workout with no sets or a session with nothing planned.
 * Nothing is changed by showing it: the record stays exactly as stored, and
 * the data download carries it as stored.
 *
 *   log   the sets logged in a workout
 *   plan  a session's planned exercises
 */
export function UnreadableNotice({
  kind,
  headingLevel = 2,
  children,
}: {
  kind: "log" | "plan";
  headingLevel?: 1 | 2;
  /** The member's choices for this record, below the explanation. */
  children?: ReactNode;
}) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  return (
    <section
      aria-labelledby={`unreadable-${kind}`}
      data-testid={`unreadable-${kind}`}
      className="mt-5 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-4 text-amber-950"
    >
      <Heading id={`unreadable-${kind}`} className="text-base font-semibold">
        {kind === "log" ? "Can’t read this workout’s sets" : "Can’t read this session’s exercises"}
      </Heading>
      <p className="mt-1 text-sm leading-6">
        {kind === "log"
          ? "They were saved in a form this version of TrainGrid can’t show, so they aren’t shown as an empty workout and nothing is saved over them."
          : "They were saved in a form this version of TrainGrid can’t show, so they aren’t shown as an empty session and can’t be edited here."}{" "}
        The record is kept exactly as stored, and it’s in{" "}
        <a href="/api/export" download className={`${textLink} text-amber-950`}>
          your data download
        </a>
        .
      </p>
      {children ? <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">{children}</div> : null}
    </section>
  );
}
