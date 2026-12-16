# Co-op Code

![Co-op Code](assets/prod/coop-code-web-apple-touch-180.png)

Co-op Code 是一款本地优先的编程多智能体桌面应用。你可以在同一个工作区使用自己配置的 Codex、Claude Code 等智能体，查看会话、代码改动和终端输出。桌面端和 Web 界面默认使用简体中文。

## 核心特性

- **本地优先**。会话与应用数据保存在本机，服务默认只监听回环地址。
- **多智能体支持**。Code 模式统一管理项目、智能体会话、终端和 Git 改动。
- **独立的 Chat 浏览器**。在桌面端打开 AI 网站，重启应用后可继续使用已登录的会话。

## v0.1.27 更新

- **父智能体审批子任务与委派图标展示**：新增按项目配置的审批委派选项，可将子会话审批请求路由至父会话并通过 `coop_child_approval` MCP 工具审阅，每次决策均复核归属、谱系、项目、只读预设与运行模式限制，不安全请求自动升级交由用户处理；任务进度卡的已委派子任务行同步展示对应智能体/驱动图标。
- **技能管理器与后端卡死自恢复**：新增驱动技能管理器弹窗与详情面板（支持本地技能开关、附属文件查看与严格路径沙箱防护，Claude 只读会话开放 `Skill` 工具）；桌面端新增 15 秒后端心跳检测，连续 3 次失败后自动清理进程树并从快照重载恢复，同时加固服务端工具超时、沙箱回执与工作区脏文件同步。
- **遥测图表重设计与步骤详情抽屉**：遥测弹窗新增折线图、环形仪表、堆叠柱状图与子智能体甘特时间线，支持按状态筛选与费用/配额分栏；点击 Top 5 步骤或工具调用可在弹窗内展开详情抽屉，按需拉取完整输出并提供命令、改动差异与输出一键复制。

## v0.1.26 更新

- **遥测弹窗分标签页与压缩详情**：将输入框遥测弹窗拆分为概览、Token、工具、技能/压缩与子智能体标签页，支持展示最近一次完成的压缩详情（含会话级与无运行压缩记录）；ACP 支持带指令的 `/compact`，Antigravity 同步捕获轮次末尾之后的检查点。
- **未读会话角标保留与子智能体通知设置**：按会话统计未读的完成、计划、失败与审批请求，仅在打开对应会话时清除角标和提示，窗口重新获得焦点时不再清空角标，并补齐 Windows 覆盖图标说明；新增子智能体完成通知开关与设置搜索项。
- **自动压缩阈值回退**：当模型覆盖未提供自动压缩阈值或模型不自动压缩时，自动回退至服务端提供的阈值展示。

## v0.1.25 更新

- **费用估算与压缩后 Token 统计**：按模型费率表在输入框遥测弹窗中展示每轮与会话估算费用及缓存节省金额（无定价模型自动留空）；关联 ACP、Antigravity、Codex、OpenCode 的压缩后用量回落，准确记录跨轮、手动与原生检查点的压缩后 Token 数。
- **中断任务摘要回收与已委派任务折叠**：被中断的接力子任务在 `task_status` 与委派完成回传中上报脱敏工作摘要（中断原因、工具次数、涉及文件），预算守卫与上下文受限预设标签逻辑同步完善；任务进度卡将已完成的委派任务收折进默认折叠的「已完成委派任务 · N」分组，仅在展开时挂载明细行。
- **索引读取、资源释放与弹窗体验修复**：活跃会话列表走壳索引读取，关闭作用域时清理录屏监听与远端轮询，流式渲染复用时间线行并跳过无效 Markdown 扫描；修复对话框在保持挂载的 portal、嵌套弹窗与窄屏详情面板中再次打开时未关闭已有弹层的问题。

## v0.1.24 更新

- **会话遥测、输出速度与自动压缩阈值**：在聊天输入框与会话详情中新增每轮输出速度、累计 Token/缓存命中、压缩次数及递归子智能体用量遥测；实时显示各驱动的自动压缩阈值与来源，并区分手动（`/compact`）与自动压缩记录。
- **界面配色动效与独立记忆开关**：统一中性冷白/炭黑配色及 Windows 标题栏配色，优化菜单/弹窗/标签切换过渡动效，右侧面板标签栏支持浏览器式自适应宽度；新增全局记忆与项目记忆的独立加载开关，并修复全权限模式下误显示「启用自动模式」提示。
- **沙箱安全加固与 Windows 稳定性修复**：拦截静态资源、附件与手机共享目录的软链/NTFS junction 逃逸，加固 WebSocket 与预览隔离；跨轮合并未完成的 `task_plan` 计划；修复 Windows 子进程清理、过期维护锁回收与 ACP Registry 平台 `tar` 解压问题，并优化热路径性能。

## v0.1.23 更新

