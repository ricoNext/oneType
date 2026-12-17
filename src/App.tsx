import { useEffect, useRef, useState } from 'react';
import appMarkupRaw from './generated/prototype-app.html?raw';
import appIconUrl from './assets/app-icon.png';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { renderMarkdownHtml, wordCount, escapeHtml } from './lib/markdown';
import {
  DocRef,
  Folder,
  GitProgressEvent,
  GitStatus,
  LocalDir,
  PersistedState,
  SyncLog,
  TreeEntry,
  ViewMode,
  createFolderOnDisk,
  gitPull,
  gitPush,
  gitStatus,
  listTree,
  loadStateFile,
  movePath,
  onFsEvent,
  onGitProgress,
  pickFolder,
  pickFolderFromArgs,
  readFile,
  renamePath,
  saveStateFile,
  setWindowTitle,
  unwatchRoot,
  watchRoot,
  writeFile,
} from './lib/bridge';

/* ===================== 常量与小工具 ===================== */

const uid = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
const fmtTime = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtStoredTime = (ts: number) => {
  const d = new Date(ts);
  const diff = Date.now() - ts;
  if (diff >= 0 && diff < 60000) return '刚刚';
  if (diff >= 0 && diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const ICON_FOLDER =
  'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z';
const ICON_DOC = 'M7 3h7l4 4v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z';
const ICON_MORE = 'M12 5.25a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5zm0 8a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5zm0 8a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5z';
const ICON_CHEVRON = 'M9 6l6 6-6 6';

/* ===================== 文档表：界面状态 + 磁盘内容 ===================== */

interface DocEntry {
  id: string;
  title: string;
  relPath: string | null;
  content: string;
  updatedAt: number;
  lastModified: number | null;
  parentId: string | null;
}

interface State {
  docs: DocEntry[];
  folders: Folder[];
  expanded: Record<string, boolean>;
  currentId: string | null;
  viewMode: ViewMode;
  mobileView: 'source' | 'rendered';
  view: 'editor' | 'settings';
  dirty: boolean;
  savedAt: number | null;
  logs: SyncLog[];
  lastSync: number | null;
  syncing: null | 'pull' | 'push';
  drawerOpen: boolean;
  /** 当前打开的本地文件夹（所有文档都保存在这里） */
  localDir: LocalDir | null;
  pendingLocal: (LocalDir & { native?: boolean }) | null;
  roots: LocalDir[];
  /** 当前文件夹的 git 状态；未检测或不是仓库时为 null / isRepo=false（不持久化） */
  git: GitStatus | null;
  loaded: boolean;
}

const S: State = {
  docs: [],
  folders: [],
  expanded: {},
  currentId: null,
  viewMode: 'split',
  mobileView: 'source',
  view: 'editor',
  dirty: false,
  savedAt: null,
  logs: [],
  lastSync: null,
  syncing: null,
  drawerOpen: false,
  localDir: null,
  pendingLocal: null,
  roots: [],
  git: null,
  loaded: false,
};

type ConfirmHooks = { onOk?: () => void; cancel?: () => void };
let pendingConfirm: ConfirmHooks | null = null;

let toastTimer: number | null = null;
let rootListeners: Array<() => void> = [];

/* ===================== DOM 小工具 ===================== */

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function opt<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function setText(id: string, text: string) {
  const e = opt(id);
  if (e && e.textContent !== text) e.textContent = text;
}

function setHidden(id: string, hidden: boolean) {
  const e = opt(id);
  if (e && e.hidden !== hidden) e.hidden = hidden;
}

function iconSvg(d: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'od-icon icon tree-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.appendChild(path);
  return svg;
}

/* ===================== 树模型 ===================== */

function folderById(id: string | null): Folder | null {
  return id ? S.folders.find((f) => f.id === id) || null : null;
}
function currentDoc(): DocEntry | null {
  return S.docs.find((d) => d.id === S.currentId) || null;
}
function docById(id: string | null): DocEntry | null {
  return id ? S.docs.find((d) => d.id === id) || null : null;
}
function childFolders(parentId: string | null): Folder[] {
  return S.folders.filter((f) => (f.parentId || null) === parentId);
}
function childDocs(parentId: string | null): DocEntry[] {
  return S.docs.filter((d) => (d.parentId || null) === parentId);
}
function normalizeParent(id: unknown): string | null {
  const s = typeof id === 'string' && id && id !== 'root' ? id : null;
  return s && folderById(s) ? s : null;
}
function isDescendantFolder(folderId: string, ancestorId: string): boolean {
  let cur: Folder | null = folderById(folderId);
  let guard = 0;
  while (cur && (cur.parentId || null) && guard++ < 200) {
    const pid: string = cur.parentId as string;
    if (pid === ancestorId) return true;
    cur = folderById(pid);
  }
  return false;
}
function folderTotalCount(folderId: string): number {
  let n = childDocs(folderId).length;
  childFolders(folderId).forEach((f) => (n += folderTotalCount(f.id)));
  return n;
}
function docPath(doc: DocEntry): string[] {
  const names: string[] = [];
  let folder = folderById(doc.parentId);
  let guard = 0;
  while (folder && guard++ < 200) {
    names.unshift(folder.name);
    folder = folderById(folder.parentId);
  }
  return names;
}
function ensureRevealed(doc: DocEntry | null) {
  if (!doc) return;
  let pid = doc.parentId;
  let guard = 0;
  while (pid && guard++ < 200) {
    S.expanded[pid] = true;
    pid = folderById(pid)?.parentId || null;
  }
}
function folderRelPath(folderId: string | null): string {
  const parts: string[] = [];
  let f = folderById(folderId);
  let guard = 0;
  while (f && guard++ < 200) {
    parts.unshift(f.name);
    f = folderById(f.parentId);
  }
  return parts.join('/');
}
function fullRelPath(doc: DocEntry): string {
  const dir = folderRelPath(doc.parentId);
  return dir ? `${dir}/${doc.title}` : doc.title;
}

/* ===================== 提示与结果 ===================== */

function showToast(msg: string) {
  const t = opt('toast');
  if (!t) return;
  t.textContent = msg;
  t.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    const el = opt('toast');
    if (el) el.hidden = true;
  }, 2400);
}

function showResult(id: string, kind: 'ok' | 'err' | 'info', message: string) {
  const el = opt(id);
  if (!el) return;
  el.className = `result ${kind}`;
  el.textContent = '';
  const icon = document.createElement('span');
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = kind === 'ok' ? '✓' : kind === 'err' ? '✕' : 'ℹ';
  const span = document.createElement('span');
  span.textContent = message;
  el.appendChild(icon);
  el.appendChild(span);
  el.hidden = false;
}

/* ===================== 弹窗 ===================== */

function openConfirm(o: { title: string; text: string; okText: string; danger?: boolean; onOk: () => void; onCancel?: () => void }) {
  const dlg = opt<HTMLDialogElement>('confirmDialog');
  if (!dlg) return;
  setText('confirmTitle', o.title);
  setText('confirmText', o.text);
  const ok = opt<HTMLButtonElement>('confirmOk');
  if (ok) {
    ok.textContent = o.okText;
    ok.className = o.danger ? 'btn btn-danger' : 'btn btn-primary';
  }
  if (dlg.open) dlg.close();
  pendingConfirm = { onOk: o.onOk, cancel: o.onCancel };
  dlg.showModal();
  if (ok) ok.focus();
}

function closeConfirm() {
  const dlg = opt<HTMLDialogElement>('confirmDialog');
  if (dlg && dlg.open) dlg.close();
  pendingConfirm = null;
}

function restoreFocusAfterDialog() {
  if (S.view === 'settings') {
    focusSettingsPrimary();
    return;
  }
  const cur = document.querySelector('.tree-item[aria-current="true"]') as HTMLElement | null;
  if (cur) cur.focus();
  else opt('newDocBtn')?.focus();
}

type SettingsTab = 'general' | 'editor' | 'source';

/* 切换设置页分类：更新 tab 的选中态，并显示对应面板 */
function showSettingsTab(tab: SettingsTab) {
  document.querySelectorAll<HTMLElement>('#settingsView [role="tab"]').forEach((t) => {
    const on = t.dataset.tab === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll<HTMLElement>('#settingsView [role="tabpanel"]').forEach((p) => {
    p.hidden = p.dataset.tab !== tab;
  });
}

function focusSettingsPrimary() {
  const active = document.querySelector<HTMLElement>('#settingsView [role="tab"][aria-selected="true"]');
  if (active && active.dataset.tab !== 'source') {
    active.focus();
    return;
  }
  const pick = opt(S.localDir || S.pendingLocal ? 'saveLocalBtn' : 'pickFolderBtn');
  pick?.focus();
}

/* ===================== 状态持久化 ===================== */

function toPersisted(): PersistedState {
  return {
    docs: S.docs.map((d) => ({
      id: d.id,
      title: d.title,
      relPath: d.relPath,
      updatedAt: d.updatedAt,
      lastModified: d.lastModified,
      parentId: d.parentId,
    })),
    folders: S.folders,
    expanded: S.expanded,
    currentId: S.currentId,
    logs: S.logs.slice(0, 30),
    lastSync: S.lastSync,
    localDir: S.localDir,
    viewMode: S.viewMode,
    savedAt: S.savedAt,
    roots: S.roots,
    migratedFrom: null,
  };
}

let saveTimer: number | null = null;

function persist() {
  if (!S.loaded) return;
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    void saveStateFile(toPersisted());
  }, 150);
}

/* ===================== 远程镜像工作区 ===================== */

/** 当前文档所在的根目录：就是所选的本地文件夹。 */
function activeRoot(): LocalDir | null {
  return S.localDir;
}

function activeRootId(): string | null {
  return S.localDir?.rootId || null;
}

