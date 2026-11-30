/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeState } from '../auth/useMe';
import { SignInPage } from './SignInPage';

const mocks = vi.hoisted(() => ({
  state: { status: 'ready', me: { authEnabled: true, kind: null } } as MeState,
  signInLocal: vi.fn(),
  loginWithPassword: vi.fn(),
  registerWithPassword: vi.fn(),
}));

vi.mock('../auth/useMe', () => ({ useMe: () => mocks.state }));
vi.mock('../auth/api', async () => {
  const actual = await vi.importActual<typeof import('../auth/api')>('../auth/api');
  return {
    ...actual,
    signInLocal: mocks.signInLocal,
    loginWithPassword: mocks.loginWithPassword,
    registerWithPassword: mocks.registerWithPassword,
  };
});

function LocationProbe() {
  const location = useLocation();
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>;
}

function renderPage(entry = '/signin'): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/signin" element={<SignInPage />} />
        <Route path="/new" element={<LocationProbe />} />
        <Route path="/workspaces/:id" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  mocks.signInLocal.mockReset();
  mocks.loginWithPassword.mockReset();
  mocks.registerWithPassword.mockReset();
  mocks.state = { status: 'ready', me: { authEnabled: true, kind: null } };
});

describe('SignInPage', () => {
  it('offers Google sign-in and a practice meeting', () => {
    renderPage();
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(
      '/api/auth/google/start?next=%2Fnew',
    );
    expect(screen.getByRole('link', { name: 'Try a practice meeting' }).getAttribute('href')).toBe(
      '/practice',
    );
    expect(
      screen.getByText(/Kaki uses your Google account to sign in.*first sign-in creates your Kaki account/),
    ).toBeTruthy();
  });

  it('links to Privacy and Terms', () => {
    renderPage();
    expect(screen.getByRole('link', { name: 'Privacy' }).getAttribute('href')).toBe('/privacy');
    expect(screen.getByRole('link', { name: 'Terms' }).getAttribute('href')).toBe('/terms');
  });

  it('carries the page that asked for sign-in into the Google start link', () => {
    renderPage('/signin?next=%2Fworkspaces%2Fws-1');
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(
      '/api/auth/google/start?next=%2Fworkspaces%2Fws-1',
    );
  });

  it('ignores an external return address', () => {
    renderPage('/signin?next=https%3A%2F%2Fevil.example');
    expect(screen.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href')).toBe(
      '/api/auth/google/start?next=%2Fnew',
    );
  });

  it('sends a signed-in person on to New meeting', () => {
    mocks.state = {
      status: 'ready',
      me: {
        authEnabled: true,
        kind: 'user',
        user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
      },
    };
    renderPage('/signin?next=%2Fworkspaces%2Fws-1');
    expect(screen.getByTestId('location').textContent).toBe('/workspaces/ws-1');
  });

  it('shows the message the server sent back, instead of leaving the person on raw JSON', () => {
    renderPage('/signin?error=Google%20sign-in%20isn%27t%20set%20up%20on%20this%20server%20yet');
    expect(screen.getByRole('alert').textContent).toBe("Google sign-in isn't set up on this server yet");
    expect(screen.getByRole('link', { name: 'Sign in with Google' })).toBeTruthy();
  });

  it('shows a plain sign-in error with a retry', () => {
    mocks.state = { status: 'error', message: 'Could not reach the server.' };
    renderPage();
    expect(screen.getByRole('alert').textContent).toContain('Could not reach the server.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('confirms that the account was deleted', () => {
    renderPage('/signin?deleted=1');
    expect(screen.getByRole('status').textContent).toBe(
      'Your account has been deleted, along with everything in it.',
    );
  });

  it('renders both Google and email/password forms when both providers are enabled', () => {
    mocks.state = {
      status: 'ready',
      me: {
        authEnabled: true,
        kind: null,
        providers: { google: true, password: true, local: false },
      },
    };
    renderPage();
    expect(screen.getByRole('link', { name: 'Sign in with Google' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Create account' })).toBeTruthy();
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();
  });

  it('renders password-only sign-in and account creation without Google OAuth', async () => {
    mocks.state = {
      status: 'ready',
      me: {
        authEnabled: true,
        kind: null,
        providers: { google: false, password: true, local: false },
      },
    };
    renderPage('/signin?next=%2Fworkspaces%2Fws-1');

    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();

    // Inline validation on login
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid email address.');

    mocks.loginWithPassword.mockRejectedValueOnce(new Error('Wrong email or password.'));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-pass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Wrong email or password.');

    // Switch to Create account and register
    fireEvent.click(screen.getByRole('tab', { name: 'Create account' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ada Lovelace' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByRole('alert').textContent).toBe(
      'Choose a password between 8 and 128 characters.',
    );

    mocks.registerWithPassword.mockResolvedValueOnce({
      id: 'user-1',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });
    fireEvent.change(screen.getByLabelText(/^Password/), {
      target: { value: 'analytical-engine-1843' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect((await screen.findByTestId('location')).textContent).toBe('/workspaces/ws-1');
    expect(mocks.registerWithPassword).toHaveBeenCalledWith({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      password: 'analytical-engine-1843',
    });
  });

  it('offers Continue as Local Owner in local mode and supports ?auto=1', async () => {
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

    renderPage('/signin?next=%2Fnew');
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
    const localButton = screen.getByRole('button', { name: 'Continue as Local Owner' });
    expect(localButton).toBeTruthy();

    fireEvent.click(localButton);
    expect((await screen.findByTestId('location')).textContent).toBe('/new');
    expect(mocks.signInLocal).toHaveBeenCalledTimes(1);

    cleanup();
    mocks.signInLocal.mockClear();
    renderPage('/signin?next=%2Fworkspaces%2Fws-1&auto=1');
    expect((await screen.findByTestId('location')).textContent).toBe('/workspaces/ws-1');
    expect(mocks.signInLocal).toHaveBeenCalledTimes(1);
  });

  it('shows a clear notice instead of a broken Google link when sign-in is disabled (KAKI_AUTH=0)', () => {
    mocks.state = { status: 'ready', me: { authEnabled: false } };
    renderPage();
    expect(screen.getByRole('status').textContent).toBe('Sign-in is turned off on this server.');
    expect(screen.queryByRole('link', { name: 'Sign in with Google' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Try a practice meeting' }).getAttribute('href')).toBe(
      '/practice',
    );
  });
});
