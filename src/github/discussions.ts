import {
  INLINE_MARKER_PREFIX,
  STATE_MARKER_PREFIX,
  extractInlineFindingId,
} from '../state/store.js';
import type { HumanDiscussion } from '../types.js';
import type {
  GitHubClient,
  RawIssueComment,
  RawPullRequestReview,
  RawReviewComment,
} from './client.js';

export interface CollectedDiscussionsResult {
  discussions: HumanDiscussion[];
  existingSummaryComment: { id: number; body: string } | null;
  actionInlineComments: Array<{ id: number; body: string; path?: string; line?: number }>;
}

function isActionComment(body: string): boolean {
  return body.includes(STATE_MARKER_PREFIX) || body.includes(INLINE_MARKER_PREFIX);
}

function stripActionMarkers(body: string): string {
  return body
    .replace(/<!--\s*opencode-review-state:v1[\s\S]*?-->/g, '')
    .replace(/<!--\s*opencode-review-inline:[^>]*-->/g, '')
    .trim();
}

export function normalizeDiscussions(
  reviewComments: RawReviewComment[],
  reviews: RawPullRequestReview[],
  issueComments: RawIssueComment[],
): CollectedDiscussionsResult {
  let existingSummaryComment: { id: number; body: string } | null = null;
  const actionInlineComments: Array<{ id: number; body: string; path?: string; line?: number }> =
    [];
  const inlineCommentIdToFindingId = new Map<number, string>();

  // First pass on review comments: identify Action's own inline comments and map their finding IDs.
  for (const rc of reviewComments) {
    if (isActionComment(rc.body)) {
      actionInlineComments.push({
        id: rc.id,
        body: rc.body,
        path: rc.path,
        line: rc.line,
      });
      const findingId = extractInlineFindingId(rc.body);
      if (findingId) {
        inlineCommentIdToFindingId.set(rc.id, findingId);
      }
    }
  }

  const discussions: HumanDiscussion[] = [];

  for (const rc of reviewComments) {
    if (isActionComment(rc.body)) continue;
    const cleaned = stripActionMarkers(rc.body);
    if (!cleaned) continue;

    discussions.push({
      id: `rc:${rc.id}`,
      source: 'review_comment',
      author: rc.author,
      body: cleaned,
      updatedAt: rc.updatedAt,
      path: rc.path,
      line: rc.line,
      inReplyToId: rc.inReplyToId,
      linkedFindingId: rc.inReplyToId ? inlineCommentIdToFindingId.get(rc.inReplyToId) : undefined,
    });
  }

  for (const rev of reviews) {
    if (isActionComment(rev.body)) continue;
    const cleaned = stripActionMarkers(rev.body);
    if (!cleaned) continue;

    discussions.push({
      id: `rev:${rev.id}`,
      source: 'review',
      author: rev.author,
      body: cleaned,
      updatedAt: rev.submittedAt || String(rev.id),
      reviewState: rev.state,
    });
  }

  for (const ic of issueComments) {
    if (ic.body.includes(STATE_MARKER_PREFIX)) {
      existingSummaryComment = { id: ic.id, body: ic.body };
      continue;
    }
    if (isActionComment(ic.body)) continue;

    const cleaned = stripActionMarkers(ic.body);
    if (!cleaned) continue;

    discussions.push({
      id: `ic:${ic.id}`,
      source: 'issue_comment',
      author: ic.author,
      body: cleaned,
      updatedAt: ic.updatedAt,
    });
  }

  return {
    discussions,
    existingSummaryComment,
    actionInlineComments,
  };
}

export async function collectPullRequestDiscussions(
  github: Pick<GitHubClient, 'listReviewComments' | 'listReviews' | 'listIssueComments'>,
  prNumber: number,
): Promise<CollectedDiscussionsResult> {
  const [reviewComments, reviews, issueComments] = await Promise.all([
    github.listReviewComments(prNumber),
    github.listReviews(prNumber),
    github.listIssueComments(prNumber),
  ]);

  return normalizeDiscussions(reviewComments, reviews, issueComments);
}
