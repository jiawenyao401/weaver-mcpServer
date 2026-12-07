# 创建和填写通用草稿

按 [`references/execution.md`](execution.md) 固定 OA 配置、profile 和授权操作者。普通流程直接按当前 OA 操作者可发起的模板和实时字段办理，无需用户配置模板白名单。差旅及往返居住地业务按 `oa-workflow-travel-expense-reimbursement` 和 `oa-workflow-commuting-expense-reimbursement` 各自的模板步骤办理。

建稿、续填或首提收到 `OA_WORKFLOW_OUT_OF_SCOPE` 时，告知用户所选模板当前业务范围外并结束。用户若只要求查询已有单号，仍可按权限读取原单。

下列 JSON 放入对应工具的 `arguments.input`。按执行约定核对本次写入授权及稳定任务键，记录原执行以备回查。

数字控件 `NumberComponent` 用十进制字符串传值，例如数量 `"12.50"`。已核实为普通主表金额的 `Money` 字段可按业务事实填写。例如，用户确认本次活动预算为零时，在「费用合计」填 `"0.00"`。预算未知时保留待补。先读当前字段，续填的 `expected` 使用 OA 原值，空格用 `null`。金额回读按十进制核对，允许小数尾零差异。选择币种、核算报销金额或付款时使用对应业务流程。

若已有金额格带币种或其他扩展，填写上下文显示 `cliInput:"blocked"`。保留该格并向用户说明需要通过相应业务流程处理。

## 取得填写上下文

- 调用 `huaqing_oa_workflow_form_context`，`arguments` 为 `{"input":{"workflowName":"采购需求审核表"}}`。
- 调用 `huaqing_oa_workflow_form_context`，`arguments` 为 `{"input":{"keyword":"采购"}}`。
- 调用 `huaqing_oa_workflow_form_context`，`arguments` 为 `{"input":{"workflowId":"WORKFLOW_ID","requestId":"REQUEST_ID"}}`。
- 调用 `huaqing_oa_workflow_form_options`，`arguments` 为 `{"input":{"fieldId":"FIELD_ID","page":1,"pageSize":20}}`。
- 调用 `huaqing_oa_workflow_form_candidates`，`arguments` 为 `{"input":{"kind":"department","name":"正式部门名"}}`。

新建普通草稿时按已有信息选一个参数：模板 ID 用 `--workflow-id`，流程全名用 `--workflow-name`，只知道部分名称用 `--keyword`。直接调用一次 `huaqing_oa_workflow_form_context`。唯一命中时返回 `mode:"create"`、`workflowId` 和实时字段，可以直接组织保存输入。返回 `mode:"select"` 时，`matchCount:0` 表示当前操作者可发起的模板没有匹配项，请核对名称；多个候选时让用户选择，再按所选 ID 读取。候选默认最多 20 个，可传 `--limit 1..50`；`truncated:true` 时可用更具体的关键词缩小范围。即使只返回一行，也以 `matchCount` 判断是否唯一。

续填时同时传 `--workflow-id WORKFLOW_ID --request-id REQUEST_ID`。结果的 `formId` 标识表单，`fields` 给出中文名称、字段 ID、子表 ID 和名称、控件及表级必填信息。主表用 `subFormId:"-1"`。名称未返回时保留字段 ID 让用户核对。

以 `cliInput:"supported"` 和用户已确认的业务事实组织输入。`after-save` 的明细待草稿保存后填写。`unsupported` 表示该控件暂缺通用写入格式。`outside-policy` 可提示该模板有专用业务入口。`valueSource:"current-draft"` 表示允许读取的当前值，可用于 `expected`。`detail-rows` 的原值在 `detailRows`。`unknown` 表示 OA 未证明默认值，`withheld` 表示值已隐去，两者均不得当成原值为空。`nodeFieldAccess:"unknown"` 表示供应方没有逐字段返回节点权限。`needsInput:true` 表示本次回读发现已获准主表必填项为空。草稿 `draftContinuation` 为 `blocked` 或 `unverified` 时停止续填。只有需要挑选下拉、单选或多选值时，用 `huaqing_oa_workflow_form_options`（`{"input":{"fieldId":"FIELD_ID"}}`） 按页读取候选。

## 新建草稿

