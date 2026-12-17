//! 本机 git 同步：所有打开的文件夹都是本地文件夹；存在 `.git` 时才可以手动拉取与推送。
//! 远端凭据由本机 git 自行提供（SSH 密钥、credential helper），应用不保存令牌。
//! 所有 git 调用都是非交互的（GIT_TERMINAL_PROMPT=0），凭据缺失时直接失败，不会卡住界面。
//! 拉取与推送在后台线程执行，并通过 `git://progress` 事件把每一步和 git 的输出实时告诉前端。

use crate::core::{AppError, Roots};
use serde::Serialize;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use tauri::{AppHandle, Emitter, State};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// 文件夹内是否存在 .git
    pub is_repo: bool,
    pub branch: Option<String>,
    pub has_remote: bool,
    pub has_upstream: bool,
    /// 已提交但尚未推送到上游的提交数
    pub ahead: u32,
    /// 未提交的 Markdown 改动（相对路径）
    pub changed: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResult {
    /// ok | noop | rejected | error
    pub status: String,
    pub message: String,
    /// 本次新提交包含的文档数
    pub committed: usize,
}

/// 同步过程中的一条进度事件（事件名 `git://progress`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitProgress {
    /// pull | push
    pub op: &'static str,
    /// 步骤：fetch | merge | add | commit | push
    pub step: &'static str,
    /// running：步骤开始；log：git 输出的一行；done：步骤完成；error：步骤失败
    pub state: &'static str,
    pub text: String,
}

const PROGRESS_EVENT: &str = "git://progress";

/// 向前端发送某个同步操作的进度。
struct Progress<'a> {
    app: &'a AppHandle,
    op: &'static str,
}

impl Progress<'_> {
    fn emit(&self, step: &'static str, state: &'static str, text: &str) {
        // 进度只用于展示，发送失败（窗口已关闭等）不影响同步本身
        let _ = self.app.emit(
            PROGRESS_EVENT,
            GitProgress {
                op: self.op,
                step,
                state,
                text: text.to_string(),
            },
        );
    }
}

struct GitOut {
    ok: bool,
    stdout: String,
    stderr: String,
}

fn augmented_path() -> String {
    // 以 Finder 启动的 GUI 应用 PATH 很短，补上常见的 Homebrew 位置
    format!(
        "/opt/homebrew/bin:/usr/local/bin:{}",
        std::env::var("PATH").unwrap_or_default()
    )
}

fn git_spawn_error(e: std::io::Error) -> AppError {
    if e.kind() == std::io::ErrorKind::NotFound {
        AppError::new("GIT_MISSING", "未找到 git 命令。请先安装 Git（macOS 可在终端执行 xcode-select --install）。")
    } else {
        AppError::new("GIT_FAILED", format!("无法运行 git：{}", e))
    }
}

fn run_git(dir: &Path, args: &[&str]) -> Result<GitOut, AppError> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("LC_ALL", "C")
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .output()
        .map_err(git_spawn_error)?;
    Ok(GitOut {
        ok: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).to_string(),
        stderr: String::from_utf8_lossy(&out.stderr).to_string(),
    })
}

/// 运行 git 并逐行回调输出（stdout 与 stderr 都会回调）。
/// git 的进度会用 `\r` 原地刷新，因此同时按 `\r` 和 `\n` 切行。
fn run_git_streaming(dir: &Path, args: &[&str], on_line: &mut dyn FnMut(&str)) -> Result<GitOut, AppError> {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("LC_ALL", "C")
        .env("PATH", augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(git_spawn_error)?;

    let (tx, rx) = mpsc::channel::<(bool, String)>();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(pump_lines(out, false, tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(pump_lines(err, true, tx.clone()));
    }
    drop(tx);

    let mut stdout = String::new();
    let mut stderr = String::new();
    // 所有读取线程结束（管道关闭）后 rx 才会结束
    for (is_err, line) in rx {
        on_line(&line);
        let buf = if is_err { &mut stderr } else { &mut stdout };
        buf.push_str(&line);
        buf.push('\n');
    }
    for r in readers {
        let _ = r.join();
    }
    let status = child
        .wait()
        .map_err(|e| AppError::new("GIT_FAILED", format!("等待 git 结束失败：{}", e)))?;
    Ok(GitOut {
        ok: status.success(),
        stdout,
        stderr,
    })
}

/// 在独立线程中读取一个管道，按行发送到通道。
fn pump_lines<R: Read + Send + 'static>(
    reader: R,
    is_err: bool,
    tx: mpsc::Sender<(bool, String)>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut pending: Vec<u8> = Vec::new();
        for byte in BufReader::new(reader).bytes() {
            let Ok(b) = byte else { break };
            if b == b'\n' || b == b'\r' {
                send_line(&mut pending, is_err, &tx);
            } else {
                pending.push(b);
            }
        }
        send_line(&mut pending, is_err, &tx);
    })
}

