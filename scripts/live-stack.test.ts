import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = process.cwd();
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'live-stack-'));
  tempDirs.push(dir);
  return dir;
}

function repoFile(path: string): string {
  return readFileSync(join(repo, path), 'utf8');
}

function topLevelKeys(text: string, section: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf(`${section}:`);
  if (start < 0) return [];
  const keys: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/.test(line)) break;
    const match = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) keys.push(match[1]!);
  }
  return keys;
}

const ALL_VOLUMES = [
  'caldav-data',
  'postgres-data',
  'wiki-data',
  'gitea-data',
  'mattermost-data',
  'mattermost-config',
  'mattermost-logs',
  'mattermost-plugins',
  'mattermost-client-plugins',
  'mattermost-bleve',
];
const DEMO_SERVICES = ['wiki', 'gitea', 'mattermost', 'caldav', 'mailpit'];

describe('Docker compose split', () => {
  const base = repoFile('docker/docker-compose.yml');
  const demo = repoFile('docker/docker-compose.demo.yml');

  it('keeps the slim stack on the kaki-wingman project with Postgres and LiveKit', () => {
    expect(base).toMatch(/^name: kaki-wingman$/m);
    expect(topLevelKeys(base, 'services')).toEqual(['postgres', 'livekit']);
    for (const service of DEMO_SERVICES) expect(topLevelKeys(base, 'services')).not.toContain(service);
  });

  it('declares every existing volume in the slim stack so none is orphaned', () => {
    expect(topLevelKeys(base, 'volumes')).toEqual(ALL_VOLUMES);
  });

  it('moves only the five demo services into the overlay and keeps the same project and volumes', () => {
    expect(demo).toMatch(/^name: kaki-wingman$/m);
    expect(topLevelKeys(demo, 'services')).toEqual(DEMO_SERVICES);
    expect(topLevelKeys(demo, 'volumes')).toEqual(ALL_VOLUMES);
  });

  it('leaves container names to Compose so the same project name keeps the existing names', () => {
    expect(base).not.toContain('container_name');
    expect(demo).not.toContain('container_name');
  });
});

describe('LiveKit credentials and bindings', () => {
  const base = repoFile('docker/docker-compose.yml');
  const selfHostOverride = repoFile('deploy/self-host/docker-compose.override.yml');

  it('binds the LiveKit API ports to loopback and takes its keys from the shared variables', () => {
    expect(base).toContain('"127.0.0.1:7880:7880"');
    expect(base).toContain('"127.0.0.1:7881:7881"');
    expect(base).not.toContain('--dev');
    expect(base).toContain('LIVEKIT_KEYS: "${LIVEKIT_API_KEY:-devkey}: ${LIVEKIT_API_SECRET:-secret}"');
  });

  it('refuses to start a public LiveKit without real keys', () => {
    expect(selfHostOverride).not.toContain('--dev');
    expect(selfHostOverride).toContain('${LIVEKIT_API_KEY:?');
    expect(selfHostOverride).toContain('${LIVEKIT_API_SECRET:?');
  });
});

describe('npm stack scripts', () => {
  const scripts = JSON.parse(repoFile('package.json')).scripts as Record<string, string>;

  it('keeps the slim stack scripts and adds the exact demo scripts', () => {
    expect(scripts['stack:up']).toBe('docker compose -f docker/docker-compose.yml up -d');
    expect(scripts['stack:down']).toBe('docker compose -f docker/docker-compose.yml down');
    expect(scripts['demo:stack:up']).toBe(
      'docker compose -f docker/docker-compose.yml -f docker/docker-compose.demo.yml up -d',
    );
    expect(scripts['demo:stack:down']).toBe(
      'docker compose -f docker/docker-compose.yml -f docker/docker-compose.demo.yml down',
    );
    expect(scripts['demo:start']).toBe('KAKI_DEMO_STACK=1 npm start');
    expect(scripts['demo:stop']).toBe('KAKI_DEMO_STACK=1 npm stop');
  });

  it('never uses a destructive Docker command', () => {
    for (const script of Object.values(scripts)) {
      expect(script).not.toMatch(/\bdown\s+-v\b/);
      expect(script).not.toMatch(/docker\s+(?:rm|volume\s+rm|stop)\b/);
    }
  });
});

describe('live-down', () => {
  function runLiveDown(options: { demo?: boolean; stack?: boolean }): string {
    const dir = tempDir();
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(repo, 'scripts/live-down.sh'), join(dir, 'scripts/live-down.sh'));
    mkdirSync(join(dir, 'bin'));
    const calls = join(dir, 'calls');
    writeFileSync(join(dir, 'bin', 'npm'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$CALLS"\n', {
      mode: 0o755,
    });
    const args = ['scripts/live-down.sh'];
    if (options.stack) args.push('--stack');
    const result = spawnSync('bash', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
        CALLS: calls,
        KAKI_DEMO_STACK: options.demo ? '1' : '',
      },
    });
    expect(result.status).toBe(0);
    return existsSync(calls) ? readFileSync(calls, 'utf8') : '';
  }

  it('does not touch Docker unless --stack is given', () => {
    expect(runLiveDown({})).toBe('');
  });

  it('stops the slim stack by default', () => {
    expect(runLiveDown({ stack: true })).toBe('run stack:down\n');
  });

  it('stops the full demo stack when KAKI_DEMO_STACK=1', () => {
    expect(runLiveDown({ stack: true, demo: true })).toBe('run demo:stack:down\n');
  });

  it('only kills the process groups it recorded itself', () => {
    const script = repoFile('scripts/live-down.sh');
    expect(script).toContain('.live-logs/pids');
    expect(script).toContain('kill -- "-$pid"');
    expect(script).not.toMatch(/\bpkill\b/);
    expect(script).not.toMatch(/docker\s+(?:stop|rm)\b/);
  });
});

