use crate::core::{
    modified_ms, now_ms, AppError, FileContent, FolderPick, Roots, TreeEntry, Watchers,
};
use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use notify::Watcher;
use tauri::{Emitter, State};

/// 单篇文档大小上限：超过则拒绝读取，不做静默截断。
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MD_EXTS: [&str; 2] = ["md", "markdown"];

pub fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| MD_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn root_id_for(path: &Path) -> String {
    let mut hasher = DefaultHasher::new();
    path.to_string_lossy().hash(&mut hasher);
    format!("r{:016x}", hasher.finish())
}

fn validate_rel(rel: &str) -> Result<&str, AppError> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("PATH_INVALID", "路径不能为空。"));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.contains(':') {
        return Err(AppError::new("PATH_INVALID", "路径不合法：请使用相对于所选文件夹的路径。"));
    }
    if trimmed.split(['/', '\\']).any(|seg| seg == ".." || seg == ".") {
        return Err(AppError::new("PATH_INVALID", "路径不合法：不允许 . 或 .. 片段。"));
    }
    Ok(trimmed)
}

fn parent_dir_of(rel: &str) -> &str {
    match rel.rfind('/') {
        Some(idx) => &rel[..idx],
        None => "",
    }
}

/// 统计目录下 Markdown 文件数量（不跟随外部符号链接）。
fn count_markdown(root: &Path) -> u32 {
    let mut n = 0u32;
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .max_depth(32)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name.starts_with('.') && e.depth() > 0)
                && name != "node_modules"
                && name != "target"
        });
    for entry in walker.flatten() {
        if entry.file_type().is_file() && is_markdown(entry.path()) {
            n += 1;
        }
    }
    n
}

/// 系统目录选择对话框 → 登记根目录 → 返回 rootId 与统计。
#[tauri::command]
pub async fn pick_folder(
    window: tauri::Window,
    roots: State<'_, Roots>,
) -> Result<Option<FolderPick>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_title("选择作为文档目录的文件夹")
        .pick_folder(move |folder| {
            let _ = tx.send(folder);
        });
    let picked = rx
        .await
        .map_err(|_| AppError::new("DIALOG_ERROR", "打开系统目录选择器失败。"))?;
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|_| AppError::new("DIALOG_ERROR", "无法读取所选目录路径。"))?;
    let path = path
        .canonicalize()
        .map_err(|e| AppError::new("IO_ERROR", format!("无法访问所选目录：{}", e)))?;
    if !path.is_dir() {
        return Err(AppError::new("NOT_DIR", "所选路径不是文件夹。"));
    }
    let root_id = root_id_for(&path);
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "已选文件夹".to_string());
    roots.map.lock().unwrap().insert(root_id.clone(), path.clone());
    let file_count = count_markdown(&path);
    Ok(Some(FolderPick { root_id, name, path: path.to_string_lossy().to_string(), file_count }))
}

/// 把已选目录重新登记为根（迁移旧状态里的本地文件夹时使用）。
#[tauri::command]
pub fn pick_folder_from_args(
    roots: State<'_, Roots>,
    root_id: String,
    name: String,
    path: String,
) -> Result<FolderPick, AppError> {
    let p = Path::new(&path);
    if !p.is_dir() {
        return Err(AppError::new("ROOT_GONE", "原文件夹已不存在或被移动，请重新选择。"));
    }
    let canon = p.canonicalize()?;
    roots.map.lock().unwrap().insert(root_id.clone(), canon.clone());
    Ok(FolderPick {
        root_id,
        name,
        path: canon.to_string_lossy().to_string(),
        file_count: count_markdown(&canon),
    })
}

