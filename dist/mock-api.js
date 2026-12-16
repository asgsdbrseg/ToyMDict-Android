/* 浏览器预览演示数据：仅在无 Tauri 运行时（直接双击 index.html / 预览页）时接管。
 * 真机（Tauri WebView）里本文件直接返回，由 tauri-bridge.js 对接真实 Rust 后端
 * （mdx 引擎已随 0.0.2 移植，命令名与桌面版完全一致）。
 * 如需彻底移除预览数据，删掉本文件及 index.html 中对应 <script> 行即可。 */
(function () {
    'use strict';
    // 真机环境：不接管，走真实后端。
    // tauri-bridge.js 先加载并置位 __TOYMDICT_TAURI__；启动竞态期 __TAURI__ 可能还没注入，
    // 单看 __TAURI__ 会让 mock 误接管真机、覆盖 pywebview.api，导致首次查词失效。
    if (window.__TOYMDICT_TAURI__ || (window.__TAURI__ && window.__TAURI__.core)) return;

    // 与真机一致：首次启动不创建"默认分组"，分组由用户显式新建。
    var GROUPS = [
        { name: '古汉语', dicts: [
            { id: 'shuowen', name: '說文解字(施謝捷版)', status: 'active' },
            { id: 'fangshu', name: '中国方术大辞典', status: 'active' }
        ]},
        { name: '英文', dicts: [] }
    ];
    var ALL_DICTS = [
        { id: 'xh13', name: '新华字典（第13版）切图版', status: 'active' },
        { id: 'fangshu', name: '中国方术大辞典', status: 'active' },
        { id: 'shuowen', name: '說文解字(施謝捷版)', status: 'active' },
        { id: 'cjk', name: 'CJK-U18.0 字形库', status: 'excluded' }
    ];
    var current = '古汉语';

    // 模拟搜索结果：按关键词生成若干词条
    var DICT_NAMES = ['新华字典（第13版）切图版', '中国方术大辞典', '說文解字(施謝捷版)'];
    function fakeResults(keyword) {
        var keys = [keyword, keyword + '·释义', keyword + '·用例', '「' + keyword + '」古义', keyword + '（异体）'];
        return keys.map(function (k, i) {
            return {
                key: k,
                sources: DICT_NAMES.slice(0, (i % 3) + 1).map(function (n, j) {
                    return { dict_name: n, idx: j, url: entryDoc(n, k) };
                })
            };
        });
    }

    // 模拟词条正文页（data URL），避免 iframe 指向 #锚点加载自身
    function entryDoc(name, key) {
        var html = '<!DOCTYPE html><html><head><meta charset="utf-8">'
            + '<meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<style>body{font-family:-apple-system,"PingFang SC",sans-serif;margin:0;padding:16px;'
            + 'font-size:17px;line-height:1.9;color:#202124}'
            + 'h2{color:#1a73e8;font-size:20px;margin:0 0 10px}'
            + '.py{color:#188038;font-weight:600;margin-bottom:12px}'
            + '.def{padding-left:16px;border-left:3px solid #e8f0fe;margin:8px 0}'
            + '.tag{display:inline-block;background:#f1f3f4;border-radius:4px;padding:1px 8px;font-size:13px;color:#5f6368}</style>'
            + '</head><body><h2>' + escapeHtml(key) + '</h2>'
            + '<div class="py">' + escapeHtml(name) + '</div>'
            + '<div class="def"><span class="tag">基本义</span><br>这是「' + escapeHtml(key)
            + '」在《' + escapeHtml(name) + '》中的第一条释义（模拟数据）。</div>'
            + '<div class="def"><span class="tag">引申义</span><br>用于演示移动端词条正文的排版与阅读效果。</div>'
            + '<script>window.onload=function(){try{parent.postMessage({type:"resize",id:""},"*")}catch(e){}};<\/script>'
            + '</body></html>';
        return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
    }
    function escapeHtml(t) {
        return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    var latestResults = [];
    function emit(func, args) {
        setTimeout(function () {
            if (typeof window[func] === 'function') window[func].apply(window, args || []);
        }, 60);
    }

    var mock = {
        sync_ui: function () {
            emit('updateUI', [{ groups: GROUPS.map(function (g) { return { name: g.name }; }), current: current }]);
            return Promise.resolve();
        },
        get_pending_errors: function () { return Promise.resolve([]); },
        init_group_view: function () {
            var g = GROUPS.find(function (x) { return x.name === current; });
            emit('renderGroupView', [ALL_DICTS, GROUPS.map(function (x) {
                return { name: x.name, dicts: x.dicts };
            }), current]);
            return Promise.resolve();
        },
        switch_group: function (name) {
            current = name;
            emit('renderGroupView', [ALL_DICTS, GROUPS.map(function (x) {
                return { name: x.name, dicts: x.dicts };
            }), current]);
            return Promise.resolve();
        },
        search: function (keyword) {
            latestResults = fakeResults(keyword);
            emit('updateResults', [latestResults]);
            return Promise.resolve();
        },
        show_entry: function (index) {
            var r = latestResults[index];
            if (!r) return Promise.resolve();
            emit('setContent', [r.sources]);
            return Promise.resolve();
        },
        open_file: function () {
            emit('showError', ['预览模式', '这是界面预览原型。\n真机上此按钮调用系统文件选择器导入 .mdx 词典。']);
            return Promise.resolve();
        },
        open_folder: function () { return mock.open_file(); },
        add_group: function (name) {
            if (name && !GROUPS.some(function (g) { return g.name === name; })) {
                GROUPS.push({ name: name, dicts: [] });
                current = name;
                emit('updateUI', [{ groups: GROUPS.map(function (g) { return { name: g.name }; }), current: current }]);
                emit('renderGroupView', [ALL_DICTS, GROUPS.map(function (x) {
                    return { name: x.name, dicts: x.dicts };
                }), current]);
            }
            return Promise.resolve();
        },
        delete_group: function () { return mock.delete_group_named(current); },
        delete_group_named: function (name) {
            if (GROUPS.length > 1) {
                GROUPS = GROUPS.filter(function (g) { return g.name !== name; });
                if (current === name) current = GROUPS[0].name;
                emit('updateUI', [{ groups: GROUPS.map(function (g) { return { name: g.name }; }), current: current }]);
                emit('renderGroupView', [ALL_DICTS, GROUPS.map(function (x) {
                    return { name: x.name, dicts: x.dicts };
                }), current]);
            }
            return Promise.resolve();
        },
        _refreshGroup: function () {
            emit('renderGroupView', [ALL_DICTS, GROUPS.map(function (x) {
                return { name: x.name, dicts: x.dicts };
            }), current]);
        },
        add_dict_to_group: function (id) {
            var g = GROUPS.find(function (x) { return x.name === current; });
            if (g && !g.dicts.some(function (d) { return d.id === id; })) {
                var a = ALL_DICTS.find(function (d) { return d.id === id; });
                g.dicts.push({ id: id, name: a ? a.name : id });
            }
            mock._refreshGroup();
            return Promise.resolve();
        },
        remove_dict_from_group: function (id) {
            var g = GROUPS.find(function (x) { return x.name === current; });
            if (g) g.dicts = g.dicts.filter(function (d) { return d.id !== id; });
            mock._refreshGroup();
            return Promise.resolve();
        },
        exclude_dict: function () { return Promise.resolve(); },
        reload_excluded_dict: function () { return Promise.resolve(); },
        move_dict: function (id, act) {
            var g = GROUPS.find(function (x) { return x.name === current; });
            if (g) {
                var i = g.dicts.findIndex(function (d) { return d.id === id; });
                if (i >= 0) {
                    var item = g.dicts.splice(i, 1)[0];
                    var j = i;
                    if (act === 'top') j = 0;
                    else if (act === 'up') j = Math.max(0, i - 1);
                    else if (act === 'down') j = Math.min(g.dicts.length, i + 1);
                    else if (act === 'bottom') j = g.dicts.length;
                    g.dicts.splice(j, 0, item);
                }
            }
            mock._refreshGroup();
            return Promise.resolve();
        },
        get_dict_info: function (id) {
            var d = ALL_DICTS.find(function (x) { return x.id === id; });
            emit('showDictInfoModal', ['词典信息', (d ? d.name : id) + '\n\n版本：MDX V2\n词条：约 13492 条\n格式：切图版 / 文本']);
            return Promise.resolve();
        },
        get_advanced_search_dicts: function () {
            var g = GROUPS.find(function (x) { return x.name === current; });
            // 与真机后端一致：直接返回当前分组词典数组（Vec<Value>），由前端 .then 渲染。
            return Promise.resolve((g ? g.dicts : []).map(function (d) {
                return { id: d.id, name: d.name, checked: false };
            }));
        },
        advanced_search: function (pattern) {
            latestResults = fakeResults(pattern).slice(0, 3);
            emit('clearAdvancedResults', [pattern]);
            emit('appendAdvancedResults', [latestResults.map(function (r) { return { key: r.key }; })]);
            emit('updateAdvancedStatus', [1, 1, latestResults.length]);
            emit('finishAdvancedStatus');
            return Promise.resolve({ ok: true });
        },
        cancel_advanced_search: function () { return Promise.resolve(); },
        clear_advanced_results: function () { return Promise.resolve(); },
        // 预览模式不弹权限设置，静默返回；真机由 tauri-bridge 调用真实命令
        request_all_files_access: function () { return Promise.resolve({ ok: false, error: '预览模式' }); },
        open_devtools: function () { return Promise.resolve(); }
    };

    window.pywebview = { api: new Proxy({}, {
        get: function (_, name) {
            if (typeof name !== 'string') return undefined;
            return function () {
                var fn = mock[name] || function () { return Promise.resolve(); };
                return fn.apply(mock, Array.prototype.slice.call(arguments));
            };
        }
    }) };
    window.__MOCK_MODE__ = true;
    // 预览模式下主动初始化一次 UI（真机由 tauri-bridge.js 在监听就绪后调用）
    setTimeout(function () { mock.sync_ui(); }, 80);
})();
