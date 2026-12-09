# 安全设计

本文说明系统的四道防线：**权限模型、价格脱敏、会话与登录保护、审计日志**。业务规则见 [业务说明](business.md)，实现结构见 [开发文档](development.md)。

> 设计取向：默认拒绝、后端为准、破坏性操作留痕。前端按钮显隐只是体验，**不构成安全边界**。

## 1. 权限模型

### 1.1 角色

| 角色 | 定位 | 权限范围 |
| --- | --- | --- |
| `admin` | 管理员 | 恒定全部权限，不读授权表 |
| `manager` | 主管 | 业务全权，不含用户管理与日志清空 |
| `operator` | 操作员 | 可建档、编辑草稿、过账、查看；不能删除整单、更正、作废、修改已确认单 |
| `viewer` | 只读 | 全部模块仅 `view` |

### 1.2 授权以数据库为准

- `user_permissions` 存每个用户的**最终**授权集合，`user_perm_state` 标记是否已初始化。
- `server/permissions.js` 的 `ROLE_PERMISSIONS` 只在**建号或改角色时**提供默认值，不做存量回填。
- `admin` 恒定全权（`ROLE_PERMISSIONS.admin = ['*']`），避免误操作锁死唯一管理员。

### 1.3 权限粒度：模块 + 动作

| 模块 | 动作 |
| --- | --- |
| `inbound` / `outbound` / `returns` | `view` `manage` `delete` `correct` `void` `post` |
| `stocktake` | `view` `manage` `delete` `correct` `post`（无整单作废） |
| `purchase` | `view` `manage` `delete` `modify` `post`（无更正、作废） |
| `materials` / `suppliers` / `users` | `view` `create` `edit` `delete` |
| `settings` | `view` `create` `edit` `delete` `ops` `security` |
| `price` | `view` `edit`（两者独立） |
| `audit` | `view` `delete` |

动作语义：

- `manage` —— 建档 / 编辑草稿：建单、改单头、明细增行 / 改行 / 删行（不含整单删除）。
- `delete` —— 只删整张**草稿**单；明细行删除归 `manage`。
- `correct` —— 更正整条链路：发起更正、编辑更正草稿、确认更正生效。
- `void` —— 零行确认的整单作废，可单独授予，不要求 `correct`。
- `post` —— 草稿首次确认过账；已确认后的动作不走此位。
- `modify` —— 修改**已确认**采购单，保存后仍为已确认，不退回草稿。

### 1.4 特殊动作

这些动作默认只给 `admin`，管理员可在用户管理里单独委派：

| 动作 | 含义 | 缺省时的后果 |
| --- | --- | --- |
| `returns:no_origin` | 无原单退货 | 只能从原单发起退货 |
| `outbound:no_basis` / `stocktake:no_basis` | 零成本依据确认 | 无成本依据的物料无法过账 |
| `settings:ops` | 运维：备份 / 恢复 / 清库 / 重置 / 成本结转 | 看不到运维入口 |
| `settings:security` | 安全策略：登录失败锁定的阈值与阶梯 | 改不了登录保护，避免把全站锁死 |
| `audit:delete` | 清空全部审计日志 | 日志只增不删 |

### 1.5 校验位置

- 后端：`requirePerm(module, action)` 读 `req.grants`；单据类另有 `server/middleware/doc-permission.js`，按库里的 `txn_type` 动态选模块（采购退货 / 零星退货 / 领料退库 → `returns`），避免入库 / 出库权限越界。
- 前端：`App.can(module, action)` 控制菜单与按钮显隐，**仅为体验**。

### 1.6 退货与退库是独立模块

采购退货、零星退货、领料退库的读写**只校验 `returns`**，不叠加 `inbound` / `outbound`；入库 / 出库权限只管各自的普通单据。前后端都按单据 `txn_type` 自动切换权限模块。

## 2. 价格脱敏

价格权限拆成两项，各自独立：

| 动作 | 效果 |
| --- | --- |
| `price:view` | 能看金额 / 单价 / 成本 |
| `price:edit` | 能填 / 改价格类字段（期初单价、入库单价、采购单价等） |

- 判定在 `server/permissions.js:priceGranted()`，`admin` 恒为真，其余用户查授权表。
- 鉴权中间件把结果挂到 `req.canViewPrice` / `req.canEditPrice`。
- **无查看权的接口在服务端删除**金额、单价、成本等键（`services/price-mask.js`），不是只靠前端隐藏。
- 无编辑权却提交价格字段返回 `PRICE_EDIT_FORBIDDEN`。
- 只有 `view` 的用户能看不能改；只有 `edit` 的用户能改但看不到（前端不渲染价格输入框）。

## 3. 会话与登录态

### 3.1 单终端登录

- `user_sessions` 每用户一行，JWT 带 `sid`。
- 后登录的终端覆盖 `sid`，旧终端再请求返回 `401 SESSION_KICKED`。
- 终端标识存浏览器 `localStorage`，同一浏览器的多个标签页视为同一终端，不会互踢。

### 3.2 登录态存储

