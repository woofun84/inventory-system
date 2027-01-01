# 开发文档

> **读者**：本项目的维护者、二次开发者、接手新人。  
> **内容范围**：后端架构、目录职责、数据库表与索引、API 接口一览、前端模块组织与开发约定。  
> **基准**：一切描述以当前代码为准，文档内容应随代码同步维护。

本文是维护本系统的核心技术参考。阅读顺序建议：先看 §1 技术栈与启动链路把握全局，再看 §2 目录职责和 §3 请求链路理解分层，最后按需要查阅 §4 数据库表、§6 接口一览或 §9 开发约定。

## 1. 技术栈与运行方式

| 层 | 选型 |
| --- | --- |
| 运行时 | Node.js（线上 v22；存在 `process.loadEnvFile` 时自动读取 `.env`） |
| Web 框架 | Express 4 |
| 数据库 | better-sqlite3（WAL、`busy_timeout=5000`、`foreign_keys=ON`） |
| 鉴权 | jsonwebtoken（7 天）+ 服务端单终端会话表 |
| 密码 | bcryptjs |
| 前端 | 原生 JS + 原生 CSS，无框架；图表用本地 `public/vendor/chart.umd.min.js`（Chart.js 4） |
| 构建/测试 | esbuild（可选构建产物）、Playwright（e2e） |

### 1.1 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm start` | 启动服务，默认 `0.0.0.0:4000` |
| `npm run init-db` | 建空库；目标库已存在时拒绝执行，`-- --force` 先改名备份再重建 |
| `npm run build` | 压缩合并前端到 `public/dist/`，生成带内容哈希的 `app.<hash>.js/.css` 与 `manifest.json` |
| `npm run check` | 语法自检 + 死代码自检（`check:syntax` / `check:dead`） |
| `npm run smoke` | 冒烟测试：静态资源指纹、中英词典键对齐、登录与列表接口（需 `SMOKE_USER` / `SMOKE_PASS`） |
| `npm run test:e2e` | 准备测试库后跑 Playwright（`tests/e2e/*.spec.js`） |

### 1.2 启动链路（`server.js`）

1. 加载 `server/config.js`：`JWT_SECRET` 缺失或短于 32 字符时直接退出并打印修复步骤。
2. `require('./server/db')` 建立连接并补表；库文件不存在时先调 `init-db.js:initDatabase()`。
3. `services/costing.ensureOpeningBalances()` 把历史期初补成流水兜底；`services/auto-backup.start()` 启动自动备份定时器（启动 3 秒后先判一次是否已错过周期）。
4. 注册基础安全响应头（CSP 等）→ `express.json({limit:'1mb'})` → JSON 解析失败/过大兜底 → `auditMiddleware`。
5. 静态资源：`/`、`/index.html`、`/login.html` 由 `renderEntry()` 输出（开发态按文件内容指纹加 `?v=`，生产态改写成 `dist/` 产物）；`/uploads/materials/:name` 是唯一的图片路由（文件名白名单 + 同源校验，不要求登录）。
6. `/api/health`、`/api/auth/login`、`/api/client-errors` 免鉴权，其余 `/api` 统一过 `requireAuth`。
7. 挂载各路由模块 → 未匹配的 `/api` 返回 JSON 404（`API_NOT_FOUND`）→ `app.get('*')` 回落 `index.html`。
8. 末尾是全局错误中间件（5xx 写一条 `error` 级审计）与 `SIGTERM` / `SIGINT` 优雅关闭（10 秒兜底强退）。

### 1.3 前端两种出包模式

| | 源码直出（默认） | 构建模式 |
| --- | --- | --- |
| 判定 | 无 `USE_BUILD` | `USE_BUILD=1` 且 `public/dist/manifest.json` 存在 |
| 页面引用 | `public/js/*.js`、`public/css/*.css` | `dist/app.<hash>.js` + `dist/app.<hash>.css` |
| 缓存 | 按内容指纹协商 304 | 文件名带哈希，长缓存 |
| sourcemap | 不产出 | 默认不产出，`BUILD_SOURCEMAP=1` 才生成；`USE_SOURCEMAP=0` 时 `.map` 一律 404 |

`dist` 缺失时自动回退源码直出并打日志。构建是「按 `index.html` 顺序逐个压缩再拼接」，不是 esbuild bundle——所有脚本靠全局作用域互相引用，bundle 会切断 `App` / `I18N`。英文词典 `00-i18n-en.js` 单独出包，按需加载。

## 2. 目录与文件职责

```
server.js               入口：中间件顺序、路由挂载、监听、优雅关闭
init-db.js              首次建库（基础表 + 索引 + 可选 seed_data.json）
server/
  config.js             环境变量与默认值（含中央库 / 项目库 / 备份路径）
  db.js                 项目库连接、补表、唯一索引、初始管理员、按角色初始化授权
  permissions.js        角色矩阵、模块与动作全集、hasGrant、价格权限判定
  middleware/           auth.js / doc-permission.js / platform-admin.js / audit.js
  routes/               16 个路由模块（含 projects.js 平台管理）
  services/             27 个领域服务（含多租户 / 平台日志相关服务）
  utils/                search.js / doc-list.js / client-ip.js
public/
  index.html login.html SPA 与登录页入口
  js/  css/  vendor/    前端源码、样式、第三方库
  dist/                 构建产物（不进 git）
docs/ tools/ tests/     文档、脚本、e2e
data/                   运行时：control.db（中央库）+ projects/{code}/inventory.db（项目库）
backups/                运行时：按项目隔离的备份目录 backups/{project_code}/
```

### 2.1 后端模块

