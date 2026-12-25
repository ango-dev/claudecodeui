/** One side of the tab: a folder's contents, where it is, and what is selected in it. */

import type { PlaceEntry } from '@/shared/types';
import { formatAge, formatMode, formatSize, h, icon, iconButton } from '@/modules/file-places/dom';
import type { IconName } from '@/modules/file-places/dom';
import { fileLook } from '@/modules/file-places/placeFileIcons';

/** Rows drawn at first and with each "Show more"; a folder can hold tens of thousands. */
const PAGE = 400;

/** A selected entry with its full path, taken when the action was chosen: the pane may show another folder a moment later. */
export type Selected = PlaceEntry & { path: string };

export type PaneAction = {
  icon: IconName;
  label: string;
  look?: 'primary' | 'danger';
  /** Left out for a selection it cannot be used on. */
  fits?: (selected: PlaceEntry[]) => boolean;
  run: (selected: Selected[]) => void;
};

export type PaneOptions = {
  title: string;
  /** In front of the path: whose files these are. */
  icon: IconName;
  load: (path: string) => Promise<{ path: string; entries: PlaceEntry[] }>;
  /** Icon buttons beside the path, before Hidden files and Refresh. */
  tools: HTMLElement[];
  /** Buttons with a word on them, around those. */
  places?: HTMLElement[];
  main?: HTMLElement;
  actions: PaneAction[];
  /** The folder the path starts at; nothing above it is shown. */
  top: () => string;
  topLabel: () => string;
  onPath?: (path: string) => void;
  /** Files dropped on the pane; left out where they cannot go. */
  onDrop?: (files: File[], folders: number) => void;
  /** A tap on a file's name, while nothing is selected. */
  onOpenFile: (file: Selected) => void;
};

export const isFolder = (entry: PlaceEntry): boolean => (entry.targetKind ?? entry.kind) === 'dir';

const HIDDEN_KEY = 'file-places-show-hidden';

export class Pane {
  readonly element: HTMLElement;
  path = '';
  /** The folder being opened, or open: what a refresh reads, also before the first listing is in. */
  private wanted = '';
  private entries: PlaceEntry[] = [];
  private readonly selected = new Set<string>();
  private shown = PAGE;
  private load = 0;
  private query = '';
  private readonly crumbs = h('nav', { class: 'sx-crumbs', 'aria-label': 'Folder' });
  private readonly list = h('div', { class: 'sx-list', role: 'list' });
  private readonly bar = h('div', { class: 'sx-selection', hidden: true });
  private readonly hiddenButton = iconButton('eye', 'Show hidden files', () => this.toggleHidden());
  private readonly filter = h('input', {
    type: 'text', placeholder: 'Filter this folder…', 'aria-label': 'Filter this folder', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', autocorrect: 'off',
    oninput: () => this.setFilter(this.filter.value),
    onkeydown: (event: KeyboardEvent) => { if (event.key === 'Escape' && this.query) this.setFilter(''); },
  });
  private readonly clearFilter = iconButton('close', 'Clear the filter', () => {
    this.setFilter('');
    this.filter.focus();
  }, { hidden: true });
  private readonly columns = h('div', { class: 'sx-columns', 'aria-hidden': 'true' },
    h('span', {}, 'Name'), h('span', {}, 'Size'), h('span', {}, 'Modified'), h('span', { class: 'sx-perms' }, 'Permissions'));

  constructor(private readonly options: PaneOptions) {
    this.element = h('section', { class: 'sx-pane', 'aria-label': options.title },
      h('header', { class: 'sx-pane-head' },
        h('div', { class: 'sx-bar-line' }, this.crumbs,
          h('div', { class: 'sx-tools' }, ...options.places ?? [], ...options.tools, this.hiddenButton,
            iconButton('refresh', 'Refresh', () => void this.refresh()), options.main ?? null)),
        h('div', { class: 'sx-filter' }, icon('search'), this.filter, this.clearFilter)),
      this.columns, this.list, this.bar);
    if (options.onDrop) this.acceptDrops(options.onDrop);
    this.hiddenButton.setAttribute('aria-pressed', String(showsHidden()));
  }

  full(name: string): string { return `${this.path.replace(/\/$/, '')}/${name}`; }