fn send_line(pending: &mut Vec<u8>, is_err: bool, tx: &mpsc::Sender<(bool, String)>) {
    if pending.is_empty() {
        return;
    }
    let text = String::from_utf8_lossy(pending).trim().to_string();
    pending.clear();
    if !text.is_empty() {
        let _ = tx.send((is_err, text));
    }
}

fn is_markdown_name(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

fn ensure_repo(dir: &Path) -> Result<(), AppError> {
    if dir.join(".git").exists() {
        Ok(())
    } else {
        Err(AppError::new("NOT_REPO", "当前文件夹不是 git 仓库（没有 .git），无法同步。"))
    }
}

/// 校验前端传入的相对路径：必须是根目录内的 Markdown 文件。
fn checked_md_paths(roots: &Roots, root_id: &str, paths: &[String]) -> Result<Vec<String>, AppError> {
    let mut out = Vec::with_capacity(paths.len());
    for p in paths {
        let rel = p.trim();
        if rel.is_empty() || !is_markdown_name(rel) {
            return Err(AppError::new("PATH_INVALID", "只能同步 Markdown 文件。"));
        }
        // resolve 会拒绝绝对路径、.. 与逃逸根目录的情况
        roots.resolve(root_id, rel)?;
        out.push(rel.to_string());
    }
    Ok(out)
}

/// 解析 `git status --porcelain=v1 -z`：只保留 Markdown 文件；重命名与复制的原路径段需要跳过。
fn parse_porcelain_z(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut parts = raw.split('\0');
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let bytes = entry.as_bytes();
        let (x, y) = (bytes[0] as char, bytes[1] as char);
        let path = &entry[3..];
        if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
            let _ = parts.next();
        }
        if is_markdown_name(path) && !out.iter().any(|p| p == path) {
            out.push(path.to_string());
        }
    }
    out
}

/// 把 git 的英文输出翻译成用户能看懂的提示。
fn explain(text: &str) -> String {
    let t = text;
    if t.contains("Not possible to fast-forward") {
        "远端与本地都有新的提交，无法快进合并。请在外部 git 工具中合并或变基后再拉取。".into()
    } else if t.contains("no tracking information") || t.contains("no upstream configured") {
        "当前分支没有设置上游分支，请先在终端执行一次 git push -u。".into()
    } else if t.contains("would be overwritten") {
        "本地未提交的改动与远端文件冲突，请先提交或处理这些文件。".into()
    } else if t.contains("Please tell me who you are") || t.contains("user.email") {
        "未设置 git 用户信息，请执行 git config --global user.name 与 user.email。".into()
    } else if t.contains("Authentication failed") || t.contains("could not read Username") || t.contains("Permission denied") {
        "远端凭据无效或没有权限，请检查本机 git 的登录信息（SSH 密钥或 credential helper）。".into()
    } else if t.contains("Could not resolve host") || t.contains("unable to access") || t.contains("Failed to connect") {
        "无法连接远端仓库，请检查网络。".into()
    } else if t.contains("does not appear to be a git repository") || t.contains("No such remote") || t.contains("'origin' does not appear") {
        "没有配置远端仓库，请先执行 git remote add。".into()
    } else {
        let first = t
            .lines()
            .map(|l| l.trim())
            .find(|l| !l.is_empty())
            .unwrap_or("未知错误");
        format!("git 返回错误：{}", first)
    }
}

