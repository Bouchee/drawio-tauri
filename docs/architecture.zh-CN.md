# 四层目录与维护入口

从仓库根目录运行命令。用 `npm run prepare:web` 从同版本的官方安装包生成本地资源。桌面入口有 [Rust + Wry](../src/main.rs) 和 [Tauri](../src-tauri/src/main.rs) 两个版本。原生编辑器与 [MCP 程序](../src/bin/drawio-mcp.rs) 共用根目录的 Cargo.toml、Cargo.lock 和[共享库](../src/lib.rs)。旧宿主单独保留用于对照。

按[独立构建说明](native.md#check-a-standalone-build)配置环境后，运行 `node tests/native-standalone.mjs`。它在不含 src-tauri 的临时目录检查资源、编辑器和配套 MCP。

| 层 | 目录 | 负责什么 | 常见修改 |
|---|---|---|---|
| 上游 | [drawio/](../drawio) 和 [upstream/](../upstream) | 固定官方编辑器版本，检查签名包，提取资源并选择桌面代码 | 升级官方版本、调整提取边界 |
| 胶水层 | [bridge/](../bridge) | 把编辑器动作、文件句柄和事件接入宿主命令 | 编辑器 API 或宿主参数变化 |
| 宿主 | [src/](../src) 和 [src-tauri/](../src-tauri) | 处理本地文件、系统窗口、权限、原生菜单、打印和命令行 | Windows 或 macOS 平台差异 |
| 扩展 | [mcp/](../mcp) | 提供 MCP 服务，连接绘图算法、磁盘文档和实时画布 | 工具协议、算法同步、实时协作 |

## 上游如何进入应用

`drawio/` 是 Git 子模块，保持原始源码。我们维护 `upstream/` 中的构建代码。官方 drawio-desktop 资源来自 `DRAWIO_FUSION_APP` 指定的安装包。

1. [prepare.mjs](../upstream/prepare.mjs) 校对版本，安排脚本的加载顺序和输出路径。
2. [verify.mjs](../upstream/verify.mjs) 校验签名、版本和归档条目。[extract.mjs](../upstream/extract.mjs) 复制 Web 资源，提取桌面模块，生成企业配置允许项。
3. [patches/](../upstream/patches) 按职责衔接官方代码。遇到提取断言失败时先核对对应的上游文件，避免直接放宽匹配条件。

| 补丁文件 | 上游输入与用途 |
|---|---|
| `bootstrap.mjs` | 修改 index.html、bootstrap.js，接入本地脚本、语言和启动流程 |
| `editor.mjs` | 调整 app.min.js、fusion.min.js 中的桌面条件 |
| `menu.mjs` | 取菜单定义、快捷键和偏好设置，生成 Windows 图片菜单顺序 |
| `files.mjs` | 取文件筛选、另存、最近文件、恢复与自动保存逻辑 |
| `export.mjs` | 取 PDF 读取、网格、标签、图层和样式处理 |
| `native.mjs` | 从签名包提取关闭提示、窗口默认值和企业配置存储逻辑 |
| `helpers.mjs` | 共用的片段提取和替换检查 |

## 一次操作经过哪些文件

- **打开、保存**　[bridge/desktop.js](../bridge/desktop.js) 和 [document-save.js](../bridge/document-save.js) 分别接入[原生文件接口](../src/document/mod.rs)和 [Tauri 文件接口](../src-tauri/src/document)。[共享文件模块](../src/document)负责文件句柄、选择器、磁盘提交、备份和草稿。
- **窗口、菜单**　[environment.js](../bridge/environment.js) 和 [menu.js](../bridge/menu.js) 接入 [platform/](../src-tauri/src/platform)。公共窗口逻辑在 mod.rs，位置恢复在 placement.rs，系统差异分别放在 macos/ 和 windows/。为保持输出兼容，environment.js 仍打包为 mac.js，保留 installMac 名称。两个平台都会加载它。生成的 bootstrap.js 注释中提到的 mac.rs 滚轮逻辑现位于 [platform/macos/mod.rs](../src-tauri/src/platform/macos/mod.rs)。
- **导出、打印**　[bridge/export.js](../bridge/export.js) 处理分页和编辑器状态，[共享导出模块](../src/export)连接 PDFKit 或 WebView2。两套宿主共用 [CLI 参数和任务规划](../src/cli/plan.rs)。
- **实时画布**　[MCP 服务](../src/mcp) 通过[本机通信模块](../src/live)与 [bridge/live.js](../bridge/live.js) 交换消息。MCP 直接复用 [存储模块](../src/document/storage/mod.rs) 和 [通信协议](../src/live/ipc/mod.rs)。调整共享路径后检查两个宿主和两种 MCP 构建。
- **MCP 上游**　shared/ 和 mcp-tool-server/ 保留同步脚本依赖的相对路径。按 [MCP 说明](../mcp/README.md) 独立更新，避免与编辑器升级混在一起。

## 构建与回归

[scripts/](../scripts) 保留安装包、安装器和实时联调脚本。[tests/](../tests) 放桌面端测试。Rust 单测和 MCP 算法测试留在各自工程中。dist/、src-tauri/gen/、target/ 和 release/ 均由构建生成。

结构调整时在相同系统上用同一官方包分别构建两个版本。比较 dist/ 内的文件列表和内容，再检查生成的 editor-keys.txt 与 window-bounds.rs。对修改过的调用链运行针对性测试。详见 [构建说明](../BUILD.md)。
