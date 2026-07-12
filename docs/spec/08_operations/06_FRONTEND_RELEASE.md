# 前端发布门禁

版本：v0.3
更新日期：2026-07-11

## 1. 构建门禁

```bash
npm --prefix frontend ci
npm --prefix frontend test
npm --prefix frontend run build
```

`build` 串行执行 TypeScript build、Vite production build 和 `check-bundle-budget.mjs`。Budget checker 读取
Vite manifest，而不是解析易漂移的控制台字符串，并强制：

- 8 个页面 route 都是 dynamic entry；
- ELK 布局存在独立 Web Worker 产物，且不进入初始依赖闭包；
- 初始、异步、Worker 和 CSS 同时满足 raw/gzip 上限。

当前上限：

| 类别 | Raw | Gzip |
|---|---:|---:|
| 初始 JS | 430 KiB | 140 KiB |
| 单个异步 chunk | 200 KiB | 60 KiB |
| ELK Worker | 1536 KiB | 460 KiB |
| 全部 CSS | 70 KiB | 14 KiB |

最近一次 Phase 5-H 专项构建记录为：7 个 lazy routes，初始 JS 390.3/126.0 KiB、最大异步 chunk
161.8/49.1 KiB、ELK Worker 1406.9/426.8 KiB、CSS 64.6/12.2 KiB（raw/gzip）。这只是当前基线，任何
超限都应通过拆分或减少依赖解决，不得直接放宽预算掩盖回归。

## 2. 浏览器矩阵

发布最小矩阵：

| 视口 | 页面/流程 | 必查项 |
|---|---|---|
| 1280 x 800 | Dashboard、Graph + Drawer | 顶栏单行、无页面横向溢出、Canvas 可见、Drawer 在视口内 |
| 390 x 844 | Dashboard、移动导航、Graph + Drawer | 导航可达、页面无横向溢出、Canvas 可用、Drawer 全宽不遮挡关闭入口 |

`ui-quality.pw.spec.ts` 同时验证：

- 主导航语义和 active page；
- Project Modal 初始焦点、Escape、焦点归还；
- Drawer 初始焦点、Escape、焦点归还；
- Dashboard 与 Canvas Drawer 无 axe serious/critical WCAG 2 A/AA、2.1 A/AA 问题；
- 两个视口各附一张 Playwright screenshot。

专项命令：

```bash
TEST_DATABASE_URL='postgresql://collab:collab@127.0.0.1:5432/collab_test' \
  npm --prefix e2e run test:browser -- --grep 'desktop and mobile release quality gates'
```

Playwright global setup 会强制删除并重建 `collab_browser` 前缀的专用数据库。禁止并发启动多个浏览器套件，
禁止让 `TEST_DATABASE_URL` 指向生产或共享开发数据库。

## 3. 完整浏览器回归

发布签字不能只运行 UI quality。必须串行执行四类场景：

```bash
TEST_DATABASE_URL='postgresql://collab:collab@127.0.0.1:5432/collab_test' \
  npm --prefix e2e run test:browser
```

| 场景 | 关键风险 |
|---|---|
| Planning | Requirement -> Feature -> Design -> frozen Contract -> Baseline Task |
| Collaboration | Presence、软锁、SSE、草稿、diff3、跨浏览器拖拽同步 |
| Canvas scale | 默认 300、加载更多、2,000 节点预算、窗外 focus、坐标/选中态稳定 |
| UI quality | 1280/390、axe、焦点、溢出和截图 |

测试进程退出后应确认 Backend/Vite 子进程与临时数据库均已清理。HTML report、screenshot、trace 和
`test-results` 是临时证据，不应提交到 Git。

## 4. 交互与视觉不变量

- `letter-spacing` 全局为 0；
- 卡片、面板和节点圆角不超过 8px，胶囊状态/筛选控件除外；
- 1280 顶栏品牌、导航、账户和退出操作不得逐字换行；
- 390 使用可横向滚动的主导航，Canvas 需求侧栏改为横向窗口，Drawer 覆盖工作区但不覆盖应用顶栏；
- Modal 必须锁定 Tab/Shift+Tab、支持 Escape、设置初始焦点并在关闭后归还触发元素；
- Drawer 必须支持 Escape、可见关闭按钮和焦点归还；
- Combobox active option 必须同步 `aria-activedescendant` 并滚动进入结果窗口；
- `prefers-reduced-motion` 下关闭非必要动画；
- 图标按钮必须有 accessible name，状态不能只靠颜色表达。

## 5. 静态资源与代理

生产 Nginx 必须保持：

- `index.html`: `no-cache, no-store, must-revalidate`；
- `/assets/*`: `public, max-age=31536000, immutable`；
- `/api/*`: 同源代理、SSE buffering/cache 关闭、长 read timeout；
- `/internal/*`: 公共入口固定 404；
- CSP、COOP/CORP、Permissions-Policy、Referrer-Policy、nosniff 和 frame deny；
- HSTS 只在可信 HTTPS 入口发送，纯 HTTP 本地环境不得发送。

部署 smoke：

```bash
./scripts/compose-smoke.sh
```

## 6. 发布判定

以下全部满足才允许前端签字：

- [ ] Frontend unit、typecheck、production build 和 bundle budget 通过；
- [ ] 四个 Playwright 场景在同一干净、串行环境通过；
- [ ] 1280/390 screenshot 经人工检查，无重叠、截断或空白 Canvas；
- [ ] axe serious/critical 为 0；
- [ ] Compose 空卷 smoke 通过；
- [ ] 最终验收报告已记录本次运行时间、Git revision 和结果，而不是沿用历史专项数字。
