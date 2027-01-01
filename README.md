# 库存进出库管理系统

面向中小型仓储团队的多租户库存管理系统。后端 Express + SQLite REST API，前端为零框架的原生单页应用，适合在内网或单机快速部署。

## 核心特性

- **多租户架构**：中央库管理项目列表与平台账号，每个项目拥有独立业务库，登录后按项目隔离数据
- **完整业务闭环**：入库、出库、退货退库、采购管理、库存盘点、查询分析，全模块覆盖
- **单据更正与重开**：已过账单据可更正，原单自动作废，下游单据级联同步
- **移动加权成本核算**：定点整数存储，从首笔流水起全量重算，成本透明可追溯
- **权限驱动设计**：模块级 + 动作级授权，价格看写分离，管理员恒定全量
- **安全加固**：单终端登录、阶梯式登录锁定、价格脱敏、审计哈希链、CSP 响应头
- **多端适配**：桌面宽屏 / 平板 / 手机三档响应式布局，断点精细覆盖 1600 / 1024 / 640
- **可离线运行**：Chart.js 本地 vendor，无需 CDN；支持构建模式下的源码保护与长缓存

## 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 22 | 原生 `process.loadEnvFile` 读取 `.env` |
| Web 框架 | Express 4 | 无额外中间件，自己写安全响应头与静态资源指纹 |
| 数据库 | SQLite（better-sqlite3） | WAL 模式、外键、busy_timeout 5s；启动时自动补表与索引 |
| 认证 | jsonwebtoken + bcryptjs | JWT 7 天有效期，服务端单终端会话表 |
| 多租户 | AsyncLocalStorage | 请求级项目上下文隔离，中央库 `control.db` + 项目库 `data/projects/{code}/inventory.db` |
| 前端 | 原生 HTML / CSS / JS | `window.App` 单对象全局组织，无框架、无打包 |
| 图表 | Chart.js 4 | 本地 vendor 文件（`public/vendor/chart.umd.min.js`） |
| 国际化 | 中英双语词典 | `public/js/00-i18n.js`（中）+ `00-i18n-en.js`（英）按需加载 |
| 构建 / 测试 | esbuild + Playwright | 可选构建产物，E2E 测试用临时端口和库副本 |

## 数值存储

所有数量、单价、金额在库内均为整数定点，计算全程 BigInt：

| 类型 | 比例 | 示例 |
| --- | --- | --- |
| 数量 | `1e6` | 存 `1500000` = 1.5 件 |
| 单价 | `1e8` | 存 `12345678` = 0.12345678 元 |
| 金额 | `1e2` | 存 `12345` = 123.45 元 |

业务代码不直接读写定点整数：`server/services/scaled-db.js` 在 SQL 出入端口按列名自动换算，`ROUND_HALF_UP` 舍入规则。

## 快速开始

```bash
# 1. 生成 JWT 密钥（至少 32 字符）
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# 2. 复制并填写环境变量
cp .env.example .env
# 编辑 .env，填入上一步生成的 JWT_SECRET

# 3. 安装依赖 & 启动
npm install
npm start
```

启动后访问 `http://localhost:4000`，初始平台管理员 `admin` / `admin123`（首次登录强制改密）。首次启动会自动创建中央库 `data/control.db` 与初始演示项目库。

## 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm start` | 启动服务（首次启动自动建表并创建初始管理员） |
| `npm run build` | 构建前端产物到 `public/dist/`，生成带内容哈希的 `app.<hash>.js/.css` |
| `npm run init-db` | 仅建基础表 / 索引；`-- --force` 会先备份旧库再重建 |
| `npm run check` | 提交前自检：语法 + 令牌 + 死代码（`check:syntax` / `check:tokens` / `check:dead`） |
| `npm run smoke` | 冒烟检查：静态资源指纹、中英词典键对齐、登录与列表接口 |
| `npm run test:e2e` | Playwright 端到端测试（临时端口 + `.e2e` 库副本，不碰真实库） |

## 目录结构

