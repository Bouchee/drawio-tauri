# 四层目录与维护入口

draw.io 编辑器在系统 WebView 里运行，默认采用 Fusion 主题。它管理画布、图形模型和撤销记录，Rust 管理窗口和本机资源。一次普通拖动只需更新编辑器里的模型和视图，无需等待 Rust 或 MCP 返回。

| 分区 | 负责的决定 | 从哪里读起 |
|---|---|---|
| 上游与构建 | 用哪个版本，保留哪些官方能力，在哪里接入桌面行为 | [drawio/](../drawio)、[upstream/prepare.mjs](../upstream/prepare.mjs) |
| 桌面适配 | 当前在编辑哪张图，何时可以切换、保存或导出 | [bridge/desktop.js](../bridge/desktop.js) |
| Rust 宿主 | 哪个窗口持有文件，能否写入，如何调用系统能力 | [src-tauri/src/main.rs](../src-tauri/src/main.rs) |
| MCP 扩展 | 工具操作磁盘文件还是当前画布，如何识别目标版本 | [mcp/native/src/main.rs](../mcp/native/src/main.rs) |

## 构建与运行

`npm run prepare:web` 从同版本的官方安装包提取资源。可以用 `DRAWIO_FUSION_APP` 指定安装位置。[校验脚本](../upstream/verify.mjs)检查签名、版本和归档条目。[提取脚本](../upstream/extract.mjs)与 Git 子模块中的源码一起生成桌面资源。应用启动后直接读取打包的本地资源。

查找生成代码时，注意三个文件的对应关系。`upstream/patches/files.mjs` 生成 `files.js`。`bridge/menu.js` 与上游菜单片段合成 `menu.js`。`viewer.js` 写入 `js/bootstrap.js`。

```text
构建   官方安装包 + drawio/ + upstream/ + bridge/ → dist/ 和 src-tauri/gen/

运行   编辑窗口  draw.io ↔ 桌面适配 ↔ Rust 宿主 ↔ 文件系统与原生窗口
                                         ↕
                                     实时画布请求
                                         ↕
                                    drawio-mcp
```

### 打开和保存

[启动入口](../src-tauri/src/main.rs)先登记文件，保留打开时的内容快照。编辑器就绪后取得文件句柄。

从 Finder 或资源管理器打开单个受支持的文件时，[宿主](../src-tauri/src/initial.rs)优先检查启动时创建的空白窗口。只有这一个窗口且它已就绪、可见、未最小化时，宿主才会尝试复用一次。编辑器会再次确认画布未被改动。已有图纸或用户已经开始编辑时，另开窗口。

保存时，[document-save.js](../bridge/document-save.js)协调编辑状态和另存为。[文件模块](../src-tauri/src/document/mod.rs)核对窗口和句柄。[storage.rs](../shared/rust/storage.rs)比较磁盘内容与原快照，按设置保留上一版，再提交新文件。若磁盘内容已变，用户可以选择[同步](../bridge/sync.js)或另存为。

[已保存文件的草稿](../bridge/desktop.js)通过文件句柄恢复，保留与原文件的关联。[未命名草稿](../bridge/drafts.js)恢复成独立图纸，第一次保存时再指定位置。

### 文件格式与入口

| 入口 | 支持范围与写入规则 |
|---|---|
| 桌面打开 | 原生图纸 `.drawio`、`.dio`、`.xml` 及含图纸数据的 PNG、SVG、PDF 可按权限绑定原文件。Visio、Mermaid 和 GraphML 经转换后打开临时副本，首次保存时选择目标。 |
| CLI 指定文件 | 逐个处理用户指定的输入。显式指定的 PNG、SVG、PDF 缺少图纸数据时报告失败。 |
| CLI 扫描目录 | 扫描 `.drawio`、`.dio`、`.xml`、`.csv`、`.vsdx`、`.mmd`、`.mermaid`、`.png`、`.svg` 和 `.pdf`。忽略扩展名大小写。先排除无图纸数据的图片和 PDF，再检查输出重名。 |
| MCP 磁盘工具 | 只创建 `.drawio`。允许读取和更新 `.drawio`、`.xml` 的图页。`.drawio.png`、`.drawio.svg` 只允许列页和读页。其他扩展名不参与磁盘图页操作。 |

例如，向另一目录批量导出 XML 时，`plan.drawio` 和普通预览 `plan.png` 只产生一个 `plan.xml`。若 PNG 也含图纸数据，默认拒绝两个输入写入同一目标。使用 `-k` 可为重名输出编号。原地导出也不能覆盖已跳过的预览文件。只有普通预览的目录可成功跳过。空目录仍报告没有匹配文件。

### 编辑与窗口

