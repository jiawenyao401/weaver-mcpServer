# 往返居住地费用报销

用户指定了被报销人就复用该姓名，代报时申请人使用当前 OA 操作者。用本次会话的原件路径与已确认事实办理。已有目标草稿时直接续填同一 `requestId`。模板绑定由部署配置提供。[`oa-workflow-commuting-expense-reimbursement`](../SKILL.md) · [`oa-workflow/references/execution.md`](../../oa-workflow/references/execution.md)

1. **核对行程与原件。** 用 `oa.file.inspect` 先把材料交给服务，再传 `{"materialIds":["MATERIAL_ID"]}` 取得摘要。若 AgentOS 把本次附件标为 `attachments/<完整文件名>`，且当前宿主附件根目录已确认为 `/opt/data/attachments`，直接核对该根目录下的同名原件。其他宿主使用所给的文件绝对路径。同批原件一次定位，按任务、摘要和宿主解析器版本复用原文证据。Word 仅作附件时直接保留原件，无附件跳过此步。对每个不同地点调用一次 `oa.city.search`，唯一且未截断时选同一记录的 ID 和名称。县名无匹配时保留原文并请用户确认 OA 市级选项。出发地、票面到达地和被报销人居住地分别核实。用户只说“容城到天津”时已给出目的地，仍需确认本人居住地。开票日、申请日期和实际出行时刻分别取证。两张同方向车票分别保留原方向和各自乘客、日期、发车时刻；只按已确认的实际行程建行。同车同行多人不等于一人多段。缺到达时刻就留空，不把发车时刻抄作到达，不倒置第二张票制造返程。保存可核实的字段后集中询问仍缺的事实。中文铁路票需要提取站名和出发时刻时，在已验证的宿主按票页调用现成命令 `/opt/hermes/.venv/bin/python -m pymupdf gettext -pages 1 -mode simple -output RESULT PDF`（`RESULT` 用本任务私有临时文件，`PDF` 用当前原件）。只取票面业务字段。票据识别仅提供票号、开票日、购买方和价税合计。原件无到达时刻时直接列为待补。[`oa-workflow-travel-expense-reimbursement/references/material-evidence.md`](../../oa-workflow-travel-expense-reimbursement/references/material-evidence.md)
2. **新建一次或接回原单。** 新建用 `oa.expense.home.draft`，传 `expenseType:"home-travel"`、`mode:"incomplete"`、`reimburseeName`、`applicationDate`、`reason`、`trips` 和 `materials`。组织从当前申请人的 OA 部门和单位自动核验。普通支持材料用 `kind:"support"`，只有发票时用空普通材料列表并保留每张发票，立即继续下一步。以 `draftSaved:true` 和 `readback:"live"` 取实际单号、链接及当前 `revision`、`travelRowIndices`。已有单号缺当前版本、缓存回执或需要核对最新缺项时用 `oa.expense.inspect` 传 `{"expenseType":"home-travel","targetRequestId":"原单号"}` 取得 `revision` 和 `travelRowIndices`。
3. **将每张票挂入同一张单。** 在所有模板相关的票据操作传 `expenseType:"home-travel"`。挂票时 OA 服务会校验专栏。单独排查模板或查找既有票据时，可分别使用 `oa.expense.invoice.preflight`、`oa.invoice.match`。已有 PDF 或 OFD 发票原件、仍缺可核实的票面字段时，直接用 `oa.expense.invoice.save` 传 `expenseType:"home-travel"`、`targetRequestId` 及 `material:{kind:"invoice",source:"oa-ocr",materialId,sha256}`。CLI 用一次上传取得 OA 票面、查重和保存，使用实时回执的 `infoId` 和 `facts` 继续验真及关联。同键重放返回缓存回执，若四项票面事实已不在上下文，使用原输入和原 `executionId` 调用 `operations.reconcile` 只读取回。其他新票用 `oa.expense.invoice.save` 传 `targetRequestId` 和已核对的 `material`，完成上传和保存型 OCR，取得真实 `infoId`。精确匹配的既有实体可直接核验。用 `oa.expense.invoice.verify` 验真。入库和验真都不修改目标表单，可沿用本单最近的实时 `revision`，用 `oa.expense.invoice.link` 传 `targetRequestId`、`expectedRevision`、`mode:"invoice-link"` 和 `invoices`。逐票填写 `infoId,number,date,buyer,totalAmount,description`，实报已确认时加 `claimedAmount`。发票专栏分别保存票面和实报。OCR 预览回执 `invoiceSaved:false` 表示仍须办理入库。按实际结果列出已挂、被拒及仍需核实的票。[`oa-workflow-travel-expense-reimbursement/references/travel.md`](../../oa-workflow-travel-expense-reimbursement/references/travel.md#入库验真和关联)
4. **补行程、资金与收款。** 使用 `oa.expense.home.fill`，传原单号 `targetRequestId`、最近的 `expectedRevision`。可按实际需要合并以下输入。挂票后取挂票实时回执的 `revision`，补写后沿用补写回执的版本。出现版本冲突时读取一次当前单据核对变更；涉及他人修改时请用户决定。

| 业务输入 | 适用方式 |
| --- | --- |
| `fillApplicantOrganization:true` | 补旧草稿空缺的申请单位与部门。 |
| `rows`、`reason`、`applicationDate` | 每行携带本单实时回执或 inspect 核实的 `dataIndex` 和本次确认的行程字段。更正旧值前核对原单及用户意图。 |
| `finance.basis` 为 `eligible-rail` 或 `eligible-flight` | 已核实报销人、实际行程、旧 OA 标准内铁路车票或经济舱机票且无住宿时，按每行的 `dataIndex`、`ticket:{infoId}` 核算。明确低于票面的实报用 `ticket.amount`，归属及资格均已核实的退改费逐票放入 `associatedFees`，与正票分项记账。仅确认同程时先挂票，未核实的费用保持待补。要求按二等座但缺少对应实报数额时，保留待补。 |
| `finance.policyConfirmed:true` | 用于费用归属、可报金额均已有依据的情形。自动核算返回冲突时，按提示核对当前行。只有本次另有明确的分项与金额依据才能选择这一模式。传 `rows` 和 `total`，每行含 `dataIndex,total,invoiceClaims` 和实际分项，`invoiceClaims` 按 `infoId,amount` 分配。通行费 6.33 元可先挂票，在归类或资格未明时保留其票面和待补事项。 |
| `payments` | 本次私密确认的 1–20 行收款分配。每行提供 `{payee,bank,account,amount}`，账号用字符串，`amount` 用正的两位小数字符串。合计等于同次 `finance` 核实的总额，或本单已有的已核实报销总额。已有收款行按原顺序对应。 |
| `payment`、`sourceRequestId`、`paymentFromHistory:true` | 单行继续使用同一被报销人本次私密确认的 `{payee,bank,account}`、指定可用的同人归档单，或明确授权查询同人历史。 |

四种收款来源每次只选一种。已有收款行冲突时保留原值。收到 `OA_EXPENSE_PAYMENT_SOURCE_REQUIRED` 或缺已确认的分配时，把草稿链接交给用户私密补录，或请用户指定同人的可用归档单。账户原文留在获准的私密输入和 OA。回执仅展示脱敏状态。

MCP 读写都用 `arguments.input` 装业务对象，直接写另传 `arguments.execution`，包含确认和本步骤稳定幂等键。按同一单号、原链接和实时回读的待补项向用户报告。用户只请求报销草稿时可以在 OA 打开核对。已派发结果不明时用原执行查状态和恢复。[`oa-workflow/references/execution.md`](../../oa-workflow/references/execution.md#写入与恢复)

- 调用 `huaqing_oa_city_search`，`arguments` 为 `{"input":{"query":"天津市"}}`。
- 调用 `huaqing_oa_expense_home_draft`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_expense_home_fill`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。