- **Windows 顶部标题栏与 Bento 圆角画布对齐**：引入统一的 38px 顶部底座标题栏带，让 Windows 原生窗口按钮、面板切换、侧边栏控制与拖拽区共线并融入浅色/深色主题，彻底修复原生标题栏遮挡主画布与 Chat 画布右上角 16px 圆角的问题。
- **Chat 与 Code 模式无缝切换**：将桌面端 Chat 模式标签栏上移至 38px 顶部底座带，回收空态冗余头部高度与过时的右侧按钮留白，切换模式时不再发生纵向跳动，同时保持 macOS、Web 与移动端的紧凑布局不变。

## v0.1.22 更新

- **全新 Warm Editorial Minimalism 界面重设计**：统一桌面端与 Web 端的 Warm Ivory（浅色）与 Warm Charcoal（深色）双主题及翡翠绿语义强调色，采用暖色底座与 16px 圆角内嵌画布的 Bento 布局，重塑新建会话空态、双层同心输入框、侧边栏、Chat 浏览器、消息时间线、底部终端抽屉与全部 11 个设置分类，并同步 Electron 启动画布与 Windows 标题栏配色，消除主题切换闪烁。
- **多智能体编排与委派增强**：加固只读沙箱、嵌套深度与 Windows 锁键安全；新增 MCP 无损输出折叠与智能执行工具，支持将主会话未提交改动同步到子智能体 worktree，并在子任务时间线展示带范围与命令校验的「已验证回执」。
- **性能、稳定性与远程访问加固**：优化本地渲染、事件回放与热路径性能，修复标题生成闪烁卡死与 Windows 临时目录删除失败问题；在设置页新增只读无项目会话缓存入口，并加固 Tailscale 远程访问、路径沙箱与 RPC 鉴权边界。

## v0.1.21 更新

- 修复 Codex 多账号 shadow home 软链共享顶层 SQLite 数据库导致的 WAL 损坏、`SQLITE_BUSY` 冲突及新会话阻塞问题，各 shadow home 改为独立保存 SQLite 库并在启动时自动修复旧软链。
- 兼容 Windows 无管理员权限/未开开发者模式场景：目录改用 junction，文件符号链接遇 `EPERM` 时自动降级为清单托管复制且不覆盖未知用户文件。

## v0.1.20 更新

- 修复 Windows 共享目录根路径显示异常（如 `C:\/`、`F:\ / dir`），并重构手机端会话抽屉的文件预览界面：移除重复顶栏、采用紧凑顶栏与底部操作栏，新增支持双指捏合、拖拽与双击缩放的图片预览画布。
- 统一全部 22 个智能体驱动的四通道计划事件（`task_plan`、`coop_tool_call`、ACP `plan`、`TodoWrite` 与 Codex），新增跨轮未完结计划零静态预算动态续勾提示，并修复跨轮活跃执行时任务进度卡停转或误标「上一份计划 / 闲置」的问题。
- 修复手机配对会话中聊天图片与工作区媒体被误判无主机读权限的问题，允许在已共享目录沙箱内正常加载并严格阻止越界及软链接访问。

## v0.1.19 更新

- MCP 工具支持分级加载和按需预热，首次使用浏览器工具时可自动展开浏览器面板。
- 改进预设子会话委派、只读任务收尾与沙箱隔离，并在界面显示预设上下文上限。

## v0.1.18 更新

- Antigravity 子会话的工作以时间线展示，便于查看任务执行过程。
- 主会话支持通过自然语言按预设名称委派任务。
- Android 手机端更新至 **1.3.2**：新增有界 Office/ZIP/大文本/图片本地预览与设置页下载队列，加固 Tailscale 私网直连、WebView 同源与文件预览安全，并优化远程 ZIP、OOXML 流式解析与窄屏样式重算性能。

## v0.1.17 更新

- 新增智能体预设、配额回退和项目记忆，更新技能管理器、任务清单和工具活动卡片。
- 加固任务委派和访问控制，改进后台任务生命周期及 Windows 离线运行依赖。

## v0.1.16 更新

- 任务清单可接续重试并显示子会话活动；Antigravity 断流重试时会显示次数和等待时间。
- 已配对手机可刷新配额、选择电脑上的项目目录。优化工作区索引、会话历史和流式 Markdown 渲染。

## v0.1.15 更新

- 手机上的会话文件链接现在按电脑设置的共享范围打开。新版 Android 客户端可预览和分段保存大文件，并显示保存进度。
- 已配对手机可以查看电脑的用量统计。用量页新增「配额」标签，集中查看 API 用量和订阅限额。

## v0.1.14 更新

