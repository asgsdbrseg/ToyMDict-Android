/* ToyMDict Android 版 · 主界面交互逻辑
 * 视图：主界面（结果↔释义共用） / 侧边栏 / 词典分组（全部词典↔当前分组） / 高级搜索
 * 所有数据经 window.pywebview.api 获取，与后端接口名对齐。 */
'use strict';

// 【v0.2.6】主界面注入全局 custom.css（含 #searchInput 等全局字体规则）。
// 此前 custom.css 只在词条 iframe 里加载，主界面搜索框吃不到字体。
// custom.css 挂在 mdx 协议下，其内部 url() 相对 /static/ 解析，
// 后端 /static/ 分支对字体扩展名做「外部目录 ToyMDict」兜底。
(function injectGlobalCustomCss() {
    try {
        if (document.querySelector('link[data-toymdict-custom]')) return;
        var origin = window.TOYMDICT_ORIGIN || '';
        if (!origin) return;
        var link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = origin + '/static/custom.css';
        link.setAttribute('data-toymdict-custom', '1');
        (document.head || document.documentElement).appendChild(link);
    } catch (e) {}
})();

function $(id) { return document.getElementById(id); }

function escapeHtml(t) {
    return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------- 视图栈与 Android 物理返回键 ----------
// 二级界面（分组/高级搜索）打开时置位 subView。
// 返回有两条通道，任一生效即可（避免 WebView history 行为差异导致直接退出）：
//   A. Tauri 官方 'back-button' 事件（AppPlugin 在 WebView 无法回退时触发，
//      由 tauri-bridge.js 转调 window.onAndroidBack()）——最可靠。
//   B. history.pushState + popstate 作为浏览器/WebView 通用兜底。
var subView = ''; // '' | 'group' | 'advanced'
function pushSubView(name) {
    subView = name;
    try { history.pushState({ toymdictSub: name }, ''); } catch (e) {}
}
function restoreMainView() {
    subView = '';
    $('groupView').style.display = 'none';
    $('advancedView').style.display = 'none';
    $('mainView').style.display = 'flex';
}
// 界面「返回」按钮：无条件回主界面。
// 【v0.1.0 修复】此前直接 history.back() 会触发 popstate，此时 subView 已被清空，
// onAndroidBack() 返回 false → popstate 里调用 exit_app() → 直接退出应用。
// 现在用 suppressPopOnce 抑制这一次由「返回按钮」引发的 popstate，不再误退出。
var suppressPopOnce = false;
function goBackMain() {
    restoreMainView();
    var didBack = false;
    try {
        if (history.state && history.state.toymdictSub) {
            suppressPopOnce = true;
            history.back();
            didBack = true;
        }
    } catch (e) {}
    if (!didBack) suppressPopOnce = false;
}
// 【v0.2.4 竞态修复 · 结合真机 logcat】
// 真机证据：MIUI 一次全面屏返回手势被系统派发成两条通道——
//   ① 传统 KeyEvent(KEYCODE_BACK) → AndroidX OnBackPressedDispatcher → AppPlugin → back-button 事件（A 通道）
//   ② 预测式返回 OnBackInvokedCallback —— Manifest 未启用 enableOnBackInvokedCallback 时，
//      系统判定应用不接管返回，直接执行 moveTaskToBack（logcat 铁证：
//      "W OnBackInvokedCallback is not enabled" 紧跟 "ActivityTaskManager: moveTaskToBack"）。
// 通道②完全绕过 JS，去重的闸门拦不住，这才是"返回有时直接退出"的真根因。
// 修复分两层：
//   · native：Manifest 声明 enableOnBackInvokedCallback=true，让②交给 AndroidX 走①同一条路；
//   · JS：去重闸门对"所有"返回调用记录时间戳（不再只在 consumed 时记），
//     一次手势只真正处理一次；退出只保留 back-button(A) 一个出口（见 popstate 与 tauri-bridge）。
var _lastBackAt = 0;
var _exiting = false;
function _backTrace(reason, consumed) {
    try {
        // window.pywebview.api 由 tauri-bridge.js 创建为 Proxy，会把 report_back 代理成
        // Tauri invoke 并同时发送 snake/camel 两种参数键（见 toArgs），与后端签名对齐。
        // 【v0.2.5】真机日志里此前一条 BACK-TRACE 都没有，并非埋点 API 用错，
        // 而是系统 moveTaskToBack 绕过 JS、onAndroidBack 从未被调用。native 层已接管返回。
        if (window.pywebview && window.pywebview.api && window.pywebview.api.report_back) {
            window.pywebview.api.report_back(
                reason,
                document.body.classList.contains('in-entry'),
                subView || ''
            ).catch(function () {});
        }
    } catch (e) {}
}
// 退出应用的唯一出口，带一次性锁：一次手势的 dedup 之后最多调用一次。
function _doExit() {
    if (_exiting) return;
    _exiting = true;
    _backTrace('do-exit', false);
    try {
        var core = window.__TAURI__ && window.__TAURI__.core;
        if (core && core.invoke) core.invoke('exit_app').catch(function () {});
        else if (window.pywebview && window.pywebview.api) window.pywebview.api.exit_app();
    } catch (e) {}
}
function onAndroidBack() {
    var now = Date.now();
    // 所有通道、所有判定都刷新时间戳；窗口内重复的一律吞掉返回 true。
    if (now - _lastBackAt < 600) {
        _backTrace('dedup-swallow', true);
        return true;
    }
    _lastBackAt = now;
    var consumed = onAndroidBackInner() === true;
    if (!consumed) {
        // 已到结果列表（根界面）：由这里统一触发退出，不依赖调用方通道，
        // 避免 popstate 与 back-button 双通道竞态导致"有时退不出/有时直接退"。
        _backTrace('root-exit', false);
        _doExit();
    } else {
        _backTrace('consumed', true);
    }
    return consumed;
}
// 实际返回处理（消费优先级：最上层优先）。结果列表 = 根界面：
// 弹窗/图片/抽屉/分组/高级搜索/释义逐层返回；已到结果列表(根)才返回 false → 交给 A 通道退出。
function onAndroidBackInner() {
    // 【v0.1.4】返回键消费优先级（最上层优先）：
    // 1) 错误弹窗
    if ($('errorModal') && $('errorModal').classList.contains('show')) {
        closeErrorModal();
        return true;
    }
    // 2) 图片查看器
    if ($('imageOverlay') && $('imageOverlay').classList.contains('show')) {
        closeImageOverlay();
        return true;
    }
    // 3) 其它弹窗（词典信息 / 新建分组等）
    var openModal = Array.prototype.slice.call(document.querySelectorAll('.modal'))
        .find(function (m) { return m.classList.contains('show'); });
    if (openModal) { closeModals(); return true; }
    // 4) 抽屉
    if ($('drawer') && $('drawer').classList.contains('show')) {
        closeDrawer();
        return true;
    }
    // 5) 二级界面（分组 / 高级搜索）回主界面
    if (subView) {
        restoreMainView();
        return true;
    }
    // 6) 释义视图退回结果列表（绝不退出应用）
    if (document.body.classList.contains('in-entry')) {
        backToResults();
        return true;
    }
    return false;
}
// B 通道：history 兜底。系统全面屏侧滑返回/物理返回键在 WebView 有 history 条目时
// 会先走 popstate（而非 Tauri 的 back-button 事件）。v0.0.9：统一交给 onAndroidBack，
// 这样释义界面(in-entry)下侧滑返回也会先 backToResults() 返回结果列表，而不是直接退出。
window.addEventListener('popstate', function () {
    // 「返回按钮」触发的 history.back() 已经回主界面，这里只消费掉该事件，不再退出。
    if (suppressPopOnce) { suppressPopOnce = false; return; }
    var consumed = false;
    try { consumed = onAndroidBack() === true; } catch (e) {}
    if (consumed) {
        // 消费掉本次返回后压一个占位历史，避免下一次侧滑把 WebView 退到空白页而退出。
        try { history.pushState({ toymdict: 1 }, ''); } catch (e) {}
    }
    // 【v0.2.4】根界面退出已统一收敛到 onAndroidBack 内部的 _doExit()；
    // popstate 这里不再自行 exit_app，避免与 back-button 双通道各退一次、竞态直接退出。
});

// ---------- 顶栏：导航按钮双态（菜单 ↔ 返回） ----------
function onNavClick() {
    if (document.body.classList.contains('in-entry')) backToResults();
    else openDrawer();
}
function openDrawer() { $('drawer').classList.add('show'); $('drawerMask').classList.add('show'); }
function closeDrawer() { $('drawer').classList.remove('show'); $('drawerMask').classList.remove('show'); }

// ---------- 搜索 ----------
// 【v0.1.4 根因修复】此前 v0.1.3 用 keydown + keyup 双通道检测回车，但中文输入法（IME）
// 确认候选词那一次回车的 keydown/keyup 都可能带 isComposing=true / keyCode=229，
// 两个通道都被跳过——所以"启动后回车没反应"。切分组的动作让输入框失焦重获焦点、
// IME 状态复位，之后回车才是干净的 keyCode=13，才"好像能用"。
//
// 正解：把搜索框包进 <form>，用 submit 事件捕获回车。form submit 是浏览器/WebView
// 标准行为：IME 组合中的回车不会 submit，确认候选词后的回车才 submit，覆盖所有输入法。
// keydown/keyup 仅作为物理键盘（无 form submit 行为的极少数 WebView）兜底，
// 与 submit 共享 800ms 去重窗口，确保同一次回车只查一次词。
var _lastEnterSearchAt = 0;
function _fireSearchOnce() {
    var now = Date.now();
    if (now - _lastEnterSearchAt < 800) return false;
    _lastEnterSearchAt = now;
    triggerSearch();
    return true;
}
// form 的 submit：回车主通道（return false 阻止 form 真正提交/页面刷新）
function handleSearchSubmit(e) {
    if (e && e.preventDefault) e.preventDefault();
    _fireSearchOnce();
    $('searchClear').classList.toggle('show', !!$('searchInput').value);
    return false;
}
// keydown/keyup 兜底：只有物理键盘干净的 Enter 才触发；submit 已经触发过则被去重。
function _enterShouldSearch(e) {
    if (!e) return false;
    if ((e.key === 'Enter' || e.keyCode === 13) && !e.isComposing && e.keyCode !== 229) return true;
    return false;
}
function handleSearch(e) {
    if (_enterShouldSearch(e)) {
        if (e.preventDefault) e.preventDefault();
        _fireSearchOnce();
    }
    $('searchClear').classList.toggle('show', !!$('searchInput').value);
}
function handleSearchKeyupOnly(e) {
    if (_enterShouldSearch(e)) _fireSearchOnce();
    $('searchClear').classList.toggle('show', !!$('searchInput').value);
}
function clearSearch() {
    $('searchInput').value = '';
    $('searchClear').classList.remove('show');
    backToResults();
    $('resultList').innerHTML = '';
    $('resultEmpty').style.display = 'block';
    $('resultEmpty').textContent = '输入关键词开始查词';
}
function triggerSearch() {
    var kw = $('searchInput').value.trim();
    if (!kw) return;
    closeDrawer();
    // 普通搜索前清除上一次高级搜索的提示条（v0.0.9）
    var st = $('advResultStatus');
    if (st) { st.style.display = 'none'; st.innerHTML = ''; st.classList.remove('done'); }
    window._advLastStatus = null;
    Promise.resolve(pywebview.api.search(kw, $('variantCheck').checked)).catch(function (e) {
        showError('查词失败', String(e && e.message ? e.message : e), 'error');
    });
}
// 外部查词（分享 / 悬浮窗）入口。
// Kotlin 侧为了等页面与 IPC 就绪会多次调用本函数，所以这里必须幂等：
// 同一次调用（同一个 seq）只真正查一次，否则结果区会被反复重渲染，表现为闪烁。
//   - 返回 true 表示「已处理」，调用方可以停止重试；
//   - 返回 false 表示后端 API 还没就绪，调用方应继续重试。
var _externalSeq = 0;
function externalSearch(keyword, seq) {
    keyword = (keyword || '').trim();
    if (!keyword) return false;
    if (!(window.pywebview && pywebview.api && pywebview.api.search)) return false;
    if (seq && seq === _externalSeq) return true; // 同一次调用的重试，上次已查过
    if (seq) _externalSeq = seq;
    $('searchInput').value = keyword;
    triggerSearch();
    return true;
}

// 后端回调：更新主界面顶栏分组下拉（快速切换用）
function updateUI(data) {
    data = data || {};
    var sel = $('groupSelect');
    if (!sel) return;
    sel.innerHTML = '';
    (data.groups || []).forEach(function (g) {
        var opt = document.createElement('option');
        opt.value = g.name; opt.textContent = g.name;
        if (g.name === data.current) opt.selected = true;
        sel.appendChild(opt);
    });
}
function onGroupChange(name) {
    if (!name) return;
    pywebview.api.switch_group(name);
    backToResults();
}
// 高级搜索界面右上分组下拉：切换搜索范围的分组，刷新下方词典列表。
function onAdvGroupChange(name) {
    if (!name) return;
    advChecked = {};                       // 切分组后清空勾选，避免串组
    Promise.resolve(pywebview.api.switch_group(name)).catch(function () {});
    if (window.pywebview && pywebview.api && pywebview.api.get_advanced_search_dicts) {
        Promise.resolve(pywebview.api.get_advanced_search_dicts()).then(function (dicts) {
            window._advDicts = dicts || [];
            (dicts || []).forEach(function (d) {
                if (!(d.id in advChecked)) advChecked[d.id] = d.checked === true;
            });
            renderAdvDicts(window._advDicts);
        }).catch(function () { renderAdvDicts(); });
    }
}

// ---------- 结果列表 ----------
function updateResults(results) {
    var list = $('resultList');
    list.innerHTML = '';
    $('resultEmpty').style.display = 'none';
    if (!results || !results.length) {
        $('resultEmpty').style.display = 'block';
        $('resultEmpty').textContent = '没有找到相关词条';
        backToResults();
        return;
    }
    results.forEach(function (r, i) {
        var item = document.createElement('div');
        item.className = 'result-item';
        item.onclick = function () {
            document.querySelectorAll('.result-item').forEach(function (el) { el.classList.remove('active'); });
            item.classList.add('active');
            pywebview.api.show_entry(i);
        };
        var key = document.createElement('span');
        key.className = 'result-key';
        key.textContent = r.key;
        var meta = document.createElement('span');
        meta.className = 'result-meta';
        meta.textContent = String(r.sources ? r.sources.length : 0);
        item.appendChild(key);
        item.appendChild(meta);
        list.appendChild(item);
    });
    backToResults();
}

// ---------- 释义视图（结果↔释义共用下部界面） ----------
function showEntryView(key) {
    document.body.classList.add('in-entry');
    $('resultView').style.display = 'none';
    $('entryView').style.display = 'block';
    // 进入释义强制回到顶部：必须在 display:block 之后再设 scrollTop，
    // 元素隐藏时设置无效（backToResults 里那次设置对隐藏的 entryView 不起作用）。
    // 同时把内部内容容器也归零，覆盖某些 WebView 把滚动落在内层的情况。
    var ev = $('entryView');
    try { ev.scrollTop = 0; } catch (e) {}
    try { var ca = $('contentArea'); if (ca) ca.scrollTop = 0; } catch (e) {}
    try { window.scrollTo(0, 0); } catch (e) {}
    // iframe 是懒加载并在 resize 后长高的，下一帧再归零一次，避免高度变化把页面顶到下方。
    try { requestAnimationFrame(function () { ev.scrollTop = 0; }); } catch (e) {}
    // 不再显示「条目名」：桌面端释义区只展示词典正文。
}
function backToResults() {
    document.body.classList.remove('in-entry');
    $('entryView').style.display = 'none';
    $('resultView').style.display = 'block';
    $('entryView').scrollTop = 0;
}

// 释义界面返回：使用 Android 系统原生的全面屏侧滑返回手势（back-button 事件）。
// 不再自定义 touch 手势——系统手势统一由 tauri-bridge.js 的 back-button 监听
// 转调 onAndroidBack()，后者在 in-entry 态先 backToResults() 返回结果列表。

// 后端回调：渲染词条正文（懒加载：只建第一个 iframe，其余展开时建）
function setContent(dictDataArray) {
    backToResults();
    var container = $('contentArea');
    container.innerHTML = '';
    var items = dictDataArray || [];
    if (!window._iframeMsgHandler) {
        window._iframeMsgHandler = function (event) {
            if (!isTrustedMessage(event)) return;
            var data = event.data || {};
            if (data.type === 'resize') {
                var iframe = $(data.id);
                if (iframe && typeof data.height === 'number') iframe.style.height = data.height + 'px';
            } else if (data.type === 'entry-link' && data.word) {
                // 词条内 entry:// 超链接：对齐桌面端，填入搜索框并即时查词。
                var input = $('searchInput');
                if (input) {
                    input.value = data.word;
                    var clear = $('searchClear');
                    if (clear) clear.classList.add('show');
                }
                triggerSearch();
            } else if (data.type === 'open-image' && data.url) {
                // 长按/双击词条图片：进入图片查看器。
                showImageOverlay(data.url);
            } else if (data.type === 'esc') {
                // 焦点在 iframe 内时主窗口收不到键盘事件，由 entry.js 转发。
                if ($('imageOverlay') && $('imageOverlay').classList.contains('show')) closeImageOverlay();
            }
        };
        window.addEventListener('message', window._iframeMsgHandler);
    }
    items.forEach(function (item, index) {
        var details = document.createElement('details');
        details.className = 'dict-block';
        if (index === 0) details.open = true;
        var summary = document.createElement('summary');
        summary.className = 'dict-summary';
        summary.innerText = item.dict_name;
        details.appendChild(summary);
        var wrap = document.createElement('div');
        wrap.className = 'dict-frame-wrap';
        var loaded = false, iframe = null;
        function loadIframe() {
            if (loaded) return;
            loaded = true;
            iframe = document.createElement('iframe');
            iframe.id = 'dict-iframe-' + index;
            iframe.style.height = '200px';
            iframe.setAttribute('frameborder', '0');
            iframe.setAttribute('scrolling', 'no');
            iframe.src = item.url;
            wrap.appendChild(iframe);
        }
        details.addEventListener('toggle', function () {
            if (details.open) {
                loadIframe();
                setTimeout(function () {
                    try { iframe.contentWindow.postMessage('calcHeight', '*'); } catch (e) {}
                }, 120);
            }
        });
        if (index === 0) loadIframe();
        details.appendChild(wrap);
        container.appendChild(details);
    });
    var active = document.querySelector('.result-item.active .result-key');
    showEntryView(active ? active.textContent : '');
}
function isTrustedMessage(event) {
    if (!event) return false;
    var origin = window.TOYMDICT_ORIGIN;
    var o = String(event.origin || '');
    // 悬浮窗里 iframe 与页面同源（http://127.0.0.1:18731），必须放行，
    // 否则 resize/entry-link/open-image 消息全被丢弃。
    return o === origin || o.indexOf('mdx') >= 0 || o.indexOf('127.0.0.1') >= 0;
}

// ---------- 侧边栏动作 ----------
function onDrawerAction(action) {
    closeDrawer();
    if (action === 'import') {
        pywebview.api.open_file();
    } else if (action === 'groups') {
        openGroupView();
    } else if (action === 'advanced') {
        openAdvancedView();
    }
}

// ---------- 词典分组界面（v0.1.0：Tab 切换「全部词典」/「当前分组」） ----------
// 两个界面内容不同、都可操作，对齐桌面端：
//   全部词典：未入组词典，搜索过滤，＋加入，点名称看信息；
//   当前分组：组内词典，置顶/上移/下移/置底/移除，点名称看信息。
var groupTab = 'all';
function openGroupView() {
    $('mainView').style.display = 'none';
    $('groupView').style.display = 'flex';
    pushSubView('group');              // v0.0.5 修复：此前漏掉导致返回键退出应用
    groupTab = 'all';
    switchGroupTab('all');
    pywebview.api.init_group_view();
}
function switchGroupTab(tab) {
    groupTab = tab;
    $('segAll').classList.toggle('active', tab === 'all');
    $('segCurrent').classList.toggle('active', tab === 'current');
    $('paneAll').style.display = tab === 'all' ? 'block' : 'none';
    $('paneCurrent').style.display = tab === 'current' ? 'block' : 'none';
    renderGroupPanel();
}
function renderGroupPanel() {
    if (groupTab === 'current') renderCurrentGroupDicts();
    else renderAllDicts();
}
// 后端回调：缓存分组数据并一次性渲染两个区块
function renderGroupView(allDicts, groups, currentGroup) {
    groups = groups || [];
    // 【v0.1.9】current 为空但仍有分组时，自动指向第一个分组，
    // 保证下拉框选中项与词典列表数据一致（删除当前分组后的刷新兜底）。
    if (!currentGroup && groups.length) currentGroup = groups[0].name;
    window._groupData = { allDicts: allDicts || [], groups: groups, current: currentGroup || '' };
    // 桌面版有两个分组下拉：主界面顶栏 + 分组界面的分组控制区
    ['groupSelect', 'groupSelectGroupView', 'advGroupSelect'].forEach(function (id) {
        var sel = $(id);
        if (!sel) return;
        sel.innerHTML = '';
        (groups || []).forEach(function (g) {
            var opt = document.createElement('option');
            opt.value = g.name; opt.textContent = g.name;
            if (g.name === currentGroup) opt.selected = true;
            sel.appendChild(opt);
        });
        if (!(groups || []).length) {
            var empty = document.createElement('option');
            empty.value = ''; empty.textContent = '（无分组）';
            sel.appendChild(empty);
        }
    });
    renderGroupPanel();
}
// Tab 一「全部词典」：只列出未加入当前分组的词典（对齐桌面版跳过 status==='active'）。
// 未提供上下移动（对未入组词典排序无意义），仅「＋加入」+ 点击名称看信息。
function renderAllDicts() {
    var d = window._groupData || { allDicts: [], groups: [], current: '' };
    var g = (d.groups || []).find(function (x) { return x.name === d.current; });
    var inGroup = g ? (g.dicts || []).map(function (x) { return x.id; }) : [];

    var list = $('groupDictList');
    list.innerHTML = '';
    var rows = (d.allDicts || []).filter(function (item) { return inGroup.indexOf(item.id) < 0; });
    rows.forEach(function (item) { list.appendChild(buildGroupDictRow(item, 'all')); });
    $('groupEmpty').style.display = rows.length ? 'none' : 'block';
    $('groupEmpty').textContent = g && (g.dicts || []).length
        ? '已加入当前分组的词典已隐藏；此处仅显示可加入的词典'
        : '尚未导入词典，请到侧边栏「导入词典」添加';
    filterGroupDicts($('groupDictFilter').value);
}
// Tab 二「当前分组词典」：组内词典，置顶/上移/下移/置底/移除，点击名称看信息。
function renderCurrentGroupDicts() {
    var d = window._groupData || { allDicts: [], groups: [], current: '' };
    var g = (d.groups || []).find(function (x) { return x.name === d.current; });
    var list = $('currentGroupDictList');
    list.innerHTML = '';
    var rows = g ? (g.dicts || []) : [];
    rows.forEach(function (item) { list.appendChild(buildGroupDictRow(item, 'current')); });
    $('currentGroupEmpty').style.display = rows.length ? 'none' : 'block';
    $('currentGroupEmpty').textContent = (g && g.name)
        ? '分组「' + g.name + '」暂无词典，请从上方「全部词典」点 ＋ 加入'
        : '请先新建或选择一个分组';
    // 切换分组后沿用已有过滤词重新过滤，保持过滤框与列表一致
    var cf = $('currentGroupFilter');
    if (cf && cf.value) filterCurrentGroupDicts(cf.value);
}
// 行样式对齐桌面版 renderGroupView：
//   - current：⤒置顶 ↑上移 ↓下移 ⤓置底 ✕移除 + 点击名称看信息
//   - all：仅「＋加入」+ 点击名称看信息（无上下移动）
function buildGroupDictRow(d, tab) {
    var li = document.createElement('li');
    var name = document.createElement('span');
    name.className = 'dict-name';
    name.innerText = d.name || d.id;
    name.title = '点击查看词典信息';
    name.onclick = function (e) { if (e && e.stopPropagation) e.stopPropagation(); pywebview.api.get_dict_info(d.id); };
    var btns = document.createElement('div');
    btns.className = 'btn-group';

    if (tab === 'all') {
        var add = document.createElement('button');
        add.className = 'action-btn add';
        add.innerText = '＋';
        add.title = '加入当前分组';
        add.onclick = function (e) { e.stopPropagation(); pywebview.api.add_dict_to_group(d.id); };
        btns.appendChild(add);
    } else {
        [['⤒', 'top', '置顶'], ['↑', 'up', '上移'], ['↓', 'down', '下移'],
         ['⤓', 'bottom', '置底']].forEach(function (p) {
            var b = document.createElement('button');
            b.className = 'action-btn sort-btn';
            b.innerText = p[0];
            b.title = p[2];
            b.onclick = function (e) { e.stopPropagation(); pywebview.api.move_dict(d.id, p[1]); };
            btns.appendChild(b);
        });
        var rm = document.createElement('button');
        rm.className = 'action-btn remove';
        rm.innerText = '✕';
        rm.title = '从分组移除';
        rm.onclick = function (e) { e.stopPropagation(); pywebview.api.remove_dict_from_group(d.id); };
        btns.appendChild(rm);
    }
    li.appendChild(name); li.appendChild(btns);
    return li;
}
// 「全部词典」区块过滤
function filterGroupDicts(keyword) {
    var kw = (keyword || '').trim().toLowerCase();
    var lis = $('groupDictList').getElementsByTagName('li');
    for (var i = 0; i < lis.length; i++) {
        var nm = lis[i].querySelector('.dict-name');
        lis[i].style.display = (!kw || (nm && nm.textContent.toLowerCase().indexOf(kw) >= 0)) ? '' : 'none';
    }
}
// 「当前分组」过滤（v0.1.2 新增固定过滤框）
function filterCurrentGroupDicts(keyword) {
    var kw = (keyword || '').trim().toLowerCase();
    var list = $('currentGroupDictList');
    if (!list) return;
    var lis = list.getElementsByTagName('li');
    var visible = 0;
    for (var i = 0; i < lis.length; i++) {
        var nm = lis[i].querySelector('.dict-name');
        var show = !kw || (nm && nm.textContent.toLowerCase().indexOf(kw) >= 0);
        lis[i].style.display = show ? '' : 'none';
        if (show) visible++;
    }
    // 过滤命中为 0 时给出提示，避免误以为分组为空
    var empty = $('currentGroupEmpty');
    if (empty) {
        if (lis.length && !visible) {
            empty.style.display = 'block';
            empty.textContent = '没有匹配的词典';
        } else if (lis.length) {
            empty.style.display = 'none';
        } else {
            empty.style.display = 'block';
            var d = window._groupData || {};
            var g = (d.groups || []).find(function (x) { return x.name === d.current; });
            empty.textContent = (g && g.name)
                ? '分组「' + g.name + '」暂无词典，请从「全部词典」点 ＋ 加入'
                : '请先新建或选择一个分组';
        }
    }
}
function confirmDeleteGroup(name) {
    if (!name) { showError('删除分组', '请先选择一个分组', 'warning'); return; }
    if (window.confirm && !window.confirm('确定删除分组「' + name + '」？')) return;
    pywebview.api.delete_group_named(name);
    // 【v0.1.9】删除后主动重拉分组视图，确保切到的第一个分组词典立即刷新，
    // 不依赖后端事件回调时序。
    setTimeout(function () { pywebview.api.init_group_view && pywebview.api.init_group_view(); }, 150);
}
// 「当前分组」删除按钮：删除下拉框当前选中的分组
function onDeleteCurrentGroup() {
    var sel = $('groupSelectGroupView');
    var name = sel ? sel.value : (window._groupData ? window._groupData.current : '');
    confirmDeleteGroup(name);
}

// ---------- 分组弹窗 ----------
function showAddGroupModal() { $('addGroupModal').classList.add('show'); $('newGroupName').value = ''; }
function handleAddGroupKey(e) { if (e.key === 'Enter') confirmAddGroup(); }
function confirmAddGroup() {
    var name = $('newGroupName').value.trim();
    if (!name) return;
    closeModals();
    pywebview.api.add_group(name);
    // 后端 add_group 会回调 renderGroupView；这里主动再拉一次，确保新建分组立即可见
    setTimeout(function () { pywebview.api.init_group_view && pywebview.api.init_group_view(); }, 150);
}
function showDictInfoModal(title, body) {
    $('dictInfoTitle').textContent = title || '词典信息';
    // 对齐桌面端：后端生成的是完整 HTML（含描述 iframe 的 srcdoc、技术参数列表），
    // 必须用 innerHTML 渲染，不能用 textContent（否则显示为纯文本标签）。
    $('dictInfoBody').innerHTML = body || '';
    $('dictInfoModal').classList.add('show');
}
function closeModals() {
    document.querySelectorAll('.modal').forEach(function (m) { m.classList.remove('show'); });
}

// ---------- 错误弹窗（Esc 优先关闭它） ----------
function showError(title, message, level) {
    $('errorModalTitle').textContent = title || '提示';
    $('errorModalBody').textContent = message || '';
    $('errorModal').classList.add('show');
}
function closeErrorModal() { $('errorModal').classList.remove('show'); }
document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if ($('errorModal').classList.contains('show')) { closeErrorModal(); return; }
    if ($('imageOverlay').classList.contains('show')) { closeImageOverlay(); return; }
    var open = Array.prototype.slice.call(document.querySelectorAll('.modal'))
        .find(function (m) { return m.classList.contains('show'); });
    if (open) closeModals();
});

