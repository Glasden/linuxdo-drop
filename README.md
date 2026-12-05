# linuxdo-drop

面向 [LINUX DO](https://linux.do) 社区的开源福利发放站，支持谜题领取、CDK 兑换、直接领取以及 [LINUX DO Credit](https://credit.linux.do)（LDC）红包发放；提供 **本地 / VPS 自托管（Node.js + SQLite / Docker）** 与 **Cloudflare Workers + D1** 两种部署模式。

## 界面预览

| 暗房胶囊池（谜题领取） | 玻璃球仓扭蛋机（CDK 兑换） |
| :---: | :---: |
| ![暗房胶囊池](./docs/screenshots/pool.png) | ![玻璃球仓扭蛋机](./docs/screenshots/gacha.png) |
| **首页活动列表（多样式与 LDC 红包）** | **管理后台与论坛动态 SVG 卡片预览** |
| ![首页活动列表](./docs/screenshots/home.png) | ![管理后台与论坛动态 SVG 卡片预览](./docs/screenshots/admin.png) |

## 功能概览

- **三种参与方式**：
  - **谜题活动**：展示谜面，答对即可领取一份福利。
  - **CDK 活动**：后台批量生成 CDK 发到论坛，网友输入 CDK 兑换。
  - **直接领取**：登录并满足信任等级要求即可一键领取。
- **两种奖励类型**：
  - **常规奖品池**：后台批量导入奖品内容，每人每个活动限领一份。
  - **LDC 红包（可选）**：接入 LINUX DO Credit，支持**定额**与**拼手气随机**拆分；内置未激活账户宽限期预留与超时自动释放回池（可主动放弃、防反复占坑）、发放失败重试、不确定状态（`uncertain`）人工核对，以及活动过期或手动关闭后自动回收未领金额（定时巡检）。
- **登录与后台**：使用 LINUX DO Connect OAuth 登录，可按活动限制最低信任等级（TL0–TL4）。管理员由 `ADMIN_USER_IDS`（逗号分隔的 LINUX DO 用户 ID）控制，在 `/admin` 管理活动、奖品、CDK、领取记录与 LDC 红包结算。
- **双视觉样式**：建活动时选择，发布后也可随时切换（只影响前台展示）——**胶囊池**（暗房胶囊堆）和**扭蛋机**（玻璃球仓，领取时转旋钮出蛋）。支持 WebGL2 与 2D 自动降级，遵守 `prefers-reduced-motion` 与严格 CSP。
- **论坛动态 SVG 卡片**：已发布活动自动生成 `/card/<slug>.svg` 扭蛋机状态卡片，可在后台一键复制 `<picture>` 嵌入代码发帖。
- **统一配置**：单份 `config.env` 统一管理站点品牌、OAuth 凭据、LDC 红包、自托管参数与 Cloudflare 部署元数据。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `src/` | 核心业务逻辑（Worker 兼容）：路由、统一配置（`config.ts`）、OAuth、活动/领取、LDC 红包、管理接口、论坛 SVG 卡片 |
| `server/` | 本地自托管运行时：基于 Node.js 内置 `node:sqlite` 的 D1 兼容层（`sqlite-d1.ts`）、统一配置加载（`config-loader.ts`）、静态资源与 `_headers` 规则服务（`assets.ts`）、HTTP 服务与定时结算（`app.ts` / `index.ts`）、独立迁移入口（`migrate.ts`）与测试（`local.test.ts`） |
| `migrations/` | SQLite / D1 表结构迁移（`0001_initial.sql`、`0002_campaign_style.sql`、`0003_ldc_redpackets.sql`、`0004_ldc_hold_grace.sql`） |
| `public/` | 前端（原生 ES modules，无构建步骤）：`index.html` 前台、`admin.html` 后台、`_headers` 安全头与缓存策略 |
| `public/assets/pool/` | 胶囊池（`physics.js`、`stage.js`、`flat.js`、`palette.js`）与扭蛋机（`gacha-physics.js`、`gacha-core.js`、`gacha-floor.js`、`gacha.js`） |
| `public/assets/vendor/` | 随仓库提交的第三方静态资源：裁剪版 three.js、Archivo / Geist Mono 字体（`npm run vendor` 生成） |
| `scripts/` | `sync-config.mjs`（由 `config.env` 生成 `.dev.vars` 与 `wrangler.local.jsonc`）、`vendor.mjs`、`card-fonts.mjs`、`confirm-ldc-payouts.mjs` |
| `test/` | vitest + `@cloudflare/vitest-pool-workers` 集成测试（真实本地 D1） |
| `Dockerfile` / `docker-compose.yml` | 多阶段构建镜像与 Docker Compose 自托管编排 |

## 统一配置（`config.env`）

项目使用单一配置文件模板 [config.env.example](./config.env.example)。部署或开发前先复制一份：

```bash
cp config.env.example config.env
```

> `config.env` 与 `wrangler.local.jsonc`、`.dev.vars` 均已在 `.gitignore` 中忽略，切勿将真实密钥提交到 Git。
>
> **本地自托管读取顺序**：命令行 `--config <path>` > 环境变量 `CONFIG_FILE` > `./config.env` > `./.env`；进程环境变量优先级始终高于配置文件。

| 分组 | 配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **站点品牌** | `SITE_NAME` | `LINUX DO Drop` | 站点名称（导航栏、页面标题，通过 `/api/me` 与 `/api/config` 动态下发） |
| | `SITE_SUBTITLE` | `每一颗都是一份福利` | 首页副标题 / 标语 |
| | `SITE_FOOTER` | `LINUX DO 网友福利站` | 页脚文案 |
| | `CARD_BRAND` | `LINUX DO · DROP` | 论坛动态 SVG 卡片角标（内嵌字体仅含拉丁字母与数字子集，建议填英文/数字） |
| **认证与管理员** | `ADMIN_USER_IDS` | `""` | 逗号分隔的 LINUX DO 用户 ID（可先登录后访问 `/admin` 查看自己的 ID） |
| | `LINUXDO_CLIENT_ID` | `""` | LINUX DO Connect OAuth Client ID |
| | `LINUXDO_CLIENT_SECRET` | `""` | LINUX DO Connect OAuth Client Secret |
| | `SESSION_SECRET` | `""` | **必填**，Session 签名密钥，建议 `openssl rand -hex 32` 生成 |
| | `DEV_LOGIN` | `""` | 设为 `1` 开启免 OAuth 本地调试登录（仅限 `localhost`，**生产环境切勿设置**） |
| | `ALLOW_HTTP` | `""` | 仅在局域网/本机纯 HTTP 访问时设为 `1`；在 HTTPS 或 Cloudflare 后请留空 |
| **LDC 红包（可选）** | `LDC_CLIENT_ID` | `""` | LINUX DO Credit 商户应用 Client ID（留空则不启用 LDC 红包） |
| | `LDC_CLIENT_SECRET` | `""` | LINUX DO Credit 商户应用 Client Secret |
| | `LDC_API_BASE` | `https://credit.linux.do` | LDC 接口地址，通常保持默认即可 |
| | `LDC_HOLD_GRACE_MINUTES` | `10` | 未激活积分站时的名额宽限保留时长（分钟，`1`–`1440`，非法值回退 `10`）；可在 `/admin` 按活动单独覆盖 |
| **本地 / VPS 自托管** | `HOST` | `127.0.0.1` | 监听地址（反向代理后填 `127.0.0.1`，容器或直连监听填 `0.0.0.0`） |
| | `PORT` | `8787` | 监听端口 |
| | `DB_PATH` | `./data/cdk.sqlite` | SQLite 数据库文件路径（启动时自动创建父目录并执行迁移） |
| | `PUBLIC_ORIGIN` | `""` | 可选，对外公开根地址（如 `https://cdk.example.com`），用于 OAuth 回调与论坛卡片链接 |
| | `TRUST_PROXY` | `0` | 设为 `1` 时信任反代传入的 `X-Forwarded-Proto` / `X-Forwarded-Host` |
| | `LDC_SETTLE_INTERVAL_SECONDS` | `300` | LDC 红包定时巡检周期（秒）：清理超时未激活预留、超时 `pending` 置 `uncertain` 及到期活动自动回收 |
| **Cloudflare 部署（可选）** | `CF_WORKER_NAME` | `cdk` | Worker 名称（供 `npm run config:sync` 生成 `wrangler.local.jsonc`） |
| | `CF_D1_DATABASE_NAME` | `cdk` | D1 数据库名称 |
| | `CF_D1_DATABASE_ID` | `""` | D1 数据库 ID（通过 `npx wrangler d1 create cdk` 获取） |
| | `CF_ROUTE_PATTERN` | `""` | 可选，Worker 自定义路由（如 `cdk.example.com/*`） |
| | `CF_ZONE_NAME` | `""` | 可选，Cloudflare 托管的根域名（如 `example.com`） |
| | `CF_WORKERS_DEV` | `true` | 是否启用 `*.workers.dev` 默认域名（绑定自定义路由后可设为 `false`） |

## 部署方式一：本地 / VPS 自托管（Node.js + SQLite / Docker）

本地自托管运行时直接使用 Node.js 内置 `node:sqlite`（`DatabaseSync`），**无需编译 C++ 原生扩展**。

### 方式 1A：Node.js 直接部署（要求 Node.js >= 22.13.0，推荐 Node 24）

1. 在 LINUX DO Connect 创建应用，回调地址填写 `https://cdk.example.com/auth/callback`（若仅本地/局域网 HTTP 测试，填写对应 `http://...` 地址并将 `ALLOW_HTTP="1"`）。
2. 克隆仓库、安装依赖并准备配置：

```bash
git clone https://github.com/Glasden/linuxdo-drop.git
cd linuxdo-drop
npm install
cp config.env.example config.env
```

编辑 `config.env`，至少填写 `SESSION_SECRET`、`LINUXDO_CLIENT_ID`、`LINUXDO_CLIENT_SECRET`、`ADMIN_USER_IDS`（可选填 `SITE_*` 与 `LDC_*`）：
- 部署在 Nginx / Caddy 等 HTTPS 反向代理后时：建议设置 `HOST="127.0.0.1"`、`TRUST_PROXY="1"`、`PUBLIC_ORIGIN="https://cdk.example.com"`，并保持 `ALLOW_HTTP=""`。
- 仅在局域网/本机纯 HTTP 访问时：设置 `ALLOW_HTTP="1"`。

3. 构建并启动服务：

```bash
npm run build:local
npm run start:local
```

服务启动时会自动创建 `DB_PATH` 所在目录并执行 `migrations/` 下的 SQLite 迁移（幂等），同时按 `LDC_SETTLE_INTERVAL_SECONDS` 定时巡检超时未激活预留、超时 `pending` 记录与到期 LDC 红包回收。

- 指定其他配置文件路径：`node dist/server.mjs --config /path/to/config.env` 或设置 `CONFIG_FILE`。
- 仅执行数据库迁移而不启动服务：`npm run migrate:local`。

### 方式 1B：Docker Compose 部署

仓库内置基于 `node:24-slim` 的多阶段 `Dockerfile`（非 root `node` 用户运行，内置 `/api/me` 健康检查）与 `docker-compose.yml`：

1. 克隆仓库并准备配置文件：

```bash
git clone https://github.com/Glasden/linuxdo-drop.git
cd linuxdo-drop
cp config.env.example config.env
# 编辑 config.env，填写 SESSION_SECRET、LINUXDO_CLIENT_ID / SECRET、ADMIN_USER_IDS 等
```

> `docker-compose.yml` 会通过 `env_file: ./config.env` 注入配置，并在容器内固定 `HOST="0.0.0.0"`、`PORT="8787"`、`DB_PATH="/data/cdk.sqlite"`，数据持久化在命名卷 `cdk-data:/data` 中。如需修改宿主机映射端口，可在启动前设置环境变量 `PORT`（默认 `8787`）。

2. 构建并后台启动：

```bash
docker compose up -d --build
```

3. 反向代理将 HTTPS 流量转发到 `http://127.0.0.1:8787`，并在 `config.env` 中设置 `TRUST_PROXY="1"`（及可选的 `PUBLIC_ORIGIN="https://cdk.example.com"`）。

## 部署方式二：Cloudflare Workers + D1

1. 在 LINUX DO Connect 创建应用，回调地址填写 `https://cdk.example.com/auth/callback`（或你的 `*.workers.dev` 域名）。
2. 克隆仓库、安装依赖，并创建远端 D1 数据库记录返回的 `database_id`：

```bash
git clone https://github.com/Glasden/linuxdo-drop.git
cd linuxdo-drop
npm install
npx wrangler d1 create cdk
```

3. 复制并填写 `config.env`：

```bash
cp config.env.example config.env
```

填入站点品牌、`ADMIN_USER_IDS`，以及第 5 组的 `CF_WORKER_NAME`、`CF_D1_DATABASE_NAME`、`CF_D1_DATABASE_ID`（如使用自定义域名，同时填写 `CF_ROUTE_PATTERN="cdk.example.com/*"`、`CF_ZONE_NAME="example.com"`、`CF_WORKERS_DEV="false"`）。

4. 根据 `config.env` 生成本地 gitignored 的 `wrangler.local.jsonc` 与 `.dev.vars`：

```bash
npm run config:sync
```

> `npm run config:sync` 支持 `--config <path>` 与 `--dry-run`，仅在本地生成文件并打印下一步命令，**不会自动访问或修改远端 Cloudflare 资源**。

5. 执行远端 D1 数据库迁移（旧版升级时也需要执行）：

```bash
npx wrangler d1 migrations apply cdk --remote -c wrangler.local.jsonc
```

6. 配置远端 Worker Secrets（**生产环境切勿设置 `DEV_LOGIN`**）：

```bash
npx wrangler secret put LINUXDO_CLIENT_ID -c wrangler.local.jsonc
npx wrangler secret put LINUXDO_CLIENT_SECRET -c wrangler.local.jsonc
npx wrangler secret put SESSION_SECRET -c wrangler.local.jsonc
```

如启用 LDC 红包，额外配置：

```bash
npx wrangler secret put LDC_CLIENT_ID -c wrangler.local.jsonc
npx wrangler secret put LDC_CLIENT_SECRET -c wrangler.local.jsonc
```

7. 部署 Worker：

```bash
npx wrangler deploy -c wrangler.local.jsonc
```

> 若希望直接编辑 `wrangler.jsonc` 而非使用 `wrangler.local.jsonc`，也可以手动替换其中的 `database_id` 与 `vars`，再运行 `npm run db:migrate:remote` 与 `npm run deploy`。

### 自定义域名与大陆优选（可选）

如果希望在 Cloudflare Workers 上使用自定义域名并配合大陆优选 IP（参考 [Worker 项目优选](https://2x.nz/blog/cf-fastip/)）：

- **不要使用** Workers Custom Domain（会强制开启代理，无法自行指定解析），改用 **Worker 路由**：在 `config.env` 设置 `CF_ROUTE_PATTERN="cdk.example.com/*"`、`CF_ZONE_NAME="example.com"`、`CF_WORKERS_DEV="false"` 后重新运行 `npm run config:sync`。
- 在域名 DNS 中将 `cdk` CNAME 到优选域名，并关闭代理（**仅 DNS / 灰云**）；请求到达优选 IP 后，Cloudflare 会按 Hostname 匹配 Worker 路由。
- 免费 Universal SSL 仅覆盖一级子域名（`*.example.com`）。
- 在 Cloudflare Zone 中开启 **Always Use HTTPS**（静态文件不经 Worker，由 Zone 负责 HTTP → HTTPS 跳转）。

## 本地开发与测试

### 本地开发（Node.js + SQLite）

```bash
npm install
cp config.env.example config.env     # 填写 SESSION_SECRET，并设置 DEV_LOGIN="1"、ADMIN_USER_IDS="1"
npm run dev:local                    # 构建并启动 http://127.0.0.1:8787
```

### 本地开发（Wrangler + 本地 D1）

```bash
npm install
cp config.env.example config.env     # 或直接 cp .dev.vars.example .dev.vars
npm run config:sync                  # 生成 .dev.vars 与 wrangler.local.jsonc
npm run db:migrate:local
npm run dev                          # http://localhost:8787
```

本地未配置真实 OAuth 时，可使用 `dev-login` 快捷登录（仅在 `DEV_LOGIN="1"` 且主机名为 `localhost` / `127.0.0.1` / `[::1]` 时可用）：

```text
http://localhost:8787/auth/dev-login?uid=1&username=me&trust_level=3&redirect=/admin
```

### 类型检查与测试

```bash
npm run typecheck         # Worker TypeScript 类型检查
npm run typecheck:local   # 本地自托管服务端 TypeScript 类型检查
npm test                  # Cloudflare Workers pool + D1 集成测试
npm run test:local        # Node.js + SQLite 适配器与本地服务端集成测试
```

## LDC 红包与未激活宽限期

当活动奖励类型为 LDC 红包时，系统在领取瞬间同步调用 `POST /lpay/distribute` 向用户的 LINUX DO Credit 账户发款。针对尚未在积分站初始化账户的场景（如首次使用的普通账号、未开通积分站的 TL≤2 青春版账号，或刚改过 LINUX DO 用户名尚未刷新本站登录态的账号），系统内置了宽限期预留与自动释放机制：

- **全局与按活动配置宽限期**：
  - 全局默认值由 `LDC_HOLD_GRACE_MINUTES` 控制（默认 `10` 分钟，有效范围 `1`–`1440` 整数；在 Cloudflare 部署中属于普通变量，可通过 `npm run config:sync` 写入 `wrangler.local.jsonc` 的 `vars`）。
  - 在 `/admin` 创建或编辑 LDC 活动时，可通过「未激活宽限期（分钟）」为单个活动单独覆写（留空则跟随全局默认）；**即使活动已有领取记录导致总金额与份数被锁定，该宽限期配置仍可随时调整**。
- **宽限期预留与延迟揭晓**：
  - 首次领取遇到上游返回 `HTTP 400: 收款人不存在`（`recipient_not_found`）时，系统为该用户保留当前名额至「领取时间 + 宽限期」（重试领款不会延长到期时间），并在活动页与 `/me` 展示实时倒计时、前往 [credit.linux.do/login](https://credit.linux.do/login) 激活入口、重登刷新用户名链接及重试领款按钮。
  - 为避免误导与拼手气重抽套利，所有未到账的 LDC 领取记录（`pending` 及所有 `failed` 状态）对前台统一隐藏具体金额（`amount_cents: null`、`content: null`）并跳过 3D 揭晓动画，待真正到账（`paid`）后再揭晓金额并播放开奖动画；管理后台始终显示完整金额与诊断信息用于核对。
- **超时自动释放与主动放弃**：
  - 宽限期到期后名额自动退回奖池：前台/后台读接口按时间实时过滤生效，写入路径执行懒清理，并由 Cloudflare Cron（每 5 分钟）或本地自托管定时巡检原子兜底。若是 CDK 红包，对应 CDK 也会一并释放回可用状态；若活动已经关闭，系统会在同一原子事务中同步重算回收金额（`reclaimed_cents`）。
  - 用户也可以在宽限期内主动点击「放弃并释放名额」（`POST /api/campaigns/:slug/release`）立即将名额退回奖池。
  - 当活动暂无空闲名额但存在未到期预留时，首页列表、活动页与论坛动态 SVG 卡片（`/card/<slug>.svg`）会展示「待激活」提示而非直接标为「已领完」，活动页每 15 秒自动同步并在名额释放后恢复可领状态。
- **防反复占坑**：
  - 系统通过 `ldc_hold_releases` 表记录已释放的预留，**同一活动每人仅享有 1 次宽限期预留机会**。
  - 名额释放后，若用户已激活积分站，再次领取可直接正常到账；若仍未激活再次触发 `recipient_not_found`，则 0 秒即时回滚（不锁名额也不消耗 CDK）、计入限流尝试（`attempts`）并返回 `HTTP 409 recipient_not_found`。
- **升级兼容性与安全边界**：
  - 升级执行 `migrations/0004_ldc_hold_grace.sql` 时，迁移前的存量 LDC 领取记录会自动标记 `hold_exempt = 1`，**不参与超时自动释放与自助释放**，保留原有手动重试与后台人工处理行为（即使后续重试经历其他错误再次回到 `recipient_not_found` 亦保持豁免）。
  - 自动释放与主动放弃严格限定于 `payout_status = 'failed'`、`payout_error_code = 'recipient_not_found'` 且 `hold_exempt = 0` 的定时预留记录，绝不触碰 `pending`、`uncertain`、`paid`、`cancelled` 或其他失败类型（如 `insufficient_balance`、`username_mismatch`、`auth_failed`）；同时通过 `payout_attempts` 尝试序号栅栏防止延迟返回覆盖后续重试结果。

## 前端：胶囊池

每一份奖品是一颗胶囊，每个活动是一间装着胶囊的暗房，库存和状态直接用物理表现：

| 状态 | 池子 |
| --- | --- |
| 进行中 | 按剩余数量堆成一堆（数量多时按比例抽样），墙上印着剩余数字 |
| 即将开始 | 胶囊失重悬浮 |
| 别人领走一份 | 一颗被提走（活动页每 15 秒同步一次库存） |
| 答错 / CDK 无效 | 整池震一下 |
| 尝试过多被限流 | 整池冻住，解冻前不能再试 |
| 领完 / 已结束 | 只剩空壳 / 剩下的被封存 |
| 你领到了 | 熄灯，一颗飞到面前旋开，奖品出现 |

- 前端**没有构建步骤**：页面是原生 ES modules。three.js 只在需要渲染场景时动态加载，文字内容不阻塞。
- 新增 three.js 类时，将名字加入 `scripts/three-entry.js` 再执行 `npm run vendor`；生成文件名带内容哈希（`_headers` 配置永久缓存），脚本会同步更新 `stage.js` 中的 import。
- 画质自动分档：桌面独显走磨砂玻璃（透射），移动或少核设备走乳白塑料；持续掉帧自动降档直至关闭阴影；无硬件加速或无 WebGL2 时退到 2D。`prefers-reduced-motion` 下跳过揭晓动画。
- 调试参数：`?q=high`、`?q=low`、`?q=2d` 强制指定档位。
- 配色：强调色位于 `public/assets/style.css` 顶部的 `--accent`（WebGL 同步读取）；胶囊色池在 `public/assets/pool/palette.js`。
- CSP 为 `style-src 'self'`，页面禁止内联 `style=""`、`on*=` 和 `innerHTML`，动态样式通过 CSSOM 操作。
- 站点名称、副标题与页脚由 `SITE_NAME`、`SITE_SUBTITLE`、`SITE_FOOTER` 控制，前端加载 `/api/me` 时自动应用；`public/icon.png`（512×512）用作 LINUX DO Connect 应用图标与 apple-touch-icon。

## 前端：扭蛋机

活动样式（`style`）设为 `gacha` 时，同一套状态切换为一台扭蛋机（与胶囊池共用 WebGL 上下文和画质分档）：

| 状态 | 扭蛋机 |
| --- | --- |
| 进行中 | 扭蛋堆在玻璃球仓里（数量多时按比例抽样），剩余数字印在球仓后面的墙上 |
| 即将开始 | 扭蛋在球仓里失重悬浮 |
| 别人领走一份 | 旋钮自转一圈，底部漏走一颗；随后从出蛋口滚出、落地摔开，两半蹦到机器脚下 |
| CDK 每输完一段 | 投币口亮一下，旋钮咔哒转一格 |
| 答错 / CDK 无效 | 机身晃一下 |
| 尝试过多被限流 / 已结束 | 球仓结霜，扭蛋褪色 |
| 领完 | 球仓空了，空壳散了一地 |
| 你领到了 | 熄灯，转旋钮，扭蛋从出蛋口滚出飞到面前，蓄力发光后拧开，奖品出现；收下后两半落回机器脚下 |

- 活动页内机器自动避让文字：测量文本占用的区域，自动停靠在文字右侧或下方较大的一侧（`gacha-core.js` 的 `roomSpot`）；内容变化时会重新排版。
- 机器脚下的空壳反映已领取份数（数量多时按比例映射，最多 10 个，见 `gacha-floor.js` 的 `FLOOR_CAP`），落点按活动 slug 固定，避开出蛋口托盘；论坛卡片复用同一套落点算法。
- 透射玻璃通道只绘制不透明物体，因此球仓内的扭蛋使用不透明材质以保证隔玻璃可见。

## 论坛卡片

已发布活动的动态卡片地址为 `https://cdk.example.com/card/<slug>.svg`，点击进入 `/c/<slug>`。服务端按活动状态和剩余份数实时生成 SVG，并在 Cloudflare 边缘缓存（或自托管内存缓存）中缓存 20 秒。

在 `/admin` 打开单个活动的「设置」页，可在「论坛卡片」区实时预览并点击「复制」，将 `<picture>` 嵌入代码粘贴到论坛帖子编辑器。

- 绘制逻辑位于 `src/card.ts`：统一绘制为正面 2D 扭蛋机（与 `flat.js` / `gacha-core.js` 尺寸一致，配色与空壳落点按 slug 与站内保持一致），角标文字由 `CARD_BRAND` 控制；LDC 红包在空闲份数为 `0` 但仍有未到期宽限预留时显示「待激活」状态。
- SVG 作为图片展示时无法加载外链资源或运行脚本：数字与拉丁字母使用内嵌 base64 的 Archivo / Geist Mono 字体子集（`src/card-fonts.ts`，约 7.5 KB），中文使用系统字体；标题自动折行（最多两行），时间按 UTC+8 展示。

## 致谢

- 感谢 **[LINUX DO](https://linux.do)** 社区——秉持「真诚、友善、团结、专业，共建你我引以为荣之社区」的理念，让分享与互助成为日常，也是本项目诞生与开源的初衷。
- 感谢 **LINUX DO Connect** 提供稳定易用的 OAuth2 身份认证与信任等级（Trust Level）接口支持。
- 感谢 **[LINUX DO Credit](https://credit.linux.do)**（LDC）提供社区积分与红包发放生态支持。

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。
