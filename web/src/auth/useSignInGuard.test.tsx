/** @vitest-environment jsdom */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeState } from './useMe';
import { useSignInGuard } from './useSignInGuard';

const mocks = vi.hoisted(() => ({
  state: { status: 'ready', me: { authEnabled: true, kind: null } } as MeState,
  signInLocal: vi.fn(),
}));

vi.mock('./useMe', () => ({ useMe: () => mocks.state }));
vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api');
  return { ...actual, signInLocal: mocks.signInLocal };
});

function ProtectedProbe() {
  const guard = useSignInGuard({ next: '/new', onRetry: () => undefined });
  if (guard.status !== 'ready') return <>{guard.fallback}</>;
  return <p data-testid="ready-user">{guard.user.name}</p>;
}

function SignInLocationProbe() {
  const location = useLocation();
  return <p data-testid="signin-location">{`${location.pathname}${location.search}`}</p>;
}

function renderProtected(): void {
  render(
    <MemoryRouter initialEntries={['/new']}>
      <Routes>
        <Route path="/new" element={<ProtectedProbe />} />
        <Route path="/signin" element={<SignInLocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  mocks.signInLocal.mockReset();
  mocks.state = { status: 'ready', me: { authEnabled: true, kind: null } };
});

describe('useSignInGuard', () => {
  it('auto-establishes the local owner session when local mode is enabled', async () => {
    mocks.state = {
      status: 'ready',
      me: {
        authEnabled: true,
        kind: null,
        providers: { google: false, password: false, local: true },
      },
    };
    mocks.signInLocal.mockResolvedValue({
      id: 'local-1',
      name: 'Local Owner',
      email: 'owner@kaki.local',
    });

    renderProtected();
    expect((await screen.findByTestId('ready-user')).textContent).toBe('Local Owner');
    expect(mocks.signInLocal).toHaveBeenCalledTimes(1);
  });

  it('redirects to /signin with the error when local sign-in is refused (e.g. non-loopback)', async () => {
    mocks.state = {
      status: 'ready',
      me: {
        authEnabled: true,
        kind: null,
        providers: { google: false, password: false, local: true },
      },
    };
    mocks.signInLocal.mockRejectedValue(
      new Error('Local sign-in is only available from this machine.'),
    );

    renderProtected();
    const redirected = await screen.findByTestId('signin-location');
    expect(redirected.textContent).toContain('/signin?next=%2Fnew&error=');
    expect(redirected.textContent).toContain('only+available+from+this+machine');
  });

  it('redirects signed-out standard visitors straight to /signin', () => {
    mocks.state = {
      status: 'ready',
      me: {
        authEnabled: true,
        kind: null,
        providers: { google: false, password: true, local: false },
      },
    };
    renderProtected();
    expect(screen.getByTestId('signin-location').textContent).toBe('/signin?next=%2Fnew');
    expect(mocks.signInLocal).not.toHaveBeenCalled();
  });
});
