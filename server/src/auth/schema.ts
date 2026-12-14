import type { Pool } from 'pg';

/** Create the auth tables if they are missing; safe to run on every startup. */
export async function ensureAuthSchema(pool: Pool): Promise<void> {
  await pool.query(`
    create table if not exists users (
      id text primary key,
      email text not null unique,
      password_hash text,
      created_at timestamptz not null default now()
    )
  `);
  // Accounts may sign in with Google, email and password, or the local loopback owner.
  await pool.query('alter table users add column if not exists password_hash text');
  await pool.query('alter table users add column if not exists google_sub text');
  await pool.query('alter table users add column if not exists name text');
  await pool.query('alter table users add column if not exists picture text');
  await pool.query('alter table users alter column password_hash drop not null');
  await pool.query('create unique index if not exists users_google_sub_key on users (google_sub)');

  await pool.query(`
    create table if not exists sessions (
      token_hash text primary key,
      kind text not null check (kind in ('host', 'participant')),
      role text,
      meeting_code text,
      meeting_id text,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `);
  // Older deployments added before a meeting generation was part of a seat.
  await pool.query('alter table sessions add column if not exists meeting_id text');
  await pool.query('alter table sessions add column if not exists display_name text');
  await pool.query('alter table sessions add column if not exists user_id text');
  // A participant session without a generation cannot be authorized against the current meeting,
  // so retire it rather than letting a NULL slip through every generation check.
  await pool.query("delete from sessions where kind = 'participant' and meeting_id is null");
  // Replace the kind check safely: older tables named it sessions_kind_check, but a deployment
  // could also carry a differently named check, so find every check that mentions `kind`.
  await pool.query(`
    do $$
    declare
      found record;
    begin
      for found in
        select conname, pg_get_constraintdef(oid) as definition
          from pg_constraint
         where conrelid = 'sessions'::regclass
           and contype = 'c'
           and pg_get_constraintdef(oid) like '%kind%'
      loop
        if found.definition not like '%user%' or found.definition not like '%guest%' then
          execute format('alter table sessions drop constraint %I', found.conname);
        end if;
      end loop;
      if not exists (
        select 1
          from pg_constraint
         where conrelid = 'sessions'::regclass
           and conname = 'sessions_kind_check'
      ) then
        alter table sessions add constraint sessions_kind_check
          check (kind in ('host', 'participant', 'user', 'guest'));
      end if;
    end $$;
  `);

  await pool.query(`
    create table if not exists seat_claims (
      meeting_id text not null,
      role text not null,
      holder text not null,
      expires_at timestamptz not null,
      primary key (meeting_id, role)
    )
  `);

  await pool.query(`
    create table if not exists workspaces (
      id text primary key,
      name text not null,
      kind text not null check (kind in ('personal', 'team')),
      created_by text references users(id) on delete set null,
      created_at timestamptz not null default now()
    )
  `);

  await pool.query(`
    create table if not exists workspace_members (
      workspace_id text not null references workspaces(id),
      user_id text not null references users(id),
      role text not null check (role in ('admin', 'member')),
      primary key (workspace_id, user_id)
    )
  `);

  // One reusable invite link per team workspace. The token is random and compared in constant
  // time when someone opens it; resetting replaces the row.
  await pool.query(`
    create table if not exists workspace_invites (
      workspace_id text primary key references workspaces(id) on delete cascade,
      token text not null unique,
      created_by text references users(id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )
  `);

  // A creator who is removed from a team, or whose account is deleted, must not keep the team's
  // workspace alive through a restrictive foreign key (invites are created with set null). Attribution may go null; the row
  // and its data stay while any member remains.
  await pool.query(`
    do $$
    declare
      found record;
    begin
      for found in
        select conname
          from pg_constraint
         where conrelid = 'workspaces'::regclass
           and contype = 'f'
           and confrelid = 'users'::regclass
           and confdeltype <> 'n'
      loop
        execute format('alter table workspaces drop constraint %I', found.conname);
        alter table workspaces add constraint workspaces_created_by_fkey
          foreign key (created_by) references users(id) on delete set null;
      end loop;
    end $$;
  `);

  // A deletion no longer leaves a marker; existing data is removed and foreign keys refuse later
  // writes for a workspace whose row is gone.
  await pool.query('drop table if exists workspace_deletions');

  await ensureWorkspaceToolsSchema(pool);

  await ensureMeetingsSchema(pool);
}

