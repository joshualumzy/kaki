import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = process.cwd();
const script = join(repo, 'scripts/live-checks.sh');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.length = 0;
});

function run(body: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('bash', ['-c', `source "$1"; shift; ${body}`, 'bash', script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'live-checks-'));
  tempDirs.push(dir);
  return dir;
}

function tempEnv(content: string): string {
  const path = join(tempDir(), '.env');
  writeFileSync(path, content);
  return path;
}

const EXAMPLE = '# required: TEST_ONE TEST_TWO TEST_THREE TEST_FOUR\n';
const listed = (text: string): string[] => text.split('\n').filter(Boolean);

describe('required keys in .env.example', () => {
  it('reads only the lowercase "# required:" line', () => {
    const example = tempEnv([
      '# Copy me',
      '# required: TEST_ONE TEST_TWO',
      '# Required: TEST_IGNORED',
      'TEST_ONE=',
      '',
    ].join('\n'));
    expect(listed(run('required_keys "$@"', [example]))).toEqual(['TEST_ONE', 'TEST_TWO']);
  });

  it('has required and required-any lines whose keys are all fillable in the repo .env.example', () => {
    const path = join(repo, '.env.example');
    const keys = listed(run('required_keys "$@"', [path]));
    const anyGroups = listed(run('required_any_groups "$@"', [path]));
    expect(keys.length).toBeGreaterThan(0);
    expect(anyGroups).toEqual(['OPENAI_API_KEY SOCLAAS_LLM_API_KEY FEIFEI_DEEPSEEK_API_KEY']);
    const text = readFileSync(path, 'utf8');
    const allKeys = [...keys, ...anyGroups.flatMap((group) => group.split(/\s+/).filter(Boolean))];
    for (const key of allKeys) expect(text).toMatch(new RegExp(`^${key}=`, 'm'));
  });
});

describe('live preflight', () => {
  it('checks the Kaki API directly and through the web proxy', () => {
    const text = readFileSync(join(repo, 'scripts/live-preflight.sh'), 'utf8');
    expect(text).toContain('http://127.0.0.1:${api_port}/health');
    expect(text).toContain('http://localhost:5173/health');
  });
});

