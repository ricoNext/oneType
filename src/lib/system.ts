import { getCurrentWindow } from '@tauri-apps/api/window';

/** 只允许 https 外链与 mailto 交给系统默认程序打开（通过 Tauri opener 插件命令）。 */
export async function openExternal(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') return false;
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('plugin:opener|open_url', { url: parsed.toString() });
    return true;
  } catch {
    return false;
  }
}

export async function setWindowTitle(title: string): Promise<void> {
  try {
    await getCurrentWindow().setTitle(title);
  } catch {
    /* 非 Tauri 环境（开发期 vite 预览）忽略 */
  }
}
