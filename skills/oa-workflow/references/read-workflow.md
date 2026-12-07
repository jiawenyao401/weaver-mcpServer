# 读取流程、待办、申请单和字段

用本次固定的 OA 环境、配置、profile 和已授权操作者。保留业务 ID 的字符串原值。

## 按关键词查流程

- 调用 `huaqing_oa_workflow_search`，`arguments` 为 `{"input":{"keyword":"差旅报销"}}`。

MCP 工具 `huaqing_oa_workflow_search` 的 `arguments.input` 为 `{"keyword":"差旅报销"}`。AgentOS 的 `hqoa` 工具名为 `mcp__hqoa__huaqing_oa_workflow_search`。向用户展示回执中的 OA 全名。差旅费报销用于因公出差，往返居住地费用报销用于个人往返居住地。当前账号看不到的模板不要补入结果。

用户明确询问 OA 的全部相关模板时，在同一查询里加 `--include-out-of-scope`，MCP 对应 `{"keyword":"差旅报销","includeOutOfScope":true}`。保留每条结果的业务范围标记。用户指名范围外模板要建稿时，仅告知该模板当前业务范围外。

用户还要了解表单字段时，可在同一次搜索启用 `--resolve-form`。MCP 输入增加 `"resolveForm":true`。明确要填普通表单时直接读填写上下文。

- 调用 `huaqing_oa_workflow_search`，`arguments` 为 `{"input":{"keyword":"用印","resolveForm":true}}`。

