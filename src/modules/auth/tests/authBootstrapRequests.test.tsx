import assert from 'node:assert/strict';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/modules/auth/context/AuthContext';
import '@/modules/i18n';
import { api } from '@/shared/api';

/**
 * Opening the app with a stored token used to wait for three answers in a
 * row (setup state, then the account, then its onboarding state) before the
 * workspace mounted and asked for its projects. They are now asked for
 * together, and the project list with them.
 */

const makeToken = () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issuedAt = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ userId: 1, iat: issuedAt, exp: issuedAt + 86400 })}.sig`;
};

let started: string[] = [];
let releaseStatus: (() => void) | null = null;
let needsSetup = false;

beforeEach(() => {
  localStorage.clear();
  started = [];
  needsSetup = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    started.push(url);
    if (url === '/api/auth/status') {
      // Held open so the test can see what else started meanwhile.
      await new Promise<void>((resolve) => {
        releaseStatus = resolve;
      });
    }
    const body = url === '/api/auth/status'
      ? { needsSetup }
      : url === '/api/auth/user'
        ? { user: { id: 1, username: 'perf' } }
        : url === '/api/user/onboarding-status'
          ? { hasCompletedOnboarding: true }
          : url === '/api/projects'
            ? [{ projectId: 'p1' }]
            : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Gate() {
  const { isLoading, user, needsSetup: setup } = useAuth();
  if (isLoading) return <div>loading</div>;
  if (setup) return <div>setup</div>;
  return <div>{user ? `workspace:${user.username}` : 'login'}</div>;
}

test('with a stored token, the account, onboarding state and projects are requested alongside the setup check', async () => {
  localStorage.setItem('auth-token', makeToken());
  render(<AuthProvider><Gate /></AuthProvider>);

  await vi.waitFor(() => assert.ok(releaseStatus));
  assert.deepEqual(
    [...started].sort(),
    ['/api/auth/status', '/api/auth/user', '/api/projects', '/api/user/onboarding-status'],
  );

  releaseStatus?.();
  await screen.findByText('workspace:perf');
  assert.equal(started.filter((url) => url === '/api/auth/user').length, 1);
  assert.equal(started.filter((url) => url === '/api/user/onboarding-status').length, 1);

  // The workspace's first project request takes the one already made.
  const projects = await (await api.projects()).json();
  assert.deepEqual(projects, [{ projectId: 'p1' }]);
  assert.equal(started.filter((url) => url === '/api/projects').length, 1);
  // Later requests go to the server again.
  await api.projects();
  assert.equal(started.filter((url) => url === '/api/projects').length, 2);
});

test('without a stored token only the setup check is made', async () => {
  render(<AuthProvider><Gate /></AuthProvider>);
  await vi.waitFor(() => assert.ok(releaseStatus));
  releaseStatus?.();
  await screen.findByText('login');
  assert.deepEqual(started, ['/api/auth/status']);
});

test('a server that needs setup shows setup even though the account was asked for', async () => {
  needsSetup = true;
  localStorage.setItem('auth-token', makeToken());
  render(<AuthProvider><Gate /></AuthProvider>);
  await vi.waitFor(() => assert.ok(releaseStatus));
  releaseStatus?.();
  await screen.findByText('setup');
});