describe('missing required keys', () => {
  it('names every key that is missing, empty or only whitespace', () => {
    const env = tempEnv([
      'TEST_ONE=value',
      'TEST_TWO=',
      'TEST_THREE=""',
      "TEST_FOUR=' '",
      '',
    ].join('\n'));
    expect(listed(run('missing_required_keys "$@"', [env, tempEnv(EXAMPLE)]))).toEqual([
      'TEST_TWO', 'TEST_THREE', 'TEST_FOUR',
    ]);
  });

  it('treats a quoted value with surrounding spaces and an inline comment as set', () => {
    const env = tempEnv([
      'TEST_ONE="  key  "',
      'TEST_TWO=value # an inline comment',
      'TEST_THREE=value',
      'TEST_FOUR=value',
      '',
    ].join('\n'));
    expect(run('missing_required_keys "$@"', [env, tempEnv(EXAMPLE)])).toBe('');
  });

  it('counts a key already set in the shell as set', () => {
    const env = tempEnv('TEST_ONE=\nTEST_TWO=\n');
    expect(listed(run('missing_required_keys "$@"', [env, tempEnv('# required: TEST_ONE TEST_TWO\n')], {
      TEST_ONE: 'from-shell',
    }))).toEqual(['TEST_TWO']);
  });

  it('reports every required key when the env file does not exist', () => {
    const missing = join(tempDir(), '.env');
    expect(listed(run('missing_required_keys "$@"', [missing, tempEnv('# required: TEST_ONE TEST_TWO\n')]))).toEqual([
      'TEST_ONE', 'TEST_TWO',
    ]);
  });

  it('passes the live-up check with keys only in the environment and no .env', () => {
    const example = join(repo, '.env.example');
    const missing = join(tempDir(), '.env');
    const keys = listed(run('required_keys "$@"', [example]));
    const anyGroups = listed(run('required_any_groups "$@"', [example]));
    const clearedLlm = {
      OPENAI_API_KEY: '',
      SOCLAAS_LLM_API_KEY: '',
      FEIFEI_DEEPSEEK_API_KEY: '',
    };
    const env = {
      ...clearedLlm,
      ...Object.fromEntries(keys.map((key) => [key, 'from-environment'])),
      ...Object.fromEntries(anyGroups.map((group) => [group.split(/\s+/)[0]!, 'from-environment'])),
    };
    expect(run('missing_required_keys "$@"', [missing, example], env)).toBe('');
  });

  it('accepts any single LLM provider key (OpenAI, DeepSeek, or soclaas) or Infisical dual-key, and fails when none is set', () => {
    const example = join(repo, '.env.example');
    const missing = join(tempDir(), '.env');
    const baseSpeech = {
      OPENAI_API_KEY: '',
      SOCLAAS_LLM_API_KEY: '',
      FEIFEI_DEEPSEEK_API_KEY: '',
      AZURE_SPEECH_KEY: 'speech-key',
      AZURE_SPEECH_REGION: 'southeastasia',
    };

    // Single-key OPENAI_API_KEY
    expect(
      run('missing_required_keys "$@"', [missing, example], {
        ...baseSpeech,
        OPENAI_API_KEY: 'sk-openai',
      }),
    ).toBe('');

    // Single-key FEIFEI_DEEPSEEK_API_KEY
    expect(
      run('missing_required_keys "$@"', [missing, example], {
        ...baseSpeech,
        FEIFEI_DEEPSEEK_API_KEY: 'sk-deepseek',
      }),
    ).toBe('');

    // Single-key SOCLAAS_LLM_API_KEY
    expect(
      run('missing_required_keys "$@"', [missing, example], {
        ...baseSpeech,
        SOCLAAS_LLM_API_KEY: 'sk-soclaas',
      }),
    ).toBe('');

    // Dual-key SOCLAAS_LLM_API_KEY + FEIFEI_DEEPSEEK_API_KEY (Infisical setup)
    expect(
      run('missing_required_keys "$@"', [missing, example], {
        ...baseSpeech,
        SOCLAAS_LLM_API_KEY: 'sk-soclaas',
        FEIFEI_DEEPSEEK_API_KEY: 'sk-deepseek',
      }),
    ).toBe('');

    // Also works when the single key is in .env rather than the shell
    const dotEnvOpenAi = tempEnv(
      'OPENAI_API_KEY=sk-from-file\nAZURE_SPEECH_KEY=speech\nAZURE_SPEECH_REGION=southeastasia\n',
    );
    expect(
      run('missing_required_keys "$@"', [dotEnvOpenAi, example], {
        OPENAI_API_KEY: '',
        SOCLAAS_LLM_API_KEY: '',
        FEIFEI_DEEPSEEK_API_KEY: '',
        AZURE_SPEECH_KEY: '',
        AZURE_SPEECH_REGION: '',
      }),
    ).toBe('');

    // Fails when all three LLM keys are missing
    expect(listed(run('missing_required_keys "$@"', [missing, example], baseSpeech))).toEqual([
      'OPENAI_API_KEY|SOCLAAS_LLM_API_KEY|FEIFEI_DEEPSEEK_API_KEY',
    ]);
  });
});

