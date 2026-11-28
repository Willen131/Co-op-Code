# Co-op Code

![Co-op Code](assets/prod/coop-code-web-apple-touch-180.png)

Co-op Code 是运行在本机的编程智能体界面。你可以在同一个工作区使用自己配置的 Codex、Claude Code 等智能体，查看会话、代码改动和终端输出。桌面端和 Web 界面默认使用简体中文。

## 核心特性

- **本地优先**。会话与应用数据保存在本机，服务默认只监听回环地址。
- **多智能体支持**。Code 模式统一管理项目、智能体会话、终端和 Git 改动。
- **独立的 Chat 浏览器**。在桌面端打开 AI 网站，重启应用后可继续使用已登录的会话。

## 下载 Windows x64 安装包

打开 [GitHub Releases](https://github.com/Willen131/Co-op-Code/releases)，在所需版本的 **Assets** 下下载 x64 `.exe`，双击安装。可用同页的 `SHA256SUMS.txt` 核对下载文件。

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