/** 所选文件夹是否为 git 仓库（存在 .git）；只有 git 仓库才显示同步入口。 */
function isGitRepo(): boolean {
  return !!(S.localDir && S.git && S.git.isRepo);
}

/** 未推送的文档数：当前未提交的 Markdown 改动。 */
function pendingCount(): number {
  return isGitRepo() && S.git ? S.git.changed.length : 0;
}

/** 重新读取 git 状态，刷新同步入口、状态栏与设置页。 */
async function refreshGitStatus(): Promise<void> {
  const rootId = activeRootId();
  if (!rootId) {
    S.git = null;
  } else {
    const res = await gitStatus(rootId);
    S.git = res.ok ? res.data : null;
  }
  renderDocSync();
  renderStatusBar();
  renderSettings();
}

/** 重新读取活动根目录的文档树并刷新文件列表；当前文档未编辑时同步磁盘内容。 */
async function reloadActiveRoot(): Promise<boolean> {
  const rootId = activeRootId();
  if (!rootId) return false;
  const entries = await refreshTreeFromDisk(rootId);
  if (!entries) return false;
  rebuildDocsFromEntries(entries, rootId);
  const doc = currentDoc();
  if (doc && doc.relPath && !S.dirty) {
    const r = await readFile(rootId, doc.relPath);
    if (r.ok) {
      doc.content = r.data.content;
      doc.lastModified = r.data.modifiedAt;
    }
  }
  renderFileList();
  renderEditor();
  renderStatusBar();
  return true;
}

async function rebindWatch() {
  const id = activeRootId();
  if (!id) return;
  await watchRoot(id);
  await bindWatch(id);
}

/* ===================== 本地文件：根目录 ===================== */

async function refreshTreeFromDisk(rootId: string): Promise<TreeEntry[] | null> {
  const res = await listTree(rootId);
  if (!res.ok) return null;
  return res.data;
}

/** 用磁盘目录重建文档结构，界面状态（展开、当前文档）保持。 */
function rebuildDocsFromEntries(entries: TreeEntry[], rootId: string) {
  const folders: Folder[] = [];
  const folderByPath = new Map<string, Folder>();
  const docs: DocEntry[] = [];
  const mkFolder = (path: string): Folder => {
    const existing = folderByPath.get(path);
    if (existing) return existing;
    const parts = path.split('/');
    const name = parts[parts.length - 1];
    const parentPath = parts.slice(0, -1).join('/');
    const parent = parentPath ? mkFolder(parentPath) : null;
    const f: Folder = { id: `fd-${rootId}-${path}`, name, parentId: parent ? parent.id : null };
    folders.push(f);
    folderByPath.set(path, f);
    return f;
  };
  const sorted = [...entries].sort((a, b) => (a.isDir === b.isDir ? a.path.localeCompare(b.path) : a.isDir ? -1 : 1));
  for (const e of sorted) {
    if (e.isDir) {
      mkFolder(e.path);
    } else {
      const parts = e.path.split('/');
      const name = parts.pop() as string;
      const parentPath = parts.join('/');
      const parent = parentPath ? mkFolder(parentPath) : null;
      const prevDoc = S.docs.find((d) => d.relPath === e.path && (d.parentId === (parent ? parent.id : null) || docPath(d).join('/') === parentPath));
      docs.push({
        id: prevDoc ? prevDoc.id : `d-${rootId}-${e.path}`,
        title: name,
        relPath: e.path,
        content: prevDoc ? prevDoc.content : '',
        updatedAt: e.modifiedAt || Date.now(),
        lastModified: e.modifiedAt,
        parentId: parent ? parent.id : null,
      });
    }
  }
  S.folders = folders;
  // 保留仍然存在的文档内容
  const byPath = new Map(docs.map((d) => [d.relPath as string, d]));
  S.docs = docs.map((d) => {
    const prev = S.docs.find((x) => x.relPath === d.relPath);
    return prev ? { ...d, id: prev.id, content: prev.content } : d;
  });
  void byPath;
  if (!S.currentId || !S.docs.some((d) => d.id === S.currentId)) {
    S.currentId = S.docs.length ? S.docs[0].id : null;
  }
  ensureRevealed(currentDoc());
}

async function loadActiveLocalDir(dir: LocalDir) {
  if (!dir.rootId) return false;
  const probe = await pickFolderFromArgs(dir.rootId, dir.name, dir.path);
  if (!probe.ok) {
    showResult('localResult', 'err', `${probe.error.message}`);
    return false;
  }
  dir.fileCount = probe.data.fileCount;
  const entries = await refreshTreeFromDisk(dir.rootId);
  if (!entries) return false;
  rebuildDocsFromEntries(entries, dir.rootId);
  // 读入当前文档内容
  const doc = currentDoc();
  if (doc && doc.relPath) {
    const r = await readFile(dir.rootId, doc.relPath);
    if (r.ok) {
      doc.content = r.data.content;
      doc.lastModified = r.data.modifiedAt;
    }
  }
  await watchRoot(dir.rootId);
  return true;
}

/* ===================== 视图渲染 ===================== */

function renderTreeItems(parentId: string | null, container: HTMLElement) {
  childFolders(parentId).forEach((f) => {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'tree-row';
    const isOpen = S.expanded[f.id] !== false;
    const hasKids = childFolders(f.id).length + childDocs(f.id).length > 0;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tree-toggle' + (isOpen && hasKids ? ' open' : '');
    toggle.setAttribute('data-action', 'toggle');
    toggle.setAttribute('data-folder', f.id);
    toggle.setAttribute('aria-label', `${isOpen ? '收起' : '展开'}文件夹：${f.name}`);
    toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    toggle.disabled = !hasKids;
    if (hasKids) {
      const ts = iconSvg(ICON_CHEVRON);
      ts.setAttribute('class', 'od-icon icon');
      toggle.appendChild(ts);
    }
    row.appendChild(toggle);

    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'tree-item is-folder';
    item.setAttribute('data-action', 'toggle');
    item.setAttribute('data-folder', f.id);
    item.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    item.setAttribute('aria-label', `${f.name}，${folderTotalCount(f.id)} 篇文档`);
    const fi = iconSvg(ICON_FOLDER);
    item.appendChild(fi);
    const name = document.createElement('span');
    name.className = 'tree-name od-truncate';
    name.textContent = f.name;
    item.appendChild(name);
    row.appendChild(item);

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'tree-more';
    more.setAttribute('data-action', 'folder');
    more.setAttribute('data-folder', f.id);
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.setAttribute('aria-label', '更多操作：' + f.name);
    more.appendChild(iconSvg(ICON_MORE));
    row.appendChild(more);
    li.appendChild(row);

    if (isOpen) {
      const sub = document.createElement('ul');
      sub.className = 'tree';
      renderTreeItems(f.id, sub);
      li.appendChild(sub);
    }
    container.appendChild(li);
  });

  childDocs(parentId).forEach((d) => {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'tree-row';
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'tree-item is-doc';
    item.setAttribute('data-action', 'open');
    item.setAttribute('data-id', d.id);
    if (d.id === S.currentId) item.setAttribute('aria-current', 'true');
    item.setAttribute('aria-label', d.title + (d.id === S.currentId && S.dirty ? '，未保存' : ''));
    const di = iconSvg(ICON_DOC);
    item.appendChild(di);
    const name = document.createElement('span');
    name.className = 'tree-name od-truncate';
    name.textContent = d.title;
    item.appendChild(name);
    if (d.id === S.currentId && S.dirty) {
      const dot = document.createElement('span');
      dot.className = 'tree-dirty';
      dot.setAttribute('aria-hidden', 'true');
      item.appendChild(dot);
    }
    row.appendChild(item);

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'tree-more';
    more.setAttribute('data-action', 'doc');
    more.setAttribute('data-id', d.id);
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.setAttribute('aria-label', '更多操作：' + d.title);
    more.appendChild(iconSvg(ICON_MORE));
    row.appendChild(more);
    li.appendChild(row);
    container.appendChild(li);
  });
}

function renderPathTrail() {
  // 路径条已从侧栏移除（见 scripts/build-prototype.mjs），元素不存在时直接跳过
  const el = opt('treePath');
  if (!el) return;
  el.textContent = '';
  const doc = currentDoc();
  const names = doc ? docPath(doc) : [];
  const root = document.createElement('span');
  root.className = 'crumb' + (names.length ? '' : ' current');
  root.textContent = '全部文档';
  el.appendChild(root);
  names.forEach((n) => {
    const sep = document.createElement('span');
    sep.className = 'crumb';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '/';
    el.appendChild(sep);
    const c = document.createElement('span');
    c.className = 'crumb';
    c.textContent = n;
    el.appendChild(c);
  });
  if (doc) {
    const sep2 = document.createElement('span');
    sep2.className = 'crumb';
    sep2.setAttribute('aria-hidden', 'true');
    sep2.textContent = '/';
    el.appendChild(sep2);
    const cur = document.createElement('span');
    cur.className = 'crumb current';
    cur.textContent = doc.title;
    el.appendChild(cur);
  }
  el.hidden = false;
}

function renderFileList() {
  const list = $('fileList');
  if (!list) return;
  const activeTree = document.querySelector('.tree');
  const scrollTop = activeTree ? (activeTree.closest('.file-list') as HTMLElement | null)?.scrollTop || 0 : 0;
  list.textContent = '';
  const hasAnything = S.docs.length + S.folders.length > 0;
  if (hasAnything) {
    const tree = document.createElement('ul');
    tree.className = 'tree';
    renderTreeItems(null, tree);
    list.appendChild(tree);
  }
  const empty = opt('fileEmpty');
  if (empty) {
    empty.hidden = hasAnything;
    const spans = empty.querySelectorAll('span');
    if (spans.length >= 2) {
      spans[0].textContent = S.localDir ? '还没有文档' : '尚未打开文件夹';
      spans[1].textContent = S.localDir ? '点击「新建文档」开始写作' : '在「设置 → 文档来源」中选择一个文件夹';
    }
  }
  renderPathTrail();
  void scrollTop;
}