| 文件 | 职责 |
| --- | --- |
| `server/config.js` | `DB_PATH`（仅初始化脚本用）、`CONTROL_DB_PATH`（中央库，默认 `data/control.db`）、`PROJECTS_DIR`（项目库根，默认 `data/projects`）、`BACKUP_DIR`（按项目隔离，默认 `backups`）、`HOST`、`PORT`、`JWT_SECRET`、`JWT_EXPIRES`、`SESSION_IDLE_HOURS`（默认 12，范围 1~720）、`LOGIN_LOCK_DEFAULTS`、初始管理员账号密码 |
| `server/db.js` | 项目库连接与建表（由 `project-db.js` 代理按请求切换）；物料四字段唯一索引预检；初始管理员；`user_perm_state` 未初始化的用户按角色写一份授权；清理废弃参数；导出 `wrapDb(db)` |
| `server/permissions.js` | `ROLE_PERMISSIONS`（admin/manager/operator/viewer）、`MODULES`、`MODULE_ACTIONS`、`actionsOf`、`grantsOf`、`hasGrant`、`canViewPrice`、`canEditPrice` |
| `middleware/auth.js` | `requireAuth`（JWT + sid 比对 + 空闲过期 + 强制改密拦截 → `req.user` / `req.grants` / `req.canViewPrice` / `req.canEditPrice`；从 JWT 解析 project_id 并挂载 AsyncLocalStorage 项目上下文）、`requirePerm` |
| `middleware/doc-permission.js` | `createDocPermissions()` 工厂：`requireTypeAction`、`requireDocAction`、`requireNextNoView`、`requireDocEditOrCorrect`、`requireCorrectionStart`、`requireCorrectionAction` |
| `middleware/platform-admin.js` | `requirePlatformAdmin`：仅校验中央库 `control_users.is_platform_admin`，与项目内业务权限无关；平台管理路由统一使用 |
| `middleware/audit.js` | `/api` 写操作统一落 `audit_logs`（路由可置 `skipGenericAudit` 自行记录） |
| `routes/auth.js` | 登录（含项目选择）、`me`、会话心跳、退出、改密 |
| `routes/projects.js` | 平台管理：项目创建 / 停用 / 归档 / 恢复 / 彻底删除、项目列表、变更历史；仅平台管理员可访问 |
| `routes/users.js` | 用户增删改查、用户级授权保存、解锁登录失败计数、`/api/permissions/catalog`、保护最后一个管理员、自降级拦截 |
| `routes/materials.js` | 物料档案（分页/排序/筛选）、编码生成、类别下拉、图片上传/读取/删除、批量新增、CSV 导入模板 |
| `routes/suppliers.js` | 供应商档案、软停用 / 启用、`options` 放宽给单据模块 |
| `routes/inbound.js` / `outbound.js` | 入库单 / 出库单全生命周期：建单、明细保存、确认过账、更正重开、整单作废、删除草稿；按 `txn_type` 切权限模块 |
| `routes/returns.js` | 退货退库只读聚合：单据列表/详情、采购与零星原单候选、可退行范围 |
| `routes/stock.js` / `query.js` | 库存汇总与物料台账、成本差异；查询中心的单据、领用人、全局搜索、呆滞/ABC/周转分析 |
| `routes/stocktake.js` | 盘点建单（全盘/按类别/按物料）、候选、明细追加、录入、确认、行级差异更正 |
| `routes/purchase.js` | 采购单、明细、合同、到货履历、改价级联（`syncPoPriceChanges`） |
| `routes/params.js` | 类别/单位/去向词库、单据编号规则、单号预览、登录锁定策略 |
| `routes/settings-ops.js` / `audit.js` | 备份下载/恢复、自动备份、成本差异结转、清业务数据、全清；日志查询/导出/哈希链校验/按日期清理/清空 |
| `utils/search.js` | `kwTokens` 分词、`likeTerm` / `kwClause` / `kwClauseExpr`（带 `ESCAPE`）、`matchKeywords` |
| `utils/doc-list.js` | `paging`（默认 15、上限 500）、`orderBy` 排序白名单（中文列 zh-CN 排名、单号识别 `-R` 修订号）、`summary`、`listResponse` |

### 2.2 服务层

| 文件 | 职责 |
| --- | --- |
| `services/units.js` | 定点换算：数量 1e6、单价 1e8、金额 1e2；BigInt + `ROUND_HALF_UP` |
| `services/scaled-db.js` | 包装 better-sqlite3：按列名在出入口换算定点整数 |
| `services/costing.js` | 流水与余额的唯一写入口：插入、重排、重算、过账、作废、期初、更正留痕、补价重算 |
| `services/stock.js` | 可用库存、负库存校验、可退量校验、到货核销、库存汇总 |
| `services/docno.js` | 单号 `{前缀}-{日期段}-{序号}`、规则校验（含 `dateStyle`）、更正号 `-R{n}`、下一号预览 |
| `services/session.js` / `login-guard.js` / `user-permissions.js` | 单终端会话（`issueSession` / `getSession` / `touchSession` / `revokeSession`）、账号阶梯锁定 + IP 限流（策略存 `params.login_lock_policy`）、用户授权规范化与按角色初始化 |
| `services/auto-backup.js` / `backup-worker.js` / `backup-package.js` / `zip.js` | 定时覆盖式备份（worker 线程打包）、`.zip` 生成与解包、清单校验、图片同步、旧 `.db` 兼容 |
| `services/material-images.js` | 图片落盘：魔数识别、300KB 上限、按物料 id 命名 |
| `services/audit.js` / `audit-hash.js` | 审计写入与哈希链（`record` / `verifyChain` / `chainHead` / `pruneBefore` / `appendEvidence`） |
| `services/errors.js` | `businessError` / `bizBody` / `stockBody` / `busyBody`，`SQLITE_BUSY` → `DB_BUSY`，补英文文案 |
| `services/price-mask.js` | `maskRows` 删价格键、`requirePriceEdit` 拦截无权限写价 |
| `services/logdetail.js` / `sign.js` / `time.js` | 单据操作日志与脱敏、留痕辅助、时间辅助（`nowUtc()` 与 `datetime('now')` 同口径） |
| `services/control-users.js` / `platform-log.js` | 中央库平台用户管理（`control_users`）、平台级日志写入与查询（`platform_logs`，分类集合固定为 project / platform-user / assignment / auth / security / system） |
| `services/project-context.js` / `project-db.js` / `project-paths.js` / `project-template.js` / `project-history.js` | AsyncLocalStorage 请求级项目上下文；项目库连接代理（按 project_id 切换，不直接改 require 缓存）；项目路径解析（`data/projects/{code}/`、`data/archive/{code}/`、`backups/{code}/`）；多租户项目库模板生成器（复用建表 SQL，不维护第二份 schema）；项目变更历史记录与查询（`project_change_history`） |

## 3. 请求链路

### 3.1 顺序

安全响应头 → JSON 解析（1MB）→ 解析失败兜底 → 审计埋点 → 静态资源/入口页 → 图片路由 → `/api` 鉴权 → 路由内 `requirePerm` / 单据权限中间件 → 事务与业务校验 → 响应 → JSON 404 → 错误中间件（写 error 审计）。

### 3.2 鉴权与会话

