# 库存进出库管理系统代码审查要求

本文档用于指导审查人员对本项目进行系统性代码审查。审查范围覆盖后端服务、SQLite 数据与成本核算、认证与安全加固、前端 SPA 与多端适配、构建部署脚本及自动化测试。

> 建议审查前先阅读 `README.md` 及 `docs/` 下的六份说明文档（`development.md`、`business.md`、`costing.md`、`security.md`、`ui.md`、`deployment.md`），以对齐项目的架构设计与业务约束。

---

## 1. 审查范围

| 层面 | 重点文件 / 目录 |
| --- | --- |
| 入口与配置 | `server.js`、`init-db.js`、`server/config.js`、`server/db.js`、`server/permissions.js` |
| 中间件与工具 | `server/middleware/`（`auth.js`、`doc-permission.js`、`audit.js`）、`server/utils/`（`search.js`、`doc-list.js`、`client-ip.js`） |
| 业务路由 | `server/routes/`（15 个路由文件，重点：`inbound.js`、`outbound.js`、`purchase.js`、`stocktake.js`、`returns.js`、`settings-ops.js`、`query.js`、`materials.js`、`auth.js`、`users.js`、`audit.js`） |
| 核心服务 | `server/services/`（20 个服务，重点：`costing.js`、`stock.js`、`scaled-db.js`、`units.js`、`login-guard.js`、`audit-hash.js`、`audit.js`、`price-mask.js`、`session.js`、`user-permissions.js`、`backup-package.js`、`zip.js`、`auto-backup.js`、`material-images.js`） |
| 前端应用 | `public/index.html`、`public/login.html`、`public/js/00-i18n*.js` ~ `14-connection.js`、`public/css/`（4 文件）、`public/vendor/` |
| 构建与测试 | `tools/`（`build.js`、`deploy.sh`、`check-*.js`、`smoke.js`、`unlock-user.js`）、`playwright.config.js`、`tests/e2e/` |

---

## 2. 审查维度与核心检查清单

### 2.1 安全加固、认证与会话（高优先级）

1. **JWT 与强制改密**（`server/middleware/auth.js`、`server/config.js`、`server/routes/auth.js`）
   - 检查 `jwt.verify(token, JWT_SECRET)` 是否显式限定签名算法（如 `algorithms: ['HS256']`）。
   - 验证 `must_change_pwd` 服务端白名单（`/api/auth/me`、`/api/auth/session`、`/api/auth/logout`、`/api/auth/change-password`）是否无法通过路径大小写、尾斜杠或编码绕过。
   - 检查 `SESSION_IDLE_HOURS` 的 UTC 时间解析与边界处理，以及初始账号 `admin / admin123` 的保护提示与改密强度策略。
2. **登录锁定与限流**（`server/services/login-guard.js`、`server/utils/client-ip.js`）
   - 检查 `registerFailure` 中计数更新与 `locked_until` 写入不在同一事务内是否存在并发竞态；确认锁定期间不会累加失败次数。
   - 检查 `setPolicy` 对 `ipLimit`、`ipWindowMin` 是否缺少显式校验（非法值目前仅在 `getPolicy()` 回落）。
   - 核查 `clientIp(req)` 在本机反代（`127.0.0.1` / `::1`）下读取 `X-Forwarded-For` 首项的安全性：若 Nginx 采用追加而非覆盖，客户端可伪造首 IP 绕过 IP 限流。
   - 检查进程重启后内存 `ipHits` 清零、以及 `ipHits.size > 5000` 清理阈值在高频扫描下的内存表现。
   - 核查用户名规范化（`trim().toLowerCase()`）在登录、锁定、管理员解锁及 `tools/unlock-user.js` 中是否完全一致。
3. **响应头、CSP 与匿名端点**（`server.js`）
   - 审查 CSP 中 `script-src 'self' 'unsafe-inline'`、`style-src 'self' 'unsafe-inline'` 的实际风险，评估关键页面（尤其是 `login.html`）能否进一步收紧。
   - 审查免鉴权端点 `/api/client-errors` 的限流、字段校验、体积控制及是否可能被刷爆审计/错误日志或引发 DoS。
   - 审查 `/uploads/materials/:name` 的 `sec-fetch-site` 与 `referer` 检查：确认直链匿名读取是否符合业务预期，且不存在路径穿越或响应头绕过。
   - 核查 `USE_BUILD=1` 与 `USE_SOURCEMAP=0` 模式下 `.map` 返回 404 是否彻底（含目录遍历、大小写或编码变体）。
4. **审计日志与哈希链**（`server/services/audit-hash.js`、`server/services/audit.js`、`server/middleware/audit.js`、`server/routes/audit.js`）
   - 检查审计写入时读取 `prev_hash` 与插入新行是否在同一事务内串行执行，避免并发写入导致链分叉或校验误报。
   - 核查 `HASH_FIELDS` 是否覆盖所有关键篡改面，历史空 `hash` 行（“链前遗留”）的跳过规则是否会被利用来伪造记录。
   - 确认审计日志与异常入库（`recordServerError`）不会记录明文密码、JWT、私钥或完整敏感请求体。

