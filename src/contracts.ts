import type {
  AiChatMessage,
  AiBridgeResponse,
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
}

export interface ToolErrorResult {
  readonly type: 'error';
  readonly error: ApiError;
}

export type ToolResult = AskVesselAiResult | ToolErrorResult;
