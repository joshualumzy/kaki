import {
  llmProviderKeyName,
  llmSlotsFromEnv,
  providerSettings,
  redactSecrets,
  rejectOldLlmEnv,
} from '../../services/llm';

const EMBED_TIMEOUT_MS = 120_000;
const CHAT_TIMEOUT_MS = 120_000;
const EMBED_BATCH_SIZE = 16;

/** OpenAI-compatible chat and optional embedding settings for workspace search. */
export interface GatewayConfig {
  baseUrl: string;
  apiKey: string;
  embedBaseUrl?: string;
  embedApiKey?: string;
  chatModel: string;
  embedModel?: string;
  /** Ask the model for this many dimensions (models that can shorten their output, e.g. qwen3-embedding). */
  embedDimensions?: number;
}

/** Supported embedding providers, or `'none'` for Postgres full-text search only. */
export type EmbedProviderSetting = 'soclaas' | 'openai' | 'none';

const DEFAULT_SOCLAAS_EMBED_MODEL = 'qwen3-embedding';
const DEFAULT_OPENAI_EMBED_MODEL = 'text-embedding-3-small';

/** The official OpenAI endpoint is the only chat base URL known to also serve embeddings by default. */
function isOfficialOpenAiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).host === 'api.openai.com';
  } catch {
    return false;
  }
}

function parseEmbedProvider(raw: string | undefined): EmbedProviderSetting | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === '') return undefined;
  if (value === 'soclaas' || value === 'openai' || value === 'none') return value;
  throw new Error(`Invalid KAKI_EMBED_PROVIDER: ${raw} (choose soclaas, openai or none)`);
}

/** True when `config` carries an active embedding endpoint and key. */
export function embeddingsEnabled(config: GatewayConfig | undefined): boolean {
  return (
    config !== undefined &&
    typeof config.embedBaseUrl === 'string' &&
    config.embedBaseUrl.trim() !== '' &&
    typeof config.embedApiKey === 'string' &&
    config.embedApiKey.trim() !== ''
  );
}

/** The missing secret names: only the chosen main LLM provider's key is required for search. */
export function missingGatewayEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const slots = llmSlotsFromEnv(env);
  const key = llmProviderKeyName(slots.main);
  return (env[key] ?? '').trim() === '' ? [key] : [];
}

/** Read the gateway settings, or undefined when the main LLM key is not configured. */
export function gatewayConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig | undefined {
  rejectOldLlmEnv(env);
  const embedProvider = parseEmbedProvider(env.KAKI_EMBED_PROVIDER);
  const rawDimensions = env.KAKI_EMBED_DIMENSIONS?.trim();
  if (rawDimensions !== undefined && rawDimensions !== '') {
    parseEmbedDimensions(rawDimensions);
  }
  if (missingGatewayEnv(env).length > 0) return undefined;
  const slots = llmSlotsFromEnv(env);
  const chat = providerSettings(slots.main, env);

  const hasSoclaas = (env.SOCLAAS_LLM_API_KEY ?? '').trim() !== '';
  const hasOpenAi = (env.OPENAI_API_KEY ?? '').trim() !== '';

  let embedBaseUrl: string | undefined;
  let embedApiKey: string | undefined;
  let embedModel: string | undefined;
  let embedDimensions: number | undefined;

  if (embedProvider === 'none') {
    embedBaseUrl = undefined;
    embedApiKey = undefined;
  } else if ((embedProvider === undefined || embedProvider === 'soclaas') && hasSoclaas) {
    const soclaas = providerSettings('soclaas', env);
    embedBaseUrl = soclaas.baseUrl.replace(/\/+$/, '');
    embedApiKey = soclaas.apiKey;
    embedModel = env.KAKI_EMBED_MODEL?.trim() || DEFAULT_SOCLAAS_EMBED_MODEL;
    embedDimensions = parseEmbedDimensions(rawDimensions || '1024');
  } else if ((embedProvider === undefined || embedProvider === 'openai') && hasOpenAi) {
    const openai = providerSettings('openai', env);
    // A custom chat endpoint may not serve text-embedding-3-small, so embeddings only start by
    // default on the official api.openai.com; elsewhere they need an explicit opt-in, and search
    // stays on Postgres full-text with one message saying how to turn them on.
    const autoEmbedAllowed =
      isOfficialOpenAiBaseUrl(openai.baseUrl) || (env.KAKI_EMBED_MODEL?.trim() ?? '') !== '';
    if (embedProvider === 'openai' || autoEmbedAllowed) {
      embedBaseUrl = openai.baseUrl.replace(/\/+$/, '');
      embedApiKey = openai.apiKey;
      embedModel = env.KAKI_EMBED_MODEL?.trim() || DEFAULT_OPENAI_EMBED_MODEL;
      embedDimensions = parseEmbedDimensions(rawDimensions || '1024');
    } else {
      console.info(
        'kaki knowledge: OPENAI_BASE_URL is a custom endpoint, so company search runs Postgres full-text only. ' +
          'Set KAKI_EMBED_PROVIDER=openai (and KAKI_EMBED_MODEL if the endpoint serves another embedding model) to enable embeddings.',
      );
    }
  }

  // An explicitly chosen provider whose key is absent must not silently degrade to full-text search.
  if (embedBaseUrl === undefined && embedProvider !== undefined && embedProvider !== 'none') {
    console.warn(
      `kaki knowledge: KAKI_EMBED_PROVIDER=${embedProvider} is set but ${llmProviderKeyName(embedProvider)} is missing or empty; company search runs Postgres full-text only.`,
    );
  }

  return {
    baseUrl: chat.baseUrl.replace(/\/+$/, ''),
    apiKey: chat.apiKey,
    embedBaseUrl,
    embedApiKey,
    chatModel: chat.model,
    ...(embedModel === undefined ? {} : { embedModel }),
    ...(embedDimensions === undefined ? {} : { embedDimensions }),
  };
}

