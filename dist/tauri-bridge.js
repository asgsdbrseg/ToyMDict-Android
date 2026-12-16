/* ToyMDict Android 版 · pywebview.api -> Tauri invoke 兼容层
 * 精简自桌面版：去掉 F12 / Ctrl 系桌面快捷键与系统取词，保留：
 *   1) window.pywebview.api.xxx(...) 代理为 invoke(xxx, 具名参数)
 *   2) 后端 js_call 事件分派到同名全局函数（updateUI/updateResults/showError/...）
 *   3) 监听就绪后主动 sync_ui + 拉一次错误，避免启动期 emit 丢失。
 *
 * 【关键修复 v0.0.5】Tauri 2 的事件监听在 window.__TAURI__.event.listen，
 * 不在 core 下。此前误用 core.listen 导致整个监听块（含首次权限申请、
 * js_call 回调、sync_ui）从未执行——这是「没申请权限 / 导入无反馈 /
 * 新建分组无刷新」的共同根因。改为与桌面版一致的 event 命名空间 +
 * DOMContentLoaded/load 兜底探测。
 */
(function () {
    'use strict';

    // 【修复 v0.1.2】启动初期 __TAURI__.core 可能尚未注入，此前直接 reject，
    // 导致启动后第一次回车查词被静默丢弃（要等切分组触发一次查询后才可用）。
    // 现在改为：未就绪时轮询等待 core 出现（最多 8 秒）再真正 invoke。
    function invoke(cmd, args) {
        function call(core) { return core.invoke(cmd, args || {}); }
        var core = window.__TAURI__ && window.__TAURI__.core;
        if (core && core.invoke) return call(core);
        return new Promise(function (resolve, reject) {
            var started = Date.now();
            var timer = setInterval(function () {
                var c = window.__TAURI__ && window.__TAURI__.core;
                if (c && c.invoke) {
                    clearInterval(timer);
                    call(c).then(resolve, reject);
                } else if (Date.now() - started > 8000) {
                    clearInterval(timer);
                    reject(new Error('Tauri 运行时未就绪'));
                }
            }, 50);
        });
    }

    // 【v0.1.3】启动握手：__TAURI__.core 对象早于 IPC channel 完全就绪出现。
    // 首次回车若在握手完成前发出 invoke，命令可能丢失（表现为"第一次没反应，
    // 切分组触发一次查询后才正常"——切分组消耗的时间恰好让握手完成）。
    // 收到任何 js_call（sync_ui 会 emit updateUI）即视为 channel 双向打通，
    // 在此之前把 search 请求排队，握手完成后按序发出。
    var ipcReady = false;
    var pendingSearch = [];
    function markIpcReady() {
        if (ipcReady) return;
        ipcReady = true;
        var q = pendingSearch.splice(0);
        q.forEach(function (job) { invoke(job.cmd, job.args).then(job.resolve, job.reject); });
    }
    function invokeWhenReady(cmd, args) {
        if (ipcReady) return invoke(cmd, args);
        return new Promise(function (resolve, reject) {
            pendingSearch.push({ cmd: cmd, args: args, resolve: resolve, reject: reject });
            // 兜底：3 秒内若始终没收到 js_call，也强制放行，避免永久挂起。
            setTimeout(function () {
                var i = pendingSearch.findIndex(function (j) { return j.resolve === resolve; });
                if (i >= 0) { var job = pendingSearch.splice(i, 1)[0]; invoke(job.cmd, job.args).then(job.resolve, job.reject); }
            }, 3000);
        });
    }
    // 标记本页由真实 Tauri 桥接接管，防止 mock-api.js 在启动竞态期误接管。
    window.__TOYMDICT_TAURI__ = true;

    // 与桌面版一致：后端命令沿用 snake_case，JS 侧同时发 snake/camel 两种键。
    var ARG_NAMES = {
        open_file: [], open_folder: [], sync_ui: [], get_pending_errors: [],
        get_advanced_search_dicts: [], init_group_view: [], delete_group: [],
        cancel_advanced_search: [], clear_advanced_results: [],
        request_all_files_access: [], get_storage_status: [], exit_app: [],
        report_back: ['reason', 'in_entry', 'sub_view'],
        switch_group: ['name'], add_group: ['name'], delete_group_named: ['name'],
        add_dict_to_group: ['dict_id'], remove_dict_from_group: ['dict_id'],
        exclude_dict: ['dict_id'], reload_excluded_dict: ['dict_id'],
        get_dict_info: ['dict_id'], show_entry: ['index'],
        search: ['keyword', 'use_variants'], move_dict: ['dict_id', 'action'],
        advanced_search: ['pattern', 'scope', 'use_variants', 'dict_ids']
    };

    function toCamel(s) { return s.replace(/_([a-z])/g, function (_, c) { return c.toUpperCase(); }); }
    function toArgs(name, args) {
        var names = ARG_NAMES[name] || [], obj = {};
        for (var i = 0; i < names.length; i++) {
            var snake = names[i], camel = toCamel(snake);
            obj[snake] = args[i];
            if (camel !== snake) obj[camel] = args[i];
        }
        return obj;
    }

    window.pywebview = {
        api: new Proxy({}, {
            get: function (_, name) {
                if (typeof name !== 'string') return undefined;
                if (name === 'switch_group') {
                    return function (group) {
                        return invoke('switch_group', toArgs('switch_group', [group]))
                            .then(function () {
                                try { if (typeof window.triggerSearch === 'function') window.triggerSearch(); }
                                catch (e) { console.error('切换分组后自动搜索失败', e); }
                            });
                    };
                }
                return function () {
                    var args = toArgs(name, Array.prototype.slice.call(arguments));
                    // 查词命令走握手队列，避免启动早期 IPC 未就绪导致首次查询丢失。
                    if (name === 'search' || name === 'advanced_search') return invokeWhenReady(name, args);
                    return invoke(name, args);
                };
            }
        })
    };

    // 后端通过 emit('js_call', JsCall{ fn, args }) 调用前端全局函数。
    function dispatchCall(payload) {
        if (!payload) return;
        markIpcReady(); // 收到后端推送 = IPC channel 双向就绪
        var fn = payload.fn || payload.func || payload.name;
        var args = payload.args || [];
        if (typeof fn === 'string' && typeof window[fn] === 'function') {
            try { window[fn].apply(window, Array.isArray(args) ? args : [args]); }
            catch (e) { console.error('js_call 分派失败 ' + fn, e); }
        }
    }

    // ---- 运行期错误弹窗轮询：导入失败/词典打不开等都能被用户看见 ----
    function flashErrors(items) {
        (items || []).forEach(function (it) {
            if (typeof window.showError === 'function') window.showError(it[0], it[1], it[2]);
            else console.error('[ToyMDict] ' + it[0] + ': ' + it[1]);
        });
    }
    function pullErrors() {
        if (!window.pywebview || !window.pywebview.api) return;
        invoke('get_pending_errors').then(flashErrors).catch(function () {});
    }
    setInterval(pullErrors, 1500);

    // ---- 首次启动申请「所有文件访问权限」----
    // 必须在 Tauri 运行时就绪后调用；用 localStorage 标记避免重复打扰。
    function requestStoragePermissionOnce() {
        var ASKED_KEY = 'toymdict_all_files_asked';
        var asked = false;
        try { asked = window.localStorage.getItem(ASKED_KEY) === '1'; } catch (e) {}
        if (asked) return;
        Promise.resolve(invoke('request_all_files_access')).then(function () {
            try { window.localStorage.setItem(ASKED_KEY, '1'); } catch (e) {}
        }).catch(function () {});
    }

    // ---- 监听就绪后：注册 js_call → sync_ui → 申请权限 ----
    var listening = false;
    function listenJsCall() {
        if (listening) return true;
        var ev = window.__TAURI__ && window.__TAURI__.event;
        if (!ev || !ev.listen) return false;
        listening = true;
        var ready = ev.listen('js_call', function (e) { dispatchCall(e && e.payload); });
        // Tauri 2 Android 官方物理返回键事件：WebView 无法回退时触发。
        // 有监听后 AppPlugin 会把返回键交给此事件而非直接 finish Activity。
        // 二级界面由 app.js 的 onAndroidBack() 消费并回主界面，避免直接退出。
        Promise.resolve(ev.listen('back-button', function () {
            // 【v0.2.4】返回决策与退出全部收敛到 onAndroidBack：
            // 它消费就回退一层；到结果列表(根)则由其内部 _doExit() 统一退出。
            // bridge 这里不再自己 exit_app，杜绝与 popstate 双通道竞态重复退出。
            try {
                if (typeof window.onAndroidBack === 'function') window.onAndroidBack();
            } catch (e) {}
        })).catch(function () {});
        // 注册完成后主动同步 UI，修复启动期 emit 早于 listen 的竞态。
        var afterReady = function () {
            Promise.resolve(invoke('sync_ui')).catch(function () {});
            requestStoragePermissionOnce();
        };
        if (ready && typeof ready.then === 'function') ready.then(afterReady).catch(afterReady);
        else afterReady();
        return true;
    }
    if (!listenJsCall()) {
        document.addEventListener('DOMContentLoaded', listenJsCall);
        window.addEventListener('load', listenJsCall);
        // 某些 WebView 下事件注入较晚，轮询兜底直到注册成功。
        var retry = setInterval(function () {
            if (listenJsCall()) clearInterval(retry);
        }, 300);
        setTimeout(function () { clearInterval(retry); }, 10000);
    }
})();
