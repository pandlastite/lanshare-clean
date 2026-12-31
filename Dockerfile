# 轻快传站 / 快传台 v2.1 - Docker 镜像（纯 Node 零配置自动 HTTPS 证书 + AI Agent 投递接口）
FROM node:18-alpine

WORKDIR /app

# 只装生产依赖
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# 服务端内核、纯 Node 证书生成器与静态前端（不含任何历史数据与私钥）
COPY server.js cert-gen.js ./
COPY public/ ./public/

# 数据卷：上传文件、记录与自动生成的每台机器独立 HTTPS 证书均存于此
ENV DATA_DIR=/app/data
ENV PORT=3344
ENV HTTPS_PORT=3345
ENV TZ=Asia/Shanghai
RUN mkdir -p /app/data/uploads /app/data/certs /app/data/inbox

EXPOSE 3344 3345

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "require('http').get('http://127.0.0.1:3344/api/ping',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