新建操作 `oa.workflow.draft.create` 接收 `{workflowId,fields:[{fieldId,value}],allowIncomplete?:true}`。使用上一步返回的同一模板、支持字段和用户已确认的业务事实。若已从搜索取得 `resolvedForm` 且字段信息够用，直接组织本次输入。保留 `valueSource:"account-default"` 的字段给保存工具填入，用户明确指定的合法值可优先传入。采购表中的项目概况、采购内容等多行文本可保留换行。用户只要求先建一张空草稿时，使用 `fields:[]` 与 `allowIncomplete:true`。实际缺项以回执为准，审批意见留给对应办理人。

- 按 `tools/list` 中 `huaqing_oa_workflow_draft_create` 的 schema 组装输入。
- 调用 `huaqing_oa_workflow_draft_create`，`arguments` 为 `{"input":{},"execution":{"idempotencyKey":"STABLE_DRAFT_KEY","confirm":true}}`，将本节的业务 JSON 放入 `arguments.input`。

MCP 宿主可直接调用已开放的 `huaqing_oa_workflow_draft_create`。将同一业务对象传入 `arguments.input`，并在 `arguments.execution` 提供本次确认及稳定键，例如 `{"confirm":true,"idempotencyKey":"STABLE_DRAFT_KEY"}`。