### 2.2 权限模型与价格脱敏（高优先级）

1. **单据权限工厂**（`server/middleware/doc-permission.js`、`server/permissions.js`、`server/services/user-permissions.js`）
   - 逐一检查所有业务路由是否都正确绑定 `requirePerm` 或 `doc-permission.js` 工厂方法，不存在漏绑接口。
   - 重点审查 `requireDocEditOrCorrect`：仅拥有 `void` 权限的用户进入更正草稿后，服务端是否只允许其**删空全部明细**，还是能同时修改单头或新增/篡改明细。
   - 确认退货/退库类型（`采购退货`、`零星退货`、`领料退库`）在新建、查询、下一单号预览、修改、过账、更正、作废全程均严格走 `returns` 模块，无任何混用 `inbound`/`outbound` 的路径。
   - 核查 `settings:ops`、`settings:security`、`audit:delete` 等高危权限是否仅限授权用户调用，不存在越权修改登录锁定策略或运维配置。
2. **价格脱敏与写入拦截**（`server/services/price-mask.js` 及所有业务/导出接口）
   - **读脱敏**：无 `price:view` 权限时，确认所有接口（列表、详情、查询中心、看板、审计日志详情、CSV 导出）均在服务端彻底剔除价格/金额/成本/均价/货值字段，且无从其它字段反推价格的泄露点。
   - **写拦截**：`requirePriceEdit` 当前把 `0` / 空值视为“未填”，需重点检查**更新、编辑、更正接口**中，无 `price:edit` 的用户能否提交 `0` 或 `null` **把已有单价清零或覆盖**。
   - 核查 `PRICE_WRITE_KEYS` 是否遗漏别名字段，以及递归深度上限（`depth > 6`）是否可被嵌套结构绕过。

### 2.3 定点数值、成本核算与事务一致性（高优先级）

1. **BigInt 定点换算与 `scaled-db.js`**（`server/services/scaled-db.js`、`server/services/units.js`、`init-db.js`、`server/db.js`）
   - 核查数量（`1e6`）、单价（`1e8`）、金额（`1e2`）在 SQL 出入口的列名自动换算是否存在漏网之鱼（新表新列、别名、聚合函数结果、JSON 序列化）。
   - 检查 `BigInt` 运算与 `ROUND_HALF_UP` 舍入在边界值（负数、极小数、超大值、除零）下的准确性，以及前端接收换算后数值时的 JS 精度表现。
2. **移动加权成本与级联重算**（`server/services/costing.js`、`server/services/stock.js`）
   - 验证 `costing.js` 是否仍为成本与库存流水的唯一写入口，排查是否有路由绕过它直接修改结存或流水。
   - 重点走查：
     - 草稿 → 过账 → 更正草稿（`corrects_doc_no` 非空）→ 确认时“原单作废 + 新单落位 + 下游级联重算”的原子性；
     - 采购单补价/改价及供应商/合同号后补对下游入库单、退货单与后续出库成本的同步；
     - 期初结存补齐（`ensureOpeningBalances`）、负库存校验、成本差异产生与结转逻辑。
3. **事务、并发与数据完整性**
   - 检查多表写入操作是否全部处于 `db.transaction(...)` 中，异常时能否完整回滚。
   - 核查 `better-sqlite3` 的 `WAL`、`foreign_keys = ON`、`busy_timeout = 5000` 配置是否生效，重复提交/双击过账是否具备幂等或唯一约束保护。
   - 检查 `server.js` 优雅关闭（`SIGTERM` / `SIGINT`）与异常退出时的数据库关闭及 WAL 状态安全。

### 2.4 输入校验、备份恢复与文件安全（中-高优先级）

1. **SQL 安全**：检查 `server/utils/search.js`、`server/utils/doc-list.js` 及所有路由是否存在 SQL 拼接（尤其是 `ORDER BY`、动态字段名、表名），`LIKE` 通配符 `%` / `_` 是否正确转义。
2. **备份与恢复**（`server/services/backup-package.js`、`server/services/zip.js`、`server/services/auto-backup.js`、`server/services/backup-worker.js`）
   - 检查 `zip.js` 是否存在 **Zip Slip（路径穿越）**、**Zip Bomb（解压体积无上限）** 或内存耗尽风险。
   - 检查 `backup-package.js` 是否校验 `manifest.json` 中的 `size` 与 `sha256`，异常时临时目录是否必定清理。
   - 检查恢复替换 `inventory.db`（及 `-wal` / `-shm`）时的原子性与失败回滚机制，以及 `backup-worker.js` 后台打包与主线程并发访问的安全性。
3. **物料图片与静态资源**（`server/services/material-images.js`、`server.js`）
   - 确认图片上传使用魔数（Magic Bytes）校验类型并限制体积，清理旧图与写入新图时避免 Windows 文件占用导致破图或残留。
   - 检查 `assetVersionCache` 在高并发或大量无效路径请求下是否存在内存风险。
