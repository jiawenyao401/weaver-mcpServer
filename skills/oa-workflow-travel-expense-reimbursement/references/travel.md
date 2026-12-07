# 差旅报销

新建时，先按 [`oa-workflow-travel-expense-reimbursement`](../SKILL.md#新建前确认被报销人) 确认并核对被报销人。办理前按 [`oa-workflow-travel-expense-reimbursement`](../SKILL.md#核对报销模板) 核对差旅模板。下文工具的 `execution.dryRun:true` 用于预览。

| 步骤 | operation | 交给下一步的结果 |
| --- | --- | --- |
| 核对整批材料 | `oa.invoice.materials.check` | 已核实的票面事实及绑定原件的摘要 |
| 核对差旅发票专栏 | `oa.expense.invoice.preflight` | `invoiceFieldsVerified:true` |
| 按票面事实匹配可见票据 | `oa.invoice.match` | `matched` 与实体 `infoId`，或已完整查询后的 `absent` |
| 建待补差旅草稿 | `oa.expense.draft` | 同一环境的 `requestId` 及草稿回读 |
| 查目标差旅草稿 | `oa.expense.inspect` | `revision`、附件 ID 和票据引用 |
| 为目标草稿入库一张缺失的发票 | `oa.expense.invoice.save` | 已回读的票据实体 `infoId` |
| 为目标草稿核对或验真一张票 | `oa.expense.invoice.verify` | `verificationObserved:true`、`authenticityVerified:true`、`readback:"live"` |
| 把已核实的发票关联到草稿专栏 | `oa.expense.invoice.link` | 同一草稿的专栏回读和最新 `revision` |

## 新建差旅材料草稿

1. 核实本单归属与用户授权。行程日期范围取用户确认或申请单、行程单明确记载的行程；只有住宿、开票日期时保留待补。有本次材料时按 [`references/material-evidence.md`](material-evidence.md) 取得摘要和必要事实。
2. 用 `mode:"incomplete"`、`travelerName`、`applicationDate`、`reason`、`destination` 和 `fillApplicantOrganization:true` 办理。OA 服务核对申请单位和部门。确认行程日期后再传 `travelDates`。可将已确认的餐补和费用归属写入 `confirmedNotes`。
3. **本次新建且获准挂票时，一次调用 `oa.expense.draft`。** 支持件传 `{kind:"support",materialId,sha256}`。每张已有票面证据的 PDF 或 OFD 发票原件传 `{kind:"invoice",materialId,sha256,invoice,description}`，`invoice` 含格式、币种和逐项带页码与原文的四项票面事实。实报已确认才附 `claimedAmount`。给这一批一个稳定幂等键。组合操作内部校验材料、预检模板、查重、复用或入库、验真并将发票写入专栏，验真可能耗用额度。不要在其前后把这几步再单独调用一遍。无附件传 `materials:[]`。OFD 票面证据不足且已获准入库时，先建基础草稿，再按下方单票保存办理。仅获准建稿时记录待办票。
4. 以 `draftSaved:true`、`readback:"live"` 和 `requestId` 确认已存；另以 `workflowComplete:true` 和 `invoicesLinkedToDraft:true` 确认组合路径完成挂票。按 `pendingClaimCount` 报告待核实实报的票数。执行未决时保留原幂等键与 `executionId`，按下方恢复；单独授权的入库、验真以及在已有单上补票才选分段入口。正式提交走独立授权。

为同一单续填时，使用最新实时回执中的 `revision` 和 `travelRowIndices`。版本为空、回执为缓存、已有他人修改或需要了解当前缺项时，再用一次 `oa.expense.inspect`。版本冲突后核对变化，涉及他人改动时请用户决定。收款按获准来源办理；财务事实齐备才做完整保存。[`references/travel-payment.md`](travel-payment.md) · [`references/travel-complete.md`](travel-complete.md#补齐财务)

专栏预检通过只说明表单的票据字段可用，预览通过只说明离线输入可预览。线上准备用同一 OA 应用和操作者校验当前 profile 的流程绑定。收到 `OA_EXPENSE_BINDING_UNREADABLE` 或 `OA_EXPENSE_BINDING_MISMATCH` 时，按公共执行规则报告失败并结束本轮，等待配置维护者修复。

草稿返回人员校验错误时，按 [`oa-workflow/references/execution.md`](../../oa-workflow/references/execution.md#写入与恢复) 判断是否结束本轮或回查原执行。

### 命令与输入

MCP 宿主按当前步骤的 operation 选择已开放的原生工具并读取该工具的参数定义。`oa.expense.draft` 对应 `huaqing_oa_expense_draft`，工具前缀以宿主发现结果为准。组合建稿使用一个稳定任务键；已有单分段办理时，逐票入库、逐票验真和关联分别使用各自的稳定任务键，按 [`oa-workflow/references/execution.md`](../../oa-workflow/references/execution.md#写入与恢复) 直接调用和恢复。

专栏预检接收 `{}`，票据匹配接收已核实的 `number`、`date`、`buyer` 和 `totalAmount`，草稿检查接收 `targetRequestId`。同一 operation 的预览和写入使用同一业务 schema。使用宿主已核实的连接。

- 调用 `huaqing_oa_expense_invoice_preflight`，`arguments` 为 `{"input":{}}`，将本节的业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_invoice_match`，`arguments` 为 `{"input":{}}`，将本节的业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_expense_draft`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_expense_inspect`，`arguments` 为 `{"input":{}}`，将本节的业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_expense_invoice_save`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_expense_invoice_link`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。

## 为已有草稿入库或关联

先核对用户指定的差旅 `requestId`，用 `oa.expense.inspect` 确认草稿可编辑，再预检专栏。给它添加发票时按同一单号继续以下步骤。用户只要求入库或验真时，在相应阶段回读后结束。

### 入库、验真和关联

1. 取得同一草稿的票据实体 `infoId`。已有完整票面证据的 PDF 或 OFD 先按四项事实精确匹配票夹（票号、开票日期、购买方、票面合计）。已有唯一匹配实体可直接复用，指定的 `infoId` 须与匹配结果一致。查询完整且结果为 `absent` 时，用 `oa.expense.invoice.save` 传同一 `targetRequestId` 和带页码及摘录的单票 `material`。差旅 OFD 缺少可靠票面证据时，可直接传 `material:{kind:"invoice",source:"oa-ocr",materialId,sha256}`，让 OA 识别并按票面查重。以 `readback:"live"` 和返回的 `infoId` 继续验真，OA 取证模式同时返回 `facts`。[`references/material-evidence.md`](material-evidence.md)
2. 对拟关联的每张发票调用 `oa.expense.invoice.verify`，按单票验真规则判断结果。缺少实时验真通过证据时，保留同一草稿，停止本批专栏关联并报告该票的实际状态。[`references/travel-complete.md`](travel-complete.md#单票验真)
3. 拟关联的票均实时验真通过后，沿用目标草稿最近一次实时回读的 `revision`。版本缺失或存在变更时才调用 `oa.expense.inspect`。准备 `oa.expense.invoice.link`，传 `mode:"invoice-link"`、同一 `targetRequestId`、`expectedRevision`、逐票事实和费用说明。每票申领额不得超过票面总额。票面 100.00 元、本单已核实申领 80.00 元时，传 `totalAmount:"100.00"`、`claimedAmount:"80.00"`，差旅发票行显示 80.00 元。申领额未知时省略 `claimedAmount`，挂票后按 `pendingClaimCount` 告知用户待补张数。
4. 以 `linkedToDraft:true`、`authenticityVerified:true`、`preservedFieldsMatched:true` 和 `readback:"live"` 确认已关联。收到 `OA_EXPENSE_INVOICE_USAGE_UNKNOWN` 时，停止重试该批关联，报告 `error.details.issues` 中的占用字段路径和当前单号。网页可见性以同一环境与单号的网页核对为准。

## 读取或修订已有草稿

已有单缺少当前回读时，按给定单号执行 `huaqing_oa_expense_inspect` 可取得 `status`、`canEdit`、`revision`、`attachmentIds` 和 `referencedInvoiceIds`。同时需要判断行程或收款是否有漏填时，一次传 `{"targetRequestId":"单号","includeFillStatus":true}`。`fillStatus.travel` 和 `fillStatus.payment` 按 `dataIndex` 列出 `missing` 字段，空表返回空数组，收款明文留在 OA。用相同版本和返回的行号继续已获准的补写。非空金额、已登记选项和账户是否符合报销规则，仍以专用操作的验证与独立回读为准。

明确获准修改现有差旅草稿时，先用 `huaqing_oa_workflow_detail` 读取同一单号的当前表单值。用 `oa.expense.amend` 输入 `targetRequestId` 和 `updates`，只填写待改的事由 `reason` 或目的地 `destination`，每项包含原值 `expected` 和新值 `value`。原值或版本变动时先核实。实时回读改动及未修改字段后，报告结果和执行 ID。

- 调用 `huaqing_oa_expense_amend`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。

## 补写已确认的差旅行程

1. 需要核对缺项时，用一次 `oa.expense.inspect` 传 `includeFillStatus:true`，取得同一可编辑草稿的当前 `revision`、`travelRowIndices` 和各行待补字段。根据本次行程事实确定目标 `dataIndex`。仅在多行与用户行程仍无法对应、确需具体日期或地点原值时，再读已开放的流程详情。
2. 从本次行程材料或用户确认取得该段实际发生的地点、时刻、交通工具。时刻使用 `YYYY-MM-DD HH`，同一明细行的出发和到达应在同一自然日。仅有日期范围时，保留时刻待补。新草稿的 `travelDates` 写入事由文字。主表目的地明确对应本段到达地时，可沿用为该行的到达城市。用 `oa.city.search` 取得唯一城市的 `optionId` 和 `content`。县名未唯一匹配时向用户确认对应的市级选项。
3. 调用 `oa.expense.itinerary.fill`，传 `targetRequestId`、`expectedRevision` 和 `rows`。每行传 `dataIndex`，再传已确认且待补的 `departureTime`、`origin`、`arrivalTime`、`destination`、`transport`。城市使用 `{optionId,content}`。保留已有值、未知字段和财务金额。以 `itinerarySaved:true`、`preservedFieldsMatched:true` 和 `readback:"live"` 确认写入，沿用返回的 `revision`。

- 调用 `huaqing_oa_expense_itinerary_fill`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。

## 恢复原执行

按 `oa-workflow` Skill 的执行规则回查最后尝试的步骤。已有或可能已有专栏写入时，以关联回读为准。创建草稿的回读覆盖草稿阶段。

入库、验真、关联、行程或收款写入未决时，停止后续写入，用原 `executionId` 在同一 profile 查 `huaqing_operations_status`，并按原输入执行 `huaqing_operations_reconcile` 只读回查。上传回执的 `fileId` 只证明原件上传，票据实体以已核实的 `infoId` 为准。报告已证实的阶段、未决的步骤和原 `executionId`。恢复沿用原执行及任务键，禁止重复派发。

混合 `materials` 草稿继续沿原 `oa.expense.draft` 执行回查。新版回读若只证明基础草稿和原执行已派发的验真，按 `invoicesLinkedToDraft:false` 报告仍待关联。取得实时证据并确认原执行的资源占用已结清后，才在同一单号上办理后续步骤。发票专栏以 `workflowComplete:true`、`invoicesLinkedToDraft:true`、`readback:"live"` 一同确认。旧版回执沿用当时的执行契约。历史调用若明确需要原材料检查入口，沿用 `oa.expense.materials.check`。新任务读 [`references/material-evidence.md`](material-evidence.md)。

- 调用 `huaqing_oa_expense_materials_check`，`arguments` 为 `{"input":{}}`，将本节的业务 JSON 放入 `arguments.input`。

城市查询示例

- 调用 `huaqing_oa_city_search`，`arguments` 为 `{"input":{"query":"天津市"}}`。