describe('with-secrets', () => {
  const sharedProject = '4bacf0cc-b676-4800-9d72-69562a6cb3e9';
  const kakiProject = '96787326-2961-4fad-8e5e-fc3041ec8dc4';

  function secretsProject(options: { dotEnv?: boolean; infisical?: boolean } = {}): {
    dir: string;
    argsFile: string;
    run: (args: string[], env?: NodeJS.ProcessEnv) => string;
  } {
    const dir = tempDir();
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(repo, 'scripts/with-secrets.sh'), join(dir, 'scripts/with-secrets.sh'));
    if (options.dotEnv) writeFileSync(join(dir, '.env'), 'TEST_ONE=from-file\n');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // The script needs dirname; a bin with nothing else proves when no Infisical CLI is found.
    symlinkSync('/usr/bin/dirname', join(bin, 'dirname'));
    const argsFile = join(dir, 'infisical-args');
    if (options.infisical) {
      // Stands in for the real CLI: records each invocation, then runs the command after `--`.
      writeFileSync(
        join(bin, 'infisical'),
        [
          '#!/bin/bash',
          'printf "%s\\n" "$*" >> "$INFISICAL_ARGS_FILE"',
          'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
          '[ "$#" -gt 0 ] && shift',
          'exec "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    }
    return {
      dir,
      argsFile,
      run: (args, env = {}) =>
        execFileSync('/bin/bash', ['scripts/with-secrets.sh', ...args], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            PATH: options.infisical ? `${bin}:/usr/bin:/bin` : bin,
            INFISICAL_ARGS_FILE: argsFile,
            KAKI_SECRETS_LOADED: '',
            ...env,
          },
        }),
    };
  }

  it('runs the command unchanged when the root .env exists', () => {
    const project = secretsProject({ dotEnv: true, infisical: true });
    expect(project.run(['/bin/echo', 'from-env'])).toBe('from-env\n');
    expect(existsSync(project.argsFile)).toBe(false);
  });

  it('loads both Infisical projects when there is no .env', () => {
    const project = secretsProject({ infisical: true });
    expect(project.run(['/bin/echo', 'from-infisical'])).toBe('from-infisical\n');
    const calls = readFileSync(project.argsFile, 'utf8').split('\n').filter(Boolean);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(`run --projectId ${sharedProject} --env dev`);
    expect(calls[0]).toContain(`infisical run --projectId ${kakiProject} --env dev`);
    expect(calls[1]).toContain(`run --projectId ${kakiProject} --env dev`);
  });

  it('fails with the setup instructions when there is no .env and no Infisical CLI', () => {
    const project = secretsProject();
    let error: { status?: number; stderr?: unknown } | undefined;
    try {
      project.run(['/bin/echo', 'never']);
    } catch (thrown) {
      error = thrown as { status?: number; stderr?: unknown };
    }
    expect(error?.status).toBe(1);
    expect(String(error?.stderr)).toContain('cp .env.example .env');
    expect(String(error?.stderr)).toContain('Infisical');
  });

  it('does not nest Infisical when the marker is already set', () => {
    const project = secretsProject({ infisical: true });
    expect(project.run(['/bin/echo', 'already-loaded'], { KAKI_SECRETS_LOADED: '1' })).toBe('already-loaded\n');
    expect(existsSync(project.argsFile)).toBe(false);
  });
});

describe('generated integration settings', () => {
  const keys = [
    'GITEA_URL', 'GITEA_TOKEN', 'GITEA_ORG', 'GITEA_REPO',
    'MATTERMOST_URL', 'MATTERMOST_TOKEN', 'MATTERMOST_TEAM', 'MATTERMOST_CHANNEL',
    'MAILPIT_URL', 'MAILPIT_SMTP_HOST', 'MAILPIT_SMTP_PORT', 'EMAIL_FROM',
    'WIKI_URL', 'WIKI_ADMIN_EMAIL', 'WIKI_ADMIN_PASSWORD', 'CALDAV_URL',
  ];
  const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(keys.map((key) => [key, ''])), ...extra,
  });

  it('exports what docker/.env generates unless the shell or the root .env already set it', () => {
    const root = tempEnv('GITEA_TOKEN=\nMATTERMOST_TOKEN=from-root\n');
    const generated = tempEnv([
      'GITEA_TOKEN=from-generated',
      'GITEA_ORG=kopitiam',
      'MATTERMOST_TOKEN=from-generated',
      '',
    ].join('\n'));
    const out = run([
      'wire_generated_env "$@"',
      'echo "wired=${WIRED_KEYS[*]}"',
      '[ "$GITEA_TOKEN" = from-generated ] && echo "token-exported"',
      '[ "$GITEA_ORG" = kopitiam ] && echo "org-exported"',
      '[ "$MATTERMOST_TOKEN" = from-shell ] && echo "shell-won"',
      '[ -z "$GITEA_URL" ] && echo "empty-stays-empty"',
    ].join('; '), [root, generated], cleanEnv({ MATTERMOST_TOKEN: 'from-shell' }));
    expect(out).toContain('wired=GITEA_TOKEN GITEA_ORG');
    expect(out).toContain('token-exported');
    expect(out).toContain('org-exported');
    expect(out).toContain('shell-won');
    expect(out).toContain('empty-stays-empty');
  });

  it('leaves a key alone when the root .env already sets it', () => {
    const root = tempEnv('GITEA_TOKEN=from-root\n');
    const generated = tempEnv('GITEA_TOKEN=from-generated\n');
    const out = run('wire_generated_env "$@"; [ -z "$GITEA_TOKEN" ] && echo "root-wins"', [root, generated], cleanEnv());
    expect(out).toContain('root-wins');
  });

  it('exports EMAIL_FROM from docker/.env unless the shell or the root .env set it', () => {
    const root = tempEnv('EMAIL_FROM=\n');
    const generated = tempEnv('EMAIL_FROM=kaki@generated.example\n');
    const out = run([
      'wire_generated_env "$@"',
      '[ "$EMAIL_FROM" = kaki@generated.example ] && echo "email-exported"',
    ].join('; '), [root, generated], cleanEnv());
    expect(out).toContain('email-exported');
  });

  it('leaves EMAIL_FROM alone when the shell already sets it', () => {
    const root = tempEnv('');
    const generated = tempEnv('EMAIL_FROM=kaki@generated.example\n');
    const out = run([
      'wire_generated_env "$@"',
      '[ "$EMAIL_FROM" = from-shell ] && echo "shell-won"',
    ].join('; '), [root, generated], cleanEnv({ EMAIL_FROM: 'from-shell' }));
    expect(out).toContain('shell-won');
  });
});

