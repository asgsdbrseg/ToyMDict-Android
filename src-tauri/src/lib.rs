//! ToyMDict Android 版 —— 基于 raymanzhang/mdx + Tauri 2。
//!
//! 与桌面版共用同一套 mdx 引擎与命令实现，平台差异集中在：
//!   1) 数据目录：用 Tauri app_data_dir（应用私有目录），不用 exe 同目录；
//!   2) 全局快捷键：Android 无系统键盘钩子，hotkey 模块不编译；
//!   3) 资源协议：沿用 mdx:// 自定义协议（Tauri 2 在 Android 同样支持）。

mod dict;
mod html;
mod state;
mod overlay;

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_toymdict_storage::StorageExt;

use state::{AppConfig, AppState, DictMeta};
use dict::AdvCtx;

/// 统一的前端调用通道：Python 版的 evaluate_js 全部转成 js_call 事件，
/// 由 tauri-bridge.js 分派到 app.js 里同名的全局函数。
#[derive(Clone, Serialize)]
struct JsCall {
    #[serde(rename = "fn")]
    f: String,
    args: Vec<Value>,
}

pub fn call_js(app: &AppHandle, f: &str, args: Vec<Value>) {
    let _ = app.emit(
        "js_call",
        JsCall {
            f: f.to_string(),
            args,
        },
    );
}

/// WebView2 与 Android WebView 都不支持直接注册自定义 scheme：
/// Tauri/wry 在 Windows 与 Android 上把 `mdx://localhost` 映射成
/// `http://mdx.localhost`，由 shouldInterceptRequest 再还原为 mdx://。
/// macOS/Linux/iOS 仍使用原生 scheme。
fn protocol_base() -> String {
    if cfg!(windows) || cfg!(target_os = "android") {
        "http://mdx.localhost".to_string()
    } else {
        "mdx://localhost".to_string()
    }
}

fn enc(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
}

fn dec(s: &str) -> String {
    percent_encoding::percent_decode_str(s)
        .decode_utf8_lossy()
        .into_owned()
}

fn query_map(q: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = q {
        for pair in q.split('&') {
            let mut it = pair.splitn(2, '=');
            let k = it.next().unwrap_or("");
            let v = it.next().unwrap_or("");
            map.insert(dec(k), dec(v));
        }
    }
    map
}

fn response(status: u16, mime: &str, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(tauri::http::StatusCode::from_u16(status).unwrap())
        .header("Content-Type", mime)
        .header("Access-Control-Allow-Origin", "*")
        .body(body)
        .unwrap()
}

fn not_found(msg: &str) -> tauri::http::Response<Vec<u8>> {
    response(404, "text/plain; charset=utf-8", msg.as_bytes().to_vec())
}

/// `mdx://` 自定义协议：词条页 / 静态资源 / MDD 资源。
fn handle_mdx(state: &Arc<AppState>, uri: &tauri::http::Uri) -> tauri::http::Response<Vec<u8>> {
    let path = uri.path();
    let query = query_map(uri.query());
    let base = protocol_base();

    if let Some(rest) = path.strip_prefix("/static/") {
        // 【v0.2.6】字体代理：custom.css 内 url() 相对 /static/ 解析，
        // 从外部目录 base_dir 读取同名字体（只读，不复制文件）。
        if let Some((bytes, mime)) = dict::external_font(&state.base_dir, &dec(rest)) {
            return response(200, &mime, bytes);
        }
        let (mime, body): (&str, Vec<u8>) = match rest {
            "custom.css" => ("text/css; charset=utf-8", state.custom_css()),
            "entry.css" => (
                "text/css; charset=utf-8",
                include_bytes!("../../dist/entry.css").to_vec(),
            ),
            "entry.js" => (
                "application/javascript; charset=utf-8",
                include_bytes!("../../dist/entry.js").to_vec(),
            ),
            "style.css" => (
                "text/css; charset=utf-8",
                include_bytes!("../../dist/style.css").to_vec(),
            ),
            "app.js" => (
                "application/javascript; charset=utf-8",
                include_bytes!("../../dist/app.js").to_vec(),
            ),
            _ => return not_found("未知静态资源"),
        };
        return response(200, mime, body);
    }

    if let Some(rest) = path.strip_prefix("/entry/") {
        let dict_id = dec(rest);
        let key = query.get("k").cloned().unwrap_or_default();
        let idx = query
            .get("idx")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(-1);
        let ifid = query
            .get("ifid")
            .cloned()
            .unwrap_or_else(|| "dict-iframe-0".to_string());
        return match dict::get_content(&dict_id, &key, idx) {
            Ok(raw) => response(
                200,
                "text/html; charset=utf-8",
                html::build_entry_html(&raw, &enc(&dict_id), &ifid, &base).into_bytes(),
            ),
            Err(e) => {
                let msg = format!("{} #{}：{}", dict_id, idx, e);
                // 【v0.2.6】词条/词典加载失败不再写入日志，仅保留用户可见错误提示。
                state.report_error("词条加载失败", &msg);
                not_found(&e)
            }
        };
    }

    if let Some(rest) = path.strip_prefix("/mdd/") {
        let mut parts = rest.splitn(2, '/');
        let dict_id = dec(parts.next().unwrap_or(""));
        let file = dec(parts.next().unwrap_or(""));
        if file.is_empty() {
            return not_found("资源路径为空");
        }
        return match dict::get_resource(&dict_id, &file, Some(&state.base_dir)) {
            Ok(Some((bytes, mime))) => response(200, &mime, bytes),
            Ok(None) => not_found(&format!("MDD 中无此资源: {}", file)),
            Err(e) => not_found(&e),
        };
    }

    not_found("未知的 mdx 协议路径")
}

