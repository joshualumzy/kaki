import { describe, expect, it } from 'vitest';
import { RAW_DEFAULTS, serializeEnv } from './env';

describe('seed environment defaults', () => {
  it('serializes the Mattermost, calendar and email settings the local stack needs', () => {
    const text = serializeEnv(RAW_DEFAULTS);
    expect(text).toContain('MATTERMOST_CHANNEL=kopitiam-launch');
    expect(text).toContain('CALDAV_URL=http://127.0.0.1:5232');
    expect(text).toContain('EMAIL_FROM=kaki@nanyangkopitiam.example');
  });
});