[environment.js](../bridge/environment.js)在模型变化时判断能否保留已有的公式和格式面板。移动单个普通图形时，可以保留格式面板。修改公式或切换图页时，需要重新判断哪些内容可以复用。[library.js](../bridge/library.js)负责内置图库的延迟加载和本地图库的打开、保存、恢复。

[menu.js](../bridge/menu.js)把用户动作交给当前编辑器。[platform/](../src-tauri/src/platform)负责系统窗口、位置恢复和平台差异。两个系统都加载 `environment.js`。macOS 的滚轮识别在 [macos/mod.rs](../src-tauri/src/platform/macos/mod.rs)。

### 导出与打印

[命令行](../src-tauri/src/cli/mod.rs)先规划输入与目标文件。需要渲染时，[cli.js](../bridge/cli.js)选择图页与图层。一个窗口可处理多个任务，宿主用窗口标签和任务编号识别迟到的回调。`-k` 按输入顺序分配文件名。

在 macOS 上，符合条件的 PDF 和短批次 SVG 可以使用[轻量查看器](../upstream/patches/viewer.js)。先检查图页数和可见的图形声明。压缩图页要等查看器解码后再检查。遇到多图页、外部字体或未识别图形时，完整编辑器接手同一任务。宿主为查看器候选任务保留首次读取的字节，回退时沿用原输入和超时。

一张图页可以分成多张纸。命令行导出、桌面导出和可编辑 PDF 保存都调用 [`ui.desktopPdf`](../bridge/export.js)。调用方拿到整份 PDF 后才写文件。

1. 编辑器确定图纸版本、图页范围和分纸位置，同时记录原文、备注和跨页链接。
2. [原生捕获](../src-tauri/src/export/mod.rs)在 macOS 使用 WebKit，在 Windows 使用 [WebView2](../src-tauri/src/export/win_pdf.rs)。同一组纸张可以共享绘图数据。
3. [文字处理](../bridge/pdf-text.js)保留每张纸的文字映射。组装时补齐链接，复用相同的字体程序。选择嵌入图纸时，PDF 同时保存可再次编辑的 XML。

系统打印另走 `print_preview`。macOS 传递 PDF，Windows 使用编辑器生成的打印区域。

### MCP 与实时画布

磁盘工具直接处理指定文件。实时工具通过[本地通信](../src-tauri/src/live/mod.rs)找到最近聚焦的编辑器，再调用 [desktopLive](../bridge/live.js)。编辑器会在模型变化时使旧修订号失效。首次写入使用查询返回的修订号。连续操作可使用上一次成功写入返回的新修订号。撤销只作用于仍在撤销栈顶的最近一次 MCP 编辑。

MCP 与宿主共享 [shared/rust/](../shared/rust) 中的 `storage.rs`、`format.rs`、`ipc.rs`、`codec.rs` 和 `embedded.rs`。修改这些文件时要检查两个 Rust 工程。绘图算法按 [MCP 说明](../mcp/README.md)独立更新。

## 跟进上游

升级前先核对 [prepare.mjs](../upstream/prepare.mjs) 中的版本和加载顺序。保持子模块原样。若补丁匹配失败，先确认官方代码中的行为是否改变，再调整对应的提取位置。

| [补丁目录](../upstream/patches/) | 维护内容 |
|---|---|
| `bootstrap.mjs`、`editor.mjs` | 启动、语言、编辑器事件与 Fusion 布局 |
| `menu.mjs`、`files.mjs` | 菜单、快捷键、偏好设置、打开与恢复 |
| `export.mjs`、`viewer.js` | PDF 读取、网格、图层、标签、轻量导出 |
| `native.mjs`、`helpers.mjs` | 原生窗口默认值、企业配置、提取和匹配检查 |

## 验证改动

按[构建说明](../BUILD.md)准备同版本官方资源。只调整目录时，比对生成的网页、`editor-keys.txt` 和 `window-bounds.rs`。改变行为时，从用户操作开始检查。

| 改动 | 重点验证 |
|---|---|
| 打开与编辑 | 分开测新进程、新窗口和空白窗口复用。检查图形、文字、首次选择、输入和撤销。 |
| 文件 | [另存为](../tests/document-save.mjs)取消后仍能保存，外部改写后[同步](../tests/sync.mjs)不会覆盖本地编辑。 |
| 导出 | [命令行](../tests/cli.mjs)与[桌面](../tests/export.mjs)分别核对纸张、中文检索、链接和嵌入图纸回读。 |
| 实时画布 | 两端通过[模型测试](../tests/conversion.mjs)验证修订号和撤销。macOS 另有[进程联调](../scripts/live-test.sh)。用甲窗口的修订号向乙窗口写入时应被拒绝。 |