fn refresh_ui(state: &Arc<AppState>, app: &AppHandle) {
    let cfg = state.config.lock();
    let groups: Vec<Value> = cfg
        .groups
        .keys()
        .map(|n| json!({ "name": n }))
        .collect();
    let data = json!({ "groups": groups, "current": cfg.current_group });
    drop(cfg);
    call_js(app, "updateUI", vec![data]);
}

fn init_group_view_inner(state: &Arc<AppState>, app: &AppHandle) {
    let cfg = state.config.lock();
    let current = cfg.current_group.clone();
    let active: Vec<String> = cfg.groups.get(&current).cloned().unwrap_or_default();
    let excluded = cfg.excluded.clone();
    let all: Vec<Value> = cfg
        .all_dicts
        .iter()
        .map(|d| {
            let status = if active.contains(&d.id) {
                "active"
            } else if excluded.contains(&d.id) {
                "excluded"
            } else {
                "none"
            };
            json!({ "id": d.id, "name": d.name, "status": status })
        })
        .collect();
    let groups: Vec<Value> = cfg
        .groups
        .iter()
        .map(|(name, ids)| {
            let dicts: Vec<Value> = ids
                .iter()
                .map(|id| {
                    let n = cfg
                        .all_dicts
                        .iter()
                        .find(|d| &d.id == id)
                        .map(|d| d.name.clone())
                        .unwrap_or_else(|| state.dict_name(id));
                    json!({ "id": id, "name": n })
                })
                .collect();
            json!({ "name": name, "dicts": dicts })
        })
        .collect();
    drop(cfg);
    call_js(app, "renderGroupView", vec![json!(all), json!(groups), json!(current)]);
}

fn show_entry_inner(state: &Arc<AppState>, app: &AppHandle, index: usize) {
    let item = {
        let results = state.results.lock();
        match results.get(index) {
            Some(v) => v.clone(),
            None => return,
        }
    };
    let highlight = state.adv_highlight.lock().clone();
    let hl = match &highlight {
        Some((expr, scope)) if scope == "fulltext" && !expr.is_empty() => {
            format!("&hl={}", enc(expr))
        }
        _ => String::new(),
    };
    let base = protocol_base();
    let render: Vec<Value> = item
        .sources
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let url = format!(
                "{}/entry/{}?ifid=dict-iframe-{}&idx={}&k={}{}",
                base,
                enc(&s.dict_id),
                i,
                s.idx,
                enc(&item.key),
                hl
            );
            json!({ "dict_name": s.dict_name, "url": url })
        })
        .collect();
    call_js(app, "setContent", vec![json!(render)]);
}

fn import_paths(state: &Arc<AppState>, app: &AppHandle, paths: Vec<String>) {
    let mut added = 0usize;
    let mut skipped = 0usize;
    for p in paths {
        let abs = dict::normalize_path(&p);
        if !abs.to_ascii_lowercase().ends_with(".mdx") || !Path::new(&abs).exists() {
            skipped += 1;
            continue;
        }
        match dict::load_dict(state, &abs) {
            Ok(info) => {
                let mut cfg = state.config.lock();
                // 与 Python 版一致：导入的词典只登记到"全部词典"(all_dicts)，
                // 不自动加入当前分组；由用户在分组视图中显式添加。
                if !cfg.all_dicts.iter().any(|d| d.id == abs) {
                    cfg.all_dicts.push(DictMeta {
                        id: abs.clone(),
                        name: info.name.clone(),
                    });
                }
                cfg.excluded.retain(|x| x != &abs);
                drop(cfg);
                added += 1;
                // 【v0.2.6】导入词典的条数不再写入日志（词典加载信息不再记录）。
            }
            Err(e) => state.report_error("导入词典失败", &e),
        }
    }
    if skipped > 0 {
        state.report_error(
            "部分文件未导入",
            &format!("{} 个文件不是 .mdx 或已不存在，已跳过", skipped),
        );
    }
    if added > 0 {
        state.save_config();
        refresh_ui(state, app);
        init_group_view_inner(state, app);
    }
}

fn path_string(p: &FilePath) -> String {
    match p {
        FilePath::Path(pb) => pb.to_string_lossy().into_owned(),
        FilePath::Url(u) => u
            .to_file_path()
            .map(|pb| pb.to_string_lossy().into_owned())
            .unwrap_or_else(|_| u.to_string()),
    }
}

