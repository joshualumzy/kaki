import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  embeddingsEnabled,
  embedTexts,
  gatewayConfigFromEnv,
  missingGatewayEnv,
} from '../../src/wingman/knowledge/gateway';
import { missingSearchEnv } from '../../src/wingman/module';

const baseEnv = { SOCLAAS_LLM_BASE_URL: 'http://gateway.test/v1', SOCLAAS_LLM_API_KEY: 'k' };

function mockEmbeddings(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { input: string[] };
    return new Response(
      JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: new Array(1024).fill(0.1) })) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('embedding size setting', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for 1024 dimensions by default', async () => {
    const fetchMock = mockEmbeddings();
    await embedTexts(gatewayConfigFromEnv(baseEnv), ['hello']);
    const sent = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(sent).toMatchObject({ model: 'qwen3-embedding', dimensions: 1024 });
  });

  it('asks the model for 1024 dimensions when KAKI_EMBED_DIMENSIONS=1024', async () => {
    const fetchMock = mockEmbeddings();
    const config = gatewayConfigFromEnv({ ...baseEnv, KAKI_EMBED_MODEL: 'qwen3-embedding', KAKI_EMBED_DIMENSIONS: '1024' });
    await embedTexts(config, ['hello']);
    const sent = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(sent).toMatchObject({ model: 'qwen3-embedding', dimensions: 1024 });
  });

  it('refuses any size other than the stored 1024', () => {
    expect(() => gatewayConfigFromEnv({ ...baseEnv, KAKI_EMBED_DIMENSIONS: '2560' })).toThrow(/must be 1024/);
  });
});

describe('credential redaction', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the embedding key out of a failed embeddings request', async () => {
    const key = 'plain-embed-secret-99';
    vi.stubGlobal('fetch', async () =>
      new Response(`{"error":{"message":"Invalid API key provided: ${key}"}}`, { status: 401 }));
    const config = gatewayConfigFromEnv({ ...baseEnv, SOCLAAS_LLM_API_KEY: key });

    const error = await embedTexts(config, ['hello']).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toContain('HTTP 401');
    expect(String((error as Error).message)).not.toContain(key);
  });
});

