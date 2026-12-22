# MC 服务器控制面板（MC Server Panel）

一个**独立的 Windows 桌面 Minecraft 服务端控制面板**，和原来的联机托管器（MC-SyncHost）完全分开，不依赖同步/飞书/锁功能。用于在本机管理自己的 Minecraft 服务端。

## 功能

- **多实例管理**：左侧实例列表，可新建多个服务端实例，各自独立的文件夹、设置、日志、备份与计划任务；列表每项带「改名（铅笔）」和「删除（垃圾桶）」按钮。删除只从面板移除配置，不删服务端文件夹和已有备份；运行中的实例需先停止才能删除。
- **启动控制**：启动、停止（等待保存退出）、重启、强制结束；自动识别启动方式：
  - 根目录 `server.jar`（原版 / Paper / Fabric / Spigot 等 jar，`-jar xxx.jar nogui`）
  - Forge / NeoForge 的 `libraries/.../win_args.txt`（`@win_args.txt nogui`）
  - 也可在「设置」里手动指定启动方式与 jar 文件名。
- **控制台**：实时日志（服务端 stdout/stderr + 面板操作）、命令输入框（回车发送，↑/↓ 历史命令）、自动滚动、日志筛选、清空显示，并写入本地日志文件。
- **Java 自动选择**：自动检测本机 Java（`JAVA_HOME`、`PATH`、常见安装目录，以及旧程序留下的运行时），并按服务端版本选择：MC < 1.20.5 优先 Java 17，MC ≥ 1.20.5 优先 Java 21；也可手动指定 `java.exe`。**不在 exe 内捆绑 Java**。
- **文件管理**：浏览服务端目录、上传（支持多选与拖拽）、新建文件/文件夹、删除（移入系统回收站）。
- **玩家管理**：在线玩家（Server List Ping）、OP 管理员（`ops.json`）、白名单（`whitelist.json`）、封禁玩家（`banned-players.json`）；未填 UUID 时按昵称生成离线 UUID。
- **server.properties**：可视化编辑全部属性（保留注释和原行序），支持添加属性、文本编辑、创建默认配置。
- **备份**：整包备份服务端文件夹（world、mods、libraries、config 等，排除 `logs`、`crash-reports`）；运行中备份会先 `save-off` + `save-all`；关服自动备份、保留份数、立即备份、恢复（恢复前自动再备份当前状态）、删除。
- **远程备份上传（2026-12-19 新增）**：在「备份 → 远程备份上传」填写另一台电脑运行的「备份接收端」地址（如 `http://192.168.1.50:8765`）、密钥与可选远端标签；支持「测试连接」、在每条备份上点「上传」（带进度条）、以及开启「备份完成后自动上传（手动 / 关服 / 定时备份）」。上传走 HTTP 到接收端，密钥与 SHA-256 校验，接收端校验通过后原子落盘；不经过任何第三方云服务。
- **计划任务**：每个实例可设「每日自动备份」和「每日自动重启」（到点保存并停止后自动重启）；需要保持面板打开。
- **安全提示**：关闭窗口时若仍有服务端运行会弹窗确认，先停止服务端再退出。

## 使用

1. 双击 `MC-Server-Panel-1.0.0-portable.exe`。
2. 点击「新建服务端实例」，填名称并选择服务端根目录（例如 `F:\桌面\MC-SyncHost\server-files01`）。**不会移动或修改文件夹里原有文件**。
3. 点击「启动服务端」即可；如提示 EULA，可一键写入 `eula.txt`。
4. 切到「文件 / 玩家 / 备份 / 设置 / 计划任务」页签管理服务端。
5. 需要把备份存到另一台电脑时：在那台电脑打开 `MC-Backup-Receiver`（见 `..\MC-Backup-Receiver\README.md`），记下它显示的**接收端地址**和**密钥**；回到本面板「备份 → 远程备份上传」填入地址、密钥（可填一个远端标签，留空用实例名称），点「测试连接」→「保存上传设置」；之后点某条备份的「上传」，或勾选自动上传。接收端程序首次运行若弹出 Windows 防火墙提示，请允许「专用网络」访问。

- 程序为单文件便携版，可放在任意目录运行；首次启动会解包到临时目录（约几秒）。
- 数据目录：`%APPDATA%\mc-server-panel\`
  - `config.json`：实例配置
  - `backups\<实例ID>\`：本地备份 zip
  - `logs\<实例ID>-YYYY-MM-DD.log`：控制台日志
- 删除实例只从面板移除配置，不会删除服务端文件夹和已有备份。
- 服务端文件夹里的文件（世界、mod、配置）都由你自行管理；只有你主动点击上传 / 开启自动上传时，备份 zip 才会发给你填写的那台「备份接收端」。
- 远程上传配置按实例保存在 `config.json` 的 `remoteBackup` 字段（`url` / `token` / `autoUpload` / `label`），与本地备份互不影响。

### 远程备份上传协议（v1）

- `GET /api/ping`：`x-backup-token` 头校验；返回 `{ok, service, version, hostname, port}`（service 固定为 `mc-backup-receiver`）。
- `PUT /api/upload?instance=<标签>&file=<备份文件名>`：请求体为备份 zip；头 `x-backup-token`、`Content-Length`、可选 `x-backup-sha256`（发送端计算并校验）；成功后返回 `{ok, file, instance, size, sha256, duplicate, receivedAt}`；密钥错误 401、SHA-256 不一致 422、同名不同内容 409。
- 接收端保存在 `<保存目录>/<标签>/<备份文件名>`，旁边写 `<备份文件名>.meta.json`（大小、SHA-256、接收时间、来源 IP）；相同内容重复上传返回 `duplicate:true` 不重复占空间。

## 开发与测试

```bash
npm install            # 安装依赖（Electron、archiver、extract-zip 等）
npm test               # 核心模块单元测试（config / properties / players / launch / backup / files / java / remote-upload）
npm start              # 开发模式启动
node test/smoke-ui.js  # 界面冒烟（Mock 服务端 + 模拟接收端：新建→启动→控制台→文件→玩家→设置→备份→定时备份→关服自动备份→远程上传/自动上传→恢复→退出）
npm run dist           # 打包单文件 portable exe（产物在 dist/MC-Server-Panel/）
```

- 界面冒烟可用 `SMOKE_EXE=dist\MC-Server-Panel\MC-Server-Panel-1.0.0-portable.exe` 指向打包后的 exe。
- 打包与冒烟均使用独立数据目录，不触碰真实服务端。
- `test/fixtures/mock-server.jar` 为测试用 Mock 服务端（仅用于自动化测试，不参与打包分发）。

## 目录结构

```
src/main/config.js          实例配置（校验、持久化）
src/main/java.js            Java 检测、版本解析与按 MC 版本选择
src/main/launch.js          启动方式识别（jar / Forge win_args）
src/main/properties.js      server.properties 解析与无损更新
src/main/players.js         ops / whitelist / banned 管理
src/main/files.js           文件管理（路径越界保护）
src/main/backup.js          整包备份 zip / 列表 / 恢复 / 保留策略
src/main/remote-upload.js   远程备份上传（测试连接 / SHA-256 / 流式上传 / 进度与错误提示）
src/main/server-manager.js  进程管理、控制台日志、Server List Ping
src/main/main.js            Electron 主进程、IPC、调度器、窗口
src/preload/preload.js      contextBridge 安全 API
src/renderer/               界面（index.html / styles.css / app.js）
```
