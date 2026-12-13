# 部署与运维

线上环境、运行模式、回滚步骤与历次部署记录。改动部署方式或服务器配置后，请同步更新本文件。

## 1. 环境

| 项目 | 值 |
| --- | --- |
| 访问地址 | `https://192.168.100.10`（自签证书，浏览器需信任或手动继续） |
| 服务器 | `woo@192.168.100.10`（Ubuntu + nginx 1.18） |
| 代码目录 | `/home/woo/inventory-system` |
| 数据目录 | `/home/woo/inventory-data`（`inventory.db`、上传、备份、`certs/` 证书） |
| 运行用户 | `woo` |
| 服务单元 | `inventory.service`（`WorkingDirectory=/home/woo/inventory-system`，`ExecStart=/usr/bin/node server.js`，`Restart=on-failure`） |
| 应用端口 | `127.0.0.1:4000`（仅本机监听，不对外） |
| 反向代理 | nginx `80 → 301 → 443`，443 反代到 `127.0.0.1:4000`；配置在 `/etc/nginx/sites-available/inventory`（`sites-enabled/inventory` 软链） |
| 运行时 | Node v22.23.5 / npm 10.9.9 |
| 部署清单 | `/home/woo/.deploy-manifest`（上次部署的文件列表，用于「先删后解压」） |
| 健康检查 | `GET /` 与 `GET /api/health` 均返回 200 |

## 2. 运行模式

前端有两种出包方式，由**服务端环境变量**决定，切换不需要改代码：

| | 源码直出（默认） | 构建模式（当前） |
| --- | --- | --- |
| 判定条件 | 无 `USE_BUILD` | `USE_BUILD=1` 且 `public/dist/manifest.json` 存在 |
| 页面引用 | `public/js/*.js`、`public/css/*.css`（69 个文件） | `dist/app.<hash>.js`、`dist/app.<hash>.css`（1+1） |
| 首屏请求数 | 69+ | 3（app.js / app.css / vendor chart） |
| 缓存策略 | 按文件内容协商 304 | 文件名带内容哈希，可长缓存 |
| 源码可见性 | 浏览器可直接下载明文源码 | 页面不引用源码；配合下面的封禁，路径返回 404 |
| dist 缺失时 | — | 自动回退源码直出并打日志，不会白屏 |

**当前状态：构建模式 + 源码不上服务器 + nginx 封禁源文件路径。**

构建产物（`public/dist`，908 KB / 5 个文件）：

```
app.8ac3614496.js    736,771 B   （gzip 约 189 KB）
app.22eaac7144.css    98,819 B   （gzip 约 17 KB）
i18n-en.157f08e043.js 71,598 B   （英文语言包，按需加载）
icons.5c9bad7d41.js    3,461 B   （登录页图标）
manifest.json             211 B
```

不再产出 `*.map`（见 6.3），产物里也没有任何 `/js/`、`/css/` 引用（已核对为 0 处）。

## 3. 目录与关键文件

```
/home/woo/inventory-system/
├── server.js  server/  package.json      # 后端
├── public/
│   ├── index.html  login.html            # 入口（构建模式下由服务端改写到 dist 引用）
│   ├── vendor/chart.umd.min.js           # 第三方库，仍按源码方式引用，不能排除
│   ├── dist/                             # 构建产物（不进 git，随部署上传）
│   └── js/ css/                          # 构建模式下不部署到服务器
├── docs/  tools/  tests/
└── node_modules/                         # 服务器上只装运行时依赖，没有 esbuild
```

## 4. 常用操作

