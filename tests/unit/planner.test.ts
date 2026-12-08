import { describe, expect, it } from 'vitest';
import { planIncrementalReview } from '../../src/review/planner.js';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_EXCLUDES,
  DEFAULT_SEVERITIES,
  type HumanDiscussion,
  type PullRequestFile,
  type ResolvedConfig,
  type ReviewState,
} from '../../src/types.js';

const baseConfig: ResolvedConfig = {
  enabled: true,
  language: 'pt-BR',
  model: 'opencode-go/test-model',
  reviewConfigPath: '.code-review/config.json',
  review: {
    profile: 'default',
    categories: DEFAULT_CATEGORIES,
    severities: DEFAULT_SEVERITIES,
    maxFindings: 30,
    failOn: 'critical',
    commentInline: true,
    includeSuggestions: true,
  },
  limits: {
    maxFiles: 40,
    maxDiffChars: 80000,
    contextSnippetLines: 20,
  },
  exclude: DEFAULT_EXCLUDES,
};

const prFiles: PullRequestFile[] = [
  {
    filename: 'src/a.ts',
    status: 'modified',
    additions: 2,
    deletions: 0,
    changes: 2,
    patch: '@@ -1,1 +1,3 @@\n line1\n+line2\n+line3',
  },
  {
    filename: 'src/b.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: '@@ -1,1 +1,2 @@\n line1\n+line2',
  },
];

describe('incremental planner', () => {
  it('plans full PR review on first run', () => {
    const plan = planIncrementalReview({
      previousState: null,
      currentHeadSha: 'sha-1',
      allPrFiles: prFiles,
      deltaFiles: null,
      discussions: [],
      forceFullReview: false,
      config: baseConfig,
    });

    expect(plan.shouldCallAI).toBe(true);
    expect(plan.isFullReview).toBe(true);
    expect(plan.filesToReview.map((f) => f.filename)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('short-circuits with 0 AI calls when delta only touches excluded files', () => {
    const previousState: ReviewState = {
      schemaVersion: 1,
      lastReviewedHeadSha: 'sha-1',
      lastProcessedAt: '2026-12-06T18:00:00Z',
      findings: [],
      processedDiscussions: [],
    };

    const deltaFiles: PullRequestFile[] = [
      {
        filename: 'package-lock.json',
        status: 'modified',
        additions: 10,
        deletions: 5,
        changes: 15,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
      },
    ];

    const plan = planIncrementalReview({
      previousState,
      currentHeadSha: 'sha-2',
      allPrFiles: prFiles,
      deltaFiles,
      discussions: [],
      forceFullReview: false,
      config: baseConfig,
    });

    expect(plan.shouldCallAI).toBe(false);
    expect(plan.filesToReview).toHaveLength(0);
  });

  it('triggers revalidation when a human replies to an open finding on an unchanged file', () => {
    const previousState: ReviewState = {
      schemaVersion: 1,
      lastReviewedHeadSha: 'sha-1',
      lastProcessedAt: '2026-12-06T18:00:00Z',
      findings: [
        {
          id: 'finding-001',
          fingerprint: 'sha256:abc',
          status: 'open',
          severity: 'high',
          category: 'security',
          file: 'src/b.ts',
          line: 2,
          title: 'Issue in b.ts',
          firstSeenHeadSha: 'sha-1',
          lastSeenHeadSha: 'sha-1',
        },
      ],
      processedDiscussions: [],
    };

    const discussions: HumanDiscussion[] = [
      {
        id: 'rc:100',
        source: 'review_comment',
        author: 'alice',
        body: 'This is protected by middleware upstream.',
        updatedAt: '2026-12-06T18:05:00Z',
        path: 'src/b.ts',
        line: 2,
        linkedFindingId: 'finding-001',
      },
    ];

    const plan = planIncrementalReview({
      previousState,
      currentHeadSha: 'sha-2',
      allPrFiles: prFiles,
      deltaFiles: [],
      discussions,
      forceFullReview: false,
      config: baseConfig,
    });

    expect(plan.shouldCallAI).toBe(true);
    expect(plan.findingsToRevalidate.map((f) => f.id)).toEqual(['finding-001']);
    expect(plan.newDiscussions).toHaveLength(1);
  });
});
