# syntax=docker/dockerfile:1
# 后端多阶段构建：tsc 编译 -> 仅带生产依赖运行 node dist，生产环境不加载 tsx。

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache docker-cli git
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# migrate.ts 运行时从 dist/database/ 向上解析 ../../migrations
COPY migrations ./migrations
COPY package.json ./
EXPOSE 3000
USER node
# 容器内必须提供 DATABASE_URL（嵌入式 PG 仅用于本地开发，其二进制是 devDependency 不在镜像内）
CMD ["node", "dist/main.js"]
