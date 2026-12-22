# MC 备份接收端（MC Backup Receiver）

独立运行在**另一台电脑**上的 Minecraft 服务端备份接收端：接收「MC 服务器控制面板（MC-Server-Panel）」上传的备份 zip，校验密钥与 SHA-256 后保存到本机。

和旧项目（MC-SyncHost / 飞书 / 锁）完全无关，不依赖 Node、不捆绑 Java，单个便携 exe 即可运行。

## 使用

1. 把 `MC-Backup-Receiver-1.0.0-portable.exe` 拷到另一台电脑（与运行服务端的面板电脑在同一局域网或可互相访问）。
2. 双击运行；首次启动如弹出 **Windows 防火墙**提示，请勾选「专用网络」并点「允许访问」。
3. 窗口「连接信息」里会显示接收端地址（如 `http://192.168.1.50:8765`，网卡有多个地址时每个都可以）和「接收设置」里的**密钥**（首次启动随机生成，可自行修改或点「随机」「复制」）。
4. 回到运行服务端的电脑，打开控制面板 →「备份 → 远程备份上传」：
   - **接收端地址**：填上面显示的地址之一
   - **密钥**：填接收端显示的同一串密钥
   - **远端标签**（可选）：接收端按标签分文件夹存放，留空用控制面板里的实例名称
   - 点「测试连接」→ 显示成功 →「保存上传设置」
5. 之后在备份记录里点某条的「**上传**」（带进度条即表示正在发送），或勾选「备份完成后自动上传」，手动 / 关服 / 定时备份完成后会自动发过来。
6. 收到的备份显示在下方「已接收的备份」列表中，可点「打开」查看所在文件夹或删除（移入回收站）。

## 功能

- **HTTP 接收服务**：监听 `0.0.0.0:<端口>`（默认 8765，可改 1024–65535），窗口关闭时自动停止。
- **鉴权**：所有接口要求请求头 `x-backup-token` 与密钥一致（SHA-256 摘要 + 定时安全比较）；密钥错误返回 401。
- **流式上传 + 校验**：边接收边写入临时文件并计算 SHA-256；校验 `Content-Length`、可选 `x-backup-sha256`，全部通过后原子重命名落盘；失败/中断自动清理临时文件。
- **防覆盖**：同名文件内容相同返回 `duplicate: true` 不重复占空间；同名但内容不同返回 409，不覆盖已有备份。
- **路径安全**：实例标签与文件名严格清理（去掉 `..`、路径分隔符与 Windows 非法字符，避开 `CON`/`NUL` 等保留名），所有文件只能落在保存目录内。
- **界面**：运行状态、本机局域网地址（一键复制）、密钥（随机生成 / 复制）、端口、保存目录（浏览 / 打开）、已接收备份列表（实例标签、文件名、大小、接收时间、来源 IP、SHA-256 摘要、打开 / 删除）、已接收份数与占用空间。
- 其他接口：`GET /api/backups` 返回清单 JSON；`GET /api/download?instance=&file=` 可直接下载某个已接收的备份（同样要求密钥）。

## 协议（v1）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/ping` | 测试连接；返回 `{ok, service:"mc-backup-receiver", version, hostname, port, time}` |
| `PUT /api/upload?instance=<标签>&file=<文件名>` | 请求体为 zip；头 `x-backup-token`（必填）、`Content-Length`（必填）、`x-backup-sha256`（可选）；返回 `{ok, file, instance, size, sha256, duplicate, receivedAt}` |
| `GET /api/backups` | 返回 `{ok, count, backups:[{instance,file,size,sha256,receivedAt,source}]}` |
| `GET /api/download?instance=&file=` | 下载已接收的备份 zip |

错误统一返回 JSON `{ok:false, code, error}`；状态码：400 名称/长度/SHA 格式错误、401 密钥错误、409 同名不同内容、411 缺 Content-Length、413 超过 8GB 上限、422 SHA-256 不一致。

## 数据位置

- 程序配置：`%APPDATA%\mc-backup-receiver\config.json`（`port` / `token` / `saveDir`）
- 接收到的备份：保存目录（默认「文档\MC-Backup-Receiver」），结构 `<保存目录>\<标签>\backup-YYYYMMDD-HHMMSS-原因.zip`，旁边附 `.meta.json`（大小 / SHA-256 / 接收时间 / 来源 IP）；上传中的临时文件以 `.upload-*.part` 开头，完成后自动消失。
- 删除备份会移入系统回收站。

## 开发与测试

```bash
npm test                     # 核心模块单元测试（config / receiver-server：鉴权、上传、去重、冲突、校验、路径安全、下载）
node test/smoke-ui.js        # 界面冒烟（开发版 Electron；可用 SMOKE_EXE=dist\MC-Backup-Receiver\MC-Backup-Receiver-1.0.0-portable.exe 指向打包后的 exe）
npm run dist                 # 打包单文件便携 exe（产物在 dist/MC-Backup-Receiver/）
```

- 界面冒烟会真实启动接收服务，用 HTTP 客户端上传文件，并验证界面显示、修改端口/密钥后重启监听、删除、停止/启动与关闭退出（使用独立的 `test/.smoke/` 数据，不碰真实配置）。
- 依赖：运行时无第三方 npm 依赖（仅 Node 内置模块 + Electron）；打包复用同机 `MC-Server-Panel` 里的 electron-builder 与 Electron 缓存。

## 目录结构

```
src/main/config.js            接收端配置（端口/密钥/保存目录校验、原子保存）
src/main/receiver-server.js   HTTP 接收服务（鉴权、流式落盘、SHA-256、去重/冲突、清单、下载）
src/main/main.js              Electron 主进程、IPC、窗口关闭时停止服务
src/preload/preload.js        contextBridge 安全 API
src/renderer/                 界面（index.html / styles.css / app.js）
test/unit.test.js             单元测试
test/smoke-ui.js              界面冒烟
```
