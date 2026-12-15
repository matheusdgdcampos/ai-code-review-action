import { z } from 'zod';

export const LanguageSchema = z.enum(['pt-BR', 'en', 'es']);
export type Language = z.infer<typeof LanguageSchema>;

export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type Severity = z.infer<typeof SeveritySchema>;

export const FailOnSchema = z.enum(['critical', 'high', 'medium', 'low', 'none']);
export type FailOn = z.infer<typeof FailOnSchema>;

export const CategorySchema = z.enum([
  'bugs',
  'security',
  'performance',
  'architecture',
  'code-quality',
  'tests',
]);
export type Category = z.infer<typeof CategorySchema>;

export const FindingStatusSchema = z.enum(['open', 'fixed', 'dismissed', 'stale', 'needs_review']);
export type FindingStatus = z.infer<typeof FindingStatusSchema>;

export const DEFAULT_EXCLUDES = [
  '**/*.lock',
  '**/package-lock.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/dist/**',
  '**/build/**',
  '**/generated/**',
  '**/*.min.js',
  '**/*.min.css',
];

export const DEFAULT_CATEGORIES: Category[] = [
  'bugs',
  'security',
  'performance',
  'architecture',
  'code-quality',
  'tests',
];

export const DEFAULT_SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];

export const RepoConfigSchema = z.object({
  enabled: z.boolean().default(true),
  language: LanguageSchema.default('pt-BR'),
  review: z
    .object({
      profile: z.string().min(1).default('default'),
      categories: z.array(CategorySchema).min(1).default(DEFAULT_CATEGORIES),
      severities: z.array(SeveritySchema).min(1).default(DEFAULT_SEVERITIES),
      maxFindings: z.number().int().min(1).max(100).default(30),
      failOn: FailOnSchema.default('critical'),
      commentInline: z.boolean().default(true),
      includeSuggestions: z.boolean().default(true),
    })
    .default({}),
  limits: z
    .object({
      minFiles: z.number().int().min(1).max(200).optional(),
      maxFiles: z.number().int().min(1).max(200).default(40),
      maxDiffChars: z.number().int().min(1000).max(500000).default(80000),
      contextSnippetLines: z.number().int().min(5).max(100).default(20),
    })
    .default({})
    .refine((limits) => limits.minFiles === undefined || limits.minFiles <= limits.maxFiles, {
      message: 'minFiles must be less than or equal to maxFiles',
      path: ['minFiles'],
    }),
  exclude: z.array(z.string()).default(DEFAULT_EXCLUDES),
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export const OpenCodeApiProtocolSchema = z.enum(['openai', 'anthropic', 'google']);
export type OpenCodeApiProtocol = z.infer<typeof OpenCodeApiProtocolSchema>;

export const DEFAULT_OPENCODE_API_PROTOCOL: OpenCodeApiProtocol = 'openai';

export function parseOpenCodeApiProtocol(raw: string | undefined): OpenCodeApiProtocol {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_OPENCODE_API_PROTOCOL;
  const result = OpenCodeApiProtocolSchema.safeParse(trimmed);
  if (!result.success) {
    throw new Error(
      `Invalid opencode-api-protocol '${trimmed}'. Expected one of: openai, anthropic, google.`,
    );
  }
  return result.data;
}

export type ResolvedConfig = RepoConfig & {
  model: string;
  opencodeBaseUrl?: string;
  opencodeApiProtocol?: OpenCodeApiProtocol;
  reviewConfigPath: string;
};

export interface ActionInputs {
  githubToken: string;
  model: string;
  opencodeBaseUrl?: string;
  opencodeApiProtocol?: string;
  reviewProfile?: string;
  reviewConfig: string;
  language?: string;
  commentInline?: string;
  failOn?: string;
  maxFindings?: string;
}

export const PersistedFindingSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  status: FindingStatusSchema,
  severity: SeveritySchema,
  category: CategorySchema,
  file: z.string().min(1),
  line: z.number().int().positive(),
  title: z.string().min(1),
  description: z.string().optional(),
  suggestion: z.string().nullable().optional(),
  inlineCommentId: z.number().int().positive().nullable().optional(),
  firstSeenHeadSha: z.string().min(1),
  lastSeenHeadSha: z.string().min(1),
  statusReason: z.string().nullable().optional(),
});

export type PersistedFinding = z.infer<typeof PersistedFindingSchema>;

export const ProcessedDiscussionSchema = z.object({
  id: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type ProcessedDiscussion = z.infer<typeof ProcessedDiscussionSchema>;

export const ReviewStateSchema = z.object({
  schemaVersion: z.literal(1),
  lastReviewedHeadSha: z.string().min(1),
  lastProcessedAt: z.string().min(1),
  findings: z.array(PersistedFindingSchema),
  processedDiscussions: z.array(ProcessedDiscussionSchema),
});

export type ReviewState = z.infer<typeof ReviewStateSchema>;

export const AINewFindingSchema = z.object({
  severity: SeveritySchema,
  category: CategorySchema,
  file: z.string().min(1),
  line: z.number().int().positive(),
  symbolOrAnchor: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  suggestion: z.string().nullable().optional(),
});

export type AINewFinding = z.infer<typeof AINewFindingSchema>;

export const AIRevalidationSchema = z.object({
  id: z.string().min(1),
  status: FindingStatusSchema,
  newLine: z.number().int().positive().nullable().optional(),
  reason: z.string().min(1),
});

export type AIRevalidation = z.infer<typeof AIRevalidationSchema>;

export const AIReviewPayloadSchema = z.object({
  summary: z.string().min(1),
  newFindings: z.array(AINewFindingSchema),
  revalidations: z.array(AIRevalidationSchema).default([]),
});

export type AIReviewPayload = z.infer<typeof AIReviewPayloadSchema>;

export interface HumanDiscussion {
  id: string;
  source: 'review_comment' | 'review' | 'issue_comment';
  author: string;
  body: string;
  updatedAt: string;
  path?: string;
  line?: number;
  inReplyToId?: number;
  linkedFindingId?: string;
  reviewState?: string;
}

export interface PullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previousFilename?: string;
}

export interface ParsedDiffFile {
  filename: string;
  status: string;
  annotatedPatch: string;
  validInlineLines: Set<number>;
  charCount: number;
}

export interface ReviewPlan {
  shouldCallAI: boolean;
  isFullReview: boolean;
  filesToReview: ParsedDiffFile[];
  skippedFiles: string[];
  removedFiles: string[];
  findingsToRevalidate: PersistedFinding[];
  newDiscussions: HumanDiscussion[];
  allDiscussionsProcessed: ProcessedDiscussion[];
  validInlineLinesByFile: Map<string, Set<number>>;
  prFilePaths: Set<string>;
}

export interface ReconciledFinding extends PersistedFinding {
  description: string;
  suggestion?: string | null;
  symbolOrAnchor?: string;
  isNew: boolean;
  statusChanged: boolean;
}

export interface ReconciliationResult {
  findings: ReconciledFinding[];
  newInlineFindings: ReconciledFinding[];
  newSummaryOnlyFindings: ReconciledFinding[];
  openFindingsCount: number;
  newFindingsCount: number;
  shouldFailJob: boolean;
}

export type ReviewStatus =
  'completed' | 'skipped' | 'skipped_no_changes' | 'aborted_stale_head' | 'failed';

export interface PullRequestMetadata {
  number: number;
  title: string;
  body: string;
  author: string;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  isFork: boolean;
}
