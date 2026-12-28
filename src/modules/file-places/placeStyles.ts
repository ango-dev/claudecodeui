/** The stylesheet of the views in this module. Colours, radius and motion are CloudCLI's own variables, so it follows the theme. */

const CSS = `
.sx-root {
  --sx-bg:hsl(var(--background, 48 33.3% 97.1%)); --sx-fg:hsl(var(--foreground, 60 2.6% 7.6%));
  --sx-card:hsl(var(--card, 0 0% 100%)); --sx-primary:hsl(var(--primary, 15 58.5% 41.6%));
  --sx-primary-fg:hsl(var(--primary-foreground, 0 0% 100%)); --sx-soft:hsl(var(--primary, 15 58.5% 41.6%) / .1);
  --sx-muted:hsl(var(--muted-foreground, 45 4% 38.8%)); --sx-accent:hsl(var(--accent, 38.8 34.7% 90.4%));
  --sx-border:hsl(var(--border, 30 21.9% 87.5%)); --sx-input:hsl(var(--input, 33.3 20.9% 83.1%));
  --sx-ring:hsl(var(--ring, 15.1 55.6% 52.4%)); --sx-danger:hsl(var(--destructive, 4.1 59.1% 44.1%));
  --sx-link:hsl(var(--link, 218.4 61.3% 43.5%)); --sx-green:hsl(95 45% 28%);
  --sx-radius:var(--radius, .75rem); --sx-ease:var(--motion-ease, cubic-bezier(.32, .72, 0, 1));
  --sx-hover:hsl(var(--accent, 38.8 34.7% 90.4%) / .6); --sx-tool:1.75rem;
  position:relative; display:flex; flex-direction:column; height:100%; min-height:0; overflow:hidden;
  background:var(--sx-bg); color:var(--sx-fg); font-size:.875rem; line-height:1.25rem;
  font-family:Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
/* Sizes are those of CloudCLI's Files tab, in rem as there, so both follow the page. */
.dark .sx-root { --sx-green:hsl(90 40% 62%); }
.sx-root *, .sx-root *::before { box-sizing:border-box; }
.sx-root [hidden] { display:none !important; }
.sx-root :where(h2, h3, p) { margin:0; font-weight:inherit; font-size:inherit; }
.sx-root :where(button:not(.cm-button)) { font:inherit; color:inherit; background:none; border:0; padding:0; cursor:pointer; touch-action:manipulation; -webkit-tap-highlight-color:transparent; }
.sx-root button:disabled { opacity:.5; cursor:default; }
.sx-root svg { width:.9375rem; height:.9375rem; flex:none; display:block; }
.sx-root :focus-visible { outline:2px solid var(--sx-ring); outline-offset:-1px; }

.sx-root .sx-icon { display:flex; align-items:center; justify-content:center; width:var(--sx-tool); height:var(--sx-tool); flex:none; border-radius:calc(var(--sx-radius) - 4px); color:var(--sx-fg); }
.sx-root .sx-icon[aria-pressed="true"] { background:var(--sx-accent); }
.sx-root .sx-button { display:inline-flex; align-items:center; justify-content:center; gap:.375rem; height:var(--sx-tool); padding:0 .625rem; border:1px solid var(--sx-border); border-radius:calc(var(--sx-radius) - 4px); background:var(--sx-card); white-space:nowrap; font-size:.8125rem; font-weight:500; }
.sx-root .sx-button.sx-primary { background:var(--sx-primary); border-color:transparent; color:var(--sx-primary-fg); }
.sx-root .sx-button.sx-danger { color:var(--sx-danger); }
.sx-root .sx-place { height:var(--sx-tool); padding:0 .4375rem; border-radius:calc(var(--sx-radius) - 4px); font-size:.8125rem; color:var(--sx-muted); white-space:nowrap; }
.sx-divider { width:1px; height:1rem; margin:0 .125rem; background:var(--sx-border); flex:none; }
@media (hover:hover) {
  .sx-root :is(.sx-icon, .sx-button, .sx-crumb, .sx-place):hover:not(:disabled) { background:var(--sx-accent); color:var(--sx-fg); }
  .sx-root .sx-button.sx-primary:hover:not(:disabled) { background:var(--sx-primary); color:var(--sx-primary-fg); filter:brightness(1.07); }
  .sx-row:hover:not(.sx-on), .sx-server:hover { background:var(--sx-hover); }
}

.sx-top { display:flex; align-items:center; gap:.5rem; padding:.25rem .75rem; border-bottom:1px solid var(--sx-border); }
.sx-where { display:flex; align-items:center; gap:.4375rem; min-width:0; flex:1; font-weight:500; }
.sx-where span:last-child { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sx-dot { width:7px; height:7px; border-radius:50%; background:#4f9d3a; flex:none; }
.sx-lost .sx-dot { background:var(--sx-danger); }
.sx-switch { display:none; padding:2px; border-radius:calc(var(--sx-radius) - 2px); background:var(--sx-accent); }
.sx-root .sx-switch button { padding:0 .625rem; height:calc(var(--sx-tool) - 4px); border-radius:calc(var(--sx-radius) - 4px); color:var(--sx-muted); font-size:.8125rem; }
.sx-root .sx-switch button[aria-pressed="true"] { background:var(--sx-card); color:var(--sx-fg); font-weight:500; }
.sx-narrow .sx-switch { display:flex; }
.sx-notice { display:flex; align-items:center; gap:.625rem; padding:.375rem .75rem; border-bottom:1px solid var(--sx-border); background:var(--sx-soft); }
.sx-notice p { flex:1; }

.sx-panes { display:grid; grid-template-columns:1fr 1fr; flex:1; min-height:0; }
.sx-pane { container-type:inline-size; position:relative; display:flex; flex-direction:column; min-width:0; min-height:0; }
.sx-panes.sx-single { grid-template-columns:1fr; }
.sx-single .sx-pane { display:flex !important; }
.sx-pane + .sx-pane { border-left:1px solid var(--sx-border); }
.sx-narrow .sx-panes { grid-template-columns:1fr; }
.sx-narrow .sx-pane { border-left:0 !important; }
.sx-narrow .sx-panes[data-side="project"] .sx-pane:nth-child(2), .sx-narrow .sx-panes[data-side="server"] .sx-pane:nth-child(1) { display:none; }
.sx-pane.sx-dropping::after { content:"Drop to upload here"; position:absolute; inset:0; display:flex; align-items:center; justify-content:center; border:2px dashed var(--sx-primary); background:hsl(var(--background, 48 33.3% 97.1%) / .9); font-weight:500; pointer-events:none; }

.sx-pane-head { padding:.625rem .75rem .5rem; border-bottom:1px solid var(--sx-border); }
/* The path and the tools share a line while there is room for both. */
.sx-bar-line { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:.125rem .5rem; margin-bottom:.5rem; }
.sx-tools { display:flex; align-items:center; gap:.125rem; flex:none; }
.sx-bar-line .sx-tools { flex:0 1 auto; flex-wrap:wrap; justify-content:flex-end; min-width:0; }
.sx-tools .sx-button { margin-left:.25rem; }
.sx-crumbs { display:flex; align-items:center; flex:1 1 13rem; min-width:0; overflow-x:auto; scrollbar-width:none; color:var(--sx-muted); overscroll-behavior-x:contain; }
.sx-crumbs::-webkit-scrollbar { display:none; }
.sx-crumbs svg { margin-right:.1875rem; }
.sx-root .sx-crumb { padding:.1875rem .25rem; border-radius:5px; white-space:nowrap; flex:none; }
.sx-root .sx-crumb[aria-current] { color:var(--sx-fg); font-weight:500; }
.sx-filter { position:relative; }
.sx-filter > svg { position:absolute; left:.5rem; top:50%; transform:translateY(-50%); width:.875rem; height:.875rem; color:var(--sx-muted); pointer-events:none; }
.sx-filter input { display:block; width:100%; height:2rem; padding:0 2rem; border:1px solid var(--sx-input); border-radius:calc(var(--sx-radius) - 4px); background:transparent; color:var(--sx-fg); font:inherit; box-shadow:0 1px 2px hsl(var(--shadow-color, 30 6% 15%) / .05); }
.sx-filter input::placeholder { color:var(--sx-muted); opacity:1; }
.sx-root .sx-filter .sx-icon { position:absolute; right:.125rem; top:50%; transform:translateY(-50%); width:1.5rem; height:1.5rem; }
.sx-filter .sx-icon svg { width:.75rem; height:.75rem; }

.sx-columns, .sx-name { display:grid; grid-template-columns:5fr 2fr 3fr 2fr; gap:.5rem; align-items:center; }
/* Too narrow for permissions beside the rest: the name takes the room. */
@container (max-width:35rem) {
  .sx-columns, .sx-name { grid-template-columns:7fr 2.4fr 3fr; }
  .sx-perms { display:none; }
  /* This machine's many tools go below the path, and Upload beside it. */
  .sx-single .sx-bar-line { gap:.25rem .125rem; }
  .sx-single .sx-bar-line .sx-tools { display:contents; }
  .sx-single .sx-crumbs { flex-basis:calc(100% - 7rem); }
  .sx-single .sx-bar-line .sx-primary { order:1; }
  .sx-single .sx-bar-line :is(.sx-place, .sx-divider, .sx-icon) { order:2; }
  /* Between two panes there is no room for the words of all four. */
  .sx-panes:not(.sx-single) .sx-selection .sx-button:not(.sx-primary) span { display:none; }
}
.sx-columns { padding:.375rem .75rem .25rem 1rem; border-bottom:1px solid var(--sx-border); font-size:10px; line-height:15px; font-weight:600; letter-spacing:.05em; text-transform:uppercase; color:var(--sx-muted); opacity:.8; }
.sx-columns span { overflow:hidden; text-overflow:clip; }
.sx-list { flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; padding:.25rem .5rem; }
.sx-list.sx-loading { opacity:.5; pointer-events:none; }
.sx-row { position:relative; border-left:2px solid transparent; border-radius:calc(var(--sx-radius) - 6px); content-visibility:auto; contain-intrinsic-size:auto 1.65rem; }
.sx-row.sx-on { background:var(--sx-soft); }
.sx-root .sx-name { width:100%; padding:3px .5rem 3px 4px; text-align:left; color:var(--sx-muted); }
.sx-name > span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-variant-numeric:tabular-nums; min-width:0; }
.sx-name > .sx-perms { font-family:"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }
.sx-name > .sx-label { display:flex; align-items:center; gap:.375rem; padding-left:1.125rem; font-size:13px; line-height:1.25; color:hsl(var(--foreground, 60 2.6% 7.6%) / .9); }
.sx-label span { overflow:hidden; text-overflow:ellipsis; }
.sx-label.sx-folder { font-weight:500; color:var(--sx-fg); }
.sx-label svg { width:1rem; height:1rem; color:var(--sx-muted); }
/* The box stands where the Files tab has its arrow, and is a good deal larger to a finger than to the eye. */
.sx-root .sx-check { position:absolute; z-index:1; left:-.625rem; top:0; bottom:0; width:2.0625rem; padding-left:.5625rem; display:flex; align-items:center; justify-content:center; }
.sx-check span { display:flex; align-items:center; justify-content:center; width:.875rem; height:.875rem; border:1.5px solid hsl(var(--muted-foreground, 45 4% 38.8%) / .45); border-radius:4px; color:transparent; }
.sx-check svg { width:.625rem !important; height:.625rem !important; stroke-width:3.5; }
.sx-check[aria-checked="true"] span { background:var(--sx-primary); border-color:var(--sx-primary); color:var(--sx-primary-fg); }
@media (hover:hover) and (pointer:fine) {
  .sx-check span { opacity:0; }
  :is(.sx-row:hover, .sx-selecting) .sx-check span, .sx-check:focus-visible span, .sx-check[aria-checked="true"] span { opacity:1; }
}
.sx-root .sx-more { width:100%; margin:.375rem 0; }
.sx-empty { padding:2rem 1.25rem; text-align:center; color:var(--sx-muted); }
.sx-empty .sx-actions { justify-content:center; margin-top:.75rem; }
.sx-selection { display:flex; align-items:center; flex-wrap:wrap; gap:.25rem; padding:.25rem .5rem; border-top:1px solid var(--sx-border); background:var(--sx-card); }
.sx-count { flex:1; min-width:4.5rem; font-size:.8125rem; color:var(--sx-muted); white-space:nowrap; }

.sx-transfers { border-top:1px solid var(--sx-border); max-height:32%; overflow-y:auto; overscroll-behavior:contain; flex:none; padding-bottom:.25rem; background:var(--sx-card); font-size:.8125rem; }
.sx-transfers header { position:sticky; top:0; z-index:1; display:flex; align-items:center; justify-content:space-between; padding:.1875rem .75rem; background:var(--sx-card); font-weight:500; }
.sx-root .sx-transfers header button { padding:.125rem .25rem; color:var(--sx-muted); }
.sx-transfer { padding:2px .75rem; }
.sx-transfer-line { display:flex; align-items:center; gap:.5rem; min-height:1.25rem; }
.sx-transfer-line > svg { color:var(--sx-muted); }
.sx-root .sx-transfer .sx-icon { width:1.25rem; height:1.25rem; }
.sx-transfer .sx-icon svg { width:.75rem; height:.75rem; }
.sx-transfer-title { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sx-transfer-state { color:var(--sx-muted); font-variant-numeric:tabular-nums; }
.sx-transfer.sx-bad .sx-transfer-state { color:var(--sx-danger); }
.sx-bar { height:2px; margin:2px 0 2px 1.4375rem; border-radius:2px; background:var(--sx-accent); overflow:hidden; }
.sx-bar div { height:100%; background:var(--sx-primary); transform-origin:left; transition:transform .5s linear; }
.sx-transfer ul { margin:0 0 .125rem 1.4375rem; padding:0; list-style:none; color:var(--sx-muted); overflow-wrap:anywhere; }

.sx-servers { flex:1; overflow-y:auto; }
.sx-servers-head { display:flex; align-items:center; gap:.25rem; padding:.625rem .75rem .5rem; margin-bottom:.25rem; border-bottom:1px solid var(--sx-border); font-weight:500; }
.sx-servers-head h3 { flex:1; }
.sx-group { padding:.75rem .75rem .25rem 1rem; font-size:10px; line-height:15px; font-weight:600; letter-spacing:.05em; text-transform:uppercase; color:var(--sx-muted); }
.sx-server { display:flex; align-items:center; margin:0 .5rem; border-radius:calc(var(--sx-radius) - 6px); }
.sx-root .sx-server-open { display:flex; align-items:center; gap:.5rem; flex:1; min-width:0; min-height:2rem; padding:.1875rem .5rem; text-align:left; font-size:13px; }
.sx-server-open > svg { color:var(--sx-muted); }
.sx-server-open strong { flex:none; max-width:45%; font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sx-server-open small { min-width:0; color:var(--sx-muted); font-size:inherit; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

.sx-edit { position:absolute; inset:0; z-index:5; display:flex; flex-direction:column; background:var(--sx-bg); }
.sx-edit.sx-full { position:fixed; z-index:9999; padding-top:env(safe-area-inset-top, 0px); padding-bottom:env(safe-area-inset-bottom, 0px); }
.sx-root:has(.sx-full) :is(.sx-overlay, .sx-toast) { position:fixed; z-index:10000; }
.sx-edit-head { display:flex; align-items:center; justify-content:space-between; gap:.5rem; padding:.375rem .75rem; border-bottom:1px solid var(--sx-border); }
.sx-edit-file { min-width:0; flex:1; }
.sx-edit-file > div { display:flex; align-items:center; gap:.5rem; min-width:0; }
.sx-edit-file > div + div { gap:.25rem; }
.sx-edit-file :is(h3, p) { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sx-edit-file h3 { font-weight:500; }
.sx-edit-file p { font-size:.75rem; line-height:1rem; color:var(--sx-muted); }
.sx-unsaved { width:.5rem; height:.5rem; flex:none; border-radius:50%; background:#f59e0b; }
.sx-root .sx-copy { flex:none; padding:.125rem; border-radius:4px; color:var(--sx-muted); }
.sx-copy svg { width:.75rem; height:.75rem; }
.sx-root .sx-edit-head .sx-icon { color:var(--sx-muted); }
.sx-edit-head .sx-icon svg { width:1rem; height:1rem; }
.sx-root .sx-edit-head .sx-icon.sx-saved { color:var(--sx-green); background:hsl(95 45% 45% / .14); }
.sx-edit-foot { display:flex; gap:.75rem; padding:.375rem .75rem; border-top:1px solid var(--sx-border); background:hsl(var(--muted, 36.9 39.4% 93.5%)); color:var(--sx-muted); font-size:.75rem; line-height:1rem; }
.sx-edit-foot span:last-child { margin-left:auto; }
@media (hover:none) { .sx-edit-foot span:last-child { display:none; } }
.sx-edit-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.sx-surface { flex:1; min-height:0; }
.sx-surface .cm-content:focus-visible { outline:none; }
.sx-surface .cm-scroller { overscroll-behavior:contain; }
/* Below 16px iOS zooms the page to whatever is being typed in. */
@media (pointer:coarse) { .sx-surface .cm-textfield { font-size:16px !important; } }
.sx-surface .cm-deletedChunk { background:rgb(239 68 68 / .13) !important; }
.sx-surface .cm-changedLine, .sx-surface .cm-insertedLine { background:rgb(34 197 94 / .13) !important; }
.sx-root .sx-merge { margin:2px 4px 2px 0; padding:1px 8px; border-radius:5px; background:var(--sx-primary); color:var(--sx-primary-fg); font:500 12px/18px Geist, sans-serif; }
.sx-comparing { display:flex; align-items:center; justify-content:space-between; gap:.75rem; padding:.25rem .75rem; border-bottom:1px solid var(--sx-border); background:var(--sx-soft); font-size:.8125rem; }

.sx-media { align-items:center; justify-content:center; gap:1rem; padding:.5rem; background:hsl(var(--muted, 36.9 39.4% 93.5%) / .3); color:var(--sx-muted); }
.sx-media :is(img, video) { max-width:100%; max-height:100%; object-fit:contain; }
.sx-media:has(img) { overflow:hidden; user-select:none; }
.sx-root .sx-zoom { min-width:3rem; font-variant-numeric:tabular-nums; }
.sx-media audio { width:100%; max-width:36rem; }
.sx-media iframe { width:100%; height:100%; border:0; background:#fff; }
.sx-other { margin:auto; max-width:28rem; padding:2rem; display:flex; flex-direction:column; align-items:center; gap:.5rem; text-align:center; color:var(--sx-muted); }
.sx-other > span { display:flex; align-items:center; justify-content:center; width:4rem; height:4rem; margin-bottom:.5rem; border-radius:50%; background:hsl(var(--muted, 36.9 39.4% 93.5%)); }
.sx-other > span svg { width:2rem; height:2rem; stroke-width:1.5; }
.sx-other h3 { font-size:1.125rem; line-height:1.75rem; font-weight:500; color:var(--sx-fg); }
.sx-other .sx-actions { margin-top:1rem; }

.sx-markdown { flex:1; overflow-y:auto; padding:1.5rem max(1.25rem, calc((100% - 52rem) / 2)); line-height:1.7; overflow-wrap:break-word; }
.sx-markdown > :first-child { margin-top:0; }
.sx-root .sx-markdown :is(p, ul, ol, blockquote, pre, .sx-table) { margin:.85em 0; }
.sx-root .sx-markdown :is(h1, h2, h3, h4) { margin:1.3em 0 .5em; font-weight:600; line-height:1.3; }
.sx-markdown h1 { font-size:2em; } .sx-root .sx-markdown h2 { font-size:1.45em; } .sx-root .sx-markdown h3 { font-size:1.25em; }
.sx-markdown :is(ul, ol) { padding-left:1.6em; } .sx-markdown ul { list-style:disc; } .sx-markdown ol { list-style:decimal; }
.sx-root .sx-markdown li > :is(p, ul, ol) { margin:.2em 0; }
.sx-markdown a { color:var(--sx-link); }
.sx-markdown blockquote { padding-left:1rem; border-left:4px solid var(--sx-border); color:var(--sx-muted); font-style:italic; }
.sx-markdown hr { margin:2em 0; border:0; border-top:1px solid var(--sx-border); }
.sx-markdown img { max-width:100%; border-radius:8px; }
.sx-markdown code { font-family:"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size:.875em; }
.sx-markdown :not(pre) > code { padding:.125rem .375rem; border:1px solid var(--sx-border); border-radius:6px; background:hsl(var(--muted, 36.9 39.4% 93.5%)); }
.sx-markdown pre { padding:1rem; overflow-x:auto; border-radius:.75rem; background:hsl(var(--muted, 36.9 39.4% 93.5%)); line-height:1.5; }
.sx-table { overflow-x:auto; }
.sx-markdown table { border-collapse:collapse; min-width:100%; }
.sx-markdown :is(th, td) { padding:.5rem .75rem; border:1px solid var(--sx-border); text-align:left; vertical-align:top; }
.sx-markdown th { background:hsl(var(--muted, 36.9 39.4% 93.5%) / .6); font-weight:600; }
.sx-markdown :is(.tok-keyword, .tok-typeName) { color:var(--sx-primary); } .sx-markdown :is(.tok-string, .tok-string2) { color:var(--sx-green); }
.sx-markdown :is(.tok-number, .tok-bool, .tok-atom, .tok-propertyName) { color:var(--sx-link); } .sx-markdown .tok-comment { color:var(--sx-muted); font-style:italic; }

.sx-overlay { position:absolute; inset:0; z-index:10; display:flex; overflow-y:auto; padding:1rem; background:rgb(0 0 0 / .45); animation:sx-in 160ms var(--sx-ease); }
.sx-dialog { display:flex; flex-direction:column; gap:.625rem; width:100%; max-width:25rem; margin:auto; padding:1rem; border:1px solid var(--sx-border); border-radius:var(--sx-radius); background:var(--sx-card); box-shadow:0 12px 28px -6px hsl(var(--shadow-color, 30 6% 15%) / .25); }
.sx-dialog:focus { outline:none; }
.sx-root .sx-dialog h2 { font-size:.9375rem; font-weight:600; overflow-wrap:anywhere; }
.sx-dialog p { color:var(--sx-muted); overflow-wrap:anywhere; }
.sx-dialog code { display:block; padding:.375rem .5rem; border-radius:calc(var(--sx-radius) - 4px); background:var(--sx-accent); color:var(--sx-fg); font:12px/1.5 "Geist Mono", ui-monospace, monospace; overflow-wrap:anywhere; user-select:text; white-space:pre-line; }
.sx-field { display:flex; flex-direction:column; gap:.1875rem; }
.sx-field > span { font-size:.8125rem; font-weight:500; }
.sx-field small { font-size:.75rem; line-height:1rem; color:var(--sx-muted); }
.sx-field input { width:100%; height:2rem; padding:0 .625rem; border:1px solid var(--sx-input); border-radius:calc(var(--sx-radius) - 4px); background:var(--sx-bg); color:var(--sx-fg); font:inherit; }
@media (pointer:coarse) { .sx-root :is(.sx-field, .sx-filter) input { font-size:16px; } }
.sx-root .sx-error { color:var(--sx-danger); }
.sx-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:.375rem; }
/* The buttons that answer a question are the one place to be generous to a finger. */
.sx-root .sx-actions .sx-button { height:2rem; padding:0 .75rem; }
.sx-toast { position:absolute; left:50%; bottom:1rem; z-index:20; transform:translateX(-50%); width:max-content; max-width:calc(100% - 2rem); padding:.4375rem .75rem; border-radius:calc(var(--sx-radius) - 4px); background:var(--sx-fg); color:var(--sx-bg); animation:sx-in 160ms var(--sx-ease); }
@keyframes sx-in { from { opacity:0; } }
@media (prefers-reduced-motion:reduce) { .sx-overlay, .sx-toast { animation:none; } .sx-bar div { transition:none; } }
`;

export function injectStyles(): void {
  let style = document.getElementById('file-places-css');
  if (!style) {
    style = document.createElement('style');
    style.id = 'file-places-css';
    document.head.append(style);
  }
  style.textContent = CSS;
}
