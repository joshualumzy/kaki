import { isObject } from '@kaki/shared';
import { accountUserId, clientAddress } from '../access';
import type { AttemptLimiter } from '../attemptLimiter';
import {
  askTellKaki,
  TELL_KAKI_REPLY_MESSAGE,
  TELL_KAKI_UNAVAILABLE_MESSAGE,
  TellKakiReplyError,
} from '../../host/tellKaki';
import type { RouteCall } from '../routeCall';
import { readJsonBody, sendJson } from '../http';

const MAX_BODY_BYTES = 64_000;
const MAX_TEXT_LENGTH = 8_000;
const RATE_LIMITED_MESSAGE = 'Too many requests, try again in a minute';

/** Count this paid request against both its account and its address; true when either is over. */
function rateLimited(call: RouteCall, limiter: AttemptLimiter | undefined): boolean {
  if (limiter === undefined) return false;
  const { request, response, principal } = call;
  const userId = accountUserId(principal);
  const keys = [
    ...(userId === undefined ? [] : [`user:${userId}`]),
    `address:${clientAddress(request)}`,
  ];
  if (keys.some((key) => limiter.isLimited(key))) {
    sendJson(response, 429, { error: RATE_LIMITED_MESSAGE });
    return true;
  }
  for (const key of keys) limiter.recordFailure(key);
  return false;
}

export async function handleTellKaki(call: RouteCall): Promise<void> {
  const { request, response, context } = call;
  if (rateLimited(call, context.tellKakiAttempts)) return;
  const parsed = await readJsonBody(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    sendJson(response, 400, { error: parsed.error });
    return;
  }
  if (!isObject(parsed.value)) {
    sendJson(response, 400, { error: 'Body must be a JSON object' });
    return;
  }
  const text = typeof parsed.value.text === 'string' ? parsed.value.text.trim() : '';
  if (text.length < 1 || text.length > MAX_TEXT_LENGTH) {
    sendJson(response, 400, { error: 'Tell Kaki what the meeting is about in 1-8000 characters.' });
    return;
  }

  const llm = context.llm;
  if (llm === undefined) {
    sendJson(response, 503, { error: TELL_KAKI_UNAVAILABLE_MESSAGE });
    return;
  }

  try {
    const reply = await askTellKaki(llm, text);
    sendJson(response, 200, reply);
  } catch (error) {
    if (error instanceof TellKakiReplyError) {
      sendJson(response, 502, { error: TELL_KAKI_REPLY_MESSAGE });
      return;
    }
    console.error('kaki tell-kaki: the model failed', error);
    sendJson(response, 503, { error: TELL_KAKI_UNAVAILABLE_MESSAGE });
  }
}
