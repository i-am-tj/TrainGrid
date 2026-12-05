import Link from "next/link";
import { notFound } from "next/navigation";
import { CustomizeForm } from "@/components/session/CustomizeForm";
import { UnreadableNotice } from "@/components/workout/UnreadableNotice";
import { memberData } from "@/lib/data/server";
import { getSession } from "@/lib/data/sessions";
import { pageMetadata } from "@/lib/page-metadata";
import { textLink } from "@/lib/ui";

export const metadata = pageMetadata("Edit exercises");

export default async function CustomizeSessionPage({ params }: { params: Promise<{ id: string }> }) {
  const { db, userId } = await memberData();
  const { id } = await params;
  const session = await getSession(db, userId, id);
  if (!session) notFound();

  return (
    <div className="workout-body mx-auto max-w-2xl px-3 py-7 sm:px-4 sm:py-10">
      <h1 className="text-3xl font-semibold leading-tight tracking-tight">Edit exercises</h1>
      <p className="mt-2 text-sm leading-7 text-stone-600">
        Changes the workout of this session only. Its routine and other sessions are not affected.
      </p>
      {session.items === null ? (
        // Saving the form would replace the stored exercises with whatever it showed (REC-04).
        <UnreadableNotice kind="plan">
          <Link href={`/session/${session.id}`} className={`${textLink} text-amber-950`}>
            Back to session
          </Link>
        </UnreadableNotice>
      ) : (
        <div className="mt-6">
          <CustomizeForm id={session.id} items={session.items} />
        </div>
      )}
    </div>
  );
}
