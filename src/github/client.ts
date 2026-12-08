import { getOctokit } from '@actions/github';
import type { PullRequestFile, PullRequestMetadata } from '../types.js';

export interface RawReviewComment {
  id: number;
  body: string;
  author: string;
  updatedAt: string;
  path?: string;
  line?: number;
  inReplyToId?: number;
}

export interface RawPullRequestReview {
  id: number;
  body: string;
  author: string;
  state: string;
  submittedAt: string;
}

export interface RawIssueComment {
  id: number;
  body: string;
  author: string;
  updatedAt: string;
}

export interface CompareCommitsResult {
  files: PullRequestFile[];
  fallbackToFull: boolean;
  reason?: string;
}

export interface InlineReviewCommentInput {
  path: string;
  line: number;
  side: 'RIGHT';
  body: string;
}

export interface GitHubClient {
  getPullRequest(prNumber: number): Promise<PullRequestMetadata>;
  listPullRequestFiles(prNumber: number): Promise<PullRequestFile[]>;
  compareCommits(baseSha: string, headSha: string): Promise<CompareCommitsResult>;
  getFileContentAtRef(path: string, ref: string): Promise<string | null>;
  listReviewComments(prNumber: number): Promise<RawReviewComment[]>;
  listReviews(prNumber: number): Promise<RawPullRequestReview[]>;
  listIssueComments(prNumber: number): Promise<RawIssueComment[]>;
  createPullRequestReview(
    prNumber: number,
    commitId: string,
    comments: InlineReviewCommentInput[],
  ): Promise<{ id: number }>;
  listCommentsForReview(
    prNumber: number,
    reviewId: number,
  ): Promise<Array<{ id: number; path: string; line?: number; body: string }>>;
  createIssueComment(prNumber: number, body: string): Promise<{ id: number }>;
  updateIssueComment(commentId: number, body: string): Promise<void>;
}

