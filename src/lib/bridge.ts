import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/* ===================== 类型 ===================== */

export type ViewMode = 'split' | 'edit' | 'preview';
export type MobileView = 'source' | 'rendered';

export interface Doc {
  id: string;
  title: string;
  content: string;
  updatedAt: number;
  parentId: string | null;
}

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
}

export interface SyncLog {
  at: number;
  ok: boolean;
  title: string;
  msg: string;
}

export interface LocalDir {
  name: string;
  path: string;
  selectedAt: number;
  fileCount: number;
  rootId?: string;
}

export interface TreeEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  modifiedAt: number | null;
}

export interface FileContent {
  content: string;
  modifiedAt: number | null;
}

export interface FolderPick {
  rootId: string;
  name: string;
  path: string;
  fileCount: number;
}

/** 本机 git 仓库状态（由 Rust 侧 `git_status` 计算）。 */
export interface GitStatus {
  isRepo: boolean;
  branch: string | null;
  hasRemote: boolean;
  hasUpstream: boolean;
  /** 已提交但尚未推送的提交数 */
  ahead: number;
  /** 未提交的 Markdown 改动（相对路径） */
  changed: string[];
}

/** 拉取或推送的结果。status: ok | noop | rejected | error */
export interface GitResult {
  status: 'ok' | 'noop' | 'rejected' | 'error';
  message: string;
  committed: number;
}

export interface AppErrorShape {
  code: string;
  message: string;
  status?: number | null;
}

export interface StateFile {
  docs: Array<{
    id?: string;
    title?: string;
    relPath?: string | null;
    content?: string;
    updatedAt?: number;
    lastModified?: number | null;
    parentId?: string | null;
  }>;
  folders: Folder[];
  expanded: Record<string, boolean>;
  currentId: string | null;
  logs: SyncLog[];
  lastSync: number | null;
  localDir: LocalDir | null;
  viewMode: ViewMode;
  savedAt: number | null;
  roots?: LocalDir[];
  migratedFrom?: string | null;
  /** 旧版本遗留字段，仅用于识别，不再使用 */
  source?: string;
  conn?: unknown;
}

export interface LoadResult {
  state: StateFile | null;
  recoveredFromBackup: boolean;
  corrupted: boolean;
}

/** 界面持久化状态里只保存路径文本，不保存内存中的文件内容。 */
export interface DocRef {
  id: string;
  title: string;
  relPath: string | null;
  updatedAt: number;
  lastModified: number | null;
  parentId: string | null;
}

export interface PersistedState {
  docs: DocRef[];
  folders: Folder[];
  expanded: Record<string, boolean>;
  currentId: string | null;
  logs: SyncLog[];
  lastSync: number | null;
  localDir: LocalDir | null;
  viewMode: ViewMode;
  savedAt: number | null;
  roots: LocalDir[];
  migratedFrom: string | null;
}

export interface InvokeResult<T> {
  ok: true;
  data: T;
}
export interface InvokeFailure {
  ok: false;
  error: AppErrorShape;
}

export function normalizeError(e: unknown): AppErrorShape {
  if (e && typeof e === 'object' && 'message' in e) {
    const anyE = e as Record<string, unknown>;
    return {
      code: typeof anyE.code === 'string' ? anyE.code : 'ERROR',
      message: typeof anyE.message === 'string' ? anyE.message : String(anyE.message),
      status: typeof anyE.status === 'number' ? anyE.status : null,
    };
  }
  return { code: 'ERROR', message: String(e) };
}

type Result<T> = { ok: true; data: T } | { ok: false; error: AppErrorShape };

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<Result<T>> {
  try {
    const data = await invoke<T>(cmd, args);
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: normalizeError(e) };
  }
}

/* ===================== 文件与目录 ===================== */

export const pickFolder = () => call<FolderPick | null>('pick_folder');

export const pickFolderFromArgs = (rootId: string, name: string, path: string) =>
  call<FolderPick>('pick_folder_from_args', { rootId, name, path });

export const listTree = (rootId: string) => call<TreeEntry[]>('list_tree', { rootId });

export const readFile = (rootId: string, relPath: string) =>
  call<FileContent>('read_file', { rootId, relPath });

export const writeFile = (
  rootId: string,
  relPath: string,
  content: string,
  expectModifiedAt: number | null,
) => call<FileContent>('write_file', { rootId, relPath, content, expectModifiedAt });

export const renamePath = (rootId: string, from: string, to: string) =>
  call<void>('rename', { rootId, from, to });

export const movePath = (rootId: string, from: string, toDir: string) =>
  call<void>('move_node', { rootId, from, toDir });

export const createFolderOnDisk = (rootId: string, relPath: string) =>
  call<void>('create_folder', { rootId, relPath });

export const watchRoot = (rootId: string) => call<void>('watch_root', { rootId });
export const unwatchRoot = (rootId: string) => call<void>('unwatch_root', { rootId });

export const hashContent = (content: string) => call<string>('hash_content', { content });
export const encodeBase64 = (content: string) => call<string>('encode_base64', { content });
export const inspectRoot = (rootId: string) =>
  call<{ rootId: string; exists: boolean; entries: TreeEntry[] }>('inspect_root', { rootId });

export async function onFsEvent(event: 'fs://watch' | 'fs://changed', handler: (payload: unknown) => void) {
  try {
    return await listen(event, (e) => handler(e.payload));
  } catch {
    return () => {};
  }
}

/* ===================== 状态 ===================== */

export const loadStateFile = () => call<LoadResult>('load_state');

export const saveStateFile = (state: PersistedState) => call<void>('save_state', { state });

export const migrateLegacy = (legacyJson: string) =>
  call<{ migrated: boolean; writtenDocs: number; backupDir: string; note: string }>('migrate_legacy', {
    legacyJson,
  });

/* ===================== Git 同步（本机 git） ===================== */

export const gitStatus = (rootId: string) => call<GitStatus>('git_status', { rootId });

export const gitPull = (rootId: string) => call<GitResult>('git_pull', { rootId });

export const gitPush = (rootId: string, paths: string[], message: string) =>
  call<GitResult>('git_push', { rootId, paths, message });

/** 同步过程中的一条进度：running 步骤开始；log 一行 git 输出；done 步骤完成；error 步骤失败。 */
export interface GitProgressEvent {
  op: 'pull' | 'push';
  step: 'fetch' | 'merge' | 'add' | 'commit' | 'push';
  state: 'running' | 'log' | 'done' | 'error';
  text: string;
}

/** 监听拉取 / 推送的过程事件（Rust 侧 `git://progress`）。 */
export async function onGitProgress(handler: (e: GitProgressEvent) => void) {
  try {
    return await listen<GitProgressEvent>('git://progress', (e) => handler(e.payload));
  } catch {
    return () => {};
  }
}

export { openExternal, setWindowTitle } from './system';
