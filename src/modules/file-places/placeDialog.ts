/** Dialogs over the tab: one form shape for every question. */

import { h } from '@/modules/file-places/dom';

export type Field = {
  name: string;
  label: string;
  value?: string;
  type?: 'text' | 'password' | 'number';
  placeholder?: string;
  hint?: string;
  autocomplete?: string;
};

export type DialogOptions = {
  title: string;
  /** Paragraphs. */
  text?: (string | HTMLElement)[];
  fields?: Field[];
  /** Left to right; the last is what Enter does. */
  actions: { id: string; label: string; look?: 'primary' | 'danger' }[];
  /** Runs before the dialog closes; what it throws is shown and keeps it open. */
  submit?: (action: string, values: Record<string, string>) => Promise<void>;
};

export type DialogResult = { action: string; values: Record<string, string> };

const open = new Set<() => void>();

/** Closes every dialog as if cancelled; for when the tab goes away. */
export function closeDialogs(): void {
  for (const close of [...open]) close();
}

/** Resolves with the action chosen, or null when the dialog is dismissed (or the tab is gone already). */
export function showDialog(root: HTMLElement, options: DialogOptions): Promise<DialogResult | null> {
  if (!root.isConnected) return Promise.resolve(null);
  return new Promise((resolve) => {
    const before = document.activeElement as HTMLElement | null;
    const inputs = (options.fields ?? []).map((field) => h('input', {
      name: field.name, type: field.type ?? 'text', value: field.value ?? '', placeholder: field.placeholder ?? '',
      autocomplete: field.autocomplete ?? 'off', autocapitalize: 'off', spellcheck: 'false', autocorrect: 'off',
      ...(field.type === 'number' ? { inputMode: 'numeric' } : {}),
    }));
    const error = h('p', { class: 'sx-error', role: 'alert', hidden: true });
    const finish = (result: DialogResult | null) => {
      open.delete(close);
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      before?.focus?.({ preventScroll: true });
      resolve(result);
    };
    let isSubmitting = false;
    /** What was confirmed is under way, so it is too late for the user to take it back here. */
    const dismiss = () => { if (!isSubmitting) finish(null); };
    const close = () => finish(null);
    const choose = async (action: string) => {
      const values = Object.fromEntries(inputs.map((input) => [input.name, input.value]));
      if (options.submit) {
        isSubmitting = true;
        allButtons.forEach((button) => { button.disabled = true; });
        try {
          await options.submit(action, values);
        } catch (failure) {
          error.textContent = failure instanceof Error ? failure.message : String(failure);
          error.hidden = false;
          isSubmitting = false;
          allButtons.forEach((button) => { button.disabled = false; });
          return;
        }
      }
      isSubmitting = false;
      finish({ action, values });
    };
    const main = options.actions[options.actions.length - 1];
    const buttons = options.actions.map(({ id, label, look }) => h('button', {
      type: id === main.id ? 'submit' : 'button',
      class: `sx-button ${look ? `sx-${look}` : ''}`,
      onclick: id === main.id ? undefined : () => void choose(id),
    }, label));
    const allButtons = [h('button', { type: 'button', class: 'sx-button', onclick: dismiss }, 'Cancel'), ...buttons];
    const titleId = `sx-title-${Math.random().toString(36).slice(2)}`;
    const form = h('form', {
      class: 'sx-dialog', role: 'dialog', tabIndex: -1, 'aria-modal': 'true', 'aria-labelledby': titleId,
      onsubmit: (event: Event) => {
        event.preventDefault();
        void choose(main.id);
      },
    },
    h('h2', { id: titleId }, options.title),
    ...(options.text ?? []).map((line) => (typeof line === 'string' ? h('p', {}, line) : line)),
    ...(options.fields ?? []).map((field, index) => h('label', { class: 'sx-field' },
      h('span', {}, field.label), inputs[index], field.hint ? h('small', {}, field.hint) : null)),
    error,
    h('div', { class: 'sx-actions' }, ...allButtons));
    // A click, not the press before it: closing on the press lets the rest of
    // the tap land on whatever is underneath.
    let pressedOutside = false;
    const overlay = h('div', {
      class: 'sx-overlay',
      onpointerdown: (event: Event) => { pressedOutside = event.target === overlay; },
      onclick: (event: Event) => {
        if (pressedOutside && event.target === overlay && inputs.every((input) => !input.value)) dismiss();
      },
    }, form);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        dismiss();
      } else if (event.key === 'Tab') {
        const focusable = [...form.querySelectorAll<HTMLElement>('input, button:not(:disabled)')];
        const edge = event.shiftKey ? focusable[0] : focusable[focusable.length - 1];
        if (document.activeElement === edge || !form.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? focusable[focusable.length - 1] : focusable[0])?.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    open.add(close);
    root.append(overlay);
    // Without fields, no button: a dialog can open while the user is typing
    // elsewhere, and that Enter must not answer it.
    (inputs[0] ?? form).focus({ preventScroll: true });
    inputs[0]?.select();
  });
}
