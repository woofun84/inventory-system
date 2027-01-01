# 安全设计

> **读者**：维护者、安全审计人员、二次开发者。  
> **内容范围**：权限模型、价格脱敏、会话与登录保护、审计哈希链、其他安全加固措施。  
> **原则**：默认拒绝、后端为准、破坏性操作留痕。前端按钮与菜单显隐只是体验，不构成安全边界。

权限判定、价格脱敏、会话管理、登录锁定、审计日志等安全机制的完整实现说明。新增接口或修改鉴权逻辑时必须参考本文。

## 设计取向

默认拒绝、后端为准、破坏性操作留痕。前端按钮与菜单的显隐只是体验，**不构成安全边界**；所有判定都在服务端完成。

## 权限模型

### 角色

默认值定义在 `server/permissions.js:ROLE_PERMISSIONS`，只在建号、改角色与首次初始化时落库。

| 角色 | 定位 | 默认权限 |
| --- | --- | --- |
| `admin` | 管理员 | 恒定全部权限（`['*']`），不读授权表 |
| `manager` | 主管 | 业务全权：入库/出库/退货退库/物料/采购/供应商/参数/盘点/价格/审计查看，不含用户管理、运维与安全策略 |
| `operator` | 操作员 | 入出库与退货退库可建档、编辑草稿、过账、查看；不能删除整单、更正、作废；物料与供应商只读；盘点只能建单与录实盘 |
| `viewer` | 只读 | 各模块仅 `view` |

### 授权存储

- `user_permissions` 存每个用户的**最终**授权集合（整表覆盖写入），`user_perm_state` 标记已初始化；未初始化的用户读角色默认值但不写库，已初始化且集合为空 = 管理员取消了全部权限，不会被默认值填回。
- 读授权按用户缓存（5 秒 TTL），写授权后立即失效；管理员在页面按用户勾选模块与动作，未知模块/动作在写入前被收敛丢弃。

### 模块与动作

| 模块 | 动作 |
| --- | --- |
| `inbound` / `outbound` / `returns` | `view` `manage` `delete` `correct` `void` `post` |
| `stocktake` | `view` `manage` `delete` `correct` `post` |
| `purchase` | `view` `manage` `delete` `modify` `post` |
| `materials` / `suppliers` / `users` | `view` `create` `edit` `delete` |
| `price` | `view` `edit`（相互独立） |
| `settings` | `view` `create` `edit` `delete` `ops` `security` |
| `audit` | `view` `delete` |

动作语义：`manage` = 建档与编辑草稿（不含整单删除）；`delete` = 只删草稿整单；`correct` = 发起并确认更正；`void` = 零行确认的整单作废，可单独授予；`post` = 草稿首次过账；`modify` = 修改**已确认**采购单，保存后仍为已确认。

### 特殊动作

以下动作默认只给 `admin`，可在用户管理里单独委派：

| 动作 | 含义 | 缺省后的效果 |
| --- | --- | --- |
| `returns:no_origin` | 无原单退货 | 只能从原单发起退货 |
| `outbound:no_basis` / `stocktake:no_basis` | 按 0 成本入账（`NO_BASIS`） | 无成本依据时无法过账 |
| `settings:ops` | 运维：备份、恢复、清库、重置、成本差异结转 | 看不到运维入口 |
| `settings:security` | 登录保护策略（阈值与阶梯） | 改不了登录保护，避免把全站锁死 |
| `audit:delete` | 清空或按日期清理全部审计日志 | 日志只增不删 |

### 校验位置

- `requireAuth`（`server/middleware/auth.js`）校验令牌与会话，解析出 `req.grants`、`req.canViewPrice`、`req.canEditPrice`；`requirePerm(module, action)` 与 `hasGrant` 是唯一的权限判定入口。
- 单据类另有 `server/middleware/doc-permission.js`：按库里的 `txn_type` 动态选模块（采购退货、零星退货、领料退库 → `returns`），避免入库/出库权限越界；更正草稿按 `correct` 或 `void` 放行，更正确认时「有明细 = `correct`、零行 = `void`」。
- 退货与退库是独立模块：读写只校验 `returns`，不叠加 `inbound` / `outbound`；前端 `App.can(module, action)` 只控制显隐。

## 多租户隔离

系统为多租户架构，中央库与项目业务库分离：

