import { describe, expect, it } from 'vitest';
import {
  annotatePatchWithLineNumbers,
  extractContextSnippet,
  filterAndBudgetFiles,
  parsePatchValidLines,
} from '../../src/review/diff.js';
import type { PullRequestFile } from '../../src/types.js';

describe('diff utilities', () => {
  const samplePatch = [
    '@@ -10,4 +10,6 @@ export function test() {',
    '   const a = 1;',
    '-  const b = 2;',
    '+  const b = 3;',
    '+  const c = 4;',
    '   return a + b;',
    ' }',
  ].join('\n');

  it('parses valid right-side line numbers excluding deletions', () => {
    const valid = parsePatchValidLines(samplePatch);
    expect(Array.from(valid)).toEqual([10, 11, 12, 13, 14]);
  });

  it('annotates right-side lines with L<n>: and marks deleted lines without line numbers', () => {
    const annotated = annotatePatchWithLineNumbers(samplePatch);
    expect(annotated).toContain('L10:    const a = 1;');
    expect(annotated).toContain('    : -  const b = 2;');
    expect(annotated).toContain('L11: +  const b = 3;');
    expect(annotated).toContain('L12: +  const c = 4;');
    expect(annotated).toContain('L13:    return a + b;');
  });

  it('filters excluded globs, binary files, removed files, and enforces budget', () => {
    const files: PullRequestFile[] = [
      {
        filename: 'package-lock.json',
        status: 'modified',
        additions: 100,
        deletions: 10,
        changes: 110,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
      },
      {
        filename: 'assets/logo.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        changes: 0,
      },
      {
        filename: 'src/old.ts',
        status: 'removed',
        additions: 0,
        deletions: 5,
        changes: 5,
        patch: '@@ -1,5 +0,0 @@\n-removed',
      },
      {
        filename: 'src/a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1,1 +1,2 @@\n line1\n+line2',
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

    const result = filterAndBudgetFiles(files, ['**/package-lock.json'], {
      maxFiles: 1,
      maxDiffChars: 10000,
    });

    expect(result.includedFiles.map((f) => f.filename)).toEqual(['src/a.ts']);
    expect(result.skippedFiles).toEqual(['assets/logo.png', 'src/b.ts']);
    expect(result.removedFiles).toEqual(['src/old.ts']);
  });

  it('extracts numbered context snippet around centerLine', () => {
    const content = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'].join('\n');
    const snippet = extractContextSnippet(content, 4, 1);
    expect(snippet).toBe(['L3: l3', 'L4: l4', 'L5: l5'].join('\n'));
  });
});
