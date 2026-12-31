# 轻快传站 · 快传台 v2.0

一台设备常驻运行，其他设备用浏览器打开地址就能互传**文字、视频、图片、文件**——不联网、不上传、无需账号。

> 出厂状态：零历史数据、零预置私钥。每台设备首次启动都会自动生成自己独立的本地 HTTPS 证书，所有数据只存在你自己的机器上。

## v2.0 更新亮点

- **小红书双列瀑布流媒体画廊**：手机端、桌面端均清晰美观，支持按「全部 / 视频 / 图片 / 分组标签」筛选，右下角直接显示格式与体积（如 `MP4 · 2.4 MB`）。
- **视频直接点播 + 无遮罩无限重播 + 全屏灯箱**：卡片轻点即播放（HTTP `206 Range` 拖动进度条，无原生灰色控制遮罩），右上角 `⛶` 一键进入全屏灯箱并支持左右切换。
- **内置零配置 HTTPS 满血版**：纯 Node.js 启动时自动生成每台机器独立的双层本地证书（10 年根 CA + 365 天服务器证书），手机打开 HTTPS 端口即可解锁**一键转发 / 存相册 / 复制图片**（无需安装证书也可点「高级 → 访问」直接用；可选下载根证书彻底去除提示）。
- **更顺手的文字与上传体验**：移动端默认直达「文字」标签、桌面端左侧文字吸顶右侧媒体流；超过 4 行自动折叠；支持全屏拖拽多选混合上传与 `Ctrl+V` 粘贴截图。
- **完全兼容 v1.0.0 历史数据**：升级时自动保留并迁移原有 `data.json` 与 `uploads/` 记录。

## 下载

下载页（Windows 安装版 / 便携版 / Docker 部署包）：<https://pandlastite.top/downloads/lanshare/download.html>

Docker 部署包也可从本仓库 [Releases](https://github.com/pandlastite/lanshare-clean/releases) 直接下载 `lanshare-docker-2.0.0.zip`。

## 一、Windows 桌面版

- 双击打开 → 页首自动显示本机局域网 **HTTPS 满血版** 与 **HTTP** 访问地址，点击即可复制。
- 手机与电脑连同一 WiFi，打开地址即可互传；首次使用若 Windows 防火墙弹窗请勾选允许。
- 关窗口默认最小化到右下角托盘，不丢数据；页面底部提供「开机自动启动」「打开数据目录」「恢复出厂」。
- 数据默认存于 `C:\Users\你的用户名\AppData\Roaming\轻快传站\lanshare-data`（恢复出厂会保留本地证书，手机无需重装根证书）。

## 二、Docker 版（NAS / 服务器 / 飞牛）

```bash
# 将解压后的目录上传到你的设备
cd lanshare-docker-2.0.0
docker compose up -d --build
```

启动后：
- HTTP 地址：`http://设备IP:3344`
- HTTPS 满血版地址：`https://设备IP:3345`

建议在 `docker-compose.yml` 里把 `LAN_IP=` 改成宿主机局域网 IP（例如 `LAN_IP=192.168.1.100`），这样容器自动签发的本地证书会精确包含宿主机 IP。完整说明见 [使用说明.md](使用说明.md)。

## 从源码运行 / 构建

需要 Node.js 18+。

```bash
npm install
npm start            # 启动 HTTP (3344) + HTTPS (3345) 服务
npm run check        # 语法校验
npm run dev          # Electron 桌面版开发模式
npm run dist:docker  # 生成 Docker 部署包 dist/lanshare-docker-2.0.0.zip
npm run dist         # 打包 Windows 安装版与便携版 EXE
```

## 技术栈

- 后端：Node.js + Express + Multer + 内置 `crypto` 自动 X.509 v3 证书生成（零额外依赖、无数据库）
- 桌面版：Electron 28
- Docker：`node:18-alpine`

## License

MIT
