# 用户管理与权限设计审查报告

审查范围：整个项目的用户管理、角色权限、接口鉴权、权限委派、会话控制、管理员保护和审计机制。

结论：当前项目已经具备较完整的权限基础设施，但用户管理接口存在权限提升风险。拥有部分 `users` 权限的非管理员可能创建管理员、把自己提升为管理员，或修改管理员账号。以下问题应优先修复。

## 一、严重问题

### P0-1：非管理员可将自己或他人提升为管理员

位置：

- `server/routes/users.js:116`
- `server/routes/users.js:125-142`

当前用户更新接口只校验：

```js
requirePerm('users', 'edit')
```

随后直接接受请求中的 `role` 参数，没有限制操作者必须是管理员，也没有禁止非管理员设置：

```json
{
  "role": "admin"
}
```

拥有 `users:edit` 的普通用户可以修改自己的角色为 `admin`，随后获得全部系统权限。

影响：普通用户可以完成权限提升，绕过原有角色限制。

建议：

- 角色变更只能由管理员执行。
- 非管理员不得把任何用户设置为 `admin`。
- 非管理员不得修改自己的角色。
- 最好将“编辑用户资料”和“修改角色/权限”拆成独立权限。

### P0-2：非管理员可创建管理员账号

位置：

- `server/routes/users.js:84-103`
- `server/services/user-permissions.js:35-40`

创建用户接口允许请求直接传入 `role`：

```json
{
  "username": "newadmin",
  "password": "123456",
  "role": "admin"
}
```

服务端只检查角色是否为合法角色，没有检查操作者是否为管理员。`role === 'admin'` 时会自动赋予完整权限。

影响：拥有 `users:create` 的普通用户可以创建完整管理员账号。

建议：

- 只有管理员可以创建 `admin`。
- 非管理员提交 `role: admin` 时必须返回 403。
- 更安全的规则是：操作者只能创建权限低于自身的账号。

### P0-3：权限委派没有上限，可能间接授予高风险权限

位置：

- `server/routes/users.js:116-165`
- `server/services/user-permissions.js:13-40`

用户编辑接口允许请求直接提交完整 `permissions` 对象：

```js
permissions !== undefined
  ? normalizeGrants(permissions)
  : grantsOf(effectiveRole)
```

只要拥有 `users:edit`，就可能授予以下高风险权限：

- `settings:ops`
- `settings:security`
- `audit:delete`
- `outbound:no_basis`
- `stocktake:no_basis`
- `returns:no_origin`
- `price:edit`

建议增加权限等级或委派上限：

- 非管理员不能修改权限矩阵。
- 授权者不能授予高于自身的权限。
- `settings:ops`、`settings:security`、`audit:delete` 只能由系统管理员管理。
- 对高风险权限增加二次确认或二次认证。

## 二、高优先级问题

### P1-1：用户管理注释声称“仅管理员”，实际却允许按权限委派

位置：

- `server/routes/users.js:36`
- `server/services/user-permissions.js:13`

代码注释写着：

```js
// 用户管理（仅管理员）
```

但实际接口使用的是：

```js
requirePerm('users', 'view')
requirePerm('users', 'create')
requirePerm('users', 'edit')
requirePerm('users', 'delete')
```

这表示非管理员只要获得 `users:*`，就可以进入用户管理接口。

建议明确设计：

1. 如果用户管理确实只能由管理员使用，则所有用户接口统一检查 `role === 'admin'`。
2. 如果支持委派，则必须增加角色层级、权限委派上限和管理员保护规则。

当前注释、权限矩阵和实际安全边界不一致，容易导致后续维护误判。

### P1-2：非管理员可以修改管理员账号

位置：

- `server/routes/users.js:116-153`
- `server/routes/users.js:129-132`

当前代码只防止“最后一个管理员被降级或停用”，但没有禁止普通用户修改其他管理员。

拥有 `users:edit` 的非管理员可以：

- 修改管理员姓名
- 重置管理员密码
- 停用管理员
- 撤销管理员的全部会话

建议增加目标账号保护：

```js
if (target.role === 'admin' && req.user.role !== 'admin') {
  return res.status(403).json(...)
}
```

