# 英文词典审查对照表

审查文件：

- `public/js/00-i18n-en.js`
- `public/js/00-i18n.js`

说明：以下修改建议以仓储/WMS 常用英语、界面简洁性和全项目术语统一为原则。未列出的英文文案暂未发现必须修改的问题。

## 一、建议优先修改

| Key | 原英文 | 建议改为 | 中文含义 | 修改理由 |
|---|---|---|---|---|
| `dash_comp_purchase_in` | `Purchase Inbound` | `Purchase Receipt` | 采购入库 | `Purchase Inbound` 是直译，仓储系统通常使用 `Purchase Receipt`。 |
| `dash_comp_misc_in` | `Misc Inbound` | `Misc. Receipt` | 零星入库 | 与 `Purchase Receipt` 保持“入库单/收货单”术语一致。 |
| `dash_comp_normal_out` | `Normal Issue` | `Normal Outbound` | 正常出库 | 项目其他位置使用 `Outbound`，应避免与 `Issue` 混用。 |
| `audit_val_purchase_in` | `Purchase inbound` | `Purchase receipt` | 采购入库 | 审计值也应与看板术语保持一致。 |
| `audit_val_misc_in` | `Miscellaneous inbound` | `Misc. receipt` | 零星入库 | 缩短文案并统一 `Receipt` 术语。 |
| `audit_val_normal_out` | `Normal issue` | `Normal outbound` | 正常出库 | 与 `Normal Outbound` 统一。 |
| `ret_new_type_stock_desc` | `Link a posted material issue doc and return returnable quantities` | `Link a material issue and return eligible quantities` | 关联领料出库单并按可退数量退库 | `return returnable` 重复且不自然；`eligible quantities` 更符合专业表达。 |
| `ibd_source_unit` | `Source Unit` | `Source Organization` | 来源单位 | `Unit` 容易被理解为计量单位；此处表示来源组织/单位。 |
| `ret_source_unit` | `Source Unit` | `Source Organization` | 来源单位 | 与入库页面统一。 |
| `ret_party` | `Party` | `Counterparty` | 对方单位 | `Party` 含义过宽；`Counterparty` 更适合业务往来对象。 |
| `dash_dir_return_in` | `Return-in` | `Return In` | 退库/退回入库 | `Return-in` 不是自然的界面标签。 |

## 二、单号及引用编号统一

建议全项目统一使用下面一套写法：

| 原英文 | 建议统一为 | 说明 |
|---|---|---|
| `Doc No` | `Doc No.` | 单据号，缩写后统一加句点。 |
| `Doc No.` | `Doc No.` | 保留。 |
| `Document No.` | `Doc No.` | 如果需要紧凑布局，建议使用缩写。 |
| `Ref No` | `Reference No.` | 引用单号/原单号，避免缩写不完整。 |
| `origin document` | `source document` | 全项目统一使用 `source document`。 |
| `source outbound doc` | `source outbound document` | `doc` 在正式提示中建议写完整。 |

涉及的典型文案建议如下：

| Key | 原英文 | 建议改为 |
|---|---|---|
| `ret_col_doc_no` | `Doc No.` | `Doc No.` |
| `ret_no` | `Doc No` | `Doc No.` |
| `obd_no` | `Doc No` | `Doc No.` |
| `ibd_no` | `Doc No` | `Doc No.` |
| `ret_ref` | `Ref No` | `Reference No.` |
| `obd_ref_hint` | `origin line` | `source line` |
| `ret_origin_hint` | `origin document` | `source document` |
| `ret_no_origin_hint` | `No source outbound doc` | `No source outbound document` |

## 三、建议缩短的长文案

以下文案语义基本正确，但在弹窗、卡片、表格或窄屏布局中偏长，建议采用短版。

| Key | 原英文 | 建议短版 |
|---|---|---|
| `q_an_rule_abc` | `Cumulative net outbound cost in descending order: A within 70%, B within 90%, the rest C; items with stock but no outbound are listed separately.` | `Outbound value: A ≤70%, B ≤90%, remainder C. Items with stock but no outbound are listed separately.` |
| `q_an_window_note` | `Period {start} ~ {end}, {days} days; average inventory is the mean of daily closing values.` | `Period {start}–{end}, {days} days. Average inventory uses daily closing values.` |
| `q_rcv_rule` | `Net taken = posted normal outbound qty − linked material-return qty; voided documents are excluded. Returns without an origin document are listed but not counted as returned.` | `Net taken = posted outbound − linked returns. Voided documents and returns without a source are excluded.` |
| `set_restore_confirm_msg` | `The selected backup will overwrite the current database and material images (documents, stock, users and everything else return to the backup point). Current data and images are backed up automatically first.` | `This backup will overwrite the current database and images. Current data is backed up first.` |
| `mat_batch_hint` | `Leave code blank to auto-generate by category prefix; category, name and unit are required; no duplicates within the batch; you can copy a range from Excel and paste it into the table` | `Leave code blank to auto-generate. Category, name and unit are required. Duplicates are not allowed.` |
| `set_lock_hint` | `Locking starts once consecutive failures reach the threshold; each further failure moves one step down the ladder, capped at the last step. Locking only blocks new sign-ins and never affects users already signed in.` | `The account locks after the failure threshold is reached. Further failures extend the lock. Existing sessions are not affected.` |
| `pu_confirm_msg` | `After confirmation the lines are locked and cannot be edited. Delivery progress is generated from the lines, and later inbound docs can be matched against this PO/contract. To undo: if no inbound exists, delete the PO in its detail view; if inbound already exists, correct or void those inbound docs first. Supplier and contract no. may be filled in after signing, and will sync to existing inbound and return docs.` | `After confirmation, lines are locked and delivery progress is tracked. Later inbound documents can be matched to this order. Correct or void related inbound documents before undoing.` |
| `st_stock_changed_hint` | `Continuing recalculates differences against the counted quantities ("count wins"), flattening any stock movements made by other documents during the stocktake. Continue?` | `Continue? Differences will be recalculated using the counted quantities. Movements made during the stocktake will be absorbed.` |
| `cv_notice` | `Variance comes from stock ledger costing: when quantity reaches zero but the book amount does not, the residual is absorbed by that ledger row and recorded here, traceable to its source document.` | `This variance is caused by residual ledger cost after stock reaches zero. It remains traceable to the source document.` |

