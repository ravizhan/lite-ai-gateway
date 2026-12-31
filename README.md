# lite-ai-gateway

`lite-ai-gateway` 是一个轻量级的 AI 网关，统一转发 OpenAI 兼容的 LLM 请求并聚合 MCP 请求，按「模型 + 供应商」计价，逐请求记录 token 用量与成本。

LLM 请求按模型维护的多供应商优先级路由转发，支持故障转移、会话亲和性、并发与超时控制；MCP 端点把多台上游 server 聚合成 streamable-HTTP 或 SSE，并按分组暴露白名单能力。供应商、模型、价格、API 密钥和分组都在后台维护，日志也在后台查看。

## 部署与运维

### 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `ADMIN_TOKEN` | 是 | 无 | 后台登录密钥 |
| `DATABASE_PATH` | | `./data/gateway.db` | Node 端 SQLite 路径 |
| `PORT` | | `8788` | Node 端监听端口 |

`.env` 由 `process.loadEnvFile()` 从当前工作目录加载，缺失时静默忽略。`DATABASE_PATH` 和 `PORT` 只对 Node 有效，Workers 只读 `ADMIN_TOKEN`。

### Node 生产运行

```bash
pnpm install
pnpm build             # vite build → dist/
pnpm start             # 托管 dist/ + API，默认 8788
```

空库首次启动会自动执行 `schema.sql`，数据库默认落在 `./data/gateway.db`。打开 http://localhost:8788，用 `ADMIN_TOKEN` 登录后台。

Node 启动时把数据库切换为 `auto_vacuum = INCREMENTAL`，之后每小时执行一次 `PRAGMA incremental_vacuum`，把删除数据后空出的页归还给文件系统。已有数据库在首次启动时会自动执行一次 `VACUUM` 完成切换，耗时与库大小成正比，期间需要约一倍库大小的临时磁盘空间。

### Docker 自部署

构建阶段用 Node 26 和 pnpm 编译前端，再用 `pnpm build:server --no-exe` 把后端及依赖打成单个 `node.mjs`，不生成 SEA。运行阶段基于 `gcr.io/distroless/nodejs26-debian13:nonroot`，只复制 `server/node.mjs`、同目录的 `schema.sql` 和 `dist/`，不含后端源码和 `node_modules`。

```bash
cp .env.example .env   # 至少填入 ADMIN_TOKEN
docker compose up -d --build
```

| 项 | 值 |
|---|---|
| 端口 | 容器内 `8788`，映射到宿主 `8788:8788` |
| 数据 | 命名卷 `gateway-data` 挂载到 `/app/data`，`DATABASE_PATH=/app/data/gateway.db` |
| 配置 | 从同目录 `.env` 插值 `ADMIN_TOKEN`，与 `pnpm dev` 共用一份 |
| 运行用户 | 非 root，UID/GID `1000:1000` |
| 镜像源 | 默认 `docker.1ms.run` + npmmirror；用官方源加 `--build-arg NODE_IMAGE=node:26-trixie-slim --build-arg NPM_REGISTRY=https://registry.npmjs.org`，运行镜像可用 `--build-arg RUNTIME_IMAGE=...` 换成其他 Distroless Node.js 26 镜像 |

不用 compose 时直接执行 `docker build -t lite-ai-gateway . && docker run -d -p 8788:8788 -e ADMIN_TOKEN=xxx -v gateway-data:/app/data lite-ai-gateway`。改用绑定挂载 `./data:/app/data` 时，宿主目录属主必须是 UID 1000，否则 SQLite 写不进去。只跑 LLM 中转时，把 compose 的 `ports` 改成 `127.0.0.1:8788:8788`。

### Cloudflare Workers

`wrangler.jsonc` 已配好 D1 绑定（`database_name: lite-ai-gateway`）和 `secrets.required: ["ADMIN_TOKEN"]`。部署前先做两件事。

1. 用 `pnpm exec wrangler secret put ADMIN_TOKEN` 设置令牌。配置里没有 `vars`，它只能以 secret 形式提供；首次部署时 Worker 还不存在，`secret put` 可能报错，可以先让一次部署失败，或改用 `wrangler deploy --secrets-file`。
2. 新库执行 `pnpm db:init:remote` 应用 `schema.sql`；既有库按上面的「既有数据库升级」建表，不重放完整 schema。

