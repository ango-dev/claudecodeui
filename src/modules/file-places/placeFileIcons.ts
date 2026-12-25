/** Which icon and colour a file gets, by its name: the same picture for a type as in CloudCLI's Files tab. */

import {
  Archive, Binary, Blocks, BookOpen, Box, Braces, Code2, Coffee, Cog, Cpu, Database, File, FileCheck, FileCode, FileCode2, FileSpreadsheet,
  FileText, FileType, Flame, FlaskConical, Gem, Globe, Hash, Hexagon, Image, Lock, Music2, NotebookPen, Palette, Scroll, Settings, Shield,
  SquareFunction, Terminal, Video, Workflow,
} from 'lucide';
import type { IconNode } from 'lucide';

type Look = readonly [IconNode, string];

/** Colours by name; `clay` is CloudCLI's accent, which stands where other themes have blue. */
const C = {
  yellow: '#eab308', gold: '#ca8a04', clay: '#c96442', green: '#22c55e', leaf: '#16a34a', emerald: '#10b981', orange: '#f97316', rust: '#ea580c',
  red: '#ef4444', brick: '#dc2626', cyan: '#06b6d4', violet: '#8b5cf6', purple: '#a855f7', lilac: '#c084fc', pink: '#ec4899', rose: '#f43f5e',
  indigo: '#6366f1', teal: '#0d9488', amber: '#f59e0b', honey: '#d97706', gray: 'var(--sx-muted)',
} as const;

const looks = new Map<string, Look>();
const add = (names: string, icon: IconNode, color: string) => { for (const name of names.split(' ')) looks.set(name, [icon, color]); };

// By extension.
add('js jsx mjs cjs', FileCode, C.yellow);
add('ts tsx mts cts', FileCode2, C.clay);
add('py pyw pyi', Code2, C.emerald);
add('ipynb', NotebookPen, C.orange);
add('rs', Cog, C.rust);
add('go', Hexagon, C.cyan);
add('rb erb', Gem, C.red);
add('php', Blocks, C.violet);
add('java jar', Coffee, C.brick);
add('kt kts', Hexagon, C.violet);
add('cs', Hexagon, C.purple);
add('c h cpp hpp cc', Cpu, C.clay);
add('swift', Flame, C.orange);
add('lua', SquareFunction, C.clay);
add('r', FlaskConical, C.clay);
add('html htm', Globe, C.rust);
add('css', Hash, C.clay);
add('scss sass', Hash, C.pink);
add('less', Hash, C.indigo);
add('vue', FileCode2, C.emerald);
add('svelte', FileCode2, C.orange);
add('json jsonc json5', Braces, C.gold);
add('yaml yml', Settings, C.lilac);
add('xml', FileCode, C.orange);
add('csv tsv', FileSpreadsheet, C.leaf);
add('sql', Database, C.clay);
add('graphql gql', Workflow, C.pink);
add('proto', Box, C.green);
add('env', Shield, C.gold);
add('md mdx markdown', BookOpen, C.clay);
add('txt rtf rst', FileText, C.gray);
add('doc docx', FileText, C.clay);
add('pdf', FileCheck, C.brick);
add('tex', Scroll, C.teal);
add('sh bash zsh fish', Terminal, C.green);
add('ps1', Terminal, C.clay);
add('bat cmd', Terminal, C.gray);
add('png jpg jpeg gif webp ico bmp tiff avif', Image, C.purple);
add('svg', Palette, C.amber);
add('mp3 wav ogg flac aac m4a opus', Music2, C.pink);
add('mp4 mov avi webm mkv m4v', Video, C.rose);
add('ttf otf woff woff2 eot', FileType, C.red);
add('zip tar gz tgz bz2 xz rar 7z', Archive, C.honey);
add('exe bin dll so dylib', Binary, C.gray);
add('wasm', Binary, C.purple);
add('toml ini cfg conf service', Settings, C.gray);
add('lock', Lock, C.gray);
add('log', Scroll, C.gray);
// By whole name, told from an extension by the slash.
add('/dockerfile /docker-compose.yml /docker-compose.yaml', Box, C.clay);
add('/.dockerignore', Box, C.gray);
add('/.gitignore /.gitmodules /.gitattributes /.editorconfig /.prettierignore', Settings, C.gray);
add('/.prettierrc', Settings, C.pink);
add('/.eslintrc /.eslintrc.js /.eslintrc.json /.eslintrc.cjs /eslint.config.js /eslint.config.mjs', Settings, C.violet);
add('/package.json', Braces, C.green);
add('/tsconfig.json', Braces, C.clay);
add('/package-lock.json /bun.lockb', Lock, C.gray);
add('/yarn.lock', Lock, C.clay);
add('/pnpm-lock.yaml /cargo.lock', Lock, C.orange);
add('/gemfile.lock', Lock, C.red);
add('/go.sum', Lock, C.cyan);
add('/cargo.toml', Cog, C.rust);
add('/gemfile', Gem, C.red);
add('/makefile', Terminal, C.gray);
add('/cmakelists.txt /webpack.config.js', Cog, C.clay);
add('/vite.config.ts /vite.config.js', Flame, C.purple);
add('/tailwind.config.js /tailwind.config.ts', Hash, C.cyan);
add('/license /license.md', FileCheck, C.gray);
add('/changelog.md', Scroll, C.clay);
add('/requirements.txt', FileText, C.emerald);
add('/go.mod', Hexagon, C.cyan);

export function fileLook(name: string): Look {
  const lower = name.toLowerCase();
  if (lower.startsWith('.env')) return [Shield, C.gold];
  return looks.get(`/${lower}`) ?? looks.get(lower.split('.').pop() ?? '') ?? [File, C.gray];
}
