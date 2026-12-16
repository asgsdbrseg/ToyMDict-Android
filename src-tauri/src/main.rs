//! 桌面/命令行入口：真正的应用逻辑在 lib.rs 的 run()，
//! Android 打包时 Tauri 通过 lib.rs 的 mobile_entry_point 启动。

fn main() {
    toymdict_android::run();
}
