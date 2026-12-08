import { describe, expect, it } from 'vitest';
import {
  buildFallbackKnownFindingIds,
  parseReviewState,
  serializeReviewState,
} from '../../src/state/store.js';
import type { ReviewState } from '../../src/types.js';

describe('state store', () => {
  const sampleState: ReviewState = {
    schemaVersion: 1,
    lastReviewedHeadSha: 'abc1234',
    lastProcessedAt: '2026-12-06T18:00:00Z',
    findings: [
      {
        id: 'finding-001',
        fingerprint: 'sha256:123',
        status: 'open',
        severity: 'high',
        category: 'security',
        file: 'src/auth/service.ts',
        line: 42,
        title: 'Missing permission check',
        description: 'Long description should be stripped in compact state',
        inlineCommentId: 999,
        firstSeenHeadSha: 'abc1234',
        lastSeenHeadSha: 'abc1234',
        statusReason: null,
      },
    ],
    processedDiscussions: [{ id: 'rc:1', updatedAt: '2026-12-06T17:50:00Z' }],
  };

  it('serializes and parses state roundtrip cleanly', () => {
    const serialized = serializeReviewState(sampleState);
    const body = `## Summary\nEverything looks good.\n\n${serialized}`;
    const parsed = parseReviewState(body);

    expect(parsed.corrupted).toBe(false);
    expect(parsed.state?.lastReviewedHeadSha).toBe('abc1234');
    expect(parsed.state?.findings[0]?.description).toBeUndefined();
    expect(parsed.state?.findings[0]?.inlineCommentId).toBe(999);
  });

  it('recovers gracefully when state JSON is corrupted', () => {
    const parsed = parseReviewState('<!-- opencode-review-state:v1\n{not-valid-json\n-->');
    expect(parsed.state).toBeNull();
    expect(parsed.corrupted).toBe(true);
    expect(parsed.error).toBeDefined();
  });

  it('extracts fallback finding IDs from existing inline comments', () => {
    const ids = buildFallbackKnownFindingIds([
      { id: 1, body: '**HIGH** issue\n<!-- opencode-review-inline:id=finding-001 -->' },
      { id: 2, body: 'Human comment without marker' },
    ]);
    expect(Array.from(ids)).toEqual(['finding-001']);
  });
});