- `token` / `user` 只写 `sessionStorage`：刷新保持登录，关闭窗口 / 标签页即失效。
- 启动时清理旧版本遗留在 `localStorage` 的登录态。

### 3.3 两层空闲机制（互不矛盾）

| 机制 | 触发 | 作用 | 值 |
| --- | --- | --- | --- |
| 界面空闲锁屏 | 页面 5 分钟无鼠标 / 键盘 | 防本机无人值守被他人操作 | 固定 5 分钟，超时前保留表单草稿 |
| 会话空闲过期 | 心跳停止超过阈值 | 防旧令牌长期有效 | `SESSION_IDLE_HOURS`，默认 12 小时 |

前者先于后者触发，是两道不同防线，不是同一个超时值。

## 4. 登录失败锁定

实现集中在 `server/services/login-guard.js`，默认值在 `server/config.js:LOGIN_LOCK_DEFAULTS`，可在「参数设置 → 登录保护」覆盖（需 `settings:security`）。

### 4.1 默认阶梯

连续失败达到阈值后开始锁定，之后每多错一次进一档：

| 连续失败次数 | 锁定时长 | 用户看到 |
| --- | --- | --- |
| 1 / 2 | 不锁 | 密码错误，还可尝试 N 次 |
| 3 | 1 分钟 | 请 60 秒后重试 |
| 4 | 5 分钟 | … |
| 5 | 15 分钟 | … |
| 6 | 1 小时 | … |
| ≥ 7 | 24 小时（封顶） | 之后每次失败仍锁 24 小时 |

设计理由：首档只锁 1 分钟，手滑连错三次代价可接受，同时把暴力破解从「每秒几十次」降到「每分钟 1 次」；封顶 24 小时而非永久，保留威慑又不会因一次误操作废掉账号。

### 4.2 关键规则

- **锁定期内的请求只拒绝、不累加计数** —— 否则攻击者可把 1 分钟锁刷成永久锁，这是账号锁定类方案最常见的自伤点。
- **用户名一律 `trim + 小写` 归并身份**（`normUser()`）：库里保留原始大小写用于显示，但 `Admin` / `admin` 视为同一账号，否则计数各记一半、锁也锁不住。唯一索引 `ux_users_username_nocase` 兜底。
- 登录成功清零；距最后一次失败超过 `resetHours`（默认 24 小时）且未锁定，计数自然归零。
- **IP 限流为辅**：同一 IP 在 10 分钟窗口内失败达 20 次即拒绝，用来挡「换着用户名扫描」；NAT 后多人共享 IP 时不会误伤到锁账号的程度。
- 时间运算一律交给 SQLite（`datetime('now')` / `julianday`），不在 Node 里算，避免宿主时区与库内时间口径错位。

### 4.3 提示粒度

显示剩余次数 + 倒计时（可用性优先），接受「账号是否存在」可被反推的风险。

## 5. 审计日志

### 5.1 采集范围

`/api` 下的写操作全部埋点（登录、新增、修改、删除、确认、作废、冲销），由 `server/middleware/audit.js` 统一记录。运行期异常另记 `error` / `fatal` 级。

### 5.2 防篡改：哈希链

- 每行 `hash = sha256(prev_hash + 分隔符 + 关键字段规范化串)`，字段顺序固定（`server/services/audit-hash.js:HASH_FIELDS`）。
- 任何字段被改写都会导致该行及其后所有行校验失败。
- `verifyChain()` + `GET /api/audit-logs/verify` 能定位**第一个断点**。
- 存量库升级前写入的记录 `hash` 为空，校验时视为「链前遗留」，跳过不报错。

### 5.3 清空是破坏性操作

需同时满足三个条件：`audit:delete` 权限 + `admin` 角色 + 输入确认短语「清空日志」。

清空前把**链尾与条数**写入数据目录下只追加的 `audit-evidence.log`（独立于数据库，删库也还在）。清库 / 恢复前同样留痕。

### 5.4 脱敏

`server/services/logdetail.js:packDetail()` 对明细做值级脱敏：`password` / `Bearer` / `token` 一律替换为 `***`，超长值截断 400 字。避免日志本身成为凭据泄露源。

### 5.5 客户端异常上报

`POST /api/client-errors` 免鉴权（前端崩溃时可能还没登录），但只收类型 + 消息，不碰业务数据；10% 采样 + 按 IP 限流 20 次/分钟，且请求体限制 4KB。

### 5.6 IP 取值

统一走 `server/utils/client-ip.js:clientIp(req)`：仅当请求来自回环地址的反向代理时才采信 `X-Forwarded-For` / `CF-Connecting-IP`，否则用 socket 地址。**禁止手写 `x-forwarded-for` 或 `req.ip`**，否则客户端可伪造 IP 污染审计。

## 6. 其它

- 密码哈希 `bcryptjs`；`JWT_SECRET` 长度不足 32 字符时服务拒绝启动。
- 首次创建的管理员带 `must_change_pwd = 1`，首次登录强制改密。
- 登录页语言 / 主题存 `localStorage.lang` / `theme`，与主应用双向共享，不含任何凭据。
