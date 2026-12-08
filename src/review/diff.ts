import picomatch from 'picomatch';
import type { ParsedDiffFile, PullRequestFile } from '../types.js';

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Parses a unified diff patch and returns the set of valid right-side (head) line numbers
 * that GitHub's Pull Request Review API accepts for inline comments.
 */
export function parsePatchValidLines(patch: string): Set<number> {
  const validLines = new Set<number>();
  if (!patch) return validLines;

  let currentNewLine = 0;
  let inHunk = false;

  for (const line of patch.split(/\r?\n/)) {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch?.[1]) {
      currentNewLine = Number.parseInt(hunkMatch[1], 10);
      inHunk = true;
      continue;
    }

    if (!inHunk) continue;

    if (line.startsWith('+')) {
      validLines.add(currentNewLine);
      currentNewLine += 1;
    } else if (line.startsWith(' ')) {
      validLines.add(currentNewLine);
      currentNewLine += 1;
    } else if (line.startsWith('-')) {
      // Deleted line: does not advance right-side line number and is not valid for head inline comment.
      continue;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
      continue;
    }
  }

  return validLines;
}

/**
 * Annotates a unified diff patch with explicit right-side line numbers (`L<n>:`)
 * so the AI reports exact head line numbers instead of guessing.
 */
export function annotatePatchWithLineNumbers(patch: string): string {
  if (!patch) return '';

  const out: string[] = [];
  let currentNewLine = 0;
  let inHunk = false;

  for (const line of patch.split(/\r?\n/)) {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch?.[1]) {
      currentNewLine = Number.parseInt(hunkMatch[1], 10);
      inHunk = true;
      out.push(line);
      continue;
    }

    if (!inHunk) {
      out.push(line);
      continue;
    }

    if (line.startsWith('+')) {
      out.push(`L${currentNewLine}: ${line}`);
      currentNewLine += 1;
    } else if (line.startsWith(' ')) {
      out.push(`L${currentNewLine}: ${line}`);
      currentNewLine += 1;
    } else if (line.startsWith('-')) {
      out.push(`    : ${line}`);
    } else if (line.startsWith('\\')) {
      out.push(line);
    } else {
      out.push(line);
    }
  }

  return out.join('\n');
}

export interface DiffBudgetLimits {
  maxFiles: number;
  maxDiffChars: number;
}

export interface FilteredDiffResult {
  includedFiles: ParsedDiffFile[];
  skippedFiles: string[];
  removedFiles: string[];
}

export function isFileExcluded(filename: string, excludeGlobs: string[]): boolean {
  if (excludeGlobs.length === 0) return false;
  const matcher = picomatch(excludeGlobs, { dot: true });
  return matcher(filename);
}

/**
 * Filters PR/delta files by exclusion globs, binary/empty patches, and removed files,
 * then enforces maxFiles and maxDiffChars budgets deterministically.
 */
export function filterAndBudgetFiles(
  files: PullRequestFile[],
  excludeGlobs: string[],
  limits: DiffBudgetLimits,
): FilteredDiffResult {
  const matcher = excludeGlobs.length > 0 ? picomatch(excludeGlobs, { dot: true }) : null;
  const includedFiles: ParsedDiffFile[] = [];
  const skippedFiles: string[] = [];
  const removedFiles: string[] = [];

  let totalChars = 0;

  for (const file of files) {
    if (file.status === 'removed') {
      removedFiles.push(file.filename);
      continue;
    }

    if (matcher && matcher(file.filename)) {
      continue;
    }

    if (!file.patch || file.patch.trim().length === 0) {
      // Binary file or diff too large for GitHub API patch field.
      skippedFiles.push(file.filename);
      continue;
    }

    const annotatedPatch = annotatePatchWithLineNumbers(file.patch);
    const charCount = annotatedPatch.length;

    const exceedsFileCap = includedFiles.length >= limits.maxFiles;
    const exceedsCharCap = includedFiles.length > 0 && totalChars + charCount > limits.maxDiffChars;
    const singleFileTooLarge = includedFiles.length === 0 && charCount > limits.maxDiffChars;

    if (exceedsFileCap || exceedsCharCap || singleFileTooLarge) {
      skippedFiles.push(file.filename);
      continue;
    }

    includedFiles.push({
      filename: file.filename,
      status: file.status,
      annotatedPatch,
      validInlineLines: parsePatchValidLines(file.patch),
      charCount,
    });
    totalChars += charCount;
  }

  return { includedFiles, skippedFiles, removedFiles };
}

/**
 * Builds a map of valid right-side line numbers for all files in the current PR.
 */
export function buildValidInlineLinesMap(
  allPrFiles: PullRequestFile[],
  excludeGlobs: string[],
): { validInlineLinesByFile: Map<string, Set<number>>; prFilePaths: Set<string> } {
  const matcher = excludeGlobs.length > 0 ? picomatch(excludeGlobs, { dot: true }) : null;
  const validInlineLinesByFile = new Map<string, Set<number>>();
  const prFilePaths = new Set<string>();

  for (const file of allPrFiles) {
    if (file.status === 'removed') continue;
    if (matcher && matcher(file.filename)) continue;

    prFilePaths.add(file.filename);
    if (file.patch) {
      validInlineLinesByFile.set(file.filename, parsePatchValidLines(file.patch));
    } else {
      validInlineLinesByFile.set(file.filename, new Set<number>());
    }
  }

  return { validInlineLinesByFile, prFilePaths };
}

/**
 * Extracts a numbered ±radiusLines window around centerLine from full file content.
 */
export function extractContextSnippet(
  fileContent: string,
  centerLine: number,
  radiusLines: number,
): string {
  const lines = fileContent.split(/\r?\n/);
  if (lines.length === 0) return '';

  const startIdx = Math.max(0, centerLine - 1 - radiusLines);
  const endIdx = Math.min(lines.length - 1, centerLine - 1 + radiusLines);

  const out: string[] = [];
  for (let i = startIdx; i <= endIdx; i++) {
    out.push(`L${i + 1}: ${lines[i] ?? ''}`);
  }
  return out.join('\n');
}
