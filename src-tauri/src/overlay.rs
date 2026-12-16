//! 系统级悬浮窗后端：一个仅绑定 127.0.0.1 的轻量 HTTP 服务。
//!
//! Android 的系统级悬浮窗（TYPE_APPLICATION_OVERLAY）里是一个原生 WebView，
//! 它没有 Tauri 注入的 IPC 通道（window.__TAURI__），因此不能直接用 invoke。
//! 这里用一个本地 HTTP 服务把「查词 / 词条正文 / 资源 / 分组」暴露成 REST，
//! 悬浮 WebView 加载与主界面完全相同的 index.html，由一个 overlay-bridge.js
//! 提供 window.pywebview.api（fetch 到本地服务）。这样悬浮窗界面与主界面一致，
//! 且复用同一套 dict/html 引擎与全局 STATE，无需重复实现查词逻辑。

use std::io::{Read, Write};
use std::net::TcpListener;

/// 悬浮服务固定监听端口（仅本机可达，不对外暴露）。
pub const OVERLAY_PORT: u16 = 18731;

fn now_log() -> String {
    crate::state::format_epoch(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    )
}

/// 启动悬浮 HTTP 服务。幂等：重复调用只启动一次。
pub fn start_if_needed() {
    use std::sync::Once;
    static START: Once = Once::new();
    START.call_once(|| {
        std::thread::spawn(|| {
            let addr = format!("127.0.0.1:{}", OVERLAY_PORT);
            let listener = match TcpListener::bind(&addr) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("[overlay] 绑定 {} 失败：{}", addr, e);
                    return;
                }
            };
            // 【v0.1.6 根因修复】此前是单线程串行：Chromium WebView 并发请求
            // style.css / overlay-bridge.js / app.js 时会预建立多条连接，某条连接
            // 暂时不发数据就会让 s.read() 永久阻塞，后续请求全部排队 → 页面资源
            // 永远到不了 → 悬浮窗空白；关闭再启动因服务线程已卡死继续空白。
            // 改为每个连接一个线程 + 读取超时，彻底消除串行阻塞。
            for stream in listener.incoming() {
                match stream {
                    Ok(mut s) => {
                        std::thread::spawn(move || {
                            use std::time::Duration;
                            let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
                            let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
                            let mut buf = [0u8; 16384];
                            let n = s.read(&mut buf).unwrap_or(0);
                            if n == 0 { return; }
                            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                            let resp = handle_request(&req);
                            let _ = s.write_all(&resp);
                            let _ = s.flush();
                        });
                    }
                    Err(_) => continue,
                }
            }
        });
    });
}

fn url_decode(s: &str) -> String {
    percent_encoding::percent_decode_str(s)
        .decode_utf8_lossy()
        .into_owned()
}

fn parse_request(req: &str) -> (String, String) {
    let first = req.lines().next().unwrap_or("");
    let mut it = first.split_whitespace();
    let _method = it.next().unwrap_or("");
    let target = it.next().unwrap_or("/");
    let mut p = target.splitn(2, '?');
    let path = p.next().unwrap_or("/").to_string();
    let query = p.next().unwrap_or("").to_string();
    (path, query)
}

fn query_get(q: &str, key: &str) -> Option<String> {
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        if it.next() == Some(key) {
            return Some(url_decode(it.next().unwrap_or("")));
        }
    }
    None
}

fn make_response(status: &str, content_type: &str, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 256);
    out.extend_from_slice(
        format!(
            "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            status,
            content_type,
            body.len()
        )
        .as_bytes(),
    );
    out.extend_from_slice(body);
    out
}

fn text_response(status: &str, msg: &str) -> Vec<u8> {
    make_response(status, "text/plain; charset=utf-8", msg.as_bytes())
}

fn json_response(value: &serde_json::Value) -> Vec<u8> {
    make_response(
        "200 OK",
        "application/json; charset=utf-8",
        value.to_string().as_bytes(),
    )
}

