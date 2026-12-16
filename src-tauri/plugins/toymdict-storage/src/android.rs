use serde::{Deserialize, Serialize};
use serde::de::DeserializeOwned;
use tauri::{
    AppHandle, Runtime,
    plugin::{PluginApi, PluginHandle},
};

const PLUGIN_IDENTIFIER: &str = "com.toymdict.storage";

#[derive(Debug, Clone, Deserialize)]
pub struct StorageStatus {
    /// 是否已获得「所有文件访问权限」（Android 11+ 即 MANAGE_EXTERNAL_STORAGE）。
    pub granted: bool,
    /// 外部存储根目录，例如 /storage/emulated/0；后续拼接出 toymdict 文件夹。
    pub root: String,
}

#[derive(Deserialize)]
struct OpenResult {
    opened: bool,
    #[serde(default)]
    error: Option<String>,
}

// 【关键修复 v0.0.5】必须与 Kotlin 的 @InvokeArg 字段名对齐：
// Tauri mobile 的 run_mobile_plugin 用 serde_json 直接序列化，不会自动做
// snake→camel 转换（官方 dialog 插件也显式加 rename_all=camelCase）。
// 此前 dest_dir 序列化为 "dest_dir"，而 Kotlin 侧是 lateinit var destDir，
// 导致 parseArgs 后 destDir 未初始化→copyContentUris 抛异常→导入词典无效果。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyArgs<'a> {
    uris: &'a [String],
    dest_dir: &'a str,
}

#[derive(Deserialize)]
struct CopyResult {
    paths: Vec<String>,
}

/// 选文件夹递归遍历后的结果：只含 .mdx 真实路径（Kotlin 侧已还原，绝不复制文件）。
#[derive(Deserialize)]
struct PickFolderResult {
    paths: Vec<String>,
}

pub struct Storage<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Storage<R> {
    let handle = api
        .register_android_plugin(PLUGIN_IDENTIFIER, "StoragePlugin")
        .unwrap();
    Storage(handle)
}

impl<R: Runtime> Storage<R> {
    /// 查询权限状态与外部存储根目录。
    pub fn status(&self) -> Result<StorageStatus, String> {
        self.0
            .run_mobile_plugin("hasAllFilesAccess", ())
            .map_err(|e| e.to_string())
    }

    /// 跳转系统设置页请求「所有文件访问权限」。
    /// 返回 (是否成功拉起设置页, 错误信息)。
    pub fn request_all_files_access(&self) -> Result<(bool, Option<String>), String> {
        self.0
            .run_mobile_plugin::<OpenResult>("requestAllFilesAccess", ())
            .map(|r| (r.opened, r.error))
            .map_err(|e| e.to_string())
    }

    /// 弹出系统文件夹选择器（ACTION_OPEN_DOCUMENT_TREE），递归遍历其中全部 .mdx，
    /// 返回真实文件路径数组。【最高优先级指令】只记录路径，绝不复制文件。
    pub fn pick_dict_folder(&self) -> Result<Vec<String>, String> {
        let res: PickFolderResult = self
            .0
            .run_mobile_plugin("pickDictFolder", ())
            .map_err(|e| e.to_string())?;
        Ok(res.paths.into_iter().filter(|p| !p.is_empty()).collect())
    }

    /// 把 SAF content:// URI 列表复制到 dest_dir，返回真实文件路径。
    /// 兼容保留；导入流程已不再调用（最高指令：只记录路径不复制）。
    pub fn copy_content_uris(&self, uris: &[String], dest_dir: &str) -> Result<Vec<String>, String> {
        let payload = CopyArgs {
            uris,
            dest_dir,
        };
        let res: CopyResult = self
            .0
            .run_mobile_plugin("copyContentUris", payload)
            .map_err(|e| e.to_string())?;
        // 过滤掉 Kotlin 侧复制失败的空串占位
        Ok(res.paths.into_iter().filter(|p| !p.is_empty()).collect())
    }
}

// 保证序列化 trait 被使用（run_mobile_plugin 需要 Payload: Serialize）。
#[allow(dead_code)]
fn _assert_serialize<T: Serialize>(_t: T) {}
