package com.toymdict.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * 接收 colordict 动作广播，转给 MainActivity 做外部查词。
 *
 * 说明：系统分享面板只列 Activity、不列 BroadcastReceiver，所以「分享文字」
 * 由 MainActivity 自己的 SEND 过滤器接住；这里只处理广播形式的
 * colordict.intent.action.SEARCH（部分词典/阅读器用广播调用）。
 */
class ShareReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val query = extractQuery(intent)
        if (query.isNullOrBlank()) return
        val main = Intent(context, MainActivity::class.java).apply {
            putExtra(MainActivity.EXTRA_LOOKUP_QUERY, query.trim())
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            )
        }
        context.startActivity(main)
    }

    private fun extractQuery(intent: Intent): String? {
        // colordict 动作 + extra
        val extra = intent.getStringExtra("colordict.intent.extra.QUERY")
            ?: intent.getStringExtra(Intent.EXTRA_TEXT)
            ?: intent.getStringExtra("query")
        if (!extra.isNullOrBlank()) {
            // 有些分享会带标题+正文，取首行干净文本
            return extra.lineSequence().firstOrNull()?.trim()
        }
        // colordict:// URI
        val data = intent.data
        if (data != null) {
            val q = data.getQueryParameter("query")
                ?: data.getQueryParameter("q")
                ?: data.getQueryParameter("word")
            if (!q.isNullOrBlank()) return q
            val ssp = data.schemeSpecificPart
            if (!ssp.isNullOrBlank()) {
                return ssp.trimStart('/').substringBefore('?')
            }
            val path = data.path
            if (!path.isNullOrBlank()) return path.trimStart('/')
        }
        return null
    }
}