- `requireAuth` 解析 `Authorization: Bearer <token>`，查库确认用户存在且 `status='active'`，再比对 `user_sessions.sid`：缺 `sid` 或会话不存在 → 401 `SESSION_REQUIRED`；`sid` 不一致 → 401 `SESSION_KICKED`。
- 服务端空闲过期：`last_seen` 超过 `SESSION_IDLE_HOURS` 即撤销会话；前端「被挤下线/断网」由 `14-connection.js` 轮询发现，不静默跳登录页。
- `must_change_pwd` 在服务端强制：只放行 `me` / `session` / `logout` / `change-password`，其余返回 403 `PASSWORD_CHANGE_REQUIRED`。
- 通过后注入 `req.user`、`req.sessionSid`、`req.grants`、`req.canViewPrice`、`req.canEditPrice`。

### 3.3 权限判定

- 授权以库为准：`user_permissions` 是某用户的最终集合，`user_perm_state` 标记已初始化；`ROLE_PERMISSIONS` 只在建号、改角色、首次初始化时给默认值。`admin` 恒为全量。
- 业务单据模块统一按动作划分：入库/出库/退货退库为 `view/manage/delete/correct/void/post`；盘点为 `view/manage/delete/correct/post`；采购为 `view/manage/delete/modify/post`。另有特殊动作：`settings.ops`（运维）、`settings.security`（登录策略）、`returns.no_origin`（无原单退货）、`outbound.no_basis` / `stocktake.no_basis`（零成本依据确认），默认只给 admin，可单独委派。
- 退货与退库没有独立写路由：采购退货/零星退货走入库端点、领料退库走出库端点，入口中间件按 `txn_type` 把模块切到 `returns`，只校验 `returns:*`。
- `doc-permission.js` 的 `requireDocEditOrCorrect` 规则：普通草稿要 `manage`；更正草稿（`corrects_doc_no` 非空）由 `manage` 或 `correct`/`void` 任一放行，与前端「更正草稿看 correct 或 void」一致。`requireCorrectionAction` 按草稿明细数选 `correct`（有行）或 `void`（零行）。
- 采购单按状态分流：草稿走 `purchase:manage`，已确认单的表头与明细端点走 `purchase:modify`，缺位返回 403 `PERM_PURCHASE_MODIFY`。
- `/api/materials` 与 `/api/materials/categories` 对任一业务单据模块的 `view` 放行（编辑页选料需要）；`/api/suppliers/options` 同样放宽。价格仍按 `price:view` 脱敏。
- 运维接口中间件名为 `requireAdmin`，实际按 `settings:ops` 判定，无授权返回 `FORBIDDEN`；日志清空/清理另要求 `admin` 角色 + 确认短语。

### 3.4 价格脱敏与写价校验

- 无 `price:view` 时必须由服务端删键（`price`、`amount`、`cost_price`、`cost_amount`、`total_amount`、`unit_cost`、`avg_cost`、`stock_value` 等），不能只靠前端隐藏。
- `requirePriceEdit`：请求体出现 `PRICE_WRITE_KEYS` 中任一字段且数值大于 0 才视为写价；无 `price:edit` 返回 403 `PRICE_EDIT_FORBIDDEN`。`price:view` 与 `price:edit` 独立、互不蕴含。

### 3.5 审计与并发

- `auditMiddleware` 记录 `/api` 写操作；设置页运维接口自行写审计并把文件名等放进 `detail`；采购已确认单的修改由路由显式记录变更字段（单价只记「已调整」）。
- 写入自动挂哈希链：`record()` 取上一行 `hash` 作 `prev_hash`，`computeHash()` 生成当前行；字段顺序固定在 `HASH_FIELDS`。`verifyChain()` 返回首个断点，`audit_logs.prev_hash=''` 的历史行按「链前遗留」跳过。
- 清空日志、按日期清理、清库、恢复前，先把链尾写入数据目录下只追加的 `audit-evidence.log`；按日期清理会把被删末条的 `hash` 写成链锚点（`params.audit_chain_anchor`）。
- 涉及已有库存与单据状态的写路径统一用 `tx.immediate()`（`BEGIN IMMEDIATE`），状态守卫、库存/可退量/超收校验与写流水在同一临界区；`SQLITE_BUSY` 由 `services/errors.js` 转成 `DB_BUSY`。

### 3.6 多租户隔离

- **双库架构**：中央库 `data/control.db` 存放 `projects`（项目列表）、`control_users`（平台用户，含 `is_platform_admin`）、`user_projects`（用户-项目关系）、`project_change_history`（项目变更历史）、`platform_logs`（平台级日志）；项目库 `data/projects/{project_code}/inventory.db` 存放该项目的全部业务表（物料、单据、库存、审计、用户权限等）。
- **请求级上下文**：`middleware/auth.js` 从 JWT 解析 `project_id`，通过 `services/project-context.js`（AsyncLocalStorage）挂载到当前请求；业务代码不直接引用全局 db 实例，统一通过 `services/project-db.js` 的代理转发获取当前项目库连接。代理只转发业务路由实际用到的方法，不滥用 Proxy。
- **路径安全**：前端禁止提交数据库路径，服务端仅从 JWT 解析 `project_id` 并经 `project-paths.js` 生成对应项目库路径，禁止路径穿越。
- **平台权限与业务权限分离**：平台管理权限（项目增删、平台用户分配）由中央库 `control_users.is_platform_admin` 控制，业务权限由项目库 `user_permissions` 控制，两套权限互不影响。平台管理路由统一过 `requirePlatformAdmin` 中间件。
- **项目生命周期**：项目创建时由 `project-template.js` 复用建表 SQL 生成项目库模板；停用优先于物理删除，归档操作仅移动项目库文件到 `data/archive/{code}/`；彻底删除仅允许平台管理员操作，必须输入精确匹配的确认文本「DELETE PROJECT {project_code}」，且项目必须处于已停用状态；系统必须保留至少一个项目。
- **备份隔离**：多租户备份目录按项目隔离，路径为 `backups/{project_code}/`，备份文件名包含 `project_code` 前缀。
- **无项目上下文的认证失败**：审计写入中央库 `platform_logs`，不写入项目业务库审计表。

## 4. 数据库表分组与关键字段

基础表由 `init-db.js` 在首次建库时创建，其余表由 `server/db.js:initSchema()` 在启动时补齐。开发阶段不做兼容迁移：结构变更直接改建表语句，升级时清库重建。

