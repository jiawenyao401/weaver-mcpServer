---
name: oa-workflow-travel-expense-reimbursement
description: 差旅报销查缺项 oa.expense.inspect 传 includeFillStatus:true。新建先确认被报销人。用于存草稿、核对材料、验真挂票、续填行程和收款，按单独授权提交。单独查票用 oa-invoice，查待办或单据状态用 oa-workflow。
version: 1.0.1
description_zh:
name_zh:
---

# 差旅费用报销

「帮我报销出差费用」走当前 profile 的普通差旅草稿 `oa.expense.draft`。明确要求「科研项目差旅费报销」时，告知该模板当前业务范围外并结束办理。仅问「差旅报销有哪些流程」时读取流程目录。[`oa-workflow/references/read-workflow.md`](../oa-workflow/references/read-workflow.md#按关键词查流程)

**已有单号，只查行程或收款缺项**时直接用 `oa.expense.inspect`。选择宿主已开放的 `huaqing_oa_expense_inspect`（保留宿主服务前缀），MCP 参数如下，把“原单号”替换为用户提供的字符串单号。

```json
{"input":{"targetRequestId":"原单号","includeFillStatus":true}}
```

同一次读取返回 `data.fillStatus.travel` 和 `data.fillStatus.payment`。某一类有零行时报告该类暂无行；有行就按 `dataIndex` 和 `missing` 回答，某行的 `missing:[]` 表示已检查的字段均已填写。取得这份摘要即可答复。下面的材料、身份确认与写入步骤用于新建或修改报销。

## 新建前确认被报销人

新建报销的第一步是确定唯一的被报销人。先看用户本次是否明确指定。需要从材料确认时，只核对已明确属于本次报销的申请单中标注的被报销人或出差人。

身份缺失、有歧义或冲突时，本轮只回复「这批发票要给谁报销？请提供被报销人的 OA 正式姓名。」确认后再加载后续 reference、查工具参数和处理整批材料。

OA 操作者取当前配置和授权，被报销人取本次已确认的身份，收款人取独立核实的收款信息。发票抬头、AgentOS 账号、OA 操作者和历史草稿都不能作为新报销的被报销人依据。

新建差旅草稿时，先在本次 OA profile 用只读 `oa.person.resolve` 按已确认的正式姓名查找唯一人员，再核对材料和票据。MCP 使用宿主已开放的工具，参数为 `{"input":{"name":"已确认的 OA 正式姓名"}}`。收到 `OA_OPERATOR_NOT_FOUND` 或 `OA_OPERATOR_AMBIGUOUS` 时，报告并请用户核实该环境中的正式姓名和记录唯一性，结束本轮。宿主未开放独立查人工具时，沿用草稿内的精确校验。

按指定单号修改、挂票或查状态时，核对原单。单独查票、上传原件或核对票面材料时，按实际请求执行。

## 选择办理路径

用户只上传发票且用途不明时，先区分核对材料、查询票据和办理报销。已确认要办理交通费用报销，但用户描述和材料均未交代行程用途时，问一次「这笔是因公出差还是往返居住地？」用答案选相应的专用草稿操作。

直接调用宿主已连接的 OA MCP 工具。JSON 业务参数交给该工具，原件摘要用 [`oa-file`](../oa-file/SKILL.md) 的 `oa.file.inspect`，票面读取用宿主文档能力。缺少华清调用工具时报告接入缺项，禁止用 `execute_code`、自写脚本、读取安装源码或直连 OA 代替办理。

## 核对报销模板

工具使用部署已授权的 OA profile。普通差旅草稿操作会校验 `travelExpense` 绑定。若绑定缺失、失配或收到 `OA_EXPENSE_BINDING_UNREADABLE`，结束本轮办理并报告环境和错误。由配置维护者核对部署的流程绑定。仅核对票面材料或只查申请单状态时按对应读取分支处理。

使用当前 profile 已核实的 `workflowId`、`formId` 及模板校验方式。测试差旅的 `creatable-workflow` 模式由 OA 服务核对固定流程和表单字段，直接调用对应草稿操作。默认模式由 OA 服务读取配置参考单。`targetRequestId` 只取本轮创建并已回读的草稿 ID，或用户明确指定且已核对的现有草稿 ID。

准备写入、执行写入或回查时，按名称加载 [`oa-workflow`](../oa-workflow/SKILL.md) Skill，读取它目录内的 `references/execution.md`（[`oa-workflow/references/execution.md`](../oa-workflow/references/execution.md)）。

## 任务入口

| 用户实际要做什么 | 入口 | 按需读取 |
| --- | --- | --- |
| 离线核对已从发票或支持材料提取的事实 | `huaqing_oa_invoice_materials_check` | [`references/material-evidence.md`](references/material-evidence.md) |
| 创建差旅报销草稿，有发票时一并办理专栏关联 | `huaqing_oa_expense_draft` 接收同一批支持件及证据齐全的结构化发票，一次调用建稿、匹配或入库、验真并关联 | [`references/travel.md`](references/travel.md#新建差旅材料草稿) |
| 按单号读草稿版本、附件和票据引用，或修订差旅文本 | `huaqing_oa_expense_inspect` 或 `huaqing_oa_expense_amend` | [`references/travel.md`](references/travel.md#读取或修订已有草稿) |
| 下载差旅草稿上的附件 | 用 `huaqing_oa_expense_inspect` 取实际附件的 `fileId` 后下载 | [`oa-file/SKILL.md`](../oa-file/SKILL.md#查询与下载) |
| 给指定的差旅草稿加发票，或只做单票入库 | `huaqing_oa_expense_invoice_save`、`huaqing_oa_expense_invoice_verify`、`huaqing_oa_expense_invoice_link`，按任务执行到所需步骤 | [`references/travel.md`](references/travel.md#为已有草稿入库或关联) |
| 为差旅草稿验真一张票 | `huaqing_oa_expense_invoice_verify` | [`references/travel-complete.md`](references/travel-complete.md#单票验真) |
| 指定差旅草稿补写单个账户、分配给多个收款人，或使用同一出差人的获准历史账户 | `huaqing_oa_expense_payment_fill` | [`references/travel-payment.md`](references/travel-payment.md) |
| 在现有差旅明细行补写已确认的地点、时刻或交通工具 | `huaqing_oa_expense_itinerary_fill`，用 `huaqing_oa_city_search` 核对城市 | [`references/travel.md`](references/travel.md#补写已确认的差旅行程) |
| 补齐差旅财务 | `huaqing_oa_expense_complete` | [`references/travel-complete.md`](references/travel-complete.md#补齐财务) |
| 正式提交已补齐的差旅草稿 | `huaqing_oa_workflow_submit` | [`references/travel-complete.md`](references/travel-complete.md#提交完整差旅草稿) |
| 办理往返居住地费用报销 | 按 `oa-workflow-commuting-expense-reimbursement` 的业务步骤处理 | 该 Skill 的 `references/home-travel.md` |
| 单独按票号查票、按实体 ID 查详情、识别票面或上传发票原件 | 票据查询、详情、原件识别或上传 | [`oa-invoice`](../oa-invoice/SKILL.md) |
| 只查审批待办、单据状态或通用详情 | 通用流程查询 | [`oa-workflow`](../oa-workflow/SKILL.md) |
| 已有执行记录，查执行进度或恢复未决操作 | `huaqing_operations_status` 或 `huaqing_operations_reconcile` | [`oa-workflow/references/execution.md`](../oa-workflow/references/execution.md#写入与恢复)，差旅回执见 [`references/travel.md`](references/travel.md#恢复原执行) |

按同一单号报告草稿、发票专栏、行程、收款信息和待补字段的实际回读结果。按公共结果规则提供已确认草稿链接。[`oa-workflow/references/execution.md`](../oa-workflow/references/execution.md#判断业务结果)
