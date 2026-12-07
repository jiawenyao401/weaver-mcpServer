---
name: oa-workflow-commuting-expense-reimbursement
description: 往返居住地缺项 oa.expense.inspect 传 expenseType:"home-travel"。按实际行程创建或续填往返居住地报销草稿，处理发票、实报和收款。
---

# 往返居住地费用报销

「把这几张票汇总到我的往返居住地草稿」走个人往返居住地费用报销。票数和汇总金额都是这张草稿的填写内容。用户明确指名「往返居住地费用汇总报销」这一模板时，告知该模板当前业务范围外并结束办理。仅问有哪些流程时读取流程目录。[`oa-workflow/references/read-workflow.md`](../oa-workflow/references/read-workflow.md#按关键词查流程)

**只查已有草稿的行程及收款缺项**时直接调用 `oa.expense.inspect`。MCP 的 `input` 传原单号 `targetRequestId`、`expenseType:"home-travel"` 和 `includeFillStatus:true`。同一次读取的 `data.fillStatus.travel`、`data.fillStatus.payment` 按行返回 `dataIndex` 和 `missing`，可直接答复。

**新办带票草稿。** 先用本次用户已确认的报销人、实际行程数和日期。用户说三票属同一行程就建一行，票夹仍保留三张票。用 `oa.file.inspect` 一次取得本批摘要。行程事实按当前原件取证一次，无法核实的时刻留待补。新建意图明确时直接用 `oa.expense.home.draft` 保存已知内容，只有发票时传 `materials:[]`。取得 `requestId` 和 `formUrl` 即向用户显示「打开 OA 草稿」，后续沿用该单号。草稿列表、个人记忆和历史单据不能用来定位本次新单。

每张发票用 `oa.expense.invoice.save` 入库。缺票面四要素时传 `material:{kind:"invoice",source:"oa-ocr",materialId,sha256}`，该操作自带识别、查重和入库。用返回的 `infoId` 和 `facts` 逐票 `oa.expense.invoice.verify`，再一次 `oa.expense.invoice.link` 挂入同单。三步都传 `expenseType:"home-travel"`。MCP 直接写调用用 `input` 装业务字段，另传 `execution:{confirm:true,idempotencyKey:"本任务本步骤稳定键"}`。已确认且符合规则的费用、张数、行程和收款可合并为一次 `oa.expense.home.fill`。[`references/home-travel.md`](references/home-travel.md)

**接回中断的草稿。** 取本任务最近一次回执的单号，调用一次上述带缺项的 `inspect`。用 `data.formUrl`、`referencedInvoiceIds`、`fillStatus.recordedTotalAmount` 恢复当前进度。记录已挂的票，跳过对应入库、查验及挂票。按 `missingSections` 和每行的 `missing` 列出缺项。`payment` 整段缺失表示收款尚待填写。缺到达时间或收款来源时，把链接、已填金额和待补项一起交给用户，本轮到此结束。待用户补充后再续填。收款信息只用本次私密确认或获授权的同人归档 OA 来源。