// ---------- 高级搜索（对齐桌面端：过滤框 + 当前分组列表 + 结果回主列表） ----------
var advScope = 'entry';
var advChecked = {};
var advResultCount = 0;
function openAdvancedView() {
    $('mainView').style.display = 'none';
    $('advancedView').style.display = 'flex';
    pushSubView('advanced');
    // v0.1.2：右上改为分组下拉框，先拉取分组数据填充它（同时刷新主/分组下拉）。
    if (window.pywebview && pywebview.api && pywebview.api.init_group_view) {
        Promise.resolve(pywebview.api.init_group_view()).catch(function () {});
    }
    // 对齐桌面版：后端 get_advanced_search_dicts 直接返回当前分组词典数组，
    // 必须用 .then 接收并渲染；v0.0.7 误用 .catch 丢弃返回值导致列表永远为空。
    if (window.pywebview && pywebview.api && pywebview.api.get_advanced_search_dicts) {
        pywebview.api.get_advanced_search_dicts().then(function (dicts) {
            window._advDicts = dicts || [];
            (dicts || []).forEach(function (d) {
                if (!(d.id in advChecked)) advChecked[d.id] = d.checked === true;
            });
            renderAdvDicts(window._advDicts);
        }).catch(function () { renderAdvDicts(); });
    } else {
        renderAdvDicts();
    }
}
function onAdvScope(scope) {
    advScope = scope;
    $('advScopeEntry').classList.toggle('active', scope === 'entry');
    $('advScopeFull').classList.toggle('active', scope === 'fulltext');
}
function handleAdvKey(e) { if (e.key === 'Enter') startAdvanced(); }
function renderAdvDicts(dicts) {
    if (dicts) window._advDicts = dicts || [];
    var box = $('advDictList');
    if (!box) return;
    var filter = $('advDictFilter');
    var kw = ((filter && filter.value) || '').trim().toLowerCase();
    box.innerHTML = '';
    var all = window._advDicts || [];
    if (!all.length) {
        var empty = document.createElement('div');
        empty.className = 'adv-empty';
        empty.textContent = '当前分组没有词典，请先在「词典分组」中添加。';
        box.appendChild(empty);
        updateAdvCount();
        return;
    }
    all.forEach(function (d) {
        if (!(d.id in advChecked)) advChecked[d.id] = d.checked === true;
        var row = document.createElement('label');
        row.className = 'adv-dict-item';
        // 过滤只影响显示，不改变勾选状态。
        if (kw && String(d.name).toLowerCase().indexOf(kw) < 0) row.style.display = 'none';
        var cb = document.createElement('input');
        cb.type = 'checkbox'; cb.checked = advChecked[d.id];
        cb.onchange = function () { advChecked[d.id] = cb.checked; updateAdvCount(); };
        var nm = document.createElement('span'); nm.textContent = d.name;
        row.appendChild(cb); row.appendChild(nm);
        box.appendChild(row);
    });
    updateAdvCount();
}
function advSelectAll(v) {
    (window._advDicts || []).forEach(function (d) { advChecked[d.id] = v; });
    renderAdvDicts();
}
function updateAdvCount() {
    var el = $('advSelectedCount');
    if (!el) return;
    var all = window._advDicts || [];
    var n = all.filter(function (d) { return advChecked[d.id]; }).length;
    el.textContent = '已选 ' + n + ' / ' + all.length + ' 本';
}
function startAdvanced() {
    var pattern = $('advPattern').value.trim();
    if (!pattern) { showError('高级搜索', '请输入搜索表达式', 'warning'); return; }
    var ids = (window._advDicts || [])
        .filter(function (d) { return advChecked[d.id]; })
        .map(function (d) { return d.id; });
    if (!ids.length) { showError('高级搜索', '请至少勾选一本词典', 'warning'); return; }

    // 立即回到主界面结果列表，后端流式结果直接写进 resultList。
    restoreMainView();
    backToResults();
    $('resultEmpty').style.display = 'none';
    $('advResultStatus').style.display = 'block';

    pywebview.api.advanced_search(pattern, advScope, $('advVariantCheck').checked, ids)
        .then(function (res) {
            if (res && res.ok === false) {
                $('advResultStatus').style.display = 'none';
                showError('高级搜索', res.error || '启动失败', 'warning');
            }
        })
        .catch(function (e) {
            $('advResultStatus').style.display = 'none';
            showError('高级搜索', String(e && e.message ? e.message : e), 'error');
        });
}
// 后端开始扫描：expanded 为字符串；顶部「清空」按钮调用时无参数。
function clearAdvancedResults(expanded) {
    var list = $('resultList');
    var status = $('advResultStatus');
    if (typeof expanded !== 'string') {
        if (list) list.innerHTML = '';
        advResultCount = 0;
        window._advLastStatus = null;
        if (status) status.style.display = 'none';
        $('resultEmpty').style.display = 'block';
        $('resultEmpty').textContent = '输入关键词开始查词';
        // 仅清空前端列表；后端没有注册 clear_advanced_results 命令。
        if (pywebview.api.clear_advanced_results) {
            pywebview.api.clear_advanced_results().catch(function () {});
        }
        return;
    }
    list.innerHTML = '';
    advResultCount = 0;
    window._advLastStatus = null;
    $('resultEmpty').style.display = 'none';
    status.style.display = 'block';
    status.classList.remove('done');
    status.innerHTML = '';
    var first = document.createElement('div');
    first.textContent = '高级搜索中… 正在扫描词典';
    var expr = document.createElement('div');
    expr.style.cssText = 'opacity:.75;font-size:12px;';
    expr.textContent = '实际表达式：' + expanded;
    var stop = document.createElement('span');
    stop.className = 'adv-stop';
    stop.textContent = '停止';
    stop.onclick = function () {
        if (pywebview.api.cancel_advanced_search) pywebview.api.cancel_advanced_search();
    };
    status.appendChild(first); status.appendChild(expr); status.appendChild(stop);
}
function appendAdvancedResults(items) {
    var list = $('resultList');
    if (!list) return;
    (items || []).forEach(function (r) {
        // 索引必须与后端 state.results 的 push 顺序一致。
        var idx = advResultCount++;
        var item = document.createElement('div');
        item.className = 'result-item adv-result';
        // 后端已把每条命中 push 进 state.results，索引与 idx 对齐；直接走 show_entry 命令。
        item.onclick = function () {
            document.querySelectorAll('.result-item').forEach(function (el) { el.classList.remove('active'); });
            item.classList.add('active');
            pywebview.api.show_entry(idx);
        };
        var key = document.createElement('span');
        key.className = 'result-key';
        key.textContent = r.key;
        item.appendChild(key);
        list.appendChild(item);
    });
    $('resultEmpty').style.display = 'none';
}
function updateAdvancedStatus(done, total, hits) {
    window._advLastStatus = { done: done, total: total, hits: hits };
    var status = $('advResultStatus');
    if (!status) return;
    var finished = done >= total;
    status.classList.toggle('done', finished);
    var first = status.querySelector('div');
    if (first) {
        first.textContent = finished
            ? '高级搜索完成：' + done + ' 本词典，命中 ' + hits + ' 条'
            : '高级搜索中… 已完成 ' + done + ' / ' + total + ' 本词典，命中 ' + hits + ' 条';
    }
    var stop = status.querySelector('.adv-stop');
    if (stop) stop.style.display = finished ? 'none' : '';
}
function finishAdvancedStatus() {
    var status = $('advResultStatus');
    if (!status) return;
    status.classList.add('done');
    var s = window._advLastStatus || {};
    var first = status.querySelector('div');
    if (first) {
        first.textContent = s.hits
            ? '高级搜索完成：命中 ' + s.hits + ' 条'
            : '高级搜索完成：未找到匹配项';
    }
    var stop = status.querySelector('.adv-stop');
    if (stop) stop.style.display = 'none';
    if (!advResultCount) {
        $('resultEmpty').style.display = 'block';
        $('resultEmpty').textContent = '没有找到相关词条';
    }
}

