# 跨项目用户管理问题修正方案

## 1. 问题描述

当前表现：

- 登录默认项目后，用户管理可以看到全部用户。
- 登录新建项目后，用户管理只能看到当前项目数据库中的用户。
- 新项目中看不到默认项目的其他用户。

## 2. 根本原因

当前 `server/routes/users.js` 仍然通过项目数据库查询用户：

```js
const db = require('../db');
```

并使用类似查询：

```js
db.prepare('SELECT * FROM users ...')
```

多项目模式下，`db` 会根据当前项目上下文指向不同数据库：

```text
登录 demo
    → demo/inventory.db

登录 project-a
    → project-a/inventory.db

登录 project-b
    → project-b/inventory.db
```

新建项目数据库来自干净模板，通常没有默认项目中的其他用户，因此用户管理页面只能看到当前项目库中的用户。

## 3. 当前架构的问题

现有用户数据分为两类：

```text
control.db
└── control_users
    └── 平台统一身份

项目数据库
└── users
    └── 项目内业务身份、角色和权限
```

但用户管理页面仍把项目库的 `users` 当成全部用户列表，因此当前页面实际展示的是：

```text
当前项目用户管理
```

而不是：

```text
全局用户管理
```

## 4. 正确的职责划分

### 4.1 中央管理库保存全局用户身份

以下字段应以 `control.db.control_users` 为准：

```text
id
username
password_hash
name
status
must_change_pwd
is_platform_admin
last_login
```

全局用户列表必须从中央库读取：

```sql
SELECT * FROM control_users
```

不能根据当前项目选择不同的 `users` 表作为全局用户来源。

### 4.2 中央管理库保存用户项目关系

用户所属项目使用中央库的：

```text
user_projects
```

用户列表返回时，应同时返回项目关系：

```json
{
  "id": 1,
  "username": "alice",
  "name": "Alice",
  "status": "active",
  "is_platform_admin": false,
  "projects": [
    {
      "id": 1,
      "project_code": "demo",
      "project_name": "默认项目"
    },
    {
      "id": 2,
      "project_code": "project-a",
      "project_name": "项目 A"
    }
  ]
}
```

### 4.3 项目数据库保存项目内角色和权限

项目级业务权限可以继续存放在项目数据库：

```text
project-a/inventory.db
├── users
├── user_permissions
└── user_perm_state
```

同一个用户可以在不同项目中拥有不同角色：

```text
alice
├── demo      → operator
├── project-a → manager
└── project-b → 无业务身份
```

## 5. 推荐增加的映射表

为了避免不同数据库中的自增 ID 或用户名产生歧义，建议增加明确映射表：

```sql
project_users
- project_id
- control_user_id
- business_user_id
- role
- status
- created_at
```

关系为：

```text
control_users.id
        ↓
project_users.control_user_id
        ↓
项目数据库 users.id
```

不要依赖以下假设：

```text
control_users.id = project_a.users.id
control_users.id = project_b.users.id
```

不同数据库的自增 ID 没有天然对应关系。

## 6. 接口改造方案

### 6.1 全局用户列表

接口：

```text
GET /api/control-users
```

数据来源：

```text
control.db.control_users
control.db.user_projects
control.db.projects
```

适用范围：

- 平台管理员查看全部用户。
- 创建用户。
- 停用用户。
- 重置密码。
- 分配项目。

### 6.2 项目内用户列表

如果项目管理员只需要查看当前项目用户，可以保留单独接口：

```text
GET /api/project-users
```

该接口只返回当前项目有业务身份的用户。

平台管理员的用户管理页面应使用全局接口，而不是项目内接口。

### 6.3 创建用户

建议流程：

```text
写入 control_users
        ↓
写入 user_projects
        ↓
为已分配项目创建项目库 users 业务身份
        ↓
按项目写入默认角色权限
```

中央用户是唯一账号身份，项目库用户是业务身份镜像。

### 6.4 修改用户