  async open(path: string): Promise<void> {
    const load = ++this.load;
    this.wanted = path;
    if (this.path && path !== this.path && this.selected.size > 0) this.clearSelection();
    const slow = setTimeout(() => this.list.classList.add('sx-loading'), 150);
    try {
      const { path: opened, entries } = await this.options.load(path);
      if (load !== this.load) return;
      if (opened !== this.path) {
        this.selected.clear();
        this.shown = PAGE;
        this.list.scrollTop = 0;
        this.showFilter('');
      }
      this.path = opened;
      const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      this.entries = entries.sort((a, b) => Number(isFolder(b)) - Number(isFolder(a)) || names.compare(a.name, b.name));
      const present = new Set(entries.map(({ name }) => name));
      for (const name of this.selected) if (!present.has(name)) this.selected.delete(name);
      this.options.onPath?.(opened);
      this.draw();
    } catch (error) {
      if (load !== this.load) return;
      this.drawCrumbs(this.path || path);
      this.columns.hidden = true;
      this.list.replaceChildren(h('div', { class: 'sx-empty' },
        h('p', { role: 'alert' }, error instanceof Error ? error.message : String(error)),
        h('div', { class: 'sx-actions' },
          this.path && this.path !== path ? h('button', { type: 'button', class: 'sx-button', onclick: () => void this.open(this.path) }, 'Go back') : null,
          h('button', { type: 'button', class: 'sx-button', onclick: () => void this.open(path) }, 'Try again'))));
    } finally {
      clearTimeout(slow);
      if (load === this.load) this.list.classList.remove('sx-loading');
    }
  }

  refresh(): Promise<void> { return this.open(this.wanted || this.options.top()); }

  /** Shows a message in place of the list. */
  say(message: string): void {
    this.load += 1;
    this.path = '';
    this.wanted = '';
    this.entries = [];
    this.selected.clear();
    this.crumbs.replaceChildren();
    this.columns.hidden = true;
    this.list.replaceChildren(h('div', { class: 'sx-empty' }, h('p', {}, message)));
    this.drawBar();
  }

  clearSelection(): void {
    this.selected.clear();
    this.draw();
  }

  redraw(): void { if (this.path) this.draw(); }

  private toggleHidden(): void {
    try {
      localStorage.setItem(HIDDEN_KEY, showsHidden() ? '0' : '1');
    } catch { /* private mode */ }
    this.element.dispatchEvent(new CustomEvent('sx-hidden', { bubbles: true }));
  }

  private setFilter(query: string): void {
    this.showFilter(query);
    this.shown = PAGE;
    this.draw();
  }

  private showFilter(query: string): void {
    this.query = query;
    if (this.filter.value !== query) this.filter.value = query;
    this.clearFilter.hidden = query === '';
  }

  private visible(): PlaceEntry[] {
    const shown = showsHidden() ? this.entries : this.entries.filter(({ name }) => !name.startsWith('.'));
    const query = this.query.trim().toLowerCase();
    return query ? shown.filter(({ name }) => name.toLowerCase().includes(query)) : shown;
  }

  private draw(): void {
    this.hiddenButton.setAttribute('aria-pressed', String(showsHidden()));
    this.drawCrumbs(this.path);
    const visible = this.visible();
    const names = new Set(visible.map(({ name }) => name));
    for (const name of this.selected) if (!names.has(name)) this.selected.delete(name);
    const rows: HTMLElement[] = visible.slice(0, this.shown).map((entry) => this.row(entry));
    if (visible.length > this.shown) {
      rows.push(h('button', {
        type: 'button', class: 'sx-button sx-more', onclick: () => {
          this.shown += PAGE;
          this.draw();
        },
      }, `Show more (${visible.length - this.shown} left)`));
    }
    if (visible.length === 0) {
      rows.push(h('div', { class: 'sx-empty' }, h('p', {}, this.query ? 'Nothing here has that in its name' : this.entries.length > 0 ? 'Only hidden files here' : 'This folder is empty')));
    }
    this.columns.hidden = visible.length === 0;
    this.list.classList.toggle('sx-selecting', this.selected.size > 0);
    this.list.replaceChildren(...rows);
    this.drawBar();
  }