- 已配对的手机可以直接开关 API 委派，修改对当前环境的所有会话生效。
- 手机现在可以只读浏览电脑文件。桌面端默认共享当前项目，也可以添加目录或选择所有本地磁盘。[手机访问指南](docs/user/remote-access.md#connect-a-phone-with-tailscale)

## v0.1.13 更新

- 在聊天输入框的模型选择弹窗左下角，可以直接开关「API 委派」。设置对当前环境的所有会话生效，也可在设置页中修改。
- API 委派默认自动脱敏疑似凭据，保留源码行号。还可选择严格拦截、仅拦敏感文件与本机密钥，或逐次批准将敏感附件发送到指定模型 API。[API 委派指南](docs/user/text-generation.md#delegate-to-an-expert-api)

## v0.1.12 更新

- **查看任务进度**。展开会话里的「任务进度」，可以按步骤查看执行过的命令、涉及的文件和工具结果。「已委派任务」列出专家分工和使用的模型。[活动记录](docs/user/activity-log.md#task-progress)
- **后台委派给专家模型**。Code 可以在专家分析期间继续当前任务，稍后取回结果。在「设置 → API 委派」中为目标启用「发送前预览上下文」，就能先确认要交给该模型的内容。[API 委派指南](docs/user/text-generation.md#delegate-to-an-expert-api)
- **Windows 安装和托盘**。安装时可选择语言和目录。默认关闭主窗口后，应用会留在系统托盘；点击托盘图标可恢复窗口，从托盘菜单可退出。

## 下载安装包

| 平台               | 版本       | 下载                                                                                                                        |
| ------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| Windows x64 电脑端 | **0.1.27** | [下载 Windows 安装包（EXE）](https://github.com/Willen131/Co-op-Code/releases/download/v0.1.27/Co-op-Code-0.1.27-x64.exe)   |
| Android 手机端     | **1.3.5**  | [下载 Android 安装包（APK）](https://github.com/Willen131/Co-op-Code/releases/download/v0.1.24/Co-op-Code-Mobile-1.3.5.apk) |

Windows 安装包与 [SHA256SUMS.txt](https://github.com/Willen131/Co-op-Code/releases/download/v0.1.27/SHA256SUMS.txt) 位于 [v0.1.27 发布页](https://github.com/Willen131/Co-op-Code/releases/tag/v0.1.27)，Android 1.3.5 安装包位于 [v0.1.24 发布页](https://github.com/Willen131/Co-op-Code/releases/tag/v0.1.24)。

Windows 安装包由本项目自行构建，未使用商业代码签名证书。首次打开时，若 Windows SmartScreen 提示且你已核对下载来源和校验值，可点击「更多信息 → 仍要运行」。Code 模式所用的智能体需要在本机单独安装和配置。

### 手机扫码配对

1. 在电脑和手机上分别安装对应版本的 Co-op Code。两台设备都连接 Tailscale，登录同一个 Tailscale 账号，并在 [Tailscale DNS 设置](https://login.tailscale.com/admin/dns) 中启用 **MagicDNS** 和 **HTTPS Certificates**。
2. 在电脑端打开 **设置 → 手机访问**，开启 **Tailscale 手机访问**，生成配对二维码。
3. 在 Android App 中点 **扫描配对码**，允许使用相机，对准电脑上的二维码。每个码只能使用一次，3 分钟内有效；过期后可在电脑端重新生成。

配对成功后，手机会记住这台电脑。保持电脑端运行、两台设备连接 Tailscale，即可在手机上查看会话、发送消息和浏览电脑共享的文件。

## 从源码构建

在仓库根目录打开 PowerShell，使用 Node.js **26.13.1** 和 pnpm **12.14.0**。

```powershell
pnpm install --frozen-lockfile
pnpm run build:desktop
node ".\apps\desktop\scripts\start-electron.mjs"
```

构建 Windows x64 安装包还需要 Rust 的 `x86_64-pc-windows-msvc` 目标、Python 3、Visual Studio C++ Build Tools 和 Windows SDK。完整前置条件见 [Windows 安装包构建要求](docs/operations/development.md#windows-installer-prerequisites)。

```powershell
rustup target add x86_64-pc-windows-msvc
pnpm run dist:desktop:win:x64 --output-dir release
```

Windows 默认将会话数据库保存在 `%LOCALAPPDATA%\CoopCodeOffline\userdata`，Chat 的浏览器配置和登录态保存在同级的 `desktop-userdata`。可在启动前设置 `COOP_CODE_HOME` 更换数据根目录。

在 Code 模式的设置中打开「Chat 浏览器」可管理 AI 网站。如需退出所有 Chat 网站，在该页清理站点数据并确认关闭标签页。

## 上游与许可证

Co-op Code 基于 T3 Tools Inc. 以 MIT 许可发布的 [T3 Code](https://github.com/pingdotgg/t3code) 改造，提供本地优先的简体中文版。项目许可见 [LICENSE](LICENSE)，上游原始版权声明和 MIT 许可全文见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。

## 文档

- [安装和 provider 设置](docs/user/install.md)
- [权限模式](docs/user/permission-modes.md)
- [版本控制](docs/user/source-control.md)
- [项目架构](docs/internals/overview.md)