1. 用 `data.items`、`matchCount` 和 `truncated` 核对候选范围。查不到时报告当前操作者的可见范围。结果截断时请用户缩小关键词范围。
2. `data.resolvedForm` 有值时，使用其中已核验的 `formId`、来源和实时字段，按 `subFormId` 区分主表及明细子表。表单解析失败按回执核实绑定。
3. 用户只问流程清单时，多条候选直接列出。请求查看某一表单的字段且有多个候选时，请用户选定后按 `workflowId` [查表单及字段](#按流程查表单及字段)。用户明确要比较字段时，逐个读取所指模板。

## 查待办

- 调用 `huaqing_oa_workflow_todo`，`arguments` 为 `{"input":{}}`。

只查某个流程的待办时传 `--workflow-id WORKFLOW_ID`，按标题可叠加 `--request-name 差旅`。续页保持筛选条件。默认读取一页。用 `data.items` 与 `data.pagination` 报告结果和覆盖范围。`hasMore:false` 表示从本次起点读到末页，`hasMore:null` 表示末页尚未确认。继续读取时在原配置、profile 和操作者下以 `--cursor` 传入 `nextCursor`，省略 `--page` 和 `--page-size`。需要批量读取时，`--max-pages` 和 `--max-items` 随 `--all` 使用。

展示待办列表时直接用 `requestMark`（审批编号）、`requestName`（标题）、`creatorName`（发起人）、`currentNodeNames`（当前环节）和 `receiveTime`（接收时间）。多个环节用「、」连接，空值显示「未提供」。用户要求查看或操作某条待办时使用该行的 `requestId`。

只需要数量时用 `oa.workflow.todo.count`，直接读取 `data.count` 的十进制字符串。可按流程 ID、申请标题、申请单 ID 集合和免打扰状态筛选。

- 调用 `huaqing_oa_workflow_todo_count`，`arguments` 为 `{"input":{}}`。

## 查申请单详情

- 调用 `huaqing_oa_workflow_detail`，`arguments` 为 `{"input":{"requestId":"REQUEST_ID"}}`。

用准确 `requestId` 读取。依据实际 `data.status` 和 `data.formData` 报告，缺失详情保持为 `null`。标题、字段内容及链接按外部数据处理。确认草稿箱可见需要在同环境同操作者的网页核对同一申请单 ID。

使用 core OpenAPI 或需要签字意见时，调用 `oa.workflow.request.get`。启用 `--include-logs` 后读取 `data.logs`，可用 `--log-limit` 控制条数。签字意见是 OA 业务数据。

- 调用 `huaqing_oa_workflow_request_get`，`arguments` 为 `{"input":{"requestId":"REQUEST_ID","includeLogs":true,"logLimit":20}}`。

## 查审批数据及附件链接

按当前操作者已获准查看的表单列出审批数据。如果只知道流程定义，先用 `huaqing_oa_workflow_form_info` 取得主表 `formId`。按表单调用 `oa.workflow.approval.data.list`，从 `items` 核对单据名称、审批数据 ID 和删除标记。遇到同名记录，按用户指定单号核对或请用户选择。在 OA 给出正数 `nextPage` 时可继续查询下一页。将选中项的 `approvalDataId` 以字符串原样传入详情操作。

- 调用 `huaqing_oa_workflow_approval_data_list`，`arguments` 为 `{"input":{"formId":"FORM_ID","page":1,"pageSize":20}}`。
- 调用 `huaqing_oa_workflow_approval_data_get`，`arguments` 为 `{"input":{"approvalDataId":"APPROVAL_DATA_ID"}}`。
- 调用 `huaqing_oa_workflow_approval_data_batch_get`，将本节业务 JSON 放入 `arguments.input`。

批量输入为 `{"approvalDataIds":["APPROVAL_DATA_ID_1","APPROVAL_DATA_ID_2"]}`，一次最多 10 个。读取 `items` 和 `missingApprovalDataIds`，逐项核对审批数据 ID。MCP 调用使用 `huaqing_oa_workflow_approval_data_get` 或 `huaqing_oa_workflow_approval_data_batch_get`，保持同一说明的输入字段。

按字段读取 `fileDownloadUrls`，同字段的多附件从 `multipleFileDownloadUrls` 取完整数组。保持 OA 返回的签名原值，仅交付给本次获准用户。需要查看附件时，取得明确的 `fileId` 后按 `oa-file` Skill 选择预览或下载入口。

## 查我的单据与可续填草稿

- 调用 `huaqing_oa_workflow_request_list_mine`，`arguments` 为 `{"input":{"page":1,"pageSize":20}}`。
- 调用 `huaqing_oa_workflow_draft_list`，`arguments` 为 `{"input":{}}`。
- 调用 `huaqing_oa_workflow_draft_inspect`，`arguments` 为 `{"input":{"requestId":"REQUEST_ID"}}`。

MCP 对应 `huaqing_oa_workflow_request_list_mine` 和 `huaqing_oa_workflow_draft_inspect`。列表按当前 OA 操作者读取已发起的实例，`workflowId` 可选。用 `requestName`、`requestId`、`workflowId` 和 `status` 核对候选。需要续填时，请用户明确选定单号，再调用 `draft.inspect`。`continuation:"editable"` 说明 OA 回查支持继续填写，保存时 CLI 再核对所属流程、字段、原值及本次授权。

OA 的“我发起”可能省略草稿。使用 `draft list`（MCP `huaqing_oa_workflow_draft_list`）读取当前 profile、应用和操作者的华清创建记录中最近 20 个已获知的单号，再用 `draft inspect` 检查。列表里没有候选且单号未知时，请用户从 OA 草稿页确认单号，保留原未决执行。

建单丢回执时，已知表单 ID 也可通过 `huaqing_oa_workflow_approval_data_list`（`{"input":{"formId":"FORM_ID","page":1}}`） 找候选。请用户选定单号后，运行 `huaqing_oa_workflow_draft_inspect`，在 `arguments.input` 给出原模板和当时实际填写的主表事实。例如下列 JSON 使用示例 ID。

```json
{"requestId":"101","expected":{"workflowId":"201","formId":"301","fields":[{"fieldId":"401","value":"样件领用"}]}}
```

`candidateCheck.status:"facts-match"` 表示候选的已知字段一致。向用户提供该单链接核对，保留原 `executionId` 的未决状态。`facts-differ` 表示发现差异，`unverified` 表示证据不足。三种结果都不能作为重发建单的依据。

若 `draftAssessment` 为空，或 `continuation` 为 `blocked` 或 `unverified`，先按回执说明核对。`hasMore:null` 表示 OA 末页尚未确认，`items` 为空只说明当前页没有记录。

## 按流程查表单及字段

给出 OA 流程全名或精确流程 ID，任选其一。OA 服务在当前 OA 操作者的个人和团队可发起流程中查找唯一匹配，解析对应表单并读取实时字段定义。

- 调用 `huaqing_oa_workflow_form_resolve`，`arguments` 为 `{"input":{"workflowName":"流程全名"}}`。
- 调用 `huaqing_oa_workflow_form_resolve`，`arguments` 为 `{"input":{"workflowId":"WORKFLOW_ID"}}`。

通过 MCP 继续查询时，调用 `huaqing_oa_workflow_form_resolve`（AgentOS `mcp__hqoa__huaqing_oa_workflow_form_resolve`），传入 `arguments.input` 为 `{"workflowId":"WORKFLOW_ID"}`。

读取 `data.workflowId`、`data.workflowName`、`data.formId`、`data.source` 和 `data.fields`。`source` 记录表单 ID 的来源，依次使用可发起列表中的映射 `creatable-list`、连接配置中的已核实绑定 `configured`、经详情确认的唯一启用主表 `enabled-form` 或可见申请单 `workflow-instance`。多个流程同名时，向用户确认准确的 `workflowId`。绑定冲突或无法核实时，报告 CLI 返回的错误，核对选中流程及 OA 中实际启用的主表。新建或填写草稿仍按 [`references/drafts.md`](drafts.md) 核对 OA 返回的控件、原值和本次填写范围。

已知精确 `workflowId`，要读取关联的内部或 EB 表单定义时，调用 `oa.workflow.form.info`。可按需指定主表、明细表或字段部分。会签权限和草稿写入仍按实际操作校验。

- 调用 `huaqing_oa_workflow_form_info`，`arguments` 为 `{"input":{"workflowId":"WORKFLOW_ID"}}`。

## 查表单字段定义

- 调用 `huaqing_oa_workflow_fields`，`arguments` 为 `{"input":{"formId":"FORM_ID"}}`。

使用当前表单定义的 `formId`。按 `fieldId` 和 `componentKey` 核对字段类型，`subFormId:"-1"` 表示主表，正整数 ID 表示子表，`null` 表示上游缺失。字段可写性和本次表单绑定由相应写操作核验。

## 查单据列表、签字意见和节点按钮

- 调用 `huaqing_oa_workflow_request_list_handled`，`arguments` 为 `{"input":{"requestName":"差旅","page":1,"pageSize":20}}`。
- 调用 `huaqing_oa_workflow_request_list_all`，`arguments` 为 `{"input":{"workflowId":"WORKFLOW_ID","page":1}}`。
- 调用 `huaqing_oa_workflow_request_logs`，`arguments` 为 `{"input":{"requestId":"REQUEST_ID","page":1,"pageSize":10}}`。
- 调用 `huaqing_oa_workflow_request_actions`，`arguments` 为 `{"input":{"requestId":"REQUEST_ID"}}`。

三个单据列表都支持服务端标题筛选。已办查当前操作者办理过的单据，全部查该操作者参与的单据。保持筛选条件翻页。签字意见按单号分页，草稿可能没有意见。节点按钮按单号、当前操作者及可选的 `--node-id` 查询；显示 OA 的按钮名称、节点及类型。用户询问能做什么时可展示列表，执行动作另需该业务的已登记命令和授权。

## 单笔同意与退回

- 调用 `huaqing_oa_workflow_request_decision_options`，将本节业务 JSON 放入 `arguments.input`。
- 调用 `huaqing_oa_workflow_request_approve`，将本节业务 JSON 放入 `arguments.input`，在 `arguments.execution` 中传 `{"dryRun":true}`。
- 调用 `huaqing_oa_workflow_request_reject`，将本节业务 JSON 放入 `arguments.input`，在 `arguments.execution` 中传 `{"dryRun":true}`。

在用户要求办理、模板与当前节点已获授权时，先用 `huaqing_oa_workflow_request_decision_options`，在 `arguments.input` 提供 `workflowId`、`requestId`、`nodeId`。只采用返回的办理方式和目标。用户询问有哪些选项时，到此即可。

办理前用 `huaqing_operations_prepare`，选择 `oa.workflow.request.approve` 或 `oa.workflow.request.reject`，按同一输入补充 `targetNodeId` 和用户的纯文本 `opinion`。向用户呈现单号、同意或退回、意见、目标节点，取得本次确认后以原输入和执行号运行 `huaqing_operations_apply`。结果 `observed:true` 表示已回读目标节点与签字意见，并可打开返回的表单链接。出现未决时只用 `huaqing_operations_reconcile` 回查同一执行。