function getStatusCode(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

export class OctokitGitHubClient implements GitHubClient {
  private readonly octokit: ReturnType<typeof getOctokit>;

  constructor(
    token: string,
    private readonly owner: string,
    private readonly repo: string,
  ) {
    this.octokit = getOctokit(token);
  }

  async getPullRequest(prNumber: number): Promise<PullRequestMetadata> {
    const { data } = await this.octokit.rest.pulls.get({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
    });

    const isFork =
      data.head.repo?.fork === true || data.head.repo?.full_name !== data.base.repo.full_name;

    return {
      number: data.number,
      title: data.title,
      body: data.body ?? '',
      author: data.user?.login ?? 'unknown',
      baseRef: data.base.ref,
      baseSha: data.base.sha,
      headRef: data.head.ref,
      headSha: data.head.sha,
      isFork,
    };
  }

  async listPullRequestFiles(prNumber: number): Promise<PullRequestFile[]> {
    const files = (await this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      per_page: 100,
    })) as Array<{
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      changes: number;
      patch?: string;
      previous_filename?: string;
    }>;

    return files.map((f) => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      changes: f.changes,
      patch: f.patch,
      previousFilename: f.previous_filename,
    }));
  }

  async compareCommits(baseSha: string, headSha: string): Promise<CompareCommitsResult> {
    try {
      const { data } = await this.octokit.rest.repos.compareCommitsWithBasehead({
        owner: this.owner,
        repo: this.repo,
        basehead: `${baseSha}...${headSha}`,
        per_page: 100,
      });

      if (data.status === 'diverged' || data.status === 'behind') {
        return {
          files: [],
          fallbackToFull: true,
          reason: `Commit comparison status is '${data.status}' (likely force-push or rebase).`,
        };
      }

      const rawFiles = (data.files ?? []) as Array<{
        filename: string;
        status: string;
        additions: number;
        deletions: number;
        changes: number;
        patch?: string;
        previous_filename?: string;
      }>;
      const files: PullRequestFile[] = rawFiles.map((f) => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
        patch: f.patch,
        previousFilename: f.previous_filename,
      }));

      return { files, fallbackToFull: false };
    } catch (err) {
      const status = getStatusCode(err);
      if (status === 404 || status === 422) {
        return {
          files: [],
          fallbackToFull: true,
          reason: `Commit comparison returned HTTP ${status}; falling back to full PR diff.`,
        };
      }
      throw err;
    }
  }

  async getFileContentAtRef(path: string, ref: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.rest.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path,
        ref,
      });

      if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) {
        return null;
      }

      return Buffer.from(data.content, 'base64').toString('utf8');
    } catch (err) {
      if (getStatusCode(err) === 404) {
        return null;
      }
      throw err;
    }
  }

  async listReviewComments(prNumber: number): Promise<RawReviewComment[]> {
    const comments = (await this.octokit.paginate(this.octokit.rest.pulls.listReviewComments, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      per_page: 100,
    })) as Array<{
      id: number;
      body: string;
      user?: { login?: string } | null;
      updated_at: string;
      path: string;
      line?: number | null;
      original_line?: number | null;
      in_reply_to_id?: number;
    }>;

    return comments.map((c) => ({
      id: c.id,
      body: c.body,
      author: c.user?.login ?? 'unknown',
      updatedAt: c.updated_at,
      path: c.path,
      line: c.line ?? c.original_line ?? undefined,
      inReplyToId: c.in_reply_to_id,
    }));
  }

  async listReviews(prNumber: number): Promise<RawPullRequestReview[]> {
    const reviews = (await this.octokit.paginate(this.octokit.rest.pulls.listReviews, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      per_page: 100,
    })) as Array<{
      id: number;
      body?: string | null;
      user?: { login?: string } | null;
      state: string;
      submitted_at?: string | null;
    }>;

    return reviews.map((r) => ({
      id: r.id,
      body: r.body ?? '',
      author: r.user?.login ?? 'unknown',
      state: r.state,
      submittedAt: r.submitted_at ?? '',
    }));
  }

  async listIssueComments(prNumber: number): Promise<RawIssueComment[]> {
    const comments = (await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      owner: this.owner,
      repo: this.repo,
      issue_number: prNumber,
      per_page: 100,
    })) as Array<{
      id: number;
      body?: string | null;
      user?: { login?: string } | null;
      updated_at: string;
    }>;

    return comments.map((c) => ({
      id: c.id,
      body: c.body ?? '',
      author: c.user?.login ?? 'unknown',
      updatedAt: c.updated_at,
    }));
  }

  async createPullRequestReview(
    prNumber: number,
    commitId: string,
    comments: InlineReviewCommentInput[],
  ): Promise<{ id: number }> {
    const { data } = await this.octokit.rest.pulls.createReview({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      commit_id: commitId,
      event: 'COMMENT',
      comments,
    });
    return { id: data.id };
  }

  async listCommentsForReview(
    prNumber: number,
    reviewId: number,
  ): Promise<Array<{ id: number; path: string; line?: number; body: string }>> {
    const comments = (await this.octokit.paginate(this.octokit.rest.pulls.listCommentsForReview, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      review_id: reviewId,
      per_page: 100,
    })) as Array<{
      id: number;
      path: string;
      line?: number | null;
      original_line?: number | null;
      body: string;
    }>;

    return comments.map((c) => ({
      id: c.id,
      path: c.path,
      line: c.line ?? c.original_line ?? undefined,
      body: c.body,
    }));
  }

  async createIssueComment(prNumber: number, body: string): Promise<{ id: number }> {
    const { data } = await this.octokit.rest.issues.createComment({
      owner: this.owner,
      repo: this.repo,
      issue_number: prNumber,
      body,
    });
    return { id: data.id };
  }

  async updateIssueComment(commentId: number, body: string): Promise<void> {
    await this.octokit.rest.issues.updateComment({
      owner: this.owner,
      repo: this.repo,
      comment_id: commentId,
      body,
    });
  }
}
