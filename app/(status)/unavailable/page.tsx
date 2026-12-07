import type { Metadata } from "next";
import Link from "next/link";
import { BrandLogo } from "@/components/BrandLogo";
import { safeNextPath } from "@/lib/auth/redirect";
import { btnPrimary } from "@/lib/ui";

export const metadata: Metadata = {
  title: "Can’t reach TrainGrid · TrainGrid",
  robots: { index: false },
};

/**
 * Where a signed-in visitor lands when TrainGrid could not check their
 * membership (requireMember, REC-05 / HLD_REVIEW F09): the database timed out
 * or could not be reached. Private pages stay closed, but this says what
 * happened, that it is temporary, and offers the same page again. It never
 * suggests that access was lost: that is the sign-in page's message for
 * members who really were removed.
 *
 * It reads nothing from the database, so it works during the outage itself.
 */
export default async function UnavailablePage({ searchParams }: PageProps<"/unavailable">) {
  const { next } = await searchParams;
  const retry = safeNextPath(Array.isArray(next) ? next[0] : next);
  return (
    <div className="mx-3 my-10 max-w-xl rounded-2xl border border-line bg-card px-5 py-10 text-center sm:mx-auto sm:my-16">
      <BrandLogo className="mx-auto size-10 rounded-[22%]" />
      <h1 className="mt-5 text-2xl font-semibold tracking-tight">Can’t reach TrainGrid right now</h1>
      <p role="status" className="mt-3 text-sm leading-7 text-stone-600">
        We couldn’t check your account just now, so this page can’t open yet. It’s a problem on our side and
        usually passes in a moment. Everything you saved is safe.
      </p>
      <Link href={retry} prefetch={false} className={`${btnPrimary} mt-6`}>
        Try again
      </Link>
    </div>
  );
}