```bash
# 标准部署（本地打包 → 上传 → 先删后解压 → 重启 → 健康检查）
DEPLOY_PASS=密码 bash tools/deploy.sh

# 只看会删哪些文件，不做改动
DEPLOY_PASS=密码 DRY_RUN=1 bash tools/deploy.sh

# 只同步文件不重启（纯文档改动）
DEPLOY_PASS=密码 NO_RESTART=1 bash tools/deploy.sh

# 只构建产物
npm run build                                   # 不带 sourcemap
BUILD_SOURCEMAP=1 npm run build                 # 需要排查生产堆栈时
BUILD_SOURCEMAP=1 DEPLOY_PASS=密码 bash tools/deploy.sh   # 构建并部署带 map 的版本

# 服务状态与日志
ssh woo@192.168.100.10 'systemctl status inventory --no-pager'
ssh woo@192.168.100.10 'journalctl -u inventory -n 50 --no-pager'
```

构建模式下 `deploy.sh` 自动做两件事（依赖服务器上的 `/home/woo/.use-build` 标记）：

1. 打包时排除 `public/js`、`public/css`（源码不上服务器），上一轮的源文件会被清单清理逻辑删除；
2. 部署末尾本地 `npm run build` 并补传 `public/dist`，避免「源码更新了、页面还是旧包」的陈旧产物问题。

## 5. 源码保护

三层配合，缺一层都会留下可读源码的入口：

1. **页面不引用**：构建模式下 `index.html` / `login.html` 只引用 `/dist/*` 与 `/vendor/*`。
2. **服务器不留**：`deploy.sh` 不打包 `public/js`、`public/css`，服务器 `public/` 下只剩 `dist`、入口 HTML、`vendor`。
3. **nginx 拒绝**：`/etc/nginx/sites-available/inventory` 的 443 server 块内：

```nginx
# 源码保护（构建模式）：页面只引用 /dist/*，源文件路径不对外
location ^~ /js/  { return 404; }
location ^~ /css/ { return 404; }
```

> 为什么还要第 3 层：源文件被删后，Node 的单页兜底会把 `/js/x.js` 当成未知路由返回 `index.html`（200 + HTML），既不干净也容易误导排查，nginx 直接 404 更明确。

systemd 的构建模式开关（drop-in）：

```ini
# /etc/systemd/system/inventory.service.d/use-build.conf
[Service]
Environment=USE_BUILD=1
```

## 6. 回滚与注意事项

### 6.1 回滚到源码模式（三个动作必须一起做，少一个会白屏）

```bash
# 1) 放开 nginx 的源文件路径（先找备份文件）
ssh woo@192.168.100.10 'ls /etc/nginx/sites-available/inventory.bak.*'
ssh woo@192.168.100.10 "sudo cp /etc/nginx/sites-available/inventory.bak.<时间戳> /etc/nginx/sites-available/inventory && sudo nginx -t && sudo systemctl reload nginx"
# 2) 去掉构建模式标记（之后 deploy.sh 会自动恢复上传源码）
ssh woo@192.168.100.10 'rm -f /home/woo/.use-build'
# 3) 删除 systemd drop-in 并重启
ssh woo@192.168.100.10 "sudo rm -f /etc/systemd/system/inventory.service.d/use-build.conf && sudo systemctl daemon-reload && sudo systemctl restart inventory"
# 4) 重新部署，把 public/js、public/css 补回服务器
DEPLOY_PASS=密码 bash tools/deploy.sh
```

`public/dist` 可以保留：没有 `USE_BUILD=1` 时服务完全忽略它，下次切回构建模式会重新上传覆盖。

### 6.2 白屏排查顺序

1. `curl -sk https://127.0.0.1/ | grep dist/` 看首页是否引用了 `dist/app.*`；
2. `ls /home/woo/inventory-system/public/dist` 看产物是否在、`manifest.json` 是否存在；
3. `systemctl show inventory -p Environment` 看 `USE_BUILD=1` 是否生效（改 drop-in 后必须 `daemon-reload`）；
4. `journalctl -u inventory -n 30` 看是否打印了「产物缺失，回退源码直出」。

### 6.3 sourcemap

