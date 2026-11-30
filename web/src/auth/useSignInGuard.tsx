import { useEffect, useState, type ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { Button, Card } from '../ui';
import { signInLocal, type MeUser } from './api';
import { useMe } from './useMe';

export type SignInGuard =
  | { status: 'loading'; fallback: ReactNode }
  | { status: 'error'; fallback: ReactNode }
  | { status: 'redirect'; fallback: ReactNode }
  | { status: 'ready'; fallback: null; user: MeUser };

interface SignInGuardOptions {
  /** Where to send the person after sign-in, such as the page they were opening. */
  next: string;
  /** Re-runs the sign-in check, for the failure card's Try again. */
  onRetry: () => void;
  /** Changes when the page wants the check run again. */
  reloadKey?: number;
}

type LocalAutoState =
  | { status: 'idle'; reloadKey: number }
  | { status: 'signing-in'; reloadKey: number }
  | { status: 'ready'; reloadKey: number; user: MeUser }
  | { status: 'failed'; reloadKey: number; error: string };

/**
 * Holds a protected page's data requests until the sign-in check confirms a person.
 *
 * In `KAKI_AUTH=local` mode, opening a protected page on loopback establishes the local owner
 * session automatically before the page fetches workspaces or meetings.
 */
export function useSignInGuard({
  next,
  onRetry,
  reloadKey = 0,
}: SignInGuardOptions): SignInGuard {
  const auth = useMe(reloadKey);
  const [localState, setLocalState] = useState<LocalAutoState>({
    status: 'idle',
    reloadKey,
  });

  const canAutoSignInLocal =
    auth.status === 'ready' &&
    auth.me.authEnabled &&
    auth.me.kind !== 'user' &&
    auth.me.providers?.local === true;

  useEffect(() => {
    if (!canAutoSignInLocal) return undefined;
    let cancelled = false;
    const controller = new AbortController();
    setLocalState({ status: 'signing-in', reloadKey });

    signInLocal(controller.signal)
      .then((user) => {
        if (!cancelled) setLocalState({ status: 'ready', reloadKey, user });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLocalState({
          status: 'failed',
          reloadKey,
          error: error instanceof Error ? error.message : 'Could not sign in locally.',
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [canAutoSignInLocal, reloadKey]);

  if (auth.status === 'loading') {
    return {
      status: 'loading',
      fallback: (
        <main className="page product-page">
          <p className="empty-state" role="status">
            Checking sign-in…
          </p>
        </main>
      ),
    };
  }

  if (auth.status === 'error') {
    return {
      status: 'error',
      fallback: (
        <main className="page product-page">
          <Card title="Could not check sign-in">
            <p className="connection-banner" role="alert">
              {auth.message}
            </p>
            <Button variant="ghost" onClick={onRetry}>
              Try again
            </Button>
          </Card>
        </main>
      ),
    };
  }

  if (auth.me.authEnabled && auth.me.kind === 'user') {
    return { status: 'ready', fallback: null, user: auth.me.user };
  }

  if (canAutoSignInLocal) {
    const active = localState.reloadKey === reloadKey ? localState : { status: 'idle' as const, reloadKey };
    if (active.status === 'ready') {
      return { status: 'ready', fallback: null, user: active.user };
    }
    if (active.status === 'failed') {
      const query = new URLSearchParams({ next, error: active.error });
      return {
        status: 'redirect',
        fallback: <Navigate to={`/signin?${query.toString()}`} replace />,
      };
    }
    return {
      status: 'loading',
      fallback: (
        <main className="page product-page">
          <p className="empty-state" role="status">
            Signing in…
          </p>
        </main>
      ),
    };
  }

  return {
    status: 'redirect',
    fallback: <Navigate to={`/signin?next=${encodeURIComponent(next)}`} replace />,
  };
}
