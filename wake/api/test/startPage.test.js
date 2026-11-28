import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const site = (name) => readFileSync(new URL(`../../site/${name}`, import.meta.url), 'utf8');

describe('waking page', () => {
  it('only offers destinations the web app still serves', () => {
    const paths = [...site('index.html').matchAll(/data-path="([^"]+)"/g)].map((match) => match[1]);
    expect(paths).toEqual(['/', '/practice']);
  });

  it('sends the visitor to the app home page instead of removed routes', () => {
    expect(site('app.js')).not.toMatch(/['"`]\/(setup|join|login|meeting)\b/);
    expect(site('index.html')).not.toContain('invite-form');
  });
});
