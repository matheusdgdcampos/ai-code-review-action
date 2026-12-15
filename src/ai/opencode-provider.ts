import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  generateText,
  LoadAPIKeyError,
  RetryError,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
} from 'ai';
import {
  AIReviewPayloadSchema,
  DEFAULT_OPENCODE_API_PROTOCOL,
  OpenCodeApiProtocolSchema,
  type AIReviewPayload,
  type OpenCodeApiProtocol,
} from '../types.js';
import {
  AIAuthError,
  AIProviderError,
  AIRateLimitError,
  AIResponseFormatError,
  type AIProvider,
  type AIReviewRequest,
  type AIReviewResponse,
  type AIReviewUsage,
} from './provider.js';

export const DEFAULT_OPENCODE_BASE_URL = 'https://opencode.ai/inference/go';
export const DEFAULT_MAX_TRANSIENT_RETRIES = 2;

export interface OpenCodeProviderOptions {
  apiKey: string;
  baseUrl?: string;
  apiProtocol?: OpenCodeApiProtocol;
  maxRetries?: number;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  logger?: {
    info: (msg: string) => void;
    warning: (msg: string) => void;
  };
}

const PROTOCOL_SUBPATHS: Record<OpenCodeApiProtocol, string> = {
  openai: '/openai/v1',
  anthropic: '/anthropic/v1',
  google: '/google/v1beta',
};

const KNOWN_SUBPATHS = Object.values(PROTOCOL_SUBPATHS);

export function resolveProtocolBaseUrl(
  baseUrl: string | undefined,
  protocol: OpenCodeApiProtocol,
): string {
  const cleaned = (baseUrl?.trim() || DEFAULT_OPENCODE_BASE_URL).replace(/\/+$/, '');
  if (KNOWN_SUBPATHS.some((subpath) => cleaned.endsWith(subpath))) {
    return cleaned;
  }
  return `${cleaned}${PROTOCOL_SUBPATHS[protocol]}`;
}

export function normalizeModelId(rawModel: string): string {
  const normalized = rawModel.trim().replace(/^opencode-go\//, '');
  if (!normalized) {
    throw new AIProviderError('OpenCode model identifier is missing or empty.');
  }
  return normalized;
}

export function extractJsonFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  const candidate = fencedMatch?.[1] ? fencedMatch[1].trim() : trimmed;
  return JSON.parse(candidate);
}

