import { describe, expect, it } from 'vitest';
import { normalizeDiscussions } from '../../src/github/discussions.js';

describe('discussions collector', () => {
  it('excludes Action comments and links human replies to finding IDs', () => {
    const result = normalizeDiscussions(
      [
        {
          id: 10,
          body: '**[HIGH]** Missing check\n<!-- opencode-review-inline:id=finding-001 -->',
          author: 'github-actions[bot]',
          updatedAt: '2026-12-06T18:00:00Z',
          path: 'src/auth.ts',
          line: 12,
        },
        {
          id: 11,
          body: 'This is checked in middleware.',
          author: 'alice',
          updatedAt: '2026-12-06T18:02:00Z',
          path: 'src/auth.ts',
          line: 12,
          inReplyToId: 10,
        },
      ],
      [
        {
          id: 20,
          body: 'Please check edge cases.',
          author: 'bob',
          state: 'COMMENTED',
          submittedAt: '2026-12-06T18:03:00Z',
        },
      ],
      [
        {
          id: 30,
          body: '## OpenCode AI Code Review\n<!-- opencode-review-state:v1\n{}\n-->',
          author: 'github-actions[bot]',
          updatedAt: '2026-12-06T18:00:00Z',
        },
        {
          id: 31,
          body: 'Ready for another look.',
          author: 'alice',
          updatedAt: '2026-12-06T18:04:00Z',
        },
      ],
    );

    expect(result.existingSummaryComment?.id).toBe(30);
    expect(result.actionInlineComments).toHaveLength(1);
    expect(result.discussions).toHaveLength(3);
    expect(result.discussions[0]?.linkedFindingId).toBe('finding-001');
  });
});
