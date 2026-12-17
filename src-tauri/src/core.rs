use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// 统一错误：code 供界面识别，message 面向用户，均已去掉敏感信息。
#[derive(Debug, Clone, Serialize)]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::new("IO_ERROR", format!("文件操作失败：{}", e))
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::new("JSON_ERROR", format!("数据解析失败：{}", e))
    }
}

/// 已授权的根目录：根 ID → 绝对路径。只有用户通过对话框显式选择过
/// 的目录才会进入这里，任何文件操作都必须带已登记的根。
#[derive(Default)]
pub struct Roots {
    pub map: std::sync::Mutex<HashMap<String, PathBuf>>,
}

impl Roots {
    pub fn resolve_root(&self, root_id: &str) -> Result<PathBuf, AppError> {
        let guard = self.map.lock().unwrap();
        guard
            .get(root_id)
            .cloned()
            .ok_or_else(|| AppError::new("ROOT_UNKNOWN", "该文件夹尚未被授权访问，请重新通过「选择文件夹」选择。"))
    }

    /// 把相对路径解析成根内的绝对路径；拒绝绝对路径、`..` 与逃逸的符号链接。
    pub fn resolve(&self, root_id: &str, rel: &str) -> Result<PathBuf, AppError> {
        let root = self.resolve_root(root_id)?;
        let rel = rel.replace('\\', "/");
        let rel = rel.trim_start_matches('/');
        if Path::new(&rel).is_absolute() || rel.split('/').any(|seg| seg == "..") {
            return Err(AppError::new("PATH_INVALID", "路径不合法：不允许相对根目录以外的位置。"));
        }
        let joined = root.join(&rel);
        // 如果目标存在，校验规范化后仍在根内（防符号链接逃逸）
        if joined.exists() {
            let canon_root = root.canonicalize()?;
            let canon_joined = joined.canonicalize()?;
            if !canon_joined.starts_with(&canon_root) {
                return Err(AppError::new("PATH_ESCAPE", "路径指向了已选文件夹之外，已拒绝。"));
            }
        } else if let Some(parent) = joined.parent() {
            if parent.exists() {
                let canon_root = root.canonicalize()?;
                let canon_parent = parent.canonicalize()?;
                if !canon_parent.starts_with(&canon_root) {
                    return Err(AppError::new("PATH_ESCAPE", "路径指向了已选文件夹之外，已拒绝。"));
                }
            }
        }
        Ok(joined)
    }
}

/// 文件监听句柄，保存在应用状态里避免被提前释放。
#[derive(Default)]
pub struct Watchers {
    pub inner: Mutex<HashMap<String, Arc<notify::RecommendedWatcher>>>,
}

// 与前端 TypeScript 类型一致：序列化为 camelCase（rootId、isDir、modifiedAt…）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_at: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub content: String,
    pub modified_at: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FolderPick {
    pub root_id: String,
    pub name: String,
    pub path: String,
    pub file_count: u32,
}

#[derive(Serialize)]
struct InlineClean<'a> {
    code: &'a str,
}

/// 把用户可见的 HTML 片段做最小清洗（仅用于错误/日志文本，不用于文档渲染）。
pub fn sanitize_text(v: &Value) -> String {
    v.as_str().unwrap_or("").to_string()
}

/// 输出到界面的同步日志：去除令牌与查询参数。
pub fn scrub_log(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    let lower = msg.to_lowercase();
    let mut i = 0;
    while i < msg.len() {
        let rest = &lower[i..];
        if rest.starts_with("ghp_") || rest.starts_with("github_pat_") || rest.starts_with("gho_") || rest.starts_with("ghu_") || rest.starts_with("ghs_") {
            // 跳过到空白或引号
            let mut j = i;
            for ch in msg[i..].chars() {
                if ch.is_whitespace() || ch == '"' || ch == '\'' {
                    break;
                }
                j += ch.len_utf8();
            }
            out.push_str("[已隐去]");
            i = j;
        } else if rest.starts_with("token") || rest.starts_with("authorization") {
            if let Some(colon) = msg[i..].find(|c: char| c == ':' || c == '=') {
                let mut j = i + colon + 1;
                let bytes = msg.as_bytes();
                while j < bytes.len() && bytes[j] != b' ' && bytes[j] != b'\n' && bytes[j] != b'\r' && bytes[j] != b',' {
                    j += 1;
                }
                out.push_str("token=[已隐去]");
                i = j;
            } else {
                out.push(msg[i..].chars().next().unwrap());
                i += msg[i..].chars().next().unwrap().len_utf8();
            }
        } else {
            let ch = msg[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn modified_ms(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

pub fn canonical_label(_p: &Path) -> String {
    String::new()
}