中央字段修改：

```text
name
status
password_hash
must_change_pwd
```

应写入 `control_users`。

项目字段修改：

```text
role
user_permissions
user_perm_state
```

应进入对应项目数据库修改。

### 6.5 分配项目

接口：

```text
PUT /api/users/:id/projects
```

该接口只修改中央库：

```text
user_projects
```

分配完成后：

- 用户可以登录被分配的项目。
- 用户不能登录未分配的项目。
- 已删除的项目关系应立即影响下一次鉴权。

## 7. 前端用户管理调整

用户列表应展示：

```text
用户名
姓名
状态
平台管理员标记
所属项目
```

所属项目可以显示为多个标签：

```text
demo
项目 A
项目 B
```

编辑用户时建议拆分为两个区域：

### 全局账号信息

- 用户名。
- 姓名。
- 密码重置。
- 账号状态。

### 项目关系

- 所属项目多选。
- 默认项目。
- 当前项目角色和权限。

避免把项目角色和全局账号属性混在同一个表单中。

## 8. 权限边界

### 平台管理员

可以：

- 查看全部用户。
- 创建用户。
- 停用用户。
- 重置密码。
- 分配用户项目。
- 管理所有项目权限。

### 项目管理员

只能：

- 查看当前项目用户。
- 修改当前项目内角色和权限。

不能：

- 查看不属于当前项目的用户项目关系。
- 分配用户到其他项目。
- 创建或删除项目。
- 修改全局账号身份。

## 9. 需要修改的主要文件

```text
server/routes/users.js
server/routes/projects.js
server/services/control-users.js
server/services/user-permissions.js
server/control-db.js
public/js/09-admin.js
```

主要改动方向：

1. `GET /api/users` 改为从 `control.db.control_users` 查询全局用户。
2. 通过 `user_projects` 拼接用户所属项目。
3. 创建用户时先写中央用户，再创建项目业务身份。
4. 修改姓名、状态和密码时更新中央用户。
5. 修改项目归属时只更新 `user_projects`。
6. 修改项目角色和权限时进入对应项目数据库。
7. 前端用户管理页面展示全部用户和所属项目。
8. 平台管理员与项目管理员使用不同的用户管理接口权限。

## 10. 不建议的修复方式

不建议把所有项目的 `users` 表复制或合并到当前项目数据库，因为会造成：

- 每个项目都要同步整套用户数据。
- 密码、状态和姓名容易不一致。
- 删除或停用用户时需要遍历所有项目。
- 项目权限边界更加复杂。
- 用户列表仍然依赖当前项目数据库。

## 11. 验证用例

### 全局用户可见性

1. 在默认项目创建用户 Alice。
2. 登录新项目。
3. 平台管理员打开用户管理。
4. 应该仍然能看到 Alice。

### 项目归属

1. Alice 只分配到项目 A。
2. Alice 登录项目 A，应成功。
3. Alice 登录项目 B，应返回 `NO_PROJECT_ACCESS`。
4. 移除 Alice 的项目 A 关系后，新的 token 访问应被拒绝。

### 项目权限

1. Alice 在项目 A 是 operator。
2. Alice 在项目 B 是 manager。
3. 两个项目中的角色和权限可以不同。
4. 修改项目 A 权限不能影响项目 B 权限。

### ID 隔离

1. 在两个项目中创建同名用户业务身份。
2. 验证两个项目中的 `users.id` 可以不同。
3. 验证 session 和 JWT 始终使用 `control_user_id`。

## 12. 最终设计原则

```text
用户是谁             → control.db.control_users
用户属于哪些项目      → control.db.user_projects
用户在项目中是什么角色 → 项目数据库 users
用户在项目中能做什么   → 项目数据库 user_permissions
登录密码             → control.db.control_users.password_hash
项目业务数据          → 对应项目独立数据库
```

最终目标是：

> 用户身份全局统一，项目归属中央管理，角色权限项目隔离，业务数据独立存储。

