import { describe, expect, it } from 'vitest';
import { computeFindingFingerprint } from '../../src/review/fingerprint.js';
import { reconcileFindings, shouldFailForOpenFindings } from '../../src/review/reconciler.js';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_EXCLUDES,
  DEFAULT_SEVERITIES,
  type PersistedFinding,
  type ResolvedConfig,
} from '../../src/types.js';

const config: ResolvedConfig = {
  enabled: true,
  language: 'en',
  model: 'opencode-go/test',
  reviewConfigPath: '.code-review/config.json',
  review: {
    profile: 'default',
    categories: DEFAULT_CATEGORIES,
    severities: DEFAULT_SEVERITIES,
    maxFindings: 30,
    failOn: 'high',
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

describe('reconciler', () => {
  it('handles 5 states, deduplicates open findings, and routes out-of-diff findings to summary', () => {
    const existingFp = computeFindingFingerprint({
      file: 'src/a.ts',
      category: 'bugs',
      symbolOrAnchor: 'fnA',
      title: 'Null pointer in fnA',
    });

    const previousFindings: PersistedFinding[] = [
      {
        id: 'finding-001',
        fingerprint: existingFp,
        status: 'open',
        severity: 'high',
        category: 'bugs',
        file: 'src/a.ts',
        line: 10,
        title: 'Null pointer in fnA',
        inlineCommentId: 500,
        firstSeenHeadSha: 'sha-1',
        lastSeenHeadSha: 'sha-1',
      },
      {
        id: 'finding-002',
        fingerprint: 'sha256:old2',
        status: 'open',
        severity: 'medium',
        category: 'security',
        file: 'src/b.ts',
        line: 20,
        title: 'Old issue',
        inlineCommentId: 501,
        firstSeenHeadSha: 'sha-1',
        lastSeenHeadSha: 'sha-1',
      },
    ];

    const result = reconcileFindings({
      previousFindings,
      aiPayload: {
        summary: 'Updated review',
        newFindings: [
          // Duplicate of finding-001 -> must be suppressed
          {
            severity: 'high',
            category: 'bugs',
            file: 'src/a.ts',
            line: 12,
            symbolOrAnchor: 'fnA',
            title: 'Null pointer in fnA',
            description: 'Dup',
          },
          // Valid inline finding
          {
            severity: 'critical',
            category: 'security',
            file: 'src/a.ts',
            line: 15,
            symbolOrAnchor: 'fnB',
            title: 'SQL injection',
            description: 'Unsanitized query',
            suggestion: 'Use parameterized query',
          },
          // Outside valid diff lines -> summary only
          {
            severity: 'low',
            category: 'code-quality',
            file: 'src/a.ts',
            line: 999,
            symbolOrAnchor: 'fnC',
            title: 'Unused helper',
            description: 'Remove dead code',
          },
        ],
        revalidations: [
          {
            id: 'finding-002',
            status: 'fixed',
            reason: 'Fixed in commit',
          },
        ],
      },
      validInlineLinesByFile: new Map([['src/a.ts', new Set([10, 12, 15])]]),
      prFilePaths: new Set(['src/a.ts', 'src/b.ts']),
      revalidatedIds: new Set(['finding-002']),
      currentHeadSha: 'sha-2',
      config,
    });

    expect(result.newFindingsCount).toBe(2);
    expect(result.newInlineFindings.map((f) => f.id)).toEqual(['finding-003']);
    expect(result.newSummaryOnlyFindings.map((f) => f.id)).toEqual(['finding-004']);
    expect(result.findings.find((f) => f.id === 'finding-002')?.status).toBe('fixed');
    expect(result.openFindingsCount).toBe(3); // finding-001 (open), finding-003 (critical), finding-004 (low)
    expect(result.shouldFailJob).toBe(true);
  });

  it('evaluates shouldFailForOpenFindings across failOn levels and non-open statuses', () => {
    expect(shouldFailForOpenFindings([{ status: 'open', severity: 'critical' }], 'none')).toBe(
      false,
    );

    expect(shouldFailForOpenFindings([{ status: 'open', severity: 'high' }], 'high')).toBe(true);
    expect(shouldFailForOpenFindings([{ status: 'open', severity: 'medium' }], 'high')).toBe(false);
    expect(shouldFailForOpenFindings([{ status: 'open', severity: 'low' }], 'low')).toBe(true);

    for (const status of ['fixed', 'dismissed', 'stale', 'needs_review'] as const) {
      expect(shouldFailForOpenFindings([{ status, severity: 'critical' }], 'low')).toBe(false);
    }
  });
});
