# 部署与运维

> **读者**：运维人员、维护者、二次开发者。  
> **内容范围**：线上环境配置、运行模式切换、源码保护、回滚步骤。部署记录（仅保留最近一条）。  
> **注意**：本文不含生产服务器的凭据与密钥；敏感信息只在运维团队内部传递，不得写入仓库。

线上部署与运维操作的唯一权威参考。改动部署方式或服务器配置后必须同步更新本文。

## 1. 环境

| 项目 | 值 |
| --- | --- |
| 访问地址 | `https://192.168.100.10`（自签证书，浏览器需信任或手动继续） |
| 服务器 | `woo@192.168.100.10`（Ubuntu + nginx 1.18） |
| 代码目录 | `/home/woo/inventory-system` |
| 数据目录 | `/home/woo/inventory-data`（`data/control.db` 中央库、`data/projects/{code}/inventory.db` 项目库、上传、备份、`certs/` 证书） |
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
| 页面引用 | `public/js/*.js`、`public/css/*.css`（17 JS + 5 CSS） | `dist/app.<hash>.js`、`dist/app.<hash>.css`（1+1） |
| 首屏请求数 | 22+ | 3（app.js / app.css / vendor chart） |
| 缓存策略 | 按文件内容协商 304 | 文件名带内容哈希，可长缓存 |
| 源码可见性 | 浏览器可直接下载明文源码 | 页面不引用源码；配合下面的封禁，路径返回 404 |
| dist 缺失时 | — | 自动回退源码直出并打日志，不会白屏 |

**当前状态：构建模式 + 源码不上服务器 + nginx 封禁源文件路径。**

构建产物位于 `public/dist`（约 0.9 MB / 5 个文件）：

```
app.<hash>.js          主包（含全部业务脚本，gzip 约 190 KB）
app.<hash>.css         样式包（gzip 约 18 KB）
i18n-en.<hash>.js      英文语言包，按需加载
icons.<hash>.js        登录页图标
manifest.json          产物清单，服务端据此判定构建模式
```

文件名中的哈希只随内容变化，每次构建以实际输出为准。不再产出 `*.map`（见 6.3），产物里也没有任何 `/js/`、`/css/` 引用。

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

> 只保留最近一次部署记录，新的部署直接覆盖下表内容，不再累积历史。

### 2027-01-02（第四十七轮：库存调整流水 postingTime 统一 SQLite datetime('now')）

| 提交 | 内容 | 验证 |
| --- | --- | --- |
| `3118d4e` | postAdjustment 的 postingTime 原本以 `saved.created_at`（stock_adjustments 表 DEFAULT datetime('now')）为主，`|| new Date().toISOString().slice(0,19).replace('T',' ')` 为兜底。该兜底是流水过账路径中唯一的 Node 侧时间源，与其他过账（postInboundDoc/postOutboundDoc 均取自 `l.created_at || doc.created_at`）口径不一致，极端情况下同一秒的流水排序可能不稳定。由于 `saved.created_at` 始终由表 DEFAULT 填充，兜底属死代码，直接移除为 `|| ''`，与入库/出库过账的回退口径对齐 | `npm run check` 全绿（语法 81/0、tokens PASS、unused PASS）；`node tools/smoke.js` 13 项全过；构建模式部署，服务 active，index 200、/api/health 200 |