- **双库分离**：中央库 `data/control.db` 存放项目列表、平台用户、用户-项目关系与平台日志；每个项目拥有独立业务库 `data/projects/{code}/inventory.db`，存放该项目的全部业务数据。
- **请求级上下文**：`middleware/auth.js` 从 JWT 解析 `project_id`，通过 AsyncLocalStorage 挂载到当前请求；业务代码统一通过 `project-db.js` 代理获取当前项目库连接，不使用全局 db 实例，避免并发请求串库。
- **路径安全**：前端禁止提交数据库路径，服务端仅从 JWT 解析 `project_id` 并经 `project-paths.js` 生成项目库路径，禁止路径穿越。
- **平台权限与业务权限分离**：平台管理权限（项目增删、平台用户分配）由中央库 `control_users.is_platform_admin` 控制，与项目内业务权限（`user_permissions`）互不影响。平台管理路由统一过 `requirePlatformAdmin` 中间件，服务层独立强制校验，不依赖路由层。
- **项目停用优先于物理删除**：归档操作仅移动项目库到 `data/archive/{code}/`；彻底删除仅允许平台管理员操作，需输入确认文本「DELETE PROJECT {project_code}」，且项目必须处于已停用状态；系统必须保留至少一个项目。
- **无项目上下文的认证失败**：审计写入中央库 `platform_logs`，不写入项目业务库审计表。
- **权限收缩即撤销会话**：用户权限发生收缩（无论是否伴随角色降级）时，立即撤销该用户所有现有会话，强制重新登录，避免旧 token 在多实例部署场景下继续持有旧权限。
- **自降级自锁防护**：用户管理接口增加后端兜底拦截——当前登录管理员将自己从 admin 降级为非 admin 时直接拒绝（400），防止项目内无可用管理员。

## 价格脱敏

价格权限拆成两项，各自独立，`admin` 恒为真（`server/permissions.js:priceGranted()`）：

| 动作 | 效果 |
| --- | --- |
| `price:view` | 能看金额 / 单价 / 成本 |
| `price:edit` | 能填、改价格类字段（期初单价、入库单价、采购单价等） |

- **无 `price:view` 时由服务端删键**（`services/price-mask.js:maskRows` 与各路由的显式 `delete`）：物料 `opening_price`、入库单 `total_amount`、采购 `order_price` / `order_amount` / `received_amount`、退货来源行 `price`、出库行 `cost_price`、流水 `price` / `amount` / `balance_amount` / `balance_avg`、库存汇总 `opening_price` / `avg_price` / `stock_value`、成本差异 `unit_cost` / `avg_cost` / `amount`，以及审计 `detail` 里的价格类键。
- 价格类排序键同样失效：无查看权时 `sortKey` 回落默认顺序，避免用排序旁路推断金额。
- **无 `price:edit` 却提交价格字段 → 403 `PRICE_EDIT_FORBIDDEN`**：`requirePriceEdit` 递归扫描请求体，命中 `PRICE_WRITE_KEYS` 且数值非 0 即拒绝（0 与空视为未填）；只有 `view` 的用户能看不能改，只有 `edit` 的用户能改但看不到（前端不渲染价格输入）。
- 无查看权时保存草稿，单价由服务端推导（继承退货来源行 → 采购明细价 → 原行价 → 物料期初价），不会被前端提交的 0 覆盖。

## 会话与登录态

- JWT（`JWT_SECRET` 签名，`expiresIn: 7d`）载荷含 `id`、`username`、`role`、`sid`、`project_id`；`JWT_SECRET` 不足 32 字符时服务直接拒绝启动。
- `token` / `user` 只写 `sessionStorage`（刷新保持登录，关闭标签页即失效）；终端标识存浏览器 `localStorage`（同一浏览器多标签共享）。会话表 `user_sessions` 每账号一行，记录 `sid`、`terminal`、`login_at`、`last_seen`、`ip`、`user_agent`。

### 单终端登录与挤下线

- 同终端再次登录沿用原 `sid`，不互相踢；来自其它终端的登录覆盖 `sid`，旧终端再请求返回 401 `SESSION_KICKED`；会话行缺失或 `sid` 为空返回 401 `SESSION_REQUIRED`。
- 心跳 `GET /api/auth/session` 刷新 `last_seen`（60 秒内的重复心跳不写库）；主动退出只撤销当前 `sid`，不会误删新会话。

### 空闲机制（两层，互不矛盾）