fn first_remote(dir: &Path) -> Result<Option<String>, AppError> {
    let r = run_git(dir, &["remote"])?;
    if !r.ok {
        return Ok(None);
    }
    Ok(r.stdout.lines().map(|l| l.trim()).find(|l| !l.is_empty()).map(|l| l.to_string()))
}

fn resolve_dir(roots: &Roots, root_id: &str) -> Result<PathBuf, AppError> {
    roots.resolve_root(root_id)
}

fn failed(message: String, committed: usize) -> GitResult {
    GitResult {
        status: "error".into(),
        message,
        committed,
    }
}

#[cfg(test)]
mod tests {
    use super::{explain, parse_porcelain_z};

    #[test]
    fn porcelain_keeps_only_markdown_and_skips_rename_source() {
        // 修改、未跟踪、删除、非 md、重命名（新路径在前，原路径跟在后面）
        let raw = " M a.md\0?? b.markdown\0 D c.md\0 M note.txt\0R  new.md\0old.md\0";
        assert_eq!(
            parse_porcelain_z(raw),
            vec!["a.md", "b.markdown", "c.md", "new.md"]
        );
    }

    #[test]
    fn porcelain_deduplicates_paths() {
        assert_eq!(parse_porcelain_z("AM x.md\0 M x.md\0"), vec!["x.md"]);
    }

    #[test]
    fn explain_maps_known_git_errors() {
        assert!(explain("fatal: Not possible to fast-forward, aborting.").contains("快进"));
        assert!(explain("fatal: Authentication failed for 'x'").contains("凭据"));
        assert!(explain("fatal: unknown thing happened").starts_with("git 返回错误："));
    }

    /// 用本地 bare 仓库走一遍真实的 fetch / merge，确认逐行回调能收到 git 的输出。
    #[test]
    fn streaming_reports_fetch_lines_and_merge_status() {
        use super::run_git_streaming;
        use std::path::Path;
        use std::process::Command;

        fn git(dir: &Path, args: &[&str]) {
            let ok = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(args)
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@example.com")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@example.com")
                .status()
                .expect("git 应可用")
                .success();
            assert!(ok, "git {:?} 失败", args);
        }

