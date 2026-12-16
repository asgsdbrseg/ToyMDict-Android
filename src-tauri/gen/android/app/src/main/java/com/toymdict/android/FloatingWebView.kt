package com.toymdict.android

import android.annotation.SuppressLint
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.atomic.AtomicInteger

/**
 * 悬浮查词卡片：把 Tauri 主 WebView 放进本 Activity 的 content 里，窗口整体透明。
 *
 * 设计要点：
 *   - 卡片只是 Activity 内容里的一块圆角布局，四周透明区域露出调用方应用，
 *     点空白处即关闭；不涉及系统悬浮窗，因此不需要悬浮窗权限；
 *   - 卡片与主界面共用同一个 WebView 对象：Tauri 的 IPC（addJavascriptInterface
 *     绑定在 WebView 上）与 JS 上下文原样保留，两边共用一套前端；
 *   - 窗口透明由主题（冷启动）或运行时改背景（热启动）完成，不做窗口层级操作。
 *
 * 代价：卡片显示期间它就是一个持有焦点的 Activity 窗口，触摸不会穿透到下层应用；
 * 这是透明 Activity 路线的固有特性，词典类应用的划词卡片普遍如此。
 */
object FloatingWebView {

    private var webView: WebView? = null
    private var activity: MainActivity? = null
    private var container: FrameLayout? = null      // 全屏透明根：关闭热区 + 卡片
    private var card: LinearLayout? = null
    private var floating = false

    private var lastQuery: String = ""
    private var attachRetry: Int = 0                 // 等 wry 把 WebView 挂进视图树的重试计数
    private var restorePending = false               // 关闭卡片后待恢复主界面（等退到后台再做）
    private val searchSeq = AtomicInteger(0)         // 查词序号：前端据此对同一次调用的重试去重
    private val main = Handler(Looper.getMainLooper())

    // 卡片显示期间每 800ms 恢复 WebView：Activity 退到后台时系统会 pause WebView，
    // 会把查词回调与点击一起冻住。停止于 close()。
    private val keepAlive = object : Runnable {
        override fun run() {
            if (floating) {
                resumeWebView()
                main.postDelayed(this, 800)
            }
        }
    }

    fun attach(wv: WebView, act: MainActivity) {
        webView = wv
        activity = act
    }

    fun isAttached(): Boolean = webView != null && activity != null

    fun isFloating(): Boolean = floating

    /**
     * 热路径入口：进程已运行、主 WebView 已就绪时直接把卡片铺出来，
     * 不额外启动任何 Activity。返回 false 表示需要走冷启动路径。
     */
    fun tryHotFloat(q: String): Boolean {
        val act = activity ?: return false
        if (act.isFinishing || act.isDestroyed) return false
        if (webView == null) return false
        main.post { float(q) }
        return true
    }

    /** 窗口临时置透明：用于已在前台/后台的 Activity 直接转为卡片形态。 */
    fun makeTransient(act: MainActivity) {
        try {
            act.window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            act.window.decorView.setBackgroundColor(Color.TRANSPARENT)
        } catch (_: Exception) {}
    }

    /** 恢复 WebView 运行：抵消 Activity 切后台对 WebView 的暂停。 */
    fun resumeWebView() {
        webView?.let { wv ->
            try { wv.onResume() } catch (_: Exception) {}
        }
    }

