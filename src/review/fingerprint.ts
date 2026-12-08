import { createHash } from 'node:crypto';
import type { Category } from '../types.js';

export function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase();
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b(line|linha|l)\s*#?:?\s*\d+\b/gi, '')
    .replace(/[^\p{L}\p{N}\s_]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface FingerprintInput {
  file: string;
  category: Category;
  symbolOrAnchor: string;
  title: string;
}

/**
 * Computes a deterministic SHA-256 fingerprint immune to line-number shifts.
 */
export function computeFindingFingerprint(input: FingerprintInput): string {
  const raw = [
    normalizePath(input.file),
    input.category,
    normalizeText(input.symbolOrAnchor),
    normalizeText(input.title),
  ].join('|');

  const digest = createHash('sha256').update(raw, 'utf8').digest('hex');
  return `sha256:${digest}`;
}
