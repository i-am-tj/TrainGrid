import type { ReactNode } from "react";
import Link from "next/link";
import { BrandLogo } from "@/components/BrandLogo";
import { btnPrimary } from "@/lib/ui";

export type LoginViewer =
  | { status: "anonymous" }
  | { status: "not_member" }
  /** Signed in, but membership could not be checked just now (REC-05). */
  | { status: "unavailable" }
  | { status: "member"; email: string | null; displayName: string | null };
export type LoginViewProps = {
  configured: boolean;
  viewer: LoginViewer;
  error: string | null;
  /** Forms are supplied by the server page; no auth actions live in this view. */
  providerForms: ReactNode;
  /** "Request an invite" (a dialog), supplied by the server page; absent when sign-in is unavailable. */
  requestInvite?: ReactNode;
};

export function LoginView({
  configured,
  viewer,
  error,
  providerForms,
  requestInvite,
}: LoginViewProps) {
  return (
    <div className="mx-auto max-w-5xl px-3 py-8 sm:px-6 sm:py-14 lg:py-20">
      <div className="ui-panel grid overflow-hidden md:grid-cols-[1fr_1fr]">
        <section
          className="min-w-0 p-6 sm:p-10 lg:p-12"
          aria-labelledby="login-title"
        >
          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            <BrandLogo className="size-7" />
            TrainGrid
            <span className="ml-1 rounded-md border border-line px-1.5 text-[11px] font-normal text-stone-600">
              Early access
            </span>
          </div>
          <p className="ui-eyebrow mt-10">Your week starts here</p>
          <h1
            id="login-title"
            className="mt-4 text-3xl font-semibold leading-tight tracking-tight [overflow-wrap:anywhere] sm:text-4xl"
          >
            Welcome to TrainGrid
          </h1>
          <p className="mt-4 text-sm leading-7 text-stone-600">
            A little structure for the training ahead. Sign in to find your
            routines and make room for the work.
          </p>
          {error && (
            <p
              role="alert"
              className="mt-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm leading-6 text-red-900"
            >
              {error}
            </p>
          )}
          <div className="mt-7">
            {!configured ? (
              <div className="rounded-lg border border-line bg-background p-4">
                <p className="text-sm font-medium">
                  Sign-in is not available on this deployment.
                </p>
                <p className="mt-2 text-sm leading-6 text-stone-600">
                  Please try again later.
                </p>
              </div>
            ) : viewer.status === "unavailable" ? (
              <div className="rounded-lg border border-line bg-background p-4" data-testid="membership-unavailable">
                <p className="text-sm font-medium">Can’t reach TrainGrid right now.</p>
                <p className="mt-2 text-sm leading-6 text-stone-600">
                  We couldn’t check your account just now. Nothing about your
                  access has changed. Try again in a moment.
                </p>
                <Link href="/home" className={`${btnPrimary} mt-4`}>
                  Try again
                </Link>
              </div>
            ) : viewer.status === "not_member" ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
                <p className="text-sm leading-6 text-amber-900">
                  TrainGrid is currently invite-only. Ask the person who invited
                  you to verify the email used for your account.
                </p>
                <p className="mt-3 text-sm leading-6 text-stone-600">
                  Use Sign out at the top of the page to try a different
                  account.
                </p>
                {requestInvite ? (
                  <div className="mt-3 text-sm leading-6 text-stone-600">
                    Not invited yet? {requestInvite}
                  </div>
                ) : null}
              </div>
            ) : viewer.status === "member" ? (
              <div>
                <p className="text-sm leading-6 text-stone-700">
                  Signed in as{" "}
                  <span className="font-medium [overflow-wrap:anywhere]">
                    {viewer.email ?? viewer.displayName}
                  </span>
                </p>
                <Link href="/week/current" className={`${btnPrimary} mt-5`}>
                  Go to the planner
                </Link>
              </div>
            ) : (
              <>
                <div className="space-y-3">{providerForms}</div>
                {requestInvite ? (
                  <div className="mt-5 text-center text-sm leading-6 text-stone-600" data-testid="request-invite-line">
                    No invitation yet? {requestInvite}
                  </div>
                ) : null}
              </>
            )}
          </div>
          <div className="mt-8 border-t border-line pt-5">
            <p className="text-xs font-semibold text-stone-700">
              Invite-only access
            </p>
            <p className="mt-2 text-xs leading-6 text-stone-600">
              Use the Google or GitHub account with the email address you were
              invited with. There’s no separate TrainGrid password.
            </p>
            <p className="mt-3 text-xs leading-6 text-stone-600">
              By continuing, you agree to the{" "}
              <Link href="/terms" className="underline-reveal-parent rounded-sm text-accent">
                <span className="underline-reveal">Terms</span>
              </Link>{" "}
              and acknowledge the{" "}
              <Link href="/privacy" className="underline-reveal-parent rounded-sm text-accent">
                <span className="underline-reveal">Privacy notice</span>
              </Link>
              .
            </p>
          </div>
        </section>
        <aside
          className="login-art hidden min-w-0 flex-col justify-between border-l border-line bg-background p-10 md:flex lg:p-12"
          aria-label="A simple training rhythm"
        >
          <p className="ui-eyebrow">A clear plan. Space to train.</p>
          <div className="py-10">
            <div aria-hidden="true" className="login-week-mark">
              {["M", "T", "W", "T", "F", "S", "S"].map((day, i) => (
                <span key={i} className={i === 2 ? "login-week-active" : ""}>
                  {day}
                  <i />
                </span>
              ))}
            </div>
            <p className="mt-8 text-4xl font-semibold leading-[1.12] tracking-tight">
              Plan the week.
              <br />
              <span className="text-accent">Train with it.</span>
            </p>
            <p className="mt-5 text-sm leading-7 text-stone-600">
              Your calendar and your routines, then each session on your
              phone: every set logged, rest timed, last time in view.
            </p>
          </div>
          <ol className="space-y-4 text-sm">
            {[
              "Browse routines",
              "Plan your week",
              "Train it, set by set",
            ].map((step, i) => (
              <li
                key={step}
                className="flex items-center gap-4 border-t border-line pt-4"
              >
                <span className="font-mono text-xs text-accent">0{i + 1}</span>
                {step}
              </li>
            ))}
          </ol>
        </aside>
      </div>
    </div>
  );
}
