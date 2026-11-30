import { isObject } from '@kaki/shared';

/** One chat message sent to the model. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Options for one completion call. */
export interface CompleteOptions {
  /** Ask the model for a single JSON object. */
  json?: boolean;
  /** Ask for a reply shaped by this JSON schema instead of plain JSON mode. */
  schema?: { name: string; schema: Record<string, unknown> };
  signal?: AbortSignal;
  /** Sampling temperature; defaults to 0 so analysis is repeatable. Conversation wants more. */
  temperature?: number;
  /** Optional reasoning effort override for models that support it (e.g. 'none' on DeepSeek for fast classification). */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  /** Output token ceiling for bounded paid calls. */
  maxTokens?: number;
}

/** The token counts one completion call reports. */
export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

interface OpenAiLlm extends LlmClient {
  completeWithUsage(messages: ChatMessage[], options?: CompleteOptions): Promise<{ content: string; usage?: CompletionUsage }>;
}

/** The shared LLM client every module uses; the fake one stands in for it in tests. */
export interface LlmClient {
  complete(messages: ChatMessage[], options?: CompleteOptions): Promise<string>;
  /** The reply as it is written, piece by piece; absent on clients that cannot stream. */
  stream?(messages: ChatMessage[], options?: CompleteOptions): AsyncIterable<string>;
  /** The backup model on its own, so a caller can go straight to it after a stalled first sentence. */
  fallbackStream?(messages: ChatMessage[], options?: CompleteOptions): AsyncIterable<string>;
}

/** An LLM call that failed: HTTP error, timeout, or an unusable reply. */
export class LlmError extends Error {}

/** Settings for an OpenAI-compatible chat completions endpoint (such as the school gateway). */
interface OpenAiLlmOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Whole-request timeout for `complete`; streaming uses the chunk deadlines below instead. */
  timeoutMs?: number;
  /** How long a stream waits for its first content chunk. */
  firstChunkMs?: number;
  /** How long a stream waits between content chunks before it is treated as stalled. */
  idleMs?: number;
  /** Generous whole-reply safety cap for a stream, so a slow trickle cannot run forever. */
  streamSafetyMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Whether the model accepts `reasoning_effort`. Unset keeps the old rule: only model names
   * containing "deepseek". Set it explicitly when the same model is served under another name.
   */
  reasoningControl?: boolean;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_FIRST_CHUNK_MS = 12_000;
const DEFAULT_IDLE_MS = 10_000;
const DEFAULT_STREAM_SAFETY_MS = 60_000;

/** Read a positive whole number, and name the variable in the error when it is malformed. */
function positiveIntegerFromEnv(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`Invalid ${name}: ${raw}`);
  return value;
}

/** Read a true/false (or 1/0) switch, and name the variable in the error when it is malformed. */
export function reasoningControlFromEnv(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'true':
    case '1':
      return true;
    case 'false':
    case '0':
      return false;
    default:
      throw new Error(`Invalid ${name}: ${raw} (expected true/false or 1/0)`);
  }
}

/** Text shaped like an OpenAI-style key (`sk-...`, long enough to be a real secret). */
const KEY_SHAPED = /\bsk-[A-Za-z0-9_-]{4,}/g;

/** A `Bearer <token>` authorization value, however the provider echoes it back. */
const BEARER_TOKEN = /\bBearer\s+\S+/gi;

/**
 * Remove configured API keys and key-shaped text (`sk-...`, `Bearer <token>`) from a message so a
 * provider error body can never carry a credential into a thrown error, a log or a task card.
 * A literal key is only removed whole: real API keys are long strings, and dropping a short
 * placeholder (a single letter in a test key) would garble ordinary error text instead.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.trim().length < 8) continue;
    redacted = redacted.split(secret).join('[redacted]');
  }
  return redacted.replace(KEY_SHAPED, '[redacted]').replace(BEARER_TOKEN, 'Bearer [redacted]');
}

/** The single warning logged when the fallback takes over; it never includes URLs, keys or headers. */
function fallbackWarning(primaryModel: string, error: unknown, fallbackModel: string): string {
  const detail = redactSecrets(error instanceof Error ? error.message : String(error), []).slice(0, 200);
  return `[llm-fallback] primary ${primaryModel} failed: ${detail}; using ${fallbackModel}`;
}

