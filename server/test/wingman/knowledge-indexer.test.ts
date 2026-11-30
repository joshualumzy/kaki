import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureKnowledgeSchema,
  fetchGiteaIssues,
  fetchMattermostThreads,
  giteaChunk,
  indexMeetingRecord,
  mailChunk,
  mattermostThreadChunk,
  parseIssueOpenedAt,
  postgresRowChunk,
  parseMailDate,
  parseMattermostSentAt,
  parseWikiUpdatedAt,
  wikiChunks,
  writeWorkspaceChunks,
  type Queryable,
} from '../../src/wingman/knowledge/indexer';
import { SAMPLE_WORKSPACE_ID } from '../../src/workspace/constants';

describe('knowledge chunk dates and headers', () => {
  it('reads a wiki page date and puts it in every section header', () => {
    const chunks = wikiChunks({
      path: 'kopitiam/delivery-pricing',
      title: 'Nanyang Kopi & Toast - Delivery Pricing',
      content: `# Delivery pricing\n\nLast updated: 10 November 2026\n\n## Commission\n\nThe delivery app takes 32% of every order.\n\n## Notes\n\nCheck email.`,
    });

    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.text.startsWith('[Wiki: Nanyang Kopi & Toast - Delivery Pricing, updated 10 Nov 2026]'))).toBe(true);
    expect(chunks.every((chunk) => chunk.publishedAt === '2026-11-10')).toBe(true);
    expect(chunks.map((chunk) => chunk.ref)).toEqual([
      'kopitiam/delivery-pricing#1-overview',
      'kopitiam/delivery-pricing#2-commission',
      'kopitiam/delivery-pricing#3-notes',
    ]);
  });

  it('accepts "Last reviewed:" and fails loudly when the wiki date is missing', () => {
    expect(parseWikiUpdatedAt('Last reviewed: 28 October 2026')).toBe('2026-10-28');
    expect(() => parseWikiUpdatedAt('No date here')).toThrow(/missing a "Last updated:"/);
  });

  it('reads the final Opened line on Gitea issues', () => {
    expect(parseIssueOpenedAt('Body\n\nOpened: 2026-11-10')).toBe('2026-11-10');
    expect(() => parseIssueOpenedAt('Body without a date')).toThrow(/Opened: YYYY-MM-DD/);

    const chunk = giteaChunk(
      {
        number: 5,
        title: 'Level 5 difficulty needs a decision',
        state: 'open',
        labels: ['playtest', 'design'],
        body: '14 of 20 quit.\n\nOpened: 2026-11-10',
      },
      'kopitiam-pos',
    );
    expect(chunk.text.startsWith('[Gitea: kopitiam-pos #5 "Level 5 difficulty needs a decision", opened 10 Nov 2026]')).toBe(true);
    expect(chunk.publishedAt).toBe('2026-11-10');
    expect(chunk.ref).toBe('#5');
  });

  it('reads Mattermost props.sent_at and groups replies into one thread chunk', () => {
    const props = { sent_at: '2026-11-10T09:05:00+08:00' };
    expect(parseMattermostSentAt(props)).toBe('2026-11-10');
    expect(() => parseMattermostSentAt({})).toThrow(/props.sent_at/);

    const chunk = mattermostThreadChunk(
      'shop-floor',
      { id: 'root', user_id: 'u1', message: 'Trial price notes', props, create_at: 1 },
      [
        {
          id: 'reply',
          root_id: 'root',
          user_id: 'u2',
          message: 'The uncles saw the new price and walked out',
          props: { sent_at: '2026-11-10T09:15:00+08:00' },
          create_at: 2,
        },
      ],
      new Map([
        ['u1', 'mei'],
        ['u2', 'arjun'],
      ]),
    );
    expect(chunk.text.startsWith('[Mattermost: #shop-floor thread, 10 Nov 2026]')).toBe(true);
    expect(chunk.text).toContain('mei: Trial price notes');
    expect(chunk.text).toContain('arjun: The uncles saw the new price and walked out');
    expect(chunk.ref).toBe('#shop-floor/root');
  });

  it('reads the Mailpit Date header', () => {
    expect(parseMailDate('2026-11-16T01:12:00Z')).toBe('2026-11-16');
    expect(() => parseMailDate('not a date')).toThrow(/invalid Date header/);

    const chunk = mailChunk({
      messageId: '<anchor-price@example>',
      subject: 'Anchor butter price notice',
      from: 'Fonterra <orders@fonterradairy.example>',
      fromAddress: 'orders@fonterradairy.example',
      date: '2026-11-16T09:12:00+08:00',
      text: 'Wholesale butter rose 35%.',
    });
    expect(chunk.text.startsWith('[Mail from Fonterradairy: Anchor butter price notice, 16 Nov 2026]')).toBe(true);
    expect(chunk.publishedAt).toBe('2026-11-16');
  });

  it('puts Postgres dates and column values in a row chunk', () => {
    const chunk = postgresRowChunk(
      'regulars_pricing',
      {
        id: 1,
        effective_on: '2026-11-10',
        old_kopi_price_sgd: '1.30',
        new_kopi_price_sgd: '2.40',
        cost_per_cup_sgd: '1.60',
        regulars_most_mornings: 40,
        notes: 'Old shop kopi price and cost per cup',
        updated_on: '2026-11-10',
      },
      'updated_on',
    );
    expect(chunk.text.startsWith('[Postgres: regulars_pricing, updated 10 Nov 2026]')).toBe(true);
    expect(chunk.text).toContain('old_kopi_price_sgd: 1.30');
    expect(chunk.text).toContain('cost_per_cup_sgd: 1.60');
    expect(chunk.ref).toBe('regulars_pricing/1');
    expect(chunk.publishedAt).toBe('2026-11-10');
  });
});

