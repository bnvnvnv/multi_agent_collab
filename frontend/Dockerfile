# syntax=docker/dockerfile:1
# 前端：vite 构建静态产物 → nginx 托管并反代 /api 到 backend 服务
# （前端固定请求同源 /api/v1，见 src/api/client.ts；无需也不要注入 VITE_API_BASE_URL）

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.27-alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
