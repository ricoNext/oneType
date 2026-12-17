import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const src = resolve(root, 'packages/prototype/index.html');
if (!existsSync(src)) { console.error('[prototype] 找不到原型文件：' + src); process.exit(1); }
const html = readFileSync(src, 'utf8');

const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
const coreCss = styles[0] || '';
const appleCss = styles[1] || '';
const outDir = resolve(root, 'src/generated');
mkdirSync(outDir, { recursive: true });
// 应用层覆盖样式：追加在原型样式之后，覆盖同名规则
const sidebarFix = `
/* 编辑区激活时不显示蓝色焦点框（全局 :focus-visible 会给 textarea 加 box-shadow，这里取消） */
.editor:focus, .editor:focus-visible, .doc-title-input:focus, .doc-title-input:focus-visible { outline: none; box-shadow: none; }
/* 侧栏底色比右侧编辑区略深，形成轻微区分 */
.sidebar { background: #f0f0f3; }
/* 侧栏头部：品牌标在左、新建文件夹图标在右 */
.sidebar-head { flex-direction: row; align-items: center; gap: var(--sp-2); padding: var(--sp-2) var(--sp-3); flex-wrap: nowrap; }
.sidebar-head .od-row { flex: 1 1 auto; justify-content: space-between; min-width: 0; }
.sidebar-head .brand { font-size: 16px; min-width: 0; }
/* 侧栏底部：设置入口 */
.sidebar .sidebar-settings { margin: auto var(--sp-3) var(--sp-3); height: 40px; flex: none; justify-content: flex-start; padding: 0 14px; background: var(--bg); color: var(--text); border: 1px solid var(--border-soft); box-shadow: 0 1px 2px rgba(0, 0, 0, .04); font-size: var(--fs-sm); font-weight: 500; border-radius: var(--radius); }
.sidebar .sidebar-settings .od-icon { --od-icon-size: 16px; color: var(--text-2); }
@media (hover: hover) { .sidebar .sidebar-settings:hover { background: var(--surface-warm); border-color: var(--border); } }
.sidebar .sidebar-settings:focus-visible { outline: none; box-shadow: var(--focus); }
/* 左右布局（桌面端）：侧栏占满整列高度，右侧为编辑区 + 底部状态栏；顶部栏不再显示 */
@media (min-width: 769px) {
  .app { display: grid; grid-template-columns: 264px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; }
  .app .topbar { display: none; }
  .workspace { display: contents; }
  .sidebar { grid-column: 1; grid-row: 1 / span 2; }
  .workspace > .main, .workspace > .settings { grid-column: 2; grid-row: 1; }
  .statusbar { grid-column: 2; grid-row: 2; }
  .sidebar-head { padding-top: 40px; }
}
/* 设置：以弹窗形式打开，编辑区与侧栏保持原样显示在弹窗后面 */
.app[data-view="settings"] .sidebar { display: flex; }
dialog.modal.settings-modal { width: min(980px, calc(100vw - 48px)); max-width: none; height: min(720px, calc(100dvh - 48px)); max-height: none; border-radius: 18px; overflow: hidden; }
dialog.modal.settings-modal[open] { display: flex; flex-direction: column; }
dialog.modal.settings-modal .settings { flex: 1; min-height: 0; overflow-y: auto; }
@media (max-width: 768px) {
  dialog.modal.settings-modal { width: 100vw; height: 100dvh; max-width: none; max-height: none; border-radius: 0; }
}
@media (min-width: 769px) and (max-width: 1024px) { .app { grid-template-columns: 216px minmax(0, 1fr); } }
`;
writeFileSync(resolve(outDir, 'prototype-layout.css'), coreCss);
writeFileSync(resolve(outDir, 'prototype.css'), appleCss + sidebarFix);

const appStart = html.indexOf('<div class="app" id="app"');
const scriptStart = html.indexOf('<script>', appStart);
if (appStart < 0 || scriptStart < 0) { console.error('[prototype] 结构定位失败'); process.exit(1); }
let appMarkup = html.slice(appStart, scriptStart).trim();
// 去掉侧栏「文档 + 数量」标题行（整行不展示）
appMarkup = appMarkup.replace(/\s*<div class="sidebar-title">[\s\S]*?<\/div>/, '');
// 去掉侧栏文件列表上方的「当前位置」路径条（全部文档 / 文件夹 / 标题，整块不展示）
appMarkup = appMarkup.replace(/\s*<div class="tree-path" id="treePath"[^>]*><\/div>/, '');
// 顶部右侧入口改为应用全局「设置」入口（「文档来源」保留为设置页内的一个分类）
appMarkup = appMarkup
  .replace('id="navSettings" aria-label="文档来源设置" title="文档来源设置"', 'id="navSettings" aria-label="设置" title="设置"')
  .replace(/(id="navSettings"[\s\S]*?<span>)文档来源(<\/span>)/, '$1设置$2');
