use std::marker::PhantomData;
use tauri::Runtime;

#[derive(Debug, Clone)]
pub struct StorageStatus {
    pub granted: bool,
    pub root: String,
}

/// 非 Android 平台桩：桌面版文件权限由系统直接管理，恒视为已授权。
/// 用 `PhantomData<fn() -> R>` 避免要求 R 本身 Send + Sync。
pub struct Storage<R: Runtime>(PhantomData<fn() -> R>);

impl<R: Runtime> Default for Storage<R> {
    fn default() -> Self {
        Self(PhantomData)
    }
}

impl<R: Runtime> Storage<R> {
    pub fn status(&self) -> Result<StorageStatus, String> {
        Ok(StorageStatus {
            granted: true,
            root: String::new(),
        })
    }

    pub fn request_all_files_access(&self) -> Result<(bool, Option<String>), String> {
        Ok((
            false,
            Some("仅 Android 设备需要申请「所有文件访问权限」".to_string()),
        ))
    }

    /// 桌面桩：桌面端文件夹选择由 open_folder 命令直接处理，这里返回空。
    pub fn pick_dict_folder(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }

    /// 桌面桩：桌面文件选择器直接给出真实路径，无需复制，原样返回。
    pub fn copy_content_uris(&self, uris: &[String], _dest_dir: &str) -> Result<Vec<String>, String> {
        Ok(uris.to_vec())
    }
}
