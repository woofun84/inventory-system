# 成本核算规则

> **读者**：维护者、财务核对人员、二次开发者。  
> **内容范围**：定点数值存储、移动加权平均算法、成本依据回退、负库存拦截、成本差异处理与核对方法。  
> **基准**：唯一实现位于 `server/services/costing.js`，本文描述其对外表现。

所有成本相关行为的权威参考。数值比例、舍入规则、核算顺序、移动加权平均公式、尾差处理等均以此为准，不得在其他模块另行实现一套成本计算逻辑。

## 数据来源与边界

成本核算的唯一实现是 `server/services/costing.js`；定点换算在 `server/services/units.js`，数据库出入口换算在 `server/services/scaled-db.js`，可用量校验与库存汇总在 `server/services/stock.js`。

- `stock_ledger`（库存流水）是历史核算的权威依据，`stock_balance` 只是最新快照。
- 流水与余额只由 `costing.js` 写入，其他模块不得直接改余额。
- 业务单据上的成本字段（`outbound.cost_price`）在重算时被被动回写，仅用于展示与核对，不参与成本推导。
- 可用库存一律读 `stock_balance`，不用「期初 + 累计入 - 累计出」另算一套。

## 数值存储与舍入

所有数量、单价、金额在库里都是整数定点，计算全程 BigInt：

| 类型 | 比例 | 小数位 | 示例 |
| --- | --- | --- | --- |
| 数量 | `1e6` | 6 | 存 `1500000` 表示 1.5 |
| 单价 / 均价 | `1e8` | 8 | 存 `12345678` 表示 0.12345678 |
| 金额 | `1e2` | 2 | 存 `12345` 表示 123.45 元 |

- 舍入统一 ROUND_HALF_UP，负数按绝对值对称（`units.roundDiv`）；`toScaled` 按十进制字符串取第 n+1 位判断进位，非法数字抛 `INVALID_NUMBER`（400）。
- 行金额：`amount = roundDiv(qty × price, 1e12)`，先乘后除，只舍入一次。
- 结存均价：`avg = roundDiv(balance_amount × 1e12, balance_qty)`，`balance_qty = 0` 时均价为 0。
- 单据上的金额是 SQLite 生成列：`inbound.amount`、`outbound.cost_amount`、`order_lines.order_amount`，定义为 `CAST(ROUND(qty * price / 1000000000000.0) AS INTEGER) STORED`，只服务单据展示；成本一律以流水为准。
- `scaled-db.js` 按**列名**换算（`QTY_COLS` / `PRICE_COLS` / `AMOUNT_COLS`）：命名参数按参数名，位置参数按 INSERT 列顺序或 UPDATE SET 列名解析，`ON CONFLICT DO UPDATE SET` 中的位置参数也会解析，解析不了直接抛错（不静默写错数据）。
- 换算只认登记过的列名，聚合别名不会被识别：`SUM(l.qty) AS qty_in` 可以，`SUM(l.qty) AS r` 不行（需要手工 `/ 1e6` 还原）。新增数量/单价/金额列必须同步登记到上述集合。
- 上界：`fromScaled` 仍经 `Number` 转换，超过 `2^53` 会丢精度，约当数量 > 9e9 件、单价 > 9e7 元、金额 > 9e13 分时触发；常规业务远达不到。

## 流水与余额

| 表 | 定位 | 关键列 |
| --- | --- | --- |
| `stock_ledger` | 成本核算权威依据，按物料记录每一笔数量与金额变动 | 见下 |
| `stock_balance` | 最新余额快照，由 `recomputeFrom` 结尾刷新 | `stock_qty` / `stock_amount` / `avg_cost` / `last_posting_sequence` |

| 字段 | 取值 |
| --- | --- |
| `source_type` | `inbound`（含采购/零星入库、采购/零星退货）、`outbound`（正常出库、领料退库）、`adjust`（盘盈/盘亏）、`opening`（期初结存） |
| `business_type` | 中文业务类型，如「采购入库」「零星退货」「正常出库」「领料退库」「盘盈」「期初结存」 |
| `qty_in` / `qty_out`、`amount_in` / `amount_out` | 均为正数，方向由列区分；调整流水按差异正负落到 `qty_in` 或 `qty_out` |
| `unit_cost` | 本笔实际计价单价（出库/盘亏由核算写入，入库为行价） |
| `balance_qty` / `balance_amount` / `balance_avg_cost` | 该笔核算后的结存快照 |
| `status` | `active` / `voided`；作废流水的结存快照是历史值，不参与累计 |
| `cost_basis` | 成本依据标记，见「成本依据」一节 |
| `correction_of`、`return_source_line_id` | 更正链、退库对应的原出库行 |

## 核算顺序

