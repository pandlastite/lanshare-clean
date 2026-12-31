# 轻快传站 · 快传台 v2.1

一台设备常驻运行，其他设备用浏览器打开地址就能互传**文字、视频、图片、文件**——不联网、不上传、无需账号，并且**原生开放 AI Agent 自动投递接口**。

> 出厂状态：零历史数据、零预置私钥。每台设备首次启动都会自动生成自己独立的本地 HTTPS 证书，所有数据只存在你自己的机器上。

## v2.1 核心亮点（比 LocalSend 多了什么）

- **🤖 AI Agent 自动投递接口（HTTP API + 本地投递箱）**：
  - 让 Claude Code、Cursor、Antigravity、OpenClaw、Python、curl 或 ComfyUI 等脚本**直接把生成的视频、图片、文字、文件推送到你的手机**，无需人手拖拽点击。
  - 网页右上角点击 **`🤖 Agent`** 即可一键复制 **Agent 提示词 / Skill 说明**、复制接口地址、或发送测试消息。
  - **本地 `inbox/` 自动投递箱**：把文件丢进 `inbox/` 目录 1.5 秒自动上屏到手机；子目录名自动成为分组标签；`msg_*.txt` 自动转为文字卡片。
  - 支持可选 `AGENT_TOKEN` 鉴权（`Authorization: Bearer <token>` 或 `X-Agent-Key`）。
- **小红书双列瀑布流媒体画廊**：手机端、桌面端均清晰美观，支持按「全部 / 视频 / 图片 / 分组标签」筛选，右下角直接显示格式与体积（如 `MP4 · 2.4 MB`）。
- **视频直接点播 + 无遮罩无限重播 + 全屏灯箱**：卡片轻点即播放（HTTP `206 Range` 拖动进度条，无原生灰色控制遮罩），右上角 `⛶` 一键进入全屏灯箱并左右切换。
- **内置零配置 HTTPS 满血版**：纯 Node.js 启动时自动生成每台机器独立的双层本地证书（10 年根 CA + 365 天服务器证书），手机打开 HTTPS 端口即可解锁**一键转发 / 存相册 / 复制图片**。
- **更顺手的文字与上传体验**：移动端默认直达「文字」标签、桌面端左侧文字吸顶右侧媒体流；超过 4 行自动折叠；支持全屏拖拽多选混合上传与 `Ctrl+V` 粘贴截图。
- **完全兼容 v1.0 / v2.0 历史数据**：升级时自动保留并迁移原有 `data.json` 与 `uploads/` 记录。

## 下载

下载页（Windows 安装版 / 便携版 / Docker 部署包）：<https://pandlastite.top/downloads/lanshare/download.html>

Docker 部署包也可从本仓库 [Releases](https://github.com/pandlastite/lanshare-clean/releases) 直接下载 `lanshare-docker-2.1.0.zip`。

## 快速让 AI Agent 接入

服务启动后，访问任意实例地址，或点击网页右上角 **`🤖 Agent`** 按钮：

```bash
# 发送文字
curl -X POST "http://127.0.0.1:3344/api/agent/push" \
  -H "Content-Type: application/json" \
  -d '{"text":"Agent 任务完成，请查收！"}'

# 同时发送视频/图片、文字和分组标签
curl -X POST "http://127.0.0.1:3344/api/agent/push" \
  -F "tag=生成成片" \
  -F "text=附言说明" \
  -F "files=@video.mp4" \
  -F "files=@cover.jpg"

# 读取手机最新发送的内容
curl "http://127.0.0.1:3344/api/agent/latest?limit=5"

# 获取给 AI Agent 的动态接入说明（Markdown）
curl "http://127.0.0.1:3344/api/agent/skill"
```

Windows 桌面版启动后优先使用固定端口 `3344`（HTTP）/ `3345`（HTTPS），并自动在 `~/.kuaichuantai/endpoint.json` 写入最新接口与 `inbox` 目录地址，方便本地 Agent 自动发现。

## 一、Windows 桌面版

- 双击打开 → 页首自动显示本机局域网 **HTTPS 满血版** 与 **HTTP** 访问地址，点击即可复制。
- 手机与电脑连同一 WiFi，打开地址即可互传；首次使用若 Windows 防火墙弹窗请勾选允许。
- 关窗口默认最小化到右下角托盘，不丢数据；页面底部提供「开机自动启动」「打开投递箱」「打开数据目录」「恢复出厂」。
- 数据默认存于 `C:\Users\你的用户名\AppData\Roaming\轻快传站\lanshare-data`（恢复出厂会保留本地证书）。

## 二、Docker 版（NAS / 服务器 / 飞牛）

```bash
cd lanshare-docker-2.1.0
docker compose up -d --build
```

启动后：
- HTTP 地址：`http://设备IP:3344`
- HTTPS 满血版地址：`https://设备IP:3345`
- Agent 自动投递箱：宿主机 `./data/inbox`（放入文件自动同步到网页端）

建议在 `docker-compose.yml` 里把 `LAN_IP=` 改成宿主机局域网 IP（例如 `LAN_IP=192.168.1.100`）。完整说明见 [使用说明.md](使用说明.md)。

## 从源码运行 / 构建

需要 Node.js 18+。

```bash
npm install
npm start            # 启动 HTTP (3344) + HTTPS (3345) 服务与 Agent 接口
npm run check        # 语法校验
npm run dev          # Electron 桌面版开发模式
npm run dist:docker  # 生成 Docker 部署包 dist/lanshare-docker-2.1.0.zip
npm run dist         # 打包 Windows 安装版与便携版 EXE
```

## 技术栈

- 后端：Node.js + Express + Multer + 内置 `crypto` 自动 X.509 v3 证书生成（零额外依赖、无数据库）
- 桌面版：Electron 28
- Docker：`node:18-alpine`

## License

MIT
