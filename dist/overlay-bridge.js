/* ToyMDict 系统级悬浮窗桥接层
 * 悬浮窗是原生 WebView（TYPE_APPLICATION_OVERLAY），没有 Tauri IPC。
 * 本文件用 fetch 调用 Rust 本地 HTTP 服务（127.0.0.1:18731），
 * 提供与 tauri-bridge.js 完全一致的 window.pywebview.api 契约，
 * 使 app.js / index.html 无需改动即可在悬浮窗里运行。
 */
(function () {
    'use strict';
    var BASE = ''; // 同源：页面本身由 127.0.0.1:18731 提供

    function get(path, params) {
        var q = [];
        Object.keys(params || {}).forEach(function (k) {
            q.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
        });
        var url = BASE + path + (q.length ? '?' + q.join('&') : '');
        return fetch(url, { cache: 'no-store' }).then(function (r) {
            // 【v0.1.3】冷启动时 Rust STATE 可能尚未就绪，服务端返回 503 纯文本
            // "app not ready"；直接 r.json() 会抛错导致调用方静默失败且不再重试。
            // 统一取文本再尝试解析，非 JSON 返回带 _status 的对象，交给上层重试。
            return r.text().then(function (t) {
                try { return JSON.parse(t); }
                catch (e) { return { ok: false, _status: r.status, _raw: t }; }
            });
        });
    }

    // 【v0.1.4】悬浮窗词典/分组为空的根因修复：
    // 悬浮 WebView 加载时若早于 Rust STATE/config 就绪，/api/groups 会返回空数据
    // 或 503。v0.1.3 仅重试 12 次(约4秒)且"数据为空也渲染并结束"，慢速真机上不够，
    // 且空数据会覆盖已渲染内容。改为：
    //   (a) 只渲染非空数据；拿到非空后才 resolve，避免空数据覆盖；
    //   (b) 持续重试到最长 60 秒（真机冷启动足够），间隔封顶 800ms；
    //   (c) 已成功渲染过非空数据后，后续调用直接复用缓存立即返回，不再闪空。
    var _groupsCache = null;
    function applyGroups(d) {
        var groups = (d && d.groups) || [];
        var allDicts = (d && d.allDicts) || [];
        if (typeof window.renderGroupView === 'function') {
            window.renderGroupView(allDicts, groups, (d && d.current) || '');
        }
        if (typeof window.updateUI === 'function') {
            window.updateUI({
                groups: groups.map(function (g) { return { name: g.name }; }),
                current: (d && d.current) || ''
            });
        }
    }

    var api = {
        // 分组管理
        init_group_view: function () {
            // 已有缓存：同步再渲染一次后立即返回（防止界面重进时闪空）
            if (_groupsCache) {
                applyGroups(_groupsCache);
                return Promise.resolve(_groupsCache);
            }
            return new Promise(function (resolve) {
                var tries = 0, maxTries = 60;
                var started = Date.now();
                function attempt() {
                    get('/api/groups').then(function (d) {
                        var groups = (d && d.groups) || [];
                        var allDicts = (d && d.allDicts) || [];
                        var hasData = d && d.ok && (groups.length > 0 || allDicts.length > 0);
                        if (hasData) {
                            _groupsCache = d;          // 缓存，后续不再闪空
                            applyGroups(d);
                            resolve(d);
                            return;
                        }
                        if (++tries >= maxTries || Date.now() - started > 60000) { resolve(d || {}); return; }
                        setTimeout(attempt, Math.min(800, 150 + tries * 50));
                    }).catch(function () {
                        if (++tries >= maxTries || Date.now() - started > 60000) { resolve({}); return; }
                        setTimeout(attempt, Math.min(800, 150 + tries * 50));
                    });
                }
                attempt();
            });
        },
        switch_group: function (name) {
            // 悬浮窗查询走普通搜索，不依赖后端 current_group；仅记录到前端即可。
            try { if (window.localStorage) window.localStorage.setItem('overlay_group', name || ''); } catch (e) {}
            return Promise.resolve({ ok: true });
        },
        add_dict_to_group: function (id) { return get('/api/group_op', { op: 'add', id: id }); },
        remove_dict_from_group: function (id) { return get('/api/group_op', { op: 'remove', id: id }); },
        move_dict: function (id, action) { return get('/api/group_op', { op: 'move', id: id, action: action }); },
        get_dict_info: function (id) {
            return get('/api/dict_info', { id: id }).then(function (d) {
                if (d.ok && typeof window.showDictInfoModal === 'function') {
                    window.showDictInfoModal(d.title, d.html);
                }
                return d;
            });
        },
        // 普通搜索：结果直接回调 updateResults（app.js 渲染）
        search: function (keyword, variants) {
            return get('/api/search', { keyword: keyword, variants: variants ? '1' : '0' }).then(function (d) {
                if (d.ok && typeof window.updateResults === 'function') {
                    window.updateResults(d.results || []);
                }
                return d;
            });
        },
        show_entry: function (index) {
            return get('/api/show_entry', { index: index }).then(function (d) {
                if (d.ok && typeof window.setContent === 'function') {
                    window.setContent(d.content || []);
                }
                return d;
            });
        },
        // 高级搜索：悬浮窗复用普通查词引擎做前缀匹配（正则详见主界面），
        // 这里用 search 近似实现，保证悬浮窗可用。
        get_advanced_search_dicts: function () {
            return get('/api/groups').then(function (d) {
                var g = (d.groups || []).find(function (x) { return x.name === d.current; });
                return (g ? g.dicts : []).map(function (x) {
                    return { id: x.id, name: x.name, checked: true };
                });
            });
        },
        advanced_search: function (pattern, scope, variants, ids) {
            if (typeof window.clearAdvancedResults === 'function') window.clearAdvancedResults(pattern);
            return get('/api/search', { keyword: pattern, variants: variants ? '1' : '0' }).then(function (d) {
                var items = (d.results || []).map(function (r) { return { key: r.key }; });
                if (typeof window.appendAdvancedResults === 'function') window.appendAdvancedResults(items);
                if (typeof window.updateAdvancedStatus === 'function') window.updateAdvancedStatus(1, 1, items.length);
                if (typeof window.finishAdvancedStatus === 'function') window.finishAdvancedStatus();
                return { ok: true };
            });
        },
        // 兼容占位：悬浮窗里这些操作无意义，静默成功
        sync_ui: function () { return Promise.resolve(); },
        get_pending_errors: function () { return Promise.resolve([]); },
        cancel_advanced_search: function () { return Promise.resolve({ ok: true }); },
        clear_advanced_results: function () { return Promise.resolve(); },
        open_file: function () { return Promise.resolve(); },
        open_folder: function () { return Promise.resolve(); },
        request_all_files_access: function () { return Promise.resolve({ ok: false }); },
        exit_app: function () {
            // 通知原生关闭悬浮窗
            try { window.location.href = 'toymdict://close-overlay'; } catch (e) {}
            return Promise.resolve();
        }
    };

    window.pywebview = { api: api };
    window.__OVERLAY__ = true;

    // 悬浮窗启动后：初始化一次 UI，并处理原生传入的查询词。
    // 原生把查询词放在 URL 的 ?q= 或 hash 中。
    function bootstrap() {
        var q = '';
        var m = /[?&]q=([^&]*)/.exec(window.location.search);
        if (m) q = decodeURIComponent(m[1]);
        if (!q && window.location.hash.indexOf('#q=') === 0) {
            q = decodeURIComponent(window.location.hash.slice(3));
        }
        if (api.init_group_view) api.init_group_view();
        if (q && typeof window.externalSearch === 'function') {
            // 稍等 DOM/脚本就绪后再自动查词
            setTimeout(function () { window.externalSearch(q); }, 200);
        }
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrap);
    } else {
        bootstrap();
    }
})();