### P1-3：用户状态没有白名单校验

位置：

- `server/routes/users.js:118-126`
- `server/routes/users.js:140`

当前代码会直接保存任意 `status`：

```js
if (status) db.prepare('UPDATE users SET status=? WHERE id=?').run(status, id);
```

如果请求提交：

```json
{
  "status": "locked"
}
```

数据库可能保存该值，而登录逻辑只允许 `active`：

```js
if (u.status !== 'active')
```

账号会被视为停用，且管理页面可能无法正确识别该状态。

建议：

- 服务端只允许 `active` 和 `disabled`。
- 数据库增加状态 CHECK 约束。
- 对未知状态返回 400，而不是静默保存。

## 三、中优先级问题

### P2-1：多实例部署时权限缓存可能短暂不一致

位置：

- `server/services/user-permissions.js:47-65`
- `server/middleware/auth.js:62-67`

当前权限缓存 TTL 为 5 秒，并通过当前进程内的 `invalidateGrantsCache()` 清理。

单实例部署基本可接受，但在 PM2 cluster、Docker 多副本或负载均衡环境中，一个实例修改权限后，其他实例可能在短时间内继续使用旧权限。

建议：

- 多实例环境使用 Redis 或数据库版本号同步权限缓存。
- 高风险权限变更后立即撤销目标账号会话，要求重新登录。

### P2-2：管理员权限永久绕过用户授权表

位置：

- `server/permissions.js:107-111`
- `server/services/user-permissions.js:72-73`

管理员通过 `role === 'admin'` 永久获得全部权限，不读取授权表。

这可以防止管理员误删自己的权限，但也意味着：

- 管理员无法临时关闭某一项高风险权限。
- 管理员账号泄露后，业务、运维、安全和审计功能全部暴露。

建议：

- 保留一个不可降权的系统超级管理员。
- 普通管理员允许使用权限矩阵限制。
- 将“系统管理员”和“业务管理员”拆分。
- 高风险操作增加当前密码或二次认证。

### P2-3：管理员删除规则不够严格

位置：

- `server/routes/users.js:192-205`

当前只禁止删除最后一个管理员。如果系统有多个管理员，拥有 `users:delete` 的账号仍可能删除其他管理员。

建议：

- 非管理员不能删除管理员。
- 删除管理员必须由管理员执行。
- 删除管理员要求输入当前密码或二次确认。
- 高风险删除必须写入完整审计记录。

### P2-4：普通用户可读取完整用户权限信息

位置：

- `server/routes/users.js:58-64`
- `server/routes/users.js:52-54`

`GET /api/users` 返回所有用户的：

- 角色
- 状态
- 是否强制改密
- 最后登录时间
- 完整权限集合
- 登录锁定剩余时间

如果 `users:view` 被委派给普通用户，这会暴露完整的组织权限结构。

建议拆分权限：

```text
users:view_list
users:view_permissions
users:manage
```

或者直接限制用户列表和权限矩阵只能由管理员查看。

## 四、当前设计中做得较好的部分

- 后端接口使用 `requirePerm()`，不是只依赖前端按钮隐藏。
- 管理员默认拥有完整权限。
- 修改他人密码后会强制改密并撤销会话。
- 停用用户会撤销全部会话。
- 删除用户会清理授权缓存和会话。
- 会保护最后一个启用管理员。
- 权限变更会写入审计日志。
- 价格查看和价格编辑权限分离。
- `must_change_pwd` 由服务端强制拦截，不能只绕过前端弹窗。
- 用户名有大小写不敏感唯一索引。
- 登录失败锁定和 IP 防爆破机制已经考虑。

## 五、建议修复顺序

1. 禁止非管理员设置或创建 `admin`。
2. 禁止非管理员修改管理员账号。
3. 增加权限委派上限，防止普通用户授予高风险权限。
4. 校验 `status` 只能为 `active` 或 `disabled`。
5. 明确用户管理是“仅管理员”还是“可委派”。
6. 多实例部署时改进权限缓存同步。
7. 将管理员拆分为系统管理员和业务管理员。

其中前 3 项属于必须优先处理的安全问题。

