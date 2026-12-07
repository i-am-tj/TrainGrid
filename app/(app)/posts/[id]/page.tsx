import Link from "next/link";
import { notFound } from "next/navigation";
import { Comments } from "@/components/social/Comments";
import { PostCard } from "@/components/social/PostCard";
import { Notice } from "@/components/social/parts";
import { decodeCursor } from "@/lib/data/cursor";
import { memberData } from "@/lib/data/server";
import { getOwnSocialProfile, getPost, listComments } from "@/lib/data/social";
import { socialMetadata } from "@/lib/social/metadata";
import { socialPage } from "@/components/social/SocialUnavailable";

export const metadata = socialMetadata("Post");

/**
 * One post with its likes and comments. The link is safe to pass around
 * between members: it carries a post id, never a session id, and the
 * database shows the post, its likes and its comments only to members who
 * may see the author's posts. Everyone else gets a plain 404.
 */
async function PostPageContent({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { db, userId } = await memberData();
  const { id } = await params;
  const query = await searchParams;
  const saved = query.saved === "1";
  // A page of earlier comments, when the member asked for one; otherwise the latest (REC-06).
  const before = typeof query.before === "string" ? query.before : undefined;
  const post = await getPost(db, id);
  if (!post) notFound();
  const [page, own] = await Promise.all([listComments(db, post.id, before), getOwnSocialProfile(db, userId)]);
  const earlier = decodeCursor(before) !== null;

  return (
    <div className="mx-auto w-[min(100%-1.5rem,44rem)] py-5 sm:py-10">
      <Link href="/feed" className="text-sm text-stone-600 hover:underline">
        ← Back to feed
      </Link>
      <h1 className="sr-only">Post by {post.author.displayName}</h1>
      <div className="mt-4 space-y-4">
        {saved ? <Notice>Saved.</Notice> : null}
        <PostCard
          post={post}
          isOwn={post.author.userId === userId}
          returnTo={`/people/${post.author.username}`}
          canReact={own !== null}
          showCommentsLink={false}
        />
        <Comments
          postId={post.id}
          comments={page.comments}
          total={post.commentCount}
          earlierHref={page.earlier ? `/posts/${post.id}?before=${encodeURIComponent(page.earlier)}#comments` : null}
          latestHref={earlier ? `/posts/${post.id}#comments` : null}
          viewerId={userId}
          postAuthorId={post.author.userId}
          canComment={own !== null}
        />
        <p className="text-center text-sm">
          <Link href={`/people/${post.author.username}`} className="text-accent underline underline-offset-4">
            More from @{post.author.username}
          </Link>
        </p>
      </div>
    </div>
  );
}

/** Shows the "not available yet" panel instead of failing if the social schema is missing. */
export default async function PostPage(props: Parameters<typeof PostPageContent>[0]) {
  return socialPage(() => PostPageContent(props));
}