/** Parse a JSON reply, dropping any Markdown code fence the model wrapped around it. */
export function parseJsonReply(text: string): unknown {
  const match = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return JSON.parse((match === null ? text : match[1]!).trim());
}

/**
 * Tell a model the reply shape in a system message when it cannot take the schema as
 * `response_format.json_schema`: the response_format fallback loses the shape otherwise.
 */
function withSchemaInstruction(
  messages: ChatMessage[],
  schema: { name: string; schema: Record<string, unknown> },
): ChatMessage[] {
  return [
    ...messages,
    {
      role: 'system',
      content: `Reply with only a JSON object that matches this JSON Schema:\n${JSON.stringify(schema.schema)}`,
    },
  ];
}

// Pull choices[0].message.content out of a chat completions reply.
function contentOf(body: unknown): string | undefined {
  if (!isObject(body) || !Array.isArray(body.choices)) return undefined;
  const [first] = body.choices as unknown[];
  if (!isObject(first) || !isObject(first.message)) return undefined;
  return typeof first.message.content === 'string' ? first.message.content : undefined;
}

function usageOf(body: unknown): CompletionUsage | undefined {
  if (!isObject(body) || !isObject(body.usage)) return undefined;
  const { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens } = body.usage;
  if (![promptTokens, completionTokens, totalTokens].every((n) => Number.isSafeInteger(n) && (n as number) >= 0)) return undefined;
  return { promptTokens: promptTokens as number, completionTokens: completionTokens as number, totalTokens: totalTokens as number };
}

interface StreamDelta {
  content?: string;
  /** Some gateways stream the model's thinking in its own field before any answer. */
  reasoning?: string;
  finishReason?: string;
}

// Pull the useful parts of one streamed chunk.
function deltaOf(chunk: unknown): StreamDelta | undefined {
  if (!isObject(chunk) || !Array.isArray(chunk.choices)) return undefined;
  const [first] = chunk.choices as unknown[];
  if (!isObject(first)) return undefined;
  const delta = isObject(first.delta) ? first.delta : {};
  return {
    content: typeof delta.content === 'string' ? delta.content : undefined,
    reasoning: typeof delta.reasoning_content === 'string' ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning : undefined,
    finishReason: typeof first.finish_reason === 'string' ? first.finish_reason : undefined,
  };
}

// A gateway can report a failure inside a 200 SSE stream instead of an HTTP error.
function streamErrorOf(chunk: unknown): string | undefined {
  if (!isObject(chunk) || !isObject(chunk.error)) return undefined;
  const message = chunk.error.message;
  return typeof message === 'string' && message.trim() !== '' ? message : 'unknown error';
}

/**
 * The `data:` payloads of a server-sent-events body, however the network cuts it up. Handles
 * both line endings, comment lines, and `data:` with or without a space after the colon.
 */
