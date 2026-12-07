import Link from "next/link";
import { timeAgo, type CommentView } from "@/lib/social/model";
import { CommentForm, DeleteComment } from "./CommentControls";
import { SocialAvatar } from "./SocialAvatar";

/**
 * A post's comments, newest first, under a box to add one, so a new comment
 * appears right below it. Each comment can be deleted by whoever wrote it,
 * and by the post's author. The database decides who may read, write and
 * delete; this only offers what it allows.
 *
 * `comments` is one page: the latest ones, or (with `latestHref`) a page of
 * older ones. The heading counts every comment the member can see, not the
 * page (REC-06, HLD_REVIEW F07). New comments are added from the latest page.
 */
export function Comments({
  postId,
  comments,
  total,
  olderHref,
  latestHref,
  viewerId,
  postAuthorId,
  canComment,
}: {
  postId: string;
  comments: CommentView[];
  /** Every comment on the post the member can see (the post's comment count). */
  total: number;
  /** The page of older comments, or null when this one ends with the first comment. */
  olderHref: string | null;
  /** Back to the newest comments, when this is a page of older ones. */
  latestHref: string | null;
  viewerId: string;
  postAuthorId: string;
  /** False for members without a social profile. */
  canComment: boolean;
}) {
  const now = new Date();
  return (
    <section id="comments" aria-labelledby="comments-title" className="ui-panel scroll-mt-20 p-4 sm:p-5">
      <h2 id="comments-title" className="text-base font-semibold tracking-tight">
        Comments <span className="font-normal text-stone-600">({total})</span>
      </h2>

      <div className="mt-3 border-b border-line pb-4">
        {latestHref ? (
          <p className="text-sm">
            <Link href={latestHref} className="text-accent underline underline-offset-4">
              Back to the newest comments
            </Link>
          </p>
        ) : canComment ? (
          <CommentForm postId={postId} />
        ) : (
          <p className="text-sm text-stone-600">
            <Link href={`/profile/social?next=${encodeURIComponent(`/posts/${postId}`)}`} className="text-accent underline underline-offset-4">
              Set up your social profile
            </Link>{" "}
            to comment.
          </p>
        )}
      </div>

      {comments.length === 0 ? (
        <p className="mt-4 text-sm text-stone-600">No comments yet. Say something encouraging.</p>
      ) : (
        <ol className="mt-4 space-y-4" aria-label="Comments, newest first">
          {comments.map((comment) => (
            <li key={comment.id} data-testid="comment" className="flex gap-3">
              <SocialAvatar
                displayName={comment.author.displayName}
                username={comment.author.username}
                avatarUrl={comment.author.avatarUrl}
                size="sm"
              />
              <div className="min-w-0 flex-1">
                <p className="text-sm">
                  <Link href={`/people/${comment.author.username}`} className="font-semibold hover:underline">
                    {comment.author.displayName}
                  </Link>{" "}
                  <span className="text-xs text-stone-600">
                    <time dateTime={comment.createdAt}>{timeAgo(comment.createdAt, now)}</time>
                  </span>
                </p>
                <p className="mt-0.5 whitespace-pre-line text-sm leading-6 [overflow-wrap:anywhere]">{comment.body}</p>
              </div>
              {comment.author.userId === viewerId || postAuthorId === viewerId ? (
                <DeleteComment id={comment.id} own={comment.author.userId === viewerId} />
              ) : null}
            </li>
          ))}
        </ol>
      )}

      {olderHref ? (
        <p className="mt-5 border-t border-line pt-4 text-sm">
          <Link href={olderHref} className="text-accent underline underline-offset-4">
            Show older comments
          </Link>
        </p>
      ) : null}
    </section>
  );
}
