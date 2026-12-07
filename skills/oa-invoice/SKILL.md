---
name: oa-invoice
description: OA 发票文件与票据实体。按票号查票夹，按 infoId 读详情，用 OA 从 PDF 或 OFD 原件识别票面字段，或单独上传取得文件回执。为报销单入库、验真或关联发票走 oa-workflow-travel-expense-reimbursement。
---

# OA 发票与票据

先加载 [`huaqing-shared`](../huaqing-shared/SKILL.md) Skill，按其中的共用规则固定已登录的 OA profile 和授权操作者。按用户要的产物区分发票文件、票据实体与报销单。

| 想做什么 | MCP 工具 | 按需读 |
| --- | --- | --- |
| 按完整 20 位票号查询操作者可见的票据池 | `huaqing_oa_invoice_query` | [`references/read-invoices.md`](references/read-invoices.md#按票号查询) |
| 已知票据实体 `infoId`，读取这张票 | `huaqing_oa_invoice_inspect` | [`references/read-invoices.md`](references/read-invoices.md#按票据-id-读取详情) |
| 从 PDF 或 OFD 原件取得 OA 识别的票面字段 | `huaqing_oa_invoice_recognize` | [`references/upload-original.md`](references/upload-original.md#识别原件票面) |
| 单独上传一份发票原件，取得 `fileId` | `huaqing_oa_invoice_upload` | [`references/upload-original.md`](references/upload-original.md#上传原件取回执) |
| 给报销草稿保存发票、验真或填写发票专栏 | `oa-workflow-travel-expense-reimbursement` 或 `oa-workflow-commuting-expense-reimbursement` | 读取对应业务分支 |

普通支持材料的单独上传使用 `oa-file`。用户只给出发票文件且用途不明时，先确认要票面字段、文件回执、票据查询还是办理报销。

已取得当前任务的原件摘要和逐页证据时直接复用。原始 PDF 或 OFD 仍缺票面字段且已获准 OA 识别时，可用 `oa.invoice.recognize`。已在办理差旅草稿的 OFD 发票，或往返居住地草稿的 PDF/OFD 发票时，直接在该草稿的 `oa.expense.invoice.save` 中传 `source:"oa-ocr"` 一次识别、查重并取得入库回执。
