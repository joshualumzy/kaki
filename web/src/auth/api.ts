import type { MeetingEnded } from '@kaki/shared';

/** Who a Google sign-in says this browser belongs to. */
export interface MeUser {
  id: string;
  name: string;
  email: string;
}

/** What GET /api/auth/me says about this browser's cookie. */
export type Me =
  | { authEnabled: false }
  | { authEnabled: true; kind: 'user'; user: MeUser }
  | { authEnabled: true; kind: 'host' | 'participant'; role?: string }
  | { authEnabled: true; kind: 'guest'; name: string }
  | ({ authEnabled: true; kind: null; reason?: string } & Partial<MeetingEnded>);

function meUser(value: unknown): MeUser | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.email !== 'string'
  ) {
    return undefined;
  }
  return { id: record.id, name: record.name, email: record.email };
}

/** Ask the server who this cookie belongs to, and whether auth is on at all. */
export async function fetchMe(signal?: AbortSignal): Promise<Me> {
  const response = await fetch('/api/auth/me', signal === undefined ? undefined : { signal });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;

  if (body?.authEnabled === false) return { authEnabled: false };
  if (body?.authEnabled === true) {
    if (response.ok) {
      if (body.kind === 'user') {
        const user = meUser(body.user);
        if (user === undefined) {
          throw new Error(`Could not read the signed-in user (${response.status}).`);
        }
        return { authEnabled: true, kind: 'user', user };
      }
      if (body.kind === 'host') return { authEnabled: true, kind: 'host' };
      if (body.kind === 'guest') {
        return { authEnabled: true, kind: 'guest', name: typeof body.name === 'string' ? body.name : '' };
      }
      if (body.kind === 'participant') {
        return typeof body.role === 'string'
          ? { authEnabled: true, kind: 'participant', role: body.role }
          : { authEnabled: true, kind: 'participant' };
      }
    }
    return {
      authEnabled: true,
      kind: null,
      ...(typeof body.error === 'string' ? { reason: body.error } : {}),
      ...(body.ended === true ? { ended: true as const } : {}),
    };
  }

  throw new Error(`Could not read the sign-in state (${response.status}).`);
}
