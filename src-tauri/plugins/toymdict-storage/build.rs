// 把 android/ 目录注册为 Tauri Android 插件原生代码，
// `cargo tauri android init` 生成工程时会自动合并该目录下的
// AndroidManifest.xml（含 MANAGE_EXTERNAL_STORAGE 权限）与 Kotlin 插件类。
fn main() {
    tauri_plugin::Builder::new(&[])
        .android_path("android")
        .build();
}
