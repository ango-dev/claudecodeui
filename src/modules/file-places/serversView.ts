/** The first screen: pick a server, or add one; and signing in to it. */

import type { SftpConfigServer, SftpConnectStep, SftpServer } from '@/shared/types';
import { showDialog } from '@/modules/file-places/placeDialog';
import { h, icon, iconButton } from '@/modules/file-places/dom';
import { rpc } from '@/modules/file-places/placesClient';

type ServerList = { saved: SftpServer[]; config: SftpConfigServer[]; user: string };

const address = ({ user, host, port }: SftpServer): string => `${user}@${host}${port === 22 ? '' : `:${port}`}`;

export function createServersView(
  root: HTMLElement,
  { connect, openMachine, openProject }: { connect: (server: SftpServer) => void; openMachine: () => void; openProject: () => void },
): HTMLElement {
  const body = h('div', {});
  const view = h('div', { class: 'sx-servers' }, body);

  const edit = async (server: SftpServer | null, user: string) => {
    const result = await showDialog(root, {
      title: server ? 'Edit server' : 'Add a server',
      fields: [
        { name: 'name', label: 'Name', value: server?.name, placeholder: 'My server' },
        { name: 'host', label: 'Address', value: server?.host, placeholder: 'example.com or 192.168.1.20' },
        { name: 'port', label: 'Port', type: 'number', value: String(server?.port ?? 22) },
        { name: 'user', label: 'User', value: server?.user ?? user },
        {
          name: 'identityFile', label: 'Key file (optional)', value: server?.identityFile, placeholder: '~/.ssh/id_ed25519',
          hint: 'On the CloudCLI machine. Left empty, the usual keys in ~/.ssh are tried, then a password.',
        },
        { name: 'startPath', label: 'Start in folder (optional)', value: server?.startPath, placeholder: '/var/www' },
      ],
      actions: [{ id: 'save', label: 'Save', look: 'primary' }],
      submit: async (_action, values) => { await rpc('servers/save', { server: { ...values, id: server?.id } }); },
    });
    if (result) await load();
  };

  const remove = async (server: SftpServer) => {
    const result = await showDialog(root, {
      title: `Remove ${server.name}?`,
      text: ['Only this entry goes; nothing on the server changes.'],
      actions: [{ id: 'remove', label: 'Remove', look: 'danger' }],
      submit: async () => { await rpc('servers/delete', { id: server.id }); },
    });
    if (result) await load();
  };

  const card = (server: SftpServer, note: string, tools: HTMLElement[]) => h('div', { class: 'sx-server' },
    h('button', { type: 'button', class: 'sx-server-open', disabled: note !== '', onclick: () => connect(server) },
      icon('server'), h('strong', {}, server.name), h('small', { title: note || undefined }, note || address(server))),
    ...tools);

  const load = async () => {
    try {
      const { saved, config, user } = await rpc<ServerList>('servers');
      body.replaceChildren(
        h('div', { class: 'sx-servers-head' }, h('h3', {}, 'Servers'),
          h('button', { type: 'button', class: 'sx-place', title: 'Back to the project\'s files', onclick: openProject }, 'Project'),
          h('button', { type: 'button', class: 'sx-button sx-primary', onclick: () => void edit(null, user) }, icon('plus'), 'Add server')),
        h('div', { class: 'sx-server' }, h('button', { type: 'button', class: 'sx-server-open', onclick: openMachine },
          icon('computer'), h('strong', {}, 'This machine'), h('small', {}, 'The one CloudCLI runs on; no sign-in'))),
        ...saved.map((server) => card(server, '', [
          iconButton('pencil', `Edit ${server.name}`, () => void edit(server, user)),
          iconButton('trash', `Remove ${server.name}`, () => void remove(server)),
        ])),
      );
      if (config.length > 0) {
        body.append(h('p', { class: 'sx-group' }, 'From ~/.ssh/config on the CloudCLI machine'),
          ...config.map((server) => card(server, server.unsupported, [])));
      }
      if (saved.length + config.length === 0) {
        body.append(h('div', { class: 'sx-empty' }, h('p', {}, 'Add a server to browse its files and copy them to and from your project.')));
      }
    } catch (error) {
      body.replaceChildren(h('div', { class: 'sx-empty' },
        h('p', { role: 'alert' }, error instanceof Error ? error.message : String(error)),
        h('div', { class: 'sx-actions' }, h('button', { type: 'button', class: 'sx-button', onclick: () => void load() }, 'Try again'))));
    }
  };
  void load();
  return view;
}

/** Asks what one step of signing in needs; null when the user gives up. */
async function answerStep(root: HTMLElement, step: SftpConnectStep): Promise<Record<string, unknown> | null> {
  const connectAction = [{ id: 'go', label: 'Connect', look: 'primary' as const }];
  if (step.type === 'hostKey') {
    const result = await showDialog(root, {
      title: `First time connecting to ${step.host}`,
      text: [
        `Check that this is your server's ${step.keyType} fingerprint before you trust it:`,
        h('code', {}, step.fingerprint),
        'You are only asked once. If it ever changes, connecting is refused.',
      ],
      actions: [{ id: 'trust', label: 'Trust and connect', look: 'primary' }],
    });
    return result && { accept: true };
  }
  if (step.type === 'password') {
    const result = await showDialog(root, {
      title: `Password for ${step.account}`,
      text: [step.retry ? 'That password was not accepted. Try again.' : 'It is used for this connection and not saved.'],
      fields: [{ name: 'secret', label: 'Password', type: 'password' }],
      actions: connectAction,
    });
    return result && { secret: result.values.secret };
  }
  if (step.type === 'passphrase') {
    const result = await showDialog(root, {
      title: `Unlock ${step.key}`,
      text: [step.retry ? 'That passphrase does not open the key. Try again.' : 'This key has a passphrase. It is not saved. Leave it empty to go on without the key.'],
      fields: [{ name: 'secret', label: 'Passphrase', type: 'password' }],
      actions: connectAction,
    });
    return result && { secret: result.values.secret };
  }
  if (step.type === 'prompts') {
    const result = await showDialog(root, {
      title: step.title || 'The server asks',
      text: step.instructions ? [step.instructions] : [],
      fields: step.prompts.map(({ prompt, echo }, index) => ({
        name: String(index), label: prompt.trim() || 'Answer', type: echo ? 'text' : 'password', autocomplete: 'one-time-code',
      })),
      actions: connectAction,
    });
    return result && { answers: step.prompts.map((_prompt, index) => result.values[index]) };
  }
  return null;
}

/** Signs in; null when the user gives up or `isGone` says the tab has. Throws with the reason when it does not work. */
export async function signIn(root: HTMLElement, serverId: string, isGone: () => boolean): Promise<Extract<SftpConnectStep, { type: 'connected' }> | null> {
  let { attemptId, step } = await rpc<{ attemptId: string; step: SftpConnectStep }>('connect', { id: serverId });
  while (step.type !== 'connected') {
    if (step.type === 'failed') throw new Error(step.message);
    const answer = isGone() ? null : await answerStep(root, step);
    if (!answer) {
      void rpc('connect/cancel', { attemptId }).catch(() => undefined);
      return null;
    }
    ({ step } = await rpc<{ attemptId: string; step: SftpConnectStep }>('connect/answer', { ...answer, attemptId }));
  }
  if (isGone()) {
    void rpc('disconnect', { connectionId: step.connectionId }).catch(() => undefined);
    return null;
  }
  return step;
}
