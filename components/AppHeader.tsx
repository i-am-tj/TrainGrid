import Link from "next/link";
import { Suspense } from "react";
import { PendingRequestsBadge } from "@/components/admin/PendingRequestsBadge";
import { FollowRequestsBadge } from "@/components/social/FollowRequestsBadge";
import { NavLink } from "@/components/ui/NavLink";
import { BrandLogo } from "@/components/BrandLogo";
import { MobileMenu } from "@/components/MobileMenu";
import { INFO_LINKS } from "@/components/marketing/PublicHeader";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ProfileLink } from "@/components/profile/ProfileLink";
import { initialsFor, profileName } from "@/lib/profile/model";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { FeedbackProvider, FeedbackTrigger } from "@/components/feedback/Feedback";
import { isAdminViewer, parseAdminUserIds } from "@/lib/admin/access";
import { getViewer } from "@/lib/auth/session";

export async function AppHeader() {
  const viewer = await getViewer();
  const isMember = viewer.status === "member";
  // Only decides whether to show a link. The admin page and its actions
  // check again themselves.
  const isAdmin = isAdminViewer(viewer, parseAdminUserIds(process.env.TRAINGRID_ADMIN_USER_IDS));

  // One list of entries, drawn inline from `sm` up and as a vertical menu on phones.
  const items: Array<{ key: string; render: (className: string) => React.ReactNode }> = [];
  if (isMember) {
    items.push(
      { key: "home", render: (c) => <NavLink href="/home" className={c}>Home</NavLink> },
      { key: "planner", render: (c) => <NavLink href="/week/current" className={c}>Planner</NavLink> },
      { key: "library", render: (c) => <NavLink href="/library" className={c}>Library</NavLink> },
      { key: "feed", render: (c) => <NavLink href="/feed" className={c}>Feed</NavLink> },
      {
        key: "people",
        render: (c) => {
          const id = `follow-requests-${c === desktopItem ? "inline" : "menu"}`;
          return (
            <NavLink href="/people" className={c} describedBy={id}>
              <span className="relative">
                People
                <Suspense fallback={<span id={id} className="sr-only" />}>
                  <FollowRequestsBadge descriptionId={id} />
                </Suspense>
              </span>
            </NavLink>
          );
        },
      },
    );
  }
  if (isAdmin) {
    items.push({
      key: "invitations",
      render: (c) => {
        // Desktop and phone menu each render the link; their ids must differ.
        const id = `pending-requests-${c === desktopItem ? "inline" : "menu"}`;
        return (
          <NavLink href="/admin/invitations" className={c} describedBy={id}>
            <span className="relative">
              Invitations
              <Suspense fallback={<span id={id} className="sr-only" />}>
                <PendingRequestsBadge descriptionId={id} />
              </Suspense>
            </span>
          </NavLink>
        );
      },
    });
  }
  if (isMember) {
    items.push({ key: "feedback", render: (c) => <FeedbackTrigger className={c} /> });
  }
  // Profile is the avatar from `sm` up; on phones it is an entry in the menu.
  const profile =
    viewer.status === "member"
      ? { name: profileName(viewer.displayName, viewer.email), initials: initialsFor(viewer.displayName, viewer.email) }
      : null;
  if (!isMember) {
    // Sign-in page and signed-in non-members: the same links as the public
    // header (members find them on their profile).
    for (const { name, href } of INFO_LINKS) {
      items.push({ key: href, render: (c) => <NavLink href={href} className={c}>{name}</NavLink> });
    }
  }
  if (viewer.status !== "anonymous") {
    const userId = viewer.userId;
    items.push({ key: "sign-out", render: (c) => <SignOutButton className={`${c} disabled:opacity-60`} userId={userId} /> });
  }

  const header = (
    <header className="relative z-30 border-b border-line bg-card">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
        <div className="flex items-center gap-2">
          {/* Members go to their home; everyone else to the public landing page. */}
          <Link
            href={isMember ? "/home" : "/"}
            className="inline-flex items-center gap-2 text-base font-semibold tracking-tight"
          >
            <BrandLogo className="h-6 w-6 rounded-[22%] dark:outline dark:outline-1 dark:outline-hairline" />
            TrainGrid
          </Link>
          {/* Plain text, outside the link: not interactive, read as "Early access". */}
          <span className="rounded-md border border-stone-300 px-1.5 text-[11px] font-medium leading-4 text-stone-600">
            Early access
          </span>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {items.length > 0 ? (
            <nav aria-label="Main" className="hidden min-w-0 flex-wrap items-center justify-end gap-x-2 text-sm sm:flex">
              {items.map((item) => (
                <div key={item.key}>{item.render(desktopItem)}</div>
              ))}
            </nav>
          ) : null}
          {/* On every page, signed in or not. */}
          <ThemeToggle />
          {profile ? <ProfileLink name={profile.name} initials={profile.initials} /> : null}
          {items.length > 0 ? (
            <MobileMenu>
              {items.map((item) => (
                <li key={item.key}>{item.render(mobileItem)}</li>
              ))}
              {profile ? (
                <li className="mt-1 border-t border-line pt-1">
                  <ProfileLink name={profile.name} initials={profile.initials} inline />
                </li>
              ) : null}
            </MobileMenu>
          ) : null}
        </div>
      </div>
    </header>
  );
  // Members get the Feedback dialog; its triggers sit in the header's menus.
  return isMember ? <FeedbackProvider>{header}</FeedbackProvider> : header;
}

const desktopItem = "rounded-md px-2 py-1 text-stone-700 hover:bg-stone-100";
const mobileItem =
  "block w-full rounded-md px-2 py-2.5 text-left text-sm text-stone-700 hover:bg-stone-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-900";
