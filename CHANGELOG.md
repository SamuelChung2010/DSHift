# Changelog

DSHift 的版本变更记录。每个版本都对应一个 GitHub Release，安装包、校验和与验证记录见链接。

## v0.4.0 Beta — 2026-12-10

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.4.0)

### 新增

- **语音输入**：Chat 输入框右侧新增麦克风按钮，点击录音、再次点击停止。浏览器用 MediaRecorder 采集并转为 16 kHz 单声道 PCM16 WAV，经 Host 代理调用 DeepSeek `/v1/tools/asr` 转写；结果插入草稿光标处，不覆盖已有文字、不自动发送。录音期间显示计时与取消，识别期间显示状态；切换会话或模式会中止任务并释放麦克风。
- **麦克风选择与电平**：设置 → 语音输入可检测并选择麦克风，录音横幅显示当前设备名与实时电平；录音结束后先做本地静音检测，选错设备或麦克风静音时直接提示，不再上传空录音。
- **API Key 与隐私**：语音识别只使用 `DEEPSEEK_CHAT_API_KEY` 或 `DEEPSEEK_API_KEY`，不接受 DSH 账号登录令牌；录音只在浏览器内存中处理，经 Host 转发给 DeepSeek ASR，不写入磁盘或聊天历史。
- **错误提示**：覆盖未配置 Key、麦克风权限被拒绝、无设备、设备被占用、超出 120 秒 / 8 MiB、余额不足、超时、网络失败和无语音内容等情况。

### 其他改进

- 发布包不再包含 README 演示 GIF 和 `docs/perf` 原始测试数据，只保留运行文件与用户文档；README 演示图改为仓库直链。

### 升级说明

- 聊天历史、长期记忆、导入记录与模型偏好格式未变，无需迁移。
- Host 新增仅 owner 可用的 `/api/deepseek-chat/asr` 路由；升级后重启 DSH 或重载插件，浏览器端刷新一次。
- 语音输入需要可用的 DeepSeek API Key；没有 Key 时仍可使用原有文字聊天、导入、记忆和文档功能。

### 已知限制

- 语音输入为单次非流式识别，最长 120 秒、最大 8 MiB；不支持边录边识别或本地模型。
- 可用麦克风取决于操作系统是否枚举该设备；如果耳机麦克风没有出现在 Windows/macOS 输入设备列表，DSH 也无法选择。
- 识别会产生 DeepSeek ASR 用量费用；网络、余额和服务可用性会影响结果。

## v0.3.0 — 2026-12-03

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.3.0)

### 新增

- **文档模式（Documents）**：输入框上方新增「文档编辑」开关，与联网搜索、深度思考并排。开启后，Chat 把需求交给带官方 Office 技能的 Agent 任务：创建和编辑 Word（.docx）、Excel（.xlsx）、PowerPoint（.pptx），并可生成 PDF；上传的 Word / Excel / PowerPoint / PDF 以只读副本参与修改，原文件保持不变。
- **共享文档工作区**：每段对话在共享的 Documents 工作区中拥有独立子目录；交付文件用 `present` 声明，聊天内直接显示文件卡片，可预览、打开与另存。同一对话的后续修改复用同一任务目录。
- **后台生成**：文档任务运行期间可以新建对话、切换历史会话或切回 Agent，任务在后台继续；返回时恢复实时输出与停止按钮，侧栏显示运行中与未读标记。
- **执行过程与交互**：文档卡片内嵌可折叠的真实执行轨迹（思考、加载技能、写入、运行命令、转换、检查、交付），不显示虚构进度；需要授权时直接在卡片内允许或拒绝，运行中还可以追加补充要求，切换会话或模式后状态保留。
- **输入框与菜单**：`＋`、联网搜索、深度思考、文档编辑统一为同高同圆角胶囊，开启为蓝色描边与浅蓝底、关闭为中性灰；Chat / Agent 模式菜单改用浏览器顶层浮层，不再被侧栏裁切，并随侧栏宽度自适应。

### 升级说明

- 聊天历史与长期记忆格式未变，无需迁移。
- 文档任务使用 DSH 自带的 Office 技能与工具，首次使用会加载 office 技能。
- Host 端改动（审批桥接、文档路由、执行事件）需要重启 DSH；浏览器端需刷新。
- 仍保持一次运行一个 Chat 生成：切换会话不会中断当前任务，但在另一个会话发送会提示等待。

### 已知限制

- PDF 不能直接编辑：需要改动 PDF 时先编辑源文档，再另存为 PDF。
- 文档任务共享同一个 Documents 工作区，隔离依靠任务提示约束，不是沙箱隔离。
- 授权请求经 DSH 原生审批流桥接到聊天卡片。

## v0.2.0-beta.4 — 2026-11-27

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.2.0-beta.4)

### 修复与优化

- **长会话输入性能**：`useChat` 改为基于 `useSyncExternalStore` 的选择器精确订阅，无变化的 store patch 不再广播；消息行、Markdown 与 Thread 增加稳定的 memo 边界，输入草稿不再触发历史消息重渲染。Windows 11 / Chrome 158 基准中，300 条会话输入 P95 从 22.2 ms 降到 8.2 ms，500 条从 32.0 ms 降到 16.6 ms，500 条密集 Markdown 从 118.3 ms 降到 14.5 ms；普通输入时历史消息与 Markdown 重渲染为 0，流式期间只更新当前消息。详见 [性能报告](docs/perf/long-chat-performance.md)。
- **公式渲染增强**：支持 `\boxed{}`、`\qquad`、顶层 `\\` 换行以及 `latex` / `math` / `tex` 围栏公式；流式中未闭合的括号或 TeX 围栏保持原文，闭合后再整体渲染，不再画出半截公式。公式字体栈调整为 KaTeX / Times New Roman / Cambria Math。

