import { describe, expect, it } from 'vitest';
import { computeFindingFingerprint, normalizeText } from '../../src/review/fingerprint.js';

describe('fingerprint', () => {
  it('produces identical fingerprints when line numbers or punctuation change', () => {
    const fp1 = computeFindingFingerprint({
      file: './src/auth/service.ts',
      category: 'security',
      symbolOrAnchor: 'updateUserRole',
      title: 'Missing permission check at line 42!',
    });

    const fp2 = computeFindingFingerprint({
      file: 'src/auth/service.ts',
      category: 'security',
      symbolOrAnchor: 'updateUserRole',
      title: 'Missing permission check at line 99',
    });

    expect(fp1).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(fp1).toBe(fp2);
  });

  it('normalizes volatile line references', () => {
    expect(normalizeText('Bug at L42: null check missing')).toBe('bug at null check missing');
  });
});
