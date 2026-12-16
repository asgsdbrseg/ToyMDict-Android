package com.toymdict.android

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  companion object {
    const val EXTRA_LOOKUP_QUERY = "toymdict.lookup.query"
  }

  // 待处理的外部查词：冷启动时 WebView 尚未创建，先暂存，onWebViewCreate 里消费。
  private var pendingLookup: String = ""

  /** 本 intent 是否带查词数据（分享 / colordict / 文本选择菜单）。 */
  private fun hasLookup(intent: Intent?): Boolean =
    intent?.let { extractQuery(it) }?.isNotBlank() == true

  /**
   * 外部查词冷启动：必须在 super.onCreate 之前 setTheme 才生效。
   * 透明 + 无切换动画的窗口从第一帧就不可见，卡片随后作为 content 出现，
   * 用户看到的是调用方应用而不是先闪一下主界面。
   * 正常启动（点图标）沿用默认主题，主界面照常显示。
   */
  override fun onCreate(savedInstanceState: Bundle?) {
    val lookup = hasLookup(intent)
    if (lookup) setTheme(R.style.LookupTransparentTheme)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    handleIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIntent(intent)
  }

  /**
   * 捕获 Tauri 创建的主 WebView。卡片形态与主界面共用这一个 WebView，
   * 因此 JS 上下文与 Tauri IPC 全部原样保留。
   */
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    val lookup = pendingLookup
    pendingLookup = ""
    if (lookup.isNotBlank()) webView.visibility = View.INVISIBLE // 卡片铺好前不渲染，避免先露出主界面
    FloatingWebView.attach(webView, this)

    // 【v0.2.5 返回键根因修复】
    // TauriActivity.handleBackNavigation=false → WryActivity 不注册任何返回 callback；
    // 又因 Manifest enableOnBackInvokedCallback=true 启用了系统预测式返回，
    // onBackInvoked 没有应用侧 callback 消费，被系统直接 moveTaskToBack 退到后台，
    // JS 的 onAndroidBack 完全没机会执行（真机 logcat 铁证：无一条 BACK-TRACE）。
    // 这里主动注册一个 enabled 的 OnBackPressedCallback 接管返回：
    //   · AndroidX 会把 onBackInvoked 与 KeyEvent 两条通道都汇总到 dispatcher，本 callback 统一消费；
    //   · 卡片形态：关闭卡片退回调用方；主界面：把决策交给 JS 的 onAndroidBack，
    //     逐层返回 or 到根退出都由 JS 决定（退出走 exit_app → app.exit(0)）。
    //   本 callback 永不调用 super.onBackPressed()/moveTaskToBack，杜绝系统抢先退后台。
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (FloatingWebView.isFloating()) {
          FloatingWebView.close()
          return
        }
        // 周期去重：一次手势的「预测式 + KeyEvent」双通道只真正决策一次。
        val now = System.currentTimeMillis()
        if (now - lastBackAt < 400) return
        lastBackAt = now
        val js = "(function(){try{return window.onAndroidBack?onAndroidBack():'nojs'}" +
            "catch(e){return 'nojs'}})()"
        try {
          webView.evaluateJavascript(js) { result ->
            // onAndroidBack 返回 true=已逐层消费（native 不动）；false=已到根界面，
            // JS 内部调 exit_app 退出；native 这里用 finish 兜底，防 IPC 失败卡死。
            val r = result ?: "nojs"
            if (r.contains("false") || r.contains("nojs")) {
              runOnUiThread { if (!isFinishing) finish() }
            }
          }
        } catch (_: Exception) {
          if (!isFinishing) finish()
        }
      }
    })

    if (lookup.isBlank()) return
    // wry 在 onWebViewCreate 返回之后才 setContentView(webView)。若在此同步改 content，
    // 随后那次 setContentView 会把它覆盖掉（WebView 已有父容器时还会抛
    // IllegalStateException 直接闪退）。排到当前这条 JNI 消息之后再铺卡片。
    Handler(Looper.getMainLooper()).post { FloatingWebView.float(lookup) }
  }

  private var lastBackAt = 0L

  /** 带查询词 → 转卡片形态查词；无查询词 → 正常主界面。 */
  private fun handleIntent(intent: Intent?) {
    val query = intent?.let { extractQuery(it) }
    if (!query.isNullOrBlank()) {
      // 热启动时 Activity 会被系统带到前台，关掉窗口切换动画减少「跳一下」的观感。
      suppressWindowTransition()
      pendingLookup = query.trim()
      if (FloatingWebView.isAttached()) {
        FloatingWebView.makeTransient(this)
        FloatingWebView.float(pendingLookup)
        pendingLookup = ""
      }
      // 冷启动时窗口主题已透明，等 onWebViewCreate 里消费 pendingLookup。
    }
    // 无查询词：正常打开主界面，由 onResume 的 ensureContent 保证 WebView 挂回。
  }

  /** 关闭 Activity 切换动画。API 34 起 overridePendingTransition 需要在
   *  startActivity / finish 之后立即调用，这里按版本分支处理。 */
  private fun suppressWindowTransition() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        overrideActivityTransition(OVERRIDE_TRANSITION_OPEN, 0, 0)
        overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
      } else {
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
      }
    } catch (_: Exception) {}
  }

  override fun onResume() {
    super.onResume()
    // 防白屏：从最近任务/桌面回到主界面时，若 WebView 不在 content，兜底挂回。
    if (!FloatingWebView.isFloating()) FloatingWebView.ensureContent(this)
  }

  /** Activity 退到后台会 pause WebView；卡片形态下强制恢复，保活循环持续兜底。 */
  override fun onPause() {
    super.onPause()
    if (FloatingWebView.isFloating()) FloatingWebView.resumeWebView()
  }

  /** 返回键：卡片形态先关闭卡片（WebView 恢复主界面，应用留在后台）。 */
  override fun onBackPressed() {
    if (FloatingWebView.isFloating()) {
      FloatingWebView.close()
      return
    }
    @Suppress("DEPRECATION")
    super.onBackPressed()
  }

  private fun extractQuery(intent: Intent): String? {
    val extra = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString()
      ?: intent.getStringExtra(EXTRA_LOOKUP_QUERY)
      ?: intent.getStringExtra("colordict.intent.extra.QUERY")
      ?: intent.getStringExtra(Intent.EXTRA_TEXT)
      ?: intent.getStringExtra("query")
    if (!extra.isNullOrBlank()) {
      return extra.lineSequence().firstOrNull()?.trim()
    }
    val data: Uri = intent.data ?: return null
    data.getQueryParameter("query")
      ?.takeIf { it.isNotBlank() }?.let { return it }
    data.getQueryParameter("q")
      ?.takeIf { it.isNotBlank() }?.let { return it }
    val ssp = data.schemeSpecificPart
    if (!ssp.isNullOrBlank()) return ssp.trimStart('/').substringBefore('?')
    return data.path?.trimStart('/')?.takeIf { it.isNotBlank() }
  }
}
