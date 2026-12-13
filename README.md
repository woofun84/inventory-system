# 库存进出库管理系统

面向单体仓库 / 小型仓储团队的进出库与库存核算系统。后端 REST API（Express + SQLite），前端为无构建步骤的原生单页应用，适合在内网或单机部署。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 运行时 | Node.js（建议 22+） |
| Web 框架 | Express 4 |
| 数据库 | SQLite（`better-sqlite3`，WAL 模式） |
| 认证 | JWT（`jsonwebtoken`）+ `bcryptjs` |
| 前端 | 原生 HTML / CSS / JavaScript，`window.App` 单对象组织，无打包工具 |
| 图表 | Chart.js 4（`public/vendor/` 本地文件，离线可用） |
| 国际化 | 中英双语词典（`public/js/00-i18n.js` / `00-i18n-en.js`） |

数值统一按整数定点存储：数量 `1e6`、单价 `1e8`、金额 `1e2`（分），读写由 `server/services/scaled-db.js` 自动换算。

## 快速开始

```bash
# 1. 配置环境变量：复制 .env.example 为 .env，填入至少 32 字符的 JWT_SECRET
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# 2. 安装依赖
npm install

# 3. 启动（首次启动自动建表并创建初始管理员）
npm start
```

默认地址 `http://localhost:4000`，启动日志会同时打印可用的局域网地址。初始账号 `admin` / `admin123`，首次登录强制改密；生产环境请用 `INITIAL_ADMIN_USERNAME` / `INITIAL_ADMIN_PASSWORD` 覆盖。

环境变量（`JWT_SECRET`、`PORT`、`DB_PATH`、`BACKUP_DIR`、`SESSION_IDLE_HOURS` 等）与默认值见 [开发文档](docs/development.md)。

## 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm start` | 启动服务（首次启动自动补齐表结构） |
| `npm run build` | 构建前端产物到 `public/dist`（构建模式下页面只引用哈希包） |
| `npm run check` | 提交前自检：全量 JS 语法 + i18n 对齐 / 零引用 + 后端零引用导出 + CSS 零引用类 |
| `npm run smoke` | 冒烟检查 |
| `npm run test:e2e` | Playwright 端到端测试（临时端口 + `.e2e` 库副本，不碰真实库） |
| `npm run init-db` | 可选：仅建基础表 / 索引；`-- --force` 会先备份旧库再重建 |

## 目录结构

```
├─ server.js            # 后端入口：中间件、路由挂载、静态资源、启动
├─ server/              # config / db / permissions / middleware / routes / services / utils
├─ public/              # index.html、login.html、js/（编号脚本）、css/、vendor/、dist/（构建产物）
├─ tools/               # 部署、构建、语法与死代码检查、冒烟、账号解锁
├─ tests/e2e/           # Playwright 用例
├─ docs/                # 说明文档（见下方索引）
├─ uploads/materials/   # 运行时：物料参考图片
└─ backups/             # 运行时：备份包与危险操作前快照
```

前端脚本按加载顺序编号：`00` i18n、`01` 核心与路由、`02` 公共组件（列表 / 分页 / 详情卡 / 打印 / 弹窗）、`03` 看板、`04` 物料、`05` 入库、`06` 出库、`07` 查询中心、`08` 基础资料与运维、`09` 用户、`10` 采购、`11` 盘点、`12` 日志、`13` 退货退库、`14` 连接与会话。样式为 `base` / `components` / `pages` / `theme-dark` 四个文件。

## 功能模块

| 模块 | 说明 |
| --- | --- |
| 入库 | 采购入库、零星入库、采购退货、零星退货；明细关联采购单 / 合同，已过账可更正 |
| 出库 | 正常出库，记录领用人 / 领用去向；确认前做库存与成本差异预检 |
| 退货退库 | 采购退货、零星退货、领料退库，统一从原单发起；领料退库保留无原单入口 |
| 库存盘点 | 新建时选范围生成明细，面板录入实盘，差异确认，已确认行可单独更正 |
| 采购管理 | 采购单、合同、采购明细、到货核销；供应商 / 合同号可后补并级联同步下游单据 |
| 查询中心 | 库存查询、单据查询、领用人查询、库存分析（ABC / 周转率 / 呆滞） |
| 基础资料与运维 | 供应商档案、类别 / 单位 / 去向词库、单据编号规则、自动备份、恢复与清库 |
| 系统管理 | 用户与按用户授权的模块权限、审计日志 |

单据状态机为 `draft → posted → voided`，作废、更正与重开规则见 [业务说明](docs/business.md)。

## 权限与价格

权限粒度为「模块 + 动作」，以数据库中的用户授权为准，角色矩阵只提供建号默认值。业务单据模块用 `view/manage/delete/correct/void/post`，采购额外有 `modify`。价格分「看」与「写」两项独立授权，无查看权时服务端直接删除金额、单价、成本字段。同一账号单终端登录，后登录终端会挤掉前一个。详见 [安全设计](docs/security.md)。

## 文档

- [开发文档](docs/development.md)：架构、目录职责、数据库表、接口一览、前端组织、错误码与开发约定
- [业务说明](docs/business.md)：各模块流程、状态机、作废与更正、关键业务约束
- [成本核算规则](docs/costing.md)：定点数值、移动加权平均、计价依据、负库存与成本差异
- [安全设计](docs/security.md)：权限模型、价格脱敏、会话与登录保护、审计
- [界面规范](docs/ui.md)：设计令牌、列表页 / 详情卡 / 表单 / 打印 / 移动端规范与自检清单
- [部署与运维](docs/deployment.md)：线上环境、运行模式、源码保护、回滚步骤与部署记录

## 已知限制

- 数据库为单文件 SQLite，适合单机或小团队并发，不支持多实例同时写入；写冲突以 `DB_BUSY` 提示。
- 列表级导出 / 打印只在查询中心四个板块与各单据详情页提供，其他列表页没有导出入口。
- 业务模块详情页与查询中心只读详情卡各有一套组装逻辑，字段展示需分别维护。
- 旧结构或仅含库文件、未带图片的备份不允许恢复，需改用完整 `.zip` 备份包。
