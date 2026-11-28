import { afterEach, describe, expect, it } from 'vitest';
import type { KakiApp } from '../../src/app';
import { createTestApp, portOf } from '../helpers';

const apps: KakiApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe('malformed requests', () => {
  it('answers 400 for a bad percent-escape and keeps serving', async () => {
    const app = await createTestApp();
    apps.push(app);
    const base = `http://127.0.0.1:${portOf(app)}`;

    const bad = await fetch(`${base}/api/meetings/%/x`);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'bad-request' });

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
  });
});