```bash
pnpm deploy             # vite build && wrangler deploy
```

`wrangler deploy` 会校验 `secrets.required`，缺失时直接失败并列出缺失的 key。

本地调试必须先 `pnpm build`，`assets.directory` 指向 `./dist`，缺失时 `wrangler dev` 会报错。

```bash
pnpm build
cp .env.example .dev.vars   # 本地 secret 放这里，只加载 secrets.required 列出的键
pnpm db:init:local          # 本地 D1，默认持久化到 .wrangler/state
pnpm dev:cf
```

改动 D1 绑定后运行 `wrangler types` 重新生成 `worker-configuration.d.ts`。

Workers 上有两处限制：`stdio` 和 `sse` 类型的 MCP 上游只能在 Node 上跑，在 Workers 上直接报错；SSE 入站的会话注册表在单个 isolate 的内存里，isolate 回收或发版后旧会话即断。

### 预构建产物

推送 `v*` tag 触发 `.github/workflows/release.yml`，Docker 镜像与可执行文件两个 job 并行执行，不创建 GitHub Release。

镜像只构建 `linux/amd64`，推送至 `ghcr.io/ravizhan/lite-ai-gateway`，标签为 tag 名（保留 `v` 前缀）和 `latest`。构建阶段用官方 `node:26-trixie-slim` 和 npm 官方源，运行阶段用 `gcr.io/distroless/nodejs26-debian13:nonroot`，推送凭据为 `GITHUB_TOKEN`。`latest` 随每个 `v*` tag 更新，测试和预发布 tag 同样会覆盖它。

```bash
docker pull ghcr.io/ravizhan/lite-ai-gateway:latest
docker run -d -p 8788:8788 -e ADMIN_TOKEN=xxx -v gateway-data:/app/data ghcr.io/ravizhan/lite-ai-gateway:latest
```

可执行文件在 Ubuntu 上构建（Node 26 + pnpm 12.3.4），先通过 `pnpm typecheck && pnpm lint && pnpm build`，再由 `pnpm build:server`（tsdown + Node SEA）生成三个平台的产物，上传为 artifact `lite-ai-gateway-exe-${tag}`。

| 压缩包 | 目标平台 |
|---|---|
| `lite-ai-gateway-linux-x64.tar.gz` | Linux x64 |
| `lite-ai-gateway-win-x64.exe.tar.gz` | Windows x64 |
| `lite-ai-gateway-darwin-arm64.tar.gz` | macOS arm64 |

压缩包为扁平结构，根目录直接放可执行文件、`schema.sql` 和前端 `dist/`；`dist-bundle/server/node.mjs` 等中间产物不随 artifact 发布。

```bash
mkdir gateway && tar -xzf lite-ai-gateway-linux-x64.tar.gz -C gateway
cd gateway
chmod +x lite-ai-gateway-linux-x64
./lite-ai-gateway-linux-x64          # 默认监听 8788
```

`.env` 和默认 SQLite 路径（`./data/gateway.db`）相对当前工作目录，需在解压目录内运行或显式设置 `DATABASE_PATH`；压缩包不含 `.env`，需自行创建并至少填写 `ADMIN_TOKEN`。可执行文件自带 Node 运行时，网关本体无需预装 Node，但 `stdio` 类型 MCP 上游是外部命令，其运行时需另行安装。

## 开发说明

### 本地开发

需要 Node ≥ 24（CI 基线版本；最低可运行 22.18，只要支持原生 TS 类型剥离）和 pnpm。

```bash
pnpm install
cp .env.example .env   # 填入 ADMIN_TOKEN；可选 DATABASE_PATH / PORT
pnpm dev               # Vite(5173) + API(8788)
```

打开 http://localhost:5173，用 `.env` 里的 `ADMIN_TOKEN` 登录后台。空库自动执行 `schema.sql`，数据库默认落在 `./data/gateway.db`。