    /** 外部查词入口。 */
    fun float(query: String) {
        val q = query.trim()
        if (q.isNotBlank()) lastQuery = q
        val act = activity
        val wv = webView
        if (act == null || wv == null) {
            main.postDelayed({ float(q) }, 200) // WebView 尚未创建的冷启动竞态
            return
        }
        if (act.isFinishing || act.isDestroyed) return

        // wry 在 onWebViewCreate 返回之后才 setContentView(webView)。若此刻 WebView 还没
        // 挂进视图树，说明来得太早，稍等重试（有上限，避免死循环）。
        if (!floating && wv.parent == null && attachRetry++ < 12) {
            main.postDelayed({ float(q) }, 40)
            return
        }
        attachRetry = 0

        if (floating && container != null) {
            triggerSearch(q.ifBlank { lastQuery })   // 已在卡片形态：只换词
            return
        }

        show(act, wv)
        triggerSearch(q.ifBlank { lastQuery })

        main.removeCallbacks(keepAlive)
        main.post(keepAlive)
    }

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    private fun show(act: MainActivity, wv: WebView) {
        // 1) 把 WebView 从原视图树摘下（不 destroy，保留 JS/IPC 上下文）。
        (wv.parent as? ViewGroup)?.removeView(wv)

        // 2) 窗口整体透明：卡片外露出的就是调用方应用。
        try {
            act.window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            act.window.decorView.setBackgroundColor(Color.TRANSPARENT)
        } catch (_: Exception) {}

        // 3) 全屏透明根：点卡片以外区域即关闭。
        val root = FrameLayout(act).apply { setBackgroundColor(Color.TRANSPARENT) }
        container = root
        val dismiss = View(act).apply {
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener { close() }
        }
        root.addView(dismiss, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))

