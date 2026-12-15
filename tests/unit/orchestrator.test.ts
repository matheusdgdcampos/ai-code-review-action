import { describe, expect, it, vi } from 'vitest';
import type { AIProvider } from '../../src/ai/provider.js';
import type { GitHubClient } from '../../src/github/client.js';
import { PipelineStageError } from '../../src/logging/safe-error.js';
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

  it('fails job on skipped_no_changes when persisted open findings meet fail-on threshold', async () => {
    const prevState: ReviewState = {
      schemaVersion: 1,
      lastReviewedHeadSha: 'head-1',
      lastProcessedAt: '2026-12-06T18:00:00Z',
      findings: [
        {
          id: 'finding-001',
          fingerprint: 'fp-1',
          status: 'open',
          severity: 'high',
          category: 'security',
          file: 'src/app.ts',
          line: 2,
          title: 'Open high finding',
          firstSeenHeadSha: 'head-1',
          lastSeenHeadSha: 'head-1',
        },
      ],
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
    });
    const generateReview = vi.fn();

    const res = await runReviewOrchestrator({
      github,
      aiProvider: { generateReview },
      inputs: { ...inputs, failOn: 'high' },
      prNumber: 1,
    });

    expect(res.status).toBe('skipped_no_changes');
    expect(res.openFindingsCount).toBe(1);
    expect(res.shouldFailJob).toBe(true);
    expect(generateReview).not.toHaveBeenCalled();
  });

  it('does not fail job on skipped_no_changes when open findings are below fail-on or non-open', async () => {
    const prevState: ReviewState = {
      schemaVersion: 1,
      lastReviewedHeadSha: 'head-1',
      lastProcessedAt: '2026-12-06T18:00:00Z',
      findings: [
        {
          id: 'finding-001',
          fingerprint: 'fp-1',
          status: 'open',
          severity: 'medium',
          category: 'bugs',
          file: 'src/app.ts',
          line: 2,
          title: 'Medium open',
          firstSeenHeadSha: 'head-1',
          lastSeenHeadSha: 'head-1',
        },
        {
          id: 'finding-002',
          fingerprint: 'fp-2',
          status: 'fixed',
          severity: 'critical',
          category: 'security',
          file: 'src/app.ts',
          line: 3,
          title: 'Fixed critical',
          firstSeenHeadSha: 'head-1',
          lastSeenHeadSha: 'head-1',
        },
      ],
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
    });

    const res = await runReviewOrchestrator({
      github,
      aiProvider: { generateReview: vi.fn() },
      inputs: { ...inputs, failOn: 'high' },
      prNumber: 1,
    });

    expect(res.status).toBe('skipped_no_changes');
    expect(res.openFindingsCount).toBe(1);
    expect(res.shouldFailJob).toBe(false);
  });

  it('skips starting AI review when new PR has fewer reviewable files than limits.minFiles', async () => {
    const github = makeMockGitHub({
      getFileContentAtRef: vi.fn().mockImplementation(async (path: string) => {
        if (path === '.code-review/config.json') {
          return JSON.stringify({ limits: { minFiles: 2 } });
        }
        return null;
      }),
      listPullRequestFiles: vi.fn().mockResolvedValue([
        {
          filename: 'src/app.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
        },
        {
          filename: 'package-lock.json',
          status: 'modified',
          additions: 5,
          deletions: 5,
          changes: 10,
          patch: '@@ -1,1 +1,1 @@\n-a\n+b',
        },
        {
          filename: 'src/old.ts',
          status: 'removed',
          additions: 0,
          deletions: 10,
          changes: 10,
        },
      ]),
    });
    const generateReview = vi.fn();

    const res = await runReviewOrchestrator({
      github,
      aiProvider: { generateReview },
      inputs,
      prNumber: 1,
    });

    expect(res.status).toBe('skipped');
    expect(res.findingsCount).toBe(0);
    expect(res.openFindingsCount).toBe(0);
    expect(res.shouldFailJob).toBe(false);
    expect(generateReview).not.toHaveBeenCalled();
    expect(github.createIssueComment).not.toHaveBeenCalled();
  });

  it('starts AI review when new PR meets exact limits.minFiles', async () => {
    const github = makeMockGitHub({
      getFileContentAtRef: vi.fn().mockImplementation(async (path: string) => {
        if (path === '.code-review/config.json') {
          return JSON.stringify({ limits: { minFiles: 1 } });
        }
        return null;
      }),
    });
    const aiProvider: AIProvider = {
      generateReview: vi.fn().mockResolvedValue({
        rawText: '{}',
        parsed: { summary: 'Ok', newFindings: [], revalidations: [] },
      }),
    };

    const res = await runReviewOrchestrator({ github, aiProvider, inputs, prNumber: 1 });
    expect(res.status).toBe('completed');
    expect(aiProvider.generateReview).toHaveBeenCalledTimes(1);
  });

  it('does not skip already-started PRs (or corrupted state) when below limits.minFiles', async () => {
    const prevState: ReviewState = {
      schemaVersion: 1,
      lastReviewedHeadSha: 'head-0',
      lastProcessedAt: '2026-12-06T18:00:00Z',
      findings: [],
      processedDiscussions: [],
    };

    for (const commentBody of [
      `Summary\n${serializeReviewState(prevState)}`,
      '<!-- opencode-review-state:v1 {bad-json -->',
    ]) {
      const github = makeMockGitHub({
        getFileContentAtRef: vi.fn().mockImplementation(async (path: string) => {
          if (path === '.code-review/config.json') {
            return JSON.stringify({ limits: { minFiles: 5 } });
          }
          return null;
        }),
        listIssueComments: vi.fn().mockResolvedValue([
          {
            id: 50,
            body: commentBody,
            author: 'bot',
            updatedAt: '2026-12-06T18:00:00Z',
          },
        ]),
        compareCommits: vi.fn().mockResolvedValue({
          fallbackToFull: false,
          files: [
            {
              filename: 'src/app.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
            },
          ],
        }),
      });
      const aiProvider: AIProvider = {
        generateReview: vi.fn().mockResolvedValue({
          rawText: '{}',
          parsed: { summary: 'Ok', newFindings: [], revalidations: [] },
        }),
      };

      const res = await runReviewOrchestrator({ github, aiProvider, inputs, prNumber: 1 });
      expect(res.status).toBe('completed');
      expect(aiProvider.generateReview).toHaveBeenCalledTimes(1);
    }
  });

  it('emits [1/7]..[7/7] progress logs on happy path and wraps stage failures in PipelineStageError', async () => {
    const github = makeMockGitHub();
    const infoLogs: string[] = [];
    const aiProvider: AIProvider = {
      generateReview: vi.fn().mockResolvedValue({
        rawText: '{}',
        parsed: { summary: 'Ok', newFindings: [], revalidations: [] },
        usage: { totalTokens: 42 },
      }),
    };

    const res = await runReviewOrchestrator({
      github,
      aiProvider,
      inputs,
      prNumber: 1,
      logger: { info: (m) => infoLogs.push(m), warning: vi.fn() },
    });

    expect(res.status).toBe('completed');
    for (const step of ['[1/7]', '[2/7]', '[3/7]', '[4/7]', '[5/7]', '[6/7]', '[7/7]']) {
      expect(infoLogs.some((m) => m.startsWith(step))).toBe(true);
    }

    const failingAi: AIProvider = {
      generateReview: vi.fn().mockRejectedValue(new Error('boom')),
    };
    await expect(
      runReviewOrchestrator({ github, aiProvider: failingAi, inputs, prNumber: 1 }),
    ).rejects.toMatchObject({ name: 'PipelineStageError', stage: 'ai-inference' });

    const failingPublishGithub = makeMockGitHub({
      createIssueComment: vi.fn().mockRejectedValue(new Error('publish boom')),
    });
    await expect(
      runReviewOrchestrator({
        github: failingPublishGithub,
        aiProvider,
        inputs,
        prNumber: 1,
      }),
    ).rejects.toBeInstanceOf(PipelineStageError);
  });
});
