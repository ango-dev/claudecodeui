import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import ChatDefaultsContent from '@/modules/settings/tabs/agents-settings/sections/content/ChatDefaultsContent';
import { readUserPreference, resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/** Every agent's Model tab: the model and effort its new chats start with. */

const levels = (...values: string[]) => values.map((value) => ({ value }));
const { catalog } = vi.hoisted(() => ({ catalog: { fails: false, OPTIONS: [] as unknown[] } }));

vi.mock('@/shared/api', () => ({
  api: {
    user: { savePreferences: async () => ({ ok: true }) },
    providers: {
      models: async () => {
        if (catalog.fails) throw new Error('offline');
        return { ok: true, json: async () => ({ success: true, data: { models: { OPTIONS: catalog.OPTIONS, DEFAULT: 'opus' } } }) };
      },
    },
  },
}));

const stored = () => readUserPreference<unknown>('agentChatDefaults', null);
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const optionsOf = (label: string) => [...(screen.getByLabelText(label) as HTMLSelectElement).options].map((option) => option.textContent);
const renderFor = async (agent: 'claude' | 'codex') => {
  const view = render(<ChatDefaultsContent key={agent} agent={agent} />);
  await screen.findByText(/effort/i, { selector: 'label' });
  return view;
};

beforeEach(() => {
  resetUserPreferences();
  catalog.fails = false;
  catalog.OPTIONS = [
    { value: 'opus', label: 'Opus 5.6', effort: { default: 'medium', values: levels('low', 'medium', 'high', 'max') } },
    { value: 'haiku', label: 'Haiku 5.5', effort: { default: 'medium', values: levels('low', 'medium') } },
    { value: 'old', label: 'Haiku 4.5', group: 'more' },
  ];
});

test('nothing is set until something is chosen, and each agent has its own', async () => {
  const { unmount } = await renderFor('claude');
  assert.deepEqual(optionsOf('Default model'), ['Same as last time', 'Opus 5.6', 'Haiku 5.5', 'Haiku 4.5']);
  assert.equal(stored(), null);
  choose('Default model', 'opus');
  assert.deepEqual(optionsOf('Default effort'), ['The model\'s own (Medium)', 'Low', 'Medium', 'High', 'Max']);
  choose('Default effort', 'high');
  unmount();
  await renderFor('codex');
  choose('Default effort', 'low');
  assert.deepEqual(stored(), { claude: { model: 'opus', effort: 'high' }, codex: { model: null, effort: 'low' } });
});

test('an effort the new model does not have is dropped, one it has is kept', async () => {
  writeUserPreference('agentChatDefaults', { claude: { model: 'opus', effort: 'max' } });
  await renderFor('claude');
  choose('Default model', 'haiku');
  assert.deepEqual(stored(), { claude: { model: 'haiku', effort: null } });
  choose('Default effort', 'low');
  choose('Default model', 'opus');
  assert.deepEqual(stored(), { claude: { model: 'opus', effort: 'low' } });
  choose('Default model', 'old');
  assert.ok(screen.getByText('This model has no effort setting'));
  choose('Default model', '');
  assert.deepEqual(stored(), { claude: { model: null, effort: null } });
});

test('a model that has left the list is said to be gone', async () => {
  writeUserPreference('agentChatDefaults', { claude: { model: 'retired', effort: null } });
  await renderFor('claude');
  assert.equal((screen.getByLabelText('Default model') as HTMLSelectElement).selectedOptions[0].textContent, 'retired (no longer available)');
});

test('a list that cannot be loaded says so, and leaves the choice alone', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  writeUserPreference('agentChatDefaults', { claude: { model: 'opus', effort: null } });
  catalog.fails = true;
  render(<ChatDefaultsContent agent="claude" />);
  assert.match((await screen.findByRole('alert')).textContent ?? '', /could not be loaded/);
  assert.deepEqual(stored(), { claude: { model: 'opus', effort: null } });
  vi.restoreAllMocks();
});
