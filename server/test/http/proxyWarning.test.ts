import { describe, expect, it } from 'vitest';
import { proxyRateLimitWarning } from '../../src/http/proxyWarning';

describe('proxyRateLimitWarning', () => {
  const publicUrl = 'https://kaki.example.com';

  it('warns when sign-in is on behind a public URL without a trusted proxy', () => {
    expect(proxyRateLimitWarning({ KAKI_AUTH: '1', KAKI_PUBLIC_URL: publicUrl })).toContain(
      'KAKI_TRUST_PROXY',
    );
  });

  it('stays quiet behind a trusted proxy', () => {
    expect(
      proxyRateLimitWarning({ KAKI_AUTH: '1', KAKI_PUBLIC_URL: publicUrl, KAKI_TRUST_PROXY: '1' }),
    ).toBeUndefined();
  });

  it('stays quiet on a loopback public URL', () => {
    expect(
      proxyRateLimitWarning({ KAKI_AUTH: '1', KAKI_PUBLIC_URL: 'http://127.0.0.1:3001' }),
    ).toBeUndefined();
    expect(
      proxyRateLimitWarning({ KAKI_AUTH: '1', KAKI_PUBLIC_URL: 'http://localhost:3001' }),
    ).toBeUndefined();
  });

  it('stays quiet without sign-in', () => {
    expect(proxyRateLimitWarning({ KAKI_PUBLIC_URL: publicUrl })).toBeUndefined();
  });
});
