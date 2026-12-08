import { describe, expect, it, vi } from 'vitest';
import type { AIProvider } from '../../src/ai/provider.js';
import type { GitHubClient } from '../../src/github/client.js';
import { runReviewOrchestrator } from '../../src/review/orchestrator.js';
import { serializeReviewState } from '../../src/state/store.js';
import type { ActionInputs, PullRequestFile, ReviewState } from '../../src/types.js';

const inputs: ActionInputs = {
  githubToken: 'tok',
  model: 'opencode-go/test',
  reviewConfig: '.code-review/config.json',
};

function makeMockGitHub(overrides: Partial<GitHubClient> = {}): GitHubClient {
  const sampleFile: PullRequestFile = {
    filename: 'src/app.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
  };

  return {
    getPullRequest: vi.fn().mockResolvedValue({
      number: 1,
      title: 'Test PR',
      body: '',
      author: 'dev',
      baseRef: 'main',
      baseSha: 'base-1',
      headRef: 'feat',
      headSha: 'head-1',
      isFork: false,
    }),
    listPullRequestFiles: vi.fn().mockResolvedValue([sampleFile]),
    compareCommits: vi.fn().mockResolvedValue({ files: [], fallbackToFull: false }),
    getFileContentAtRef: vi.fn().mockResolvedValue(null),
    listReviewComments: vi.fn().mockResolvedValue([]),
    listReviews: vi.fn().mockResolvedValue([]),
    listIssueComments: vi.fn().mockResolvedValue([]),
    createPullRequestReview: vi.fn().mockResolvedValue({ id: 101 }),
    listCommentsForReview: vi.fn().mockResolvedValue([]),
    createIssueComment: vi.fn().mockResolvedValue({ id: 202 }),
    updateIssueComment: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('orchestrator', () => {
  it('completes first PR review and publishes inline + summary comments', async () => {
    const github = makeMockGitHub();
    const aiProvider: AIProvider = {
      generateReview: vi.fn().mockResolvedValue({
        rawText: '{}',
        parsed: {
          summary: 'Um problema encontrado.',
          newFindings: [
            {
              severity: 'medium',
              category: 'bugs',
              file: 'src/app.ts',
              line: 2,
              symbolOrAnchor: 'b',
              title: 'Variavel nao usada',
              description: 'b nao e usada.',
            },
          ],
          revalidations: [],
        },
      }),
    };

    const res = await runReviewOrchestrator({ github, aiProvider, inputs, prNumber: 1 });
    expect(res.status).toBe('completed');
    expect(res.findingsCount).toBe(1);
    expect(github.createPullRequestReview).toHaveBeenCalledTimes(1);
    expect(github.createIssueComment).toHaveBeenCalledTimes(1);
  });

  it('skips AI call when delta only touches excluded files', async () => {
    const prevState: ReviewState = {
      schemaVersion: 1,
      lastReviewedHeadSha: 'head-0',
      lastProcessedAt: '2026-12-06T18:00:00Z',
      findings: [],
      processedDiscussions: [],
    };
    const github = makeMockGitHub({
      listIssueComments: vi.fn().mockResolvedValue([
        {
          id: 50,
          body: `Summary\n${serializeReviewState(prevState)}`,
          author: 'bot',
          updatedAt: '2026-12-06T18:00:00Z',
        },
      ]),
      compareCommits: vi.fn().mockResolvedValue({
        fallbackToFull: false,
        files: [
          {
            filename: 'package-lock.json',
            status: 'modified',
            additions: 5,
            deletions: 5,
            changes: 10,
            patch: '@@ -1,1 +1,1 @@\n-a\n+b',
          },
        ],
      }),
    });

    const generateReview = vi.fn();
    const res = await runReviewOrchestrator({
      github,
      aiProvider: { generateReview },
      inputs,
      prNumber: 1,
    });

    expect(res.status).toBe('skipped_no_changes');
    expect(generateReview).not.toHaveBeenCalled();
  });

  it('aborts publishing cleanly if head.sha moves mid-run (Stale HEAD Guard)', async () => {
    const getPullRequest = vi
      .fn()
      .mockResolvedValueOnce({
        number: 1,
        title: 'Test PR',
        body: '',
        author: 'dev',
        baseRef: 'main',
        baseSha: 'base-1',
        headRef: 'feat',
        headSha: 'head-1',
        isFork: false,
      })
      .mockResolvedValueOnce({
        number: 1,
        title: 'Test PR',
        body: '',
        author: 'dev',
        baseRef: 'main',
        baseSha: 'base-1',
        headRef: 'feat',
        headSha: 'head-2-moved',
        isFork: false,
      });

    const github = makeMockGitHub({ getPullRequest });
    const aiProvider: AIProvider = {
      generateReview: vi.fn().mockResolvedValue({
        rawText: '{}',
        parsed: { summary: 'Ok', newFindings: [], revalidations: [] },
      }),
    };

    const res = await runReviewOrchestrator({ github, aiProvider, inputs, prNumber: 1 });
    expect(res.status).toBe('aborted_stale_head');
    expect(github.createIssueComment).not.toHaveBeenCalled();
  });
});
