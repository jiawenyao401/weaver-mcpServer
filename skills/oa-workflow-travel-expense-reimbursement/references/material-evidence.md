# 核对报销材料与票面证据

1. 按 [`oa-file`](../../oa-file/SKILL.md#核对原件) 批量取得 PDF、OFD、Word、PNG 和 JPEG 原件的 `sha256`。按原件内容分类，出差申请单属于支持材料。无附件跳过本节。
2. 复用本任务中与原件摘要、解析器版本一致的证据。一张票的出发时刻只用于该段出发；两张同方向的票保留各自日期、方向与乘客。只有实际返程或到达的证据才填写对应字段。Word 如只作附件，可保留原件直接附入草稿。
3. 发票的四项票面事实齐全后直接做下方的离线检查。报销入库时，如标准差旅的 OFD 或个人往返的 PDF/OFD 缺少可靠票面证据，使用原草稿单号及 `material:{kind:"invoice",source:"oa-ocr",materialId,sha256}` 调 `oa.expense.invoice.save`。单独请求票面识别时，按 [`oa-invoice`](../../oa-invoice/SKILL.md) Skill 的 [`oa-invoice/references/upload-original.md`](../../oa-invoice/references/upload-original.md#识别原件票面) 补取字段。核对识别回执中的 `sha256` 与原件一致。后续确需新票入库，由单票保存步骤处理原件。

为每件材料记录`materialId`、原件 `sha256` 和 `kind`（`invoice`、`support` 或 `unknown`），最多 10 件，单件 16 MiB，总计 32 MiB。支持材料上传使用 PDF、`.docx` 或 `.doc`，发票入库使用核对后的 PDF 或 OFD 原件。

`invoice` 使用 20 位票号、`format:"cn-20-digit"` 和 `currency:"CNY"`。按 schema 为票号 `number`、开票日期 `date`、购买方 `buyer`、价税合计 `totalAmount` 提供规范 `value` 与原文 `evidence:[{page,quote}]`。日期用 `YYYY-MM-DD`，金额用两位小数字符串，图片页码为 1。未知事实填 `null` 并回到原件核实。净额和税额分别核实后成对提供。航空行程单的票价按票面原义记录。

- 调用 `huaqing_oa_invoice_materials_check`，`arguments` 为 `{"input":{}}`，将本节的业务 JSON 放入 `arguments.input`。

单独核对材料时检查本批 `data.status` 和 `data.materials[].issues`。`consistent` 表示原件摘要、给定事实和摘录通过离线检查，继续使用同一原件摘要。`needs-review` 表示按条目索引和问题码补证。`NO_INVOICES` 表示本批只有支持材料或分类待定。直接办理带票差旅草稿时，`oa.expense.draft` 已在 OA 请求前内置同一核验；给它传已提取的事实和原件。只办支持材料草稿时，材料由草稿准备核验。发票入库、验真和报销资格按各自回读报告。