#[tauri::command]
pub fn list_tree(roots: State<'_, Roots>, root_id: String) -> Result<Vec<TreeEntry>, AppError> {
    let root = roots
        .resolve(&root_id, "")
        .map_err(|_| AppError::new("ROOT_UNKNOWN", "该文件夹尚未被授权访问，请重新选择。"))?;
    if !root.is_dir() {
        return Err(AppError::new("ROOT_GONE", "文件夹已不存在或被移动，请重新选择。"));
    }
    let mut out = Vec::new();
    let walker = walkdir::WalkDir::new(&root)
        .follow_links(false)
        .min_depth(1)
        .max_depth(24)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name.starts_with('.') && e.depth() > 0)
                && name != "node_modules"
                && name != "target"
        });
    for entry in walker.flatten() {
        let p = entry.path();
        let rel = match p.strip_prefix(&root) {
            Ok(r) => r.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if entry.file_type().is_dir() {
            out.push(TreeEntry {
                path: rel,
                name: entry.file_name().to_string_lossy().to_string(),
                is_dir: true,
                size: 0,
                modified_at: None,
            });
        } else if entry.file_type().is_file() && is_markdown(p) {
            let meta = entry.metadata().ok();
            out.push(TreeEntry {
                path: rel,
                name: entry.file_name().to_string_lossy().to_string(),
                is_dir: false,
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                modified_at: meta.as_ref().and_then(modified_ms),
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn read_file(roots: State<'_, Roots>, root_id: String, rel_path: String) -> Result<FileContent, AppError> {
    let rel = validate_rel(&rel_path)?;
    let full = roots.resolve(&root_id, rel)?;
    let meta = std::fs::metadata(&full).map_err(|_| AppError::new("NOT_FOUND", "文件不存在或已被移动。"))?;
    if !meta.is_file() {
        return Err(AppError::new("NOT_FOUND", "目标不是文件。"));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(AppError::new(
            "TOO_LARGE",
            format!("文件超过 {} MB 上限，未打开。", MAX_FILE_BYTES / 1024 / 1024),
        ));
    }
    let bytes = std::fs::read(&full)?;
    let content = String::from_utf8(bytes).map_err(|_| {
        AppError::new("ENCODING_ERROR", "文件不是有效的 UTF-8 文本，未打开。")
    })?;
    Ok(FileContent { content, modified_at: modified_ms(&meta) })
}

/// 以「写临时文件再替换」的方式原子写入，避免半截文件。
fn atomic_write(target: &Path, content: &str) -> Result<(), AppError> {
    let parent = target.parent().ok_or_else(|| AppError::new("PATH_INVALID", "目标路径无效。"))?;
    let file_name = target
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "untitled".to_string());
    let tmp = parent.join(format!(".{}.onetype-tmp-{}", file_name, now_ms()));
    std::fs::write(&tmp, content.as_bytes())?;
    match std::fs::rename(&tmp, target) {
        Ok(_) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(AppError::from(e))
        }
    }
}

#[tauri::command]
pub fn write_file(
    window: tauri::Window,
    roots: State<'_, Roots>,
    root_id: String,
    rel_path: String,
    content: String,
    expect_modified_at: Option<u64>,
) -> Result<FileContent, AppError> {
    let rel = validate_rel(&rel_path)?;
    let full = roots.resolve(&root_id, rel)?;
    if let Some(expect) = expect_modified_at {
        if let Ok(meta) = std::fs::metadata(&full) {
            let actual = modified_ms(&meta);
            if let Some(a) = actual {
                // 允许 1ms 容差，避免文件系统时间戳精度差异造成误判
                if a > expect.saturating_add(1) {
                    return Err(AppError::new(
                        "CONTENT_STALE",
                        "文件在编辑器外被修改过，已拒绝覆盖，请重新打开文档。",
                    ));
                }
            }
        }
    }
    if let Some(parent) = full.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
        }
    }
    atomic_write(&full, &content)?;
    let modified_at = std::fs::metadata(&full).ok().and_then(|m| modified_ms(&m));
    let _ = window.emit("fs://changed", serde_json::json!({"type":"write","relPath": rel}));
    Ok(FileContent { content, modified_at })
}

#[tauri::command]
pub fn rename(
    window: tauri::Window,
    roots: State<'_, Roots>,
    root_id: String,
    from: String,
    to: String,
) -> Result<(), AppError> {
    let from = validate_rel(&from)?;
    let to = validate_rel(&to)?;
    if from == to {
        return Ok(());
    }
    let src = roots.resolve(&root_id, from)?;
    let dst = roots.resolve(&root_id, to)?;
    if !src.exists() {
        return Err(AppError::new("NOT_FOUND", "源文件或文件夹不存在。"));
    }
    if dst.exists() {
        return Err(AppError::new("CONFLICT_NAME", "目标「".to_string() + to.split('/').next_back().unwrap_or(to) + "」已存在，未覆盖。"));
    }
    if src.is_dir() {
        // 不允许把文件夹重命名到它自己内部
        let src_canon = src.canonicalize()?;
        if let Some(parent) = dst.parent() {
            if parent.exists() && parent.canonicalize()?.starts_with(&src_canon) {
                return Err(AppError::new("INVALID_TARGET", "不能把文件夹移动到它自身或子文件夹中。"));
            }
        }
    }
    if let Some(parent) = dst.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::rename(&src, &dst)?;
    let _ = window.emit("fs://changed", serde_json::json!({"type":"rename","relPath": to}));
    Ok(())
}

#[tauri::command]
pub fn move_node(
    window: tauri::Window,
    roots: State<'_, Roots>,
    root_id: String,
    from: String,
    to_dir: String,
) -> Result<(), AppError> {
    let from = validate_rel(&from)?;
    let src = roots.resolve(&root_id, from)?;
    if !src.exists() {
        return Err(AppError::new("NOT_FOUND", "源文件或文件夹不存在。"));
    }
    let name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| AppError::new("PATH_INVALID", "无法确定目标名称。"))?;
    let to = if to_dir.trim().is_empty() {
        name.clone()
    } else {
        let dir = validate_rel(&to_dir)?;
        let dir_full = roots.resolve(&root_id, dir)?;
        if !dir_full.is_dir() {
            return Err(AppError::new("NOT_FOUND", "目标文件夹不存在。"));
        }
        format!("{}/{}", dir.trim_end_matches('/'), name)
    };
    if let Ok(dir_full) = roots.resolve(&root_id, to_dir.trim()) {
        if src.is_dir() {
            let src_canon = src.canonicalize()?;
            if dir_full.exists() && dir_full.canonicalize()?.starts_with(&src_canon) {
                return Err(AppError::new("INVALID_TARGET", "不能把文件夹移动到它自身或子文件夹中。"));
            }
        }
    }
    let dst = roots.resolve(&root_id, &to)?;
    if dst.exists() {
        return Err(AppError::new("CONFLICT_NAME", "目标位置已存在同名项目「".to_string() + &name + "」，未覆盖。"));
    }
    if let Some(parent) = dst.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::rename(&src, &dst)?;
    let _ = window.emit("fs://changed", serde_json::json!({"type":"move","relPath": to}));
    Ok(())
}