/** 文档栏的同步入口：所选文件夹是 git 仓库时显示「拉取」「推送」；未推送数量标在推送按钮上。 */
function renderDocSync() {
  const box = opt('docSync');
  if (!box) return;
  const repo = isGitRepo();
  box.hidden = !repo;
  if (!repo) return;
  const busy = !!S.syncing;
  const pull = opt<HTMLButtonElement>('docPullBtn');
  const push = opt<HTMLButtonElement>('docPushBtn');
  if (pull) pull.disabled = busy;
  if (push) push.disabled = busy;
  const n = pendingCount();
  setText('docPushLabel', n ? `推送 ${n}` : '推送');
  if (push) push.title = n ? `推送 ${n} 篇未提交的文档` : '没有未推送的改动';
}

function renderStatusBar() {
  renderDocSync();
  const doc = currentDoc();
  const upd = opt('stUpdated');
  const save = opt('stSave');
  const sync = opt('stSync');
  if (doc) {
    upd?.setAttribute('data-state', 'ok');
    if (upd) upd.title = '最近更新：' + fmtTime(doc.updatedAt);
    const sut = opt('stUpdatedText');
    if (sut) {
      sut.innerHTML = `最近更新 <time datetime="${new Date(doc.updatedAt).toISOString()}">${escapeHtml(fmtStoredTime(doc.updatedAt))}</time>`;
    }
    save?.setAttribute('data-state', S.dirty ? 'dirty' : 'clean');
    setText('stSaveText', S.dirty ? '有未保存的更改' : S.savedAt ? '已保存 · ' + fmtTime(S.savedAt).slice(11) : '没有未保存的更改');
  } else {
    upd?.setAttribute('data-state', 'empty');
    if (upd) upd.title = '';
    setText('stUpdatedText', '未打开文档');
    save?.setAttribute('data-state', 'empty');
    setText('stSaveText', '');
  }
  const sp = opt('stPath');
  if (sp) {
    sp.textContent = doc ? ['全部文档'].concat(docPath(doc)).join(' / ') : '';
    sp.hidden = !doc;
  }

  const dot = opt('stSyncDot');
  if (!S.localDir) {
    setText('stSyncText', '未打开文件夹');
    if (dot) dot.style.background = 'var(--meta)';
    if (sync) sync.title = '未打开文件夹 · 打开文档来源设置';
    return;
  }
  const name = S.localDir.name;
  if (!S.git) {
    setText('stSyncText', '本地 · ' + name);
    if (dot) dot.style.background = 'var(--meta)';
    if (sync) sync.title = '本地文件夹：' + name;
    return;
  }
  if (!S.git.isRepo) {
    setText('stSyncText', '本地 · ' + name + ' · 非 Git 仓库');
    if (dot) dot.style.background = 'var(--meta)';
    if (sync) sync.title = '该文件夹不是 git 仓库，无法同步 · 打开文档来源设置';
    return;
  }
  const pend = pendingCount();
  const ahead = S.git.ahead;
  const last = S.lastSync ? ' · 上次同步 ' + fmtStoredTime(S.lastSync) : '';
  if (S.syncing) {
    setText('stSyncText', '同步中…');
    if (dot) dot.style.background = 'var(--meta)';
  } else if (pend || ahead) {
    setText('stSyncText', (pend ? `${pend} 篇未推送` : `${ahead} 次提交待推送`) + last);
    if (dot) dot.style.background = 'var(--warn, var(--primary))';
  } else {
    setText('stSyncText', 'Git · ' + (S.git.branch || '未知分支') + last);
    if (dot) dot.style.background = 'var(--success)';
  }
  if (sync) sync.title = `Git 仓库 · ${S.git.branch || '分支未知'} · 打开文档来源设置`;
}

function renderTopbar() {
  const dot = opt('repoDot');
  const txt = opt('repoChipText');
  dot?.classList.remove('on');
  dot?.classList.add('local');
  if (txt) txt.textContent = S.localDir ? '本地文件夹 · ' + S.localDir.name : '本地文件夹 · 未选择目录';
  setText('topbarStatus', '');
  renderStatusBar();
}

function renderView() {
  const settings = S.view === 'settings';
  const app = $('app');
  app.setAttribute('data-view', settings ? 'settings' : 'editor');
  setHidden('settingsView', !settings);
  setHidden('editorView', settings);
  const nav = opt('navSettings');
  if (nav) {
    nav.setAttribute('aria-pressed', settings ? 'true' : 'false');
    nav.classList.toggle('btn-primary', false);
  }
  if (settings) renderSettings();
  if (S.view === 'settings' && S.drawerOpen) closeFileDrawer(false);
  renderTopbar();
}

function renderSourcePanels() {
  const active = S.localDir;
  const cand = S.pendingLocal;
  const show = cand || active;
  setText('localFolderName', show ? show.name : '尚未选择文件夹');
  const note = opt('localFolderNote');
  if (note) {
    note.textContent = show
      ? `${show.name} · 已授权读写该目录中的 Markdown 文档`
      : '点击右侧选择本机文件夹。应用仅读写该目录中的 .md / .markdown 文件。';
  }
  opt('folderPicker')?.classList.toggle('is-picked', !!show);
  const preview = opt('localPreview');
  if (preview) {
    preview.hidden = false;
    preview.innerHTML =
      '<svg class="od-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.6 5.6L20 12l-5.4 3.4L12 21l-2.6-5.6L4 12l5.4-3.4z"/></svg><span>' +
      (cand
        ? `已选文件夹：<strong>${escapeHtml(cand.name)}</strong>（${cand.fileCount || 0} 个 Markdown 文件）。点击「使用该文件夹」使其生效。`
        : active
          ? `当前文件夹：<strong>${escapeHtml(active.name)}</strong>（${active.fileCount || 0} 个 Markdown 文件）。如需更换，点击「选择文件夹」。`
          : '点击「选择文件夹」通过系统目录对话框选择，应用会读取该目录中的 Markdown 文档。') +
      '</span>';
  }
  const saveBtn = opt<HTMLButtonElement>('saveLocalBtn');
  if (saveBtn) saveBtn.disabled = false;
  const clearBtn = opt<HTMLButtonElement>('clearLocalBtn');
  if (clearBtn) clearBtn.disabled = !show;
}

function renderEditor() {
  if (opt('panes')?.classList.contains('is-mobile')) applyPanesView();
  const doc = currentDoc();
  const empty = !doc;
  const titleEl = opt<HTMLInputElement>('docTitle');
  const editor = opt<HTMLTextAreaElement>('editor');
  if (titleEl) titleEl.disabled = empty;
  if (editor) editor.disabled = empty;
  if (empty) {
    if (titleEl) titleEl.value = '';
    if (editor) editor.value = '';
    const pv = opt('preview');
    if (pv)
      pv.innerHTML = S.localDir
        ? '<p class="md-empty">没有打开的文档，点击左侧「新建文档」。</p>'
        : '<p class="md-empty">尚未打开文件夹，请在「设置 → 文档来源」中选择一个文件夹。</p>';
    setText('editStats', '');
    setText('previewStats', '');
    renderSaveState();
    return;
  }
  if (titleEl && titleEl.value !== doc.title) titleEl.value = doc.title;
  if (editor && editor.value !== doc.content) editor.value = doc.content;
  renderPreview();
  renderSaveState();
}

function renderPreview() {
  const doc = currentDoc();
  const text = doc ? doc.content : '';
  const pv = opt('preview');
  if (pv) pv.innerHTML = renderMarkdownHtml(text);
  setText('editStats', text.length ? `约 ${wordCount(text)} 字 · ${text.split('\n').length} 行` : '');
  setText('previewStats', text.length ? '实时渲染' : '');
}

function renderSaveState() {
  const el = opt('saveState');
  if (el) {
    if (!currentDoc()) {
      el.textContent = '';
      el.classList.remove('dirty');
    } else if (S.dirty) {
      el.textContent = '有未保存的更改';
      el.classList.add('dirty');
    } else if (S.savedAt) {
      el.textContent = '已保存 · ' + fmtTime(S.savedAt).slice(11);
      el.classList.remove('dirty');
    } else {
      el.textContent = '已保存';
      el.classList.remove('dirty');
    }
  }
  renderStatusBar();
  void setWindowTitle;
}

function renderLogs() {
  const list = opt('logList');
  if (!list) return;
  list.textContent = '';
  const empty = opt('logEmpty');
  if (empty) empty.hidden = S.logs.length > 0;
  list.hidden = S.logs.length === 0;
  S.logs.forEach((log) => {
    const li = document.createElement('li');
    const t = document.createElement('span');
    t.className = 'log-time';
    t.textContent = fmtTime(log.at).slice(5);
    const k = document.createElement('span');
    k.className = 'log-kind ' + (log.ok ? 'ok' : 'err');
    k.textContent = (log.ok ? '成功' : '失败') + ' · ' + log.title;
    const m = document.createElement('span');
    m.className = 'log-msg';
    m.textContent = log.msg;
    li.appendChild(t);
    li.appendChild(k);
    li.appendChild(m);
    list.appendChild(li);
  });
}