/** Create the per-workspace tool table if it is missing; safe to run on every startup. */
export async function ensureWorkspaceToolsSchema(pool: Pool): Promise<void> {
  await pool.query(`
    create table if not exists workspace_tools (
      workspace_id text not null,
      kind text not null check (kind in ('mattermost', 'gitea', 'wiki', 'email', 'calendar', 'mcp')),
      settings jsonb not null,
      secret bytea not null,
      iv bytea not null,
      tag bytea not null,
      key_id text not null,
      connected_by text not null,
      connected_at timestamptz not null default now(),
      last_ok_at timestamptz,
      primary key (workspace_id, kind)
    )
  `);
  // Replace the kind check safely: older tables named it workspace_tools_kind_check without the
  // `mcp` kind (or carry a differently named check), so find every check that mentions `kind`
  // and drop the ones that do not allow it yet.
  await pool.query(`
    do $$
    declare
      found record;
    begin
      for found in
        select conname, pg_get_constraintdef(oid) as definition
          from pg_constraint
         where conrelid = 'workspace_tools'::regclass
           and contype = 'c'
           and pg_get_constraintdef(oid) like '%kind%'
      loop
        if found.definition not like '%mcp%' then
          execute format('alter table workspace_tools drop constraint %I', found.conname);
        end if;
      end loop;
      if not exists (
        select 1 from pg_constraint
         where conrelid = 'workspace_tools'::regclass
           and conname = 'workspace_tools_kind_check'
      ) then
        alter table workspace_tools add constraint workspace_tools_kind_check
          check (kind in ('mattermost', 'gitea', 'wiki', 'email', 'calendar', 'mcp'));
      end if;
    end $$;
  `);
  // A saved tool row cannot outlive its workspace. NOT VALID keeps an old deployment's orphaned
  // rows (if any) from blocking startup while every new write is still checked by the database.
  await pool.query(`
    do $$
    begin
      if not exists (
        select 1 from pg_constraint
         where conrelid = 'workspace_tools'::regclass
           and conname = 'workspace_tools_workspace_id_fkey'
      ) then
        alter table workspace_tools
          add constraint workspace_tools_workspace_id_fkey
          foreign key (workspace_id) references workspaces(id) on delete cascade not valid;
      end if;
    end $$;
  `);
}

/**
 * The advisory lock key that serialises the meetings migration. Every process uses the same key,
 * so the server and the npc runner booting together take turns instead of racing.
 */
const MEETINGS_SCHEMA_LOCK_ID = '814002701';

/** One migration run per pool, shared by the startup call and every store call. */
const meetingsSchemaRuns = new WeakMap<Pool, Promise<void>>();

/**
 * Create the meetings table if it is missing, then add the real-product columns an older step-2
 * table does not have. The workspace and owner ids stay plain text: the sample workspace is built
 * into code, not a row, and an existing meeting may predate accounts.
 *
 * The migration runs once per pool (one pool per process), and a failed run is not remembered as
 * success: the next call retries it. Concurrent processes are serialised by a Postgres advisory
 * lock held inside the migration transaction.
 */
export function ensureMeetingsSchema(pool: Pool): Promise<void> {
  const started = meetingsSchemaRuns.get(pool);
  if (started !== undefined) return started;
  const run = migrateMeetingsSchema(pool).catch((error: unknown) => {
    meetingsSchemaRuns.delete(pool);
    throw error;
  });
  meetingsSchemaRuns.set(pool, run);
  return run;
}

