# Co-op Code

![Co-op Code](assets/prod/coop-code-web-apple-touch-180.png)

Co-op Code 是一款本地优先的编程多智能体桌面应用。你可以在同一个工作区使用自己配置的 Codex、Claude Code 等智能体，查看会话、代码改动和终端输出。桌面端和 Web 界面默认使用简体中文。

## 核心特性

- **本地优先**。会话与应用数据保存在本机，服务默认只监听回环地址。
- **多智能体支持**。Code 模式统一管理项目、智能体会话、终端和 Git 改动。
- **独立的 Chat 浏览器**。在桌面端打开 AI 网站，重启应用后可继续使用已登录的会话。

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

## 下载 Windows x64 安装包

打开 [Co-op Code v0.1.15 发布页](https://github.com/Willen131/Co-op-Code/releases/tag/v0.1.15)，在 **Assets** 下下载 x64 `.exe`。可在 PowerShell 运行 `Get-FileHash .\文件名.exe -Algorithm SHA256`，与同页 `SHA256SUMS.txt` 中的值核对后再安装。

安装包由本项目自行构建，未使用商业代码签名证书。首次打开时，若 Windows SmartScreen 提示且你已核对下载来源和校验值，可点击「更多信息 → 仍要运行」。Code 模式所用的智能体需要在本机单独安装和配置。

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