  private row(entry: PlaceEntry): HTMLElement {
    const folder = isFolder(entry);
    const toggle = () => {
      const on = !this.selected.has(entry.name);
      if (on) this.selected.add(entry.name);
      else this.selected.delete(entry.name);
      row.classList.toggle('sx-on', on);
      check.setAttribute('aria-checked', String(on));
      this.list.classList.toggle('sx-selecting', this.selected.size > 0);
      this.drawBar();
    };
    const isOn = this.selected.has(entry.name);
    const check = h('button', {
      type: 'button', class: 'sx-check', role: 'checkbox', 'aria-checked': String(isOn), 'aria-label': `Select ${entry.name}`, onclick: toggle,
    }, h('span', {}, icon('check')));
    const row = h('div', { class: `sx-row${isOn ? ' sx-on' : ''}`, role: 'listitem' },
      check,
      h('button', {
        type: 'button', class: 'sx-name', title: entry.name,
        onclick: () => {
          if (folder) void this.open(this.full(entry.name));
          // In the middle of selecting, the whole row selects.
          else if (this.selected.size > 0) toggle();
          else this.options.onOpenFile({ ...entry, path: this.full(entry.name) });
        },
      },
      h('span', { class: `sx-label${folder ? ' sx-folder' : ''}` },
        folder ? icon('folder') : entry.targetKind === 'other' ? icon('link') : icon(...fileLook(entry.name)),
        h('span', {}, entry.name)),
      h('span', {}, folder ? '' : formatSize(entry.size)),
      h('span', {}, formatAge(entry.mtime)),
      h('span', { class: 'sx-perms' }, formatMode(entry.mode))));
    return row;
  }

  private drawCrumbs(path: string): void {
    const top = this.options.top().replace(/\/$/, '');
    const inside = path.startsWith(`${top}/`) ? path.slice(top.length + 1).split('/').filter(Boolean) : [];
    const crumb = (label: string, target: string, isLast: boolean) => h('button', {
      type: 'button', class: 'sx-crumb', 'aria-current': isLast ? 'page' : undefined, onclick: () => void this.open(target),
    }, label);
    this.crumbs.replaceChildren(icon(this.options.icon), crumb(this.options.topLabel(), top || '/', inside.length === 0));
    inside.forEach((name, index) => {
      // The root is itself written as a slash.
      if (index > 0 || top !== '') this.crumbs.append(h('span', { 'aria-hidden': 'true' }, '/'));
      this.crumbs.append(crumb(name, `${top}/${inside.slice(0, index + 1).join('/')}`, index === inside.length - 1));
    });
    this.crumbs.scrollLeft = this.crumbs.scrollWidth;
  }

  private drawBar(): void {
    const chosen = this.entries.filter(({ name }) => this.selected.has(name));
    this.bar.hidden = chosen.length === 0;
    if (chosen.length === 0) return;
    this.bar.replaceChildren(
      iconButton('close', 'Clear selection', () => this.clearSelection()),
      h('span', { class: 'sx-count', role: 'status' }, `${chosen.length} selected`),
      ...this.options.actions.filter(({ fits }) => !fits || fits(chosen)).map((action) => h('button', {
        type: 'button', class: `sx-button ${action.look ? `sx-${action.look}` : ''}`, onclick: () => action.run(chosen.map((entry) => ({ ...entry, path: this.full(entry.name) }))), title: action.label,
      }, icon(action.icon), h('span', {}, action.label))),
    );
  }

  private acceptDrops(onDrop: (files: File[], folders: number) => void): void {
    const over = (event: DragEvent, on: boolean) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      this.element.classList.toggle('sx-dropping', on);
    };
    this.element.addEventListener('dragover', (event) => over(event, true));
    this.element.addEventListener('dragleave', (event) => {
      if (!this.element.contains(event.relatedTarget as Node | null)) over(event, false);
    });
    this.element.addEventListener('drop', (event) => {
      over(event, false);
      // A dropped folder shows up as a file that cannot be read.
      const files = [...(event.dataTransfer?.items ?? [])]
        .filter((item) => item.kind === 'file' && !isDropOfFolder(item))
        .map((item) => item.getAsFile()).filter((file): file is File => file !== null);
      const folders = [...(event.dataTransfer?.items ?? [])].filter(isDropOfFolder).length;
      onDrop(files, folders);
    });
  }
}

const isDropOfFolder = (item: DataTransferItem): boolean => item.webkitGetAsEntry?.()?.isDirectory === true;

/** Shown unless turned off, as in the project's own tree. */
function showsHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) !== '0';
  } catch {
    return true;
  }
}
