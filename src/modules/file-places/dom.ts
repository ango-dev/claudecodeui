import {
  ArrowLeft, ArrowRight, Check, Code2, Copy, Download, ExternalLink, Eye, EyeOff, FileText, Folder, FolderPlus, Home, Link2, Maximize2, Minimize2,
  Monitor, Pencil, Plus, RefreshCw, Save, Search, Server, Trash2, Upload, X, ZoomIn, ZoomOut,
} from 'lucide';
import type { IconNode } from 'lucide';

/** Small DOM helpers. Text always goes in as text: file names come from other machines. */

/** Set as attributes: some are boolean properties, for which 'off' would mean on. */
const AS_ATTRIBUTE = new Set(['autocorrect', 'autocapitalize', 'spellcheck', 'autocomplete']);

type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value as EventListener);
    else if (key === 'class') element.className = String(value);
    else if (key in element && !AS_ATTRIBUTE.has(key) && !key.includes('-')) (element as unknown as Props)[key] = value;
    else element.setAttribute(key, String(value));
  }
  for (const child of children) if (child) element.append(child);
  return element;
}

const ICONS = {
  refresh: RefreshCw, folderPlus: FolderPlus, folder: Folder, link: Link2, eye: Eye, eyeOff: EyeOff, code: Code2, upload: Upload, download: Download,
  right: ArrowRight, left: ArrowLeft, pencil: Pencil, trash: Trash2, close: X, plus: Plus, check: Check, search: Search, filePlus: FileText,
  computer: Monitor, server: Server, copy: Copy, save: Save, expand: Maximize2, shrink: Minimize2, external: ExternalLink, home: Home, zoomIn: ZoomIn, zoomOut: ZoomOut,
} as const;

export type IconName = keyof typeof ICONS;

/** Draws a Lucide icon, by the name used here or as its shapes. */
export function icon(shape: IconName | IconNode, color?: string): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(key, value);
  if (color) svg.style.color = color;
  for (const [tag, attributes] of typeof shape === 'string' ? ICONS[shape] : shape) {
    const part = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attributes)) part.setAttribute(key, String(value));
    svg.append(part);
  }
  return svg;
}

export function iconButton(name: IconName, label: string, onclick: () => void, props: Props = {}): HTMLButtonElement {
  return h('button', { type: 'button', class: 'sx-icon', title: label, 'aria-label': label, onclick, ...props }, icon(name));
}

export function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1023.95 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1).replace(/\.0$/, '')} ${units[unit]}`;
}

/** How long ago, for the last month; the date before that. */
export function formatAge(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  const say = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'} ago`;
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return say(Math.floor(minutes / 60), 'hour');
  if (minutes < 30 * 24 * 60) return say(Math.floor(minutes / (24 * 60)), 'day');
  return new Date(time).toLocaleDateString();
}

/** Permission bits as `ls` writes them. */
export const formatMode = (mode: number): string => (
  [...'rwxrwxrwx'].map((letter, index) => ((mode >> (8 - index)) & 1 ? letter : '-')).join('')
);