export async function* serverSentData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dataOf = (line: string): string | undefined =>
    line.startsWith('data:') ? line.slice(5).replace(/^ /, '') : undefined;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r\n|\n|\r(?!\n)/);
      buffer = done ? '' : (lines.pop() ?? '');
      for (const line of done ? lines.concat(buffer) : lines) {
        const data = dataOf(line);
        if (data !== undefined && data.length > 0) yield data;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Create a client for an OpenAI-compatible `/chat/completions` endpoint. */
export function createOpenAiLlm({
  baseUrl,
  apiKey,
  model,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  firstChunkMs = DEFAULT_FIRST_CHUNK_MS,
  idleMs = DEFAULT_IDLE_MS,
  streamSafetyMs = DEFAULT_STREAM_SAFETY_MS,
  fetchImpl = fetch,
  reasoningControl,
}: OpenAiLlmOptions): OpenAiLlm {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  // A provider or proxy can echo the supplied key back in an error body; it must never leave here.
  const redact = (text: string): string => redactSecrets(text, [apiKey]);
  const controlReasoning = reasoningControl ?? /deepseek/i.test(model);
  // Not every OpenAI-compatible model accepts response_format; stop sending it once one refuses.
  let jsonModeSupported = true;
  // A model may accept plain JSON mode yet refuse a strict JSON schema; fall back once, then stay there.
  let jsonSchemaSupported = true;

  async function post(body: Record<string, unknown>, signal: AbortSignal, failureReason: () => string | undefined): Promise<Response> {
    try {
      return await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      const reason = failureReason() ?? String(error);
      throw new LlmError(`LLM request failed: ${redact(reason)}`, { cause: error });
    }
  }

  async function completeWithUsage(messages: ChatMessage[], options: CompleteOptions = {}): Promise<{ content: string; usage?: CompletionUsage }> {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
      const effort = options.reasoningEffort ?? (options.json === true && controlReasoning ? 'none' : undefined);
      const wantsSchema = options.json === true && options.schema !== undefined && jsonSchemaSupported;
      const responseFormat = options.json !== true || !jsonModeSupported
        ? undefined
        : wantsSchema
          ? {
              type: 'json_schema',
              json_schema: { name: options.schema!.name, strict: true, schema: options.schema!.schema },
            }
          : { type: 'json_object' };
      // Whenever the schema is not sent natively, the model only learns the shape from this message.
      const schemaMessages = options.schema === undefined
        ? messages
        : withSchemaInstruction(messages, options.schema);
      const request = {
        model,
        messages: responseFormat?.type === 'json_schema' ? messages : schemaMessages,
        temperature: options.temperature ?? 0,
        ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
        ...(controlReasoning && effort !== undefined ? { reasoning_effort: effort } : {}),
      };
      const fallbackRequest = { ...request, messages: schemaMessages };
      const timeoutReason = () => (timeout.aborted ? `timed out after ${timeoutMs} ms` : undefined);

      let response = await post(
        responseFormat === undefined ? request : { ...request, response_format: responseFormat },
        signal,
        timeoutReason,
      );
      let detail = response.ok ? '' : redact(await response.text().catch(() => '')).slice(0, 200);
      if (responseFormat !== undefined && response.status === 400) {
        const refusedSchema =
          responseFormat.type === 'json_schema' && /response_format|json_schema|schema/i.test(detail);
        if (refusedSchema) {
          jsonSchemaSupported = false;
          console.warn(`kaki llm: ${model} refused a JSON schema; falling back to plain JSON mode`);
          response = await post(
            jsonModeSupported ? { ...fallbackRequest, response_format: { type: 'json_object' } } : fallbackRequest,
            signal,
            timeoutReason,
          );
          detail = response.ok ? '' : redact(await response.text().catch(() => '')).slice(0, 200);
        }
        if (jsonModeSupported && response.status === 400 && detail.includes('response_format')) {
          jsonModeSupported = false;
          response = await post(fallbackRequest, signal, timeoutReason);
          detail = response.ok ? '' : redact(await response.text().catch(() => '')).slice(0, 200);
        }
      }

      if (!response.ok) {
        throw new LlmError(`LLM request failed with HTTP ${response.status}: ${redact(detail)}`);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        throw new LlmError('LLM reply is not valid JSON', { cause: error });
      }
      const content = contentOf(body);
      if (content === undefined) throw new LlmError('LLM reply has no message content');
      return { content, usage: usageOf(body) };
  }

  return {
    completeWithUsage,
    async complete(messages, options) { return (await completeWithUsage(messages, options)).content; },
    async *stream(messages, options = {}) {
      const deadline = new AbortController();
      let deadlineReason: string | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const clearDeadline = (): void => {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      };
      const armDeadline = (ms: number, reason: string): void => {
        clearDeadline();
        deadlineTimer = setTimeout(() => {
          deadlineReason = reason;
          deadline.abort();
        }, ms);
        deadlineTimer.unref?.();
      };
      const overallTimer = setTimeout(() => {
        if (deadline.signal.aborted) return;
        deadlineReason = `the reply took longer than ${streamSafetyMs} ms`;
        deadline.abort();
      }, streamSafetyMs);
      overallTimer.unref?.();
      const signal = AbortSignal.any(options.signal === undefined ? [deadline.signal] : [deadline.signal, options.signal]);
      const isBoundedAssessment =
        controlReasoning &&
        messages[0]?.role === 'system' &&
        messages[0].content.includes('[KAKI_PROPOSAL_ASSESSMENT]');
      const effort = options.reasoningEffort ?? (isBoundedAssessment ? 'none' : undefined);
      const request = {
        model,
        messages,
        temperature: options.temperature ?? 0,
        stream: true,
        ...(controlReasoning && effort !== undefined ? { reasoning_effort: effort } : {}),
      };

      let firstChunkSeen = false;
      let sawContent = false;
      let sawReasoning = false;
      let finishReason: string | undefined;
      try {
        armDeadline(firstChunkMs, `the first chunk did not arrive within ${firstChunkMs} ms`);
        const response = await post(request, signal, () => (deadline.signal.aborted ? deadlineReason : undefined));
        if (!response.ok) {
          const detail = redact(await response.text().catch(() => '')).slice(0, 200);
          throw new LlmError(`LLM request failed with HTTP ${response.status}: ${redact(detail)}`);
        }
        if (response.body === null) throw new LlmError('LLM reply has no body');

        const chunks = serverSentData(response.body)[Symbol.asyncIterator]();
        const finish = (): void => {
          if (sawContent) return;
          throw new LlmError(
            sawReasoning
              ? `LLM stream ended without content (reasoning only${finishReason === undefined ? '' : `, finish_reason=${finishReason}`})`
              : `LLM stream ended without content${finishReason === undefined ? '' : ` (finish_reason=${finishReason})`}`,
          );
        };
        for (;;) {
          if (firstChunkSeen) armDeadline(idleMs, `the reply stalled for ${idleMs} ms between chunks`);
          const next = await chunks.next();
          if (next.done === true) {
            finish();
            return;
          }
          const data = next.value;
          if (data === '[DONE]') {
            finish();
            return;
          }
          let piece: unknown;
          try {
            piece = JSON.parse(data);
          } catch {
            continue; // a keep-alive or a partial line the gateway garbled: skip it
          }
          const streamError = streamErrorOf(piece);
          if (streamError !== undefined) throw new LlmError(`LLM stream error: ${redact(streamError)}`);
          const delta = deltaOf(piece);
          if (delta === undefined) continue;
          if (delta.finishReason !== undefined) finishReason = delta.finishReason;
          if (delta.reasoning !== undefined && delta.reasoning.length > 0) {
            // Thinking is progress: keep the stream alive, but never say it aloud.
            clearDeadline();
            firstChunkSeen = true;
            sawReasoning = true;
          }
          if (delta.content === undefined || delta.content.length === 0) continue;
          // Do not run the gap timer while the caller is playing what we just gave it.
          clearDeadline();
          firstChunkSeen = true;
          sawContent = true;
          yield delta.content;
        }
      } catch (error) {
        if (error instanceof LlmError) throw error;
        // The caller stopping the stream is not a failure; anything else is.
        if (options.signal?.aborted === true) return;
        const reason = deadline.signal.aborted && deadlineReason !== undefined ? deadlineReason : String(error);
        throw new LlmError(`LLM stream failed: ${redact(reason)}`, { cause: error });
      } finally {
        clearDeadline();
        clearTimeout(overallTimer);
      }
    },
  };
}

/** A scripted LLM for tests: records every call and answers with `respond`. */
interface FakeLlm extends LlmClient {
  calls: ChatMessage[][];
  /** The options each call carried, so tests can check things like the requested schema. */
  callOptions: Array<CompleteOptions | undefined>;
}

/** Create a fake LLM; `respond` may return text or throw to simulate an outage. */
export function createFakeLlm(
  respond: (messages: ChatMessage[], call: number) => string | Promise<string>,
): FakeLlm {
  const calls: ChatMessage[][] = [];
  const callOptions: Array<CompleteOptions | undefined> = [];
  return {
    calls,
    callOptions,
    async complete(messages, options) {
      calls.push(messages);
      callOptions.push(options);
      return respond(messages, calls.length - 1);
    },
  };
}

/** The LLM providers. A slot names one of these; only the backup may name `none`. */
export type LlmProviderName = 'soclaas' | 'deepseek' | 'openai';

interface ProviderDefinition {
  keyName: string;
  baseEnvName: string;
  modelEnvName: string;
  smartModelEnvName: string;
  reasoningEnvName: string;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultSmartModel: string | ((env: NodeJS.ProcessEnv) => string);
  defaultReasoningControl: boolean;
}

const LLM_PROVIDERS: Record<LlmProviderName, ProviderDefinition> = {
  soclaas: {
    keyName: 'SOCLAAS_LLM_API_KEY',
    baseEnvName: 'SOCLAAS_LLM_BASE_URL',
    modelEnvName: 'SOCLAAS_LLM_MODEL',
    smartModelEnvName: 'SOCLAAS_LLM_SMART_MODEL',
    reasoningEnvName: 'SOCLAAS_LLM_REASONING_CONTROL',
    defaultBaseUrl: 'https://soclaas-api.comp.nus.edu.sg/v1',
    defaultModel: 'qwen3.6:35b',
    defaultSmartModel: 'x-test-2',
    defaultReasoningControl: true,
  },
  deepseek: {
    keyName: 'FEIFEI_DEEPSEEK_API_KEY',
    baseEnvName: 'DEEPSEEK_LLM_BASE_URL',
    modelEnvName: 'DEEPSEEK_LLM_MODEL',
    smartModelEnvName: 'DEEPSEEK_LLM_SMART_MODEL',
    reasoningEnvName: 'DEEPSEEK_LLM_REASONING_CONTROL',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    defaultSmartModel: 'deepseek-flash',
    defaultReasoningControl: true,
  },
  openai: {
    keyName: 'OPENAI_API_KEY',
    baseEnvName: 'OPENAI_BASE_URL',
    modelEnvName: 'OPENAI_LLM_MODEL',
    smartModelEnvName: 'OPENAI_LLM_SMART_MODEL',
    reasoningEnvName: 'OPENAI_LLM_REASONING_CONTROL',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    defaultSmartModel: (env) => env.OPENAI_LLM_MODEL?.trim() || 'gpt-4o',
    defaultReasoningControl: false,
  },
};

/** One provider's fully-resolved settings. */
export interface LlmProviderSettings {
  name: LlmProviderName;
  baseUrl: string;
  apiKey: string;
  model: string;
  smartModel: string;
  reasoningControl: boolean;
}

/** The old slot setting names, and the provider setting that replaces each. */
const OLD_LLM_ENV_NAMES: Record<string, string> = {
  KAKI_LLM_BASE_URL: 'OPENAI_BASE_URL, SOCLAAS_LLM_BASE_URL or DEEPSEEK_LLM_BASE_URL',
  KAKI_LLM_API_KEY: 'SOCLAAS_LLM_API_KEY, FEIFEI_DEEPSEEK_API_KEY or OPENAI_API_KEY',
  KAKI_LLM_MODEL: 'OPENAI_LLM_MODEL, SOCLAAS_LLM_MODEL or DEEPSEEK_LLM_MODEL',
  KAKI_LLM_REASONING_CONTROL:
    'OPENAI_LLM_REASONING_CONTROL, SOCLAAS_LLM_REASONING_CONTROL or DEEPSEEK_LLM_REASONING_CONTROL',
  KAKI_LLM_FALLBACK_BASE_URL: 'DEEPSEEK_LLM_BASE_URL',
  KAKI_LLM_FALLBACK_API_KEY: 'FEIFEI_DEEPSEEK_API_KEY',
  KAKI_LLM_FALLBACK_MODEL: 'DEEPSEEK_LLM_MODEL',
  KAKI_LLM_FALLBACK_REASONING_CONTROL: 'DEEPSEEK_LLM_REASONING_CONTROL',
  KAKI_EMBED_BASE_URL: 'SOCLAAS_LLM_BASE_URL or OPENAI_BASE_URL',
  KAKI_EMBED_API_KEY: 'SOCLAAS_LLM_API_KEY or OPENAI_API_KEY',
  KAKI_NOTETAKER_LLM_BASE_URL:
    "the main provider's base URL (OPENAI_BASE_URL, SOCLAAS_LLM_BASE_URL or DEEPSEEK_LLM_BASE_URL)",
  KAKI_NOTETAKER_LLM_API_KEY:
    "the main provider's key (SOCLAAS_LLM_API_KEY, FEIFEI_DEEPSEEK_API_KEY or OPENAI_API_KEY)",
  KAKI_NOTETAKER_LLM_MODEL: 'SOCLAAS_LLM_SMART_MODEL, DEEPSEEK_LLM_SMART_MODEL or OPENAI_LLM_SMART_MODEL',
  KAKI_NOTETAKER_LLM_TIMEOUT_MS: 'KAKI_LLM_SMART_TIMEOUT_MS',
  KAKI_NOTETAKER_LLM_REASONING_CONTROL:
    "the main provider's switch (SOCLAAS_LLM_REASONING_CONTROL, DEEPSEEK_LLM_REASONING_CONTROL or OPENAI_LLM_REASONING_CONTROL)",
};

/** Throw when an old slot setting is still present: it must never be silently ignored. */
export function rejectOldLlmEnv(env: NodeJS.ProcessEnv = process.env): void {
  const found = Object.keys(OLD_LLM_ENV_NAMES).filter((name) => (env[name] ?? '').trim() !== '');
  if (found.length === 0) return;
  throw new Error(
    `kaki llm: ${found
      .map((name) => `${name} is no longer used; use ${OLD_LLM_ENV_NAMES[name]}`)
      .join('; ')}`,
  );
}

/** True when the value names an LLM provider. */
export function isLlmProviderName(value: string): value is LlmProviderName {
  return value === 'soclaas' || value === 'deepseek' || value === 'openai';
}

function slotFromEnv(
  raw: string | undefined,
  name: string,
  fallback: LlmProviderName | 'none',
  allowNone: boolean,
): LlmProviderName | 'none' {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === '') return fallback;
  if (allowNone && value === 'none') return 'none';
  if (isLlmProviderName(value)) return value;
  throw new Error(
    `Invalid ${name}: ${raw} (choose ${allowNone ? 'soclaas, deepseek, openai or none' : 'soclaas, deepseek or openai'})`,
  );
}

