# 报销草稿的发票关联

`oa.expense.invoice.link`（`oa expense invoice link`）为既有差旅草稿追加已核实的发票实体，服务M3.2/M3.3。本动作独立于完整财务：缺少银行、收款或全部逐日行程时，仍可把真实发票放入专用发票栏，保持`businessComplete:false`。开发状态统一见[里程碑](../development-milestones.md)。

新建差旅任务由 [Workflow Skill 流程](expense-workflow.md)在草稿及逐票验真结果确认后调用独立关联操作。本文规定关联的输入、作用域与恢复契约。

输入为`{mode:"invoice-link",targetRequestId,expectedRevision,invoices}`。每票显式提供`infoId/number/date/buyer/totalAmount/description`；`claimedAmount`仅在本次含税申领额已确认时提供，限1–100张，ID及票号唯一；金额为两位小数字符串；提供申领额时须为明确正金额且不超过票面总额，未确认则省略。不从票面自动推定可报额。不需要银行、行程、费用分摊；不接受操作者、任意表单、HTTP路径或字段覆盖。

**差旅部分报销沿用华清已发布的填法。** `totalAmount` 始终取原票价税合计，用于核对票夹实体。差旅发票明细中，OA 页面标为「发票金额」的 `fpje`（`1261249637910462469`）填写本张票已核实的申领额。后续完整财务按这笔申领额分摊。

| 本单已核实的事实 | 挂票输入 | OA 草稿与回执 |
| --- | --- | --- |
| 票面 100.00 元，本次申领 80.00 元 | `totalAmount:"100.00"`、`claimedAmount:"80.00"` | 差旅发票行 `fpje="80.00"`，票夹实体仍按 100.00 元核对。 |
| 票面 100.00 元，本次申领额待核实 | `totalAmount:"100.00"`，省略 `claimedAmount` | 其余挂票条件满足时可关联票据，写请求省略该行金额。对本例单票，回执应为 `claimAmountsConfirmed:false`、`pendingClaimCount:1`。OA 回读空值或零默认都表示待补，若自动出现非零金额则执行保持未决，按原执行号回查。 |

**往返居住地是另一张模板。** 使用 `expenseType:"home-travel"` 时，`fpje`（`1261538251147984901`）保存票面，`sbje`（`1271869477153382401`）保存已核实实报。同一示例分别写 100.00 和 80.00。申领未知时可先挂票并写票面，`sbje` 留待核实。[往返居住地字段契约](home-travel-expense.md)

**业务接待报销**使用 `expenseType:"business-reception"` 选择已经核实的流程 `1253310704453410893` 及表单 `1253310704453410816`。`oa.expense.inspect` 返回 `revision` 和已有费用行 `expenseRowIndices`。对现有行挂票时，每票传对应的 `dataIndex`，省略时追加一行。用已验真的 `infoId` 写费用子表的「相关发票」`EinvoiceComponent`，并核对日期、购买方、说明及明确申领时的报销金额。已有不一致的值会阻止写入，省略 `claimedAmount` 时保留既有报销金额。逐项回读，核对其余字段保全。票据入库和验真沿用相同的 `expenseType`。[业务接待报销续办](../../skills/oa-workflow/references/drafts.md#业务接待报销续办)

先用 `oa.expense.inspect` 取得同一目标当前 `revision`。票据实体由[专用入库](invoice-save.md)保存，或由当前操作者票夹精确匹配并核实。只使用已证实的实体 `infoId`。用 `oa.expense.invoice.verify` 取得逐票实时验真通过结果。关联的准备与派发各自核对票据唯一可见、票面事实完全一致、未删除、未占用、已使用金额为零及实时验真通过。关联只读取验真证据。任何一张票的验真未通过或未确定均停止派发，保留草稿。

占用证据不足时返回 `OA_EXPENSE_INVOICE_USAGE_UNKNOWN`。其中 `error.details.issues` 可定位票池结果或票据详情记录中缺失或无效的字段路径，省略源值及票据信息。当前关联停止在派发前，保留已保存的草稿和已回读的入库结果。

```sh
huaqing schema oa.expense.invoice.link --format json
huaqing oa expense invoice link --dry-run --input '/absolute/invoice-link.json' --format json
huaqing operations prepare oa.expense.invoice.link --input '/absolute/invoice-link.json' --idempotency-key TASK_INVOICE_LINK --format json --non-interactive
huaqing operations apply EXECUTION_ID --input '/absolute/invoice-link.json' --yes --format json --non-interactive
huaqing operations status EXECUTION_ID --format json --non-interactive
huaqing operations reconcile EXECUTION_ID --input '/absolute/invoice-link.json' --format json --non-interactive
```

prepare只读，不上传或保存。实际写入仍要求当前任务授权与显式确认。direct `--yes --idempotency-key` 与prepare/apply共用执行器；MCP仅在allow-write下提供，不读取本地原件。

已核实的保存协议为POST `/api/workflow/core/paService/v1/saveFormData`，携带运行时精确userid、精确requestId及稀疏formData。只追加发票子表`1261248478487396359`，每张票同一正dataIndex的已知字段：`1261248478487396360`仅`dataOptions:[{optionId:真实infoId}]`，日期`1261248478487396361`、已确认时才写申领额`1261249637910462469`、购买方`1297967841852219392`、说明`1261490955110727680`。EInvoice option不发送content；旧源明确记录该值会导致上传发票栏为空。来源为xasp `travel_expense.py` build_form_data及`oa-travel-expense/references/pitfalls-form.md`，与既定完整差旅五字段相同。

目标要求固定模板、当前操作者创建、可编辑且待提交，输入 `revision` 须精确匹配。操作保全旧发票行、普通附件、人员、账户、金额、行程、未知字段、选项及物理行身份。独立和兼容混合材料调用使用同一专用票据关联协议。历史重复挂载需要定位同一原件及具体引用，再单独修正。新票行追加到既有发票行之后，成功以回读新行和未触数据为准。

以 `linkedToDraft:true`、`authenticityVerified:true`、`preservedFieldsMatched:true` 和 `readback:"live"` 确认本次关联。`revision` 为当前快照摘要。`cached` 只表示历史成功，`invoiceCount` 为本次新关联数。`claimAmountsConfirmed` 和 `pendingClaimCount` 标记申领额待补情况。未知格只允许省略、空白或零默认，非零自动填值需要另行确认。操作保留差旅草稿，`businessComplete` 恒为 `false`。

本地先持久化执行与步骤，再只派发一次 `link-invoice-data` 保存，按目标及票号摘要占用资源。输入、目标或元数据变化时拒绝旧计划。已关联的资源可转交同一目标的后续完整财务保存。丢回执或回查失败时，用原执行 `status` 和 `reconcile` 核实同一草稿的实际新行及表单保全。只读回查报告已证实的关联，验真字段仅按实际观测报告。历史未决状态和跨目标占用继续受原执行约束。禁止重建草稿、换键重写或重放关联。
