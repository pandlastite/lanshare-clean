# 局域网轻快传站 · Docker 版

适合 NAS、服务器、飞牛等有 Docker 的设备。数据全部存在你自己的机器上。

## 三步部署

1. 把本目录整个上传到设备，例如 `/vol2/1001/docker/lanshare-clean`
2. 进入目录并启动：

   ```bash
   cd /vol2/1001/docker/lanshare-clean
   docker compose up -d --build
   ```

3. 浏览器打开 `http://设备IP:3345`

## 常用配置

编辑 `docker-compose.yml`：

- **改端口**：把 `"3345:3344"` 里的 3345 换成你想要的端口
- **可选访问密码**：服务端支持 `ACCESS_PASSWORD`；启用后需通过 `x-access-password` 请求头或 `?pwd=` 查询参数携带，当前前端无密码输入界面，一般留空。
- **清空数据**：`docker compose down` → 删除 `./data` 目录 → 重新启动

## 数据持久化

所有文本、图片、文件都存在宿主机 `./data` 目录，容器重建不会丢。

完整说明见 `使用说明.md`。