describe('FTS-only indexing without embeddings', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeDb(): { db: Queryable; calls: Array<{ sql: string; values: unknown[] | undefined }> } {
    const calls: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const db = {
      query: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Queryable;
    return { db, calls };
  }

  it('creates knowledge_chunks with nullable vector(1024) and drops NOT NULL on embedding', async () => {
    const { db, calls } = fakeDb();
    await ensureKnowledgeSchema(db);

    const statements = calls.map((call) => call.sql);
    expect(statements.some((sql) => /CREATE TABLE IF NOT EXISTS knowledge_chunks[\s\S]*embedding vector\(1024\)/i.test(sql))).toBe(true);
    expect(statements.some((sql) => /embedding vector\(1024\)\s+NOT NULL/i.test(sql))).toBe(false);
    expect(statements.some((sql) => /ALTER TABLE knowledge_chunks ALTER COLUMN embedding DROP NOT NULL/i.test(sql))).toBe(true);
  });

  it('stores chunks with embedding = NULL and never calls /embeddings in DeepSeek-only or KAKI_EMBED_PROVIDER=none mode', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { db, calls } = fakeDb();

    await indexMeetingRecord({
      db,
      workspaceId: SAMPLE_WORKSPACE_ID,
      meetingId: 'm-1',
      title: 'Morning standup',
      text: '[Meeting: Morning standup, 2026-11-20]\n\nKopi regulars pricing.',
      publishedAt: '2026-11-20',
      env: { FEIFEI_DEEPSEEK_API_KEY: 'sk-deepseek' },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    const insert = calls.find((call) => /INSERT INTO knowledge_chunks/i.test(call.sql));
    expect(insert).toBeDefined();
    expect(insert!.values).toEqual([
      SAMPLE_WORKSPACE_ID,
      'meeting',
      'meeting:m-1',
      '[Meeting: Morning standup, 2026-11-20]\n\nKopi regulars pricing.',
      '2026-11-20',
      null,
      'Morning standup',
    ]);

    const { db: db2, calls: calls2 } = fakeDb();
    await writeWorkspaceChunks(
      db2,
      SAMPLE_WORKSPACE_ID,
      [{ source: 'wiki', ref: 'kopi#1', text: 'Kopi costs $1.60', publishedAt: '2026-11-10' }],
      [null],
      { prune: false },
    );
    const wikiInsert = calls2.find((call) => /INSERT INTO knowledge_chunks/i.test(call.sql));
    expect(wikiInsert!.values?.[5]).toBeNull();
  });
});

describe('tool pagination', () => {
  afterEach(() => vi.unstubAllGlobals());

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  function giteaIssue(number: number) {
    return { number, title: `Issue ${number}`, state: 'open', body: 'Body', labels: [] };
  }

  const giteaSettings = { url: 'http://gitea.test', token: 't', owner: 'kopitiam', repo: 'kopitiam-pos' };

  it('pages Gitea issues until a short page and indexes past the first 100', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const page = Number(/page=(\d+)/.exec(url)![1]);
      const size = page === 2 ? 30 : 100;
      return jsonResponse(Array.from({ length: size }, (_, index) => giteaIssue((page - 1) * 100 + index + 1)));
    });
    vi.stubGlobal('fetch', fetchMock);

    const issues = await fetchGiteaIssues(giteaSettings);

    expect(issues).toHaveLength(130);
    expect(issues[0]!.number).toBe(1);
    expect(issues[129]!.number).toBe(130);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toContain('limit=100&page=1');
    expect(fetchMock.mock.calls[1]![0]).toContain('limit=100&page=2');
  });

  it('stops Gitea issues at the 50-page safety cap with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => jsonResponse(Array.from({ length: 100 }, (_, index) => giteaIssue(index + 1))));
    vi.stubGlobal('fetch', fetchMock);

    const issues = await fetchGiteaIssues(giteaSettings);

    expect(issues).toHaveLength(50 * 100);
    expect(fetchMock).toHaveBeenCalledTimes(50);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/50-page safety cap/);
    warn.mockRestore();
  });

  function mattermostPost(id: string, message: string) {
    return { id, user_id: 'u1', message, create_at: 1 };
  }

  const mattermostSettings = { url: 'http://mattermost.test', token: 't', team: 'kopitiam', channel: 'kopitiam-launch' };

  function mattermostFetch(pages: number, perPage: number) {
    const fullPage = Array.from({ length: perPage }, (_, index) => mattermostPost(`p${index}`, `post ${index}`));
    const lastSize = pages * perPage >= 2 * perPage ? 100 : 1;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/teams/name/')) return jsonResponse({ id: 'team1', name: 'kopitiam' });
      if (url.includes('/posts?')) {
        const page = Number(/[?&]page=(\d+)/.exec(url)![1]);
        const isLast = page === pages - 1;
        const posts = isLast
          ? Array.from({ length: lastSize }, (_, index) => mattermostPost(`last${index}`, `last ${index}`))
          : fullPage;
        return jsonResponse({ posts: Object.fromEntries(posts.map((post) => [post.id, post])) });
      }
      if (url.includes('/channels')) return jsonResponse([{ id: 'c1', name: 'kopitiam-launch' }]);
      if (url.includes('/members')) return jsonResponse([{ user_id: 'u1' }]);
      return jsonResponse({ id: 'u1', username: 'mei' });
    });
    return { fetchMock, lastSize };
  }

  it('pages Mattermost channel posts until a short page', async () => {
    const { fetchMock } = mattermostFetch(3, 200);
    vi.stubGlobal('fetch', fetchMock);

    const threads = await fetchMattermostThreads(mattermostSettings);

    const postFetches = fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/posts?'));
    expect(postFetches).toHaveLength(3);
    expect(postFetches[2]).toContain('page=2');
    // 200 + 200 + 100 posts, every post a thread root of its own.
    expect(threads).toHaveLength(500);
  });

  it('stops Mattermost posts at the 50-page safety cap with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fullPage = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`p${index}`, mattermostPost(`p${index}`, `post ${index}`)]),
    );
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/teams/name/')) return jsonResponse({ id: 'team1', name: 'kopitiam' });
      if (url.includes('/posts?')) return jsonResponse({ posts: fullPage });
      if (url.includes('/channels')) return jsonResponse([{ id: 'c1', name: 'kopitiam-launch' }]);
      if (url.includes('/members')) return jsonResponse([{ user_id: 'u1' }]);
      return jsonResponse({ id: 'u1', username: 'mei' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const threads = await fetchMattermostThreads(mattermostSettings);

    const postFetches = fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/posts?'));
    expect(postFetches).toHaveLength(50);
    expect(threads).toHaveLength(50 * 200);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/50-page safety cap/);
    warn.mockRestore();
  });
});