### 常用命令

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 并行启动 Vite(5173) + `node --watch` API(8788) |
| `pnpm dev:cf` | `wrangler dev`，需先 `pnpm build` |
| `pnpm build` | `vite build` → `dist/` |
| `pnpm build:server` | `tsdown` 把 `server/node.ts` 打成单文件，并生成 linux-x64 / win-x64 / darwin-arm64 三个 SEA 可执行文件到 `dist-bundle/server/` |
| `pnpm start` | Node 生产运行 |
| `pnpm deploy` | `vite build && wrangler deploy` |
| `pnpm db:init:local` / `db:init:remote` | 向本地/远程 D1 应用 `server/db/schema.sql` |
| `pnpm typecheck` | `vue-tsc`（前端）+ `tsc`（server） |
| `pnpm lint` | ESLint（`lint:fix` 自动修复） |

质量门禁是 `pnpm typecheck && pnpm lint && pnpm build`。CI 在 `main` push 和所有 PR 上以 Node 24 + pnpm 12.3.4 依次执行 `pnpm install --frozen-lockfile`、typecheck、lint、build。Node 端 TS 以原生类型剥离运行，没有构建步骤。Vite dev 代理把 `/v1`、`/api`、`/mcp`、`/sse`、`/messages` 转发到 8788，其中 `/mcp` 带 `Accept: text/html` 的导航请求交回 SPA。

### 目录结构

```
server/                  h3 后端（双运行时共享）
  app.ts                 中间件挂载 + 路由注册（唯一组装点）
  auth.ts                requireAdmin / requireApiKey
  node.ts / cloudflare.ts  运行时入口（env、DB 注入、SPA 托管 / serve）
  admin/                 管理 CRUD：providers models prices routes keys logs stats info mcp settings
  llm/                   relay、router、session-affinity、concurrency、usage、sse-tap、responses-usage、embed
  mcp/                   hub 聚合、upstream 客户端、streamable-HTTP + SSE（node/workers 两变体）
  db/                    Db 接口 + node:sqlite / D1 适配器 + schema.sql
  lib/                   sanitize、keys、timeout、version、transform（QuickJS）
src/                     Vue 3 SPA（pages/ components/ layouts/ lib/ stores/ locales/ router/）
shared/                  前后端共享行类型、gatewayError() 工厂、MCP 命名规则
data/                    本地 SQLite 状态（gitignored）
```

### 本地构建可执行文件

要求 Node ≥ 25.7.0（tsdown 的 SEA 校验下限），推荐与发布一致的 Node 26。SEA blob 必须与目标可执行文件使用同一个 Node 版本，版本取自本机 `process.versions.node`，构建时会从 nodejs.org 下载各平台 Node 二进制做模板。产物是 `dist-bundle/server/` 下的可执行文件和中间文件 `node.mjs`，后者不参与发布；可执行文件在自身目录里查找 `schema.sql` 与 `dist/`，所以要按压缩包的扁平结构补齐资源。

```bash
pnpm build && pnpm build:server
mkdir -p pkg
cp dist-bundle/server/lite-ai-gateway-linux-x64 server/db/schema.sql pkg/
cp -r dist pkg/dist
cd pkg && ./lite-ai-gateway-linux-x64
```

## 技术说明

后端是 h3 加 SQLite/D1，前端是 Vue 3、Vite 8、@nuxt/ui v4、vue-i18n（en/zh-CN）和 ECharts，embedding 变换沙箱用 `@cf-wasm/quickjs`，schema 和类型契约放在 `shared/` 里供前后端共用。

### LLM 中转

所有 `/v1` 端点都用 `api_keys` 表里的密钥认证，密钥在后台「API 密钥」页创建。供应商分 `llm` 和 `embedding` 两类，可随时启停，也能用 `/models` 把上游模型一键登记进来。

每个密钥可以绑定一组可调用的模型，取值是模型目录里的对外 id（配置了 alias 时用 alias）。绑定后 `/v1/models` 只列出这些模型，chat、responses 和 embeddings 请求其他模型返回 403；显式 `provider/model` 请求校验斜杠后的模型 id。不选任何模型表示不限制。已有数据库需要手动执行：

```sql
ALTER TABLE api_keys ADD COLUMN allowed_models TEXT NOT NULL DEFAULT '[]';
```

每个供应商可以附加一组自定义请求头，在后台以键值对编辑。chat/responses、embedding 和模型发现请求都会带上这些头；与网关默认头（`Authorization`、`Content-Type`、`Accept-Encoding: identity`）同名时，以自定义值为准。

