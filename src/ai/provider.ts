import type { AIReviewPayload } from '../types.js';

export interface AIReviewRequest {
  systemPrompt: string;
  userPrompt: string;
  model: string;
  timeoutMs: number;
}

export interface AIReviewUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AIReviewResponse {
  rawText: string;
  parsed: AIReviewPayload;
  usage?: AIReviewUsage;
}

export interface AIProvider {
  generateReview(request: AIReviewRequest): Promise<AIReviewResponse>;
}

export class AIProviderError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'AIProviderError';
  }
}

export class AIAuthError extends AIProviderError {
  constructor(message: string, statusCode?: number) {
    super(message, statusCode);
    this.name = 'AIAuthError';
  }
}

export class AIRateLimitError extends AIProviderError {
  constructor(message: string, statusCode = 429) {
    super(message, statusCode);
    this.name = 'AIRateLimitError';
  }
}

export class AIResponseFormatError extends AIProviderError {
  constructor(message: string) {
    super(message);
    this.name = 'AIResponseFormatError';
  }
}