### 升级说明

- 聊天历史保持 v2 兼容，无需迁移；长期记忆文件格式未变。
- Host 端改动需要重启 DSH 或重载插件；浏览器端首次可能提示刷新。

## v0.2.0-beta.3 — 2026-11-23

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.2.0-beta.3)

### 修复

- **公式与 Markdown 渲染**：先保护代码块、行内代码与公式占位符，修复行内代码显示成 `code:...`、矩阵/`bmatrix` 布局错位、未支持或未闭合 LaTeX 只画出半截公式，以及流式公式完成后内容跳动的问题。未知环境整条回退为浅底等宽源码，不丢字、不报错。
- **模式切换时的文件选择器**：修复从 Agent 切回 Chat 时误弹系统文件选择器。上传改为“实时注册 input + 模式门禁”，切换期间加锁；隐藏 input 不再进入 Tab 顺序，拖拽、粘贴与导入上传共用同一道守卫。
- **Harness 原生控件**：`＋`、发送与停止按钮改用原生 16-unit 图形和 28/34px 正圆，补上 `corner-shape: round`，不再被主题的 `superellipse` 压成圆角矩形；`交给 Agent` 按钮调整为 40px 胶囊，与 Chat | Agent 切换器同高、同圆角并保持对齐，窄屏同步缩到 36px。
- **可观测性**：上传路径增加 `[upload]` 诊断日志与原生文件 input 点击栈，便于复现时定位触发来源。

### 升级说明

- 无数据格式变化；从 Beta 2 升级无需迁移。Host 端改动需要重载插件或重启 DSH。

## v0.2.0-beta.2 — 2026-11-21

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.2.0-beta.2)

### 修复

- **Windows 主面板对齐**：Chat 主内容区左上角改用框架同款 `--dsh-windows-content-radius`（16px）圆角，并按原生中间列的方式裁切内容、由侧栏底色填充缺口；Windows 下同时去掉 Chat 侧栏右边线，与原生 Windows 布局一致。
- **macOS 顶栏与侧栏**：`Chat | Agent` 切换器改为按当前模式的主内容列居中；Chat 打开时隐藏被遮住的原生侧栏开关；侧栏底色、分隔线与抽屉遮罩对齐原生。
- **macOS 拖拽区与可读性**：Chat 侧栏品牌行退出 `-webkit-app-region: drag`，盖在原生拖拽行上的控件仍可点击；对话框主按钮与开关改用原生强调色 token，深色模式不再白底白字；发送快捷键提示在 macOS 显示 Command + Enter。

### 升级说明

- 只包含界面修复，无数据格式变化；从 Beta 1 升级无需迁移。

## v0.2.0-beta.1 — 2026-11-20

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.2.0-beta.1)

### 新增

- **聊天记录导入**：读取 DeepSeek App / 网页版导出的官方 ZIP，在本机解析、预览并选择会话导入。消息、思考过程、搜索步骤、引用来源、分支版本与可恢复图片都会转换到 Chat 历史；重复导入不会产生重复会话，导入的会话可以搜索、管理并继续聊天。
- **长期记忆**：可选的跨会话记忆，支持自动记忆提取、按问题相关度检索、Memory Summary、Ask or Update、手动增删改、从 ChatGPT / Claude / Gemini 导入已有记忆，以及记忆总开关与隐私控制。记忆保存在本机 `memory.json`，与聊天记录分开。
- **原生界面收尾**：输入框、`＋` 菜单和模型座统一到 Harness 原生风格。`＋` 是贴近输入框、近乎等宽的大圆角浮层，左侧图标与名称、右侧简短说明；模型与推理等级合并在同一个双层菜单中；`＋` 与发送按钮保持圆形，联网搜索与深度思考仍是独立按钮。
- **导入后提取记忆**：导入完成页可选择部分导入会话分析长期记忆；默认不勾选、不调用模型，确认费用提示后才逐个分析，候选记忆先预览再合并。已分析的会话会标记并默认跳过，提取失败不影响已导入的聊天。

### 升级说明

- 聊天历史升级为 v2 节点树；旧 v1 历史在加载时自动迁移，迁移前保留 `state.json.v1-backup-*` 备份。
- 长期记忆使用独立的 `$DSH_HOME/deepseek-chat/memory.json`。

## v0.1.0-beta.1 — 2026-11-19

[GitHub Release](https://github.com/SamuelChung2010/DSHift/releases/tag/v0.1.0-beta.1)

首个公开 beta：DSH 中的原生 Chat 模式、独立历史与输入框、流式回答与停止、多轮上下文、模型选择、文件上传、Chat → Agent 交接，以及 Markdown / LaTeX / Mermaid 渲染。本版本面向早期试用，后续版本增加了导入、长期记忆和渲染/性能改进。

## 更早版本

所有历史版本、安装包与校验信息见 [GitHub Releases](https://github.com/SamuelChung2010/DSHift/releases)。
