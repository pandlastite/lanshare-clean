# 局域网轻快传站 · 干净版

一台设备常驻运行，其他设备用浏览器打开地址就能互传文字、文件、照片——不联网、不上传、无需账号。

> 出厂状态：零历史数据、零密钥残留。所有数据只存在你自己的机器上。

## 为什么做这个

LocalSend 这类工具本身也是局域网传输，思路没问题。真正烦的是「发现设备」这一步——靠广播互相找对方，经常找不到。

换个思路：**让一台设备当中心，服务一直开着，其他设备用浏览器直接访问它**。不做设备发现，也就不存在「找不到对方」这回事。

## 功能

- **一台常驻，全设备可用**：任意一台设备（Windows 或 NAS / 服务器上的 Docker）跑起来，其他手机、电脑、平板用浏览器打开地址就能传，不用各装一个 App。
- **不用发现、不用配对**：只要能访问那台机器的地址就行，网络通就能用。
- **彻底离线**：数据只在你自己的设备之间流转，不联网、不过任何外部服务器。
- **三块功能相互独立**：文字、文件、照片各有自己的历史记录，互不干扰。
- **数据本地持久化**：文件与记录都存在本地，容器重建也不丢。

## 下载

Download 页（含 Windows 桌面版 / 便携版 / Docker 版）：<https://pandlastite.top/downloads/lanshare/download.html>

Windows 桌面版 / 便携版的可执行文件在官网下载页提供。Docker 部署包也可直接从本仓库的 [Release v1.0.0](https://github.com/pandlastite/lanshare-clean/releases/tag/v1.0.0) 下载 `lanshare-docker-1.0.0.zip`。

## 一、Windows 桌面版

- 双击打开 → 右下角托盘图标 → 点击「打开主窗口」
- 关窗口只是最小化到托盘，不会丢数据
- 数据存于 `C:\Users\你的用户名\AppData\Roaming\轻快传站\lanshare-data`
- 托盘右键 →「恢复出厂」可清空所有数据
- **页首显示局域网访问地址**（如 `http://192.168.3.29:54215`），手机连同一 WiFi 即可打开
- 地址端口每次启动随机，重新打开程序看页首即可

## 二、Docker 版

适合 NAS / 服务器 / 飞牛等有 Docker 的设备。

```bash
# 把源码传到设备，例如 /vol2/1001/docker/lanshare-clean
cd /vol2/1001/docker/lanshare-clean
docker compose up -d --build
```

然后浏览器打开 `http://设备IP:3345`。

### 配置（`docker-compose.yml`）

- **改端口**：把 `"3345:3344"` 里的 3345 换成你想要的端口
- **清空数据**：`docker compose down` → 删除 `./data` 目录 → 重新启动
- **可选访问密码**：服务端支持 `ACCESS_PASSWORD` 环境变量，启用后需通过请求头 `x-access-password` 或查询参数 `?pwd=` 携带密码。注意：**当前前端页面没有密码输入界面**，设置密码后普通浏览器访问会被 401 拦截，因此一般保持留空。

数据持久化在宿主机 `./data`，容器重建不会丢。完整说明见 [使用说明.md](使用说明.md)。

## 从源码运行 / 构建

需要 Node.js 18+。

```bash
npm install
npm start            # 启动 HTTP 服务，默认 3344 端口
npm run dev          # Electron 桌面版开发模式
npm run dist         # 打包 Windows 安装包（electron-builder）
```

## 技术栈

- 后端：Node.js + Express + Multer（零外部服务、无数据库）
- 桌面版：Electron 28
- Docker：`node:18-alpine` 镜像

## License

MIT
