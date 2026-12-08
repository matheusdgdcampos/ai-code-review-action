import { describe, expect, it, vi } from 'vitest';
import { publishReview } from '../../src/github/publisher.js';
import type { ReconciliationResult } from '../../src/types.js';

describe('publisher', () => {
  const reconciled: ReconciliationResult = {
    findings: [
      {
        id: 'finding-001',
        fingerprint: 'sha256:1',
        status: 'open',
        severity: 'high',
        category: 'security',
        file: 'src/a.ts',
        line: 10,
        title: 'Missing auth check',
        description: 'Add role guard.',
        suggestion: 'Check admin role.',
        inlineCommentId: null,
        firstSeenHeadSha: 'sha-1',
        lastSeenHeadSha: 'sha-1',
        statusReason: null,
        isNew: true,
        statusChanged: true,
      },
    ],
    newInlineFindings: [],
    newSummaryOnlyFindings: [],
    openFindingsCount: 1,
    newFindingsCount: 1,
    shouldFailJob: false,
  };
  reconciled.newInlineFindings = [reconciled.findings[0]!];

  it('updates existing summary comment instead of creating duplicates and saves inlineCommentId', async () => {
    const createPullRequestReview = vi.fn().mockResolvedValue({ id: 777 });
    const listCommentsForReview = vi.fn().mockResolvedValue([
      {
        id: 888,
        path: 'src/a.ts',
        line: 10,
        body: '<!-- opencode-review-inline:id=finding-001 -->',
      },
    ]);
    const createIssueComment = vi.fn();
    const updateIssueComment = vi.fn().mockResolvedValue(undefined);

    const out = await publishReview({
      github: {
        createPullRequestReview,
        listCommentsForReview,
        createIssueComment,
        updateIssueComment,
      },
      prNumber: 5,
      headSha: 'sha-1234567',
      reconciled,
      existingSummaryCommentId: 555,
      skippedFiles: [],
      language: 'pt-BR',
      summaryText: 'Revisao concluida.',
      processedDiscussions: [],
      commentInline: true,
    });

    expect(createPullRequestReview).toHaveBeenCalledTimes(1);
    expect(updateIssueComment).toHaveBeenCalledTimes(1);
    expect(createIssueComment).not.toHaveBeenCalled();
    expect(out.finalState.findings[0]?.inlineCommentId).toBe(888);
    expect(out.renderedSummaryComment).not.toContain('—');
  });

  it('degrades gracefully when GitHub returns 422 on inline review creation', async () => {
    const err422 = Object.assign(new Error('Unprocessable Entity'), { status: 422 });
    const createPullRequestReview = vi.fn().mockRejectedValue(err422);
    const listCommentsForReview = vi.fn();
    const createIssueComment = vi.fn().mockResolvedValue({ id: 900 });
    const updateIssueComment = vi.fn();
    const onWarning = vi.fn();

    const out = await publishReview({
      github: {
        createPullRequestReview,
        listCommentsForReview,
        createIssueComment,
        updateIssueComment,
      },
      prNumber: 5,
      headSha: 'sha-1234567',
      reconciled,
      existingSummaryCommentId: null,
      skippedFiles: [],
      language: 'en',
      summaryText: 'Review complete.',
      processedDiscussions: [],
      commentInline: true,
      onWarning,
    });

    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(createIssueComment).toHaveBeenCalledTimes(1);
    expect(out.summaryCommentId).toBe(900);
  });
});