同一物料内固定按「业务日期 → 过账时间 → 流水 id」的顺序核算，并固化为 `posting_sequence`：

- `posting_time`：入库/出库取明细行 `created_at`，回退单据 `created_at`；调整取 `stock_adjustments.created_at`（表 DEFAULT `datetime('now')`）；期初固定 `1970-01-01 00:00:00`，永远排在第一位。所有 `posting_time` 一律源自 SQLite `datetime('now')`，不使用 Node 侧 `toISOString()`，保证排序口径统一。
- 更正单不排到当天末尾：`postInboundDoc` / `postOutboundDoc` 接受 `anchor`，沿用原单的 `business_date` 与 `posting_time`，在原核算位置生效。
- 新流水不追加到末尾：`settle()` 重新定位插入点，`renumberFrom` 重排该物料从插入点起的序号，`recomputeFrom` 重算其后的全部有效流水。补录历史单据也能得到正确成本。

## 移动加权平均

| 业务 | 入账规则 |
| --- | --- |
| 入库（采购入库、零星入库） | 按**行价**入账：`amount_in = qty_in × 行价`，不取当前均价 |
| 采购退货、零星退货 | 出库方向（`qty_out`），按**原入库行价**冲减：`amount_out = qty_out × 原单价`，不重新取均价 |
| 正常出库 | 按**核算时点结存均价**：`unit_cost = 当时 avg`，`amount_out = qty_out × avg` |
| 领料退库（有原单） | 入库方向（`qty_in`），单价取原出库行实际成本（见下） |
| 领料退库（无原单） | 入库方向，单价按「当前均价 → 历史均价 → 无依据」回退 |
| 盘盈 / 盘亏 | 盘盈按回退规则取价，盘亏按当前均价冲减 |

每笔核算后：

```
balance_qty    += qty_in - qty_out
balance_amount += amount_in - amount_out
balance_avg     = roundDiv(balance_amount × 1e12, balance_qty)   // balance_qty = 0 时取 0
```

有原单领料退库的取价顺序（`recomputeFrom` 内）：

1. 原出库行在本次重算范围内且已算过 → 用重算后的实际计价单价；
2. 否则读原出库行最新有效流水的 `unit_cost`；
3. 再否则读 `outbound.cost_price`；
4. 都取不到时退化为当时结存均价（可能为 0，不写 `cost_basis`）。

出库/退库行的实际计价单价会回写到 `outbound.cost_price`（`cost_amount` 是生成列），单据详情与按成本统计都读这个值。

## 成本依据 cost_basis

出库 / 盘盈 / 无原单退库需要取成本而结存不足以提供均价时，按优先级回退，并把结果写进 `cost_basis`：

| 取值 | 条件 / 出现场景 |
| --- | --- |
| `CURRENT_AVG` | 当时结存数量 > 0：无原单领料退库、盘盈取当前移动加权平均；盘亏固定按当前均价冲减 |
| `HISTORICAL_AVG` | 结存为 0，但历史上出现过正库存：回退最近一次正库存的结存均价 |
| `NO_BASIS` | 从未有过正库存：按 0 成本入账，必须显式确认 |
| 空字符串 | 入库、采购/零星退货、正常出库、有原单领料退库：成本有明确来源或就是当时均价，不需要回退标记 |

- `NO_BASIS` 未确认时抛 `NO_COST_BASIS`（400），`details` 带物料编码、来源单据号、业务类型。
- 确认开关：出库过账带 `accept_no_basis: true`（需 `outbound:no_basis`），盘点确认/差异更正带 `accept_no_basis: true`（需 `stocktake:no_basis`）；无授权返回 `NO_BASIS_FORBIDDEN`，确认后额外写一条 `accept_no_basis` 审计。
- 只有本次过账新插入的流水会拦截（`settle` 传入 `strictIds`）；历史行重放遇到 `NO_BASIS` 不阻断其他单据。

## 各业务场景计价汇总

| 场景 | 单价来源 |
| --- | --- |
| 采购入库、零星入库 | 入库行单价（价格可手填或从采购明细/期初价推导） |
| 采购退货 | 原入库行单价；确认时强制比对，不一致抛 `RETURN_PRICE_MISMATCH` |
| 零星退货 | 原零星入库行单价 |
| 正常出库 | 当时结存均价 |
| 领料退库（有原单） | 原出库行实际成本，不写 `cost_basis` |
| 领料退库（无原单） | 当前均价 → 历史均价 → `NO_BASIS` |
| 盘盈 | 当前均价 → 历史均价 → `NO_BASIS` |
| 盘亏 | 当前结存均价 |
| 期初结存 | 物料 `opening_price`，保存物料时即写入 |
| 已过账入库改价（补价） | 原地改流水 `unit_cost` 后重算，见「重算与期初」 |

