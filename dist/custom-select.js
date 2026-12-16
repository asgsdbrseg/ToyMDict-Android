/**
 * 全局自绘下拉：把原生 <select> 换成「select 作数据源 + 页面内按钮/弹层」。
 *
 * 为什么不用原生下拉：Tauri 悬浮窗是 TYPE_APPLICATION_OVERLAY 窗口，WebView 的
 * 原生 select 列表要开一个 panel 子窗口，overlay 窗口拿不到合法的 Activity token，
 * 弹层被 WindowManager 拒绝 → 点了没反应、onchange 永不触发。
 * 页面内渲染与宿主窗口类型无关，主界面与悬浮窗共用这一套代码。
 *
 * 用法：无需改 HTML，脚本加载后自动增强所有 <select>；
 * 原有 onchange / id / value 语义完全保留，只是交互层换了实现。
 */
(function () {
    'use strict';

    var openPopup = null;
    var openBackdrop = null;

    function closePopup() {
        if (openPopup) {
            if (openPopup.parentNode) openPopup.parentNode.removeChild(openPopup);
            openPopup = null;
        }
        if (openBackdrop) {
            if (openBackdrop.parentNode) openBackdrop.parentNode.removeChild(openBackdrop);
            openBackdrop = null;
        }
    }

    function buildPopup(sel) {
        var pop = document.createElement('div');
        pop.className = 'cs-popup';
        pop.__csFor = sel;

        var opts = sel.options;
        if (!opts.length) {
            var none = document.createElement('div');
            none.className = 'cs-item';
            none.textContent = '（无分组）';
            pop.appendChild(none);
            return pop;
        }
        for (var i = 0; i < opts.length; i++) {
            (function (opt) {
                var item = document.createElement('div');
                item.className = 'cs-item' + (opt.selected ? ' active' : '');
                item.textContent = opt.textContent;
                item.addEventListener('click', function (e) {
                    e.preventDefault();
                    e.stopPropagation();
                    var changed = sel.value !== opt.value;
                    sel.value = opt.value;
                    closePopup();
                    // 仍然是原生的 change 语义，内联 onchange 与 addEventListener 都能收到。
                    if (changed) sel.dispatchEvent(new Event('change', { bubbles: true }));
                });
                pop.appendChild(item);
            })(opts[i]);
        }
        return pop;
    }

    function position(pop, trigger) {
        var r = trigger.getBoundingClientRect();
        var w = Math.max(Math.round(r.width), 132);
        pop.style.width = w + 'px';
        var vw = window.innerWidth || document.documentElement.clientWidth;
        var left = Math.min(Math.max(8, Math.round(r.left)), Math.max(8, vw - w - 8));
        pop.style.left = left + 'px';
        var top = Math.round(r.bottom) + 6;
        pop.style.top = top + 'px';
        // 下方放不下就翻到按钮上方
        var h = pop.offsetHeight;
        var vh = window.innerHeight || document.documentElement.clientHeight;
        if (top + h > vh - 8) {
            pop.style.top = Math.max(8, Math.round(r.top) - h - 6) + 'px';
        }
    }

    function openFor(sel, trigger) {
        closePopup();
        // 全屏透明遮罩：词条正文在 iframe 里，点它时事件不会冒泡到本文档，
        // 仅靠 document 的 click 监听关不掉弹层。遮罩盖住整个页面（含 iframe），
        // 点任意位置都能命中并关闭。
        var backdrop = document.createElement('div');
        backdrop.className = 'cs-backdrop';
        backdrop.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            closePopup();
        });
        document.body.appendChild(backdrop);
        openBackdrop = backdrop;

        var pop = buildPopup(sel);
        document.body.appendChild(pop);
        position(pop, trigger);
        openPopup = pop;
    }

    function syncTrigger(sel) {
        var trigger = sel.__csTrigger;
        if (!trigger) return;
        var opt = sel.options[sel.selectedIndex];
        trigger.textContent = opt ? opt.textContent : '';
    }

    function enhance(sel) {
        if (!sel || sel.__csReady) return;
        sel.__csReady = true;

        // 原生 select 留在原地当数据源（视觉隐藏、不接收指针），
        // 外面套一层 wrap 承接布局尺寸，按钮盖在上面。
        var wrap = document.createElement('span');
        wrap.className = 'cs-wrap';
        if (sel.parentNode) sel.parentNode.insertBefore(wrap, sel);
        wrap.appendChild(sel);

        var trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'cs-trigger';
        trigger.setAttribute('aria-haspopup', 'listbox');
        wrap.appendChild(trigger);

        sel.__csTrigger = trigger;
        syncTrigger(sel);

        trigger.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (openPopup && openPopup.__csFor === sel) { closePopup(); return; }
            openFor(sel, trigger);
        });

        // 后端更新分组后 app.js 会重建 options，这里跟着同步按钮文字。
        if (window.MutationObserver) {
            new MutationObserver(function () { syncTrigger(sel); })
                .observe(sel, { childList: true, subtree: true });
        }
        sel.addEventListener('change', function () { syncTrigger(sel); });
    }

    function enhanceAll() {
        var list = document.querySelectorAll('select');
        for (var i = 0; i < list.length; i++) enhance(list[i]);
    }

    document.addEventListener('click', function (e) {
        if (openPopup && openPopup.contains(e.target)) return;
        if (e.target && e.target.closest && e.target.closest('.cs-trigger')) return;
        closePopup();
    }, true);
    window.addEventListener('resize', closePopup);
    window.addEventListener('orientationchange', closePopup);

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', enhanceAll);
    } else {
        enhanceAll();
    }
    // 供动态插入的 select 或需要重新增强的场景调用。
    window.__csEnhanceAll = enhanceAll;
})();