实时保存时核对 `data.receipt` 和 `data.draftAssessment`。`verifiedMainFieldIds` 列出已逐项与 OA 回读匹配的本次主表字段。按原输入报告已核实的值，附上回执单号和链接。用户要求刷新或查看其他字段时再查草稿。用 `missingRequiredFieldIds` 对照已读字段定义，列出待补项。用 `continuation` 报告是否可继续填写。[`references/execution.md`](execution.md#判断业务结果)

## 更新已有草稿

更新操作 `oa.workflow.form.fill` 接收 `{workflowId,requestId,fields:[{fieldId,expected,value}]}`。已有单号时按上节取得当前草稿的上下文。缺少单号时，按 [`references/read-workflow.md`](read-workflow.md#查我的单据与可续填草稿) 找到用户明确选定的草稿。对照字段 ID 传本次读取的原值，已证实为空的原值传 `null`。

明细使用同一操作的 `detailRows`，可单独传或与主表一起传。按上下文识别子表的文本和数字字段。在 `detailRows` 读取已存在的行号和物理 `rowId`。新增时 `action:"add"`、`dataIndex` 取该子表最大行号加一，空表从 1 开始，每个原值为 `null`。更正时 `action:"update"`，同时传现有行号、物理 `rowId` 和需改字段的原值。未核实物理行身份时先在 OA 核对。

```json
{"workflowId":"101","requestId":"102","detailRows":[{"action":"update","subFormId":"103","dataIndex":1,"rowId":"104","fields":[{"fieldId":"105","expected":"2","value":"3"}]}]}
```

示例 ID 均为占位值。保存后核对 `saved:true`、`readback:"live"` 及同一单号。`detailReview[].otherFieldIds` 列出同子表其余可能需要人工核对联动的字段，使用上下文中的中文名告知用户。缓存回执未重新检查字段时返回 `null`。写前出现原值或行号变化时重读草稿并与用户事实核对。写后发现其他既有行被意外改写时，按原执行号只读回查。

- 按 `tools/list` 中 `huaqing_oa_workflow_form_fill` 的 schema 组装输入。
- 调用 `huaqing_oa_workflow_form_fill`，`arguments` 为 `{"input":{},"execution":{"idempotencyKey":"STABLE_FILL_KEY","confirm":true}}`，将本节的业务 JSON 放入 `arguments.input`。

核对同一 `data.requestId`、`data.saved:true` 和 `data.readback:"live"`。原值冲突时先核对现场。链接、缓存及未决结果按公共结果规则报告。[`references/execution.md`](execution.md#判断业务结果)

## 填写普通主表附件

先在填写上下文中定位用户指定的主表 `FileComponent`，确认 `cliInput:"supported"`。同一表单有多个附件栏且用途不明确时，请用户选定栏位。

已有本次业务的上传回执时复用其 `fileId`。按 [`oa-file`](../../oa-file/SKILL.md#上传及回执) 取得原件材料 ID，调用 `huaqing_oa_file_upload`，传 `input:{materialId,sha256}` 和 `execution:{confirm:true,idempotencyKey}`。取得 `uploaded:true` 和 `fileId` 后继续保存表单。指定用于费用明细的发票走该报销流程的入库、验真和关联入口。

新建时将 `{fieldId,value:{fileIds:[...]}}` 放入 `fields`。续填时复制当前附件值到 `expected`，已证实空栏用 `null`。把原文件 ID 和新文件 ID 一起放进 `value.fileIds`。例如给已有文件 `106` 的附件栏追加文件 `107`。

```json
{"workflowId":"101","requestId":"102","fields":[{"fieldId":"105","expected":{"fileIds":["106"]},"value":{"fileIds":["106","107"]}}]}
```

示例使用占位 ID。只有 `readback:"live"` 且目标附件字段出现在 `verifiedMainFieldIds` 时，才向用户报告已挂载。回执未确认时报告上传状态，保留原文件 ID 和写执行号，优先只读回查。文件已上传且挂载等待处理时沿用原 ID。

表单另有「附件目录」时，保留当前值或 OA 配置的默认值。用户已指定目录时，用 `oa.workflow.form.options` 查该字段的唯一同名选项，按选项 ID 与附件一起保存。如「默认」只是下拉选项且用户尚未选定，目录保持待补。

## 业务接待报销续办

1. 用全名「业务接待报销」取填写上下文，核对所选模板。新建时保留 `valueSource:"account-default"` 的申请人、申请单位和申请部门给保存工具。旧草稿缺组织时，同时核对该表的新建上下文与原草稿申请人。若申请人为同一已核验账号，按新建上下文给出的组织值补该草稿的空字段。只询问仍未确认的字段。
2. 普通支持材料按上节「填写普通主表附件」办理，将 `fileId` 放入原单附件字段。核对「附件目录」是独立下拉，沿用已有值或用户确认的选项。
3. 取得草稿单号后，用 `oa.expense.inspect` 查询该接待草稿，传 `expenseType:"business-reception"`。保存本次 `revision` 和 `expenseRowIndices`。用同一 `expenseType` 调用 `oa.expense.invoice.preflight` 预检专栏，逐票调用 `oa.expense.invoice.save` 获取票夹 `infoId`。PDF 或 OFD 原件可在 `material` 传 `{kind:"invoice",source:"oa-ocr",path,sha256}`。只有获准验真时才调用 `oa.expense.invoice.verify`，验真可能消耗额度。
4. 用 `oa.expense.invoice.link`、同一 `expenseType`、单号、当前 `expectedRevision` 和已验真的票据关联本单。已有费用行时在对应的 `invoices[]` 项传原 `dataIndex`，并核对原行说明及已填金额。只有明确需要新费用行时才省略该票行号。已确认本次报销金额时传 `claimedAmount`。放行后以 `linkedToDraft:true`、`readback:"live"` 和原单链接报告关联结果。入库成功、验真未完成或草稿写入未决时分别报告进度，按原执行号只读回查。

## 通用草稿首次提交

仅在用户明确要求首次提交、目标模板配置了 `firstSubmitNodeId` 且宿主开放此操作时使用。入参是本次单据的 `workflowId` 和 `requestId`。先确认同一单号、当前发起人、可编辑状态及有效节点；执行时服务向 OA 核验节点必填和路由选择。使用 `huaqing_oa_workflow_draft_routes`（`{"input":{"workflowId":"WORKFLOW_ID","requestId":"REQUEST_ID"}}`） 获取当前路线和人员。返回 `node` 或 `free-choice` 时，展示节点与候选人员，按用户选择将对应 `options[].selection` 原样加入首提业务 JSON。OA 要求补填时先补齐字段再查。只读现场核对使用 `draft inspect`。

- 调用 `huaqing_oa_workflow_draft_routes`，`arguments` 为 `{"input":{"workflowId":"WORKFLOW_ID","requestId":"REQUEST_ID"}}`。
- 调用 `huaqing_oa_workflow_draft_submit`，`arguments` 为 `{"input":{"workflowId":"WORKFLOW_ID","requestId":"REQUEST_ID"},"execution":{"dryRun":true}}`。

真实执行遵循同一稳定幂等键和显式确认。报告提交成功前核对 `submissionObserved` 和 `receipt.state`，结果未决时用原执行号回查。差旅报销首提有独立的财务校验，按差旅报销 Skill 办理。

填写人员／部门字段时，用 `huaqing_oa_workflow_form_candidates`（`{"input":{"kind":"person","name":"正式姓名"}}`） 或 `--kind department --name 正式部门名` 查正式 ID。多个同名结果要向用户展示 ID、部门或所属单位，请用户选定一个。只用已确认的 ID 核对表单字段；返回空或信息不足时保留待补。
