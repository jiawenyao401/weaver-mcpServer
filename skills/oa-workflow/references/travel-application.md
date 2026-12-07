# OA 普通出差申请

## 新建草稿

1. 加载 [`oa-workflow`](../SKILL.md)，读取 [`references/execution.md`](execution.md)。普通出差申请直接选已开放的专用草稿操作，从它的 schema 读取入参。业务操作在当前 profile 中核验 `travelApplication` 绑定及对应的 `workflowId`、`formId`、`bindingRequestId`。配置或会话出现问题时按公共恢复步骤处理。
2. 核对申请人正式姓名 `applicantName`、申请日期 `applyDate`、出差事由 `reason`，以及每段行程 `entries` 的 `startDate`、`endDate`、`headcount` 和 `destination`。申请人必须是当前已授权的 OA 操作者。日期使用 `YYYY-MM-DD`，行程按日期排序，人数为正整数。目的地填写明确的城市名称或完整的 `中国/省/市`；单独标注的出发地写在已确认的行程安排中。遇到“甲地—乙地”等表述时，核对各段的目的地和日期，集中询问缺失或有歧义的事实。CLI 从行程计算出差天数。
3. 按需提供已确认的行程安排 `itinerary`，或以 OA 正式姓名数组传主表或行程的 `companions`。用户已授权随本单上传的支持 PDF 用 `materials` 传入 `{materialId,sha256?}` 数组。先用宿主已授权的材料入口取得材料 ID。业务操作校验人员、组织和城市，并处理支持材料。
4. 确认本次草稿写入授权，沿用公共执行规则保存一份未提交草稿。使用宿主已开放的 `huaqing_oa_workflow_travel_application_draft` 工具。MCP 业务对象放入 `arguments.input`，在 `arguments.execution` 提供本次确认与稳定任务键。

- 调用 `huaqing_oa_workflow_travel_application_draft`，将本节业务 JSON 放入 `arguments.input`，在 `arguments.execution` 中传 `{"dryRun":true}`。

缺少宿主可直接调用的工具时，报告接入缺项。成功时核对 `data.requestId`、`data.draftSaved:true` 和 `data.readback:"live"`，按公共结果规则报告草稿单号和链接。缓存、超时和未决按原执行 ID 或任务键回查。[`references/execution.md`](execution.md#判断业务结果)

## 给原草稿补附件

1. 用原 `workflowId` 和 `requestId` 调用 `huaqing_oa_workflow_form_context`，核对 `draftContinuation:"editable"` 和主表附件栏的 `cliInput:"supported"`。
2. 按 [`references/drafts.md`](drafts.md#填写普通主表附件) 复用上传回执的 `fileId`，仅上传尚无回执的原件。调用 `huaqing_oa_workflow_form_fill`，将原值传给 `expected`，将原文件 ID 和新文件 ID 一并传给 `value.fileIds`。
3. 回读通过后，回复原单号和链接。若当前工具返回 `OA_WORKFLOW_DRAFT_SPECIALIZED`、不支持该栏或保存结果未决，保留原单号和上传回执，报告实际状态。专用新建入口仅供新申请使用。
