# ToyMDict（Android 版）

代码：hy4

基于 [Tauri 2](https://tauri.app/) + 自研 Rust MDX 引擎的安卓词典阅读器，是 ToyMDict 桌面版 / Python 版在 Android 上的移植。前端为单页 WebView 应用，后端为 Rust 静态库；词典解析、搜索、资源加载全部在设备本地完成，**不依赖网络、不上传任何数据**。

当前版本：**v0.2.6**（`versionCode 2006`，包名 `com.toymdict.android`，`minSdk 31 / Android 12`，仅构建 `arm64-v8a`）。

---

## 功能特性

- **词典导入**：系统文件选择器选 `.mdx`（可多选 `.mdd`），支持中文路径。
- **词典分组**：全部词典 / 当前分区两个视图，支持新建、删除分组，组内词典置顶 / 上移 / 下移 / 置底 / 移除，排除与恢复。
- **查词**：普通搜索（回车触发，兼容中文输入法）+ 高级搜索（正则、条目 / 全文、异体字、按组过滤）。
- **释义显示**：MDD 资源、`@@@LINK` 跳转、词条 CSS、图片手势（长按 / 双击放大查看）。
- **深色模式**：UI 跟随系统深浅色；词典正文由词条自身 CSS 决定。
- **外部查词**：系统分享、文本选择「查词」、`colordict://` 链接与 `colordict` 搜索动作 / 广播，统一以**透明查词卡片**呈现，无需悬浮窗权限，关闭后回到调用方应用。
- **全局字体**：主界面搜索框、释义正文、查词卡片三处均可使用外部目录提供的自定义字体。
- **返回导航**：系统预测式返回与传统返回键由 native 层统一接管；结果列表为根界面，释义 / 弹窗 / 抽屉 / 分组 / 高级搜索逐层返回，到根界面才退出。

> **最高优先级约束（不可被任何需求覆盖）**：导入词典时**只记录文件路径，绝不复制文件**。不得调用 `copyContentUris`，不得把所选词典复制到 `toymdict` 或任何目录；Android SAF 的 `content://` 只有在能解析为真实路径时才登记，无法映射的 provider 明确报错。

---

## 项目结构

```
ToyMDict-Android/
├── dist/                          # 前端（WebView 直接加载）
│   ├── index.html                 # 主界面 / 分组 / 高级搜索 / 弹窗
│   ├── app.js                     # UI 逻辑、返回导航、搜索
│   ├── tauri-bridge.js            # 前端 ↔ Tauri invoke 桥（含 mock 兼容层）
│   ├── mock-api.js                # 浏览器预览用的演示数据
│   ├── style.css / entry.css      # 主界面 / 词条样式
│   ├── entry.js                   # 词条 iframe 交互
│   ├── custom-select.js           # 下拉增强
│   └── overlay-bridge.js          # 查词卡片桥接
├── src-tauri/
│   ├── src/
│   │   ├── lib.rs                 # Tauri 命令注册、HTTP 静态服务、应用装配
│   │   ├── dict.rs                # MDX/MDD 解析、资源查找链、搜索调度
│   │   ├── html.rs                # 词条 HTML 生成与链接重写
│   │   ├── state.rs               # 配置 / 分组 / 日志 / 数据目录
│   │   ├── overlay.rs             # 查词卡片的 srcdoc 与本地 HTTP 服务
│   │   └── main.rs                # 桌面端入口（Android 走 lib.rs 的 JNI 入口）
│   ├── vendor/mdx/                # 纯 Rust MDX 解析 / 搜索引擎（含 ICU）
│   ├── plugins/toymdict-storage/  # Android「所有文件访问权限」插件
│   ├── gen/android/               # Tauri 生成的 Android 工程（MainActivity 等）
│   ├── icons/                     # 应用图标
│   ├── Cargo.toml / tauri.conf.json
├── toymdict-release.jks           # 正式签名密钥
├── 签名说明.txt                    # 密钥参数与签名命令
├── 编译说明.txt                    # 完整版本变更与编译笔记
└── README.md                      # 本文件
```

后端共注册约 28 个 Tauri 命令，覆盖存储状态 / 文件访问、分组与词典管理、搜索、UI 同步、退出与返回埋点等。

---

## 数据目录

数据目录固定为外部存储的 **`toymdict`** 文件夹（通常为 `/storage/emulated/0/toymdict`）。首次启动会引导开启「所有文件访问权限」，未授予则目录不可写并给出提示。目录内文件：

| 文件                 | 用途                    |
| ------------------ | --------------------- |
| `dict_groups.json` | 词典清单、分组、排除列表、当前分组     |
| `variants.json`    | 异体字表                  |
| `custom.css`       | 全局自定义样式（可选，见下节）       |
| `toymdict.log`     | 诊断日志（**不记录词典成功加载信息**） |

词条正文、图片与 CSS 通过 `mdx://` 协议从 MDD / 外挂文件加载；Android 上由 WebView 自动映射为 `http://mdx.localhost/...`。

---

## 自定义字体

字体文件和 `custom.css` 一起放到外部 `toymdict` 目录即可，全程**只读、不复制**。

**1. `custom.css` 必须用 `url()`，不能用 `local()`**

`local()` 只查系统已安装字体、不发任何请求，后端代理无法介入；且带 `.ttf` 后缀的字体名通常匹配不上。正确写法：

```css
@font-face {
  font-family: "wj0";
  src: url("WenJinMinchoCP0-Regular.ttf") format("truetype");
}
body, #searchInput { font-family: "wj0"; }
```

**2. 两种 CSS 都能命中外部字体**

| CSS 来源          | 加载路径                                       | 外部字体如何生效                                                                 |
| --------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| 全局 `custom.css` | `/static/custom.css`（主界面、词条 iframe、卡片三处注入） | `/static/` 遇字体扩展名（`.ttf/.otf/.woff/.woff2/.ttc`）时，从 `toymdict` 目录读同名文件返回 |
| 词典自身 CSS        | `/mdd/{dict}/...`                          | 资源查找链 **MDD → 词典同名文件夹 → 外部 `toymdict` 目录**，按同名相对路径命中                     |

`url()` 里写子目录（如 `fonts/wj0.ttf`）对应外部目录的同名子路径；Android 文件系统大小写敏感，文件名须完全一致。

---

## 构建指南

### 环境要求

- Android SDK：`platform 35/36`、`build-tools 36.0.0`、`NDK 27.0.12077973`
- Rust `1.85+`，target `aarch64-linux-android`
- Tauri CLI `2.x`（`cargo install tauri-cli --version '^2' --locked`）

### 浏览器预览（无需 Android 环境）

直接双击 `ToyMDict-Android-预览-v0.2.6.html`，浏览器打开即为静态界面演示（走 `mock-api.js` 演示数据）；或在 `dist/` 下执行 `python3 -m http.server 8765` 后用手机模式访问。

### 编译 APK

```bash
# 首次：生成 src-tauri/gen/android
cargo tauri android init

# 编译（单架构，降低内存占用）
export ANDROID_HOME=/opt/android-sdk
export NDK_HOME=/opt/android-sdk/ndk/27.0.12077973
cd src-tauri
cargo tauri android build --target aarch64 --apk
```

产物：`src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`

### 签名

```bash
BT=/opt/android-sdk/build-tools/36.0.0
SRC=<上述 unsigned APK 路径>
$BT/zipalign -f -p 4 "$SRC" aligned.apk
$BT/apksigner sign --ks toymdict-release.jks --ks-key-alias toymdict \
    --ks-pass pass:toymdict123 --key-pass pass:toymdict123 \
    --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
    --min-sdk-version 31 aligned.apk
$BT/apksigner verify --print-certs aligned.apk
```

签名证书 SHA-256：`b3d2c61a914d5835b0a4f133be61e947a61374f174fe5d38563204a4c05e2507`（与各历史版本一致，可覆盖升级）。密钥参数详见 `签名说明.txt`。

### 验证

```bash
cd src-tauri
cargo test --lib     # Rust 单元测试（含外部字体查找链用例）
node --check ../dist/app.js
node --check ../dist/tauri-bridge.js
```

---

## 版本历史

| 版本     | 主要变更                                                                     |
| ------ | ------------------------------------------------------------------------ |
| v0.2.6 | 全局字体「三补一代理」+ 自身 CSS 查找链外部目录兜底；移除词典加载日志                                   |
| v0.2.5 | native 层注册 `OnBackPressedCallback` 接管返回，修复系统 `moveTaskToBack` 绕过 JS 直接退出 |
| v0.2.4 | 启用预测式返回；JS 返回去重、结果列表作为根界面                                                |
| v0.2.3 | 释义界面回到顶部；返回手势去重；签名密钥入源码包                                                 |
| v0.2.2 | 冷启动透明主题、悬浮保活、关闭后白屏修复                                                     |
| v0.2.1 | 查词卡片直接浮于当前应用之上                                                           |
| 基线     | 分享查词改用透明 Activity 卡片，移除悬浮窗权限                                             |

---

## 注意事项

- **词典来源**：`content://` 若无法解析为真实路径，会报错而非复制，需换用文件管理器中可直接访问的目录。
- **权限**：关闭「所有文件访问权限」会导致外部目录不可写，词典与字体均无法读取。
- **日志**：`toymdict.log` 不再记录词典成功加载信息，仅保留启动基础信息与错误诊断；`report_error` 仍会弹窗提示。
- **第三方库版本**：以 `Cargo.toml` / `Cargo.lock` 与官方文档为准；本文命令基于 build-tools 36.0.0 实测。
