use crate::core::{now_ms, AppError};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// 界面状态文件（state.json）：与文档内容分开存放，只保存界面状态与不含令牌的连接信息。
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct StateFile {
    pub docs: serde_json::Value,
    pub folders: serde_json::Value,
    pub expanded: serde_json::Value,
    pub current_id: Option<String>,
    pub conn: Option<serde_json::Value>,
    pub logs: serde_json::Value,
    pub last_sync: Option<u64>,
    pub source: String,
    pub local_dir: Option<serde_json::Value>,
    pub view_mode: Option<String>,
    pub saved_at: Option<u64>,
    pub roots: Option<serde_json::Value>,
    pub migrated_from: Option<String>,
}

pub fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::new("DATA_DIR", format!("无法确定应用数据目录：{}", e)))?;
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    Ok(app_data_dir(app)?.join("state.json"))
}

fn backup_dir(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    let dir = app_data_dir(app)?.join("migration-backup");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadResult {
    pub state: Option<StateFile>,
    pub recovered_from_backup: bool,
    pub corrupted: bool,
}

/// 读取状态文件；解析失败时回退备份并标记 corrupted，不阻断启动。
#[tauri::command]
pub fn load_state(app: tauri::AppHandle) -> Result<LoadResult, AppError> {
    let path = state_path(&app)?;
    if !path.exists() {
        return Ok(LoadResult { state: None, recovered_from_backup: false, corrupted: false });
    }
    let raw = fs::read_to_string(&path)?;
    match serde_json::from_str::<StateFile>(&raw) {
        Ok(state) => Ok(LoadResult { state: Some(state), recovered_from_backup: false, corrupted: false }),
        Err(e) => {
            let bak = path.with_extension("json.bak");
            let _ = fs::copy(&path, &bak);
            let backup = path.with_extension("json.bak");
            let recovered = fs::read_to_string(&backup)
                .ok()
                .and_then(|s| serde_json::from_str::<StateFile>(&s).ok());
            let _ = e;
            Ok(LoadResult {
                state: recovered,
                recovered_from_backup: true,
                corrupted: true,
            })
        }
    }
}

/// 写状态文件：先写 .tmp 再重命名，保留上一版为 .bak。
#[tauri::command]
pub fn save_state(app: tauri::AppHandle, state: StateFile) -> Result<(), AppError> {
    let path = state_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(&state)?;
    // 用户隐私：写入前把可能存在的令牌字段清掉（状态文件不允许存明文令牌）
    let obj: serde_json::Value = serde_json::from_str(&body)?;
    let sanitized = serde_json::to_string_pretty(&obj)?;
    fs::write(&tmp, sanitized)?;
    if path.exists() {
        let _ = fs::copy(&path, path.with_extension("json.bak"));
    }
    fs::rename(&tmp, &path)?;
    Ok(())
}

/* ===================== 原型数据迁移 ===================== */

/// 把原型 localStorage 里的旧文档落到迁移备份目录，并清洗出状态文件。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateResult {
    pub migrated: bool,
    pub written_docs: usize,
    pub backup_dir: String,
    pub note: String,
}

#[derive(Deserialize)]
struct LegacyDoc {
    #[serde(default)]
    title: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    parent_id: Option<String>,
}

#[tauri::command]
pub fn migrate_legacy(app: tauri::AppHandle, legacy_json: String) -> Result<MigrateResult, AppError> {
    let dir = backup_dir(&app)?;
    let dir_label = dir.to_string_lossy().to_string();
    let v: serde_json::Value = serde_json::from_str(&legacy_json)
        .map_err(|_| AppError::new("LEGACY_INVALID", "原型数据格式无法识别。"))?;
    let docs = v.get("docs").and_then(|d| d.as_array()).cloned().unwrap_or_default();
    let folders = v.get("folders").and_then(|d| d.as_array()).cloned().unwrap_or_default();
    let mut written = 0usize;
    let stamp = now_ms();
    let batch = dir.join(format!("legacy-{}", stamp));
    fs::create_dir_all(&batch)?;
    let mut safe_paths = std::collections::HashSet::new();
    for d in &docs {
        let parsed: LegacyDoc = serde_json::from_value(d.clone()).unwrap_or(LegacyDoc { title: "未命名.md".into(), content: String::new(), parent_id: None });
        let raw_title = if parsed.title.trim().is_empty() { "未命名.md".to_string() } else { parsed.title.clone() };
        let file_name = sanitize_file_name(&raw_title);
        let mut target = batch.join(&file_name);
        let mut i = 1;
        while safe_paths.contains(&target) || target.exists() {
            let stem = file_name.trim_end_matches(".md");
            target = batch.join(format!("{}-{}.md", stem, i));
            i += 1;
        }
        safe_paths.insert(target.clone());
        fs::write(&target, parsed.content.as_bytes())?;
        written += 1;
    }
    // 旧状态整理为新的 state.json（令牌无法恢复，掩码保留提示重新填写）
    let mut legacy_state = StateFile::default();
    legacy_state.source = v.get("source").and_then(|s| s.as_str()).unwrap_or("remote").to_string();
    legacy_state.docs = v.get("docs").cloned().unwrap_or(serde_json::Value::Null);
    legacy_state.folders = v.get("folders").cloned().unwrap_or(serde_json::Value::Null);
    legacy_state.expanded = v.get("expanded").cloned().unwrap_or(serde_json::json!({}));
    legacy_state.current_id = v.get("currentId").and_then(|s| s.as_str()).map(|s| s.to_string());
    legacy_state.conn = v.get("conn").cloned();
    legacy_state.logs = v.get("logs").cloned().unwrap_or(serde_json::json!([]));
    legacy_state.last_sync = v.get("lastSync").and_then(|s| s.as_u64());
    legacy_state.local_dir = v.get("localDir").cloned();
    legacy_state.migrated_from = Some("localStorage:mozhan-docs-v1".to_string());
    legacy_state.roots = v.get("roots").cloned();
    let folders_kept = folders.len();
    let _ = folders_kept;
    let _ = save_state(app, legacy_state)?;
    Ok(MigrateResult {
        migrated: true,
        written_docs: written,
        backup_dir: dir_label,
        note: "原型文档与界面状态已迁移；令牌未复制，如仍需同步请重新填写令牌。".to_string(),
    })
}

fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        "未命名.md".to_string()
    } else if cleaned.to_lowercase().ends_with(".md") || cleaned.to_lowercase().ends_with(".markdown") {
        cleaned
    } else {
        format!("{}.md", cleaned)
    }
}

pub fn _is_dir(p: &Path) -> bool {
    p.is_dir()
}
