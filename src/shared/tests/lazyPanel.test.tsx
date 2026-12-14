import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { lazy } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import { LazyPanel } from '@/shared/ui';

/**
 * LazyPanel hosts the panels the app loads on demand. A chunk that is gone (a
 * tab left open across a server update) offers a reload instead of taking the
 * app down; any other error is not its to handle.
 */

const failingImport = (message: string) => lazy(() => Promise.reject(new Error(message)));

test('renders the lazy panel once its chunk loads', async () => {
  const Panel = lazy(async () => ({ default: () => <p>panel body</p> }));
  render(<LazyPanel><Panel /></LazyPanel>);
  assert.ok(await screen.findByText('panel body'));
});

test('a chunk that cannot be fetched offers a reload instead of crashing', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Missing = failingImport('Failed to fetch dynamically imported module: http://x/assets/Settings-abc.js');
  render(<LazyPanel><Missing /></LazyPanel>);
  const notice = await screen.findByRole('alert');
  assert.match(notice.textContent ?? '', /updated since this page loaded/);
  assert.ok(screen.getByRole('button', { name: 'Reload' }));
});

test('any other error goes on to the boundary above', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Broken = failingImport('Cannot read properties of undefined');
  render(
    <ErrorBoundary fallbackRender={({ error }) => <p>outer: {(error as Error).message}</p>}>
      <LazyPanel><Broken /></LazyPanel>
    </ErrorBoundary>,
  );
  assert.ok(await screen.findByText('outer: Cannot read properties of undefined'));
  assert.equal(screen.queryByRole('alert'), null);
});