### 4.1 基础档案与参数

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `params` | `key` PK, `value` | 系统参数：`doc_no_rules`（编号规则 JSON）、`auto_backup`、`auto_backup_state`、`login_lock_policy`、`audit_chain_anchor`。货币全站恒为 `¥`，不存库 |
| `categories` / `units` / `destinations` | `id`, `name` UNIQUE（`categories` 另有 `prefix`） | 物料类别 / 单位 / 领用去向词库；去向表初始为空，不预置 |
| `materials` | `code` UNIQUE, `name`, `spec`, `category`, `unit`, `brand`, `opening_qty`, `opening_price`, `min_stock`, `status`, `image_path`, `image_updated_at` | `status='停用'` 不进库存汇总与新单候选；`image_path` 只存 `materials/<id>.<ext>` |
| `suppliers` | `name` UNIQUE, `contact`, `phone`, `remarks`, `status` | `status='disabled'` 为软停用，历史单据仍可引用 |

### 4.2 用户、会话与权限

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `users` | `username` UNIQUE, `password_hash`, `name`, `role`, `status`, `must_change_pwd`, `last_login` | 用户名不区分大小写（应用层 `COLLATE NOCASE` + `ux_users_username_nocase` 兜底） |
| `user_permissions` / `user_perm_state` | `(user_id, module, action)` PK / `user_id` PK, `seeded_at` | 用户级授权整表覆盖；`state` 标记已初始化，避免「全部取消」后被角色默认值填回 |
| `user_sessions` | `user_id` PK, `sid`, `terminal`, `login_at`, `last_seen`, `ip`, `user_agent` | 每用户一行，后登录覆盖 `sid`，旧 token 立即失效 |
| `login_attempts` | `username` PK, `failed`, `locked_until`, `last_failed` | 登录失败计数；7 天前且未锁定的记录启动时清理 |

### 4.3 单据

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `inbound_docs` | `doc_no` PK, `date`, `txn_type`, `supplier`, `handler`, `po_no`, `contract_no`, `status`, `return_tier`, `origin_doc_no`, `return_ref_no`, `return_reason`, `voided_at/by`, `corrects_doc_no`, `corrected_by_doc_no` | 入库单头；`txn_type`：采购入库 / 零星入库 / 采购退货 / 零星退货 |
| `inbound` | `id`, `date`, `grn_no`, `code`, `qty`, `price`, `amount`(生成列), `doc_no`, `status`, `order_line_id`, `origin_line_id` | 入库明细行 |
| `outbound_docs` | `doc_no` PK, `date`, `txn_type`, `destination`, `receiver`, `handler`, `status`, `origin_doc_no`, `return_reason`, `voided_at/by`, `corrects_doc_no`, `corrected_by_doc_no` | 出库单头；`txn_type`：正常出库 / 领料退库 |
| `outbound` | `id`, `date`, `gin_no`, `code`, `qty`, `cost_price`, `cost_amount`(生成列), `doc_no`, `status`, `origin_line_id` | 出库明细行，`cost_price` 由成本核算回写 |
| `inbound_doc_logs` / `outbound_doc_logs` | `doc_no`, `action`, `operator`, `detail`, `detail_json` | 单据操作日志 |
| `purchase_orders` / `order_lines` | `po_no` UNIQUE, `date`, `supplier`, `contract_no`, `project`, `expected_date`, `manual_status`, `status`；`code`, `order_qty`, `order_price`, `order_amount`(生成列), `contract_no` | 采购单头（表头 `contract_no` 仅作明细默认合同）与明细；合同真实归属以明细列优先 |
| `contracts` | `contract_no` UNIQUE, `name`, `supplier`, `sign_date`, `amount`, `status` | 采购合同档案 |

### 4.4 盘点与调整

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `stocktakes` / `stocktake_lines` | `stocktake_no` UNIQUE, `date`, `status`, `category_filter`, `load_scope`, `handler`, `confirmed_at`；`code`, `book_qty`, `count_qty`, `diff_qty`, `status`, `adjustment_id`，`UNIQUE(stocktake_no, code)` | 盘点单头与明细；`book_qty` 建单快照，`count_qty=NULL` 为未盘 |
| `stocktake_logs` | `stocktake_no`, `action`, `operator`, `detail`, `detail_json` | 盘点操作日志 |
| `stock_adjustments` / `stock_adjustment_versions` | `date`, `code`, `qty`, `adj_type`, `reason`, `stocktake_no`, `status`, `revision`, `updated_by`；`adjustment_id`, `revision`, `qty_before/after`, `diff_before/after`, `operator` | 盘点确认自动生成的调整流水；行级差异更正的版本留痕（原地覆盖数量并重算结存） |

### 4.5 成本核算

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `stock_ledger` | `code`, `material_id`, `source_type`, `source_doc_id`, `source_line_id`, `business_type`, `business_date`, `posting_sequence`, `qty_in/out`, `amount_in/out`, `unit_cost`, `balance_qty/amount/avg_cost`, `status`, `correction_of`, `return_source_line_id`, `cost_basis` | 成本核算的权威依据 |
| `stock_balance` | `code` PK, `stock_qty`, `stock_amount`, `avg_cost`, `last_posting_sequence` | 最新余额快照，库存读取统一走此表 |
| `inventory_recalc_logs` / `cost_variances` | `task_id`, `kind`, `code`, `start/end_sequence`, `qty_before/after`, `amount_before/after`, `status`；`ledger_id`, `qty`, `unit_cost`, `avg_cost`, `amount`, `status`(`open`/`settled`), `settle_batch` | 重算与尾差留痕；数量归零时的残值差异（同一流水行最多一条 `open`） |

### 4.6 审计

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `audit_logs` | `created_at`(UTC), `user_id`, `username`, `role`, `module`, `action`, `target`, `method`, `path`, `ip`, `status`, `detail`, `detail_json`, `level`, `source`, `prev_hash`, `hash` | 审计为唯一允许「补列」的例外（日志不能因升级丢弃），`level`/`source`/`prev_hash`/`hash` 启动时补列 |

### 4.7 中央库（`data/control.db`，多租户）

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `projects` | `id` PK, `code` UNIQUE, `name`, `status`(active/disabled/archived), `created_at` | 项目列表；`code` 用于生成项目库路径 `data/projects/{code}/inventory.db` |
| `control_users` | `id` PK, `username` UNIQUE, `password_hash`, `name`, `is_platform_admin`, `status`, `must_change_pwd` | 平台用户（跨项目）；`is_platform_admin` 控制平台管理权限 |
| `user_projects` | `user_id`, `project_id`, `created_at`, `UNIQUE(user_id, project_id)` | 用户-项目分配关系 |
| `project_change_history` | `id`, `project_id`, `action`(created/renamed/enabled/disabled/archived/restored/deleted), `detail`, `operator`, `ip`, `created_at` | 项目变更历史 |
| `platform_logs` | `id`, `target_type`, `target_id`, `project_id`, `category`(project/platform-user/assignment/auth/security/system), `status`, `ip`, `detail`, `created_at` | 平台级日志；分类集合固定，不使用自定义分类名 |