        let base = std::env::temp_dir().join(format!("onetype-git-stream-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let remote = base.join("remote.git");
        let writer = base.join("writer");
        let reader = base.join("reader");

        git(&base, &["init", "-q", "--bare", remote.to_str().unwrap()]);
        git(&base, &["clone", "-q", remote.to_str().unwrap(), writer.to_str().unwrap()]);
        std::fs::write(writer.join("a.md"), "# a\n").unwrap();
        git(&writer, &["add", "a.md"]);
        git(&writer, &["commit", "-q", "-m", "first"]);
        git(&writer, &["push", "-q", "-u", "origin", "HEAD"]);

        git(&base, &["clone", "-q", remote.to_str().unwrap(), reader.to_str().unwrap()]);
        std::fs::write(writer.join("b.md"), "# b\n").unwrap();
        git(&writer, &["add", "b.md"]);
        git(&writer, &["commit", "-q", "-m", "second"]);
        git(&writer, &["push", "-q"]);

        let mut fetch_lines: Vec<String> = Vec::new();
        let fetch = run_git_streaming(&reader, &["fetch", "--progress"], &mut |l: &str| {
            fetch_lines.push(l.to_string())
        })
        .expect("fetch 应能运行");
        assert!(fetch.ok, "fetch 失败：{}", fetch.stderr);
        assert!(!fetch_lines.is_empty(), "fetch 应逐行输出进度");

        let merge = run_git_streaming(&reader, &["merge", "--ff-only", "@{u}"], &mut |_: &str| {})
            .expect("merge 应能运行");
        assert!(merge.ok, "merge 失败：{}", merge.stderr);
        assert!(reader.join("b.md").exists(), "快进后应包含远端的新文件");

        let again = run_git_streaming(&reader, &["merge", "--ff-only", "@{u}"], &mut |_: &str| {})
            .expect("再次 merge 应能运行");
        assert!(again.stdout.contains("Already up to date"), "应报告已是最新：{}", again.stdout);

        let _ = std::fs::remove_dir_all(&base);
    }
}

#[tauri::command]
pub fn git_status(roots: State<'_, Roots>, root_id: String) -> Result<GitStatus, AppError> {
    let dir = resolve_dir(&roots, &root_id)?;
    if !dir.join(".git").exists() {
        return Ok(GitStatus {
            is_repo: false,
            branch: None,
            has_remote: false,
            has_upstream: false,
            ahead: 0,
            changed: Vec::new(),
        });
    }
    let head = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let branch = if head.ok {
        let b = head.stdout.trim().to_string();
        if b.is_empty() || b == "HEAD" { None } else { Some(b) }
    } else {
        None
    };
    let has_remote = first_remote(&dir)?.is_some();
    let counts = run_git(&dir, &["rev-list", "--left-right", "--count", "@{u}...HEAD"])?;
    let (has_upstream, ahead) = if counts.ok {
        let ahead = counts
            .stdout
            .split_whitespace()
            .nth(1)
            .and_then(|n| n.parse::<u32>().ok())
            .unwrap_or(0);
        (true, ahead)
    } else {
        (false, 0)
    };
    let st = run_git(&dir, &["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
    let changed = if st.ok { parse_porcelain_z(&st.stdout) } else { Vec::new() };
    Ok(GitStatus {
        is_repo: true,
        branch,
        has_remote,
        has_upstream,
        ahead,
        changed,
    })
}

/// 拉取的后台实现：先 `fetch`，再 `merge --ff-only @{u}`。
/// 只允许快进，不会产生合并提交，也不会自动覆盖本地改动。
fn pull_blocking(app: &AppHandle, dir: &Path) -> Result<GitResult, AppError> {
    let p = Progress { app, op: "pull" };

    // 没有上游分支时，fetch 之后也无法快进，提前给出提示
    let has_upstream = run_git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])?.ok;
    if !has_upstream {
        return Ok(failed(
            "当前分支没有设置上游分支，请先在终端执行一次 git push -u。".into(),
            0,
        ));
    }

    p.emit("fetch", "running", "");
    let fetch = run_git_streaming(dir, &["fetch", "--progress"], &mut |line: &str| {
        p.emit("fetch", "log", line)
    })?;
    if !fetch.ok {
        let msg = explain(&format!("{}\n{}", fetch.stdout, fetch.stderr));
        p.emit("fetch", "error", &msg);
        return Ok(failed(msg, 0));
    }
    p.emit("fetch", "done", "");

    p.emit("merge", "running", "");
    let merge = run_git_streaming(dir, &["merge", "--ff-only", "@{u}"], &mut |line: &str| {
        p.emit("merge", "log", line)
    })?;
    if !merge.ok {
        let msg = explain(&format!("{}\n{}", merge.stdout, merge.stderr));
        p.emit("merge", "error", &msg);
        return Ok(failed(msg, 0));
    }
    p.emit("merge", "done", "");

    let text = format!("{}{}", merge.stdout, merge.stderr);
    let up_to_date = text.contains("Already up to date") || text.contains("Already up-to-date");
    Ok(GitResult {
        status: "ok".into(),
        message: if up_to_date { "已是最新".into() } else { "已拉取远端更新".into() },
        committed: 0,
    })
}

/// 推送的后台实现：暂存 → 提交（有改动时）→ 推送。
fn push_blocking(app: &AppHandle, dir: &Path, paths: &[String], message: &str) -> Result<GitResult, AppError> {
    let p = Progress { app, op: "push" };

    // 先确认有远端，避免本地已经生成提交之后才因为没有远端而失败
    let remote = match first_remote(dir)? {
        Some(r) => r,
        None => {
            return Ok(failed("没有配置远端仓库，请先执行 git remote add。".into(), 0));
        }
    };
    let mut committed = 0usize;

    if !paths.is_empty() {
        p.emit("add", "running", "");
        let mut add_args: Vec<&str> = vec!["add", "-A", "--"];
        add_args.extend(paths.iter().map(|s| s.as_str()));
        let add = run_git(dir, &add_args)?;
        if !add.ok {
            let msg = explain(&format!("{}\n{}", add.stdout, add.stderr));
            p.emit("add", "error", &msg);
            return Ok(failed(msg, 0));
        }
        p.emit("add", "done", "");

        let mut diff_args: Vec<&str> = vec!["diff", "--cached", "--name-only", "--"];
        diff_args.extend(paths.iter().map(|s| s.as_str()));
        let staged = run_git(dir, &diff_args)?;
        let staged_count = staged.stdout.lines().filter(|l| !l.trim().is_empty()).count();

        if staged_count > 0 {
            p.emit("commit", "running", "");
            let msg = message.trim();
            let msg = if msg.is_empty() { "oneType: 更新文档" } else { msg };
            let mut commit_args: Vec<&str> = vec!["commit", "-m", msg, "--"];
            commit_args.extend(paths.iter().map(|s| s.as_str()));
            let commit = run_git(dir, &commit_args)?;
            if !commit.ok {
                let text = explain(&format!("{}\n{}", commit.stdout, commit.stderr));
                p.emit("commit", "error", &text);
                return Ok(failed(text, 0));
            }
            p.emit("commit", "done", "");
            committed = staged_count;
        }
    }

    // 没有上游时第一次推送要建立上游关系
    let has_upstream = run_git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])?.ok;
    let push_args: Vec<&str> = if has_upstream {
        vec!["push", "--progress"]
    } else {
        vec!["push", "--progress", "-u", remote.as_str(), "HEAD"]
    };

    p.emit("push", "running", "");
    let push = run_git_streaming(dir, &push_args, &mut |line: &str| p.emit("push", "log", line))?;

    if !push.ok {
        let text = format!("{}\n{}", push.stdout, push.stderr);
        let rejected = text.contains("rejected") || text.contains("non-fast-forward") || text.contains("fetch first");
        let msg = if rejected {
            "远端有新的提交，本次推送已被拒绝。请先拉取更新，再重新推送。".to_string()
        } else {
            explain(&text)
        };
        p.emit("push", "error", &msg);
        return Ok(GitResult {
            status: if rejected { "rejected".into() } else { "error".into() },
            message: msg,
            committed,
        });
    }
    p.emit("push", "done", "");

    let up_to_date = push.stderr.contains("Everything up-to-date") || push.stdout.contains("Everything up-to-date");
    if committed == 0 && up_to_date {
        return Ok(GitResult {
            status: "noop".into(),
            message: "没有需要推送的改动".into(),
            committed: 0,
        });
    }
    Ok(GitResult {
        status: "ok".into(),
        message: if committed > 0 {
            format!("已提交并推送 {} 篇文档", committed)
        } else {
            "已推送到远端".into()
        },
        committed,
    })
}

