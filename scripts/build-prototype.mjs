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
const sidebarFix = '\n.sidebar-head { flex-direction: row; align-items: center; gap: var(--sp-2); padding: var(--sp-2) var(--sp-3); flex-wrap: nowrap; }\n.sidebar-head .od-row { flex: 1 1 auto; justify-content: space-between; min-width: 0; }\n';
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
writeFileSync(resolve(outDir, 'prototype-app.html'), appMarkup);

// Markdown 解析器已改为手写的 src/lib/markdown.ts，这里不再从原型抽取
console.log('[prototype] extracted css=' + appleCss.length + ' layout=' + coreCss.length + ' markup=' + appMarkup.length);