function hasEnvValue(raw: string | undefined): boolean {
  return (raw ?? '').trim() !== '';
}

/** Which provider fills the main and backup slots. */
export function llmSlotsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { main: LlmProviderName; backup: LlmProviderName | 'none' } {
  const hasSoclaas = hasEnvValue(env.SOCLAAS_LLM_API_KEY);
  const hasOpenAi = hasEnvValue(env.OPENAI_API_KEY);
  const hasDeepSeek = hasEnvValue(env.FEIFEI_DEEPSEEK_API_KEY);

  let defaultMain: LlmProviderName = 'soclaas';
  let defaultBackup: LlmProviderName | 'none' = 'deepseek';

  if (hasOpenAi && !hasSoclaas) {
    defaultMain = 'openai';
    defaultBackup = hasDeepSeek ? 'deepseek' : 'none';
  } else if (hasDeepSeek && !hasSoclaas && !hasOpenAi) {
    defaultMain = 'deepseek';
    defaultBackup = 'none';
  } else if (hasSoclaas && !hasDeepSeek) {
    defaultBackup = hasOpenAi ? 'openai' : 'none';
  }

  const main = slotFromEnv(env.KAKI_LLM_MAIN, 'KAKI_LLM_MAIN', defaultMain, false) as LlmProviderName;
  if (hasEnvValue(env.KAKI_LLM_MAIN) && !hasEnvValue(env.KAKI_LLM_BACKUP)) {
    if (!hasSoclaas && !hasOpenAi && !hasDeepSeek) {
      defaultBackup = 'deepseek';
    } else if (main === 'openai') {
      defaultBackup = hasDeepSeek ? 'deepseek' : hasSoclaas ? 'soclaas' : 'none';
    } else if (main === 'deepseek') {
      defaultBackup = hasSoclaas ? 'soclaas' : hasOpenAi ? 'openai' : 'none';
    } else {
      defaultBackup = hasDeepSeek ? 'deepseek' : hasOpenAi ? 'openai' : 'none';
    }
  }

  return {
    main,
    backup: slotFromEnv(env.KAKI_LLM_BACKUP, 'KAKI_LLM_BACKUP', defaultBackup, true),
  };
}