describe('meeting:reset configuration', () => {
  function resetProject(
    rootEnv: string,
    dockerEnv: string,
  ): { dir: string; run: (env?: NodeJS.ProcessEnv, args?: string[]) => string } {
    const dir = tempDir();
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(repo, 'scripts/live-checks.sh'), join(dir, 'scripts/live-checks.sh'));
    copyFileSync(join(repo, 'scripts/meeting-reset.sh'), join(dir, 'scripts/meeting-reset.sh'));
    writeFileSync(join(dir, '.env'), rootEnv);
    mkdirSync(join(dir, 'docker'));
    writeFileSync(join(dir, 'docker/.env'), dockerEnv);
    // Stand in for npx so the wrapper never starts tsx or touches a database; it reports the
    // POSTGRES_URL the wrapper resolved and the arguments it passed through.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'npx'),
      '#!/usr/bin/env bash\nprintf "%s" "$POSTGRES_URL"\nif [ "$#" -gt 2 ]; then for arg in "$@"; do last="$arg"; done; printf " args:%s" "$last"; fi\n',
      { mode: 0o755 },
    );
    return {
      dir,
      run: (env = {}, args = []) =>
        execFileSync('bash', ['scripts/meeting-reset.sh', ...args], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, POSTGRES_URL: '', ...env },
        }),
    };
  }

  it('finds POSTGRES_URL in docker/.env when the root .env leaves it empty', () => {
    const project = resetProject('POSTGRES_URL=\n', 'POSTGRES_URL=postgres://from-docker\n');
    expect(project.run()).toBe('postgres://from-docker');
  });

  it('lets a shell POSTGRES_URL win over docker/.env, as npm start does', () => {
    const project = resetProject('POSTGRES_URL=\n', 'POSTGRES_URL=postgres://from-docker\n');
    expect(project.run({ POSTGRES_URL: 'postgres://from-shell' })).toBe('postgres://from-shell');
  });

  it('passes the meeting id through to the reset script', () => {
    const project = resetProject('POSTGRES_URL=\n', 'POSTGRES_URL=postgres://from-docker\n');
    expect(project.run({}, ['meeting-1'])).toBe('postgres://from-docker args:meeting-1');
  });
});

describe('kaki_api_port', () => {
  it('uses PORT from the shell, then .env, then the server default', () => {
    expect(run('kaki_api_port "$@"', [tempEnv('PORT=4123\n')], { PORT: '' })).toBe('4123');
    expect(run('kaki_api_port "$@"', [tempEnv('')], { PORT: '5555' })).toBe('5555');
    expect(run('kaki_api_port "$@"', [join(tempDir(), '.env')], { PORT: '' })).toBe('3001');
  });
});

describe('deployed health', () => {
  function outcome(body: string): string {
    return run('health_reports_fake_speech "$@" 2>/dev/null; echo "code:$?"', [body]).trim();
  }

  it('spots scripted speech being on', () => {
    expect(outcome('{"ok":true,"fakeSpeech":true}')).toBe('code:0');
    expect(outcome('{"ok": true, "fakeSpeech": true}')).toBe('code:0');
  });

  it('passes a normal deployment and refuses a body it cannot read', () => {
    expect(outcome('{"ok":true,"fakeSpeech":false}')).toBe('code:1');
    expect(outcome('{"ok":true}')).toBe('code:2');
  });
});

describe('key_is_set', () => {
  it('checks the shell, then each file in order', () => {
    const root = tempEnv('TEST_ONE=\n');
    const generated = tempEnv('TEST_ONE=generated\n');
    expect(run('key_is_set "$@" && echo set || echo missing', ['TEST_ONE', root, generated])).toBe('set\n');
    expect(run('key_is_set "$@" && echo set || echo missing', ['TEST_ONE', root], { TEST_ONE: 'shell' })).toBe('set\n');
    expect(run('key_is_set "$@" && echo set || echo missing', ['TEST_ONE', root])).toBe('missing\n');
  });
});
