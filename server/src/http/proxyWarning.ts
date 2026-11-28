import { isLoopbackAddress } from './access';

/**
 * Warn when sign-in is on behind a public address but the proxy header is untrusted: every request
 * then looks like it comes from the proxy, so one visitor can use up everyone's rate limits.
 */
export function proxyRateLimitWarning(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.KAKI_AUTH !== '1') return undefined;
  if ((env.KAKI_TRUST_PROXY ?? '').trim() !== '') return undefined;
  const publicUrl = env.KAKI_PUBLIC_URL?.trim();
  if (publicUrl === undefined || publicUrl === '') return undefined;
  let hostname: string;
  try {
    hostname = new URL(publicUrl).hostname;
  } catch {
    hostname = '';
  }
  if (hostname !== '' && isLoopbackAddress(hostname)) return undefined;
  return (
    'WARNING: KAKI_AUTH=1 and KAKI_PUBLIC_URL is not loopback, but KAKI_TRUST_PROXY is unset. ' +
    'Rate limits will treat every visitor as one address. Set KAKI_TRUST_PROXY=1 behind the proxy.'
  );
}