async function migrateMeetingsSchema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    // Take the lock before any DDL: two processes creating the same table at once can still make
    // `create table if not exists` collide, and the whole migration must be one serial unit.
    await client.query('select pg_advisory_xact_lock($1::bigint)', [MEETINGS_SCHEMA_LOCK_ID]);
    await client.query(`
      create table if not exists meetings (
        id text primary key,
        workspace_id text not null,
        owner_user_id text,
        title text not null,
        kind text not null default 'real',
        scheduled_for timestamptz,
        time_zone text,
        agenda jsonb,
        pace jsonb,
        created_at timestamptz not null default now(),
        ended_at timestamptz
      )
    `);
    await client.query('alter table meetings add column if not exists status text');
    // Kaki's own copy of an ended meeting's minutes, kept apart from any connected tool.
    await client.query('alter table meetings add column if not exists minutes_text text');
    await client.query('alter table meetings add column if not exists minutes_todos jsonb');
    await client.query('alter table meetings add column if not exists minutes_archived_at timestamptz');
    // The safe sentence shown in history when the minutes could not be written; the detail is only
    // in the server logs.
    await client.query('alter table meetings add column if not exists minutes_error text');
    // How far the archived minutes got towards the team wiki, so the history page can offer
    // approval and then show the live page after a reload.
    await client.query('alter table meetings add column if not exists minutes_publish_status text');
    await client.query('alter table meetings add column if not exists minutes_publish_url text');
    await client.query('alter table meetings add column if not exists minutes_publish_error text');
    await client.query('alter table meetings add column if not exists agenda jsonb');
    await client.query('alter table meetings add column if not exists pace jsonb');
    // The owner browser's IANA time zone, so a drawn calendar event's "today" is their day.
    await client.query('alter table meetings add column if not exists time_zone text');
    // One workspace calendar event per meeting. Its UID is derived from the meeting id and its
    // SEQUENCE is kept here, so an edit replaces the same event instead of adding a second one.
    await client.query(`
      create table if not exists meeting_calendar_events (
        meeting_id text primary key references meetings(id) on delete cascade,
        uid text not null,
        sequence integer not null default 0,
        file_id text,
        state text not null default 'not_connected'
          check (state in ('not_connected', 'synced', 'error')),
        error text,
        synced_at timestamptz
      )
    `);
    await client.query('alter table meeting_calendar_events add column if not exists file_id text');
    // The durable retry records are gone: a failed cancellation is now refused, not queued.
    await client.query('drop table if exists calendar_cancellations');
    await client.query('drop table if exists meeting_calendar_bindings');
    // Follow-up events approved from a meeting's action cards live in the same durable lifecycle:
    // a stable UID, a stored SEQUENCE and the workspace that must cancel them when it is deleted.
    await client.query(`
      create table if not exists task_calendar_events (
        task_id text primary key,
        meeting_id text,
        workspace_id text not null,
        uid text not null,
        sequence integer not null default 0,
        file_id text not null,
        state text not null default 'not_connected'
          check (state in ('not_connected', 'synced', 'error')),
        error text,
        synced_at timestamptz,
        title text not null,
        description text not null default '',
        start_text text not null,
        duration_minutes integer not null,
        calendar jsonb not null,
        secret bytea,
        iv bytea,
        tag bytea,
        key_id text,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `);
    // Step-2 rows had no status; an open meeting is the truthful default for them.
    await client.query("update meetings set status = 'open' where status is null");
    await client.query("alter table meetings alter column status set default 'open'");
    await client.query('alter table meetings alter column status set not null');
    // Replace the kind check safely: an older table may carry a differently named check that
    // still limits kind to 'real', which would make the practice backfill below throw every boot.
    // Find every check that mentions kind and drop the ones that do not allow practice yet.
    await client.query(`
      do $$
      declare
        found record;
      begin
        for found in
          select conname, pg_get_constraintdef(oid) as definition
            from pg_constraint
           where conrelid = 'meetings'::regclass
             and contype = 'c'
             and pg_get_constraintdef(oid) like '%kind%'
        loop
          if found.definition not like '%practice%' then
            execute format('alter table meetings drop constraint %I', found.conname);
          end if;
        end loop;
        if not exists (
          select 1 from pg_constraint
           where conrelid = 'meetings'::regclass
             and conname = 'meetings_kind_check'
        ) then
          alter table meetings add constraint meetings_kind_check
            check (kind in ('real', 'practice'));
        end if;
        if not exists (
          select 1 from pg_constraint
           where conrelid = 'meetings'::regclass and conname = 'meetings_status_check'
        ) then
          alter table meetings add constraint meetings_status_check
            check (status in ('scheduled', 'open', 'ended'));
        end if;
      end $$;
    `);
    // A practice meeting saved before its row carried a kind is still the account's own words:
    // mark it as practice so deleting the account removes it instead of handing it to the sample
    // workspace. The state table is created later in some paths, so skip until it has the column.
    await client.query(`
      do $$
      begin
        if exists (
          select 1 from information_schema.columns
           where table_schema = current_schema()
             and table_name = 'meeting_state'
             and column_name = 'kind'
        ) then
          update meetings m
             set kind = 'practice'
           where m.kind = 'real'
             and exists (
               select 1 from meeting_state s where s.id = m.id and s.kind = 'practice'
             );
        end if;
      end $$;
    `);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
