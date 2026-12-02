# 局域网轻快传站 - 干净版 Docker 镜像
FROM node:18-alpine

WORKDIR /app

# 只装生产依赖
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# 服务端内核 + 静态前端（不含任何历史数据）
COPY server.js ./
COPY public/ ./public/

# 数据卷：上传文件与记录都放这里，持久化
ENV DATA_DIR=/app/data
ENV PORT=3344
RUN mkdir -p /app/data/uploads

EXPOSE 3344

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "require('http').get('http://127.0.0.1:3344/api/ping',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
