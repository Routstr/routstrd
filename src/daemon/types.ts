export type ExposedModel = {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
};

export type UsageData = {
  promptTokens: number;
  completionTokens: number;
  /** Image count reported by SDK 0.5.2+; absent for token-only/older entries. */
  outputImages?: number;
  totalTokens: number;
  cost: number;
  satsCost: number;
  provider?: string;
  inputMsats?: number;
  outputMsats?: number;
  totalMsats?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
};

export type UsageTrackingEntry = UsageData & {
  id: string;
  timestamp: number;
  modelId: string;
  baseUrl: string;
  requestId: string;
  client?: string;
  sessionId?: string;
  tags?: string[];
};