/** The secret setting name one provider needs. */
export function llmProviderKeyName(name: LlmProviderName): string {
  return LLM_PROVIDERS[name].keyName;
}

/** One provider's settings with its defaults; throws when its secret is missing. */
export function providerSettings(
  name: LlmProviderName,
  env: NodeJS.ProcessEnv = process.env,
): LlmProviderSettings {
  const definition = LLM_PROVIDERS[name];
  const apiKey = env[definition.keyName]?.trim();
  if (apiKey === undefined || apiKey === '') {
    throw new Error(`kaki llm: ${definition.keyName} is not set (needed by the ${name} provider)`);
  }
  const defaultSmart =
    typeof definition.defaultSmartModel === 'function'
      ? definition.defaultSmartModel(env)
      : definition.defaultSmartModel;
  return {
    name,
    baseUrl: env[definition.baseEnvName]?.trim() || definition.defaultBaseUrl,
    apiKey,
    model: env[definition.modelEnvName]?.trim() || definition.defaultModel,
    smartModel: env[definition.smartModelEnvName]?.trim() || defaultSmart,
    reasoningControl:
      reasoningControlFromEnv(env[definition.reasoningEnvName], definition.reasoningEnvName) ??
      definition.defaultReasoningControl,
  };
}

/** Every secret the chosen main and backup slots need. */
export function requiredLlmSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const slots = llmSlotsFromEnv(env);
  const names = new Set<string>([LLM_PROVIDERS[slots.main].keyName]);
  if (slots.backup !== 'none') names.add(LLM_PROVIDERS[slots.backup].keyName);
  return [...names];
}

