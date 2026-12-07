---
name: oa-workflow
description: 查报销表单，查待办 oa.workflow.todo，填单 oa.workflow.form.context。查可办流程用 oa.workflow.search。查单据、续填草稿、办理出差申请。
---

# OA 流程公共能力

**问「差旅报销有哪些流程或表单」**时，只调用一次 `oa.workflow.search`，传 `{"input":{"keyword":"差旅报销"}}`。按回执列出当前操作者可办的流程及用途。用户明确问 OA 的全部相关模板时才加 `includeOutOfScope:true`，把带 `businessScope:"out-of-scope"` 的项标注「当前业务范围外」。回答流程清单即完成本轮。

**要填报销单**时，因公出差用 `oa.expense.draft`，个人往返居住地用 `oa.expense.home.draft`。直接进入对应报销 Skill，由专用操作核验当前 profile 绑定。用户只说「帮我报销」且本轮材料也无法说明用途，问一次「这笔是因公出差、个人往返居住地，还是其他费用？」。用户明确要求办理「科研项目差旅费报销」或「往返居住地费用汇总报销」时，说明该模板当前业务范围外并结束办理。采购、接待等普通表单仍按下面的通用入口办理。

**查待办列表**用 `oa.workflow.todo`，MCP 参数为 `{"input":{}}`，指定条数时在 `input` 加 `pageSize`。只查数量用 `oa.workflow.todo.count`。按单号查状态或详情用 `oa.workflow.detail`，传字符串 `requestId`。

**填普通表单**从 `oa.workflow.form.context` 开始，MCP 参数为 `{"input":{"workflowName":"流程全名"}}`，只知关键词时改传 `keyword`。唯一命中便取得本轮字段；多个候选请用户选定。

**业务接待报销**按全名取上下文，从已核验的 OA 操作者带出申请人、申请单位和申请部门。有发票、旧草稿缺组织或普通支持件时，读 [`references/drafts.md`](references/drafts.md#业务接待报销续办) 的续办步骤。

本次有普通附件时，先按 [`references/drafts.md`](references/drafts.md#填写普通主表附件) 核对目标栏、取得文件 ID。用户已授权保存且目标、字段和值已核实时，用 `oa.workflow.draft.create`，`input` 传已返回的 `workflowId` 和 `fields:[{fieldId,value}]`，`execution` 传 `confirm:true` 和原任务的 `idempotencyKey`。仅在用户已明确授权不完整草稿时传 `allowIncomplete:true`。

保存回执确认 `draftSaved:true`、`readback:"live"` 后，直接回复 `data.requestId` 和可用的 `data.formUrl`，链接为空时给单号。回执里的待补项以实际核验范围为准。用户还要续填或查询当前值时，再读同一单号的填写上下文。正式提交单独授权。

宿主已经展示目标工具及参数时直接调用。使用宿主显示的完整工具名。工具缺失或入口不明时按 [`huaqing-shared`](../huaqing-shared/SKILL.md) 定向发现。写入超时或结果未决时保留原执行号与幂等键，按 [`references/execution.md`](references/execution.md) 回查。会话错误查 [`oa-auth`](../oa-auth/SKILL.md)，操作者有歧义时查 [`oa-person`](../oa-person/SKILL.md)。

| 想做什么 | MCP 工具 | 按需读 |
| --- | --- | --- |
| 按关键词查有哪些可发起流程。只需原始字段时可同时解析唯一结果 | `huaqing_oa_workflow_search`，按需加 `resolveForm:true` | [`references/read-workflow.md`](references/read-workflow.md#按关键词查流程) |
| 查当前 OA 操作者的审批待办 | `huaqing_oa_workflow_todo` | [`references/read-workflow.md`](references/read-workflow.md#查待办) |
| 只查当前 OA 操作者的待办数量 | `huaqing_oa_workflow_todo_count` | [`references/read-workflow.md`](references/read-workflow.md#查待办) |
| 已知申请单 `requestId`，查状态或表单值 | `huaqing_oa_workflow_detail` | [`references/read-workflow.md`](references/read-workflow.md#查申请单详情) |
| 使用 core 接口查申请单或签字意见 | `huaqing_oa_workflow_request_get` | [`references/read-workflow.md`](references/read-workflow.md#查申请单详情) |
| 找自己发起的单据，定位并检查要继续填写的草稿 | `huaqing_oa_workflow_request_list_mine`、`huaqing_oa_workflow_draft_list`、`huaqing_oa_workflow_draft_inspect` | [`references/read-workflow.md`](references/read-workflow.md#查我的单据与可续填草稿) |
| 查已办、我参与的单据、分页签字意见或当前节点按钮 | `huaqing_oa_workflow_request_list_handled`、`list-all`、`logs`、`actions` | [`references/read-workflow.md`](references/read-workflow.md#查单据列表签字意见和节点按钮) |
| 按表单找审批数据 ID，查一条或多条审批详情和附件链接 | `huaqing_oa_workflow_approval_data_list`、`huaqing_oa_workflow_approval_data_get`、`huaqing_oa_workflow_approval_data_batch_get` | [`references/read-workflow.md`](references/read-workflow.md#查审批数据及附件链接) |
| 已知流程全名或 `workflowId`，查对应 `formId` 和字段定义 | `huaqing_oa_workflow_form_resolve` | [`references/read-workflow.md`](references/read-workflow.md#按流程查表单及字段) |
| 已知 `workflowId`，查关联主表和明细表 | `huaqing_oa_workflow_form_info` | [`references/read-workflow.md`](references/read-workflow.md#按流程查表单及字段) |
| 为普通流程开始填单，或继续填写已选草稿，查中文字段、原值、可用控件和可填明细 | `huaqing_oa_workflow_form_context`，新建传流程名、关键词或流程 ID，续填传流程 ID 和单号。拿到多个候选时请用户选定目标 | [`references/drafts.md`](references/drafts.md#取得填写上下文) |
| 已知 `formId`，查工作流字段 ID、类型和子表归属 | `huaqing_oa_workflow_fields` | [`references/read-workflow.md`](references/read-workflow.md#查表单字段定义) |
| 为当前操作者可发起的流程创建普通草稿 | `huaqing_oa_workflow_draft_create` | [`references/drafts.md`](references/drafts.md#新建草稿) |
| 填写已核实原值的主表字段，追加或更正可填明细 | `huaqing_oa_workflow_form_fill` | [`references/drafts.md`](references/drafts.md#更新已有草稿) |
| 首次提交已配置发起节点的普通流程草稿 | `huaqing_oa_workflow_draft_submit` | [`references/drafts.md`](references/drafts.md#通用草稿首次提交) |
| 办理获准节点上一张待办的同意或退回 | `huaqing_oa_workflow_request_decision_options`、`approve`、`reject` | [`references/read-workflow.md`](references/read-workflow.md#单笔同意与退回) |

只查报销单状态或详情使用本 Skill。需要办理报销、处理发票专栏或首提完整差旅单时，差旅报销按 `oa-workflow-travel-expense-reimbursement` 办理，往返居住地按 `oa-workflow-commuting-expense-reimbursement` 办理。当前待办入口查询 OA 审批待办。办理单笔同意或退回时核对可用按钮、目标及本次授权。消息中心待办、撤回和指定节点意见征询暂缺已登记入口。

新建普通出差申请草稿、或给已有申请草稿补附件时，读取 [`references/travel-application.md`](references/travel-application.md)。
