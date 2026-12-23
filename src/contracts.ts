import type {
  AiChatMessage,
  AiBridgeResponse,
  AiHistoryFetchStatus,
  AiLookup,
  AiRequestContext,
  ApiError
} from './types.js';

export type ToolId = 'ask-vessel-ai';

export interface AskVesselAiResult {
  readonly type: 'ask-vessel-ai-result';
  readonly prompt: string;
  readonly context?: AiRequestContext;
  readonly requestMessages?: readonly AiChatMessage[];
  readonly response: AiBridgeResponse;
  /** What was looked up, when the answer was made that way. */
  readonly lookups?: readonly AiLookup[];
  /** Why the ticked paths were used although lookups are on. */
  readonly lookupsNotUsed?: string;
  /** How the last history read went, also one made before this question. */
  readonly lastHistoryFetch?: AiHistoryFetchStatus;
}

export interface ToolErrorResult {
  readonly type: 'error';
  readonly error: ApiError;
  /** What was looked up before it failed. */
  readonly lookups?: readonly AiLookup[];
  readonly lastHistoryFetch?: AiHistoryFetchStatus;
}

export type ToolResult = AskVesselAiResult | ToolErrorResult;