        // 4) 卡片：标题栏（可拖动 + 关闭）+ WebView。
        val cardView = LinearLayout(act).apply { orientation = LinearLayout.VERTICAL }
        card = cardView
        cardView.background = GradientDrawable().apply {
            setColor(Color.rgb(0xFA, 0xFA, 0xFA))
            cornerRadius = dp(12f).toFloat()
        }
        cardView.elevation = dp(8f).toFloat()
        cardView.setOnClickListener { } // 卡片自身消费点击，不透传到关闭热区
        cardView.addView(createTitleBar(), LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(42f)))
        cardView.addView(wv, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        // WebView 自身默认白底会遮住卡片圆角与四周透明区，卡片里必须透明。
        wv.setBackgroundColor(Color.TRANSPARENT)
        // 先不显示：冷启动时页面还在解析，若此刻可见，会先按默认安全区排一次版，
        // 等卡片标记注入后才归零，用户看到的就是「先有大空隙再消失」。
        wv.visibility = View.INVISIBLE
        // 卡片顶部自带标题栏并已避开状态栏，页面内不再需要安全区留白。
        // 冷启动时页面还在加载、document.body 尚不存在，所以挂到 documentElement 上
        // 并轮询兜底，保证页面就绪后类名一定在。
        applyCardClass(wv, true)

        val dm = act.resources.displayMetrics
        val cardW = (dm.widthPixels * 0.96f).toInt()
        val cardH = (dm.heightPixels * 0.62f).toInt()
        val cardLp = FrameLayout.LayoutParams(cardW, cardH).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            // 紧贴状态栏下方，而不是按屏幕比例留白
            topMargin = statusBarHeight(act) + dp(8f)
        }
        root.addView(cardView, cardLp)

        // 5) 卡片直接作为 Activity 的 content：不经过 WindowManager，不需要悬浮窗权限。
        act.setContentView(root)
        floating = true
        resumeWebView()
        // 必须等卡片状态置位之后再开始轮询，否则会被自身的「已关闭」判断拦下。
        revealWhenReady(wv, 0)
    }

    /** 标题栏：拖动移动卡片 + 关闭按钮。 */
    private fun createTitleBar(): View {
        val act = activity!!
        val bar = FrameLayout(act).apply { setBackgroundColor(Color.rgb(0xEE, 0xEE, 0xEE)) }
        val title = TextView(act).apply {
            text = "ToyMDict · 悬浮查词"
            textSize = 14f
            setTextColor(Color.rgb(0x33, 0x33, 0x33))
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12f), 0, dp(48f), 0)
        }
        bar.addView(title, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.MATCH_PARENT,
            Gravity.CENTER_VERTICAL))
        val closeBtn = ImageButton(act).apply {
            setImageResource(android.R.drawable.ic_menu_close_clear_cancel)
            background = null
            setOnClickListener { close() }
            contentDescription = "关闭悬浮窗"
        }
        bar.addView(closeBtn, FrameLayout.LayoutParams(
            dp(40f), FrameLayout.LayoutParams.MATCH_PARENT,
            Gravity.END or Gravity.CENTER_VERTICAL))

        var startX = 0f; var startY = 0f; var baseTx = 0f; var baseTy = 0f
        bar.setOnTouchListener { _, ev ->
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> {
                    startX = ev.rawX; startY = ev.rawY
                    baseTx = card?.translationX ?: 0f
                    baseTy = card?.translationY ?: 0f
                }
                MotionEvent.ACTION_MOVE -> {
                    card?.translationX = baseTx + (ev.rawX - startX)
                    card?.translationY = baseTy + (ev.rawY - startY)
                }
            }
            false
        }
        return bar
    }

    /**
     * 关闭卡片：回到调用方应用。
     *
     * 恢复主界面内容会带来一帧不透明背景，若在前台做就会「闪一下白/灰」。
     * 因此这里先把卡片藏掉（窗口保持透明，露出用户自己的应用），再把任务退到后台，
     * 等内容不可见之后才挂回主界面并恢复不透明窗口。
     */
    fun close() {
        if (!floating) return
        val act = activity
        main.removeCallbacks(keepAlive)
        floating = false
        card?.visibility = View.GONE          // 透明窗口 + 无卡片 = 用户自己的应用
        try { act?.moveTaskToBack(true) } catch (_: Exception) {}
        restorePending = true
        main.postDelayed({ restoreMainContent() }, 350)
    }

    /** 退到后台之后恢复主界面内容与不透明窗口；期间若又触发查词则放弃恢复。 */
    private fun restoreMainContent() {
        if (!restorePending) return
        restorePending = false
        if (floating) return                     // 已经重新进入卡片形态
        val act = activity ?: return
        val wv = webView ?: return
        if (act.isFinishing || act.isDestroyed) return
        // 恢复主界面时要把安全区留白还回去（原先是全屏 edge-to-edge 布局）。
        applyCardClass(wv, false)
        attachAsMainContent(act, wv)
        try {
            act.window.setBackgroundDrawable(ColorDrawable(Color.rgb(0xFA, 0xFA, 0xFA)))
            act.window.decorView.setBackgroundColor(Color.rgb(0xFA, 0xFA, 0xFA))
        } catch (_: Exception) {}
        container = null
        card = null
    }

    /**
     * 防白屏兜底：从最近任务/桌面回到主界面时调用。
     * 若关闭后还没来得及恢复（用户在 350ms 内就回到前台），这里立刻补上，
     * 否则会看到一帧全透明的空窗口。
     */
    fun ensureContent(act: MainActivity) {
        if (restorePending) {
            restoreMainContent()
            return
        }
        val wv = webView ?: return
        if (floating) return
        val p = wv.parent
        if (p != null && p !== container) return
        attachAsMainContent(act, wv)
    }

    /**
     * 把 WebView 挂回主界面 content。
     *
     * 卡片里 WebView 用的是 LinearLayout 的 weight 布局参数；直接 setContentView 虽然
     * 会覆盖参数，但换出再换回时 Chromium 的渲染图块可能停在旧尺寸上不重绘（真机表现为
     * 整屏白、仍有滚动条）。这里显式重置为铺满并强制重排重绘，确保内容重新画出来。
     */
    private fun attachAsMainContent(act: MainActivity, wv: WebView) {
        (wv.parent as? ViewGroup)?.removeView(wv)
        wv.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        wv.visibility = View.VISIBLE
        // 主界面下 WebView 铺满窗口，背景必须不透明，否则透明窗口会露出桌面。
        wv.setBackgroundColor(Color.WHITE)
        act.setContentView(wv)
        wv.requestLayout()
        wv.invalidate()
        resumeWebView()
    }

    /** 前端查词：走主界面自己的 externalSearch → triggerSearch → IPC 链路。 */
    private fun triggerSearch(query: String) {
        if (query.isBlank()) return
        val wv = webView ?: return
        // 同一序号的重试由前端幂等掉：一次查词只真正执行一次，
        // 避免结果区被重复重渲染（用户看到的就是内容连闪）。
        searchSeq.incrementAndGet()
        val seq = searchSeq.get()
        val js = "(function(){try{return window.externalSearch(${jsString(query)},$seq)?'1':'0'}catch(e){return '0'}})()"
        // 页面/IPC 可能尚未就绪（冷启动尤甚）：仅当前端明确回 '1'（已处理）才停止重试。
        fun attempt(n: Int) {
            try {
                wv.evaluateJavascript(js) { result ->
                    val handled = result != null && result.contains("1")
                    if (!handled && n + 1 < 8) main.postDelayed({ attempt(n + 1) }, 300)
                }
            } catch (_: Exception) {
                if (n + 1 < 8) main.postDelayed({ attempt(n + 1) }, 300)
            }
        }
        attempt(0)
    }

    private fun jsString(s: String): String {
        val out = StringBuilder("\"")
        for (c in s) when (c) {
            '\\' -> out.append("\\\\")
            '"' -> out.append("\\\"")
            '\n' -> out.append("\\n")
            '\r' -> out.append("\\r")
            else -> out.append(c)
        }
        out.append("\"")
        return out.toString()
    }

    private fun dp(value: Float): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, activity?.resources?.displayMetrics).toInt()

    /** 状态栏高度：卡片要贴在它下面，用屏幕比例会偏低。 */
    private fun statusBarHeight(act: MainActivity): Int {
        val resId = act.resources.getIdentifier("status_bar_height", "dimen", "android")
        return if (resId > 0) act.resources.getDimensionPixelSize(resId) else dp(24f)
    }

    /** 给页面打/撤卡片标记：html.in-card 会把页面内的安全区留白归零。 */
    private fun applyCardClass(wv: WebView, on: Boolean) {
        val verb = if (on) "add" else "remove"
        val js = "(function(){function f(){try{" +
            "document.documentElement.classList.${verb}('in-card');" +
            "if(document.body)document.body.classList.${verb}('in-card');" +
            "}catch(e){}}f();})()"
        val run = Runnable {
            // 卡片已关闭就不要再把标记加回去，否则主界面会失去状态栏留白。
            if (on && container == null) return@Runnable
            try { wv.evaluateJavascript(js, null) } catch (_: Exception) {}
        }
        // 页面可能尚未开始加载（documentElement 都没有），补一次延后执行。类名操作幂等。
        run.run()
        main.postDelayed(run, 700)
    }

    /**
     * 页面就绪且卡片标记已生效后再显示 WebView。
     * 冷启动时等待页面加载（最多约 2.5s），热启动第一次轮询即可显示。
     */
    private fun revealWhenReady(wv: WebView, attempt: Int) {
        if (container == null) return   // 卡片已关闭，停止轮询与注入
        // 关键：WebView 初始文档是 about:blank，它的 readyState 同样是 'complete'。
        // 只看 readyState 会在页面真正加载前就判定就绪，把 WebView 提前显示出来；
        // 随后真实文档替换 about:blank，类名随之丢失，于是先按默认安全区排一次版
        // （表现为「先露出空隙」），补发才归零。因此必须确认真实页面已就位。
        val js = "(function(){try{" +
            "document.documentElement.classList.add('in-card');" +
            "if(document.body)document.body.classList.add('in-card');" +
            "var real=!!document.getElementById('mainView');" +
            "var ok=real&&document.documentElement.classList.contains('in-card');" +
            "return ok?'1':'0';}catch(e){return '0'}})()"
        try {
            wv.evaluateJavascript(js) { result ->
                val ready = (result != null && result.contains("1")) || attempt >= 25
                if (ready) {
                    if (!floating) return@evaluateJavascript
                    wv.visibility = View.VISIBLE
                } else {
                    main.postDelayed({ revealWhenReady(wv, attempt + 1) }, 100)
                }
            }
        } catch (_: Exception) {
            if (attempt < 25) main.postDelayed({ revealWhenReady(wv, attempt + 1) }, 100)
        }
    }
}
