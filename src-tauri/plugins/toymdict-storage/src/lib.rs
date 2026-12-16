//! ToyMDict Android 存储权限插件。
//!
//! 该插件不向 WebView 暴露 Tauri 命令（命令由主程序 main.rs 包装），
//! 只负责把 Kotlin 侧的「所有文件访问权限」能力桥接给 Rust：
//!   - status(): 查询是否已获得 MANAGE_EXTERNAL_STORAGE；
//!   - request_all_files_access(): 跳转到系统「所有文件访问权限」设置页。
//!
//! 非 Android 平台提供同签名桩实现，保证桌面 `cargo check` 也能通过。

use tauri::{
    Manager, Runtime,
    plugin::{Builder as PluginBuilder, TauriPlugin},
};

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
pub use android::{Storage, StorageStatus};

#[cfg(not(target_os = "android"))]
mod stub;
#[cfg(not(target_os = "android"))]
pub use stub::{Storage, StorageStatus};

/// 通过任意 Manager（AppHandle / App / Window）访问插件能力。
pub trait StorageExt<R: Runtime> {
    fn storage(&self) -> &Storage<R>;
}

impl<R: Runtime, T: Manager<R>> StorageExt<R> for T {
    fn storage(&self) -> &Storage<R> {
        self.try_state::<Storage<R>>()
            .expect("toymdict-storage 插件尚未初始化")
            .inner()
    }
}

/// 初始化插件。主程序在 tauri::Builder 上 `.plugin(...)` 注册。
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("toymdict-storage")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let storage = android::init(app, api);
                app.manage(storage);
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(Storage::<R>::default());
            }
            Ok(())
        })
        .build()
}