/// 【v0.1.7】生成悬浮窗专用「自包含整页」HTML。
/// 一次 HTTP 请求即返回完整可显示的查词结果，完全不依赖 bridge 的多轮 fetch
/// 与 setTimeout 时序——后者是真机上悬浮窗空白的根因（fetch 失败或非 JSON 时
/// updateResults 不被调用，界面停在空态）。
///
/// 【v0.1.9】布局改为复用主界面：直接引用主界面 style.css，顶栏用 topbar/search-box，
/// 词条用 dict-block/details/dict-summary/dict-frame-wrap，空态用 empty-tip。
/// 数据仍由 Rust 一次生成（无 bridge fetch），只是 DOM/CSS 与主界面一致。
/// 词条正文用 <iframe srcdoc> 承载，每个 iframe 内有独立 <base href=/mdd/{dict}/>，
/// 保证图片/CSS 等资源路径正确；entry.js 仍按 frame 内 base 同源加载。
fn whole_page_html(st: &std::sync::Arc<crate::AppState>, keyword: &str) -> String {
    let base = format!("http://127.0.0.1:{}", OVERLAY_PORT_CONST);
    let results = crate::dict::search(st, keyword, true);
    // 顶栏分组下拉显示当前分组名（悬浮查词按当前分组词典检索，与主界面一致）。
    let current_group = {
        let cfg = st.config.lock();
        let g = cfg.current_group.clone();
        if g.is_empty() { "全部词典".to_string() } else { g }
    };

    let mut out = String::new();
    out.push_str("<!DOCTYPE html><html><head><meta charset=\"UTF-8\">");
    out.push_str("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
    // 复用主界面样式：顶栏/搜索框/分组/词条折叠/空态布局与主界面完全一致。
    out.push_str("<link rel=\"stylesheet\" href=\"/static/style.css\">");
    out.push_str("<style>");
    // 只补主界面没有的：search-box 内的「查词」按钮，用主界面 primary 配色。
    out.push_str(".search-box .wp-submit{flex:none;border:0;border-radius:16px;background:var(--primary);color:#fff;font-size:14px;padding:6px 14px;height:32px;cursor:pointer;}");
    out.push_str("</style></head>");
    // in-entry：让顶栏返回按钮显示（与主界面释义态一致）。
    out.push_str("<body class=\"in-entry\">");

    // ===== 主界面结构：screen > topbar + content =====
    out.push_str("<div id=\"mainView\" class=\"screen\">");
    out.push_str("<header class=\"topbar\">");
    // 返回按钮：悬浮窗里即关闭（走 scheme，Kotlin 侧拦截 finish）。
    out.push_str("<button class=\"nav-btn\" aria-label=\"关闭\" onclick=\"window.location.href='toymdict://close-overlay'\"><span class=\"back-label\">‹ 返回</span></button>");
    // 搜索框：原生 form GET /whole?q=…，回车或点「查词」换词，无需 JS fetch。
    out.push_str(&format!(
        "<form id=\"wp-form\" class=\"search-box\" action=\"/whole\" method=\"GET\">\
           <input id=\"wp-q\" type=\"text\" name=\"q\" value=\"{}\" autocomplete=\"off\" placeholder=\"输入关键词查词…\">\
           <button type=\"submit\" class=\"wp-submit\">查词</button>\
         </form>",
        crate::html::escape_html_attribute(keyword)
    ));
    // 分组下拉：显示当前分组，与主界面一致。
    out.push_str(&format!(
        "<div class=\"group-selector\"><select><option>{}</option></select></div>",
        crate::html::escape_html_attribute(&current_group)
    ));
    out.push_str("</header>");

    out.push_str("<main class=\"content\"><section class=\"pane\">");
    if results.is_empty() {
        out.push_str("<div id=\"resultEmpty\" class=\"empty-tip\">没有找到相关词条</div>");
    } else {
        out.push_str("<div id=\"contentArea\" class=\"entry-content\">");
        let mut frame_seq = 0usize;
        for hit in &results {
            for src in &hit.sources {
                let raw = match crate::dict::get_content(&src.dict_id, &hit.key, src.idx) {
                    Ok(r) => r,
                    Err(_) => continue,
                };
                let body = crate::html::rewrite_html_links(&raw);
                let dict_base = format!("{}/mdd/{}/", base, crate::enc(&src.dict_id));
                let frame_id = format!("wp-frame-{}", frame_seq);
                frame_seq += 1;
                // entry.js 需要 <body data-iframe-id> 与 <div id=mdx-content> 才能测高并回传 resize。
                let srcdoc = format!(
                    "<!DOCTYPE html><html><head><meta charset=\"UTF-8\">\
                     <base href=\"{}\">\
                     <link rel=\"stylesheet\" href=\"{}/static/custom.css\">\
                     <link rel=\"stylesheet\" href=\"{}/static/entry.css\">\
                     <style>html,body{{margin:0;padding:8px 12px;background:transparent;color:inherit;font-size:15px;line-height:1.6;}}</style>\
                     </head><body data-iframe-id=\"{}\"><div id=\"mdx-content\">{}</div><script src=\"{}/static/entry.js\"></script></body></html>",
                    dict_base, base, base, frame_id, body, base
                );
                // 主界面 dict-block 折叠样式：第一本默认展开，点词典名折叠/展开。
                out.push_str(&format!(
                    "<details class=\"dict-block\"{}><summary class=\"dict-summary\">{}</summary>\
                     <div class=\"dict-frame-wrap\"><iframe id=\"{}\" sandbox=\"allow-same-origin allow-scripts allow-popups\" srcdoc=\"{}\"></iframe></div></details>",
                    if frame_seq == 1 { " open" } else { "" },
                    crate::html::escape_html_attribute(&src.dict_name),
                    frame_id,
                    crate::html::escape_html_attribute(&srcdoc)
                ));
            }
        }
        out.push_str("</div>");
    }
    out.push_str("</section></main></div>");

    // 图片查看层：entry.js 长按/双击图片会 postMessage {type:'open-image',url}。
    // 轻量全屏层（点一下关闭），交互行为与主界面查看器一致。
    out.push_str("<div id=\"wp-imgov\" style=\"display:none;position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.9);z-index:99;align-items:center;justify-content:center\" onclick=\"this.style.display='none'\"><img id=\"wp-img\" style=\"max-width:100%;max-height:100%\"></div>");

    // iframe 交互：高度自适应 / 超链接换词 / ESC 关闭 / 图片查看。
    out.push_str("<script>");
    out.push_str("window.addEventListener('message',function(e){");
    out.push_str("var d=e&&e.data;if(!d)return;");
    // resize：按 frame id 设置对应 iframe 高度。
    out.push_str("if(d.type==='resize'){var f=document.getElementById(d.id);if(f&&typeof d.height==='number')f.style.height=Math.max(40,d.height)+'px';}");
    // entry-link：词条内 entry:// 超链接 → 填入搜索框并提交 form 换词。
    out.push_str("else if(d.type==='entry-link'&&d.word){var i=document.getElementById('wp-q');if(i){i.value=d.word;document.getElementById('wp-form').submit();}}");
    // esc：图片层开着先关图片层，否则通过 scheme 关闭悬浮窗。
    out.push_str("else if(d.type==='esc'){var ov=document.getElementById('wp-imgov');if(ov&&ov.style.display==='flex'){ov.style.display='none';}else{window.location.href='toymdict://close-overlay';}}");
    // open-image：显示轻量全屏图片层。
    out.push_str("else if(d.type==='open-image'&&d.url){var ov=document.getElementById('wp-imgov');var im=document.getElementById('wp-img');if(ov&&im){im.src=d.url;ov.style.display='flex';}}");
    out.push_str("});");
    out.push_str("</script></body></html>");
    out
}

/// 常量别名，避免与函数内 base 变量重名。
const OVERLAY_PORT_CONST: u16 = OVERLAY_PORT;

fn handle_request(req: &str) -> Vec<u8> {
    let (path, query) = parse_request(req);
    let st = match crate::STATE.get() {
        Some(s) => s.clone(),
        None => return text_response("503 Service Unavailable", "app not ready"),
    };

    if let Some(rest) = path.strip_prefix("/static/") {
        // 【v0.2.6】字体代理：custom.css 内 url() 相对 /static/ 解析，
        // 从外部目录 base_dir 读取同名字体（只读，不复制文件）。
        if let Some((bytes, mime)) = crate::dict::external_font(&st.base_dir, &url_decode(rest)) {
            return make_response("200 OK", &mime, &bytes);
        }
        let (mime, body): (&str, Vec<u8>) = match rest {
            "index.html" => (
                "text/html; charset=utf-8",
                include_bytes!("../../dist/index.html").to_vec(),
            ),
            "app.js" => (
                "application/javascript; charset=utf-8",
                include_bytes!("../../dist/app.js").to_vec(),
            ),
            "style.css" => (
                "text/css; charset=utf-8",
                include_bytes!("../../dist/style.css").to_vec(),
            ),
            "overlay-bridge.js" => (
                "application/javascript; charset=utf-8",
                include_bytes!("../../dist/overlay-bridge.js").to_vec(),
            ),
            "entry.css" => (
                "text/css; charset=utf-8",
                include_bytes!("../../dist/entry.css").to_vec(),
            ),
            "entry.js" => (
                "application/javascript; charset=utf-8",
                include_bytes!("../../dist/entry.js").to_vec(),
            ),
            "custom.css" => ("text/css; charset=utf-8", st.custom_css()),
            _ => return text_response("404 Not Found", "unknown static"),
        };
        return make_response("200 OK", mime, &body);
    }

    if let Some(rest) = path.strip_prefix("/mdd/") {
        let mut parts = rest.splitn(2, '/');
        let dict_id = url_decode(parts.next().unwrap_or(""));
        let file = url_decode(parts.next().unwrap_or(""));
        return match crate::dict::get_resource(&dict_id, &file, Some(&st.base_dir)) {
            Ok(Some((bytes, mime))) => make_response("200 OK", &mime, &bytes),
            Ok(None) => text_response("404 Not Found", "resource not found"),
            Err(e) => text_response("500 Internal Server Error", &e),
        };
    }

    if let Some(rest) = path.strip_prefix("/entry/") {
        let dict_id = url_decode(rest);
        let key = query_get(&query, "k").unwrap_or_default();
        let idx = query_get(&query, "idx")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(-1);
        let ifid = query_get(&query, "ifid").unwrap_or_else(|| "dict-iframe-0".to_string());
        return match crate::dict::get_content(&dict_id, &key, idx) {
            Ok(raw) => {
                let base = format!("http://127.0.0.1:{}", OVERLAY_PORT);
                let html = crate::html::build_entry_html(&raw, &crate::enc(&dict_id), &ifid, &base);
                make_response("200 OK", "text/html; charset=utf-8", html.as_bytes())
            }
            Err(e) => text_response("404 Not Found", &e),
        };
    }

    if path == "/api/search" {
        let keyword = query_get(&query, "keyword").unwrap_or_default();
        let use_variants = query_get(&query, "variants")
            .map(|v| v == "1" || v == "true")
            .unwrap_or(true);
        // 【v0.1.5】悬浮窗搜索是同步阻塞的（HTTP 线程内直接跑完），不需要
        // 主界面那套异步 seq 丢弃机制。此前这里递增全局 search_seq/adv_seq，
        // 还会因 seq 变化把悬浮窗自己的结果作废返回空——主界面与悬浮窗互相串扰。
        // 故全部移除，仅写悬浮窗专用 results，与主界面彻底隔离。
        let results = crate::dict::search(&st, &keyword, use_variants);
        *st.overlay_results.lock() = results.clone();
        return json_response(&serde_json::json!({ "ok": true, "results": results }));
    }

    if path == "/api/show_entry" {
        let index = query_get(&query, "index")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        let item = { st.overlay_results.lock().get(index).cloned() };
        let base = format!("http://127.0.0.1:{}", OVERLAY_PORT);
        let render: Vec<serde_json::Value> = match item {
            Some(it) => it
                .sources
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    serde_json::json!({
                        "dict_name": s.dict_name,
                        "url": format!("{}/entry/{}?ifid=dict-iframe-{}&idx={}&k={}",
                            base, crate::enc(&s.dict_id), i, s.idx, crate::enc(&it.key)),
                    })
                })
                .collect(),
            None => Vec::new(),
        };
        return json_response(&serde_json::json!({ "ok": true, "content": render }));
    }

    if path == "/api/groups" {
        // 【v0.1.4】保险：悬浮窗与主界面共用 STATE，启动期若内存配置为空但磁盘有数据，
        // 先重载一次，避免"全部词典/分组列表全空"。只在内存空且磁盘非空时生效。
        st.reload_config_from_disk();
        let cfg = st.config.lock();
        let all: Vec<serde_json::Value> = cfg
            .all_dicts
            .iter()
            .map(|d| {
                serde_json::json!({
                    "id": d.id,
                    "name": if d.name.is_empty() { st.dict_name(&d.id) } else { d.name.clone() }
                })
            })
            .collect();
        let groups: Vec<serde_json::Value> = cfg
            .groups
            .iter()
            .map(|(name, ids)| {
                serde_json::json!({
                    "name": name,
                    "dicts": ids.iter().map(|p| serde_json::json!({
                        "id": p, "name": st.dict_name(p), "status": "active"
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        let current = cfg.current_group.clone();
        drop(cfg);
        return json_response(&serde_json::json!({
            "ok": true, "allDicts": all, "groups": groups, "current": current,
        }));
    }

    if path == "/api/group_op" {
        let op = query_get(&query, "op").unwrap_or_default();
        let id = crate::dict::normalize_path(&query_get(&query, "id").unwrap_or_default());
        let action = query_get(&query, "action").unwrap_or_default();
        {
            let mut cfg = st.config.lock();
            let group = cfg.current_group.clone();
            match op.as_str() {
                "add" => {
                    if !cfg.groups.contains_key(&group) {
                        return json_response(&serde_json::json!({ "ok": false, "error": "请先新建一个分组" }));
                    }
                    let list = cfg.groups.entry(group).or_default();
                    if !list.contains(&id) { list.push(id.clone()); }
                }
                "remove" => {
                    if let Some(list) = cfg.groups.get_mut(&group) { list.retain(|x| x != &id); }
                }
                "move" => {
                    if let Some(ids) = cfg.groups.get_mut(&group) {
                        if let Some(i) = ids.iter().position(|x| x == &id) {
                            match action.as_str() {
                                "up" if i > 0 => ids.swap(i, i - 1),
                                "down" if i + 1 < ids.len() => ids.swap(i, i + 1),
                                "top" => { let v = ids.remove(i); ids.insert(0, v); }
                                "bottom" => { let v = ids.remove(i); ids.push(v); }
                                _ => {}
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        st.save_config();
        return json_response(&serde_json::json!({ "ok": true }));
    }

    if path == "/api/dict_info" {
        let id = crate::dict::normalize_path(&query_get(&query, "id").unwrap_or_default());
        let name = st.dict_name(&id);
        let meta = crate::dict::dict_metadata(&id);
        let body = if meta.error.is_empty() {
            format!(
                "<p><b>标题:</b> {}</p><p><b>词条数:</b> {}</p><p><b>路径:</b> <code>{}</code></p>",
                crate::html::escape_html_attribute(&meta.title),
                meta.entry_count,
                crate::html::escape_html_attribute(&id)
            )
        } else {
            format!("<p>{}</p>", crate::html::escape_html_attribute(&meta.error))
        };
        return json_response(&serde_json::json!({ "ok": true, "title": name, "html": body }));
    }

    if path == "/api/ping" {
        // 悬浮窗冷启动最先访问本接口：借机把磁盘配置兜底进内存。
        st.reload_config_from_disk();
        return json_response(&serde_json::json!({ "ok": true, "time": now_log() }));
    }

    // 【v0.1.7】悬浮窗专用自包含整页：一次请求即返回可显示结果，
    // 彻底绕开 bridge 多轮 fetch / setTimeout 时序导致的空白。
    if path == "/whole" {
        st.reload_config_from_disk();
        let keyword = query_get(&query, "q").unwrap_or_default();
        let html = whole_page_html(&st, &keyword);
        return make_response("200 OK", "text/html; charset=utf-8", html.as_bytes());
    }

    if path == "/" || path == "/overlay.html" || path == "/index.html" {
        let mut html = String::from_utf8_lossy(include_bytes!("../../dist/index.html")).into_owned();
        html = html.replace("href=\"style.css\"", "href=\"/static/style.css\"");
        html = html.replace("src=\"tauri-bridge.js\"", "src=\"/static/overlay-bridge.js\"");
        html = html.replace("src=\"mock-api.js\"", "");
        // 【修复】此前漏掉 app.js：悬浮 WebView 请求 /app.js 得到 404，
        // 导致搜索/回车/超链接/看图等全部前端逻辑没有加载，悬浮窗形同虚设。
        html = html.replace("src=\"app.js\"", "src=\"/static/app.js\"");
        return make_response("200 OK", "text/html; charset=utf-8", html.as_bytes());
    }

    text_response("404 Not Found", "not found")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 悬浮整页包含搜索框与空态_无词典时不空白() {
        let tmp = std::env::temp_dir().join(format!("toy_whole_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let st = std::sync::Arc::new(crate::AppState::new(tmp.clone(), false, String::new()));
        let html = whole_page_html(&st, "测试词");
        // 必须自带搜索框与查词按钮（悬浮窗换词不依赖任何 JS fetch）。
        assert!(html.contains("<form"), "整页应含原生搜索表单");
        assert!(html.contains("查词"), "整页应含查词按钮");
        assert!(html.contains("测试词"), "整页应回显查询词");
        // 无词典时给出明确空态，而不是一片空白。
        assert!(html.contains("没有找到相关词条"), "无结果应显示空态");
        // 【v0.1.9】布局复用主界面：引用主界面样式 + 相同 DOM 结构。
        assert!(html.contains("/static/style.css"), "应引用主界面样式");
        assert!(html.contains("class=\"screen\""), "应复用主界面 screen 布局");
        assert!(html.contains("class=\"topbar\""), "应复用主界面顶栏");
        assert!(html.contains("class=\"search-box\""), "应复用主界面搜索框");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    #[allow(non_snake_case)]
    fn 悬浮整页含超链接换词与图片查看与ESC关闭_对齐主界面() {
        let tmp = std::env::temp_dir().join(format!("toy_whole_interact_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let st = std::sync::Arc::new(crate::AppState::new(tmp.clone(), false, String::new()));
        let html = whole_page_html(&st, "测试");
        // 词条内 entry:// 超链接换词：填搜索框 + 提交 form。
        assert!(html.contains("entry-link"), "应处理词条内超链接消息");
        assert!(html.contains("wp-form"), "换词需要定位搜索表单");
        assert!(html.contains("submit()"), "换词应提交表单重新查词");
        // 长按/双击图片查看。
        assert!(html.contains("open-image"), "应处理图片查看消息");
        assert!(html.contains("wp-imgov"), "应有图片查看层");
        // ESC 关闭悬浮窗。
        assert!(html.contains("toymdict://close-overlay"), "ESC 应能关闭悬浮窗");
        // iframe 高度自适应仍在。
        assert!(html.contains("'resize'"), "应保留 iframe 高度自适应");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