// ---------- 图片预览：自由拖动 + 双指缩放 + 按钮缩放 + 双击复位 ----------
(function imageViewer() {
    var overlay, img, label;
    var scale = 1, tx = 0, ty = 0;          // 当前变换
    var MIN = 0.25, MAX = 8;
    var pointers = {};                        // 活跃触点 id -> {x,y}
    var pointerCount = 0;
    var lastSingle = null;                     // 单指拖动上一位置
    var pinchStart = null;                     // 双指起始：距离 + 中心 + 当时 scale/tx/ty
    var lastTap = 0;

    function init() {
        overlay = $('imageOverlay');
        img = $('imageOverlayImg');
        label = $('imgZoomLabel');
        if (!overlay || !img) return;
        overlay.setAttribute('tabindex', '-1');
        bindToolbar();
        bindPointers();
    }

    function apply() {
        if (!img) return;
        img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
        if (label) label.textContent = Math.round(scale * 100) + '%';
    }
    function clampScale(s) { return Math.max(MIN, Math.min(s, MAX)); }
    function reset() { scale = 1; tx = 0; ty = 0; apply(); }
    function zoomBy(factor, cx, cy) {
        var prev = scale;
        scale = clampScale(scale * factor);
        var k = scale / prev;
        // 以 (cx,cy)（相对图片中心）为锚点缩放，保持该点不动
        if (typeof cx === 'number' && typeof cy === 'number') {
            tx = cx - (cx - tx) * k;
            ty = cy - (cy - ty) * k;
        }
        apply();
    }

    window.showImageOverlay = function (url) {
        if (!url) return;
        if (!overlay) init();
        if (!img) return;
        img.src = url;
        reset();
        overlay.classList.add('show');
        try { overlay.focus(); } catch (e) {}
    };
    window.closeImageOverlay = function () {
        if (!overlay) return;
        overlay.classList.remove('show');
        img.removeAttribute('src');   // 置空 src 会把当前页面 URL 当图片，故用 removeAttribute
        pointers = {}; pointerCount = 0; lastSingle = null; pinchStart = null;
        reset();
    };

    function bindToolbar() {
        var bar = overlay.querySelector('.img-toolbar');
        if (!bar) return;
        bar.addEventListener('click', function (e) {
            var act = e.target.getAttribute('data-act');
            if (act === 'close') return window.closeImageOverlay();
            if (act === 'zoom-in') zoomBy(1.25);
            else if (act === 'zoom-out') zoomBy(1 / 1.25);
            else if (act === 'reset') reset();
        });
    }

    function center() {
        var r = overlay.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    function dist(a, b) { return Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)); }
    function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    function pts() { var arr = []; for (var k in pointers) arr.push(pointers[k]); return arr; }

    function bindPointers() {
        // 【v0.1.3 修复】
        // 1) 工具栏按钮区（+/−/✕）不接手势：此前 overlay 的 touchstart/touchend
        //    preventDefault() 吞掉了按钮的 click，导致 +-✕ 全部失效。
        // 2) 双击复位只在「单指轻点、无位移、无缩放」时生效：此前双指缩放第一指
        //    抬起把 lastTap 置为当前时间，第二指抬起(pointerCount=0)在 300ms 内被
        //    误判为双击 → reset()，所以「松手立刻恢复」。
        var gestureMoved = false;   // 本次手势是否发生过有效位移/缩放
        var multiTouch = false;     // 本次手势是否出现过双指
        function onToolbar(t) {
            var bar = overlay.querySelector('.img-toolbar');
            return !!(bar && t && bar.contains(t));
        }

        overlay.addEventListener('touchstart', function (e) {
            if (!overlay.classList.contains('show')) return;
            if (onToolbar(e.target)) return; // 让按钮收到 click
            var before = pts().length;
            for (var i = 0; i < e.changedTouches.length; i++) {
                var t = e.changedTouches[i];
                pointers[t.identifier] = { x: t.clientX, y: t.clientY };
            }
            var arr = pts();
            if (arr.length === 1) {
                // 全新单指按下：重置本次手势标记
                if (before === 0) { gestureMoved = false; multiTouch = false; }
                lastSingle = { x: arr[0].x, y: arr[0].y };
                pinchStart = null;
            } else if (arr.length >= 2) {
                multiTouch = true;
                lastSingle = null;
                var c = center();
                pinchStart = {
                    d: dist(arr[0], arr[1]),
                    cx: mid(arr[0], arr[1]).x - c.x,
                    cy: mid(arr[0], arr[1]).y - c.y,
                    scale: scale, tx: tx, ty: ty
                };
            }
            e.preventDefault();
        }, { passive: false });

        overlay.addEventListener('touchmove', function (e) {
            if (!overlay.classList.contains('show')) return;
            if (onToolbar(e.target)) return;
            for (var i = 0; i < e.changedTouches.length; i++) {
                var t = e.changedTouches[i];
                if (pointers[t.identifier]) pointers[t.identifier] = { x: t.clientX, y: t.clientY };
            }
            var arr = pts();
            if (arr.length === 1 && lastSingle) {
                var dx = arr[0].x - lastSingle.x, dy = arr[0].y - lastSingle.y;
                if (Math.abs(dx) + Math.abs(dy) > 1) gestureMoved = true;
                tx += dx; ty += dy;
                lastSingle = { x: arr[0].x, y: arr[0].y };
                apply();
            } else if (arr.length >= 2 && pinchStart) {
                var d = dist(arr[0], arr[1]);
                var newScale = clampScale(pinchStart.scale * (d / (pinchStart.d || 1)));
                if (Math.abs(newScale - scale) > 0.001 || Math.abs(d - pinchStart.d) > 1) gestureMoved = true;
                var k = newScale / pinchStart.scale;
                tx = pinchStart.cx - (pinchStart.cx - pinchStart.tx) * k;
                ty = pinchStart.cy - (pinchStart.cy - pinchStart.ty) * k;
                scale = newScale;
                apply();
            }
            e.preventDefault();
        }, { passive: false });

        function finishGesture() {
            var arr = pts();
            if (arr.length === 0) {
                // 手势完全结束：只有「单指轻点、无位移、无缩放」才参与双击复位。
                if (!multiTouch && !gestureMoved) {
                    var now = Date.now();
                    if (now - lastTap < 300) { reset(); lastTap = 0; }
                    else lastTap = now;
                } else {
                    lastTap = 0; // 缩放/拖动后不留下双击候选，避免误复位
                }
                lastSingle = null; pinchStart = null;
            } else if (arr.length === 1 && !multiTouch) {
                lastSingle = { x: arr[0].x, y: arr[0].y };
                pinchStart = null;
            }
        }
        overlay.addEventListener('touchend', function (e) {
            if (!overlay.classList.contains('show')) return;
            if (onToolbar(e.target)) return;
            for (var i = 0; i < e.changedTouches.length; i++) delete pointers[e.changedTouches[i].identifier];
            pointerCount = e.touches.length;
            finishGesture();
            e.preventDefault();
        }, { passive: false });
        overlay.addEventListener('touchcancel', function (e) {
            for (var i = 0; i < e.changedTouches.length; i++) delete pointers[e.changedTouches[i].identifier];
            pointerCount = e.touches.length;
            gestureMoved = true; multiTouch = true; // 取消的手势不做双击判定
            finishGesture();
        }, { passive: true });

        // 鼠标拖动（桌面/模拟器）
        var dragging = false, mx = 0, my = 0;
        img.addEventListener('mousedown', function (e) {
            dragging = true; mx = e.clientX; my = e.clientY;
            img.style.cursor = 'grabbing';
        });
        window.addEventListener('mousemove', function (e) {
            if (!dragging) return;
            tx += e.clientX - mx; ty += e.clientY - my;
            mx = e.clientX; my = e.clientY;
            apply();
        });
        window.addEventListener('mouseup', function () {
            if (dragging) { dragging = false; img.style.cursor = ''; }
        });
        // 滚轮缩放（以指针为锚）
        overlay.addEventListener('wheel', function (e) {
            if (!overlay.classList.contains('show')) return;
            e.preventDefault();
            var c = center();
            zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - c.x, e.clientY - c.y);
        }, { passive: false });
    }

    init();
})();