## 负库存

- 出库前置校验 `validateOutboundStock`：同批次同物料按 1e6 定点累计需求，超过可用量即拒绝，`details` 返回 `requested` / `available` / `shortfall`（`stockError`）；采购/零星退货走 `validateInboundReturnStock`，只校验负数行。
- 可用量取 `stock_balance.stock_qty`（编辑时排除自身：出库加回旧数量，已过账入库减回旧行数量）。口径是「不足即拒绝」，**没有强制放行**：历史遗留负数只能先补账再出库。
- 核算层兜底：`recomputeFrom` 中任一有效流水核算后 `balance_qty < 0`，抛 `INSUFFICIENT_STOCK`（400），整笔业务（含更正重算）回滚。
- 过账 / 更正确认 / 盘点确认都在 `BEGIN IMMEDIATE` 事务内重读状态、可退量与可用量，校验与写流水同一临界区；并发写冲突转 `DB_BUSY`（409），单据被抢先处理转 `DOC_STATE_CHANGED` / `STOCKTAKE_STATE_CHANGED`（409），都不会留下部分写入。

## 尾差与成本差异

数量归零时金额必须归零。触发条件是 `balance_qty === 0` 且 `balance_amount !== 0`（残值可正可负）：

1. 残值 `tail = balance_amount` 并入**触发清零的这笔流水**（该笔有出库量加到 `amount_out`，否则加到 `amount_in`）。
2. 不回头篡改历史单价，只调整本笔金额。
3. 残值写入 `cost_variances`，绑定 `ledger_id`、来源单据/行、`qty`、`unit_cost`、本笔核算前的结存均价 `avg_cost`、`amount`，并按要求记录 `reason`：
   `inbound`、`purchase_return`、`outbound`、`return_in`、`adjust`、`opening`、`other`（重算修正时记 `recalc`）。
4. `inventory_recalc_logs` 写一条 `kind='tail-diff'`，`task_id = tail:{code}:{seq}`，同一笔只记一次。

差异台账的维护口径：

| 情形 | 处理 |
| --- | --- |
| 平时残值不为 0 | 保持一条 `status='open'` 记录（部分唯一索引 `(ledger_id) WHERE status='open'`） |
| 未结转金额 = 当前残值 − 该流水已结转合计 | 计算 `openAmount`，为 0 时删除未结转记录 |
| 已结转后残值变化 | 只把增量写成新的 `open` 记录，已结转快照不动 |
| 重算后不再清零（补录/更正） | 撤销未结转记录；已结转的自动生成负数差异冲回 |
| 流水作废 | 同上，撤销未结转、已结转冲回，作废流水不再产生残值 |

期末结转 `POST /api/settings/cost-variance/settle`（需 `settings:ops`）把当前 `open` 记录批量置为 `settled`，写入 `settle_batch`（`CV-时间戳`）与 `settled_at`；只改状态，不动库存数量、金额与均价。查询走 `GET /api/cost-variance?status=open|settled`（`dashboard:view`，最多 500 条；无 `price:view` 时不下发单价、均价、金额）。

## 重算、重建与期初

| 能力 | 行为 |
| --- | --- |
| `settle(code, ledgerIds, opts)` | 定位新流水插入点 → `renumberFrom` → `recomputeFrom`（带 `strictIds`） |
| `recomputeFrom(code, fromSequence, opts)` | 起点之前的结存取一条查询恢复（含最近正库存均价回查），逐笔重放：重算金额与均价、回写出库成本、拦负库存、处理尾差与差异撤销，最后刷新 `stock_balance` 并使库存汇总缓存失效 |
| `renumberFrom(code, fromSequence)` | 按「业务日期 → 过账时间 → id」重排该物料的 `posting_sequence`，只更新有变化的行 |
| `voidDocLedger(sourceType, docNo, { recompute })` | 单据流水置 `voided`，返回受影响物料与核算位置 `anchor`；`recompute: false` 用于更正重开，等新单落位后一次重算 |
| `postInboundDoc` / `postOutboundDoc` | 生成入库/出库类流水并 `settle`；支持 `anchor` 在原单核算位置生效 |
| `postAdjustment` / `updateAdjustment` / `voidAdjustment` | 盘点调整的写、原地覆盖更正、作废（覆盖式更正保持原核算位置，不产生成对反向流水） |
| `syncOpeningLedger(code, qty, price)` | 保存物料时在同一事务内同步期初流水：数量为 0 删除期初流水并重算；已存在则原地改数量/单价；否则按 `1970-01-01` 插入 |
| `hasNonOpeningLedger(code)` | 是否存在期初以外的流水（含已作废），用于锁定期初字段 |
| `ensureOpeningBalances()` | 启动与「只清业务数据」后的兜底：给有期初数量的物料补一条期初流水，重复执行不重复插入 |
| `updateInboundPrices(docNo, changes, opts)` | 补价：原地改入库流水 `unit_cost`，从该单在该物料的最早序号起重算，并写 `kind='price-recalc'` 日志 |
| `captureBalances()` / `logCorrection({...})` | 重算前后结存快照与更正留痕（`kind='void-reopen'` / `'void-only'`，成功与失败都记） |

