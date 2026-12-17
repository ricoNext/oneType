pub mod core;
pub mod fs_ops;
pub mod git;
pub mod state_store;

use tauri::Manager;

/// macOS：用内嵌的 icns 显式设置 Dock 图标。
/// `tauri dev` 启动的是裸可执行文件，没有 .app 包，Dock 不会读取 bundle 图标，
/// 因此需要在运行时设置；打包后的 .app 同样生效。
#[cfg(target_os = "macos")]
fn set_macos_dock_icon() {
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let data = NSData::with_bytes(include_bytes!("../icons/icon.icns"));
    let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
        return;
    };
    unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image)) };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(core::Roots::default())
        .manage(core::Watchers::default())
        .invoke_handler(tauri::generate_handler![
            fs_ops::pick_folder,
            fs_ops::pick_folder_from_args,
            fs_ops::list_tree,
            fs_ops::read_file,
            fs_ops::write_file,
            fs_ops::rename,
            fs_ops::move_node,
            fs_ops::create_folder,
            fs_ops::watch_root,
            fs_ops::unwatch_root,
            fs_ops::hash_content,
            fs_ops::encode_base64,
            fs_ops::inspect_root,
            git::git_status,
            git::git_pull,
            git::git_push,
            state_store::load_state,
            state_store::save_state,
            state_store::migrate_legacy,
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            set_macos_dock_icon();

            // 单窗口应用：主窗口标题固定，由前端在打开文档时更新
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running oneType");
}