describe('gateway provider and optional embedding resolution', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('auto-enables OpenAI embeddings only on the official api.openai.com endpoint', async () => {
    const fetchMock = mockEmbeddings();
    const env = { OPENAI_API_KEY: 'sk-openai' };
    expect(missingGatewayEnv(env)).toEqual([]);
    expect(missingSearchEnv({ ...env, POSTGRES_URL: 'postgres://localhost/kaki' })).toEqual([]);

    const config = gatewayConfigFromEnv(env);
    expect(embeddingsEnabled(config)).toBe(true);
    expect(config).toEqual({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai',
      embedBaseUrl: 'https://api.openai.com/v1',
      embedApiKey: 'sk-openai',
      chatModel: 'gpt-4o-mini',
      embedModel: 'text-embedding-3-small',
      embedDimensions: 1024,
    });

    await embedTexts(config, ['kopi']);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.openai.com/v1/embeddings');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
      model: 'text-embedding-3-small',
      dimensions: 1024,
    });
  });

  it('stays full-text-only on a custom OPENAI_BASE_URL unless embeddings are explicitly enabled, and says how', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const env = { OPENAI_API_KEY: 'sk-openai', OPENAI_BASE_URL: 'https://openrouter.example/v1' };

    const config = gatewayConfigFromEnv(env);
    expect(embeddingsEnabled(config)).toBe(false);
    expect(config).toEqual({
      baseUrl: 'https://openrouter.example/v1',
      apiKey: 'sk-openai',
      embedBaseUrl: undefined,
      embedApiKey: undefined,
      chatModel: 'gpt-4o-mini',
    });
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![0]).toMatch(/KAKI_EMBED_PROVIDER=openai/);
    info.mockRestore();
  });

  it('opts a custom OPENAI_BASE_URL into embeddings with an explicit KAKI_EMBED_PROVIDER or model', async () => {
    const fetchMock = mockEmbeddings();
    const viaProvider = gatewayConfigFromEnv({
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://openrouter.example/v1',
      KAKI_EMBED_PROVIDER: 'openai',
    });
    expect(embeddingsEnabled(viaProvider)).toBe(true);
    expect(viaProvider).toMatchObject({
      embedBaseUrl: 'https://openrouter.example/v1',
      embedModel: 'text-embedding-3-small',
    });

    const viaModel = gatewayConfigFromEnv({
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_BASE_URL: 'https://openrouter.example/v1',
      KAKI_EMBED_MODEL: 'text-embedding-3-small',
    });
    expect(embeddingsEnabled(viaModel)).toBe(true);

    await embedTexts(viaProvider, ['kopi']);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://openrouter.example/v1/embeddings');
  });

  it('warns naming the missing key when an explicit KAKI_EMBED_PROVIDER has no key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const soclaas = gatewayConfigFromEnv({
      OPENAI_API_KEY: 'sk-openai',
      KAKI_EMBED_PROVIDER: 'soclaas',
    });
    expect(embeddingsEnabled(soclaas)).toBe(false);

    const openai = gatewayConfigFromEnv({
      SOCLAAS_LLM_API_KEY: 'sk-soclaas',
      KAKI_EMBED_PROVIDER: 'openai',
    });
    expect(embeddingsEnabled(openai)).toBe(false);

    const messages = warn.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => /KAKI_EMBED_PROVIDER=soclaas .*SOCLAAS_LLM_API_KEY/.test(message))).toBe(true);
    expect(messages.some((message) => /KAKI_EMBED_PROVIDER=openai .*OPENAI_API_KEY/.test(message))).toBe(true);
    warn.mockRestore();
  });

  it('enables FTS-only mode without requiring SOCLAAS_LLM_API_KEY when only FEIFEI_DEEPSEEK_API_KEY is set', async () => {
    const env = { FEIFEI_DEEPSEEK_API_KEY: 'sk-deepseek' };
    expect(missingGatewayEnv(env)).toEqual([]);
    expect(missingSearchEnv({ ...env, POSTGRES_URL: 'postgres://localhost/kaki' })).toEqual([]);
    expect(missingSearchEnv(env)).toEqual(['POSTGRES_URL']);

    const config = gatewayConfigFromEnv(env);
    expect(embeddingsEnabled(config)).toBe(false);
    expect(config).toEqual({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-deepseek',
      embedBaseUrl: undefined,
      embedApiKey: undefined,
      chatModel: 'deepseek-flash',
    });

    await expect(embedTexts(config, ['hello'])).rejects.toThrow(/embeddings are disabled/);
  });

  it('preserves Infisical dual-key soclaas + deepseek chat and qwen3-embedding configuration', () => {
    const env = {
      SOCLAAS_LLM_API_KEY: 'sk-soclaas',
      FEIFEI_DEEPSEEK_API_KEY: 'sk-deepseek',
    };
    const config = gatewayConfigFromEnv(env);
    expect(embeddingsEnabled(config)).toBe(true);
    expect(config).toEqual({
      baseUrl: 'https://soclaas-api.comp.nus.edu.sg/v1',
      apiKey: 'sk-soclaas',
      embedBaseUrl: 'https://soclaas-api.comp.nus.edu.sg/v1',
      embedApiKey: 'sk-soclaas',
      chatModel: 'qwen3.6:35b',
      embedModel: 'qwen3-embedding',
      embedDimensions: 1024,
    });
  });

  it('honours KAKI_EMBED_PROVIDER=none, KAKI_EMBED_PROVIDER=openai and rejects unknown names', () => {
    const disabled = gatewayConfigFromEnv({
      OPENAI_API_KEY: 'sk-openai',
      KAKI_EMBED_PROVIDER: 'none',
    });
    expect(embeddingsEnabled(disabled)).toBe(false);
    expect(disabled?.embedBaseUrl).toBeUndefined();
    expect(disabled?.embedApiKey).toBeUndefined();

    const overrideToOpenAi = gatewayConfigFromEnv({
      SOCLAAS_LLM_API_KEY: 'sk-soclaas',
      OPENAI_API_KEY: 'sk-openai',
      KAKI_EMBED_PROVIDER: 'openai',
    });
    expect(overrideToOpenAi).toMatchObject({
      baseUrl: 'https://soclaas-api.comp.nus.edu.sg/v1',
      chatModel: 'qwen3.6:35b',
      embedBaseUrl: 'https://api.openai.com/v1',
      embedApiKey: 'sk-openai',
      embedModel: 'text-embedding-3-small',
      embedDimensions: 1024,
    });

    expect(() =>
      gatewayConfigFromEnv({ OPENAI_API_KEY: 'sk-openai', KAKI_EMBED_PROVIDER: 'deepseek' }),
    ).toThrow(/KAKI_EMBED_PROVIDER/);
  });
});