主要索引：物料唯一索引 `uq_materials_identity(lower(trim(...)) 四列)`（建前检测重复组，冲突则阻断启动）；`inbound` / `outbound` 的 `code`、`date`、`doc_no`、`origin_line_id`、`order_line_id`；单据头 `status`、`corrects_doc_no`、`corrected_by_doc_no`、`receiver`；`stock_ledger(code,status,posting_sequence)`、`(source_type,source_line_id,status,posting_sequence)`、`(status,source_type,code)`、`business_date`；`cost_variances` 唯一部分索引 `(ledger_id) WHERE status='open'`；`audit_logs` 按 `created_at`、`username`、`module`、`(module,action)`、`(id,hash,prev_hash)`。

## 5. 定点数值与 `scaled-db.js`

- 数量整数（1e6）、单价整数（1e8）、金额整数分（1e2）；金额由数量×单价推导：`CAST(ROUND(qty * price / 1e12) AS INTEGER)`，`inbound.amount`、`outbound.cost_amount`、`order_lines.order_amount` 是 SQLite `STORED` 生成列。
- 业务代码不直接读写定点整数：`scaled-db.js` 在绑定参数与结果行两处按列名换算，列名集合见 `QTY_COLS` / `PRICE_COLS` / `AMOUNT_COLS`。**新增数量/单价/金额列必须同步登记**，否则单位会被放大 1e6 / 1e8。
- 别名陷阱：换算按**结果列名**匹配，不解析表达式。`SUM(r.qty) AS r` 这种别名不会被识别，定点原值会直接参与比较或返回。聚合 SQL 的别名要命中约定列名（`qty`、`received_qty`、`order_qty`、`amount` 等），否则在 JS 侧显式换算。
- CTE 陷阱：CTE 内部聚合必须保留定点原值并用中性别名（`oa` / `ra` / `agg_order_amount`），只在最外层投影成金额列名，否则会被二次除以 100。
- 位置参数换算覆盖 `INSERT ... VALUES` 与 `ON CONFLICT DO UPDATE SET` 段；无法识别的写法直接报错，不静默跳过。

## 6. 主要接口一览

### 认证与用户

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| POST/GET | `/api/auth/login`、`/api/health` | 公开；登录失败计数与阶梯锁定在密码比对之前；`health` 供前端探活 |
| GET/POST | `/api/auth/me`、`/api/auth/session`、`/api/auth/logout`、`/api/auth/change-password` | 登录；`session` 为心跳，`sid` 失效返回 401 `SESSION_KICKED` |
| GET/POST | `/api/users` | `users:view` / `users:create` |
| PUT/DELETE | `/api/users/:id` | `users:edit` / `users:delete`；`PUT` 可整表覆盖 `permissions` |
| POST | `/api/users/:id/unlock` | `users:edit`；清除失败计数与锁定，不动密码与会话 |
| GET | `/api/permissions/catalog` | `users:view`；模块/动作全集与角色默认值 |

### 基础档案

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/materials`、`/categories`、`/api/materials/:code`、`/next-code`、`/import-template` | `materials:view`（前两者另放宽给任一业务单据模块 `view`）；传 `pageSize` 时返回分页对象（上限 2000，`0` 表示全部） |
| POST/PUT/DELETE | `/api/materials`、`/api/materials/:code`、`/api/materials/:code/image` | `materials:create/edit/delete`；写价另需 `price:edit`；图片为 octet-stream + 魔数校验 |
| POST | `/api/materials/batch` | `materials:create`；单次上限 500 行，整批校验通过才写入 |
| GET | `/api/suppliers`、`/api/suppliers/options` | `suppliers:view`；`options` 另放宽给 `purchase/inbound/returns:view` |
| POST/PUT/DELETE | `/api/suppliers`、`/api/suppliers/:id`、`/api/suppliers/:id/enable` | `suppliers:create/edit/delete`；DELETE 为软停用，`enable` 需 `edit` |
| GET | `/api/params` | 登录 |
| POST/DELETE | `/api/params/:type`、`/api/params/:type/:id` | `settings:create/delete`；`type` 为 `categories`/`units`/`destinations` |
| PUT/POST | `/api/params/doc-no-rules`、`/api/params/docno/preview`、`/api/params/login-lock` | `settings:edit` / `settings:view`（预览）/ `settings:security`（锁定策略，页面按分钟、落库转秒） |

### 入库 / 出库 / 退货

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/inbound-docs`、`/next-no`、`/:docNo`、`/:docNo/correction-info` | `inbound:view`（退货单 `returns:view`） |
| GET | `/api/outbound-docs`、`/next-no`、`/:docNo/returnable`、`/correction-info` | `outbound:view`（退库单 `returns:view`） |
| POST | `/api/inbound-docs`、`/api/outbound-docs` | 普通单 `inbound:manage` / `outbound:manage`；退货类 `returns:manage` |
| PUT | `/api/inbound-docs/:docNo/lines`、`/api/outbound-docs/:docNo/lines` | 普通草稿 `manage`；更正草稿 `manage` 或 `correct`/`void` |
| POST | `.../:docNo/confirm` | 普通单 `post`；退货类 `returns:post` |
| POST | `.../:docNo/correction`、`.../:docNo/confirm-correction` | `correct` 或 `void`；确认更正按明细数选 `correct`（有行）/`void`（零行） |
| DELETE | `.../:docNo` | 普通单 `delete`；退货类 `returns:delete`；仅草稿 |
| GET | `/api/returns/docs`、`/docs/:docNo`、`/purchase/*`（origins / origin-lines / scope-lines）、`/misc/*`（origins / origin-lines） | `returns:view`；原单候选只含已过账且仍有可退量的单据 |

入库明细带 >0 价格时另受 `price:edit` 约束（`PRICE_EDIT_FORBIDDEN`）；退货单与退货更正草稿不接受提交单价，一律沿用原行价。

