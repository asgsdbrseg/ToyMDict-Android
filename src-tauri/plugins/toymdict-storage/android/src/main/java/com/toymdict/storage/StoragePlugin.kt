// ToyMDict Android 存储插件。
//
// 供 Rust 侧通过 run_mobile_plugin 调用的命令：
//   hasAllFilesAccess     -> 是否已获得「所有文件访问权限」以及外部存储根目录
//   requestAllFilesAccess -> 跳转到系统设置页，引导用户手动开启该权限
//   copyContentUris       -> 保留兼容（不再被导入流程调用）：复制 content:// 到目录
//   pickDictFolder        -> 用 ACTION_OPEN_DOCUMENT_TREE 选文件夹，递归遍历其中全部 .mdx，
//                            只返回"真实文件路径"数组，绝不复制文件（最高优先级指令）
//
// 说明：MANAGE_EXTERNAL_STORAGE 属于特殊权限，只能通过系统设置页开启。

package com.toymdict.storage

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream

@InvokeArg
class CopyArgs {
    lateinit var uris: Array<String>
    lateinit var destDir: String
}

@TauriPlugin
class StoragePlugin(private val activity: Activity) : Plugin(activity) {

    /** 查询「所有文件访问权限」状态，并返回外部存储根目录。 */
    @SuppressLint("NewApi")
    @Command
    fun hasAllFilesAccess(invoke: Invoke) {
        val res = JSObject()
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            true
        }
        res.put("granted", granted)
        res.put("root", externalRoot())
        invoke.resolve(res)
    }

    /** 跳转到系统「所有文件访问权限」设置页。 */
    @SuppressLint("NewApi")
    @Command
    fun requestAllFilesAccess(invoke: Invoke) {
        val res = JSObject()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val uri = Uri.parse("package:" + activity.packageName)
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, uri)
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(intent)
            } else {
                val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                intent.data = Uri.parse("package:" + activity.packageName)
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(intent)
            }
            res.put("opened", true)
        } catch (e: Exception) {
            res.put("opened", false)
            res.put("error", e.message ?: "无法打开权限设置页")
        }
        invoke.resolve(res)
    }

    /**
     * 【最高优先级指令】选文件夹并递归遍历其中全部 .mdx，只返回真实路径，绝不复制文件。
     * SAF 的 ACTION_OPEN_DOCUMENT_TREE 是 Android 上唯一能选择"文件夹"的标准方式；
     * 选中的是 tree Uri，用 DocumentsContract 递归列出子文档，再按 documentId
     * （primary:相对路径 / raw:/绝对路径）还原为外部存储真实路径，交给 Rust 直接读取。
     */
    @Command
    fun pickDictFolder(invoke: Invoke) {
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION
                    or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                    or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
            )
            startActivityForResult(invoke, intent, "pickDictFolderResult")
        } catch (e: Exception) {
            invoke.reject("无法打开文件夹选择器: ${e.message}")
        }
    }

    @ActivityCallback
    fun pickDictFolderResult(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK) {
            val res = JSObject()
            res.put("paths", JSArray())
            invoke.resolve(res)
            return
        }
        try {
            val treeUri = result.data?.data
                ?: throw Exception("未获取到文件夹")
            // 持久化读取权限，供本次会话内多次遍历
            try {
                activity.contentResolver.takePersistableUriPermission(
                    treeUri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            } catch (_: Exception) {
                // 某些 provider 不支持持久化，忽略；本次遍历仍可读
            }
            val paths = mutableListOf<String>()
            walkTree(treeUri, treeUri, paths, 0)
            val arr = JSArray()
            // 去重并保持遍历顺序
            paths.distinct().forEach { arr.put(it) }
            val res = JSObject()
            res.put("paths", arr)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject("遍历文件夹失败: ${e.message}")
        }
    }

    /** 递归遍历 tree 下所有文档，收集 .mdx 的真实文件系统路径。 */
    private fun walkTree(treeUri: Uri, dirUri: Uri, out: MutableList<String>, depth: Int) {
        if (depth > 12) return // 防止异常深的目录结构
        val resolver = activity.contentResolver
        val parentId: String = try {
            if (dirUri == treeUri) DocumentsContract.getTreeDocumentId(treeUri)
            else DocumentsContract.getDocumentId(dirUri)
        } catch (_: Exception) {
            return
        }
        val childrenUri: Uri = try {
            DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
        } catch (_: Exception) {
            return
        }
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME
        )
        val cursor = try {
            resolver.query(childrenUri, projection, null, null, null)
        } catch (_: Exception) {
            null
        } ?: return
        cursor.use { c ->
            while (c.moveToNext()) {
                val docId = c.getString(c.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)) ?: continue
                val mime = c.getString(c.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)) ?: ""
                val name = c.getString(c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)) ?: ""
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    val childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
                    walkTree(treeUri, childUri, out, depth + 1)
                } else if (name.endsWith(".mdx", ignoreCase = true)) {
                    documentIdToRealPath(docId)?.let { out.add(it) }
                }
            }
        }
    }

    /**
     * 把 SAF documentId 还原为真实路径（与 Rust resolve_selected_path 保持一致）：
     *   primary:Download/a.mdx  -> <externalRoot>/Download/a.mdx
     *   raw:/storage/.../a.mdx  -> /storage/.../a.mdx
     *   raw:/sdcard/a.mdx       -> /sdcard/a.mdx
     * 其它 provider 无法映射为真实路径时返回 null（按最高指令不复制、不登记 URI）。
     */
    private fun documentIdToRealPath(docId: String): String? {
        if (docId.startsWith("raw:", ignoreCase = true)) {
            return docId.substring(4)
        }
        if (docId.startsWith("primary:", ignoreCase = true)) {
            val rel = docId.substring(8).trimStart('/')
            return File(externalRoot(), rel).absolutePath
        }
        return null
    }

    /** 把 SAF content:// 文件复制到目标目录（兼容保留，导入流程不再调用）。 */
    @Command
    fun copyContentUris(invoke: Invoke) {
        val args = invoke.parseArgs(CopyArgs::class.java)
        val dest = File(args.destDir)
        try {
            if (!dest.exists()) dest.mkdirs()
        } catch (e: Exception) {
            invoke.reject("无法创建目标目录: ${e.message}")
            return
        }
        val results = JSArray()
        val resolver = activity.contentResolver
        for (uriStr in args.uris) {
            try {
                val uri = Uri.parse(uriStr)
                val name = displayName(uri) ?: fallbackName(uriStr)
                val target = File(dest, name)
                resolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(target).use { output ->
                        input.copyTo(output, 64 * 1024)
                    }
                } ?: throw Exception("无法打开输入流")
                results.put(target.absolutePath)
            } catch (e: Exception) {
                results.put("")
            }
        }
        val res = JSObject()
        res.put("paths", results)
        invoke.resolve(res)
    }

    /** 从 content:// URI 查询显示名（含扩展名）。 */
    private fun displayName(uri: Uri): String? {
        return try {
            val cursor = activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            cursor?.use {
                if (it.moveToFirst()) {
                    val idx = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) return it.getString(idx)
                }
            }
            null
        } catch (e: Exception) {
            null
        }
    }

    /** 查询不到显示名时的兜底：取 URI 末段，保证带 .mdx/.mdd 便于后端识别。 */
    private fun fallbackName(uriStr: String): String {
        var last = uriStr.substringAfterLast('/').substringBefore('?')
        if (last.isEmpty() || !last.contains('.')) last = "import_${System.currentTimeMillis()}.mdx"
        return last
    }

    /** 外部存储根目录，如 /storage/emulated/0。 */
    @Suppress("DEPRECATION")
    private fun externalRoot(): String =
        try {
            Environment.getExternalStorageDirectory().absolutePath
        } catch (e: Exception) {
            "/sdcard"
        }
}