同一组折叠区里还能配置附加请求体：一段 JSON 对象，chat/responses 与 embedding 请求会在发往上游前把它合并进请求体。同名键以附加值为准，但 `model` 和 `stream` 由网关控制，不允许在这里设置。模型发现是 GET 请求，不会应用附加请求体。三个字段都是新增列，已有数据库需要手动执行：

```sql
ALTER TABLE providers ADD COLUMN headers TEXT NOT NULL DEFAULT '{}';
ALTER TABLE providers ADD COLUMN extra_body TEXT NOT NULL DEFAULT '{}';
ALTER TABLE providers ADD COLUMN mistral_vibe INTEGER NOT NULL DEFAULT 0;
```

LLM 供应商还可以打开 Mistral Vibe 兼容，只对 `/v1/chat/completions` 生效。打开后，网关在合并附加请求体之后、发往上游之前写入 `metadata.call_source = "vibe_code"`，并把 assistant 历史的 `reasoning_content`、`reasoning`、`reasoning_details` 转成 `thinking` 内容块，删除 `cache_control`、`refusal` 和非 tool 消息的 `name`。同时把 `max_completion_tokens`、`max_output_tokens`、`maxOutputTokens` 映射到 `max_tokens`，`seed` 映射到 `random_seed`，`stop_sequences`、`stopSequences` 映射到 `stop`，`topP`、`topK` 映射到 `top_p`、`top_k`，`reasoning.effort` 映射到 `reasoning_effort`，并删除 `store`、`stream_options`、`user`、`logit_bias`、`prompt_cache_retention`、`safety_identifier`。`tools`、`tool_choice`、`response_format` 原样保留；图片裁剪和 Responses、embeddings 不在这个开关范围内。

```bash
curl http://localhost:8788/v1/chat/completions \
  -H "Authorization: Bearer sk-xxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5",
    "messages": [{ "role": "user", "content": "你好" }],
    "stream": true
  }'
```

| 端点 | 说明 |
|---|---|
| `POST /v1/chat/completions` | Chat Completions 中转，流式/非流式 |
| `POST /v1/responses` | Responses API 中转，仅 `supports_responses=1` 的供应商 |
| `POST /v1/embeddings` | Embedding 中转，可带 transform；路由不强制校验供应商类型 |
| `GET /v1/models` | 已启用供应商上 `model_routes` 中出现过的模型（含 disabled 路由）加 `models` 表中 enabled 的模型 |

Chat Completions 流式请求需带 `stream_options.include_usage: true`，网关从响应尾部读取 usage。Responses 无需这个参数，网关增量提取 `response.completed`、`response.incomplete` 或 `response.failed` 中的 `response.usage`，不缓存完整输出，也不受结束事件大小超过 64 KiB 的限制。两种协议都原样透传响应字节；上游没有返回 usage 时，token 用量和成本记为 0。

#### 路由与回退

路由按 `model` 维护一份有序的供应商优先级列表。模型没有显式路由时，网关回退到所有 enabled 的模型，任何启用的供应商都能接。

但 `model_routes` 里存在这个模型的行时，哪怕那些行全是 disabled，也不再回退，直接返回 404。

关闭供应商后，它的模型、价格和路由不再出现在后台「模型与价格」的三个标签页，也不参与路由和 `/v1/models`，这些行仍保留在数据库里，重新启用供应商即恢复。保存路由只替换已启用供应商的行，关闭的供应商原有的路由配置不受影响。

#### 失败重试与切换

供应商失败指网络错误或超时、5xx、除 400/413/422 以外的 4xx（如 401、403、404、429），以及非流式响应体读取失败或流式响应没有 body。出现供应商失败时，网关在同一供应商上阻塞重试 3 次，间隔 0.5、1、2 秒，每次失败都写一条带 `attempt N/4` 的失败日志；4 次都失败后，网关在路由中把这个模型/供应商组合设为 disabled，然后转向下一级供应商，整个过程不向客户端返回错误。所有候选都失败时才返回 502 `all providers failed`。模型原本没有路由配置时，禁用前会先把当前回退候选按顺序写成启用的路由行，避免只剩一条禁用行导致其余供应商一并失效。被禁用的组合需要在后台「路由」里手动重新启用。

