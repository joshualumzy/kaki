import { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureWorkspaceToolsSchema } from '../../src/auth/schema';
import { createPostgresTestSchema, type PostgresTestSchema } from '../postgresTestSchema';

const connectionString = process.env.POSTGRES_URL;

describe.skipIf(connectionString === undefined)('postgres workspace_tools kind migration', () => {
  let postgres: PostgresTestSchema | undefined;

  afterEach(async () => {
    await postgres?.dispose();
    postgres = undefined;
  });

  async function freshSchema(): Promise<PostgresTestSchema> {
    if (connectionString === undefined) throw new Error('POSTGRES_URL is missing');
    postgres = await createPostgresTestSchema(connectionString);
    return postgres;
  }

  function legacyToolTable(): string {
    return `
      create table workspace_tools (
        workspace_id text not null,
        kind text not null,
        settings jsonb not null,
        secret bytea not null,
        iv bytea not null,
        tag bytea not null,
        key_id text not null,
        connected_by text not null,
        connected_at timestamptz not null default now(),
        last_ok_at timestamptz,
        primary key (workspace_id, kind),
        constraint legacy_five_kinds_only check (kind in ('mattermost', 'gitea', 'wiki', 'email', 'calendar'))
      )
    `;
  }

  async function kindConstraints(pool: Pool) {
    return pool.query<{ conname: string; definition: string }>(
      `select conname, pg_get_constraintdef(oid) as definition
         from pg_constraint
        where conrelid = 'workspace_tools'::regclass
          and contype = 'c'
          and pg_get_constraintdef(oid) like '%kind%'`,
    );
  }

  async function insertMcpRow(pool: Pool, workspaceId: string): Promise<void> {
    await pool.query("insert into workspaces (id, name, kind) values ($1, 'Real', 'team')", [workspaceId]);
    await pool.query(
      `insert into workspace_tools
         (workspace_id, kind, settings, secret, iv, tag, key_id, connected_by)
       values ($1, 'mcp', $2, $3, $4, $5, $6, $7)`,
      [workspaceId, JSON.stringify({ name: 'linear', url: 'https://mcp.linear.app/mcp' }), Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0), 'k1', 'u1'],
    );
  }

  it('lets a fresh table save the mcp kind', async () => {
    const schema = await freshSchema();
    await schema.pool.query('create table workspaces (id text primary key, name text not null, kind text not null)');
    await ensureWorkspaceToolsSchema(schema.pool);

    await insertMcpRow(schema.pool, 'workspace-real');
    const saved = await schema.pool.query(
      "select kind from workspace_tools where workspace_id = 'workspace-real'",
    );
    expect(saved.rows[0]?.kind).toBe('mcp');
  });

  it('sweeps a differently named kind check that predates mcp and then saves the mcp kind', async () => {
    const schema = await freshSchema();
    await schema.pool.query('create table workspaces (id text primary key, name text not null, kind text not null)');
    await schema.pool.query(legacyToolTable());

    await ensureWorkspaceToolsSchema(schema.pool);

    const constraints = await kindConstraints(schema.pool);
    const names = constraints.rows.map((constraint) => constraint.conname);
    expect(names).not.toContain('legacy_five_kinds_only');
    expect(names).toContain('workspace_tools_kind_check');
    expect(constraints.rows.every((constraint) => constraint.definition.includes('mcp'))).toBe(true);

    await insertMcpRow(schema.pool, 'workspace-real');
    const saved = await schema.pool.query(
      "select kind from workspace_tools where workspace_id = 'workspace-real'",
    );
    expect(saved.rows[0]?.kind).toBe('mcp');
  });

  it('runs twice without error and keeps a single kind check', async () => {
    const schema = await freshSchema();
    await schema.pool.query('create table workspaces (id text primary key, name text not null, kind text not null)');
    await schema.pool.query(legacyToolTable());

    await ensureWorkspaceToolsSchema(schema.pool);
    await ensureWorkspaceToolsSchema(schema.pool);

    const constraints = await kindConstraints(schema.pool);
    expect(constraints.rows).toHaveLength(1);
    expect(constraints.rows[0]?.conname).toBe('workspace_tools_kind_check');
  });
});
