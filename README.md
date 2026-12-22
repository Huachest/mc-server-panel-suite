# MC Server Panel Suite

Minecraft Java 版服务端工具套件，包含两个互相配合的 Windows 桌面程序（Electron，纯本地运行，不依赖 Node / Java 环境）：

- **`server-panel/`** — MC 服务器控制面板：多实例管理、控制台、文件、玩家、备份与远程上传、计划任务。
- **`backup-receiver/`** — MC 备份接收端：运行在另一台电脑上，接收控制面板上传的备份 zip，密钥 + SHA-256 校验后保存。

两个程序均已打包为单文件便携 exe，可在本仓库的 Releases 页面下载。

## 预览

| 控制台 | 文件管理 |
| --- | --- |
| ![控制台](server-panel/docs/screenshots/console.png) | ![文件管理](server-panel/docs/screenshots/files.png) |

| 设置与 server.properties | 备份与远程上传 |
| --- | --- |
| ![设置](server-panel/docs/screenshots/settings.png) | ![备份](server-panel/docs/screenshots/remote-upload.png) |

## 功能概览

### 服务器控制面板（server-panel）

- **多实例管理**：左侧实例列表可新建多个服务端实例（各自独立的文件夹、设置、日志、备份与计划任务）；每项右侧有「改名」和「删除」按钮，删除只从面板移除配置，不删除服务端文件夹与已有备份。
- **启动控制**：启动 / 停止 / 重启 / 强制结束；自动识别 `server.jar`（Paper、Spigot、原版等）或 Forge / NeoForge 的 `win_args.txt`，自动按版本选择 Java 17 / 21。
- **控制台**：实时日志、命令输入（回车发送，↑/↓ 历史命令）、自动滚动、筛选、清空显示。
- **文件管理**：浏览服务端目录、上传（多选 / 拖拽）、新建文件 / 文件夹、删除（移入系统回收站）。
- **玩家**：在线玩家查询、OP、白名单、封禁。
- **设置**：实例参数（内存、Java、启动方式等）与 `server.properties` 表单（`true` / `false` 自动显示为开关，保留注释与顺序）。
- **备份**：整包备份服务端文件夹（排除 `logs`、`crash-reports`）、关服自动备份、保留份数、立即备份、恢复（恢复前自动保护备份）、删除。
- **远程备份上传**：把备份流式 PUT 到另一台电脑运行的备份接收端，SHA-256 校验，带进度百分比，可手动上传或备份完成后自动上传。
- **计划任务**：每日自动备份 / 每日自动重启。

### 备份接收端（backup-receiver）

- HTTP 服务，默认端口 `8765`，监听局域网地址。
- 所有接口要求密钥（`x-backup-token`，常量时间比较），密钥错误返回 401。
- 流式接收 + 临时文件 + SHA-256 校验 + 原子重命名；同名同内容不重复保存，同名不同内容返回 409 不覆盖。
- 标签与文件名严格清理，防路径穿越；单文件上限 8GB。
- 界面显示本机地址、密钥、保存目录、已接收备份列表（打开 / 删除）。

## 目录结构

```text
server-panel/
  src/main/        主进程：实例配置、Java 检测、启动/停止、备份、远程上传、文件、玩家、属性
  src/preload/     预加载脚本（安全 IPC 桥）
  src/renderer/    界面（HTML / CSS / 原生 JS）
  scripts/         打包脚本（electron-builder 单文件便携 exe）
  test/            单元测试、界面冒烟测试、模拟服务端 fixture
backup-receiver/
  src/main/        接收端 HTTP 服务与配置
  src/preload/     预加载脚本
  src/renderer/    界面
  scripts/         打包脚本
  test/            单元测试、界面冒烟测试
```

## 开发与运行

需要 Node.js 20+ 与 npm。

```bash
# 控制面板
cd server-panel
npm install
npm start        # 开发模式启动
npm test         # 单元测试
npm run dist     # 打包单文件便携 exe -> dist/MC-Server-Panel/MC-Server-Panel-1.0.0-portable.exe

# 备份接收端
cd ../backup-receiver
npm install
npm start
npm test
npm run dist     # -> dist/MC-Backup-Receiver/MC-Backup-Receiver-1.0.0-portable.exe
```

界面冒烟测试（Electron + Playwright，端到端跑完整流程）：

```bash
node test/smoke-ui.js
# 也可以对打包后的 exe 跑：
SMOKE_EXE=dist/MC-Server-Panel/MC-Server-Panel-1.0.0-portable.exe node test/smoke-ui.js
```

各子项目更多说明见 [`server-panel/README.md`](server-panel/README.md) 与 [`backup-receiver/README.md`](backup-receiver/README.md)，以及各自目录中的 `使用说明.txt`。

## 说明

- `node_modules/`、`dist/`、测试临时目录与编译好的 exe 不提交到仓库；exe 请放在 Releases。
- 远程上传仅用于局域网 / 你自己填写的接收端地址，接收端需要保持打开并允许 Windows 防火墙「专用网络」访问。
- License: [MIT](LICENSE)