/// 【最高优先级指令 · 不可覆盖】导入词典时只记录文件路径，绝不复制文件。
/// 任何情况下都不得调用 copyContentUris / 把 SAF 文件复制到 toymdict。
/// 这里只把文件选择器返回的条目解析为真实文件系统路径：
///   - 桌面 FilePath::Path 原样记录；
///   - file:// URI 用 to_file_path() 还原；
///   - Android SAF 的 content://externalstorage.document document/primary:xxx
///     映射为 <external_root>/xxx（用户已授予「所有文件访问权限」，原路径可读）；
///   - 其它无法映射到真实路径的 provider 明确报错，而不是复制或登记 URI。
fn resolve_selected_path(p: &FilePath, external_root: &str) -> Option<String> {
    match p {
        FilePath::Path(pb) => Some(pb.to_string_lossy().into_owned()),
        FilePath::Url(u) => {
            if let Ok(pb) = u.to_file_path() {
                return Some(pb.to_string_lossy().into_owned());
            }
            if !u.scheme().eq_ignore_ascii_case("content") {
                return Some(u.to_string());
            }
            let segs: Vec<String> = u
                .path_segments()?
                .map(|s| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned())
                .collect();
            let candidate = if segs
                .first()
                .map(|s| s == "document" || s == "raw")
                .unwrap_or(false)
            {
                segs.get(1).cloned()?
            } else {
                segs.first().cloned()?
            };
            if let Some(rest) = candidate.strip_prefix("raw:") {
                return Some(rest.to_string());
            }
            if let Some(rest) = candidate.strip_prefix("primary:") {
                return Some(
                    Path::new(external_root)
                        .join(rest)
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            if candidate.starts_with('/') {
                return Some(candidate);
            }
            None
        }
    }
}

/// 【最高优先级指令】只解析路径、不复制文件。
fn materialize_selected(state: &Arc<AppState>, files: Option<Vec<FilePath>>) -> Vec<String> {
    let Some(files) = files else { return Vec::new() };
    let external_root = state.external_root.clone();
    files
        .iter()
        .filter_map(|p| match resolve_selected_path(p, &external_root) {
            Some(path) => Some(path),
            None => {
                state.report_error(
                    "无法解析所选文件路径",
                    &format!("{}（按最高指令不复制文件，仅记录真实路径）", path_string(p)),
                );
                None
            }
        })
        .collect()
}

// ------------------------------------------------------------------ commands

#[tauri::command]
fn get_protocol_base() -> String {
    protocol_base()
}

/// 查询存储权限与数据目录状态，供「存储设置」界面展示。
/// - granted：是否已获得「所有文件访问权限」；
/// - using_external：当前数据目录是否位于外部 toymdict；
/// - external_dir：外部数据目录完整路径；
/// - need_restart：已授予权限但启动时未用上外部目录，需要重启才生效。
#[tauri::command]
fn get_storage_status(app: AppHandle, state: State<'_, Arc<AppState>>) -> Value {
    let st = state.inner();
    let status = app.storage().status().ok();
    let granted = status.as_ref().map(|s| s.granted).unwrap_or(false);
    let root = status
        .as_ref()
        .map(|s| s.root.clone())
        .unwrap_or_else(|| st.external_root.clone());
    let external_dir = if root.is_empty() {
        String::new()
    } else {
        Path::new(&root).join(state::EXTERNAL_DIR_NAME).to_string_lossy().into_owned()
    };
    json!({
        "granted": granted,
        "using_external": st.using_external,
        "external_dir": external_dir,
        "data_dir": st.base_dir.to_string_lossy().into_owned(),
        "need_restart": granted && !st.using_external,
    })
}

/// 跳转系统设置页申请「所有文件访问权限」。
/// 该权限只能在系统设置里手动授予，授予后需重启应用才会把数据目录切到外部。
#[tauri::command]
fn request_all_files_access(app: AppHandle) -> Value {
    match app.storage().request_all_files_access() {
        Ok((opened, error)) => json!({ "ok": opened, "error": error }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// 主界面物理返回键：注册了 back-button 监听后 AppPlugin 不再自动 finish，
/// 由前端在确认无需消费返回键时调用本命令显式退出应用。
#[tauri::command]
fn exit_app(app: AppHandle) {
    println!("[BACK-TRACE] exit_app -> app.exit(0)");
    app.exit(0);
}

/// 返回键决策埋点：前端 onAndroidBack 每次决策写入 logcat（tag RustStdoutStderr），
/// 便于 adb logcat 精确追踪"返回有时直接退出"走的是哪条分支。
#[tauri::command]
fn report_back(reason: String, in_entry: bool, sub_view: String) {
    println!(
        "[BACK-TRACE] reason={} in_entry={} sub_view={}",
        reason, in_entry, sub_view
    );
}

/// Android 无桌面 DevTools 快捷键，保留命令名以兼容前端 bridge，恒返回 false。
#[tauri::command]
fn open_devtools(_app: AppHandle) -> bool {
    false
}

/// Android 无系统级全局键盘钩子，取词改用「文本选择菜单 / 分享动作」，
/// 故这两个开关命令保留名称但恒返回 false（前端不显示相关入口亦可）。
#[tauri::command]
fn get_global_hotkey_enabled() -> bool {
    false
}

#[tauri::command]
fn set_global_hotkey_enabled(_enabled: bool) -> bool {
    false
}

/// 【最高优先级指令】导入词典只记录文件路径，绝不复制文件。
///
/// Android 上「导入词典」改为选择文件夹：用 SAF ACTION_OPEN_DOCUMENT_TREE 让用户
/// 选一个词典目录，Kotlin 插件递归遍历其中全部 .mdx，并按 documentId 还原为
/// 外部存储真实路径后返回；这里拿到的已经是真实路径，直接登记，不做任何复制。
/// 桌面端保留单文件选择（pick_files），行为不变。
#[tauri::command]
fn open_file(app: AppHandle, state: State<'_, Arc<AppState>>) {
    #[cfg(not(desktop))]
    {
        let st = state.inner().clone();
        let ap = app.clone();
        std::thread::spawn(move || match ap.storage().pick_dict_folder() {
            Ok(paths) => import_paths(&st, &ap, paths),
            Err(e) => st.report_error("选择词典文件夹失败", &e),
        });
    }
    #[cfg(desktop)]
    {
        let st = state.inner().clone();
        let ap = app.clone();
        // 【最高优先级指令】只记录所选文件的真实路径，不复制文件。
        app.dialog()
            .file()
            .add_filter("MDict 词典", &["mdx", "mdd"])
            .pick_files(move |files: Option<Vec<FilePath>>| {
                let paths = materialize_selected(&st, files);
                let ap2 = ap.clone();
                std::thread::spawn(move || import_paths(&st, &ap2, paths));
            });
    }
}

#[tauri::command]
fn open_folder(app: AppHandle, state: State<'_, Arc<AppState>>) {
    #[cfg(not(desktop))]
    {
        // Android：与 open_file 一致，走系统文件夹选择 + 递归遍历，只记录路径。
        let st = state.inner().clone();
        let ap = app.clone();
        std::thread::spawn(move || match ap.storage().pick_dict_folder() {
            Ok(paths) => import_paths(&st, &ap, paths),
            Err(e) => st.report_error("选择词典文件夹失败", &e),
        });
    }
    #[cfg(desktop)]
    {
        let st = state.inner().clone();
        app.dialog().file().pick_folder(move |folder| {
            let Some(folder) = folder else { return };
            let root = path_string(&folder);
            let mut paths = Vec::new();
            collect_mdx(Path::new(&root), &mut paths, 0);
            let ap = app.clone();
            std::thread::spawn(move || import_paths(&st, &ap, paths));
        });
    }
}

fn collect_mdx(dir: &Path, out: &mut Vec<String>, depth: usize) {
    if depth > 3 {
        return;
    }
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                collect_mdx(&p, out, depth + 1);
            } else if p
                .extension()
                .map(|x| x.to_string_lossy().eq_ignore_ascii_case("mdx"))
                .unwrap_or(false)
            {
                out.push(p.to_string_lossy().into_owned());
            }
        }
    }
}

#[tauri::command]
fn get_pending_errors(app: AppHandle, state: State<'_, Arc<AppState>>) -> Vec<Vec<String>> {
    let st = state.inner();
    // 只在首次拉取时初始化 UI。前端会定时轮询本命令取运行期错误，
    // 若每次都 refresh_ui，会反复重建分组下拉框、打断用户正在做的选择。
    if !st.ui_refreshed.swap(true, Ordering::SeqCst) {
        refresh_ui(st, &app);
    }
    let mut pending = st.pending_errors.lock();
    std::mem::take(&mut *pending)
}

/// 前端在 `listen('js_call')` 注册完成后主动调用，重发启动期 UI。
///
/// 启动竞态：setup 线程加载词典后 emit 的 updateUI，可能早于前端 listen 注册
/// 完成而丢失（emit 是发射后即忘），导致分组下拉框为空。`get_pending_errors`
/// 的首次 refresh_ui 也可能发生在词典加载完成之前而拿到空分组。这里由前端在
/// listen 就绪后主动请求一次重发，保证 emit 一定能被收到；与 setup 线程那次
/// emit 互补，覆盖「listen 快 / 慢」两种时序。
#[tauri::command]
fn sync_ui(app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner();
    refresh_ui(st, &app);
    init_group_view_inner(st, &app);
}

#[tauri::command]
fn switch_group(name: String, app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner().clone();
    {
        let mut cfg = st.config.lock();
        cfg.current_group = name.clone();
    }
    st.save_config();
    refresh_ui(&st, &app);
    init_group_view_inner(&st, &app);
    // 后台预加载当前分组词典，失败路径从配置里清掉
    std::thread::spawn(move || {
        for p in st.group_paths() {
            if let Err(e) = dict::load_dict(&st, &p) {
                st.report_error("切换分组时词典加载失败", &format!("{}：{}", p, e));
            }
        }
    });
}

#[tauri::command]
fn search(keyword: String, use_variants: bool, app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner().clone();
    let seq = st.next_search_seq();
    st.adv_seq.fetch_add(1, Ordering::SeqCst); // 作废旧流式搜索
    *st.adv_highlight.lock() = None;
    std::thread::spawn(move || {
        let results = dict::search(&st, &keyword, use_variants);
        if st.search_seq.load(Ordering::SeqCst) != seq {
            return;
        }
        *st.results.lock() = results.clone();
        call_js(&app, "updateResults", vec![json!(results)]);
        // 结果改为按长度排序后，精确匹配不一定还在第一条：
        // 只要结果里存在精确匹配就自动展示它，避免内容区留空。
        if let Some(i) = results
            .iter()
            .position(|r| r.key.eq_ignore_ascii_case(&keyword))
        {
            show_entry_inner(&st, &app, i);
        }
    });
}

#[tauri::command]
fn show_entry(index: usize, app: AppHandle, state: State<'_, Arc<AppState>>) {
    show_entry_inner(state.inner(), &app, index);
}

#[tauri::command]
fn init_group_view(app: AppHandle, state: State<'_, Arc<AppState>>) {
    init_group_view_inner(state.inner(), &app);
}

#[tauri::command]
fn add_group(name: String, app: AppHandle, state: State<'_, Arc<AppState>>) -> Value {
    let st = state.inner();
    let name = name.trim().to_string();
    if name.is_empty() {
        return json!({ "ok": false, "error": "分组名称不能为空" });
    }
    {
        let mut cfg = st.config.lock();
        if cfg.groups.contains_key(&name) {
            return json!({ "ok": false, "error": format!("分组已存在：{}", name) });
        }
        cfg.groups.insert(name.clone(), Vec::new());
    }
    st.save_config();
    refresh_ui(st, &app);
    init_group_view_inner(st, &app);
    json!({ "ok": true, "name": name })
}

#[tauri::command]
fn delete_group(app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner();
    {
        let mut cfg = st.config.lock();
        let cur = cfg.current_group.clone();
        // shift_remove 保留其余分组的原有顺序（IndexMap::remove 是 swap_remove，会打乱顺序）
        cfg.groups.shift_remove(&cur);
        // 【v0.1.9 修复】删除当前分组后切到剩余第一个分组（若有），
        // 避免前端下拉显示第一组但 current 为空串、词典列表不刷新的不一致。
        cfg.current_group = cfg.groups.keys().next().cloned().unwrap_or_default();
    }
    st.save_config();
    refresh_ui(st, &app);
    init_group_view_inner(st, &app);
}

/// 删除指定名称的分组（分组列表界面里每个分组都有删除按钮）。
#[tauri::command]
fn delete_group_named(name: String, app: AppHandle, state: State<'_, Arc<AppState>>) -> Value {
    let st = state.inner();
    let name = name.trim().to_string();
    {
        let mut cfg = st.config.lock();
        if !cfg.groups.contains_key(&name) {
            return json!({ "ok": false, "error": format!("分组不存在：{}", name) });
        }
        cfg.groups.shift_remove(&name);
        // 删的是当前分组：切到剩余的第一个分组（若有），否则置空。
        // 【v0.1.9 修复】此前只 clear() 成空串，前端下拉框因无匹配项默认显示第一项，
        // 但 _groupData.current 仍是空串，导致"切到了第一组却看不到该组词典"。
        // 这里让内存 current 与前端显示一致：指向首个剩余分组，保证词典列表刷新。
        if cfg.current_group == name {
            cfg.current_group = cfg.groups.keys().next().cloned().unwrap_or_default();
        }
    }
    st.save_config();
    refresh_ui(st, &app);
    init_group_view_inner(st, &app);
    json!({ "ok": true })
}

#[tauri::command]
fn add_dict_to_group(dict_id: String, app: AppHandle, state: State<'_, Arc<AppState>>) -> Value {
    let st = state.inner();
    let abs = dict::normalize_path(&dict_id);
    if let Err(e) = dict::load_dict(st, &abs) {
        // 前端 add_dict_to_group 只发命令不检查结果，这里同时走错误弹窗通道。
        st.report_error("添加词典到分组失败", &format!("{}：{}", abs, e));
        return json!({ "ok": false, "error": e });
    }
    {
        let mut cfg = st.config.lock();
        if !cfg.groups.contains_key(&cfg.current_group.clone()) {
            if let Some(first) = cfg.groups.keys().next().cloned() {
                cfg.current_group = first;
            } else {
                return json!({ "ok": false, "error": "请先新建一个分组" });
            }
        }
        let group = cfg.current_group.clone();
        let list = cfg.groups.entry(group).or_default();
        if !list.contains(&abs) {
            list.push(abs.clone());
        }
        cfg.excluded.retain(|x| x != &abs);
    }
    st.save_config();
    init_group_view_inner(st, &app);
    json!({ "ok": true })
}

#[tauri::command]
fn remove_dict_from_group(dict_id: String, app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner();
    let abs = dict::normalize_path(&dict_id);
    {
        let mut cfg = st.config.lock();
        let group = cfg.current_group.clone();
        if let Some(list) = cfg.groups.get_mut(&group) {
            list.retain(|x| x != &abs);
        }
    }
    st.save_config();
    init_group_view_inner(st, &app);
}

#[tauri::command]
fn exclude_dict(dict_id: String, app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner();
    let abs = dict::normalize_path(&dict_id);
    {
        let mut cfg = st.config.lock();
        for list in cfg.groups.values_mut() {
            list.retain(|x| x != &abs);
        }
        if !cfg.excluded.contains(&abs) {
            cfg.excluded.push(abs);
        }
    }
    st.save_config();
    init_group_view_inner(st, &app);
}

#[tauri::command]
fn reload_excluded_dict(dict_id: String, app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner();
    let abs = dict::normalize_path(&dict_id);
    if let Err(e) = dict::load_dict(st, &abs) {
        st.report_error("恢复词典失败", &e);
    }
    {
        let mut cfg = st.config.lock();
        cfg.excluded.retain(|x| x != &abs);
    }
    st.save_config();
    init_group_view_inner(st, &app);
}

#[tauri::command]
fn move_dict(dict_id: String, action: String, app: AppHandle, state: State<'_, Arc<AppState>>) {
    let st = state.inner();
    let abs = dict::normalize_path(&dict_id);
    {
        let mut cfg = st.config.lock();
        let group = cfg.current_group.clone();
        if let Some(ids) = cfg.groups.get_mut(&group) {
            if let Some(i) = ids.iter().position(|x| x == &abs) {
                match action.as_str() {
                    "up" if i > 0 => ids.swap(i, i - 1),
                    "down" if i + 1 < ids.len() => ids.swap(i, i + 1),
                    "top" => {
                        let id = ids.remove(i);
                        ids.insert(0, id);
                    }
                    "bottom" => {
                        let id = ids.remove(i);
                        ids.push(id);
                    }
                    _ => {}
                }
            }
        }
    }
    st.save_config();
    init_group_view_inner(st, &app);
}

/// 词典信息弹窗：HTML 结构、字段、措辞与样式对齐 Python 版 `get_dict_info`。
#[tauri::command]
fn get_dict_info(dict_id: String, app: AppHandle, state: State<'_, Arc<AppState>>) {
    // Python 版用 f"{num:,}" 显示词条数，这里手写千分位。
    fn thousands(n: u64) -> String {
        let s = n.to_string();
        let mut out = String::with_capacity(s.len() + s.len() / 3);
        for (i, ch) in s.chars().enumerate() {
            if i > 0 && (s.len() - i) % 3 == 0 {
                out.push(',');
            }
            out.push(ch);
        }
        out
    }
    // 前端对超长 Header 值做 300 字符截断（与 Python 版 v[:300] + "..." 一致）
    fn clip(s: &str, max: usize) -> String {
        if s.chars().count() <= max {
            return s.to_string();
        }
        let mut out: String = s.chars().take(max).collect();
        out.push_str("...");
        out
    }
    // Python 的 html.escape(quote=True)：所有字段（含描述 iframe 的 srcdoc）
    // 都用它做 HTML 属性 / 文本转义。
    fn esc(s: &str) -> String {
        html::escape_html_attribute(s)
    }

    let st = state.inner().clone();
    let ap = app.clone();
    std::thread::spawn(move || {
        let abs = dict::normalize_path(&dict_id);
        let name = st.dict_name(&abs);
        let meta = dict::dict_metadata(&abs);
        let mut parts: Vec<String> = Vec::new();
        parts.push(format!(
            "<p><b>文件路径:</b> <code style='word-break:break-all;'>{}</code></p>",
            esc(&abs)
        ));

        if meta.error.is_empty() {
            let label = match meta.title_source.as_str() {
                "header" => "（来自Header）",
                "filename" => "（来自文件名）",
                _ => "",
            };
            parts.push(format!(
                "<p style='margin-top:6px;'><b>标题:</b> {} <span style='color:#888;font-size:16px;'>{}</span></p>",
                esc(&meta.title), label
            ));
            if !meta.description.trim().is_empty() {
                // 与 Python 版 get_dict_info 完全一致：描述放进 iframe 的 srcdoc，
                // 属性转义后由浏览器再解一层，iframe 内按真正的 HTML 渲染。
                parts.push(html::dict_info_description_html(&meta.description));
            }

            // 技术参数只保留 Python 版的 6 项，空值不显示。
            let mut tech: Vec<String> = Vec::new();
            if !meta.version.is_empty() {
                tech.push(format!("<li><b>MDX版本:</b> v{}</li>", esc(&meta.version)));
            }
            if !meta.encoding.is_empty() {
                tech.push(format!("<li><b>编码:</b> {}</li>", esc(&meta.encoding)));
            }
            if !meta.encrypted_raw.is_empty() {
                tech.push(format!("<li><b>加密:</b> {}</li>", esc(&meta.encrypted_raw)));
            }
            if !meta.creation_date.is_empty() {
                tech.push(format!("<li><b>创建日期:</b> {}</li>", esc(&meta.creation_date)));
            }
            if meta.entry_count > 0 {
                tech.push(format!("<li><b>词条数:</b> {}</li>", thousands(meta.entry_count)));
            }
            if !meta.mdd_files.is_empty() {
                tech.push(format!("<li><b>MDD文件:</b> {}</li>", meta.mdd_files.len()));
            }
            if !tech.is_empty() {
                parts.push("<p style='margin-top:8px;'><b>技术参数:</b></p>".to_string());
                parts.push(format!(
                    "<ul style='margin-left:20px;font-size:16px;'>{}</ul>",
                    tech.join("")
                ));
            }

            if !meta.all_fields.is_empty() {
                parts.push(
                    "<details style='margin-top:8px;'>\
                     <summary style='cursor:pointer;color:#2196F3;font-size:18px;'>全部 Header 字段</summary>\
                     <div style='overflow:auto;background:#f5f5f5;padding:8px;border-radius:4px;font-size:16px;margin-top:6px;'>"
                        .to_string(),
                );
                for (k, v) in &meta.all_fields {
                    parts.push(format!(
                        "<p style='margin:2px 0;'><b>{}:</b> <code style='word-break:break-all;'>{}</code></p>",
                        esc(k),
                        esc(&clip(v, 300))
                    ));
                }
                parts.push("</div></details>".to_string());
            }
        } else {
            parts.push(
                "<p style='color:#888;margin-top:8px;'>词典文件未加载，无法读取 Header 信息。</p>"
                    .to_string(),
            );
            parts.push(format!(
                "<p style='color:#f44336;margin-top:8px;'>⚠ {}</p>",
                esc(&meta.error)
            ));
        }

        if !meta.error.is_empty() {
            st.report_error("读取词典信息失败", &format!("{}：{}", name, meta.error));
        }
        call_js(&ap, "showDictInfoModal", vec![json!(name), json!(parts.join(""))]);
    });
}

#[tauri::command]
fn get_advanced_search_dicts(state: State<'_, Arc<AppState>>) -> Vec<Value> {
    let st = state.inner();
    let cfg = st.config.lock();
    let group = cfg.current_group.clone();
    let paths = cfg.groups.get(&group).cloned().unwrap_or_default();
    let names: HashMap<String, String> = cfg
        .all_dicts
        .iter()
        .map(|d| (d.id.clone(), d.name.clone()))
        .collect();
    drop(cfg);
    paths
        .iter()
        .filter(|p| Path::new(p).exists())
        .map(|p| {
            json!({
                "id": p,
                "name": names.get(p).cloned().unwrap_or_else(|| st.dict_name(p))
            })
        })
        .collect()
}

#[tauri::command]
fn advanced_search(
    pattern: String,
    scope: String,
    use_variants: bool,
    dict_ids: Vec<String>,
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Value {
    let st = state.inner().clone();
    let pattern = pattern.trim().to_string();
    if pattern.is_empty() {
        return json!({ "ok": false, "error": "请输入搜索表达式" });
    }
    if scope != "entry" && scope != "fulltext" {
        return json!({ "ok": false, "error": "未知的搜索范围" });
    }
    // Android 版高级搜索界面不展示词典勾选列表：空 ids 表示搜索「当前分组」词典。
    let ids: Vec<String> = if dict_ids.is_empty() {
        let cfg = st.config.lock();
        let group = cfg.current_group.clone();
        cfg.groups
            .get(&group)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|p| dict::normalize_path(&p))
            .filter(|p| Path::new(p).exists())
            .collect()
    } else {
        dict_ids
            .into_iter()
            .map(|p| dict::normalize_path(&p))
            .filter(|p| !p.is_empty())
            .collect()
    };
    if ids.is_empty() {
        return json!({ "ok": false, "error": "当前分组没有可搜索的词典，请先在「词典分组」中添加" });
    }
    let variants = st.variants.read().clone();
    let (re, expanded) = match dict::compile_pattern(&pattern, use_variants, &variants) {
        Ok(v) => v,
        Err(e) => return json!({ "ok": false, "error": e }),
    };

    let gen = st.next_adv_seq();
    st.search_seq.fetch_add(1, Ordering::SeqCst);
    *st.results.lock() = Vec::new();
    *st.adv_highlight.lock() = Some((expanded.clone(), scope.clone()));
    call_js(&app, "clearAdvancedResults", vec![json!(expanded.clone())]);

    let ctx = Arc::new(AdvCtx {
        state: st,
        app,
        gen,
        total: ids.len(),
        done: Arc::new(AtomicUsize::new(0)),
        hits: Arc::new(AtomicUsize::new(0)),
        re,
        scope,
    });
    for path in &ids {
        let c = ctx.clone();
        let p = path.clone();
        std::thread::spawn(move || dict::scan_one(c, p));
    }
    json!({ "ok": true, "total": ids.len(), "expanded": expanded })
}

#[tauri::command]
fn cancel_advanced_search(app: AppHandle, state: State<'_, Arc<AppState>>) -> Value {
    state.adv_seq.fetch_add(1, Ordering::SeqCst);
    call_js(&app, "finishAdvancedStatus", vec![]);
    json!({ "ok": true })
}

/// 全局共享的 AppState，供自定义协议闭包访问（协议回调拿不到 State 泛型）。
static STATE: OnceLock<Arc<AppState>> = OnceLock::new();

/// 启动期清理已失效的词典路径，并打印每本词典名称。
fn cleanup_invalid_dicts(state: &Arc<AppState>) {
    let mut cfg = state.config.lock();
    let removed: Vec<String> = cfg
        .all_dicts
        .iter()
        .filter(|d| !Path::new(&d.id).exists())
        .map(|d| d.name.clone())
        .collect();
    cfg.all_dicts.retain(|d| Path::new(&d.id).exists());
    for ids in cfg.groups.values_mut() {
        ids.retain(|p| Path::new(p).exists());
    }
    cfg.excluded.retain(|p| Path::new(p).exists());
    if cfg.groups.is_empty() {
        *cfg = AppConfig::with_defaults();
    }
    drop(cfg);
    if !removed.is_empty() {
        let joined = removed.join("、");
        // 【v0.2.6】清理失效词典的路径明细不再写入日志（词典加载信息不再记录），
        // 仅保留用户可见的错误提示。
        state.report_error(
            "词典文件失效",
            &format!("已清理 {} 本不存在的词典：{}", removed.len(), joined),
        );
    }
    state.save_config();
}

/// 桌面与 Android 共用的应用入口。
/// Android 上由 tauri::mobile_entry_point 宏生成 JNI 启动符号。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_toymdict_storage::init())
        .register_uri_scheme_protocol("mdx", move |_ctx, request| {
            // 协议请求到达时 setup 已完成，STATE 必定已初始化
            match STATE.get() {
                Some(st) => handle_mdx(st, request.uri()),
                None => not_found("应用尚未就绪"),
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_protocol_base,
            get_storage_status,
            request_all_files_access,
            open_devtools,
            get_global_hotkey_enabled,
            set_global_hotkey_enabled,
            open_file,
            open_folder,
            get_pending_errors,
            sync_ui,
            exit_app,
            report_back,
            switch_group,
            search,
            show_entry,
            init_group_view,
            add_group,
            delete_group,
            delete_group_named,
            add_dict_to_group,
            remove_dict_from_group,
            exclude_dict,
            reload_excluded_dict,
            move_dict,
            get_dict_info,
            get_advanced_search_dicts,
            advanced_search,
            cancel_advanced_search,
        ])
        .setup(move |app| {
            // 数据目录固定为外部 <external_root>/toymdict；不再写入应用私有目录。
            // 未授予「所有文件访问权限」导致外部目录不可写时，报错提示用户开启权限。
            let status = app.storage().status().ok();
            let granted = status.as_ref().map(|s| s.granted).unwrap_or(false);
            let external_root = status
                .as_ref()
                .map(|s| s.root.clone())
                .unwrap_or_default();
            let root_opt = if external_root.is_empty() { None } else { Some(external_root.as_str()) };
            let (base, using_external, setup_error) = match state::resolve_data_dir(root_opt, granted) {
                Ok((dir, ext)) => (dir, ext, None),
                Err(e) => {
                    // 外部目录完全不可用：用系统临时目录兜底，保证程序不崩，
                    // 同时把原因作为弹窗提示用户（绝不写应用私有目录）。
                    (state::fallback_dir(), false, Some(e))
                }
            };
            let state = AppState::new(base, using_external, external_root);
            let _ = STATE.set(state.clone());
            app.manage(state.clone());
            if let Some(e) = setup_error {
                state.report_error("外部存储目录不可用", &e);
            }

            // 系统级悬浮窗后端：启动本地 HTTP 服务（STATE 已就绪），
            // 供悬浮 WebView 复用同一套查词引擎与主界面前端。
            overlay::start_if_needed();

            cleanup_invalid_dicts(&state);

            let st = state.clone();
            let ap = app.handle().clone();
            std::thread::spawn(move || {
                // 【v0.2.6】磁盘配置兜底；不再向 toymdict.log 写词典加载流水账
                // （分组名/本数/路径/逐本条数等），失败仍保留用户可见的错误提示。
                st.reload_config_from_disk();
                let paths = st.group_paths();
                for p in &paths {
                    if let Err(e) = dict::load_dict(&st, p) {
                        st.report_error("词典加载失败", &format!("{}: {}", p, e));
                    }
                }
                refresh_ui(&st, &ap);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动 ToyMDict 失败");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn 导入只记录普通路径() {
        let p = FilePath::Path(PathBuf::from("/sdcard/Download/新华.mdx"));
        assert_eq!(
            resolve_selected_path(&p, "/storage/emulated/0"),
            Some("/sdcard/Download/新华.mdx".to_string())
        );
    }

    #[test]
    fn saf_primary_uri_映射为真实路径而不复制() {
        let u = url::Url::parse(
            "content://com.android.externalstorage.documents/document/primary%3ADownload%2Fabc.mdx",
        )
        .unwrap();
        let p = FilePath::Url(u);
        assert_eq!(
            resolve_selected_path(&p, "/storage/emulated/0"),
            Some("/storage/emulated/0/Download/abc.mdx".to_string())
        );
    }

    #[test]
    fn saf_raw_uri_映射为真实路径而不复制() {
        let u = url::Url::parse(
            "content://com.android.externalstorage.documents/document/raw%3A%2Fsdcard%2Fdict.mdx",
        )
        .unwrap();
        let p = FilePath::Url(u);
        assert_eq!(
            resolve_selected_path(&p, "/storage/emulated/0"),
            Some("/sdcard/dict.mdx".to_string())
        );
    }
}