// 去掉侧栏「新建文档」按钮（文档只通过本地文件夹中的 .md 文件出现，应用内不再新建）
appMarkup = appMarkup
  .replace(/\s*<button type="button" class="btn btn-primary btn-sm" id="newDocBtn">[\s\S]*?<\/button>/, '')
  .replace('<span>点击「新建文档」开始写作</span>', '<span>在所选文件夹中添加 .md 文件后会显示在这里</span>');
// 去掉顶部左侧的仓库/本地来源状态胶囊（右侧「文档来源」按钮仍可进入设置）
appMarkup = appMarkup.replace(/\s*<button type="button" class="repo-chip"[\s\S]*?<\/button>/, '');
// 顶部栏与红绿灯同一行（macOS Overlay 标题栏）：非交互区域标记为窗口拖动区，按钮保持可点击
const dragRegion = ' data-tauri-drag-region';
appMarkup = appMarkup
  .replace('<header class="topbar">', `<header class="topbar"${dragRegion}>`)
  .replace('<div class="brand">', `<div class="brand"${dragRegion}>`)
  // 品牌标换成应用图标：占位符 __APP_ICON__ 由 App.tsx 替换为打包后的图片地址
  .replace('<span class="brand-mark" aria-hidden="true">oT</span>', `<img class="brand-mark" src="__APP_ICON__" alt="" aria-hidden="true"${dragRegion}>`)
  .replace('<span>oneType</span></div>', `<span${dragRegion}>oneType</span></div>`)
  .replace('<span class="topbar-status" id="topbarStatus"', `<span class="topbar-status"${dragRegion} id="topbarStatus"`)
  .replace('<span class="od-fill"></span>', `<span class="od-fill"${dragRegion}></span>`);
// 结构调整（左右布局）：品牌标移到侧栏头部，设置入口移到侧栏底部
const brandHtml = appMarkup.match(/<div class="brand"[\s\S]*?<\/div>/)?.[0];
const settingsHtml = appMarkup.match(/<button type="button" class="btn" id="navSettings"[\s\S]*?<\/button>/)?.[0];
if (!brandHtml || !settingsHtml || appMarkup.split('</aside>').length !== 2) { console.error('[prototype] 结构定位失败'); process.exit(1); }
appMarkup = appMarkup.replace(brandHtml, '').replace(settingsHtml, '');
appMarkup = appMarkup.replace('<div class="od-row">', `<div class="od-row">${brandHtml}`);
// 侧栏头部可拖动窗口（按钮本身仍可点击）
appMarkup = appMarkup.replace('<div class="sidebar-head">', `<div class="sidebar-head"${dragRegion}>`);
appMarkup = appMarkup.replace('</aside>', `  ${settingsHtml.replace('class="btn" id="navSettings"', 'class="btn sidebar-settings" id="navSettings"')}\n    </aside>`);
// 设置页改为弹窗：settingsView 外包一层 <dialog>，由 App.tsx 中的 renderView 控制打开与关闭
const settingsOpen = '<main class="settings" id="settingsView" hidden>';
const settingsClose = '\n    </main>';
const si = appMarkup.indexOf(settingsOpen);
const ei = appMarkup.indexOf(settingsClose, si);
if (si < 0 || ei < 0) { console.error('[prototype] 设置页定位失败'); process.exit(1); }
appMarkup = appMarkup.slice(0, si)
  + '<dialog class="modal settings-modal" id="settingsDialog" aria-label="设置">\n    '
  + settingsOpen + appMarkup.slice(si + settingsOpen.length, ei)
  + settingsClose + '\n  </dialog>'
  + appMarkup.slice(ei + settingsClose.length);
writeFileSync(resolve(outDir, 'prototype-app.html'), appMarkup);

// Markdown 解析器已改为手写的 src/lib/markdown.ts，这里不再从原型抽取
console.log('[prototype] extracted css=' + appleCss.length + ' layout=' + coreCss.length + ' markup=' + appMarkup.length);