```
warehouse_TRAE CN/
├── server.js                 后端入口：中间件顺序、路由挂载、监听、优雅关闭
├── init-db.js                首次建库脚本（基础表 + 索引）
├── package.json              依赖与脚本
├── playwright.config.js      E2E 测试配置
├── .env.example              环境变量模板
├── .gitignore                忽略规则（数据库、备份、上传、node_modules 等）
│
├── server/
│   ├── config.js             环境变量与默认值
│   ├── db.js                 项目库连接、补表、初始管理员（单库兼容已移除）
│   ├── permissions.js         角色矩阵、模块动作全集、权限判定
│   ├── middleware/
│   │   ├── auth.js           JWT 鉴权与会话校验
│   │   ├── doc-permission.js 单据权限工厂（按 txn_type 动态选模块）
│   │   ├── platform-admin.js 平台管理员权限校验（中央库）
│   │   └── audit.js          /api 写操作审计埋点
│   ├── routes/               16 个路由模块：auth/users/materials/suppliers/inbound/outbound/returns/stock/query/stocktake/purchase/params/settings-ops/audit/dashboard/projects
│   ├── services/             27 个领域服务：costing/stock/docno/session/login-guard/auto-backup/backup-package/backup-worker/audit/audit-hash/errors/scaled-db/units/price-mask/material-images/logdetail/sign/user-permissions/time/zip/control-users/platform-log/project-context/project-db/project-history/project-paths/project-template
│   └── utils/                search.js / doc-list.js / client-ip.js
│
├── public/
│   ├── index.html            SPA 入口
│   ├── login.html            登录页（含项目选择）
│   ├── css/                  五文件样式：base（令牌）/ breakpoints（断点）/ components（组件）/ pages（页面）/ theme-dark（暗色主题）
│   ├── js/                   17 个编号脚本：00-icons/i18n/i18n-en → 01-core → 02-ui-kit → 03~13 各模块 → 14-connection
│   └── vendor/               Chart.js 4 本地库
│
├── tools/                    build.js deploy.sh check-syntax.js check-tokens.js check-unused.js smoke.js unlock-user.js pxscan.js
├── tests/                    Playwright E2E 用例与日志分离测试
├── uploads/materials/        运行时：物料参考图片（不入库）
├── data/                     运行时：control.db（中央库）+ projects/{code}/inventory.db（项目库）
└── docs/                     说明文档（见「文档」一节）
```

前端脚本按加载顺序编号，所有组件和页面逻辑挂全局 `window.App` 对象，通过 hash 路由整页重渲染，不引入状态管理框架。

## 功能模块

| 模块 | 说明 |
| --- | --- |
| 入库 | 采购入库（带采购单来源）与零星入库；支持草稿编辑、确认过账、更正重开、整单作废 |
| 出库 | 正常出库，按结存均价核算成本；确认前做库存预检与成本差异提示 |
| 退货退库 | 采购退货 / 零星退货（关联原入库单）与领料退库（关联原出库单）；支持无原单退库入口 |
| 库存盘点 | 按全盘 / 类别 / 指定物料建单；实时录入实盘；差异确认；行级差异更正 |
| 采购管理 | 采购单、合同档案、采购明细、到货核销；供应商与合同号可后补并级联同步下游单据 |
| 查询中心 | 库存查询（含物料台账）、单据查询、领用人查询、库存分析（ABC / 周转率 / 呆滞） |
| 基础资料 | 物料档案、供应商档案、类别 / 单位 / 去向词库、单据编号规则、参数设置 |
| 系统运维 | 用户与权限矩阵、自动备份与恢复、成本差异结转、清业务数据 / 全清、系统日志查看与清理 |
| 平台管理 | 项目创建 / 停用 / 归档 / 彻底删除、平台用户管理、用户-项目分配、平台日志查看（仅平台管理员可访问） |

单据三态状态机：`draft → posted → voided`，更正草稿（`corrects_doc_no` 非空）在确认时完成"原单作废 + 新单落位 + 下游重算"的原子操作。

## 权限模型

权限粒度为「模块 + 动作」，以项目库中的用户授权为准。平台管理权限（项目增删、平台用户分配）由中央库 `control_users.is_platform_admin` 控制，与项目内业务权限严格分离。

| 模块 | 动作 |
| --- | --- |
| 入库 / 出库 / 退货退库 | `view manage delete correct void post` |
| 采购 | `view manage delete modify post`（已确认单修改走 `modify`） |
| 盘点 | `view manage delete correct post` |
| 物料 / 供应商 / 用户 | `view create edit delete` |
| 价格 | `view edit`（看与写独立，admin 两者恒真） |
| 参数设置 | `view create edit delete ops security` |
| 系统日志 | `view delete` |

前端 `App.can(module, action)` 只控制菜单与按钮显隐，**不构成安全边界**——所有鉴权都在服务端完成。无 `price:view` 时服务端直接删除响应中的金额、单价、成本字段。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [开发文档](docs/development.md) | 架构、目录职责、数据库表结构、API 接口一览、前端组织、错误码 |
| [业务说明](docs/business.md) | 各模块业务流程、单据状态机、作废与更正、关键业务约束 |
| [成本核算规则](docs/costing.md) | 定点数值、移动加权平均、成本依据、负库存、成本差异处理 |
| [安全设计](docs/security.md) | 权限模型、价格脱敏、会话与登录保护、审计哈希链、多租户隔离 |
| [界面规范](docs/ui.md) | 设计令牌、断点、列表页 / 详情卡 / 表单 / 打印 / 移动端规范 |
| [部署与运维](docs/deployment.md) | 线上环境、运行模式、源码保护、回滚步骤与部署记录 |

## 已知限制

- 数据库为单文件 SQLite，适合单机或小团队并发；写冲突以 `DB_BUSY` 提示
- 列表级导出 / 打印只在查询中心四个板块与各单据详情页提供
- 构建模式下前端源码不部署到服务器，但构建产物不含 sourcemap（可通过 `BUILD_SOURCEMAP=1` 临时开启）
- 旧结构或仅含 `.db` 文件、未带图片的备份不允许恢复，需使用完整 `.zip` 备份包

## 许可

内部使用，按需定制。