function renderSettings() {
  renderSourcePanels();
  setText('hostBadge', 'macOS · Tauri');
  const g = S.git;
  const repo = isGitRepo();
  setText('statConn', !S.localDir ? '未选择文件夹' : !g ? '检测中…' : repo ? 'Git 仓库' : '非 Git 仓库');
  setText('statBranch', g?.branch || '—');
  setText('statPending', `${pendingCount()} 篇`);
  setText('statLast', S.lastSync ? fmtTime(S.lastSync) : '尚未同步');
  setHidden('syncHint', !(S.localDir && g && !g.isRepo));
  const pull = opt<HTMLButtonElement>('pullBtn');
  const push = opt<HTMLButtonElement>('pushBtn');
  if (pull) pull.disabled = !repo || !!S.syncing;
  if (push) push.disabled = !repo || !!S.syncing;
  opt('backToEditor')?.setAttribute('aria-label', '返回编辑');
  if (S.view === 'settings') {
    const sv = opt('settingsView');
    if (sv) sv.scrollTop = 0;
  }
  renderLogs();
}

/* ===================== 移动端壳与抽屉 ===================== */

function isMobileViewport() {
  return !!(window.matchMedia && window.matchMedia('(max-width: 768px)').matches);
}

function openFileDrawer(focusClose: boolean) {
  if (S.drawerOpen) return;
  S.drawerOpen = true;
  opt('app')?.classList.add('is-drawer-open');
  setHidden('drawerBackdrop', false);
  opt('openFilesBtn')?.setAttribute('aria-expanded', 'true');
  if (focusClose) opt('closeFilesBtn')?.focus();
}

function closeFileDrawer(restoreFocus: boolean) {
  if (!S.drawerOpen) return;
  S.drawerOpen = false;
  opt('app')?.classList.remove('is-drawer-open');
  setHidden('drawerBackdrop', true);
  opt('openFilesBtn')?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) opt('openFilesBtn')?.focus();
}

/* ===================== 编辑视图切换 ===================== */

function applyPanesView() {
  const panes = opt('panes');
  if (!panes) return;
  const mobile = isMobileViewport();
  const rendered = mobile && S.mobileView === 'rendered';
  panes.classList.remove('view-split', 'view-edit', 'view-preview', 'is-mobile', 'mobile-source', 'mobile-rendered');
  panes.classList.toggle('is-mobile', mobile);
  panes.classList.add('view-' + (mobile ? 'edit' : S.viewMode));
  if (mobile) panes.classList.add(rendered ? 'mobile-rendered' : 'mobile-source');
  // 桌面端两个面板都由 view-split / view-edit / view-preview 类控制显示；
  // 只有移动端的「Markdown / 解析预览」切换才通过 hidden 属性切换面板
  setHidden('paneEdit', rendered);
  setHidden('panePreview', mobile && !rendered);
  const ed = opt('editor');
  if (rendered) ed?.setAttribute('readonly', '');
  else ed?.removeAttribute('readonly');
  document.querySelectorAll<HTMLElement>('.mobile-view-toggle [data-mobileview]').forEach((b) => {
    b.setAttribute('aria-pressed', b.getAttribute('data-mobileview') === (rendered ? 'rendered' : 'source') ? 'true' : 'false');
  });
}

function setViewMode(mode: ViewMode) {
  S.viewMode = mode;
  applyPanesView();
  document.querySelectorAll<HTMLElement>('[data-viewmode]').forEach((b) => {
    b.setAttribute('aria-pressed', b.getAttribute('data-viewmode') === mode ? 'true' : 'false');
  });
}

/* ===================== 文档操作 ===================== */

const DEFAULT_DOC_TITLE = 'unname.md';

/** 同一父级目录下是否已有同名文档（排除自身） */
function hasSameTitleInFolder(title: string, parentId: string | null, excludeId?: string): boolean {
  return S.docs.some((d) => d.id !== excludeId && (d.parentId ?? null) === parentId && d.title === title);
}

/** 新建文档时用的默认名：同一文件夹下已有 unname.md 时依次变为 unname-2.md、unname-3.md ... */
function defaultDocTitle(parentId: string | null): string {
  if (!hasSameTitleInFolder(DEFAULT_DOC_TITLE, parentId)) return DEFAULT_DOC_TITLE;
  const base = DEFAULT_DOC_TITLE.replace(/\.md$/i, '');
  let n = 2;
  while (hasSameTitleInFolder(`${base}-${n}.md`, parentId)) n += 1;
  return `${base}-${n}.md`;
}

/** 停止输入一段时间后自动保存（防抖） */
const AUTOSAVE_DELAY = 800;
let autosaveTimer: number | null = null;

function scheduleAutosave() {
  if (autosaveTimer) window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    autosaveTimer = null;
    if (S.dirty && currentDoc()) void saveDoc(true);
  }, AUTOSAVE_DELAY);
}

/** 立即保存尚未落盘的修改：切换/新建文档、窗口失焦前调用，防止丢失或写错文档 */
async function flushAutosave() {
  if (autosaveTimer) {
    window.clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }
  if (S.dirty && currentDoc()) await saveDoc(true);
}

function markDirty() {
  if (!S.dirty) {
    S.dirty = true;
    renderSaveState();
    renderFileList();
  }
  scheduleAutosave();
}

// 串行执行保存，避免自动保存与手动保存同时写同一个文件
let saveQueue: Promise<void> = Promise.resolve();

function saveDoc(silent?: boolean): Promise<void> {
  const run = saveQueue.then(() => saveDocNow(silent));
  saveQueue = run.catch(() => undefined);
  return run;
}