400、413、422 被视为请求本身的问题，原样透传给客户端，不重试也不禁用路由。流式响应开始转发后不再重试或切换。客户端在重试期间断开时网关停止重试，返回 499，不禁用路由。非流式请求的 `timeout_ms` 按单次尝试计算，所以最坏等待时间约为 4 倍超时加 3.5 秒退避，再乘以候选供应商数。

#### 指定供应商

把 `model` 写成「供应商名称/模型名称」，请求就跳过路由，锁定这家供应商，上游 `model` 改写成后面的模型名。这次请求跳过亲和性和优先级，失败照常重试 3 次，但不切换供应商，也不禁用路由；供应商、已登记模型和对应的路由仍须启用，协议支持和并发上限照常生效。

```json
{
  "model": "供应商A/gpt-5",
  "messages": [{ "role": "user", "content": "你好" }]
}
```

前缀匹配扫描全部供应商（含 disabled），所以名为 `org` 的禁用供应商会把 `org/model` 变成 404，而不是按完整模型名继续路由。前缀后的模型名必须是对外 ID，配了 alias 的只按 alias 命中。供应商名称本身含 `/` 时匹配最长的配置名称；模型名也可以含 `/`，`供应商A/org/model` 会转发为 `org/model`。

#### 模型指纹

在后台「模型指纹」选择已启用的 LLM 提供商和模型，点击「一键采集与分析」。网关向选定的上游模型依次发送 3 条 [Dubias](https://github.com/Ikaleio/dubias) 提示词，不经过优先级路由，不重试，也不切换或停用提供商。测试沿用提供商的请求头、附加参数和并发限制。单条样本的超时取提供商的 `timeout_ms`，设为 0 时默认 250 秒。采集按提供商的规则计费，不计入网关的中转日志和费用统计。

浏览器在本地分析回答，密钥和回答都不会发给 Dubias。每轮采集前，浏览器从 `lm.ikale.io` 检查指纹库，访问失败时尝试 `cdn.jsdmirror.com`。首次下载约 8 MB，后续只在版本变化时下载。新版通过校验后才替换浏览器缓存。更新失败时页面会注明沿用的版本，没有可用版本时不会发起模型请求。点击「检查更新」还可以用新库重新分析本页样本，无需再次调用模型。

排名只比较指纹库收录的模型。1 至 2 条有效回答也能生成排名，3 条有效回答才能计算置信度。如果实际模型不在库里，排名第一的也可能是另一个模型。

#### 计费

价格按「对外模型名 `model` + 供应商 `provider_id`」独立配置，单位美元 / 1M tokens。对外模型名优先取 alias，没设则用原始模型名，指定供应商请求里的前缀不算模型名。embedding 只记录 token 用量，成本恒为 0，不读价格表。后台「模型与价格 → 定价」可按模型比较各家报价，未配置与明确设为 0 是两种状态；没有对应组合价格的请求成本计 0，不回退到其他供应商的价格。

```
成本 = ((prompt − cached) × input_price + cached × cache_read_price + completion × output_price) / 1,000,000
```

用量归一化覆盖 chat、responses 和 embeddings，兼容 `prompt_tokens_details.cached_tokens`、DeepSeek 的 `prompt_cache_hit_tokens`、Responses 的 `input_tokens_details` 和 Cohere 的 `meta.billed_units`。流式请求的 usage 从响应尾部解析，连同 TTFT、TPS 和时长一起计入成本。

chat 和 responses（含流式）用实际响应那家供应商的价格，故障转移后用接替者的价格。价格在请求完成时读取，成本写入日志后不随改价重算，日志详情展示记录值。修改模型 alias 会改变定价身份，需要为新名称重新配置价格。

只有真正尝试过供应商的请求才写 `llm_logs`；读请求体失败、JSON 不合法、缺 `model`、找不到可用供应商这些在路由阶段被拒绝的请求不落日志。

流式响应被客户端取消或上游中断后，网关结束收尾、释放并发租约并写入日志，不切换供应商。SSE 断流记录 `error = 'upstream stream interrupted'`，用量和成本记为 0；同时丢失租约时优先记录租约错误。`status` 保留上游已返回的 HTTP 状态，可能仍是 200，需结合 `error` 判断请求是否完整结束。4xx 响应在捕获过程中中断时保留请求正文和上游错误状态，`resp_body` 为 NULL，不把部分响应记成完整正文。

#### 日志正文存储

流式请求的 TTFT 是上游首个输出 token 的到达时间：chat 取首个 `delta` 里 role 之外的非空字段（content、reasoning_content、tool_calls 等），responses 取首个 `*.delta` 事件；SSE 注释、role-only 和 created/added 等元数据帧都不算，断流且没出现 token 时为 NULL。`llm_logs` 默认只为三类请求保存 `req_body`/`resp_body`：失败请求、缓存率异常请求，以及 TTFT 超过 5 秒的流式 chat/responses 请求。非流式请求没有独立的 token 到达时刻，TTFT 记录为完整响应到达时间，不按这个条件记录；embeddings 默认只在失败时保存正文。后台「请求日志」页的「调试模式」开关持久保存到 `settings`，开启后所有实际尝试上游的模型请求都保存请求体，有上游响应时保存响应体，包括 chat/responses、embedding、流式断流和并发租约丢失的请求。

调试模式下响应体最多保留前 1MB，流式请求保存原始 SSE；关闭调试模式时最多保存前 256KB。请求体和响应体各自压缩后超过 960KB 时，写入日志前从尾部截断。详情弹窗的「响应体」把流式 Chat 的 choices/delta 合并成非流式形式的 JSON，把 Responses 的完成事件还原为完整响应对象并格式化；「响应体（原始）」展示保存的 SSE 原文。无法从截断或不完整的 SSE 合成时保留原文供排查。

`llm_logs` 的 `req_body`/`resp_body` 和 `mcp_logs` 的 `request_body`/`response_body` 落库前先把 base64 data URI 的数据部分替换成 `[omitted N chars]` 占位符（保留 MIME 类型和原长度），再用 brotli 压缩成 BLOB。Node 用 quality 9；Workers 用 `CompressionStream('brotli')`，workerd 固定 quality 5，避免撞上 CPU 时间限制。图片等内联二进制因此无法从日志还原。

日志列表和 `GET /api/admin/logs/:id`、`GET /api/admin/mcp/logs/:id` 详情接口都不返回正文，详情只用 `has_*` 字段标明正文是否存在。正文由 `GET /api/admin/logs/:id/req_body|resp_body` 和 `GET /api/admin/mcp/logs/:id/request_body|response_body` 单独返回：服务端把库里的压缩字节原样作为响应体并带上 `Content-Encoding: br`，由浏览器透明解压；客户端的 `Accept-Encoding` 不含 `br` 时（例如通过明文 HTTP 访问，浏览器不声明 br）才在服务端解压。升级前写入的 gzip 正文按 `Content-Encoding: gzip` 返回，未压缩的 TEXT 正文按明文返回，无需迁移。部署到 Workers 需要 wrangler 4.169 及以上（workerd 从这一代起支持 `CompressionStream('brotli')`）。

#### 缓存率异常

成功的 chat/responses 请求按对话跟踪缓存率（`cached / prompt`），异常时把 `cache_anomaly` 记为 1 并保存请求体和响应体，用来对比前后请求、找出导致缓存失效的改动。对话身份由 API key、协议、对外模型名和派生会话内容共同决定，派生内容与亲和性的派生身份相同，即开头的 system/developer 前缀加首条非空 user 消息，所以同一 agent 会话里的子任务各算一个对话；没有 user 消息的请求不参与判定。

对话开头缓存率逐条上升的阶段视为预热，不做判定。上一条请求缓存率已达 80%、出现过缓存命中后缓存率持平或下降、或已观测 8 条请求，三者满足其一即进入稳定期。稳定期内每条请求都判定，比对话此前最高缓存率低 10 个百分点及以上（例如从 95% 降到 85%），或低于 80%，都记为异常，所以突降之后持续偏低的请求也会逐条记录。一直没有缓存命中的对话（上游不支持缓存）不判定。同一对话空闲超过 5 分钟后上游缓存通常已过期，下一条请求重新预热。流式断流或租约丢失的请求用量记为 0，不参与判定。

后台「请求日志」可按「仅缓存率异常」筛选，异常行在缓存率旁带警告标记，详情里展示请求体和响应体。已有数据库需要手动加列并建状态表：

```sql
ALTER TABLE llm_logs ADD COLUMN cache_anomaly INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS llm_cache_watch (
  api_key_id INTEGER NOT NULL,
  protocol TEXT NOT NULL,
  model TEXT NOT NULL,
  conversation_hash TEXT NOT NULL,
  requests INTEGER NOT NULL,
  last_rate_bp INTEGER NOT NULL,
  peak_rate_bp INTEGER NOT NULL,
  steady INTEGER NOT NULL,
  anomaly INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (api_key_id, protocol, model, conversation_hash)
) WITHOUT ROWID;
```

#### 超时与并发

`timeout_ms` 只对非流式 chat/responses、embedding 和模型发现/测试生效。流式 chat/responses 不套上游超时，卡住的长流不会被中止，也不会因此切换供应商。

在途并发用租约控制，TTL 10 分钟，每 3 分钟续租，租约存在数据库里，跨进程也安全。供应商级和路由级（model/provider 组合）两个限额都为 0 时不启用租约。chat/responses 并发满时不排队，逐个尝试候选供应商，全满返回 429；embedding 最多排队 5 秒；租约丢失返回 503。重试期间一直占用同一份租约。被会话亲和性粘住的供应商并发满时立即返回 429，重试耗尽后作废这次绑定，后续请求重新按优先级选择。

#### Embedding 变换

供应商级的 `transform_code` 在 QuickJS 沙箱里改写 embedding 请求体和响应体。限制为 interrupt 回调计数预算 10,000,000、内存 32 MiB、栈 1 MiB、输入 8 MiB、输出 16 MiB，回调预算不是精确的 JavaScript 指令数。转换必须同步返回 JSON，Promise 等 thenable 返回值会报错。保存时仍用 `{ text: 'probe', index: 0 }` 探针校验。

### MCP 接入

MCP 端点与 LLM 共用 `api_keys` 认证，没有独立的 MCP key。上游 server 有三种类型：`stdio` 和 `sse` 客户端仅 Node 可用，`streamable-http` 两个运行时都支持。

| 端点 | 说明 |
|---|---|
| `/mcp`（POST/GET/DELETE） | streamable-HTTP，不带组等于聚合全部 enabled servers 的 default 组 |
| `/mcp/:group` | streamable-HTTP，按命名组暴露白名单内能力 |
| `/sse`、`/sse/:group` | 兼容 SSE 传输，随后用 `POST /messages?sessionId=` 发消息 |

`/mcp` 每请求无状态，没有会话 ID；`GET /mcp` 不带 `Accept: text/event-stream` 返回 406。SSE 会话注册表在单进程或单 isolate 的内存里，进程重启、isolate 回收后旧会话即断。

#### 聚合规则

工具默认用原始名称，只有同一组内实际暴露的名称冲突时，才给冲突双方加 `${serverName}__` 前缀：两台服务器都有 `search` 时暴露为 `alpha__search` 和 `beta__search`，组内只选一台则仍是 `search`。原生名和生成的前缀名再冲突时继续叠加前缀。prompts 始终带 `${serverName}__${name}` 前缀，resources 不带前缀，按第一个提供该 URI 的 server 路由。

`tools/list` 和 `tools/call` 共用这套映射，支持分页和未经 list 的直接调用，无冲突工具不保留旧的前缀别名。组内工具发现失败时两者都返回错误，不按残缺列表重新分配名称，避免误调另一台服务器的工具；不提供 tools 能力的服务器不算发现失败。已开启的本地 `web_search`、`web_fetch` 可直接调用，不依赖普通工具库存。

分组只暴露勾选过的白名单；空上游白名单不暴露普通能力，但可以单独开启本地 `web_search`、`web_fetch`。default 组不过滤普通上游，也不会自动加入这两个内置工具。server 创建或启用时自动发现能力并持久化快照，供分组选择界面使用；`POST /api/admin/mcp/reload` 清空上游连接缓存。

#### 内置 `web_search`

搜索聚合复用已有 MCP 服务器、传输和凭据。绑定由「服务器 + 原始工具名」唯一确定，所有命名组共用一个搜索池；开启后固定名称 `web_search` 指向本地工具，同名普通工具按服务器前缀规则改名。修改分组后客户端应刷新工具列表。

在后台「搜索聚合」（`/mcps/search`）添加绑定并填写请求、响应两段转换代码，预置覆盖 Tavily（`tavily_search`）、Exa Advanced（`web_search_advanced_exa`）和 Firecrawl（`firecrawl_search`）；随后在「分组」勾选本地搜索工具并保存，复制该组的 MCP 地址。管理 API 位于 `/api/admin/mcp/search`。

每次调用从已启用绑定的候选中等概率选一行，最多执行一次上游 `tools/call`，不做重试、故障切换或多源合并；Workers 候选仅含 `streamable-http`。请求转换、连接、调用和响应转换共用 60 秒截止，调用者取消会终止当前调用。空池仍列出工具，调用返回 `web_search: no eligible upstream`。

统一输入为 `query`、`max_results`（1–20 的整数，默认 10）和可选 `objective`，`query` 去除首尾空白后须为 1–400 字符；输出为 `{ results: [...] }`，每项含 HTTP(S) `url`、可空 `content` 与可选 `title`、`published_at`。转换脚本为 `({ request }) => upstreamArguments` 与 `({ request, response }) => ({ results })`，只能转换数据，不能选服务器、工具或请求头，也不能访问网络、宿主函数和数据库；上游 `isError` 直接作为工具错误返回。

#### 内置 `web_fetch`

在「分组」勾选「内置 web 抓取」后，该组以固定名称 `web_fetch` 暴露一个由网关进程直接发起的 HTTP GET（Node 用 `node:http`/`node:https`，Workers 用 Worker `fetch`），不经过任何上游 MCP；同名普通工具按服务器前缀规则改名。

输入为 `url`（必填，HTTP(S) 绝对地址）、`headers`（可选，名称到值的对象，原样作为请求头）和 `cookies`（可选，名称到值的对象，拼成一个 `Cookie` 头，追加在 `headers` 里已有的 Cookie 之后）。最多跟随 20 次重定向，跨源跳转时去掉 `Cookie`、`Authorization` 和 `Proxy-Authorization`；建连和读取响应体共用 60 秒截止。结果是单个 text 块里的 JSON：最终 `url`、`status`、`status_text`、`headers`（不含 Set-Cookie）、`set_cookies`、`content_type`、文本响应的 `body` 或二进制响应的 `body_base64`、`bytes` 和 `truncated`；响应体最多读取 1 MiB。HTTP 非 2xx 照常返回状态码，网络错误、超时和取消返回 `isError: true`。

只允许访问公网。初始 URL 和每一跳重定向目标都先检查主机：`localhost`、`*.localhost` 和非公网 IP 字面量（环回、私网、链路本地含 `169.254.169.254`、CGNAT、文档与保留段、IPv6 的 ULA/链路本地/组播，以及内嵌这些 IPv4 的映射地址）直接拒绝。Node 上还会在连接层检查 DNS 解析结果，任一结果不是公网地址就拒绝，被检查的地址就是实际连接的地址，所以指向内网的域名和 DNS 重绑定都绕不过去；每次请求新建连接，不走 HTTP 代理。Workers 的域名在 Cloudflare 边缘解析，出站本来就到不了网关所在内网，只做主机静态检查。被拒绝时返回 `isError`，文本为 `web_fetch blocked non-public address: ...`。

已有数据库需要手动建表：

```sql
CREATE TABLE IF NOT EXISTS mcp_group_web_fetch (
  group_id INTEGER PRIMARY KEY REFERENCES mcp_groups(id) ON DELETE CASCADE
);
```

#### MCP 日志

经过认证进入 MCP 传输层的请求都会记录，包括 initialize、ping、工具调用、提示词、资源读取、通知，以及无效请求和传输层拒绝；各类 `*/list` 能力列表请求和 `notifications/initialized` 通知不记录。`request_body` 保存请求原文，`response_body` 保存发给客户端的完整响应（成功和失败都记录），两者按「日志正文存储」的规则替换 base64 并压缩；JSON-RPC error 和 `isError: true` 的工具结果记为失败。取消或断连且无响应时保留输入并记失败，`response_body` 为 NULL。每个客户端请求记一条 `direction='call'` 日志，内部上游发现失败另记一条 `direction='upstream'`。

错误摘要会脱敏，但原始请求和响应可能含敏感数据，数据库和管理端的访问权限需自行控制。

## 许可证

[AGPL-3.0](LICENSE)