### 库存、查询与盘点

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/stock-summary`、`/api/ledger/:code`、`/api/dashboard`、`/api/cost-variance` | `query:view`（后两者 `dashboard:view`） |
| GET | `/api/query/docs`、`/query/search`、`/query/receivers`、`/query/receivers/:name`、`/api/analysis/stagnant`、`/analysis/abc`、`/analysis/turnover` | `query:view` |
| GET | `/api/stocktakes`、`/next-no`、`/candidates`、`/:no` | `stocktake:view` |
| POST | `/api/stocktakes`、`/:no/lines` | `stocktake:manage`（建单 / 追加行） |
| PUT/DELETE | `/:no/lines`、`/:no/lines/:id` | `stocktake:manage`（保存实盘 / 移除行） |
| POST | `/:no/confirm` | `stocktake:post`；零成本依据另需 `stocktake:no_basis` |
| POST | `/:no/lines/:id/correct` | `stocktake:correct`；已确认单的行级差异更正 |
| DELETE | `/api/stocktakes/:no` | `stocktake:delete`；仅草稿 |

### 采购

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/purchase/orders`、`/orders/next-no`、`/orders/:poNo` | `purchase:view` |
| POST | `/api/purchase/orders`、`/api/purchase/lines` | 草稿 `purchase:manage`；已确认单加行 `purchase:modify`；带价另需 `price:edit` |
| PUT | `/api/purchase/orders/:poNo`、`/api/purchase/lines/:id` | 草稿 `purchase:manage`；已确认 `purchase:modify`；不改 `status`，响应带 `price_sync` |
| POST | `/orders/:poNo/confirm` | `purchase:post` |
| DELETE | `/orders/:poNo`、`/api/purchase/lines/:id` | 删整单 `purchase:delete`（仅草稿）；删行按单状态 `manage`/`modify`，已到货行不可删 |
| GET | `/api/purchase/lines`、`/lines/:id/inbound`、`/lines/by-po/:poNo`、`/lines/by-contract/:contractNo`、`/inbound-sources`、`/inbound-scope-lines` | `purchase:view` |
| GET | `/api/purchase/contracts`、`/contracts/:contractNo` | `purchase:view` |
| POST/PUT/DELETE | `/api/purchase/contracts`、`/:contractNo` | `purchase:manage` / `manage` / `delete` |

### 运维与日志

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET/POST | `/api/settings/backup/download`、`/api/settings/backup/restore` | `settings:ops`；导出含库与图片的 `.zip`，恢复支持 `.zip` 与旧 `.db` |
| GET/PUT/POST | `/api/settings/backup/auto`、`/auto/run` | `settings:ops`；读取 / 保存自动备份设置、立即备份 |
| POST | `/api/settings/cost-variance/settle`、`/data/clear-business`、`/data/reset` | `settings:ops`；重置另需当前账号密码 |
| GET | `/api/audit-logs`、`/audit-logs/verify`、`/audit-logs/export` | `audit:view`；`verify` 校验哈希链并返回首个断点 |
| POST/DELETE | `/api/audit-logs/prune`、`/api/audit-logs` | `audit:delete` + `admin` + 确认短语；清理保留截止日之后并写链锚点，清空写入 `audit-evidence.log` |
| POST | `/api/client-errors` | 公开；只收类型 + 消息，4KB 上限 + IP 限流 |

### 平台管理（中央库，仅平台管理员）

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET/POST | `/api/projects` | `requirePlatformAdmin`；项目列表 / 创建项目（自动生成项目库模板） |
| PUT | `/api/projects/:id` | `requirePlatformAdmin`；改名、启用、停用、归档、恢复 |
| DELETE | `/api/projects/:id` | `requirePlatformAdmin`；彻底删除（需项目已停用 + 确认文本「DELETE PROJECT {code}」+ 系统至少保留一个项目） |
| GET | `/api/projects/:id/history` | `requirePlatformAdmin`；项目变更历史 |
| GET/POST/PUT/DELETE | `/api/projects/users`、`/api/projects/users/:id`、`/api/projects/users/:id/projects` | `requirePlatformAdmin`；平台用户管理、用户-项目分配 |
| GET/POST/DELETE | `/api/platform-logs`、`/platform-logs/prune`、`/platform-logs` | `requirePlatformAdmin`；平台日志查询 / 按日期清理 / 清空 |

## 7. 前端模块划分与共享组件

### 7.1 加载顺序（`public/index.html`）

| 文件 | 职责 |
| --- | --- |
| `00-icons.js` / `00-i18n.js` / `00-i18n-en.js` | SVG 图标集（`appIcon`）；中文词典与 `t()`；英文词典按需加载 |
| `01-core.js` | token/api/路由/权限判定/登录页（含项目选择）/侧边导航/弹窗与 Toast/语言与主题切换 |
| `02-ui-kit.js` | 表格、分页、批量条、列显隐、详情翻页、打印、校验、可搜索下拉、物料批量选择 |
| `03-dashboard.js` / `04-materials.js` | 首页看板；物料档案（批量新增 / CSV 导入 / 图片） |
| `05-inbound.js` / `06-outbound.js` | 入库单 / 出库单 |
| `07-stock.js` | 查询中心：库存查询、单据查询、领用人查询、库存分析 |
| `08-orders.js` | 基础资料：供应商档案、参数设置 |
| `09-admin.js` | 用户管理与权限矩阵、平台管理（项目列表、平台用户、用户分配、平台日志） |
| `10-purchase.js` | 采购管理：采购单、合同、采购明细 |
| `11-stocktake.js` / `12-audit.js` / `13-returns.js` | 盘点、系统日志、退货与退库 |
| `14-connection.js` | 断网横幅、会话心跳、被挤下线提示 |

所有脚本挂全局 `window.App`，页面按 hash 路由整页重渲染，不做组件级状态管理。

### 7.2 `02-ui-kit.js` 复用点