| 机制 | 触发 | 作用 | 取值 |
| --- | --- | --- | --- |
| 界面空闲锁屏 | 页面 5 分钟无鼠标 / 键盘 / 滚动 | 防本机无人值守被他人操作 | 固定 5 分钟，退出前保留表单草稿 |
| 会话空闲过期 | 心跳停止超过阈值 | 防旧令牌长期有效 | `SESSION_IDLE_HOURS`，限 1-720，默认 12 小时 |

### 改密与强制改密

- `POST /api/auth/change-password`：校验原密码，新密码至少 6 位；改密后清 `must_change_pwd`、轮换 `sid`（其它终端旧令牌立即失效），并返回新 `token` 续上当前终端。
- `must_change_pwd = 1` 的用户（初始管理员、被管理员重置密码的账号）由**服务端**拦截：只放行 `/api/auth/me`、`/api/auth/session`、`/api/auth/logout`、`/api/auth/change-password`，其余一律 403 `PASSWORD_CHANGE_REQUIRED`，无法靠绕过前端弹窗继续用系统。
- 管理员重置他人密码：置 `must_change_pwd=1`、撤销该用户全部会话、解除登录锁定；重置自己视为本人改密，不强制、不撤销会话。停用账号撤销其全部会话；删除用户撤销会话并清理授权缓存。

## 登录失败锁定

实现集中在 `server/services/login-guard.js`，默认值在 `server/config.js:LOGIN_LOCK_DEFAULTS`，可在「参数设置 → 登录保护」覆盖（需 `settings:security`），策略存 `params.login_lock_policy`，非法项逐项回落默认值。

| 连续失败 | 锁定时长 | 用户看到 |
| --- | --- | --- |
| 1 / 2 | 不锁 | 用户名或密码错误，并提示还可尝试次数 |
| 3 | 60 秒 | 密码错误，账号已锁定 1 分钟 |
| 4 | 5 分钟 | 同上 |
| 5 | 15 分钟 | 同上 |
| 6 | 1 小时 | 同上 |
| ≥ 7 | 24 小时（封顶） | 之后每次失败仍锁 24 小时 |

关键规则：

- 锁定检查**早于** bcrypt 比较，锁定期内不跑哈希；锁定期内的请求只拒绝、不累加计数，否则攻击者能把 1 分钟锁刷成永久锁。
- 用户名一律 `trim + 小写` 归并身份（`normUser`），`Admin` 与 `admin` 共用一份计数；唯一索引 `ux_users_username_nocase` 兜底。
- 登录成功清零；距最后一次失败超过 `resetHours`（默认 24 小时）且未锁定，计数从 1 重新开始；启动时清理 7 天前且未锁定的残留计数。
- IP 层限流为辅（内存计数，默认 10 分钟 20 次，重启清零），挡「换着用户名扫描」；账号锁按用户名生效，换 IP 绕不过。时间运算一律交给 SQLite（`datetime('now')` / `julianday`），不在 Node 里算。
- 锁定响应返回 429 + `Retry-After` 与 `retryAfter`；账号不存在与密码错误统一提示「用户名或密码错误」，密码错误时额外返回 `attemptsLeft`（可用性优先，接受账号存在性可被反推）。管理员解锁走 `POST /api/users/:id/unlock`（`users:edit`），清空计数与锁定时间，不动密码与会话。

## 审计日志

### 采集范围

- `/api` 下的写操作（POST / PUT / PATCH / DELETE）统一埋点（`server/middleware/audit.js`），记录操作者、模块、动作、对象、方法、路径、IP、HTTP 状态与请求摘要；例外由路由精确记录并跳过通用埋点：`/api/settings/*`、清空日志、退出登录、物料批量新增、更正确认（`confirm-correction`）以及设置了 `skipGenericAudit` 的接口。
- 登录成功/失败/锁定、改密、解锁、用户与权限变更、按 0 成本入账、清库、成本差异结转等单独写结构化审计；5xx 与进程级未捕获异常写 `error` / `fatal`，前端崩溃上报写 `client-error`。

### 防篡改：哈希链

- 每行 `hash = sha256(prev_hash + 分隔符 + 关键字段规范化串)`，字段顺序固定（`server/services/audit-hash.js:HASH_FIELDS`）；任一字段被改写或中间行被删除，该行及其后所有行校验都会失败。
- `verifyChain()` 用逐行迭代定位**第一个断点**，接口为 `GET /api/audit-logs/verify`（`audit:view`）；升级前 `hash` 为空的记录按「链前遗留」跳过，但参与 `prev_hash` 衔接判断。

