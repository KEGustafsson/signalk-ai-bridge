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
  /** All that was looked up, also when the answer is from the ticked paths in the end. */
  readonly lookups?: readonly AiLookup[];
  /** Why the ticked paths were used although lookups are on. */
  readonly lookupsNotUsed?: string;
}

export interface ToolErrorResult {
  readonly type: 'error';
  readonly error: ApiError;
  /** What was looked up before it failed. */
  readonly lookups?: readonly AiLookup[];
}

export type ToolResult = AskVesselAiResult | ToolErrorResult;