| 能力 | 入口 |
| --- | --- |
| 列表渲染 | `renderList(cfg)`（`serverPaged` 表示接口已分页/排序）、`getTableState` / `tableStates`（纯内存）、`sortTh` / `onSort`、`emptyRow` / `emptyState` / `skeleton` |
| 分页 | `PAGE_SIZES = [10,15,20,50,100,200,500]`（无「全部」）、`puPagerHtml`（`ns` 事件委托、`selId`、`hideEmpty`）、`pinPager`（超一屏才吸底）、`onPage` / `onPageSize` |
| 列显隐 | `visibleCols(key, cols)` + `mountColumnPicker` / `remountColumnPicker`；偏好存 `localStorage.wms_column_pref`，只记录被隐藏的 key；列定义 `[key, labelHtml, renderFn, align, visible?]` |
| 批量条 | `batchBarHtml` / `batchRender` / `batchPicks` / `batchPicksClear` / `batchFailHtml` |
| 详情卡翻页 / 打印导出 | `docNavHtml` / `docNavGo` / `initDocNav` / `docNavRows`（兼容 `tr.pu-row.sel` 与 `tr.q-row`）；`buildDocPrintHtml` / `docBodyHtml` / `docPrintCss`（打印样式内联）、CSV 导出带 UTF-8 BOM |
| 表单校验 | `validateForm`、`flagFieldError`、`flagBlock`、`setFieldError`、`clearLineErrors` / `showLineError`（行级错误定位到单元格） |
| 弹窗 | 同一时间只保留一个实例（`openModal` / `closeModal`），`confirmDialog(title, msg, onConfirm, onCancel, intent, opts)`，`toast(msg, type, opts)` |
| 下拉与选料 | `msOpen` / `msInput` / `msPick` 等可搜索下拉（输入即过滤、键盘选择、历史值与停用标记）；`openMaterialBatchPicker()` 走服务端分页候选（`inStock=1` 为「仅看有库存」）、勾选跨页保存、「全选」只作用当前页 |
| 关键字筛选 / 格式化 | `filterByKeywords(data, keywords, fields)` 与后端 `search.js` 规则一致；`fmtMoney` / `fmtDate` / `fmtDateTime` / `fmtDocDate`、`docEsc`、`qtyCell` / `qtyDirBadge`、`costBasisBadge`、`docStatusBadge` |

### 7.3 关键前端约定

- **后端分页契约**：不传 `pageSize` 返回全量裸数组（编辑页、弹层、候选下拉依赖此行为）；传了才返回 `{rows, items, total, summary, kpiCounts, page, page_size}`。物料列表上限 2000 且 `pageSize=0` 表示全部，其余模块上限 500。列表缓存只含当前页，跨模块定位需另取全量。
- **KPI 与合计**：`kpiScopeQuery(req.query)` 去掉关键字、日期与状态分段，因此切换分段时其余 chip 仍显示各自数量；`total`、翻页与 `summary` 按完整筛选统计。
- **列表滚动**：`thead th` 吸顶依赖 `.page-body` 作为滚动容器，列表外层不要再加内联 `overflow-x`，否则形成嵌套滚动、表头吸顶与分页吸底同时失效。
- **筛选按钮**：`.pu-filter-actions` 全局 `inline-flex`，「列」按钮与「清除筛选 / 紧凑」同尺寸；重置筛选统一为纯文字 `btn btn-outline btn-sm`。
- **会话草稿**：401/被挤下线前按 hash 把表单写入 `sessionStorage.wms_session_draft`（24 小时内有效），重新登录后回到原 hash 回填。
- **语言切换**：走「快照 → 渲染 → 恢复」，`captureViewState` / `restoreViewState` 与各模块的 `*View` 钩子配合；主题切换只改 `data-theme` 并 `repaintChartsTheme()`，不重渲染。
- **导航**：固定五个分组（概览、业务办理、查询分析、基础资料、系统管理），按 `view` 权限过滤（`renderSidebar`）。

## 8. 错误码约定

响应体统一为 `{ error, error_en, code, details? }`。英文界面优先展示 `error_en`，缺失时回落 `error`。新增业务码请在 `services/errors.js:ERROR_EN` 补英文。

### 认证、会话与权限

| 错误码 | 含义 |
| --- | --- |
| `SESSION_REQUIRED` / `SESSION_KICKED` | 会话已撤销或空闲过期（401，需重新登录）/ 账号已在其它终端登录（401） |
| `PASSWORD_CHANGE_REQUIRED` | 首次登录未改密，仅放行 me/session/logout/change-password |
| `PERM_FORBIDDEN` | 通用权限不足（中间件按模块 + 动作判定） |
| `PERM_PURCHASE_MODIFY` | 已确认采购单的编辑缺少 `purchase:modify` |
| `CORRECT_FORBIDDEN` / `VOID_FORBIDDEN` | 更正草稿有明细缺 `correct` / 零行作废缺 `void` |
| `PRICE_EDIT_FORBIDDEN` | 无 `price:edit` 却提交了价格/金额字段 |
| `NO_BASIS_FORBIDDEN` / `FORBIDDEN` | 零成本依据入账缺少 `no_basis` / 运维操作缺少 `settings:ops` |

### 单据状态与编号

| 错误码 | 含义 |
| --- | --- |
| `DOC_NOT_DRAFT` | 已过账/作废的单据不能改明细、确认或删除 |
| `DOC_STATE_CHANGED` | 单据已被其它请求处理，本次未生效，需刷新 |
| `DOC_NO_CONFLICT` / `API_NOT_FOUND` | 并发建单时单号刚被占用（409）/ 未匹配的 `/api` 路径（JSON 404） |
| `INVALID_DOC_NO` / `INVALID_TXN_TYPE` / `EMPTY_DRAFT` | 单号含非法字符 / 业务类型不合法 / 未填写内容而拒绝建空草稿 |
| `NO_LINES` / `NO_QTY_LINES` | 单据无明细 / 0 数量行剔除后无有效行 |
| `NOT_CORRECTION_DRAFT` / `USE_CORRECTION_CONFIRM` | 不是更正草稿 / 更正草稿必须走确认更正接口 |
| `CORRECTION_UNCHANGED` / `CORRECTION_DRAFT_EXISTS` | 没有改动无需更正 / 已有待确认的更正草稿 |
| `DOWNSTREAM_DOCS_EXIST` / `CONFIRM_MISMATCH` | 存在下游单据需先处理 / 破坏性操作的确认短语不正确 |

### 库存、成本与退货

| 错误码 | 含义 |
| --- | --- |
| `INSUFFICIENT_STOCK` / `NEGATIVE_STOCK` | 核算后库存为负或可用量不足（整笔回滚，`details` 带缺口）/ 盘点确认后库存为负 |
| `NO_COST_BASIS` | 物料从未有过正库存，按 0 成本入账需 `no_basis` 确认 |
| `DB_BUSY` | 并发写冲突（`SQLITE_BUSY`），本次未生效 |
| `ORIGIN_DOC_REQUIRED` / `ORIGIN_DOC_NOT_FOUND` / `ORIGIN_DOC_INVALID` / `ORIGIN_DOC_NOT_POSTED` | 未选择原单 / 原单不存在 / 类型不匹配 / 未过账或已作废 |
| `RETURN_QTY_EXCEEDED` / `RETURN_EXCEEDS_CORRECTED_QTY` | 超过原单剩余可退量 / 原单更正后已确认退库量超过新数量 |
| `RETURN_PRICE_MISMATCH` / `RETURN_HEADER_REQUIRED` | 退货单价未继承原入库行价格 / 无原单退库缺少去向、领用人、退库原因 |

