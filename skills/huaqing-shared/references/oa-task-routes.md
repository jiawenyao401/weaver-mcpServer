# OA 常用任务入口

优先选择本次任务与宿主已开放工具匹配的行。工具名称以宿主实际展示为准。其他任务可查所属 Skill。

| 任务 | MCP 工具 |
| --- | --- |
| 查询我的审批待办 | `huaqing_oa_workflow_todo` |
| 统计我的待办数量 | `huaqing_oa_workflow_todo_count` |
| 按单号查看流程状态和表单值 | `huaqing_oa_workflow_detail` |
| 查找自己可续填的草稿 | `huaqing_oa_workflow_draft_list` |
| 查可办理流程；差旅报销有哪些流程用关键词「差旅报销」，全部相关模板加 includeOutOfScope | `huaqing_oa_workflow_search` |
| 取得普通流程新建或续填所需的字段和原值 | `huaqing_oa_workflow_form_context` |
| 新建普通流程草稿 | `huaqing_oa_workflow_draft_create` |
| 续填普通草稿，或给普通出差申请原草稿补附件 | `huaqing_oa_workflow_form_fill` |
| 保存出差申请草稿 | `huaqing_oa_workflow_travel_application_draft` |
| 保存普通因公出差的差旅费报销草稿 | `huaqing_oa_expense_draft` |
| 保存个人往返居住地费用报销草稿，同人多张票汇总也走此入口 | `huaqing_oa_expense_home_draft` |
| 查看报销草稿版本与行号，查行程及收款缺项时传 includeFillStatus:true | `huaqing_oa_expense_inspect` |
| 查询普通草稿首次提交的可用路线 | `huaqing_oa_workflow_draft_routes` |
| 首次提交已获授权的普通流程草稿 | `huaqing_oa_workflow_draft_submit` |
| 查看当前审批节点可办理的动作 | `huaqing_oa_workflow_request_decision_options` |