默认不产出 `*.map`，也不写 `//# sourceMappingURL=`，避免把源码结构暴露到浏览器。需要定位生产堆栈时 `BUILD_SOURCEMAP=1` 构建一次，排查完按常规部署即恢复无 map 版本。注意产物哈希只算代码内容，开关 map 不会改变文件名。

## 7. 部署记录

### 2026-12-13

| # | 提交 | 内容 | 验证 |
| --- | --- | --- | --- |
| 1 | `349872e` | 移动端详情卡形态统一：首行「返回列表 + 翻页/放大/关闭」独占一行，标题（类型/单号/状态）独占第二行；查询中心四张卡补返回按钮；手机端展开态 meta 回两列；领用人卡补导出/打印底栏；单据明细补「搜索 + 已显示 x/共 y 条」 | 390×844 实测标题统一从 y=57 起、meta 2 列；12 行单据收起 5/12、搜索 1/1、展开 10 行 + 分页；`npm run check` 通过、E2E 18/18 |
| 2 | `f058439` | `deploy.sh` 支持构建模式：识别 `~/.use-build` 后本地构建并补传 `public/dist` | 线上切 `USE_BUILD=1`，`index` 引用 `dist/app.8ac3614496.js`（736,815 B）200，`/api/health` 200，服务 `active`；随后跑一次部署验证补传链路 |
| 3 | `a78814b` | 生产构建默认不产出 sourcemap（`BUILD_SOURCEMAP=1` 可临时开启） | dist 由 9 个文件 3.2 MB 降到 5 个文件 908 KB；服务器 `*.map` 数量 0，产物末尾无 `sourceMappingURL` |
| 4 | `5809314` | 构建模式部署排除 `public/js`、`public/css`；nginx 对 `/js/`、`/css/` 返回 404 | 部署删除了 22 个源文件、同步 81 个；`/js/07-stock.js`、`/css/pages.css`、`/js/00-i18n.js`、`/css/base.css` 全部 404；`dist/*`、`/vendor/*`、`/`、`/login.html`、`/api/health` 均 200；真浏览器加载登录页 1 js + 1 css、控制台 0 报错 |
| 5 | `968008a` | 修复编辑页吸底操作条下方漏出明细行：`.page-body` 的 16px 下内边距让 `sticky bottom:0` 停在它的上沿，滚动的明细行从缝里露出；含 `.pu-edit-actions` 的页面把下内边距归零 | 1013×549 实测操作条 bottom 由 560 变 549（= 视口高），距底 2/6/12px 处 `elementFromPoint` 均命中操作条；新 css 哈希 `app.2976c74b39.css` 已上线；check 通过、E2E 18/18 |
| 6 | `42d203f` | 创建/保存单据校验失败改为定位到字段：新增 `failField`（标红 + 行内文案 + 滚动 + 聚焦闪烁 + toast）与 `flagBlock`（明细/勾选区闪烁定位）；`setFieldError` 自动补 `.form-error`；输入即清错 | 实测出库新建空表点创建：`ob_f_destination` 红框 + 行内「未填写内容，草稿未保存」+ 聚焦、y=180 在视口内；入库落 `ib_f_supplier`；盘点按类别未选时 `st-new-cat-list` 闪烁；输入后红框与文案自动清除；check 通过、E2E 18/18；新 js 哈希 `app.4822b256fd.js` |
| 7 | `5f66366` | 代码审查整改：出入库明细与单号渲染转义、自定义单号字符集校验、首次登录改密服务端拦截、采购明细越权/改码绕过修复、明细保存与更正草稿事务守卫、可用量定点累加、逾期本地日期、边界数值返回 400、审计/台账/退货/采购来源/周转率查询加限 | 部署 82 个文件、服务 `active`；`index` 引用 `dist/app.d2ae04054d.js`，`/api/health` 200；`/js/05-inbound.js`、`/css/pages.css` 均 404；`npm run check`、`smoke 13/13`、`E2E 18/18` 通过 |