/**
 * The startup check: reject old slot names, validate the slot choices, and name every missing
 * provider secret. A warning is not enough: a chosen provider without its key cannot run.
 */
export function assertLlmEnv(
  env: NodeJS.ProcessEnv = process.env,
): { main: LlmProviderName; backup: LlmProviderName | 'none' } {
  rejectOldLlmEnv(env);
  const slots = llmSlotsFromEnv(env);
  const missing = requiredLlmSecrets(env).filter((name) => (env[name] ?? '').trim() === '');
  if (missing.length > 0) {
    throw new Error(
      `kaki llm: missing required provider secrets: ${missing.join(', ')}. Set them, or choose providers with KAKI_LLM_MAIN / KAKI_LLM_BACKUP (the backup may be "none"); see .env.example.`,
    );
  }
  return slots;
}

const DEFAULT_FALLBACK_COOLDOWN_MS = 60_000;

/** Timing overrides for primary-to-backup fallback cooldown. */
export interface FallbackOptions {
  cooldownMs?: number;
  now?: () => number;
}

/**
 * Wrap a main client with its backup. One failure moves the call to the backup model and cools
 * down the main client briefly so back-to-back calls skip a slow or failing primary.
 */
export function withFallback(
  primary: LlmClient,
  fallback: LlmClient,
  primaryModel: string,
  fallbackModel: string,
  { cooldownMs = DEFAULT_FALLBACK_COOLDOWN_MS, now = Date.now }: FallbackOptions = {},
): LlmClient {
  let cooldownUntil = 0;

  return {
    async complete(messages, options) {
      if (now() < cooldownUntil) {
        return await fallback.complete(messages, options);
      }
      try {
        const reply = await primary.complete(messages, options);
        cooldownUntil = 0;
        return reply;
      } catch (error) {
        if (options?.signal?.aborted === true) throw error;
        cooldownUntil = now() + cooldownMs;
        console.warn(fallbackWarning(primaryModel, error, fallbackModel));
        return await fallback.complete(messages, options);
      }
    },
    ...(fallback.stream === undefined ? {} : {
      fallbackStream(messages: ChatMessage[], options?: CompleteOptions): AsyncIterable<string> {
        return fallback.stream!(messages, options);
      },
    }),
    async *stream(messages, options) {
      if (primary.stream === undefined) {
        if (fallback.stream !== undefined) yield* fallback.stream(messages, options);
        return;
      }
      if (fallback.stream !== undefined && now() < cooldownUntil) {
        yield* fallback.stream(messages, options);
        return;
      }
      let yieldedAny = false;
      try {
        for await (const chunk of primary.stream(messages, options)) {
          if (!yieldedAny) {
            yieldedAny = true;
            cooldownUntil = 0;
          }
          yield chunk;
        }
        cooldownUntil = 0;
      } catch (error) {
        if (yieldedAny || options?.signal?.aborted === true || fallback.stream === undefined) throw error;
        cooldownUntil = now() + cooldownMs;
        console.warn(fallbackWarning(primaryModel, error, fallbackModel));
        yield* fallback.stream(messages, options);
      }
    },
  };
}