#[tauri::command]
pub fn create_folder(
    window: tauri::Window,
    roots: State<'_, Roots>,
    root_id: String,
    rel_path: String,
) -> Result<(), AppError> {
    let rel = validate_rel(&rel_path)?;
    let full = roots.resolve(&root_id, rel)?;
    if full.exists() {
        return Err(AppError::new("CONFLICT_NAME", "同名文件夹或文件已存在。"));
    }
    std::fs::create_dir_all(&full)?;
    let _ = window.emit("fs://changed", serde_json::json!({"type":"mkdir","relPath": rel}));
    Ok(())
}

/// 监听根目录变化（600ms 去抖），事件以 fs://watch 发给界面。
#[tauri::command]
pub fn watch_root(
    window: tauri::Window,
    roots: State<'_, Roots>,
    watchers: State<'_, Watchers>,
    root_id: String,
) -> Result<(), AppError> {
    let root = roots
        .resolve(&root_id, "")
        .map_err(|_| AppError::new("ROOT_UNKNOWN", "该文件夹尚未被授权访问。"))?;
    {
        let guard = watchers.inner.lock().unwrap();
        if guard.contains_key(&root_id) {
            return Ok(());
        }
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let w = notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
        if res.is_ok() {
            let _ = tx.send(());
        }
    })
    .map_err(|e| AppError::new("WATCH_ERROR", format!("无法监听文件夹：{}", e)))?;
    let mut watcher = w;
    watcher
        .watch(&root, notify::RecursiveMode::Recursive)
        .map_err(|e| AppError::new("WATCH_ERROR", format!("无法监听文件夹：{}", e)))?;
    watchers.inner.lock().unwrap().insert(root_id.clone(), Arc::new(watcher));

    let app = window.clone();
    let wid = root_id.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if rx.recv().await.is_none() {
                break;
            }
            // 去抖：合并 600ms 内的连续事件
            loop {
                match tokio::time::timeout(Duration::from_millis(600), rx.recv()).await {
                    Ok(Some(())) => continue,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            let _ = app.emit("fs://watch", serde_json::json!({"rootId": wid}));
        }
    });
    Ok(())
}

#[tauri::command]
pub fn unwatch_root(watchers: State<'_, Watchers>, root_id: String) -> Result<(), AppError> {
    watchers.inner.lock().unwrap().remove(&root_id);
    Ok(())
}

/// 估算内容哈希（与 GitHub API 的 SHA-1 blob 不混用，仅本地同步判定用）。
pub fn content_hash(content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

#[tauri::command]
pub fn hash_content(content: String) -> String {
    content_hash(&content)
}

#[tauri::command]
pub fn encode_base64(content: String) -> String {
    base64::engine::general_purpose::STANDARD.encode(content.as_bytes())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub root_id: String,
    pub exists: bool,
    pub entries: Vec<TreeEntry>,
}

#[tauri::command]
pub fn inspect_root(roots: State<'_, Roots>, root_id: String) -> Result<DirectoryListing, AppError> {
    let root = roots
        .resolve(&root_id, "")
        .map_err(|_| AppError::new("ROOT_UNKNOWN", "该文件夹尚未被授权访问，请重新选择。"))?;
    let exists = root.is_dir();
    let entries = if exists { list_tree(roots, root_id.clone())? } else { Vec::new() };
    Ok(DirectoryListing { root_id, exists, entries })
}

pub fn parent_of(rel: &str) -> &str {
    parent_dir_of(rel)
}
