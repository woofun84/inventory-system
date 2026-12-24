# 当前项目展示与日志功能工作记录

## 已完成

- 在侧边栏用户信息区域加入当前项目名称，补充中英文文案。
- 前端初始化时优先使用接口返回的项目，缺失时读取当前标签页保存的项目。
- 在中央库新增 `project_change_history` 表，记录项目创建、改名、启用、停用、归档和恢复。
- 新增 `server/services/project-history.js`，提供记录和查询方法。
- 在项目管理页增加“项目变更记录”入口，并改为独立展示页面。
- 增加项目变更记录列表接口及中英文操作名称。
- 平台登录事件已接入：登录成功后在签发会话前写入中央库 `project_change_history`（`action=login`，说明=用户名），按项目归属（`server/routes/auth.js`）。
- 用户项目分配事件已接入：覆盖式分配前后做 diff，新增分配记 `user-assigned`、移除记 `user-unassigned`，说明=用户名（`server/routes/projects.js`）。
- 变更记录列表补「说明」列，展示 description（登录用户名/分配用户名）；新增 `proj_history_login` / `proj_history_user_assigned` / `proj_history_user_unassigned` / `proj_history_detail` 中英文案。
- 修复审计日志 prepared statement 跨项目串库 bug：原全局缓存的 statement 绑定在首个项目库连接上，多租户切换项目后写入落错库；改为按 `db.name`（项目库文件路径）隔离缓存（`server/services/audit.js`）。
- 项目变更记录页面升级为服务端筛选 + 分页：
  - 后端 `project-history` 服务支持 `project_id` / `keyword` 筛选与 `page` / `pageSize` 分页，返回 `listResponse` 结构；不传 pageSize 时兼容老裸数组模式。
  - 前端变更记录页加「全部项目」下拉、关键字搜索框、重置按钮、分页条，输入防抖 200ms，翻页/每页条数切换走全站统一 `_tableRenderers` 回调。
- 平台统一日志（`platform_logs`）已实现：
  - 中央库新增 `platform_logs` 表（actor/category/action/target/description/created_at），独立于项目业务 audit_logs 与项目变更历史。
  - 新增 `server/services/platform-log.js`，提供 record + list（支持 category/keyword 筛选与 page/pageSize 分页）。
  - 已接入关键平台操作写日志：登录（auth.js）、项目创建/改名/启停/归档/恢复（projects.js）、用户创建/删除/项目分配（users.js + projects.js）。
  - 新增 `/api/platform-log` 路由（requirePlatformAdmin）。
  - 前端在项目管理页工具栏加「平台日志」入口，平台日志页面含类别下拉（全部/项目/用户/登录/设置）、关键字搜索、重置按钮、分页条，操作名复用已有 i18n key。
- 管理类业务活动自动镜像到平台统一日志：审计中间件对 materials / suppliers / settings（参数）三类模块的成功写操作（2xx/3xx）自动镜像到 `platform_logs`，单据流水类模块（inbound/outbound/purchase/returns/stocktake）不镜像以避免噪音；4xx/5xx 失败不镜像。users 类操作已由路由显式记录，不在中间件镜像避免重复。

## 已执行的检查

- 已对相关 JavaScript 文件执行语法检查（80 文件全部通过）。
- 已核对项目变更记录按钮的事件分发方式。
- 已用临时库副本 + 临时端口（4123/4125）实测验证（不影响真实库与 4000 端口服务）：
  - 登录事件正确写入中央库 `project_change_history` 与 `platform_logs`，按项目归属。
  - 分配 diff 正确记录 `user-assigned` / `user-unassigned`。
  - `/api/project-history` 与 `/api/platform-log` 接口返回正确行。
  - 两项目业务审计日志严格隔离：demo 只见 admin 的日志、proj-b 只见 bob 的日志，互不串库。
  - 变更记录接口分页精确（造 22 条测试数据后 page1 返回 10 条、page3 返回 2 条），项目筛选、关键字搜索、老裸数组兼容模式均验证通过。
  - 平台日志接口：登录/项目创建/用户创建三类事件正确写入；category=login 筛选、keyword=carol 搜索均命中正确行。
- 已通过浏览器实测验证（登录 admin/默认项目）：
  - 侧边栏用户区显示「当前项目：默认项目」。
  - 变更记录页面加载正常，四列（项目名称/操作/说明/日期），操作含「登录」「分配用户」「移除用户」「创建」。
  - 平台日志页面加载正常，六列（操作人/类别/操作/目标/说明/日期），类别下拉含全部/项目/用户/登录/设置。
  - 类别筛选（category=user）、关键字搜索（carol）、清空重置均正确联动。
  - 返回按钮可回到项目列表。
  - 刷新页面不掉登录，项目名保留。
  - 切换英文后标题/表头/操作/返回按钮均正确显示（Project history / Action / Detail / Login / Projects）。

## 未完成

- 单据流水类业务操作（入库/出库/采购/退货/盘点过账）目前只写项目业务库 `audit_logs`，不镜像到平台统一日志。这是有意设计：单据流水高频且归项目所有，平台日志只覆盖管理类活动。如未来需要平台侧全量追溯，可在 `middleware/audit.js` 的 `PLATFORM_MIRROR` 表按需扩展。

## 当前范围说明

现有项目业务日志仍按项目保存。新增的项目变更记录保存在中央库，供项目管理页面展示。已有历史操作不会自动补录。

## 后续工作建议

### 1. 验证当前项目名称展示

已完成浏览器实测：登录、刷新、切换中英文均正常。若后续改用构建产物部署，需按项目现有构建流程重新构建后再在生产环境复核一次。

### 2. 完善项目变更记录页面

已完成浏览器实测：加载、操作名称、说明列、返回按钮、中英文案、项目筛选、关键字搜索、分页均正常。当前已支持服务端分页（每页 10/15/20/50/100/200/500 档）与项目筛选。

当前实现只保存项目变更历史。若需要保留改名前的名称，应在变更时保存当时的名称，页面优先展示该快照。

### 3. 核对项目业务日志归属

已用两个独立项目（demo / proj-b）实测：各自建类别操作的审计日志只落在对应项目库 `audit_logs`，互不串库。

附带修复了审计日志 prepared statement 跨项目串库 bug（见上）。备份与归档中的日志归属尚未实测，需要时在独立测试项目中操作。

### 4. 平台日志页面的展示范围

目前已有中央项目变更历史页面，可作为平台管理记录的入口。后续若扩展普通管理活动，可在页面增加项目名称、操作类型、时间筛选和分页，并显示记录中保存的变更说明。页面需覆盖加载失败和无匹配记录两种状态。

完整的平台日志功能仍未实现。当前项目变更历史无法代替完整平台日志，历史数据也不会自动补录。

### 5. 最终验收

语法检查通过 + 临时库实测 + 浏览器实测均已通过。未通过的项目已修复（审计串库 bug）。部署到生产前建议重新构建并在生产环境复核一次登录与变更记录页面。
