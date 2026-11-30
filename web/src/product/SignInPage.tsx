import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { loginWithPassword, registerWithPassword, signInLocal } from '../auth/api';
import { useMe } from '../auth/useMe';
import { Button, Card, useDocumentTitle } from '../ui';
import './product.css';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The white Google "G" as inline SVG, so the button needs no external image. */
function GoogleMark() {
  return (
    <svg className="signin-google-mark" viewBox="0 0 48 48" width="20" height="20" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59A14.5 14.5 0 0 1 9.77 24c0-1.59.27-3.12.76-4.59l-7.97-6.19A23.94 23.94 0 0 0 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.91-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.18 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.97 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

/**
 * Only a same-origin path is a safe place to send someone after sign-in. Anything else (an
 * external URL, a protocol-relative path, the sign-in page itself) goes to New meeting.
 */
function safeNext(value: string | null): string {
  if (value === null || value === '') return '/new';
  let parsed: URL;
  try {
    parsed = new URL(value, window.location.origin);
  } catch {
    return '/new';
  }
  if (parsed.origin !== window.location.origin) return '/new';
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/signin')) return '/new';
  return path;
}

function isValidEmail(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.length >= 3 && trimmed.length <= 254 && EMAIL_PATTERN.test(trimmed);
}

/** Product sign-in page supporting local owner mode, email/password accounts, and Google OAuth. */
export function SignInPage() {
  useDocumentTitle('Sign in · Kaki');
  const [reloadKey, setReloadKey] = useState(0);
  const auth = useMe(reloadKey);
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const [deleted] = useState(() => search.get('deleted') === '1');
  const next = safeNext(search.get('next'));
  const startHref = `/api/auth/google/start?next=${encodeURIComponent(next)}`;
  const queryError = search.get('error');
  const autoLocal = search.get('auto') === '1';

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (search.get('deleted') !== '1') return;
    const rest = new URLSearchParams(search);
    rest.delete('deleted');
    setSearch(rest, { replace: true });
  }, [search, setSearch]);

  const providers =
    auth.status === 'ready' && auth.me.authEnabled ? auth.me.providers : undefined;
  const shouldAutoContinueLocal =
    auth.status === 'ready' &&
    auth.me.authEnabled &&
    auth.me.kind !== 'user' &&
    providers?.local === true &&
    autoLocal &&
    !deleted &&
    (queryError === null || queryError === '');

  useEffect(() => {
    if (!shouldAutoContinueLocal) return undefined;
    let cancelled = false;
    const controller = new AbortController();
    setSubmitting(true);
    setFormError(null);

    signInLocal(controller.signal)
      .then(() => {
        if (!cancelled) navigate(next, { replace: true });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSubmitting(false);
        setFormError(error instanceof Error ? error.message : 'Could not sign in locally.');
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [shouldAutoContinueLocal, navigate, next]);

  async function continueAsLocalOwner(): Promise<void> {
    if (submitting) return;
    setSubmitting(true);
    setFormError(null);
    try {
      await signInLocal();
      navigate(next, { replace: true });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not sign in locally.');
      setSubmitting(false);
    }
  }

  async function submitPasswordForm(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    const trimmedEmail = email.trim();

    if (mode === 'register' && (trimmedName.length < 1 || trimmedName.length > 60)) {
      setFormError('Enter a name between 1 and 60 characters.');
      return;
    }
    if (!isValidEmail(trimmedEmail)) {
      setFormError('Enter a valid email address.');
      return;
    }
    if (mode === 'register') {
      if (password.length < 8 || password.length > 128) {
        setFormError('Choose a password between 8 and 128 characters.');
        return;
      }
    } else if (password.length === 0) {
      setFormError('Enter your password.');
      return;
    }

    setSubmitting(true);
    setFormError(null);
    try {
      if (mode === 'register') {
        await registerWithPassword({
          name: trimmedName,
          email: trimmedEmail,
          password,
        });
      } else {
        await loginWithPassword({
          email: trimmedEmail,
          password,
        });
      }
      navigate(next, { replace: true });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not sign in.');
      setSubmitting(false);
    }
  }

  function switchMode(nextMode: 'login' | 'register'): void {
    if (submitting || mode === nextMode) return;
    setMode(nextMode);
    setFormError(null);
  }

  if (auth.status === 'loading') {
    return (
      <main className="page product-page product-page-narrow">
        <p className="empty-state" role="status">
          Checking sign-in…
        </p>
      </main>
    );
  }

  if (auth.status === 'error') {
    return (
      <main className="page product-page product-page-narrow">
        <Card title="Could not check sign-in">
          <p className="connection-banner" role="alert">
            {auth.message}
          </p>
          <Button variant="ghost" onClick={() => setReloadKey((key) => key + 1)}>
            Try again
          </Button>
        </Card>
      </main>
    );
  }

  if (auth.me.authEnabled && auth.me.kind === 'user') {
    return <Navigate to={next} replace />;
  }

  if (!auth.me.authEnabled) {
    return (
      <main className="page product-page product-page-narrow">
        <section className="card signin-card">
          <div className="signin-brand">
            <span className="signin-mark" aria-hidden="true">
              K
            </span>
            <span className="signin-name">Kaki</span>
          </div>
          <p className="product-note" role="status">
            Sign-in is turned off on this server.
          </p>
          <p className="product-hint">
            Accounts are disabled (`KAKI_AUTH=0`). You can join a meeting from an invite link or try
            a practice meeting.
          </p>
          <Link className="product-link" to="/practice">
            Try a practice meeting
          </Link>
        </section>
        <footer className="signin-footer">
          <Link className="product-link" to="/privacy">
            Privacy
          </Link>
          <Link className="product-link" to="/terms">
            Terms
          </Link>
        </footer>
      </main>
    );
  }

  const showLocal = providers?.local === true && !deleted;
  const showGoogle = providers?.google !== false;
  const showPassword = providers?.password === true;
  const activeError = formError ?? (queryError !== null && queryError !== '' ? queryError : null);

  return (
    <main className="page product-page product-page-narrow">
      <section className="card signin-card">
        <div className="signin-brand">
          <span className="signin-mark" aria-hidden="true">
            K
          </span>
          <span className="signin-name">Kaki</span>
        </div>
        <p className="signin-line">
          Kaki writes the minutes and to-dos so your workspace can just talk.
        </p>
        {deleted ? (
          <p className="product-note" role="status">
            Your account has been deleted, along with everything in it.
          </p>
        ) : null}
        {search.get('next') === null ? null : (
          <p className="product-hint">Sign in to open the page you were going to.</p>
        )}
        {activeError === null ? null : (
          <p className="product-error" role="alert">
            {activeError}
          </p>
        )}

        {showLocal ? (
          <div className="signin-local">
            <Button onClick={() => void continueAsLocalOwner()} disabled={submitting}>
              {submitting ? 'Signing in…' : 'Continue as Local Owner'}
            </Button>
            <p className="product-hint">
              Running in local mode on this machine. No external login is required.
            </p>
          </div>
        ) : null}

        {showLocal && (showGoogle || showPassword) ? (
          <p className="signin-divider" aria-hidden="true">
            <span>or</span>
          </p>
        ) : null}

        {showGoogle ? (
          <>
            <a className="signin-google" href={startHref}>
              <GoogleMark />
              <span>Sign in with Google</span>
            </a>
            {!showPassword && !showLocal ? (
              <p className="product-hint">
                Kaki uses your Google account to sign in, and your first sign-in creates your Kaki
                account.
              </p>
            ) : null}
          </>
        ) : null}

        {showGoogle && showPassword ? (
          <p className="signin-divider" aria-hidden="true">
            <span>or</span>
          </p>
        ) : null}

        {showPassword ? (
          <div className="signin-password">
            <div className="product-methods signin-tabs" role="tablist" aria-label="Account access">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                className="product-method"
                data-active={mode === 'login'}
                onClick={() => switchMode('login')}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                className="product-method"
                data-active={mode === 'register'}
                onClick={() => switchMode('register')}
              >
                Create account
              </button>
            </div>

            <form className="product-form signin-form" noValidate onSubmit={(event) => void submitPasswordForm(event)}>
              {mode === 'register' ? (
                <label className="product-field">
                  <span>Name</span>
                  <input
                    className="product-input"
                    type="text"
                    value={name}
                    maxLength={60}
                    autoComplete="name"
                    disabled={submitting}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
              ) : null}

              <label className="product-field">
                <span>Email</span>
                <input
                  className="product-input"
                  type="email"
                  value={email}
                  maxLength={254}
                  autoComplete="email"
                  disabled={submitting}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>

              <label className="product-field">
                <span>Password</span>
                <input
                  className="product-input"
                  type="password"
                  value={password}
                  maxLength={128}
                  autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  disabled={submitting}
                  onChange={(event) => setPassword(event.target.value)}
                />
                {mode === 'register' ? (
                  <span className="product-field-hint">8 to 128 characters</span>
                ) : null}
              </label>

              <Button type="submit" disabled={submitting}>
                {mode === 'register'
                  ? submitting
                    ? 'Creating account…'
                    : 'Create account'
                  : submitting
                    ? 'Signing in…'
                    : 'Sign in'}
              </Button>
            </form>
          </div>
        ) : null}

        <Link className="product-link" to="/practice">
          Try a practice meeting
        </Link>
      </section>
      <footer className="signin-footer">
        <Link className="product-link" to="/privacy">
          Privacy
        </Link>
        <Link className="product-link" to="/terms">
          Terms
        </Link>
      </footer>
    </main>
  );
}
