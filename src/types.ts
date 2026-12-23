export interface EmbeddedWebAppApi {
  readonly isLoggedIn?: boolean;
  readonly login?: () => void;
  readonly loginStatus?: {
    readonly status?: 'notLoggedIn' | 'loggedIn';
    readonly authenticationRequired?: boolean;
    /** The server's "Allow Readonly Access" setting (read access without a login), not this login's level. */
    readonly readOnlyAccess?: boolean;
    /** This login's level: "admin", "readwrite" or "readonly". */
    readonly userLevel?: string;
    readonly username?: string;
    readonly [key: string]: unknown;
  };
}

export interface ApiError {
  readonly code: 'unauthorized' | 'validation-failed' | 'conflict' | 'timeout' | 'unknown';
  readonly message: string;
}

export interface AiTokenUsage {
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  /** After lookups: the tokens of the answer itself, without the rounds before it. */
  readonly answerTokens?: number;
}

/** One lookup the model made, or the first search made for it. */
export interface AiLookup {
  readonly name: string;
  /** What it was about, in words. */
  readonly about: string;
  readonly automatic?: boolean;
  /** Made in an attempt that came to nothing, before the one that answered. */
  readonly earlier?: boolean;
  /** What came back, as the model saw it. */
  readonly result: string;
}

/** Whether the model looks readings up, as reported by `/ai/status`. */
export interface AiLookupStatus {
  readonly enabled: boolean;
  /** Why they cannot be used although they are on. */
  readonly problem?: string;
  /** Whether they may read history: another server's only with history switched on. */
  readonly readsHistory?: boolean;
}

export interface AiBridgeResponse {
  readonly answer: string;
  readonly model: string;
  readonly createdAt: string;
  readonly usage?: AiTokenUsage;
  readonly performance?: AiPerformance;
}

export interface AiChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
}

/** One historical series, as summarized for the model. */
export interface AiHistorySeries {
  /** Aggregation the History API applied, e.g. `average`. */
  readonly method?: string;
  /** Non-null points the provider returned, before down-sampling. */
  readonly count: number;
  readonly min?: number;
  readonly max?: number;
  readonly first?: number;
  readonly last?: number;
  readonly average?: number;
  /** `[ISO timestamp, value]`, oldest first. Absent when trimmed to fit. */
  readonly samples?: ReadonlyArray<readonly [string | undefined, unknown]>;
}

export interface AiHistoryContext {
  readonly from: string;
  readonly to: string;
  readonly resolutionSeconds: number;
  readonly requestedPaths?: readonly string[];
  readonly context?: string;
  readonly provider?: string;
  readonly series?: Record<string, AiHistorySeries>;
  readonly unavailablePaths?: readonly string[];
  /** Present when history could not be read, or came back empty. */
  readonly message?: string;
}

export interface AiRequestContext {
  readonly serverId?: string;
  readonly aiDataPaths?: readonly string[];
  readonly selectedData?: Record<string, unknown>;
  readonly history?: AiHistoryContext;
}

/** The last history read, as reported by `/ai/status`. */
export interface AiHistoryFetchStatus {
  readonly at: string;
  readonly ok: boolean;
  readonly requestedPaths?: readonly string[];
  readonly seriesCount?: number;
  readonly message?: string;
}

export interface AiHistoryStatus {
  readonly enabled: boolean;
  readonly paths: readonly string[];
  /** True when the paths are reused from the live selection, not stored. */
  readonly derived?: boolean;
  readonly durationSeconds: number;
  readonly resolutionSeconds: number;
  readonly samples: number;
  readonly serverUrl: string;
  readonly provider?: string;
  readonly lastFetch?: AiHistoryFetchStatus;
}

export type AcceleratorState = 'gpu' | 'partial' | 'cpu' | 'not-loaded' | 'unknown';

export interface JetsonPowerMode {
  readonly id: number;
  readonly name?: string;
  readonly isMaximum: boolean;
  readonly maximumId?: number;
  readonly maximumName?: string;
}

/** Read from the Tegra GPU's device-tree node name; there is no nvidia-smi on L4T. */
export interface JetsonGpu {
  /** Device-tree node, e.g. `gv11b` (Xavier) or `ga10b` (Orin). */
  readonly node: string;
  readonly architecture: string;
  readonly computeCapability: number;
}

export interface JetsonTelemetry {
  readonly present: boolean;
  readonly model?: string;
  readonly l4tVersion?: string;
  readonly gpu?: JetsonGpu;
  readonly powerMode?: JetsonPowerMode;
  readonly gpuLoadPercent?: number;
  readonly gpuClockHz?: number;
  readonly gpuMaxClockHz?: number;
  readonly gpuTemperatureC?: number;
  readonly warnings?: readonly string[];
  readonly message?: string;
}

export interface AcceleratorAutoTune {
  readonly enabled: boolean;
  readonly tuned: boolean;
  readonly numCtx?: number;
  readonly numGpu?: number;
  readonly reason?: string;
}

export interface KvCacheHint {
  /** True when the backend already runs a quantized KV cache. */
  readonly quantized: boolean;
  readonly savingBytes?: number;
  readonly numCtx?: number;
  readonly likelyCacheType?: string;
  readonly observedOverheadBytes?: number;
  readonly message: string;
}

export interface AcceleratorStatus {
  /** False when the backend cannot report a CPU/GPU split (TensorRT-LLM). */
  readonly supported: boolean;
  readonly state: AcceleratorState;
  readonly model?: string;
  readonly totalBytes?: number;
  readonly vramBytes?: number;
  readonly vramRatio?: number;
  readonly expiresAt?: string;
  readonly loadedModels?: number;
  readonly message: string;
  readonly autoTune?: AcceleratorAutoTune;
  readonly cache?: KvCacheHint;
  readonly jetson?: JetsonTelemetry;
}

export interface AiPerformance {
  readonly totalMs?: number;
  readonly loadMs?: number;
  readonly promptEvalMs?: number;
  readonly evalMs?: number;
  readonly tokensPerSecond?: number;
}