4. **前端 XSS 与导出安全**（`public/js/*`、`public/login.html`）
   - 排查全部 `innerHTML`、`insertAdjacentHTML`、内联 `onclick` 拼接字符串，确认所有动态文本均经过统一转义（如 `docEsc`），防止存储型/反射型 XSS。
   - 检查 CSV 导出是否防范公式注入（`=`、`+`、`-`、`@` 开头字段）。

### 2.5 业务边界、前端质量与工程化（中-低优先级）

1. **前端超大文件与复杂度**：重点评估 `07-stock.js`（约 163KB）、`05-inbound.js`（约 160KB）、`06-outbound.js`（约 123KB）、`10-purchase.js`（约 109KB）、`02-ui-kit.js`（约 102KB）及后端 `inbound.js`（约 78KB）、`purchase.js`（约 72KB）中是否存在重复实现、隐藏的状态耦合或难以维护的逻辑。
2. **中英双语与响应式**：核查 `00-i18n.js` 与 `00-i18n-en.js` 的键对齐情况及缺翻项；检查 1600 / 1024 / 640 断点下的关键表单、表格吸顶和移动端交互是否存在遮挡或溢出。
3. **构建、部署与自检工具**：审查 `tools/build.js`、`tools/deploy.sh`、`tools/unlock-user.js` 是否存在硬编码路径、不安全的 shell 变量引用或意外覆盖线上库/上传目录的风险。
4. **测试覆盖与质量**：运行并评估 `npm run check`、`npm run smoke` 与 `npm run test:e2e`（确认 E2E 严格使用临时端口与独立 `.e2e` 副本，不触碰真实数据库），指出高风险模块缺失的关键用例。
5. **异常处理与依赖**：排查空 `catch {}` 静默吞错、向客户端泄露堆栈/SQL 细节，以及 `package.json` 依赖与 `.gitignore` 配置完整性。

---

## 3. 问题分级标准

| 级别 | 定义 | 典型示例 |
| --- | --- | --- |
| **P0 严重（Blocker）** | 可直接导致未授权访问、数据损毁、严重账实不符或系统接管 | 权限/强改密绕过、价格清零篡改、恢复备份路径穿越、核心事务断裂 |
| **P1 高危（Critical）** | 特定条件下触发的数据错乱、安全漏洞或核心流程失效 | XSS、审计哈希链并发断裂、IP 限流伪造绕过、双击重复过账 |
| **P2 中危（Major）** | 边界缺陷、性能隐患、一致性风险或缺少保护上限 | Zip 解压无上限、`/api/client-errors` 缺乏有效限流、CSV 公式注入 |
| **P3 低危（Minor）** | 可维护性、规范、i18n/样式细节或文档与代码不一致 | 重复逻辑、死代码、静默吞异常、文案缺翻 |

---

## 4. 审查方法与交付物要求

### 4.1 审查方式建议
- **静态走查顺序**：入口与配置 → 鉴权/登录保护/审计链 → 核心服务（`scaled-db` / `costing` / `stock` / `backup`）→ 高频路由 → 前端渲染与构建部署脚本。
- **必走端到端链路**：
  1. 登录 → 首次强制改密（含服务端直调接口拦截）→ 失败阶梯锁定 → 异地挤下线；
  2. 采购单下单 → 分批入库 → 供应商/合同号后补与改价 → 下游同步与成本重算；
  3. 单据过账 → 更正草稿（含 `void`-only 用户零行作废）→ 确认重开与级联更新；
  4. 无 `price:view` / 无 `price:edit` 用户读取列表/详情/导出 CSV 及提交 `0` 或嵌套价格字段；
  5. 备份包生成 → 上传校验 → 恢复替换 → 异常回滚；
  6. 生产构建模式（`USE_BUILD=1`、`USE_SOURCEMAP=0`）启动与资源/地图文件访问检查。
- **操作红线**：禁止在真实业务库上做清库、恢复、重置或压测；动态验证必须使用临时副本或独立 `DB_PATH`。

### 4.2 审查报告输出格式

请将最终审查结果输出为 `docs/code-review-report.md`，包含：

1. **审查摘要**：审查日期、覆盖范围、各级别问题统计、整体风险结论，以及 `npm run check` / `smoke` / `test:e2e` 执行结果（如已运行）。
2. **问题清单**（按 P0 → P3 排序），每条固定包含：
   - **编号与级别**：如 `[P1-01]`
   - **模块与位置**：`文件路径:起始行-结束行`（函数/路由名）
   - **问题描述**：当前实现与风险成因
   - **触发条件 / 复现步骤**：具体参数、角色或并发条件
   - **影响范围**：对安全、库存/成本数据或用户体验的影响
   - **修复建议**：可落地的修改方案或参考代码
3. **测试补充建议**：针对 P0/P1 问题建议补充的 E2E 或单元测试用例。
4. **未覆盖范围**：说明本次未深入审查的文件或受环境限制无法验证的项。