describe('live-up', () => {
  function liveUpCalls(demo: boolean): string {
    const dir = tempDir();
    mkdirSync(join(dir, 'scripts'));
    for (const name of ['live-up.sh', 'live-checks.sh', 'live-preflight.sh']) {
      copyFileSync(join(repo, 'scripts', name), join(dir, 'scripts', name));
    }
    writeFileSync(join(dir, '.env.example'), '# required: TEST_ONE\n');
    writeFileSync(join(dir, '.env'), 'TEST_ONE=from-file\n');
    mkdirSync(join(dir, 'node_modules'));
    const calls = join(dir, 'calls');
    const body = [
      'source scripts/live-up.sh',
      'npm() { printf "npm %s\\n" "$*" >> "$CALLS"; }',
      'docker() { return 0; }',
      'start() { printf "start %s\\n" "$1" >> "$CALLS"; }',
      'start_respawn() { printf "start_respawn %s\\n" "$1" >> "$CALLS"; }',
      'curl() { return 0; }',
      'pgrep() { return 0; }',
      'sleep() { return 0; }',
      'bash() { printf "preflight demo=%s\\n" "${KAKI_DEMO_STACK:-0}" >> "$CALLS"; return 0; }',
      'main',
    ].join('\n');
    execFileSync('bash', ['-c', body], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CALLS: calls,
        KAKI_DEMO_STACK: demo ? '1' : '',
        TEST_ONE: 'from-environment',
      },
    });
    return readFileSync(calls, 'utf8');
  }

  it('starts only the slim stack and skips seed and index by default', () => {
    const calls = liveUpCalls(false);
    expect(calls).toContain('npm run stack:up');
    expect(calls).not.toContain('demo:stack:up');
    expect(calls).not.toContain('npm run seed');
    expect(calls).not.toContain('index:knowledge');
    expect(calls).toContain('preflight demo=0');
  });

  it('starts, seeds and indexes the full demo stack when KAKI_DEMO_STACK=1', () => {
    const calls = liveUpCalls(true);
    expect(calls).toContain('npm run demo:stack:up');
    expect(calls).toContain('npm run seed');
    expect(calls).toContain('index:knowledge');
    expect(calls).not.toContain('npm run stack:up');
    expect(calls).toContain('preflight demo=1');
  });
});

describe('live-preflight', () => {
  function preflight(options: { demo: boolean; demoUp: boolean; tokens?: boolean }): {
    status: number | null;
    stdout: string;
  } {
    const dir = tempDir();
    mkdirSync(join(dir, 'scripts'));
    for (const name of ['live-preflight.sh', 'live-checks.sh']) {
      copyFileSync(join(repo, 'scripts', name), join(dir, 'scripts', name));
    }
    writeFileSync(join(dir, '.env'), 'PORT=3001\n');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/usr/bin/env bash',
        'for arg in "$@"; do url="$arg"; done',
        'case "$url" in',
        '  *:8081*|*:8082*|*:8083*|*:8084*|*:5232*) [ "${DEMO_UP:-0}" = 1 ] && exit 0 || exit 22 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    writeFileSync(join(bin, 'pgrep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'nc'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    const result = spawnSync('bash', ['scripts/live-preflight.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        DEMO_UP: options.demoUp ? '1' : '0',
        KAKI_DEMO_STACK: options.demo ? '1' : '0',
        PORT: '3001',
        OPENAI_API_KEY: 'test',
        SOCLAAS_LLM_API_KEY: '',
        FEIFEI_DEEPSEEK_API_KEY: '',
        AZURE_SPEECH_KEY: 'test',
        AZURE_SPEECH_REGION: 'test',
        GITEA_TOKEN: options.tokens ? 'test' : '',
        MATTERMOST_TOKEN: options.tokens ? 'test' : '',
      },
    });
    return { status: result.status, stdout: result.stdout };
  }

  it('passes on the slim stack without the demo services or their tokens', () => {
    const result = preflight({ demo: false, demoUp: false, tokens: false });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Ready for the live run.');
    expect(result.stdout).not.toContain('Wiki');
  });

  it('fails on the demo stack when the demo services are down', () => {
    const result = preflight({ demo: true, demoUp: false, tokens: true });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL  Wiki does not answer');
    expect(result.stdout).toContain('FAIL  Radicale does not answer');
  });

  it('passes on the full demo stack when its services and tokens are ready', () => {
    const result = preflight({ demo: true, demoUp: true, tokens: true });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('PASS  Wiki answers');
    expect(result.stdout).toContain('Ready for the live run.');
  });

  it('still requires the demo tokens in demo mode', () => {
    const result = preflight({ demo: true, demoUp: true, tokens: false });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('GITEA_TOKEN is missing or empty');
  });
});

describe('demo seed', () => {
  it('runs every container command through the base and demo compose files', () => {
    expect(repoFile('docker/seed/env.ts')).toContain("docker-compose.demo.yml");
    for (const seeder of ['gitea.ts', 'mattermost.ts', 'wiki.ts']) {
      const text = repoFile(`docker/seed/${seeder}`);
      expect(text).toContain('...COMPOSE_ARGS');
      expect(text).not.toContain('COMPOSE_FILE');
    }
  });
});