## 四、盘点术语统一建议

当前主要使用 `Stocktake`，该词本身正确，但应在全项目保持一致。建议保留英式仓储术语：

| 原表达 | 建议统一为 |
|---|---|
| `Stocktake` | `Stocktake` |
| `Count physical stock` | `Count physical stock` |
| `stocktake lines` | `stocktake lines` |
| `Stock Count`（如后续新增） | 不建议与 `Stocktake` 混用 |

## 五、备份相关术语建议

| Key/场景 | 原英文 | 建议改为 |
|---|---|---|
| 自动备份标题 | `Automatic Backup` 或类似表达 | `Scheduled Backup` |
| `set_auto_desc` | `Runs on the chosen schedule and keeps only the latest backup` | `Runs on schedule and keeps the latest backup only` |
| `set_auto_note` | `Backup file: backups/auto-backup-latest.zip on the server (database + images), latest copy only.` | `Server file: backups/auto-backup-latest.zip (database + images). Only the latest copy is kept.` |
| 下载备份 | `Export a .zip backup` | `Download Backup`（按钮） / `Download a ZIP backup`（说明） |

## 六、统一规则

1. 入库统一优先使用 `Receipt`，不要同时混用 `Inbound` 和 `Receipt`。
2. 出库统一优先使用 `Outbound`；只有明确表示领料业务时才使用 `Material Issue`。
3. 来源单据统一使用 `source document`，不要混用 `origin document`。
4. 单号统一使用 `Doc No.`，引用单号统一使用 `Reference No.`。
5. 界面按钮和标签使用 Title Case；完整提示句使用 sentence case。
6. 按钮文字尽量控制在 1–3 个单词，说明文字尽量控制在 1–2 行内。
7. 同一业务概念在看板、列表、详情、审计日志中必须使用相同英文术语。

## 七、复核后新增问题

第二轮检查确认 key、占位符均完全一致，但发现以下英文仍值得调整：

| Key | 原英文 | 建议改为 | 问题 |
|---|---|---|---|
| `set_restore_ok_legacy` | `The legacy .db backup contains no material images: the database has been restored, material images were cleared, please re-upload them in Material Records. Automatic backup before restore: {name}` | `The legacy .db backup contains no material images. The database was restored, but material images were cleared. Please re-upload them in Material Records. Automatic backup: {name}` | 冒号后连接多个独立句，存在 comma splice；整体过长。 |
| `kicked_desc` | `Your account was just signed in on another device, so this session has ended.` | `Your account was signed in on another device. This session has ended.` | `was just signed in` 不自然，容易误解为系统替用户执行登录。 |
| `mat_opening_locked` | `This material already has stock movements, so opening qty/price are locked...` | `This material has stock movements, so opening quantity and price are locked...` | `qty` 出现在说明句中偏缩写；`quantity` 更专业清晰。 |
| `ibd_corr_prefill_hint` | `Only misc inbound allows price edits...` | `Only miscellaneous receipts allow price edits...` | `misc inbound` 与前文推荐的 `Misc. Receipt` 不一致。 |
| `ibd_create_gate_hint` | `Fill in the source unit or remarks...` | `Enter the source organization or remarks...` | 应与 `Source Organization` 字段名称一致。 |
| `obd_ref_hint` | `Reference price is estimated from the current weighted average / source line...` | `Reference price is estimated from the current weighted average or source-line price...` | 斜杠不够正式；`source line` 缺少价格对象。 |
| `st_scope_mode_all_hint` | `Full warehouse count: generate every material with stock history...` | `Full warehouse count: include all materials with stock history...` | `generate every material` 不够自然；`include` 更符合列表生成语义。 |
| `set_cv_op_desc` | `...new variances accumulate from zero.` | `...new variances are accumulated from zero.` | 被动语态更准确，避免误解为手工累加。 |

复核结果：中英文均为 **1599 个 key**，缺失 key 为 0，变量占位符不一致为 0。当前主要剩余工作是按本表统一英文术语并压缩超长说明文案。