/// 拉取：异步命令，git 在后台线程执行，过程通过 `git://progress` 事件发送给前端。
#[tauri::command]
pub async fn git_pull(app: AppHandle, roots: State<'_, Roots>, root_id: String) -> Result<GitResult, AppError> {
    let dir = resolve_dir(&roots, &root_id)?;
    ensure_repo(&dir)?;
    tauri::async_runtime::spawn_blocking(move || pull_blocking(&app, &dir))
        .await
        .map_err(|e| AppError::new("GIT_FAILED", format!("拉取过程异常中断：{}", e)))?
}

/// 推送：只提交给定的 Markdown 文件为一个新提交，然后推送当前分支。
/// 远端有新提交时 push 会被拒绝，返回 rejected，本地提交保留，需要先拉取再重试。
/// 异步命令，过程通过 `git://progress` 事件发送给前端。
#[tauri::command]
pub async fn git_push(
    app: AppHandle,
    roots: State<'_, Roots>,
    root_id: String,
    paths: Vec<String>,
    message: String,
) -> Result<GitResult, AppError> {
    let dir = resolve_dir(&roots, &root_id)?;
    ensure_repo(&dir)?;
    let paths = checked_md_paths(&roots, &root_id, &paths)?;
    tauri::async_runtime::spawn_blocking(move || push_blocking(&app, &dir, &paths, &message))
        .await
        .map_err(|e| AppError::new("GIT_FAILED", format!("推送过程异常中断：{}", e)))?
}