function parseEmbedDimensions(raw: string): number {
  const value = Number(raw);
  if (value !== 1024) {
    throw new Error(`KAKI_EMBED_DIMENSIONS must be 1024 (the stored vector size), got "${raw}"`);
  }
  return value;
}

function requireConfig(config: GatewayConfig | undefined): GatewayConfig {
  if (config === undefined) {
    throw new Error(
      `Company search needs the main LLM provider's key (${missingGatewayEnv().join(', ') || 'not configured'})`,
    );
  }
  return config;
}

async function postJson<T>(
  config: GatewayConfig,
  path: string,
  body: unknown,
  label: string,
  timeoutMs: number,
): Promise<T> {
  // The configured keys must never ride out in an error message, whatever the gateway echoes back.
  const redact = (text: string): string =>
    redactSecrets(text, [config.apiKey, config.embedApiKey].filter((key): key is string => typeof key === 'string'));
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      redact(`${label}: request to ${path} failed: ${error instanceof Error ? error.message : String(error)}`),
      { cause: error },
    );
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} ${response.statusText}: ${redact(text).slice(0, 500)}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`${label}: response was not JSON: ${redact(text).slice(0, 200)}`, { cause: error });
  }
}

interface EmbeddingResponse {
  data?: Array<{ embedding?: number[]; index?: number }>;
}

function isEmbedding(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === 1024 &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

/** Embed a batch of texts with the configured model, preserving input order. */
export async function embedTexts(
  rawConfig: GatewayConfig | undefined,
  texts: string[],
): Promise<number[][]> {
  const config = requireConfig(rawConfig);
  if (!embeddingsEnabled(config)) {
    throw new Error('Company search embeddings are disabled (no embedding provider configured)');
  }
  if (texts.length === 0) return [];

  const embedConfig: GatewayConfig = {
    ...config,
    baseUrl: config.embedBaseUrl!,
    apiKey: config.embedApiKey!,
  };
  const result: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
    const response = await postJson<EmbeddingResponse>(
      embedConfig,
      '/embeddings',
      {
        model: config.embedModel,
        input: batch,
        ...(config.embedDimensions ? { dimensions: config.embedDimensions } : {}),
      },
      'Company search embeddings',
      EMBED_TIMEOUT_MS,
    );
    if (!Array.isArray(response.data) || response.data.length !== batch.length) {
      throw new Error(
        `Company search embeddings: expected ${batch.length} vectors, got ${response.data?.length ?? 'none'}`,
      );
    }
    const ordered = [...response.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    for (const entry of ordered) {
      if (!isEmbedding(entry.embedding)) {
        throw new Error('Company search embeddings: gateway returned an invalid 1024-dimension vector');
      }
      result.push(entry.embedding);
    }
  }
  return result;
}

/** Embed one text. */
export async function embedText(config: GatewayConfig | undefined, text: string): Promise<number[]> {
  const [embedding] = await embedTexts(config, [text]);
  if (embedding === undefined) throw new Error('Company search embeddings: gateway returned no vector');
  return embedding;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

/** Ask the chat model for a completion and return its text. */
export async function chatComplete(
  rawConfig: GatewayConfig | undefined,
  prompt: string,
  system = 'You answer questions about a fictional company using only the supplied records.',
): Promise<string> {
  const config = requireConfig(rawConfig);
  const response = await postJson<ChatResponse>(
    config,
    '/chat/completions',
    {
      model: config.chatModel,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    },
    'Company search chat',
    CHAT_TIMEOUT_MS,
  );
  const content = response.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('Company search chat: gateway returned no message content');
  }
  return content;
}