function mapUsage(usage: LanguageModelUsage | undefined): AIReviewUsage | undefined {
  if (!usage) return undefined;
  const mapped: AIReviewUsage = {
    promptTokens: usage.inputTokens,
    completionTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
  if (
    mapped.promptTokens === undefined &&
    mapped.completionTokens === undefined &&
    mapped.totalTokens === undefined
  ) {
    return undefined;
  }
  return mapped;
}

export class OpenCodeProvider implements AIProvider {
  private readonly apiKey: string;
  private readonly apiProtocol: OpenCodeApiProtocol;
  private readonly resolvedBaseUrl: string;
  private readonly maxRetries: number;
  private readonly headers?: Record<string, string>;
  private readonly fetchFn?: typeof globalThis.fetch;
  private readonly logger?: { info: (msg: string) => void; warning: (msg: string) => void };

  constructor(options: OpenCodeProviderOptions) {
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new AIAuthError('AI provider credentials are missing or empty.');
    }
    this.apiKey = options.apiKey.trim();
    this.apiProtocol = OpenCodeApiProtocolSchema.default(DEFAULT_OPENCODE_API_PROTOCOL).parse(
      options.apiProtocol,
    );
    this.resolvedBaseUrl = resolveProtocolBaseUrl(options.baseUrl, this.apiProtocol);
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
    this.headers = options.headers;
    this.fetchFn = options.fetch;
    this.logger = options.logger;
  }

  async generateReview(request: AIReviewRequest): Promise<AIReviewResponse> {
    const modelId = normalizeModelId(request.model);
    const sessionId = `ses_${randomUUID()}`;
    const languageModel = this.createLanguageModel(modelId, sessionId);

    const callModel = async (
      messages: ModelMessage[],
    ): Promise<{ text: string; usage?: AIReviewUsage }> => {
      try {
        const result = await generateText({
          model: languageModel,
          system: request.systemPrompt,
          messages,
          temperature: 0.1,
          maxRetries: this.maxRetries,
          abortSignal: AbortSignal.timeout(request.timeoutMs),
        });
        return { text: result.text, usage: mapUsage(result.usage) };
      } catch (err) {
        this.mapSdkError(err);
      }
    };

    const firstAttempt = await callModel([{ role: 'user', content: request.userPrompt }]);
    try {
      const parsed = this.parseAndValidate(firstAttempt.text);
      return {
        rawText: firstAttempt.text,
        parsed,
        usage: firstAttempt.usage,
      };
    } catch (firstErr) {
      this.logger?.warning(
        'AI response failed schema validation on first attempt; retrying once with format correction.',
      );
      const errReason = firstErr instanceof Error ? firstErr.message : 'Invalid JSON';
      const secondAttempt = await callModel([
        { role: 'user', content: request.userPrompt },
        { role: 'assistant', content: firstAttempt.text || '(empty response)' },
        {
          role: 'user',
          content: `Your previous response could not be parsed/validated (${errReason}). Return ONLY a single valid JSON object matching the required schema.`,
        },
      ]);

      try {
        const parsed = this.parseAndValidate(secondAttempt.text);
        return {
          rawText: secondAttempt.text,
          parsed,
          usage: secondAttempt.usage,
        };
      } catch {
        throw new AIResponseFormatError(
          'AI response failed schema validation after corrective retry.',
        );
      }
    }
  }

  private buildHeaders(sessionId: string): Record<string, string> {
    const hasSessionHeader = Object.keys(this.headers ?? {}).some(
      (key) => key.toLowerCase() === 'x-opencode-session',
    );
    if (hasSessionHeader) {
      return { ...this.headers };
    }
    return {
      ...this.headers,
      'x-opencode-session': sessionId,
    };
  }

  private createLanguageModel(modelId: string, sessionId: string): LanguageModel {
    const headers = this.buildHeaders(sessionId);
    switch (this.apiProtocol) {
      case 'openai':
        return createOpenAICompatible({
          name: 'opencode-go',
          baseURL: this.resolvedBaseUrl,
          apiKey: this.apiKey,
          headers,
          fetch: this.fetchFn,
        })(modelId);
      case 'anthropic':
        return createAnthropic({
          baseURL: this.resolvedBaseUrl,
          apiKey: this.apiKey,
          headers,
          fetch: this.fetchFn,
        })(modelId);
      case 'google':
        return createGoogleGenerativeAI({
          baseURL: this.resolvedBaseUrl,
          apiKey: this.apiKey,
          headers,
          fetch: this.fetchFn,
        })(modelId);
    }
  }

  private parseAndValidate(rawText: string): AIReviewPayload {
    if (!rawText || rawText.trim().length === 0) {
      throw new AIResponseFormatError('OpenCode response contained empty text');
    }
    const json = extractJsonFromText(rawText);
    const result = AIReviewPayloadSchema.safeParse(json);
    if (!result.success) {
      const details = result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new AIResponseFormatError(`Schema validation failed: ${details}`);
    }
    return result.data;
  }

  private mapSdkError(err: unknown): never {
    if (err instanceof AIProviderError) {
      throw err;
    }

    const root = RetryError.isInstance(err) ? (err.lastError ?? err.cause ?? err) : err;

    if (LoadAPIKeyError.isInstance(root)) {
      throw new AIAuthError('AI provider credentials are missing or invalid.');
    }

    if (APICallError.isInstance(root)) {
      const status = root.statusCode;

      if (status === 401 || status === 403) {
        throw new AIAuthError(
          `AI provider authentication failed (HTTP ${status}). Verify credentials and access permissions.`,
          status,
        );
      }

      if (status === 429) {
        throw new AIRateLimitError('AI provider rate limit exceeded (HTTP 429).', 429);
      }

      if (status === 400 || status === 404) {
        throw new AIProviderError(`AI provider rejected the request (HTTP ${status}).`, status);
      }

      throw new AIProviderError(`AI provider API error (HTTP ${status ?? 'unknown'}).`, status);
    }

    if (root instanceof Error && (root.name === 'AbortError' || root.name === 'TimeoutError')) {
      throw new AIProviderError('AI provider request timed out.');
    }

    throw new AIProviderError('AI provider request failed unexpectedly.');
  }
}