/** Which model a client should ask its providers for. */
type ModelTier = 'fast' | 'smart';

/**
 * Build a client from KAKI_LLM_MAIN and KAKI_LLM_BACKUP, using each provider's fast or smart model.
 * The backup is used automatically when the main provider fails. Returns undefined when the main
 * provider's key is absent, so a caller can still run without an LLM; startup uses assertLlmEnv to
 * refuse that in production.
 */
function clientFromEnv(
  env: NodeJS.ProcessEnv,
  tier: ModelTier,
  timeoutMs: number | undefined,
  fallbackOptions?: FallbackOptions,
): LlmClient | undefined {
  const slots = llmSlotsFromEnv(env);
  const firstChunkMs = positiveIntegerFromEnv(env.KAKI_LLM_FIRST_CHUNK_MS, 'KAKI_LLM_FIRST_CHUNK_MS');
  const idleMs = positiveIntegerFromEnv(env.KAKI_LLM_IDLE_MS, 'KAKI_LLM_IDLE_MS');
  const envCooldownMs = positiveIntegerFromEnv(
    env.KAKI_LLM_FALLBACK_COOLDOWN_MS,
    'KAKI_LLM_FALLBACK_COOLDOWN_MS',
  );
  const modelOf = (settings: LlmProviderSettings): string =>
    tier === 'smart' ? settings.smartModel : settings.model;
  // A missing key means "no LLM configured"; a malformed setting must still throw by name.
  if ((env[llmProviderKeyName(slots.main)] ?? '').trim() === '') return undefined;
  const primarySettings = providerSettings(slots.main, env);
  const primary = createOpenAiLlm({
    baseUrl: primarySettings.baseUrl,
    apiKey: primarySettings.apiKey,
    model: modelOf(primarySettings),
    timeoutMs,
    firstChunkMs,
    idleMs,
    reasoningControl: primarySettings.reasoningControl,
  });
  if (slots.backup === 'none') return primary;
  if ((env[llmProviderKeyName(slots.backup)] ?? '').trim() === '') return primary;
  const backupSettings = providerSettings(slots.backup, env);
  const fallback = createOpenAiLlm({
    baseUrl: backupSettings.baseUrl,
    apiKey: backupSettings.apiKey,
    model: modelOf(backupSettings),
    timeoutMs,
    firstChunkMs,
    idleMs,
    reasoningControl: backupSettings.reasoningControl,
  });

  const cooldownMs = fallbackOptions?.cooldownMs ?? envCooldownMs;
  return withFallback(primary, fallback, modelOf(primarySettings), modelOf(backupSettings), {
    ...(cooldownMs === undefined ? {} : { cooldownMs }),
    ...(fallbackOptions?.now === undefined ? {} : { now: fallbackOptions.now }),
  });
}

/**
 * The fast client: AI attendees, host cues, the action fit check and the wingman. Each provider
 * uses its own fast model (its `*_LLM_MODEL`).
 */
export function llmFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fallbackOptions?: FallbackOptions,
): LlmClient | undefined {
  rejectOldLlmEnv(env);
  const timeoutMs = positiveIntegerFromEnv(env.KAKI_LLM_TIMEOUT_MS, 'KAKI_LLM_TIMEOUT_MS');
  return clientFromEnv(env, 'fast', timeoutMs, fallbackOptions);
}

/**
 * The smart client: the notetaker and the task-card drafting modules. Each provider uses its own
 * smart model (its `*_LLM_SMART_MODEL`), and it has its own timeout so a longer analysis can finish.
 */
export function smartLlmFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fallbackOptions?: FallbackOptions,
): LlmClient | undefined {
  rejectOldLlmEnv(env);
  const timeoutMs = positiveIntegerFromEnv(
    env.KAKI_LLM_SMART_TIMEOUT_MS ?? env.KAKI_LLM_TIMEOUT_MS,
    'KAKI_LLM_SMART_TIMEOUT_MS',
  );
  return clientFromEnv(env, 'smart', timeoutMs, fallbackOptions);
}