### 物料、盘点与采购

| 错误码 | 含义 |
| --- | --- |
| `MATERIAL_DUPLICATE` | 类别+名称+规格+品牌重复（忽略大小写与首尾空格） |
| `MATERIAL_CODE_EXISTS` / `MATERIAL_NOT_FOUND` / `MATERIAL_IN_USE` / `MATERIAL_OPENING_LOCKED` | 编码已存在 / 物料不存在 / 被单据或流水引用不能删除 / 已过期初锁定 |
| `MATERIAL_CODE_CONFLICT_STOCKTAKE` | 改编码与同一盘点单已有明细冲突 |
| `MATERIAL_BATCH_EMPTY` / `MATERIAL_BATCH_TOO_LARGE` / `MATERIAL_BATCH_FAILED` | 批量新增空数据 / 超上限 / 整批写入失败 |
| `MATERIAL_FIELD_REQUIRED` / `MATERIAL_CATEGORY_INVALID` / `MATERIAL_UNIT_INVALID` | 必填项为空 / 类别或单位不在参数设置中 |
| `IMAGE_EMPTY` / `IMAGE_TOO_LARGE` / `IMAGE_TYPE_INVALID` | 图片为空 / 超 300KB / 非 JPEG、PNG、WebP |
| `STOCK_CHANGED` / `STOCKTAKE_STATE_CHANGED` | 盘点建单快照与当前账面不一致（需 `force=true`）/ 盘点单已被其它请求确认 |
| `NO_COUNT` / `COUNT_REQUIRED` / `DUPLICATE_MATERIAL` / `ST_NO_CONFLICT` | 未录实盘 / 未填更正后实盘 / 单内物料重复 / 盘点单号被占用 |
| `PO_NOT_DRAFT` / `PO_LAST_LINE` / `PO_QTY_BELOW_RECEIVED` / `OVER_RECEIPT` | 已确认单不可删 / 至少保留一行 / 数量低于已到货 / 到货超剩余量需显式确认 |
| `PO_LINE_CODE_LOCKED` / `PO_LINE_PO_LOCKED` | 已到货明细不能改物料 / 不能移到别的采购单 |

### 备份与恢复

| 错误码 | 含义 |
| --- | --- |
| `INVALID_BACKUP` | 不是有效 SQLite 库或不是本系统备份 |
| `BACKUP_SCHEMA_MISMATCH` | 表/列结构或列类型与当前版本不一致 |
| `BACKUP_IMAGES_NOT_INCLUDED` / `BACKUP_IMAGE_MISSING` | `.db` 备份未附图片目录 / 包内缺图片 |
| `BACKUP_TOO_LARGE` / `BACKUP_UPLOAD_FAILED` / `RESTORE_FAILED` / `AUTO_BACKUP_FAILED` | 上传超限 / 接收失败 / 导入失败（已回滚）/ 自动备份失败 |
| `PASSWORD_REQUIRED` / `PASSWORD_MISMATCH` | 重置未提供当前密码 / 密码不正确 |

## 9. 开发约定

- 库存数量与金额只能由 `services/costing.js` 写 `stock_ledger` / `stock_balance`；其他模块不得直接改余额。
- 涉及已有库存与单据状态的写操作放进 `tx.immediate()`，状态守卫与校验一并入事务；错误统一走 `services/errors.js`，不把 SQLite 原文抛给前端。
- 物料期初只能经物料保存接口修改，并与档案同事务调用 `syncOpeningLedger()`；已有非期初流水后期初字段锁定。
- 路由只做参数校验、权限校验与事务编排，跨模块计算放 `services/`。
- 新增接口必须显式加 `requirePerm` 或 `createDocPermissions` 的对应中间件；返回金额的接口必须考虑 `req.canViewPrice`，写价接口加 `requirePriceEdit`。
- 新增权限动作时同步更新 `MODULE_ACTIONS` 与 `ROLE_PERMISSIONS`，并在 `00-i18n.js` 补中英文案：通用动作用 `perm_<action>`，语义随模块变化的用 `perm_<module>_<action>`。
- 新增关键字筛选复用 `server/utils/search.js`（`kwClause` / `kwClauseExpr` 带 `escape: true`，已加载集合用 `matchKeywords`），前端只走 `filterByKeywords`；新增列表分页复用 `server/utils/doc-list.js`，排序键与前端 `sortTh` 的 key 对齐。
- 新增单据类型时同步更新 `services/docno.js` 的 `TYPES` / 默认前缀与参数设置的编号规则校验。
- 数据库结构变更直接改建表语句，不写兼容迁移（审计补列是唯一例外）；`init-db.js` 被 require 时不得有副作用，直接执行且库已存在时拒绝，只有 `--force` 才备份后重建。
- 行级校验错误必须返回可定位的 `line_id` / `code`，前端用 `flagFieldError` 标注到具体单元格。
- 图片相关运维路径（恢复、全清）必须同时处理 `uploads/materials/`；备份默认打包图片。
- 中英文案成对维护：`00-i18n.js`（中文）与 `00-i18n-en.js`（英文）新增 key 必须两边同时补，`npm run smoke` 与 `npm run check:dead` 会校验成对与零引用。
- 提交前跑 `npm run check`；改动前端交互或布局时跑 `npm run smoke`、必要时 `npm run test:e2e`。
- 部署统一走 `tools/deploy.sh`，不要手工 `scp` + `tar`：脚本在远端维护 `/home/woo/.deploy-manifest`，先删「旧清单有、新包没有」的文件再解压，范围不含 `.env` / `backups/` / `uploads/` / 数据库；确认删除数量前可先 `DRY_RUN=1` 预览。
- 应急工具：`tools/unlock-user.js [账号|--all]` 解除登录锁定，`tools/pxscan.js` 对截图做像素测量，`tools/check-syntax.js` / `check-unused.js` 供提交前自检。

## 相关文档

- [业务说明](./business.md)：权限模型、各模块流程、单据状态机、作废与更正重开
- [成本核算规则](./costing.md)：定点数值、移动加权平均、成本依据、负库存与成本差异
- [安全设计](./security.md)：鉴权、价格脱敏、登录保护、审计哈希链
- [部署与运维](./deployment.md)：线上环境、运行模式、源码保护、回滚步骤
- [界面规范](./ui.md)：布局、组件与交互约定
- [项目说明](../README.md)：安装、首次启动与日常使用