### 清理、清空与导出

- 清空全部：`DELETE /api/audit-logs`，需 `audit:delete` + `admin` 角色 + 确认短语「清空日志」；事务内先把链尾与条数写进数据目录下只追加的 `audit-evidence.log`，再删除，最后补写一条本次操作记录。
- 按日期清理：`POST /api/audit-logs/prune`，需 `audit:delete` + `admin` + 短语「清理日志」；删除前把被删最后一条 `hash` 存为锚点（`params.audit_chain_anchor`），剩余日志仍可校验。
- 恢复、清库、重置等破坏性运维动作在清理敏感表之前写独立留痕；CSV 导出最多 5000 条，`= + - @` 开头的文本前加单引号，防公式注入。

### 脱敏与客户端上报

- 写入：请求摘要中键名含 `pass` / `pwd` / `secret` / `token` 的值置 `***`；`server/services/logdetail.js:packDetail()` 再按值打码 `password=xxx`、`Bearer xxx`、`token: xxx` 等模式，超长文本截断 400 字。
- 读取：无 `price:view` 的查看者，`detail` / `detail_json` 里的价格类键（`price` / `amount` / `cost` / `stock_value` / `receive_rate`）打码，避免从日志把脱敏掉的价格读回来。
- 客户端异常上报 `POST /api/client-errors` 免鉴权（前端崩溃时可能尚未登录），只收 `type`（≤40 字）与 `message`（≤300 字），不碰业务数据；请求体限 4KB，同 IP 每分钟最多 20 条，限流表有 2000 个键的上限。

## 其它加固

- 安全响应头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: same-origin`、CSP（`default-src 'self'`、`object-src 'none'`、`frame-ancestors 'self'`，因前端存在内联脚本与样式而保留 `'unsafe-inline'`）。
- 请求体上限 1MB；JSON 解析失败返回 400，超限返回 413。密码用 `bcryptjs`（cost 10）。
- 用户名只允许字母、数字、下划线、点、`@`、连字符，长度 1-32；姓名只允许中英文、数字、空格与常见分隔符，≤32；两者都拒绝 HTML 元字符。
- 单号校验：自定义单号长度 ≤64，禁止 `<`、`>`、双引号、单引号、反引号、`&`、反斜杠与控制符（`docno.isValidCustomDocNo`）；单号前缀只允许大写字母与数字、长度 1-8 且各单据互不重复，序号位数 1-8。
- 错误信息不回显数据库原文：驱动异常统一转中文提示（如参数保存、盘点保存返回固定文案），唯一约束转 409，`SQLITE_BUSY` 转 409 `DB_BUSY`；全局兜底返回固定「服务器内部错误」；未匹配的 `/api` 请求返回 JSON 404 而不是 SPA 页面。`busy_timeout = 5000` 毫秒。
- 客户端 IP 统一走 `server/utils/client-ip.js:clientIp()`：只有直连来自回环地址（反向代理）时才采信 `CF-Connecting-IP` / `X-Forwarded-For`，其余一律用 socket 地址，防止伪造 IP 污染审计。
- 物料图片只暴露显式路由：文件名必须匹配 `^\d+\.(jpg|png|webp)$`，拒绝跨站 `Sec-Fetch-Site` 与不同来源的 `Referer`，并只允许私有缓存；`USE_SOURCEMAP=0` 时 `/dist/*.map` 一律 404，避免对外暴露前端源码。
- 运维接口统一要求 `settings:ops`：备份下载、恢复、自动备份、成本差异结转、只清业务数据、全部重置；恢复与清库还需确认短语（「恢复」/「清空」/「全部清空」），危险操作前自动打包备份并写独立留痕；恢复前校验备份结构与当前版本一致，不一致直接拒绝。
- 账号保护：不能删除当前登录账号；系统至少保留一个启用的管理员，最后一个管理员不能被降级、停用或删除。

## 相关文档

- [成本核算规则](costing.md)：定点数值、移动加权平均、成本差异与重算
- [业务说明](business.md)：各模块流程、单据状态机、作废与更正重开
- [开发文档](development.md)：目录结构、数据库表、服务层与接口一览
- [部署与运维](deployment.md)：运行模式、备份恢复与运维操作
- [界面规范](ui.md)：页面结构、交互与展示约定
- [项目说明](../README.md)
