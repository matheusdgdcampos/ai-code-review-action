import { formatInlineMarker, serializeReviewState } from '../state/store.js';
import type {
  FindingStatus,
  Language,
  ReconciledFinding,
  ReconciliationResult,
  ReviewState,
  Severity,
} from '../types.js';
import type { GitHubClient, InlineReviewCommentInput } from './client.js';

interface LocaleLabels {
  title: string;
  commitLabel: string;
  statusHeader: string;
  openFindingsHeader: string;
  noOpenFindings: string;
  resolvedUpdatesHeader: string;
  skippedFilesHeader: string;
  suggestionLabel: string;
  reasonLabel: string;
  statusNames: Record<FindingStatus, string>;
  severityNames: Record<Severity, string>;
}

const LOCALE_LABELS: Record<Language, LocaleLabels> = {
  'pt-BR': {
    title: 'OpenCode AI Code Review',
    commitLabel: 'Commit analisado',
    statusHeader: 'Resumo dos achados',
    openFindingsHeader: 'Achados em aberto',
    noOpenFindings: 'Nenhum achado em aberto no momento.',
    resolvedUpdatesHeader: 'Atualizacoes nesta execucao',
    skippedFilesHeader: 'Arquivos ignorados pelo orcamento de diff',
    suggestionLabel: 'Sugestao',
    reasonLabel: 'Motivo',
    statusNames: {
      open: 'Em aberto',
      fixed: 'Corrigido',
      dismissed: 'Descartado',
      stale: 'Desatualizado',
      needs_review: 'Precisa de revisao',
    },
    severityNames: {
      critical: 'CRITICO',
      high: 'ALTO',
      medium: 'MEDIO',
      low: 'BAIXO',
    },
  },
  en: {
    title: 'OpenCode AI Code Review',
    commitLabel: 'Reviewed commit',
    statusHeader: 'Findings summary',
    openFindingsHeader: 'Open findings',
    noOpenFindings: 'No open findings right now.',
    resolvedUpdatesHeader: 'Updates in this run',
    skippedFilesHeader: 'Files skipped due to diff budget',
    suggestionLabel: 'Suggestion',
    reasonLabel: 'Reason',
    statusNames: {
      open: 'Open',
      fixed: 'Fixed',
      dismissed: 'Dismissed',
      stale: 'Stale',
      needs_review: 'Needs review',
    },
    severityNames: {
      critical: 'CRITICAL',
      high: 'HIGH',
      medium: 'MEDIUM',
      low: 'LOW',
    },
  },
  es: {
    title: 'OpenCode AI Code Review',
    commitLabel: 'Commit analizado',
    statusHeader: 'Resumen de hallazgos',
    openFindingsHeader: 'Hallazgos abiertos',
    noOpenFindings: 'No hay hallazgos abiertos en este momento.',
    resolvedUpdatesHeader: 'Actualizaciones en esta ejecucion',
    skippedFilesHeader: 'Archivos omitidos por limite de diff',
    suggestionLabel: 'Sugerencia',
    reasonLabel: 'Motivo',
    statusNames: {
      open: 'Abierto',
      fixed: 'Corregido',
      dismissed: 'Descartado',
      stale: 'Desactualizado',
      needs_review: 'Requiere revision',
    },
    severityNames: {
      critical: 'CRITICO',
      high: 'ALTO',
      medium: 'MEDIO',
      low: 'BAIXO',
    },
  },
};

export function formatInlineCommentBody(finding: ReconciledFinding, language: Language): string {
  const labels = LOCALE_LABELS[language];
  const sev = labels.severityNames[finding.severity];

  const lines = [`**[${sev}] [${finding.category}] ${finding.title}**`, '', finding.description];

  if (finding.suggestion) {
    lines.push('', `**${labels.suggestionLabel}:** ${finding.suggestion}`);
  }

  lines.push('', formatInlineMarker(finding.id));
  return lines.join('\n');
}

export interface FormatSummaryInput {
  state: ReviewState;
  reconciled: ReconciliationResult;
  skippedFiles: string[];
  headSha: string;
  language: Language;
  summaryText: string;
}