- 没有「全量重建」函数：重建路径是「只清业务数据」（`settings:ops`，确认短语「清空」）后由 `ensureOpeningBalances()` 重出期初流水。
- 期初的日常入口是保存物料（`PUT /api/materials/:code` 等）→ `syncOpeningLedger()`，保存完成余额即可由流水推导。
- 期初锁定：物料已有期初以外的流水后，再改期初数量或单价返回 409 `MATERIAL_OPENING_LOCKED`；判定在写事务内完成。
- 补价只改单价不改数量，因此不调用 `renumberFrom`，直接从最早受影响序号 `recomputeFrom`；后续流水单价确实变化时逐行写 `kind='cost-change'`（`task_id` 形如 `cost-change:{code}:{seq}:{old}->{new}`）。采购单改价会同步已过账的入库/退货单，零星入库更正改价会同步下游退货单（草稿直改价，已过账走 `updateInboundPrices`）。

## 作废与更正对成本的影响

- 作废：原单流水 `status='voided'`，从锚点起重算，余额与后续成本自动回滚；流水保留可追溯。
- 更正重开：原单作废 + 新单（`-R1` / `-R2`）在同一事务内落位，`correction_of` 记录原单号，修订号不占用正常流水序号；草稿重开阶段先不重算，避免中间态被重复计算。
- 更正导致的冲突整笔回滚：任一时点结存为负 → `INSUFFICIENT_STOCK`；已确认下游退货量超过更正后新数量 → `RETURN_EXCEEDS_CORRECTED_QTY`；原单状态被抢先改变 → `DOC_STATE_CHANGED`。
- 更正改价只对零星入库开放，其余类型的更正单价只读（沿用原行价或来源价）。审计详情带 `price_changes`（原价 / 新价）、`balance_after`（重算后结存）、`synced_return_lines`（同步改价的退货行数）。
- 盘点：确认时按「实盘 − 确认时账面」生成 `adjust` 流水，差异为 0 不生成；已确认盘点单的行级「差异更正」走覆盖式更新，账面始终只保留一条 `adjust` 流水，差异归零则作废该调整，重复提交相同实盘返回幂等结果（不新增流水）；每次生效写一条 `stock_adjustment_versions` 版本记录。盘点期间账面被改动时先返回 `STOCK_CHANGED`，确认后带 `force` 重试。

## 核对建议

```sql
-- 数量 / 金额：余额应等于有效流水累计，且数量为 0 时金额必须为 0
SELECT b.code FROM stock_balance b
LEFT JOIN stock_ledger l ON l.code=b.code AND l.status='active'
GROUP BY b.code
HAVING b.stock_qty <> COALESCE(SUM(l.qty_in-l.qty_out),0)
    OR b.stock_amount <> COALESCE(SUM(l.amount_in-l.amount_out),0)
    OR (b.stock_qty = 0 AND b.stock_amount <> 0);

-- 负库存：任一有效流水核算后为负即异常
SELECT code, MIN(balance_qty) AS min_bal FROM stock_ledger
WHERE status='active' GROUP BY code HAVING MIN(balance_qty) < 0;
```

- 台账核对：`GET /api/ledger/:code`（`query:view`）按流水返回本笔单价、金额与结存，`closing_*` 取最后一条有效流水；出库行 `cost_price` 应等于该行最新有效流水的 `unit_cost`（`cost_amount` 是生成列）。
- 成本异常排查顺序：`cost_variances`（尾差与结转）→ `inventory_recalc_logs`（`cost-change` / `tail-diff` / `price-recalc` / `void-reopen` / `void-only`）→ 对应 `stock_ledger` 行的 `cost_basis` 与 `posting_sequence`。
- 汇总口径：累计入库/出库不含期初（`source_type<>'opening'`），且只统计 `active` 流水。
- 盘点核对：`adjust` 流水的数量应等于该行 `diff_qty`；多次覆盖更正只保留一条当前有效流水。

## 相关文档

- [开发文档](development.md)：目录结构、数据库表、服务层与接口一览
- [业务说明](business.md)：各模块流程、单据状态机、作废与更正重开
- [安全设计](security.md)：权限模型、价格脱敏、会话与审计
- [部署与运维](deployment.md)：运行模式、备份恢复与运维操作
- [界面规范](ui.md)：页面结构、交互与展示约定
- [项目说明](../README.md)
