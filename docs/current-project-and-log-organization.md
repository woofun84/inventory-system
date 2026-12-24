# 当前项目展示与日志组织建议

## 1. 当前项目展示

建议在侧边栏用户信息区域显示当前项目名称，例如“当前项目：演示项目 A”。

后端在返回当前用户信息时，同时返回项目的 `id`、`code` 和 `name`。构造响应前，先完成项目对象赋值，再将其放入用户对象。登录响应和 `/api/auth/me` 应保持一致。

前端初始化时使用 `/api/auth/me` 返回的项目名称更新侧边栏，并同步到当前标签页的 `sessionStorage`。渲染名称时使用现有的文本转义方法。退出登录时清理项目缓存。

验证登录、刷新页面、切换语言和重新登录其他项目后的显示结果。

## 2. 日志组织

建议业务日志按项目保存，平台管理日志集中保存。

| 日志类别 | 保存位置 | 示例 |
| --- | --- | --- |
| 项目业务日志 | 对应项目数据库的 `audit_logs` | 物料维护、采购、出入库、盘点、成本重算、项目备份恢复 |
| 平台管理日志 | 中央数据库的 `control_audit_logs` | 项目创建与归档、用户项目分配、平台账号管理、登录事件 |

项目日志页面展示当前项目的业务记录。平台管理页面可提供独立的日志入口，供平台管理员按项目和时间筛选。

## 3. 修改顺序

1. 完成当前项目名称的数据返回与侧边栏展示。
2. 保留现有项目业务日志的存储方式，核对各项目的显示结果。
3. 在中央库增加平台管理日志表及统一记录入口。
4. 将平台管理事件接入中央日志，并增加平台日志页面。
5. 验证两个项目的业务日志分别展示，平台日志可按项目筛选。

## 4. 验收要点

- 登录不同项目时，侧边栏显示对应名称。
- 刷新页面后仍显示当前项目。
- 项目业务日志随项目数据一起归档和备份。
- 平台管理日志包含事件时间、操作者、项目和操作结果。
- 平台日志页面与项目日志页面分别展示各自的记录。

## 5. 当前项目展示的具体做法

### 第一步：统一项目对象

在 `server/middleware/auth.js` 中，取得项目记录后构造项目对象，再赋给用户对象。调整现有赋值顺序，避免读取尚未赋值的 `req.project`。

```js
req.projectId = project.id;
req.project = {
  id: project.id,
  code: project.project_code,
  name: project.project_name,
};
req.user = u;
req.user.project = req.project;
```

在同文件的 `publicUser()` 返回对象中加入 `project: u.project || null`。登录接口 `server/routes/auth.js` 返回用户对象前也附上同一个项目对象。保留登录响应中已有的顶层 `project` 字段。

### 第二步：刷新时恢复显示

在 `public/js/01-core.js` 的 `init()` 中，读取 `/api/auth/me` 后保存当前项目。

```js
this.user = me;
if (me.project) {
  sessionStorage.setItem('project', JSON.stringify(me.project));
}
```

在 `renderSidebar()` 的 `sidebar-user-info` 内，角色名称下方添加项目名称。沿用现有文本转义方法。

```js
${this.user.project && this.user.project.name
  ? `<span class="sidebar-user-role">${this.docEsc(this.t('current_project'))}：${this.docEsc(this.user.project.name)}</span>`
  : ''}
```

在 `public/js/00-i18n.js` 和 `public/js/00-i18n-en.js` 分别增加 `current_project` 文案，值为“当前项目”和“Current project”。登录成功时保留 `public/login.html` 已有的项目缓存逻辑，退出时清理对应缓存。

### 第三步：检查显示结果

检查登录响应与 `/api/auth/me` 中的项目名称是否一致。分别登录两个项目，刷新页面并切换语言，确认侧边栏始终显示当前项目。若页面使用构建产物，按项目现有构建流程重新生成前端资源后再验证。

## 6. 日志归属与页面的具体做法

### 第一步：保留项目业务日志

`server/services/audit.js` 继续记录物料、采购、出入库、盘点等业务操作。项目日志页面沿用 `server/routes/audit.js` 和 `public/js/12-audit.js`，展示当前项目库中的记录。项目备份继续包含该项目的业务日志。

### 第二步：增加平台管理日志存储

在 `server/control-db.js` 中增加 `control_audit_logs` 表。建议保存记录编号、时间、操作者中央用户编号、项目编号、操作名称、对象、结果和摘要。项目编号允许为空，用于没有关联项目的平台操作。

```sql
CREATE TABLE IF NOT EXISTS control_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  control_user_id INTEGER,
  project_id INTEGER,
  action TEXT NOT NULL,
  target TEXT DEFAULT '',
  status INTEGER NOT NULL,
  detail TEXT DEFAULT ''
);
```

新增 `server/services/control-audit.js`，通过中央库连接提供 `record(entry)`。由调用方传入操作名称、项目编号、结果和简短摘要。摘要中避免保存密码、令牌和完整请求体。

### 第三步：逐项接入平台事件

在 `server/routes/projects.js` 的创建、启停、归档和恢复操作完成后记录对应事件。用户项目分配完成后记录目标用户及项目编号。在 `server/routes/auth.js` 记录登录结果。项目业务操作继续调用现有项目日志服务，避免重复记录同一事件。

### 第四步：增加平台日志页面

在平台管理区域增加“平台日志”入口。新增读取中央日志的列表接口，支持按时间、项目和操作类型分页查询。前端沿用日志页面的表格样式，增加项目筛选项。项目日志页面保持原有入口和查询范围。

### 第五步：验证记录归属

分别在项目 A 和 B 执行一项物料维护操作，确认各自项目日志只出现本项目记录。创建项目或调整用户所属项目后，确认平台日志中出现对应记录。检查无关联项目的记录也能正常显示。