export function formatSummaryComment(input: FormatSummaryInput): string {
  const { state, reconciled, skippedFiles, headSha, language, summaryText } = input;
  const labels = LOCALE_LABELS[language];
  const shortSha = headSha.slice(0, 7);

  const counts: Record<FindingStatus, number> = {
    open: 0,
    fixed: 0,
    dismissed: 0,
    stale: 0,
    needs_review: 0,
  };
  for (const f of reconciled.findings) {
    counts[f.status] += 1;
  }

  const lines: string[] = [
    `## ${labels.title}`,
    '',
    `${labels.commitLabel}: \`${shortSha}\``,
    '',
    summaryText,
    '',
    `### ${labels.statusHeader}`,
    '',
    `| ${labels.statusNames.open} | ${labels.statusNames.fixed} | ${labels.statusNames.dismissed} | ${labels.statusNames.stale} | ${labels.statusNames.needs_review} |`,
    '| --- | --- | --- | --- | --- |',
    `| ${counts.open} | ${counts.fixed} | ${counts.dismissed} | ${counts.stale} | ${counts.needs_review} |`,
    '',
    `### ${labels.openFindingsHeader}`,
    '',
  ];

  const openFindings = reconciled.findings.filter((f) => f.status === 'open');
  if (openFindings.length === 0) {
    lines.push(labels.noOpenFindings);
  } else {
    for (const f of openFindings) {
      const sev = labels.severityNames[f.severity];
      lines.push(`- **[${sev}] [${f.category}]** \`${f.file}:${f.line}\` (${f.id}): ${f.title}`);
      if (f.isNew && f.description && f.description !== f.title) {
        lines.push(`  ${f.description}`);
      }
      if (f.suggestion) {
        lines.push(`  ${labels.suggestionLabel}: ${f.suggestion}`);
      }
    }
  }

  const statusUpdates = reconciled.findings.filter((f) => !f.isNew && f.statusChanged);
  if (statusUpdates.length > 0) {
    lines.push('', `### ${labels.resolvedUpdatesHeader}`, '');
    for (const f of statusUpdates) {
      const statusLabel = labels.statusNames[f.status];
      const reasonPart = f.statusReason ? ` (${labels.reasonLabel}: ${f.statusReason})` : '';
      lines.push(`- \`${f.id}\` \`${f.file}:${f.line}\` -> **${statusLabel}**${reasonPart}`);
    }
  }

  if (skippedFiles.length > 0) {
    lines.push(
      '',
      `### ${labels.skippedFilesHeader}`,
      '',
      ...skippedFiles.map((file) => `- \`${file}\``),
    );
  }

  lines.push('', serializeReviewState(state));
  return lines.join('\n');
}

function isUnprocessableEntityError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    return (err as { status?: unknown }).status === 422;
  }
  return false;
}

export interface PublishReviewInput {
  github: Pick<
    GitHubClient,
    | 'createPullRequestReview'
    | 'listCommentsForReview'
    | 'createIssueComment'
    | 'updateIssueComment'
  >;
  prNumber: number;
  headSha: string;
  reconciled: ReconciliationResult;
  existingSummaryCommentId: number | null;
  skippedFiles: string[];
  language: Language;
  summaryText: string;
  processedDiscussions: ReviewState['processedDiscussions'];
  commentInline: boolean;
  onWarning?: (msg: string) => void;
}

export interface PublishReviewOutput {
  renderedInlineComments: InlineReviewCommentInput[];
  renderedSummaryComment: string;
  finalState: ReviewState;
  inlineReviewId?: number;
  summaryCommentId?: number;
}

export async function publishReview(
  input: PublishReviewInput,
  dryRun = false,
): Promise<PublishReviewOutput> {
  const {
    github,
    prNumber,
    headSha,
    reconciled,
    existingSummaryCommentId,
    skippedFiles,
    language,
    summaryText,
    processedDiscussions,
    commentInline,
    onWarning,
  } = input;

  const inlineInputs: InlineReviewCommentInput[] = commentInline
    ? reconciled.newInlineFindings.map((f) => ({
        path: f.file,
        line: f.line,
        side: 'RIGHT',
        body: formatInlineCommentBody(f, language),
      }))
    : [];

  let inlineReviewId: number | undefined;

  if (!dryRun && inlineInputs.length > 0) {
    try {
      const reviewRes = await github.createPullRequestReview(prNumber, headSha, inlineInputs);
      inlineReviewId = reviewRes.id;

      const postedComments = await github.listCommentsForReview(prNumber, reviewRes.id);
      for (const posted of postedComments) {
        const match = posted.body.match(/<!--\s*opencode-review-inline:id=([a-zA-Z0-9_-]+)\s*-->/);
        const findingId = match?.[1];
        if (!findingId) continue;

        const target = reconciled.findings.find((f) => f.id === findingId);
        if (target) {
          target.inlineCommentId = posted.id;
        }
      }
    } catch (err) {
      if (isUnprocessableEntityError(err)) {
        onWarning?.(
          'GitHub returned HTTP 422 when posting inline review comments; degrading gracefully to Summary Comment only.',
        );
      } else {
        throw err;
      }
    }
  }

  const finalState: ReviewState = {
    schemaVersion: 1,
    lastReviewedHeadSha: headSha,
    lastProcessedAt: new Date().toISOString(),
    findings: reconciled.findings.map((f) => ({
      id: f.id,
      fingerprint: f.fingerprint,
      status: f.status,
      severity: f.severity,
      category: f.category,
      file: f.file,
      line: f.line,
      title: f.title,
      inlineCommentId: f.inlineCommentId ?? null,
      firstSeenHeadSha: f.firstSeenHeadSha,
      lastSeenHeadSha: f.lastSeenHeadSha,
      statusReason: f.statusReason ?? null,
    })),
    processedDiscussions,
  };

  const renderedSummaryComment = formatSummaryComment({
    state: finalState,
    reconciled,
    skippedFiles,
    headSha,
    language,
    summaryText,
  });

  let summaryCommentId: number | undefined = existingSummaryCommentId ?? undefined;
  if (!dryRun) {
    if (existingSummaryCommentId !== null) {
      await github.updateIssueComment(existingSummaryCommentId, renderedSummaryComment);
    } else {
      const created = await github.createIssueComment(prNumber, renderedSummaryComment);
      summaryCommentId = created.id;
    }
  }

  return {
    renderedInlineComments: inlineInputs,
    renderedSummaryComment,
    finalState,
    inlineReviewId,
    summaryCommentId,
  };
}
