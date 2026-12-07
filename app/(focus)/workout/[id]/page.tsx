import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DiscardWorkoutButton } from "@/components/workout/DiscardWorkoutButton";
import { UnreadableNotice } from "@/components/workout/UnreadableNotice";
import { WorkoutPlayer } from "@/components/workout/WorkoutPlayer";
import { SESSION_TYPE_LABELS } from "@/lib/domain";
import { memberData } from "@/lib/data/server";
import { getSession } from "@/lib/data/sessions";
import { getWorkoutLog, recentPerformances } from "@/lib/data/workouts";
import { textLink } from "@/lib/ui";
import { datesOfWeek, formatLongDay } from "@/lib/week";
import { exerciseKey, planExercise, type PreviousPerformance } from "@/lib/workouts/model";

export const metadata: Metadata = {
  title: "Workout · TrainGrid",
  robots: { index: false, follow: false },
};

// Edge to edge on phones with a notch; the screen pads itself with the safe areas.
export const viewport: Viewport = { viewportFit: "cover" };

/**
 * The live workout for one of the member's sessions. Members only
 * (memberData); the session, its log and the member's history are all read
 * as the member under Row Level Security.
 *
 * A plan or a log TrainGrid can't read opens no workout (REC-04): the screen
 * would show it as empty and its first save would replace the stored record.
 */
export default async function WorkoutPage({ params }: PageProps<"/workout/[id]">) {
  const { db, userId } = await memberData();
  const { id } = await params;
  const session = await getSession(db, userId, id);
  if (!session) notFound();

  const [log, history] = await Promise.all([
    getWorkoutLog(db, userId, session.id),
    // "Last time" is a nicety: the workout still opens without it.
    recentPerformances(db, userId, session.id).catch(() => new Map<string, PreviousPerformance>()),
  ]);

  const quick = session.origin === "quick";
  const backHref = quick ? "/home" : `/session/${session.id}`;
  if (session.items === null || (log && log.entries === null)) {
    return (
      <div className="workout-body mx-auto max-w-xl px-4 py-10">
        <Link href={backHref} className="text-sm text-stone-600 hover:underline">
          ← {quick ? "Home" : "Back to session"}
        </Link>
        <p className="mt-4 text-sm text-stone-600">{session.name}</p>
        {log && log.entries === null ? (
          <UnreadableNotice kind="log" headingLevel={1}>
            <Link href={backHref} className={`${textLink} text-amber-950`}>
              Keep it as it is
            </Link>
            <DiscardWorkoutButton sessionId={session.id} name={session.name} quick={quick} variant="link" unreadable />
          </UnreadableNotice>
        ) : (
          <UnreadableNotice kind="plan" headingLevel={1} />
        )}
      </div>
    );
  }
  const readableLog = log && log.entries !== null ? { ...log, entries: log.entries } : null;

  const exercises = session.items.map((item) => planExercise(item, session.category));
  const previous: Record<string, PreviousPerformance> = {};
  for (const exercise of exercises) {
    const found = history.get(exerciseKey(exercise.name));
    if (found) previous[exercise.itemId] = found;
  }
  // A free-form workout's exercises are named as they are added, so it gets
  // "last time" by name instead.
  const freeForm = exercises.length === 0;
  const previousByName: Record<string, PreviousPerformance> = freeForm ? Object.fromEntries(history) : {};
  const date = datesOfWeek(session.weekId)[session.day - 1]!;

  return (
    <WorkoutPlayer
      session={{
        id: session.id,
        name: session.name,
        categoryLabel: SESSION_TYPE_LABELS[session.category],
        category: session.category,
        dateLabel: formatLongDay(date),
        // A discarded quick workout no longer exists, so its way out is Home.
        backHref,
        quick,
        freeForm,
        owner: userId,
      }}
      exercises={exercises}
      log={readableLog}
      previous={previous}
      previousByName={previousByName}
    />
  );
}
