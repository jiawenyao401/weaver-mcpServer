# 补写差旅草稿收款信息

1. 核对用户授权及同一张可编辑差旅草稿。直接沿用本单最近实时回执的 `targetRequestId` 和 `revision`；只在缺少版本、缓存回执或已知有变更时用 `oa.expense.inspect`。
2. 调用 `oa.expense.payment.fill`，输入 `targetRequestId` 和 `expectedRevision`，再选择一种收款来源。显式账户使用本次获准私密资料，收款人可与出差人不同。账号用字符串。

   - 有多行确认分配时传 `payments`。允许 1–20 行，每行提供 `{payee,bank,account,amount}`。`amount` 用正的两位小数字符串，例如 `"80.00"`。所有付款额合计等于本单已核实的报销总额。已有收款行按原顺序对应。分配或报销金额未核实时将付款留作待补。
   - 单账户兼容 `payment:{payee,bank,account}`。OA 服务用本单已核实的报销总额作为该行付款额。
   - 获准使用同一出差人的归档账户时传 `sourceRequestId`，或省略三个来源字段由 OA 服务查可见历史。

3. 按 [`oa-workflow/references/execution.md`](../../oa-workflow/references/execution.md) 办理写入和回查。以 `paymentSaved:true`、`preservedFieldsMatched:true` 和 `readback:"live"` 确认账户保存，以 `paymentAmountFilled:true` 确认付款金额保存。
4. 历史查无唯一来源或收到 `OA_EXPENSE_PAYMENT_SOURCE_REQUIRED` 时，停止账户查找、保留草稿并向用户提供原单链接供私密补录，可请用户提供同一出差人可访问的已归档 OA 单号。若版本校验失败，重新读取同一草稿并核实改动，确认原执行无未决写入后再准备。目标已有不同收款信息时保留原值并报告冲突。使用宿主已获准的私密结构化输入传递账户，只报告填写状态。账号、开户行和收款人原文须留在私密输入和 OA，避免复制到共享聊天、日志或回执。

- 调用 `huaqing_oa_expense_payment_fill`，`arguments` 为 `{"input":{},"execution":{"dryRun":true}}`，将本节的业务 JSON 放入 `arguments.input`。