async function saveDocNow(silent?: boolean) {
  const doc = currentDoc();
  if (!doc) return;
  const titleEl = opt<HTMLInputElement>('docTitle');
  const editor = opt<HTMLTextAreaElement>('editor');
  const content = editor?.value ?? doc.content;
  // 文件名由用户在标题栏单独设置（空则为默认 unname.md）
  const nextTitle = (titleEl?.value || '').trim() || DEFAULT_DOC_TITLE;
  if (/[\\/:*?"<>|]/.test(nextTitle)) {
    showToast('文件名不能包含 \\ / : * ? " < > | 等字符');
    return;
  }
  if (hasSameTitleInFolder(nextTitle, doc.parentId ?? null, doc.id)) {
    if (!silent) showToast(`同一文件夹下已有「${nextTitle}」，请换一个文件名`);
    return;
  }
  const prevTitle = doc.title;
  // 用户正在标题栏输入时不回写，避免光标跳动或吞掉输入
  if (titleEl && document.activeElement !== titleEl) titleEl.value = nextTitle;
  doc.title = nextTitle;
  doc.content = content;
  const rootId = activeRootId();
  if (rootId) {
    let rel = fullRelPath(doc);
    // 文件已存在且标题改了：先重命名磁盘文件，再写入内容
    // 标题栏输入时 doc.title 已被实时改写，因此只比较路径来判断是否需要重命名磁盘文件
    if (doc.relPath && doc.relPath !== rel) {
      const rn = await renamePath(rootId, doc.relPath, rel);
      if (!rn.ok) {
        doc.title = prevTitle;
        if (titleEl) titleEl.value = prevTitle;
        showToast(rn.error.message);
        return;
      }
    }
    rel = fullRelPath(doc);
    const dir = folderRelPath(doc.parentId);
    if (dir) {
      await createFolderOnDisk(rootId, dir);
    }
    const res = await writeFile(rootId, rel, doc.content, doc.lastModified);
    if (!res.ok) {
      showToast(res.error.message);
      return;
    }
    doc.lastModified = res.data.modifiedAt;
    doc.relPath = rel;
    void refreshGitStatus();
  }
  doc.updatedAt = Date.now();
  S.dirty = false;
  S.savedAt = Date.now();
  persist();
  renderEditor();
  renderFileList();
  renderStatusBar();
  if (!silent) showToast('已保存 ' + doc.title);
}

async function switchDoc(id: string, skipGuard?: boolean) {
  // 点击任意文档条目（包括当前已打开的文档）都先保存未落盘的修改；保存失败时仍保留 dirty，下面的确认框会拦住
  await flushAutosave();
  if (id === S.currentId) return;
  if (!skipGuard && S.dirty) {
    openConfirm({
      title: '有未保存的更改',
      text: `当前文档「${currentDoc() ? currentDoc()!.title : ''}」尚未保存，切换后将丢失这些修改。`,
      okText: '放弃更改并切换',
      danger: true,
      onOk: () => {
        S.dirty = false;
        S.currentId = id;
        ensureRevealed(docById(id));
        persist();
        closeFileDrawer(false);
        renderFileList();
        renderEditor();
        window.setTimeout(restoreFocusAfterDialog, 0);
        document.querySelector<HTMLElement>(`.tree-item[data-id="${id}"]`)?.focus();
      },
      onCancel: () => {
        const cur = currentDoc();
        const target = cur ? document.querySelector<HTMLElement>(`.tree-item[data-id="${cur.id}"]`) : null;
        target?.focus();
        window.setTimeout(restoreFocusAfterDialog, 0);
      },
    });
    return;
  }
  S.currentId = id;
  ensureRevealed(docById(id));
  // 从磁盘读取最新内容
  const doc = docById(id);
  const rootId = activeRootId();
  if (doc && rootId && doc.relPath) {
    const r = await readFile(rootId, doc.relPath);
    if (r.ok) {
      doc.content = r.data.content;
      doc.lastModified = r.data.modifiedAt;
    }
  }
  persist();
  closeFileDrawer(false);
  renderFileList();
  renderEditor();
}

async function newDoc(parentId?: string | null) {
  if (!activeRootId()) {
    showToast('请先在「文档来源」中选择一个文件夹');
    return;
  }
  await flushAutosave();
  const pid = normalizeParent(parentId);
  if (pid) S.expanded[pid] = true;
  const dir = folderRelPath(pid);
  // 文件名单独设置：先给默认名 unname.md，并把焦点放到标题栏且选中，方便直接改名
  const title = defaultDocTitle(pid);
  const content = '';
  const rootId = activeRootId();
  if (rootId) {
    if (dir) await createFolderOnDisk(rootId, dir);
    const newRel = dir ? `${dir}/${title}` : title;
    const res = await writeFile(rootId, newRel, content, null);
    if (!res.ok) {
      showToast(res.error.message);
      return;
    }
    void refreshGitStatus();
  }
  const doc: DocEntry = {
    id: uid('d'),
    title,
    relPath: dir ? `${dir}/${title}` : title,
    content,
    updatedAt: Date.now(),
    lastModified: Date.now(),
    parentId: pid,
  };
  S.docs.unshift(doc);
  S.dirty = false;
  S.currentId = doc.id;
  S.view = 'editor';
  persist();
  closeFileDrawer(false);
  renderView();
  renderFileList();
  renderEditor();
  const titleInput = opt<HTMLInputElement>('docTitle');
  titleInput?.focus();
  titleInput?.select();
  showToast(pid ? `已在「${folderById(pid)!.name}」中新建文档` : '已新建文档');
}

function toggleFolder(folderId: string) {
  const f = folderById(folderId);
  if (!f) return;
  const wasToggle = document.activeElement?.classList.contains('tree-toggle');
  S.expanded[folderId] = S.expanded[folderId] === false;
  persist();
  renderFileList();
  const sel = wasToggle ? '.tree-toggle' : '.tree-item';
  document.querySelector<HTMLElement>(`${sel}[data-folder="${folderId}"]`)?.focus();
}

/* ===================== 文件夹与移动弹窗 ===================== */

function openFolderDialog(mode: 'create' | 'rename', folderId?: string | null) {
  const folder = folderId ? folderById(folderId) : null;
  const dlg = opt<HTMLDialogElement>('folderDialog');
  const form = opt('folderForm');
  if (!dlg || !form) return;
  form.setAttribute('data-mode', mode);
  form.setAttribute('data-folder', mode === 'rename' && folder ? folder.id : '');
  setText('folderTitle', mode === 'rename' ? '重命名文件夹' : '新建文件夹');
  setText(
    'folderHint',
    mode === 'rename'
      ? '修改名称后，其中的所有文档与子文件夹都会保留。'
      : folder
        ? `将创建在「${folder.name}」中，可继续在其下嵌套子文件夹。`
        : '将创建在最外层，可继续在其下嵌套子文件夹。',
  );
  const input = opt<HTMLInputElement>('folderName');
  if (input) {
    input.value = mode === 'rename' && folder ? folder.name : '';
    input.setAttribute('aria-invalid', 'false');
  }
  setText('folderOk', mode === 'rename' ? '保存名称' : '创建文件夹');
  setHidden('folderNameErr', true);
  setText('folderNameErr', '');
  if (dlg.open) dlg.close();
  dlg.showModal();
  input?.focus();
  input?.select();
}

function closeFolderDialog() {
  const dlg = opt<HTMLDialogElement>('folderDialog');
  if (dlg && dlg.open) dlg.close();
}

function validateFolderName(name: string, parentId: string | null, excludeId?: string | null) {
  const v = name.trim();
  if (!v) return '请填写文件夹名称。';
  if (/[\\/:*?"<>|]/.test(v)) return '文件夹名称不能包含 \\ / : * ? " < > | 等字符。';
  if (v === '.' || v === '..') return '名称不能为 . 或 ..。';
  if (v.length > 40) return '名称过长，请控制在 40 个字符以内。';
  const dup = S.folders.some((f) => f.id !== excludeId && (f.parentId || null) === parentId && f.name === v);
  if (dup) return `同级已存在同名文件夹「${v}」，请换一个名称。`;
  return '';
}

async function submitFolderForm(ev?: Event) {
  if (ev) ev.preventDefault();
  const form = opt('folderForm');
  if (!form) return;
  const mode = form.getAttribute('data-mode') || 'create';
  const folderId = form.getAttribute('data-folder') || '';
  const existing = folderId ? folderById(folderId) : null;
  const parentId = mode === 'rename' && existing ? existing.parentId : normalizeParent(folderId);
  const name = (opt<HTMLInputElement>('folderName')?.value || '').trim();
  const err = validateFolderName(name, parentId, mode === 'rename' && existing ? existing.id : '');
  if (err) {
    opt('folderName')?.setAttribute('aria-invalid', 'true');
    const e = opt('folderNameErr');
    if (e) {
      e.textContent = err;
      e.hidden = false;
    }
    opt('folderName')?.focus();
    return;
  }
  if (mode === 'rename' && existing) {
    closeFolderDialog();
    const rootId = activeRootId();
    if (rootId) {
      const fromDir = folderRelPath(existing.parentId);
      const from = fromDir ? `${fromDir}/${existing.name}` : existing.name;
      const toDir = folderRelPath(existing.parentId);
      const to = toDir ? `${toDir}/${name}` : name;
      const res = await renamePath(rootId, from, to);
      if (!res.ok) {
        showToast(res.error.message);
        return;
      }
      // 更新关联的路径，并把改名后的文档记为已变更
      S.docs.forEach((d) => {
        if (d.relPath) {
          if (d.relPath === `${from}/${d.title}`) d.relPath = `${to}/${d.title}`;
          else if (d.relPath.startsWith(`${from}/`)) d.relPath = to + d.relPath.slice(from.length);
        }
      });
      void refreshGitStatus();
    }
    existing.name = name;
    persist();
    renderFileList();
    showToast(`文件夹已重命名为「${name}」`);
    document.querySelector<HTMLElement>(`.tree-item.is-folder[data-folder="${existing.id}"]`)?.focus();
    return;
  }
  closeFolderDialog();
  const folder: Folder = { id: uid('fd'), name, parentId };
  const rootId = activeRootId();
  if (rootId) {
    const rel = folderRelPath(parentId);
    const target = rel ? `${rel}/${name}` : name;
    const res = await createFolderOnDisk(rootId, target);
    if (!res.ok) {
      showToast(res.error.message);
      return;
    }
  }
  S.folders.push(folder);
  if (parentId) S.expanded[parentId] = true;
  persist();
  renderFileList();
  showToast(`已新建文件夹「${name}」`);
  document.querySelector<HTMLElement>(`.tree-item.is-folder[data-folder="${folder.id}"]`)?.focus();
}

let moveTarget: { type: 'folder' | 'doc' | null; id: string | null } = { type: null, id: null };

function fillMoveTargets(excludeFolderId?: string | null) {
  const sel = opt<HTMLSelectElement>('moveTarget');
  if (!sel) return;
  sel.textContent = '';
  const rootOpt = document.createElement('option');
  rootOpt.value = 'root';
  rootOpt.textContent = '全部文档（最外层）';
  sel.appendChild(rootOpt);
  const walk = (parentId: string | null, depth: number) => {
    childFolders(parentId).forEach((f) => {
      if (excludeFolderId && (f.id === excludeFolderId || isDescendantFolder(f.id, excludeFolderId))) return;
      const o = document.createElement('option');
      o.value = f.id;
      o.textContent = (depth ? '　'.repeat(depth) + '└ ' : '') + f.name;
      sel.appendChild(o);
      walk(f.id, depth + 1);
    });
  };
  walk(null, 0);
}

function openMoveDialog(type: 'folder' | 'doc', id: string) {
  const isFolder = type === 'folder';
  const node = isFolder ? folderById(id) : docById(id);
  if (!node) return;
  moveTarget = { type, id };
  fillMoveTargets(isFolder ? node.id : null);
  const currentParent = node.parentId || null;
  const sel = opt<HTMLSelectElement>('moveTarget');
  if (!sel) return;
  let found = false;
  Array.prototype.forEach.call(sel.options, (o: HTMLOptionElement) => {
    if ((o.value === 'root' && !currentParent) || o.value === currentParent) {
      o.selected = true;
      found = true;
    }
  });
  if (!found) sel.value = 'root';
  setText('moveTitle', '移动' + (isFolder ? '文件夹' : '文档'));
  setText(
    'moveHint',
    isFolder
      ? `将「${(node as Folder).name}」及其中的全部内容移动到目标文件夹。不能移动到它自己或子文件夹。`
      : `将「${(node as DocEntry).title}」移动到目标文件夹。`,
  );
  setHidden('moveTargetErr', true);
  setText('moveTargetErr', '');
  sel.setAttribute('aria-invalid', 'false');
  const dlg = opt<HTMLDialogElement>('moveDialog');
  if (dlg) {
    if (dlg.open) dlg.close();
    dlg.showModal();
    sel.focus();
  }
}

function closeMoveDialog() {
  const dlg = opt<HTMLDialogElement>('moveDialog');
  if (dlg && dlg.open) dlg.close();
}

async function submitMove() {
  const sel = opt<HTMLSelectElement>('moveTarget');
  if (!sel) return;
  const dest = normalizeParent(sel.value);
  const err = opt('moveTargetErr');
  const fail = (msg: string) => {
    sel.setAttribute('aria-invalid', 'true');
    if (err) {
      err.textContent = msg;
      err.hidden = false;
    }
    sel.focus();
  };
  if (moveTarget.type === 'folder') {
    const folder = folderById(moveTarget.id);
    if (!folder) {
      closeMoveDialog();
      return;
    }
    if (dest === folder.id || (dest && isDescendantFolder(dest, folder.id))) {
      fail('不能把文件夹移动到它自身或其子文件夹中，请选择其他位置。');
      return;
    }
    if ((folder.parentId || null) === dest) {
      closeMoveDialog();
      showToast('文件夹已在目标位置');
      document.querySelector<HTMLElement>(`.tree-item.is-folder[data-folder="${folder.id}"]`)?.focus();
      return;
    }
    const rootId = activeRootId();
    if (rootId) {
      const fromDir = folderRelPath(folder.parentId);
      const from = fromDir ? `${fromDir}/${folder.name}` : folder.name;
      const toDirRel = folderRelPath(dest);
      const res = await movePath(rootId, from, toDirRel);
      if (!res.ok) {
        fail(res.error.message);
        return;
      }
      const to = toDirRel ? `${toDirRel}/${folder.name}` : folder.name;
      S.docs.forEach((d) => {
        if (d.relPath && d.relPath.startsWith(`${from}/`)) d.relPath = to + d.relPath.slice(from.length);
      });
      void refreshGitStatus();
    }
    folder.parentId = dest;
    if (dest) S.expanded[dest] = true;
    persist();
    renderFileList();
    renderEditor();
    closeMoveDialog();
    showToast(`已移动文件夹「${folder.name}」`);
    document.querySelector<HTMLElement>(`.tree-item[data-folder="${folder.id}"]`)?.focus();
    return;
  }
  const doc = docById(moveTarget.id);
  if (!doc) {
    closeMoveDialog();
    return;
  }
  if ((doc.parentId || null) === dest) {
    closeMoveDialog();
    showToast('文档已在目标位置');
    document.querySelector<HTMLElement>(`.tree-item.is-doc[data-id="${doc.id}"]`)?.focus();
    return;
  }
  const rootId = activeRootId();
  if (rootId && doc.relPath) {
    const from = doc.relPath;
    const toDirRel = folderRelPath(dest);
    const res = await movePath(rootId, from, toDirRel);
    if (!res.ok) {
      fail(res.error.message);
      return;
    }
    doc.relPath = toDirRel ? `${toDirRel}/${doc.title}` : doc.title;
    void refreshGitStatus();
  }
  doc.parentId = dest;
  doc.updatedAt = Date.now();
  if (dest) S.expanded[dest] = true;
  persist();
  renderFileList();
  renderEditor();
  closeMoveDialog();
  showToast(`已移动「${doc.title}」到${dest ? `「${folderById(dest)!.name}」` : '最外层'}`);
  document.querySelector<HTMLElement>(`.tree-item[data-id="${doc.id}"]`)?.focus();
}

/* ===================== 连接校验与保存 ===================== */

/* ===================== 同步：拉取 / 推送 / 冲突 ===================== */

function addLog(ok: boolean, title: string, msg: string) {
  S.logs.unshift({ at: Date.now(), ok, title, msg });
  S.logs = S.logs.slice(0, 30);
  persist();
  renderLogs();
}

const PULL_ICON =
  '<svg class="od-icon icon-14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>';
const PUSH_ICON =
  '<svg class="od-icon icon-14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21V9M7 14l5-5 5 5M5 3h14"/></svg>';
const SPINNER = '<span class="spinner" aria-hidden="true"></span>';

function setSyncing(label: State['syncing']) {
  S.syncing = label;
  const repo = isGitRepo();
  const pull = opt<HTMLButtonElement>('pullBtn');
  const push = opt<HTMLButtonElement>('pushBtn');
  if (pull) {
    pull.disabled = !!label || !repo;
    pull.innerHTML = label === 'pull' ? `${SPINNER}<span>拉取中…</span>` : `${PULL_ICON}<span>拉取更新</span>`;
  }
  if (push) {
    push.disabled = !!label || !repo;
    push.innerHTML = label === 'push' ? `${SPINNER}<span>推送中…</span>` : `${PUSH_ICON}<span>推送更改</span>`;
  }
  renderDocSync();
  renderStatusBar();
}

/* ===================== 同步过程面板：拉取 / 推送时逐步显示执行过程 ===================== */

const SYNC_STEP_LABELS: Record<string, string> = {
  fetch: '获取远端更新',
  merge: '快进合并到本地',
  add: '暂存文档',
  commit: '创建提交',
  push: '推送到远端',
};

/** 面板里每个步骤最多保留的 git 输出行数。 */
const SYNC_LINES_KEEP = 3;
/** 成功后面板自动收起的等待时间（毫秒）。失败时保留，直到用户关闭。 */
const SYNC_AUTO_HIDE_MS = 3000;

interface SyncStepView {
  id: string;
  state: 'running' | 'done' | 'error';
  lines: string[];
}

interface SyncView {
  op: 'pull' | 'push';
  phase: 'running' | 'ok' | 'error';
  steps: SyncStepView[];
  message: string;
}

let syncView: SyncView | null = null;
let syncViewTimer: number | undefined;

function makeEl<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function beginSyncView(op: 'pull' | 'push') {
  window.clearTimeout(syncViewTimer);
  syncView = { op, phase: 'running', steps: [], message: '' };
  renderSyncView();
}

/** 接收 Rust 侧发来的过程事件，只处理当前正在进行的那次操作。 */
function handleGitProgress(e: GitProgressEvent) {
  const v = syncView;
  if (!v || v.phase !== 'running' || e.op !== v.op) return;
  let step = v.steps.find((s) => s.id === e.step);
  if (!step) {
    step = { id: e.step, state: 'running', lines: [] };
    v.steps.push(step);
  }
  if (e.state === 'log') {
    if (e.text) step.lines = [...step.lines, e.text].slice(-SYNC_LINES_KEEP);
  } else if (e.state === 'running') {
    step.state = 'running';
  } else if (e.state === 'done') {
    step.state = 'done';
  } else if (e.state === 'error') {
    step.state = 'error';
  }
  renderSyncView();
}

function finishSyncView(ok: boolean, message: string) {
  const v = syncView;
  if (!v) return;
  v.phase = ok ? 'ok' : 'error';
  v.message = message;
  for (const s of v.steps) {
    if (s.state === 'running') s.state = ok ? 'done' : 'error';
  }
  renderSyncView();
  if (ok) {
    syncViewTimer = window.setTimeout(() => {
      syncView = null;
      renderSyncView();
    }, SYNC_AUTO_HIDE_MS);
  }
}

function renderSyncView() {
  const v = syncView;
  let el = opt<HTMLElement>('syncProgress');
  if (!v) {
    el?.remove();
    return;
  }
  if (!el) {
    el = makeEl('div', 'sync-progress');
    el.id = 'syncProgress';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  const finished = v.phase !== 'running';
  const opLabel = v.op === 'pull' ? '拉取' : '推送';
  const titleText = v.phase === 'running' ? `${opLabel}中…` : v.phase === 'ok' ? `${opLabel}完成` : `${opLabel}失败`;

  el.replaceChildren();

  const head = makeEl('div', 'sync-progress-head');
  head.appendChild(makeEl('span', 'sync-progress-title', titleText));
  if (finished) {
    const close = makeEl('button', 'sync-progress-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭同步进度');
    close.addEventListener('click', () => {
      window.clearTimeout(syncViewTimer);
      syncView = null;
      renderSyncView();
    });
    head.appendChild(close);
  }
  el.appendChild(head);

  const list = makeEl('ol', 'sync-progress-steps');
  if (!v.steps.length && !finished) {
    list.appendChild(makeEl('li', 'sync-progress-step', '准备中…'));
  }
  for (const s of v.steps) {
    const li = makeEl('li', 'sync-progress-step');
    const icon = makeEl('span', `sync-progress-icon ${s.state}`);
    icon.setAttribute('aria-hidden', 'true');
    if (s.state === 'running') icon.appendChild(makeEl('span', 'spinner'));
    else icon.textContent = s.state === 'done' ? '✓' : '✕';
    const body = makeEl('div', 'sync-progress-body');
    body.appendChild(makeEl('div', 'sync-progress-label', SYNC_STEP_LABELS[s.id] ?? s.id));
    if (s.lines.length) {
      const lines = makeEl('ul', 'sync-progress-lines');
      for (const line of s.lines) lines.appendChild(makeEl('li', '', line));
      body.appendChild(lines);
    }
    li.append(icon, body);
    list.appendChild(li);
  }
  el.appendChild(list);

  if (finished && v.message) {
    el.appendChild(makeEl('p', `sync-progress-message ${v.phase}`, v.message));
  }
}

/** 拉取：本机 git 执行 `fetch` 再 `merge --ff-only`，只允许快进，不会覆盖本地未提交的改动。 */
async function doPull(): Promise<void> {
  const rootId = activeRootId();
  if (!rootId) {
    showResult('syncResult', 'info', '请先在「文档来源」中选择一个文件夹。');
    return;
  }
  if (!isGitRepo()) {
    showResult('syncResult', 'info', '当前文件夹不是 git 仓库（没有 .git），无法拉取。');
    return;
  }
  await flushAutosave();
  setSyncing('pull');
  beginSyncView('pull');
  const res = await gitPull(rootId);
  setSyncing(null);
  if (!res.ok) {
    addLog(false, '拉取', res.error.message);
    showResult('syncResult', 'err', `拉取失败：${res.error.message}`);
    finishSyncView(false, res.error.message);
  } else if (res.data.status === 'error') {
    addLog(false, '拉取', res.data.message);
    showResult('syncResult', 'err', `拉取失败：${res.data.message}`);
    finishSyncView(false, res.data.message);
  } else {
    S.lastSync = Date.now();
    addLog(true, '拉取', res.data.message);
    showResult('syncResult', 'ok', `${res.data.message}。`);
    showToast(res.data.message);
    finishSyncView(true, res.data.message);
    persist();
  }
  await reloadActiveRoot();
  await refreshGitStatus();
}

/**
 * 推送：把当前未提交的 Markdown 改动提交为一个 commit，再推送到上游（手动触发）。
 * 返回值表示推送后是否已经没有待推送的内容（退出前检查用）。
 */
async function doPush(): Promise<boolean> {
  const rootId = activeRootId();
  if (!rootId) {
    showResult('syncResult', 'info', '请先在「文档来源」中选择一个文件夹。');
    return false;
  }
  if (!isGitRepo()) {
    showResult('syncResult', 'info', '当前文件夹不是 git 仓库（没有 .git），无法推送。');
    return false;
  }
  await flushAutosave();
  const fresh = await gitStatus(rootId);
  if (fresh.ok) S.git = fresh.data;
  const paths = S.git ? S.git.changed : [];
  const ahead = S.git ? S.git.ahead : 0;
  if (!paths.length && !ahead) {
    addLog(true, '推送', '没有需要推送的改动');
    showResult('syncResult', 'info', '没有需要推送的改动。');
    await refreshGitStatus();
    return true;
  }
  setSyncing('push');
  beginSyncView('push');
  const res = await gitPush(rootId, paths, `oneType: 更新 ${paths.length} 篇文档`);
  setSyncing(null);
  if (!res.ok) {
    addLog(false, '推送', res.error.message);
    showResult('syncResult', 'err', `推送失败：${res.error.message}`);
    finishSyncView(false, res.error.message);
  } else if (res.data.status === 'ok' || res.data.status === 'noop') {
    S.lastSync = Date.now();
    addLog(true, '推送', res.data.message);
    showResult('syncResult', 'ok', `${res.data.message}。`);
    showToast(res.data.message);
    finishSyncView(true, res.data.message);
    persist();
  } else {
    addLog(false, '推送', res.data.message);
    showResult('syncResult', 'err', `推送失败：${res.data.message}`);
    finishSyncView(false, res.data.message);
  }
  await refreshGitStatus();
  return pendingCount() === 0 && !(S.git && S.git.ahead);
}

/* ===================== 本地文件夹选择 ===================== */

async function chooseLocalFolder() {
  const res = await pickFolder();
  if (!res.ok) {
    showResult('localResult', 'err', `无法打开目录选择器：${res.error.message}`);
    return;
  }
  if (!res.data) return;
  const p = res.data;
  S.pendingLocal = { name: p.name, path: p.path, selectedAt: Date.now(), fileCount: p.fileCount, rootId: p.rootId };
  renderSourcePanels();
  showResult('localResult', 'ok', `已选择「${p.name}」（${p.fileCount} 个 Markdown 文件）。点击「使用该文件夹」使其生效。`);
}

async function useLocalFolder() {
  const dir = S.pendingLocal || S.localDir;
  if (!dir) {
    showResult('localResult', 'info', '请先点击「选择文件夹」，从本机选择一个文件夹。');
    opt('pickFolderBtn')?.focus();
    return;
  }
  if (!dir.rootId) {
    await chooseLocalFolder();
    return;
  }
  await flushAutosave();
  const fresh: LocalDir = { name: dir.name, path: dir.path, selectedAt: dir.selectedAt || Date.now(), fileCount: dir.fileCount, rootId: dir.rootId };
  const loaded = await loadActiveLocalDir(fresh);
  if (!loaded) {
    showToast('无法读取该文件夹，请重新选择');
    return;
  }
  if (S.localDir?.rootId && S.localDir.rootId !== fresh.rootId) {
    await unwatchRoot(S.localDir.rootId as string);
  }
  S.localDir = fresh;
  S.roots = [fresh];
  S.pendingLocal = null;
  S.dirty = false;
  persist();
  renderTopbar();
  renderFileList();
  renderEditor();
  if (fresh.rootId) await bindWatch(fresh.rootId);
  await refreshGitStatus();
  showResult('localResult', 'ok', `已使用本地文件夹「${fresh.name}」，共 ${fresh.fileCount} 个 Markdown 文件，可直接编辑保存。`);
  showToast(`已使用本地文件夹「${fresh.name}」`);
}

/** 监听活动根目录的磁盘变化；只处理当前活动根目录的事件。 */
async function bindWatch(rootId: string) {
  rootListeners.forEach((off) => off());
  rootListeners = [];
  const off = await onFsEvent('fs://watch', () => {
    void (async () => {
      if (activeRootId() !== rootId) return;
      const cur = currentDoc();
      if (cur && cur.relPath) {
        const r = await readFile(rootId, cur.relPath);
        if (r.ok && r.data.content !== cur.content) {
          if (!S.dirty) {
            cur.content = r.data.content;
            cur.lastModified = r.data.modifiedAt;
            renderEditor();
          } else {
            showToast('文档在外部被修改，保存前请先处理未保存改动');
          }
        }
      }
      const entries = await refreshTreeFromDisk(rootId);
      if (entries) {
        rebuildDocsFromEntries(entries, rootId);
        renderFileList();
        renderStatusBar();
        void refreshGitStatus();
      }
    })();
  });
  rootListeners.push(off);
}

async function clearLocalFolder() {
  if (!S.localDir && !S.pendingLocal) {
    showToast('当前没有本地文件夹');
    return;
  }
  openConfirm({
    title: '清除本地目录',
    text: '将清除已记录的本地文件夹信息，磁盘上的文件不受影响。',
    okText: '确认清除',
    danger: true,
    onOk: async () => {
      await flushAutosave();
      if (S.localDir?.rootId) {
        await unwatchRoot(S.localDir.rootId as string);
      }
      S.localDir = null;
      S.pendingLocal = null;
      S.roots = [];
      S.git = null;
      S.docs = [];
      S.currentId = null;
      S.dirty = false;
      persist();
      renderSourcePanels();
      renderFileList();
      renderEditor();
      renderTopbar();
      renderSettings();
      showResult('localResult', 'info', '已清除本地目录。可重新选择本地文件夹。');
      window.setTimeout(restoreFocusAfterDialog, 0);
    },
    onCancel: () => window.setTimeout(restoreFocusAfterDialog, 0),
  });
}

/* ===================== 启动 ===================== */

async function loadInitial() {
  const loaded = await loadStateFile();
  const st = loaded.ok ? loaded.data.state : null;
  if (st) {
    S.folders = Array.isArray(st.folders) ? st.folders : [];
    S.expanded = st.expanded && typeof st.expanded === 'object' ? (st.expanded as Record<string, boolean>) : {};
    S.logs = Array.isArray(st.logs) ? st.logs : [];
    S.lastSync = st.lastSync || null;
    S.localDir = st.localDir || null;
    S.roots = Array.isArray(st.roots) ? st.roots : [];
    S.viewMode = st.viewMode === 'edit' || st.viewMode === 'preview' ? st.viewMode : 'split';
    S.savedAt = st.savedAt || null;
    S.docs = (Array.isArray(st.docs) ? st.docs : []).map((d) => ({
      id: d.id || uid('d'),
      title: d.title || DEFAULT_DOC_TITLE,
      relPath: d.relPath || null,
      content: '',
      updatedAt: d.updatedAt || Date.now(),
      lastModified: d.lastModified ?? null,
      parentId: d.parentId || null,
    }));
    S.currentId =
      st.currentId && S.docs.some((d) => d.id === st.currentId) ? st.currentId : S.docs.length ? S.docs[0].id : null;
    if (st.migratedFrom) {
      showToast('已从原型迁移文档与配置');
    }
  }
  if (loaded.ok && loaded.data.corrupted) {
    showToast('状态文件损坏，已尝试从备份恢复');
  }
  S.loaded = true;
  if (S.localDir) {
    const ok = await loadActiveLocalDir(S.localDir);
    if (ok && S.localDir.rootId) {
      await bindWatch(S.localDir.rootId);
    } else {
      showToast('无法访问上次打开的文件夹，请重新选择');
      S.localDir = null;
    }
  }
  if (!S.localDir) {
    // 所有文档都在本地文件夹中；没有文件夹时不显示任何文档
    S.docs = [];
    S.currentId = null;
  }
  await refreshGitStatus();
  persist();
}

/* ===================== 绑定事件 ===================== */

function bindEvents() {
  // 文档栏
  opt('docTitle')?.addEventListener('input', () => {
    const doc = currentDoc();
    if (!doc) return;
    const t = opt<HTMLInputElement>('docTitle');
    doc.title = (t?.value || '').trim() || DEFAULT_DOC_TITLE;
    doc.updatedAt = Date.now();
    markDirty();
    renderFileList();
  });
  opt('docTitle')?.addEventListener('blur', () => {
    const t = opt<HTMLInputElement>('docTitle');
    if (t && !t.value.trim()) {
      t.value = DEFAULT_DOC_TITLE;
      const d = currentDoc();
      if (d) d.title = DEFAULT_DOC_TITLE;
      renderFileList();
    }
  });
  opt('docTitle')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      opt('editor')?.focus();
    }
  });
  // 编辑区
  opt('editor')?.addEventListener('input', () => {
    const doc = currentDoc();
    if (!doc) return;
    const ed = opt<HTMLTextAreaElement>('editor');
    doc.content = ed?.value || '';
    doc.updatedAt = Date.now();
    markDirty();
    renderPreview();
  });
  opt('editor')?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Tab') return;
    ev.preventDefault();
    const n = opt<HTMLTextAreaElement>('editor');
    if (!n) return;
    const start = n.selectionStart;
    const end = n.selectionEnd;
    n.value = n.value.slice(0, start) + '  ' + n.value.slice(end);
    n.selectionStart = n.selectionEnd = start + 2;
    n.dispatchEvent(new Event('input', { bubbles: true }));
  });
  opt('docPullBtn')?.addEventListener('click', () => void doPull());
  opt('docPushBtn')?.addEventListener('click', () => void doPush());
  document.querySelectorAll<HTMLElement>('[data-viewmode]').forEach((el) => {
    el.addEventListener('click', () => setViewMode(el.getAttribute('data-viewmode') as ViewMode));
  });
  document.querySelectorAll<HTMLElement>('.mobile-view-toggle [data-mobileview]').forEach((el) => {
    el.addEventListener('click', () => {
      S.mobileView = (el.getAttribute('data-mobileview') as 'source' | 'rendered') || 'source';
      applyPanesView();
      renderEditor();
    });
  });

  // 导航：设置视图
  opt('navSettings')?.addEventListener('click', () => {
    if (S.view === 'settings') {
      S.view = 'editor';
    } else {
      showSettingsTab('general');
      S.view = 'settings';
    }
    renderView();
    if (S.view === 'editor') {
      document.querySelector<HTMLElement>('.tree-item[aria-current="true"]')?.focus();
      opt('newDocBtn')?.focus();
    } else {
      focusSettingsPrimary();
    }
  });
  opt('stSync')?.addEventListener('click', () => {
    showSettingsTab('source');
    S.view = 'settings';
    renderView();
    focusSettingsPrimary();
  });
  opt('repoChip')?.addEventListener('click', () => {
    showSettingsTab('source');
    S.view = 'settings';
    renderView();
    focusSettingsPrimary();
  });
  opt('backToEditor')?.addEventListener('click', () => {
    S.view = 'editor';
    renderView();
    document.querySelector<HTMLElement>('.tree-item[aria-current="true"]')?.focus();
    opt('newDocBtn')?.focus();
  });
  document.querySelectorAll<HTMLElement>('#settingsView [role="tab"]').forEach((tab) => {
    tab.addEventListener('click', () => {
      showSettingsTab(tab.dataset.tab as SettingsTab);
      tab.focus();
    });
    tab.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      ev.preventDefault();
      const tabs = Array.from(document.querySelectorAll<HTMLElement>('#settingsView [role="tab"]'));
      const step = ev.key === 'ArrowDown' ? 1 : tabs.length - 1;
      const next = tabs[(tabs.indexOf(tab) + step) % tabs.length];
      showSettingsTab(next.dataset.tab as SettingsTab);
      next.focus();
    });
  });

  // 抽屉（移动端文件列表）
  opt('openFilesBtn')?.addEventListener('click', () => openFileDrawer(true));
  opt('closeFilesBtn')?.addEventListener('click', () => closeFileDrawer(true));
  opt('drawerBackdrop')?.addEventListener('click', () => closeFileDrawer(true));
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && S.drawerOpen) closeFileDrawer(true);
  });
  window.addEventListener('resize', () => {
    if (!isMobileViewport() && S.drawerOpen) closeFileDrawer(false);
  });

  // 文档来源
  opt('pickFolderBtn')?.addEventListener('click', () => void chooseLocalFolder());
  opt('saveLocalBtn')?.addEventListener('click', () => void useLocalFolder());
  opt('clearLocalBtn')?.addEventListener('click', () => void clearLocalFolder());

  // 文件树
  opt('fileList')?.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('.tree-item, .tree-toggle');
    if (!t) return;
    const action = t.getAttribute('data-action');
    if (action === 'toggle') {
      const fid = t.getAttribute('data-folder');
      if (fid && folderById(fid) && childFolders(fid).length + childDocs(fid).length > 0) toggleFolder(fid);
    } else if (action === 'open') {
      const id = t.getAttribute('data-id');
      if (id) void switchDoc(id);
    }
  });
  opt('fileList')?.addEventListener('contextmenu', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('.tree-item');
    if (!t) return;
    ev.preventDefault();
    const isFolder = t.classList.contains('is-folder');
    const id = isFolder ? t.getAttribute('data-folder') : t.getAttribute('data-id');
    if (id) openNodeMenu(isFolder ? 'folder' : 'doc', id, ev.clientX, ev.clientY);
  });
  opt('fileList')?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'F10' || !ev.shiftKey) return;
    const n = (ev.target as HTMLElement).closest<HTMLElement>('.tree-item');
    if (!n) return;
    ev.preventDefault();
    const r = n.getBoundingClientRect();
    const isFolder = n.classList.contains('is-folder');
    const id = isFolder ? n.getAttribute('data-folder') : n.getAttribute('data-id');
    if (id) openNodeMenu(isFolder ? 'folder' : 'doc', id, r.left + 8, r.bottom);
  });
  opt('newDocBtn')?.addEventListener('click', () => void newDoc(null));
  opt('newFolderBtn')?.addEventListener('click', () => openFolderDialog('create', null));

  opt('pullBtn')?.addEventListener('click', () => void doPull());
  opt('pushBtn')?.addEventListener('click', () => void doPush());

  // 通用确认框
  opt('confirmCancel')?.addEventListener('click', () => {
    const c = pendingConfirm;
    pendingConfirm = null;
    closeConfirm();
    if (c && typeof c.cancel === 'function') c.cancel();
  });
  opt('confirmOk')?.addEventListener('click', () => {
    const c = pendingConfirm;
    pendingConfirm = null;
    closeConfirm();
    if (c && typeof c.onOk === 'function') c.onOk();
  });
  opt('confirmDialog')?.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    const c = pendingConfirm;
    pendingConfirm = null;
    closeConfirm();
    if (c && typeof c.cancel === 'function') c.cancel();
  });

  // 文件夹 / 移动对话框
  opt('folderForm')?.addEventListener('submit', (ev) => void submitFolderForm(ev));
  opt('folderCancel')?.addEventListener('click', closeFolderDialog);
  opt('moveOk')?.addEventListener('click', () => void submitMove());
  opt('moveCancel')?.addEventListener('click', closeMoveDialog);


  // 全局快捷键与离开提示
  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      if (S.view === 'editor') void saveDoc();
    }
  });
  window.addEventListener('blur', () => void flushAutosave());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flushAutosave();
  });
  window.addEventListener('beforeunload', (ev) => {
    if (S.dirty) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  void bindCloseGuard();
}

/** 退出前检查未推送改动（仅 git 仓库）：有改动时提示“推送后退出”或留在应用内（仅 Tauri 桌面端生效）。 */
async function bindCloseGuard() {
  try {
    const win = getCurrentWindow();
    await win.onCloseRequested((event) => {
      const n = pendingCount() + (isGitRepo() && S.git ? S.git.ahead : 0);
      if (!n) return;
      event.preventDefault();
      openConfirm({
        title: '有未推送的改动',
        text: `还有 ${n} 项改动没有推送到远端。可以先推送再退出，也可以留在应用内继续处理。`,
        okText: '推送后退出',
        onOk: async () => {
          const done = await doPush();
          if (done) await win.destroy();
        },
        onCancel: () => window.setTimeout(restoreFocusAfterDialog, 0),
      });
    });
  } catch {
    /* 非 Tauri 环境（浏览器预览）忽略 */
  }
}

/* ===================== 右键菜单 ===================== */

function openNodeMenu(type: 'folder' | 'doc', id: string, x: number, y: number) {
  const isFolder = type === 'folder';
  const node = isFolder ? folderById(id) : docById(id);
  if (!node) return;
  const actions: Array<{ label: string; danger?: boolean; run: () => void }> = isFolder
    ? [
        { label: '在此新建文档', run: () => void newDoc(id) },
        { label: '在此新建文件夹', run: () => openFolderDialog('create', id) },
        { label: '重命名', run: () => openFolderDialog('rename', id) },
        { label: '移动到…', run: () => openMoveDialog('folder', id) },
      ]
    : [
        { label: '重命名', run: () => renameDocPrompt(id) },
        { label: '移动到…', run: () => openMoveDialog('doc', id) },
      ];
  showContextMenu(actions, x, y);
}

function closeContextMenu() {
  document.querySelectorAll('.context-menu').forEach((m) => m.remove());
}

function showContextMenu(actions: Array<{ label: string; run: () => void }>, x: number, y: number) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.setAttribute('role', 'menu');
  menu.style.position = 'fixed';
  menu.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - (actions.length * 40 + 16))}px`;
  menu.style.zIndex = '1000';
  actions.forEach((a) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cm-item';
    b.setAttribute('role', 'menuitem');
    b.textContent = a.label;
    b.addEventListener('click', () => {
      closeContextMenu();
      a.run();
    });
    menu.appendChild(b);
  });
  document.body.appendChild(menu);
  const first = menu.querySelector<HTMLElement>('.cm-item');
  first?.focus();
}

function renameDocPrompt(id: string) {
  const doc = docById(id);
  if (!doc) return;
  // 重命名直接在文档栏标题输入框中就地完成（WebView 不支持 window.prompt）
  if (S.currentId !== id) {
    void switchDoc(id, true).then(() => {
      const t = opt<HTMLInputElement>('docTitle');
      t?.focus();
      t?.select();
      showToast('直接在顶部标题栏修改文件名，按 Enter 确认');
    });
    return;
  }
  const t = opt<HTMLInputElement>('docTitle');
  t?.focus();
  t?.select();
}

/* ===================== React 生命周期 ===================== */

export function useMain(opts: { onReady: () => void }) {
  const mounted = useRef(false);
  const bindRef = useRef(false);
  useEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    void (async () => {
      await loadInitial();
      await bindEvents();
      // 拉取 / 推送的过程事件：应用启动时注册一次，供两个入口的面板共用
      void onGitProgress(handleGitProgress);
      setViewMode(S.viewMode);
      // 移动端：初始抽屉
      applyPanesView();
      renderView();
      renderFileList();
      renderEditor();
      renderTopbar();
      if (isMobileViewport()) openFileDrawer(false);
      opts.onReady();
    })();
    return () => {
      rootListeners.forEach((off) => off());
      rootListeners = [];
    };
  }, []);
}


/* ===================== React 组件：挂载原型 DOM 骨架 ===================== */

export function App() {
  const [bootError, setBootError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const booted = useRef(false);

  useMain({ onReady: () => setReady(true) });

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    Promise.resolve().then(() => {
      try {
        if (!document.getElementById('app')) {
          // 仅在首帧 DOM 已挂载后才会命中；否则等下一帧
          requestAnimationFrame(() => setReady((r) => r || true));
        }
      } catch (e) {
        setBootError(String(e));
      }
    });
  }, []);

  void ready;
  if (bootError) {
    return (
      <div className="p-6" role="alert">
        启动失败：{bootError}
      </div>
    );
  }
  return (
    <div
      id="onetype-root"
      style={{ display: 'contents' }}
      dangerouslySetInnerHTML={{ __html: appMarkupRaw.replace('__APP_ICON__', appIconUrl) }}
    />
  );
}


