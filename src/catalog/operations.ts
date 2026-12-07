import { directoryCandidatesInputSchema, directoryCandidatesOutputSchema } from '../providers/oa/workflow-directory.js';
import { decisionOptionsInputSchema, decisionOptionsOutputSchema, decisionInputSchema, decisionOutputSchema } from '../providers/oa/workflow-decision.js';
import type { AnySchema, SchemaObject } from 'ajv';
import { legacyExpenseOperations } from '../compat/oa-expense/registry.js';
import { oaWorkflowApprovalPoliciesSchema, oaWorkflowDraftPoliciesSchema } from '../runtime/config.js';
import { workflowDraftCreateInputSchema, workflowDraftCreateOutputSchema } from '../providers/oa/workflow-draft.js';
import { draftRoutesOutputSchema, requestRouteTargetSchema, workflowDraftSubmitInputSchema, workflowDraftSubmitOutputSchema } from '../providers/oa/workflow-draft-submit.js';
import { fieldOptionsInputSchema, fieldOptionsOutputSchema } from '../providers/oa/workflow-field-options.js';
import { requestActionsInputSchema, requestActionsOutputSchema } from '../providers/oa/workflow-actions.js';
import { travelApplicationDraftInputSchema, travelApplicationDraftOutputSchema } from '../providers/oa/travel-application.js';
import { workflowFormFillInputSchema, workflowFormFillOutputSchema } from '../providers/oa/workflow-form-fill.js';
import { localDraftListOutputSchema } from '../providers/oa/execution-status.js';
import { oaFormFieldListSchema } from '../providers/oa/form.js';
import { coreDetailInputSchema, oaCoreDetailLogsSchema, todoCountInputSchema, todoCountOutputSchema, workflowDraftInspectInputSchema, workflowDraftInspectOutputSchema,
  requestNameFilter, workflowListInputSchema, workflowListOutputSchema, workflowLogPageInputSchema, workflowLogPageOutputSchema } from '../providers/oa/workflow.js';
import { workflowFormContextInputSchema, workflowFormContextOutputSchema } from '../providers/oa/workflow-form-context.js';
import { workflowCandidatePageProperties, workflowSearchLimitSchema, workflowSearchTextSchema } from '../providers/oa/workflow-resolve-form.js';
import { workflowFormInfoInputSchema, workflowFormInfoOutputSchema } from '../providers/oa/workflow-form-info.js';
import { oaApprovalDataListInputSchema, oaApprovalDataListOutputSchema, oaApprovalDataGetInputSchema, oaApprovalDataGetOutputSchema, oaApprovalDataBatchInputSchema,
  oaApprovalDataBatchOutputSchema } from '../providers/oa/workflow-approval-data.js';
import { oaFileInspectInputSchema, oaFileInspectOutputSchema } from '../providers/oa/file-inspect.js';
import { oaFileUploadInputSchema, oaFileUploadOutputSchema } from '../providers/oa/file-upload.js';
import { oaFileInfoInputSchema, oaFileInfoOutputSchema, oaFileDownloadInputSchema, oaFileDownloadOutputSchema } from '../providers/oa/file-read.js';
import { oaFilePreviewInputSchema, oaFilePreviewOutputSchema } from '../providers/oa/file-preview.js';
import { invoiceRecognizeInputSchema, invoiceRecognizeOutputSchema, invoiceUploadInputSchema, invoiceUploadOutputSchema } from '../providers/oa/invoice-atoms.js';
import { invoiceMaterialsInputSchema, invoiceMaterialsOutputSchema } from '../providers/oa/invoice-materials.js';
import { homeCitySearchInputSchema, homeCitySearchOutputSchema } from '../providers/oa/home-city.js';
import { invoiceQueryInputSchema, invoiceQueryOutputSchema, invoiceInspectInputSchema, invoiceInspectOutputSchema } from '../providers/oa/invoice.js';
import { invoiceMatchInputSchema, invoiceMatchOutputSchema } from '../providers/oa/invoice-eligibility.js';
import { executionSummarySchema } from '../runtime/write-execution.js';
import { stateBackupInputSchema, stateBackupOutputSchema, stateInspectOutputSchema, stateMigrateInputSchema, stateMigrateOutputSchema } from '../runtime/state-maintenance.js';
import { buildRawSchemas } from './raw.js';
import { skillExportIds } from '../skills/bundle.js';

export interface OperationDefinition {
  id: string;
  command: string[];
  description: string;
  effects: readonly ('read' | 'local-config-write' | 'auth-session-write' | 'local-state-write' | 'local-file-write' | 'remote-write')[];
  inputSchema: AnySchema;
  outputSchema: AnySchema;
  /** Business reads that can consume supplier quota must preserve acknowledged results and never imply safe replay. */
  metered?: true;
  providers?: readonly 'oa'[];
  aliases?: readonly string[];
  argument?: { name: string; required: boolean };
  options?: readonly { name: string; description: string }[];
  mcp?: { requires: 'none' | 'oa'; write?: true; files?: 'read' | 'write' };
}

const executionIdSchema = { type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' };
const emptyInput = { type: 'object', properties: {}, additionalProperties: false };
const string = { type: 'string' };
const oaDecimalId = { type: 'string', pattern: '^[1-9][0-9]{0,127}$' };
const nullableString = { type: ['string', 'null'] };
const workflowFormResolutionSchema = {
  type: 'object', additionalProperties: false, required: ['workflowId', 'workflowName', 'formId', 'source', 'fields'],
  properties: {
    workflowId: oaDecimalId, workflowName: nullableString, formId: oaDecimalId, fields: oaFormFieldListSchema,
    source: { enum: ['creatable-list', 'configured', 'enabled-form', 'workflow-instance'] },
  },
};
const oaFieldContent = { anyOf: [string, { type: 'boolean' }, { type: 'null' }] };
const workflowDetailOutputProperties = {
  requestId: oaDecimalId, workflowId: nullableString, requestName: nullableString,
  status: {
    type: 'object', additionalProperties: false, required: ['code', 'label'],
    properties: { code: nullableString, label: nullableString },
  },
  formData: {
    anyOf: [{ type: 'null' }, {
      type: 'object', additionalProperties: false, required: ['dataDetails'],
      properties: { dataDetails: { type: 'array', maxItems: 1000, items: {
        type: 'object', additionalProperties: false,
        required: ['detailId', 'rowId', 'fieldId', 'subFormId', 'dataIndex', 'dataKey', 'title', 'type', 'content', 'options'],
        properties: {
          detailId: nullableString, rowId: nullableString, fieldId: nullableString, subFormId: nullableString,
          dataIndex: { type: ['integer', 'null'] }, dataKey: nullableString, title: nullableString, type: nullableString,
          content: oaFieldContent,
          options: { type: 'array', maxItems: 1000, items: {
            type: 'object', additionalProperties: false, required: ['optionId', 'content', 'type'],
            properties: { optionId: nullableString, content: oaFieldContent, type: nullableString },
          } },
        },
      } } },
    }],
  },
};
const oaTemplateBindingProperties = { workflowId: oaDecimalId, formId: oaDecimalId, bindingRequestId: oaDecimalId };
const oaReferenceTemplateBindingSchema = { type: 'object', additionalProperties: false,
  required: ['workflowId', 'formId', 'bindingRequestId'], properties: oaTemplateBindingProperties };
const oaCreatableExpenseBindingSchema = { type: 'object', additionalProperties: false,
  required: ['workflowId', 'formId', 'bindingVerification'],
  properties: { ...oaTemplateBindingProperties, bindingVerification: { const: 'creatable-workflow' } } };
const connectionSchema = {
      type: 'object', additionalProperties: false,
      required: ['provider', 'environment', 'baseUrl', 'tenantKey', 'corpId', 'appKeyRef', 'appSecretRef'],
      properties: {
        provider: { const: 'oa' }, environment: { enum: ['test', 'production'] }, baseUrl: string, webBaseUrl: string, allowPrivateHttp: { type: 'boolean' },
        tenantKey: string, corpId: string, appKeyRef: string, appSecretRef: string, operatorId: string, workflowDrafts: oaWorkflowDraftPoliciesSchema, workflowApprovals: oaWorkflowApprovalPoliciesSchema,
        travelExpense: { oneOf: [oaReferenceTemplateBindingSchema, oaCreatableExpenseBindingSchema] },
        homeTravelExpense: { oneOf: [oaReferenceTemplateBindingSchema, oaCreatableExpenseBindingSchema] },
        travelApplication: oaReferenceTemplateBindingSchema,
      },
      if: { properties: { environment: { const: 'production' } }, required: ['environment'] },
      then: { properties: { travelExpense: oaReferenceTemplateBindingSchema, homeTravelExpense: oaReferenceTemplateBindingSchema } },
};
const profilesSchema = {
  type: 'array', items: {
    type: 'object', required: ['name', 'isDefault', 'connections'], additionalProperties: false,
    properties: { name: string, isDefault: { type: 'boolean' }, connections: { type: 'object', additionalProperties: string } },
  },
};

const oaAuthStatusSchema = {
    type: 'object', additionalProperties: false,
    required: ['provider', 'profile', 'connection', 'status', 'accessExpiresAt', 'operatorId', 'remoteVerified', 'cleanupPending'],
    properties: {
      provider: { const: 'oa' },
      profile: string,
      connection: string,
      status: { enum: ['logged-out', 'active', 'refresh-required', 'expired', 'authenticating', 'uncertain'] },
      accessExpiresAt: { type: ['integer', 'null'] },
      operatorId: { type: ['string', 'null'] },
      remoteVerified: { const: false },
      cleanupPending: { type: 'boolean' },
    },
};
const providerAuth = {
  providers: ['oa'] as const,
  options: [{ name: 'provider', description: 'Authentication provider. Defaults to oa.' }],
  inputSchema: { type: 'object', additionalProperties: false, properties: { provider: { const: 'oa' } } },
  outputSchema: oaAuthStatusSchema,
};

const oaIdentityOutput = {
  type: 'object', additionalProperties: false,
  required: ['provider', 'profile', 'connection', 'operatorId', 'verificationStatus', 'verifiedAt', 'expiresAt', 'source', 'permissionsVerified'],
  properties: {
    provider: { const: 'oa' },
    profile: string,
    connection: string,
    operatorId: { type: ['string', 'null'] },
    verificationStatus: { enum: ['not-configured', 'unverified', 'verified', 'expired', 'stale'] },
    verifiedAt: { type: ['integer', 'null'] },
    expiresAt: { type: ['integer', 'null'] },
    source: { enum: ['oa.queryEmployee.id', null] },
    permissionsVerified: { const: false },
  },
};

/** This registry contains implemented commands only. Planned business contracts live in docs/contracts. */
const registeredOperations: readonly OperationDefinition[] = [
  { id: 'state.inspect', command: ['state', 'inspect'], description: 'Inspect the local SQLite schema without migration, credentials or network.', effects: ['read'], inputSchema: emptyInput, outputSchema: stateInspectOutputSchema },
  { id: 'state.backup', command: ['state', 'backup'], description: 'Create one exclusive consistent local SQLite snapshot.', effects: ['read', 'local-file-write'], inputSchema: stateBackupInputSchema, outputSchema: stateBackupOutputSchema,
    options: [{ name: 'targetPath', description: 'New absolute snapshot path in an existing private directory.' }] },
  { id: 'state.migrate', command: ['state', 'migrate'], description: 'Back up the existing state before upgrading to the current schema.', effects: ['local-state-write', 'local-file-write'], inputSchema: stateMigrateInputSchema, outputSchema: stateMigrateOutputSchema,
    options: [{ name: 'backupPath', description: 'Required new absolute pre-migration snapshot path.' }] },
  { id: 'oa.invoice.query', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'invoice', 'query'],
    description: 'Search the configured operator visible invoice pool for one exact invoice number across reimbursement states.',
    effects: ['read'], inputSchema: invoiceQueryInputSchema, outputSchema: invoiceQueryOutputSchema,
    options: [{ name: 'number', description: 'Exact twenty-digit invoice number.' }, { name: 'pageSize', description: 'Records per page, 1–100.' },
      { name: 'maxPages', description: 'Maximum pages, 1–10; incomplete coverage remains explicit.' }] },
  { id: 'oa.invoice.inspect', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'invoice', 'inspect'], description: 'Read one explicit OA invoice entity without inferring reimbursement eligibility.',
    effects: ['read'], inputSchema: invoiceInspectInputSchema, outputSchema: invoiceInspectOutputSchema,
    options: [{ name: 'infoId', description: 'Exact OA invoice entity ID, not a file attachment ID.' }] },
  { id: 'oa.invoice.match', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'invoice', '+match'],
    description: 'Find one unused, non-deleted invoice matching all supplied facts in the operator-visible pool.',
    effects: ['read'], inputSchema: invoiceMatchInputSchema, outputSchema: invoiceMatchOutputSchema },
  { id: 'oa.invoice.materials.check', providers: ['oa'], mcp: { requires: 'none', files: 'read' }, command: ['oa', 'invoice', 'materials', 'check'],
    description: 'Check extracted invoice facts against original file digests and evidence without contacting OA.',
    effects: ['read'], inputSchema: invoiceMaterialsInputSchema, outputSchema: invoiceMaterialsOutputSchema },
  { id: 'oa.workflow.form.options', providers: ['oa'], command: ['oa', 'workflow', 'form', 'options'], mcp: { requires: 'oa' },
    description: 'Read one page of OA dropdown options for an exact workflow field. Match by the returned option ID.',
    effects: ['read'], inputSchema: fieldOptionsInputSchema, outputSchema: fieldOptionsOutputSchema,
    options: [{ name: 'fieldId', description: 'Exact workflow field ID.' }, { name: 'page', description: 'One-based page.' },
      { name: 'pageSize', description: 'Options per page, 1–100.' }] },
  { id: 'oa.workflow.draft.create', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'workflow', 'draft', 'create'],
    description: '保存当前操作者可发起的流程草稿。已识别且未显式输入的发起或申请账号字段，会按已核实的操作者、单位、部门和申请日期写入。普通主表附件使用 value.fileIds 绑定已上传的 OA 文件 ID。readback=live 时，draftAssessment.verifiedMainFieldIds 列出写后核实的字段。按 receipt 回复单号及链接。',
    effects: ['remote-write'], inputSchema: workflowDraftCreateInputSchema, outputSchema: workflowDraftCreateOutputSchema },
  { id: 'oa.workflow.form.candidates', providers: ['oa'], mcp: { requires: 'oa' }, command: ['oa','workflow','form','candidates'],
    description: 'Look up formal employee or department IDs for an exact name and show every matching candidate.',
    effects: ['read'], inputSchema: directoryCandidatesInputSchema, outputSchema: directoryCandidatesOutputSchema,
    options: [{ name: 'kind', description: 'person or department.' }, { name: 'name', description: 'Exact formal name.' }] },
  { id: 'oa.workflow.request.decision.options', providers: ['oa'], mcp: { requires: 'oa' }, command: ['oa','workflow','request','decision-options'],
    description: 'List current approval and return destinations for one explicitly configured approval node.',
    effects: ['read'], inputSchema: decisionOptionsInputSchema, outputSchema: decisionOptionsOutputSchema },
  ...(['approve','reject'] as const).map(action => ({ id: 'oa.workflow.request.' + action, providers: ['oa'] as const,
    mcp: { requires: 'oa' as const, write: true as const }, command: ['oa','workflow','request',action],
    description: action === 'approve' ? 'Approve one pending request with an explicit opinion on a registered approval node.' :
      'Return one pending request to an explicit OA-authorized destination with an opinion.',
    effects: ['remote-write'] as const, inputSchema: decisionInputSchema, outputSchema: decisionOutputSchema })),
  { id: 'oa.workflow.draft.routes', providers: ['oa'], mcp: { requires: 'oa' }, command: ['oa', 'workflow', 'draft', 'routes'],
    description: 'List OA-verified choices for first submission of one owned draft. Pass an exact returned selection to draft submit.',
    effects: ['read'], inputSchema: requestRouteTargetSchema, outputSchema: draftRoutesOutputSchema,
    options: [{ name: 'workflowId', description: 'Configured generic workflow definition.' }, { name: 'requestId', description: 'Exact owned draft.' }] },
  { id: 'oa.workflow.draft.submit', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'workflow', 'draft', 'submit'],
    description: 'Submit an owned generic draft once from its configured start node after OA verifies required fields and routing.',
    effects: ['remote-write'], inputSchema: workflowDraftSubmitInputSchema, outputSchema: workflowDraftSubmitOutputSchema,
    options: [{ name: 'workflowId', description: 'Approved generic workflow definition.' }, { name: 'requestId', description: 'Exact existing draft.' }] },
  { id: 'oa.workflow.travel.application.draft', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'workflow', 'travel-application', 'draft'],
    description: 'Save and verify a draft for the ordinary 出差申请 workflow with confirmed applicant, reason and itinerary rows.',
    effects: ['remote-write'], inputSchema: travelApplicationDraftInputSchema, outputSchema: travelApplicationDraftOutputSchema },
  { id: 'oa.workflow.form.fill', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['oa', 'workflow', 'form', 'fill'],
    description: '续填当前操作者的可编辑草稿，核对其余既有值。支持追加普通主表附件，也可按 form context 给已绑定的普通出差申请原草稿补附件。expected 传当前 fileIds 或 null，value.fileIds 保留原文件并加上新文件。成功且 readback=live 时，可按 draftAssessment.verifiedMainFieldIds 和本次输入直接回复已核实的主表值，按 receipt 回复单号及链接。用户要求刷新或查看其他字段时再读草稿。',
    effects: ['remote-write'], inputSchema: workflowFormFillInputSchema, outputSchema: workflowFormFillOutputSchema },
  { id: 'oa.file.inspect', providers: ['oa'], mcp: { requires: 'none', files: 'read' }, command: ['oa', 'file', 'inspect'],
    description: 'Read SHA-256, media type and byte length for 1–10 PDF, OFD, Word, PNG or JPEG files without contacting OA. Results follow input order.',
    effects: ['read'], inputSchema: oaFileInspectInputSchema, outputSchema: oaFileInspectOutputSchema },
  { id: 'oa.file.info', providers: ['oa'], mcp: { requires: 'oa' }, command: ['oa', 'file', 'info'],
    description: 'Read metadata for explicit OA attachment IDs in the configured operator scope.',
    effects: ['read'], inputSchema: oaFileInfoInputSchema, outputSchema: oaFileInfoOutputSchema,
    options: [{ name: 'module', description: 'OA attachment module, when known.' }] },
  { id: 'oa.file.preview', providers: ['oa'], mcp: { requires: 'oa' }, command: ['oa', 'file', 'preview'],
    description: 'Request an authorized OA file preview URL from the specified WPS or YOZO plugin.',
    effects: ['read'], inputSchema: oaFilePreviewInputSchema, outputSchema: oaFilePreviewOutputSchema,
    options: [{ name: 'fileId', description: 'Exact OA attachment ID.' },
      { name: 'plugType', description: 'Configured WPS_MIDDLE_STATION_GENERIC or YOZO_FCS plugin.' }] },
  { id: 'oa.file.download', providers: ['oa'], mcp: { requires: 'oa', files: 'write' }, command: ['oa', 'file', 'download'],
    description: 'Download one authorized OA attachment to an exclusive local path.',
    effects: ['read', 'local-file-write'], inputSchema: oaFileDownloadInputSchema, outputSchema: oaFileDownloadOutputSchema,
    options: [{ name: 'fileId', description: 'Exact OA attachment ID.' }, { name: 'targetPath', description: 'Absolute destination path.' },
      { name: 'module', description: 'OA attachment module, when known.' }, { name: 'maxBytes', description: 'Maximum download size in bytes.' }] },
  { id: 'oa.file.upload', providers: ['oa'], mcp: { requires: 'oa', write: true, files: 'read' }, command: ['oa', 'file', 'upload'],
    description: 'Upload one ordinary PDF or Word attachment and return its file ID and upload receipt.',
    effects: ['remote-write'], inputSchema: oaFileUploadInputSchema, outputSchema: oaFileUploadOutputSchema },
  { id: 'oa.invoice.upload', providers: ['oa'], mcp: { requires: 'oa', write: true, files: 'read' }, command: ['oa', 'invoice', 'upload'],
    description: 'Upload one PDF or OFD invoice original through the dedicated invoice upload interface and return its file receipt.',
    effects: ['remote-write'], inputSchema: invoiceUploadInputSchema, outputSchema: invoiceUploadOutputSchema },
  { id: 'oa.invoice.recognize', providers: ['oa'], mcp: { requires: 'oa', write: true, files: 'read' }, command: ['oa', 'invoice', 'recognize'],
    description: '上传一张 PDF 或 OFD 发票原件，识别票号、开票日、购买方及价税合计。行程和到达时刻须从其他证据核实。识别不入票夹。',
    effects: ['remote-write'], inputSchema: invoiceRecognizeInputSchema, outputSchema: invoiceRecognizeOutputSchema,
    options: [{ name: 'path', description: 'Absolute path to the original PDF or OFD invoice.' },
      { name: 'sha256', description: 'Expected SHA-256 of the original, if already known.' }] },
  { id: 'oa.city.search', providers: ['oa'], mcp: { requires: 'none' }, command: ['oa', 'city', 'search'],
    description: 'Find explicit country/province/city records in the fixed OA City snapshot without credentials or network.',
    effects: ['read'], inputSchema: homeCitySearchInputSchema, outputSchema: homeCitySearchOutputSchema,
    options: [{ name: 'query', description: 'Explicit country, province or city label to find in the fixed City snapshot.' },
      { name: 'limit', description: 'Maximum candidates; truncated results never imply a unique choice.' }] },
  ...legacyExpenseOperations,

  {
    id: 'skills.list', command: ['skills', 'list'], description: 'List the bundled task guidance offline.', effects: ['read'],
    inputSchema: emptyInput,
    outputSchema: {
      type: 'object', additionalProperties: false, required: ['version', 'skills'],
      properties: {
        version: string,
        skills: {
          type: 'array', items: {
            type: 'object', additionalProperties: false,
            required: ['id', 'name', 'description', 'directory', 'dependencies'],
            properties: {
              id: string, name: string, description: string, directory: string,
              dependencies: { type: 'array', items: string },
              operations: { type: 'array', items: string, minItems: 1, uniqueItems: true },
            },
          },
        },
      },
    },
  },
  {
    id: 'skills.export', command: ['skills', 'export'], description: 'Export a bundled Skill and its dependencies into a new directory.', effects: ['local-file-write'],
    argument: { name: 'skill', required: true },
    options: [{ name: 'targetDir', description: 'New destination directory; its parent must already exist.' }],
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['skill', 'targetDir'],
      properties: { skill: { enum: skillExportIds }, targetDir: { type: 'string', minLength: 1 } },
    },
    outputSchema: {
      type: 'object', additionalProperties: false, required: ['version', 'skill', 'targetDir', 'skills', 'files'],
      properties: {
        version: string, skill: string, targetDir: string, skills: { type: 'array', items: string },
        files: {
          type: 'array', items: {
            type: 'object', additionalProperties: false, required: ['path', 'bytes', 'sha256'],
            properties: { path: string, bytes: { type: 'integer', minimum: 0 }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
          },
        },
      },
    },
  },
  {
    id: 'system.info', command: ['info'], description: 'Show CLI and runtime versions.', effects: ['read'],
    mcp: { requires: 'none' },
    inputSchema: emptyInput,
    outputSchema: {
      type: 'object', required: ['version', 'node', 'platform', 'arch'], additionalProperties: false,
      properties: { version: { type: 'string' }, node: { type: 'string' }, platform: { type: 'string' }, arch: { type: 'string' } },
    },
  },
  {
    id: 'system.doctor', command: ['doctor'], description: 'Inspect local configuration or explicitly probe OA with --live.', effects: ['read'],
    options: [
      { name: 'provider', description: 'Diagnostic provider. Live probes default to oa.' },
      { name: 'live', description: 'Probe the selected OA connection using its configured operator.' },
    ],
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { provider: { const: 'oa' }, live: { type: 'boolean' } },
    },
    outputSchema: {
      oneOf: [
        {
          type: 'object', required: ['version', 'node', 'paths', 'configuration', 'profiles', 'remoteVerified'], additionalProperties: false,
          properties: {
            version: string, node: string, configuration: { enum: ['valid', 'missing'] }, remoteVerified: { const: false }, profiles: profilesSchema,
            paths: { type: 'object', required: ['configPath', 'configHome', 'stateHome'], additionalProperties: false,
              properties: { configPath: string, configHome: string, stateHome: string } },
          },
        },
        {
          type: 'object', additionalProperties: false,
          required: ['version', 'node', 'provider', 'profile', 'connection', 'operatorId', 'remoteVerified', 'permissionsVerified', 'probe'],
          properties: {
            version: string, node: string, provider: { const: 'oa' }, profile: string, connection: string, operatorId: string,
            remoteVerified: { const: true }, permissionsVerified: { const: false },
            probe: {
              type: 'object', additionalProperties: false, required: ['operation', 'page', 'pageSize', 'checkedAt'],
              properties: {
                operation: { const: 'oa.workflow.todo' }, page: { const: 1 }, pageSize: { const: 1 },
                checkedAt: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
      ],
    },
  },
  {
    id: 'profile.list', command: ['profile', 'list'], description: 'List explicitly configured profiles.', effects: ['read'],
    inputSchema: emptyInput,
    outputSchema: { type: 'object', required: ['profiles'], additionalProperties: false, properties: { profiles: profilesSchema } },
  },
  {
    id: 'profile.show', command: ['profile', 'show'], description: 'Show the selected profile and credential references without resolving secrets.', effects: ['read'],
    argument: { name: 'name', required: false },
    inputSchema: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', minLength: 1 } } },
    outputSchema: {
      type: 'object', required: ['name', 'connections'], additionalProperties: false,
      properties: { name: string, connections: {
        type: 'object', additionalProperties: {
          type: 'object', required: ['id', 'config', 'supported'], additionalProperties: false,
          properties: { id: string, config: connectionSchema, supported: { type: 'boolean' } },
        },
      } },
    },
  },
  {
    id: 'profile.use', command: ['profile', 'use'], description: 'Atomically select a configured default profile.', effects: ['local-config-write'],
    argument: { name: 'name', required: true },
    inputSchema: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1 } } },
    outputSchema: { type: 'object', required: ['defaultProfile'], additionalProperties: false, properties: { defaultProfile: { type: 'string' } } },
  },
  {
    ...providerAuth,
    id: 'auth.login', command: ['auth', 'login'], description: 'Establish the selected provider session.', effects: ['auth-session-write'],
  },
  {
    ...providerAuth,
    id: 'auth.status', command: ['auth', 'status'], description: 'Show local provider session status without accessing credentials or services.', effects: ['read'],
    mcp: { requires: 'oa' },
  },
  {
    ...providerAuth,
    id: 'auth.logout', command: ['auth', 'logout'], description: 'Log out the selected provider session.', effects: ['auth-session-write'],
  },
  { id: 'oa.auth.code.issue', providers: ['oa'], command: ['oa', 'auth', 'get-code'], description: 'Issue and securely cache one short-lived OA authorization code.',
    effects: ['auth-session-write'], inputSchema: emptyInput, outputSchema: { type: 'object', additionalProperties: false,
      required: ['codeIssued', 'expiresAt'], properties: { codeIssued: { const: true }, expiresAt: { type: 'integer', minimum: 1 } } } },
  { id: 'oa.auth.token', providers: ['oa'], command: ['oa', 'auth', 'token'], description: 'Consume the current profile authorization code and securely store the OA session.',
    effects: ['auth-session-write'], inputSchema: emptyInput, outputSchema: oaAuthStatusSchema },
  { id: 'oa.auth.refresh', providers: ['oa'], command: ['oa', 'auth', 'refresh'], description: 'Renew the stored OA session when needed and report whether a refresh occurred.',
    effects: ['auth-session-write'], inputSchema: emptyInput, outputSchema: { ...oaAuthStatusSchema,
      required: [...oaAuthStatusSchema.required, 'renewed'], properties: { ...oaAuthStatusSchema.properties, renewed: { type: 'boolean' } } } },
  {
    id: 'oa.person.resolve', providers: ['oa'], command: ['oa', 'person', 'resolve'],
    mcp: { requires: 'oa' },
    description: 'Find an OA employee by exact ID or name without changing the configured operator.', effects: ['read'],
    options: [
      { name: 'id', description: 'Exact OA employee ID.' },
      { name: 'name', description: 'Exact OA employee name.' },
    ],
    inputSchema: {
      type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1,
      properties: {
        id: oaDecimalId,
        name: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
      },
    },
    outputSchema: {
      type: 'object', additionalProperties: false, required: ['operatorId', 'name'],
      properties: { operatorId: string, name: string },
    },
  },
  {
    id: 'oa.identity.show', providers: ['oa'], command: ['oa', 'identity', 'show'],
    mcp: { requires: 'oa' },
    description: 'Show the configured OA operator and its local verification status.', effects: ['read'],
    inputSchema: emptyInput, outputSchema: oaIdentityOutput,
  },
  {
    id: 'oa.identity.verify', providers: ['oa'], command: ['oa', 'identity', 'verify'],
    mcp: { requires: 'oa', write: true },
    description: 'Verify the configured OA operator by exact employee ID and save the result locally.', effects: ['read', 'local-state-write'],
    inputSchema: emptyInput, outputSchema: oaIdentityOutput,
  },
  {
    id: 'oa.workflow.todo', providers: ['oa'], command: ['oa', 'workflow', '+todo'],
    mcp: { requires: 'oa' },
    description: '查询当前 OA 操作者的审批待办，返回审批编号、标题、发起人、当前环节、接收时间和 PC 端地址。', effects: ['read'],
    options: [
      { name: 'page', description: 'Starting page.' },
      { name: 'pageSize', description: 'Items per page.' },
      { name: 'all', description: 'Read successive pages within the configured limits.' },
      { name: 'maxPages', description: 'Page limit with --all.' },
      { name: 'maxItems', description: 'Item limit with --all.' },
      { name: 'cursor', description: 'Continue with the same workflow and title filters from a previous result.' },
      { name: 'requestName', description: 'OA-side request title filter applied before pagination.' },
      { name: 'workflowId', description: 'Exact OA workflow definition ID to filter pending requests.' },
    ],
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        page: { type: 'integer', minimum: 1, maximum: 1_000_000, default: 1 },
        pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        all: { type: 'boolean', default: false },
        maxPages: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        maxItems: { type: 'integer', minimum: 1, maximum: 10_000, default: 1000 },
        cursor: { type: 'string', minLength: 1, maxLength: 2048 },
        requestName: requestNameFilter,
        workflowId: oaDecimalId,
      },
      allOf: [
        {
          if: { properties: { cursor: {} }, required: ['cursor'] },
          then: { properties: { page: false, pageSize: false } },
        },
        {
          if: { properties: { all: { const: true } }, required: ['all'] },
          else: { properties: { maxPages: false, maxItems: false } },
        },
      ],
    },
    outputSchema: {
      type: 'object', additionalProperties: false, required: ['items', 'pagination'],
      properties: {
        items: {
          type: 'array', maxItems: 10_000,
          items: {
            type: 'object', additionalProperties: false,
            required: ['requestId', 'requestName', 'workflowId', 'requestMark', 'creatorName', 'currentNodeNames', 'receiveTime', 'pcUrl'],
            properties: { requestId: oaDecimalId, requestName: nullableString, workflowId: nullableString,
              requestMark: nullableString, creatorName: nullableString,
              currentNodeNames: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 4096 } },
              receiveTime: nullableString, pcUrl: { type: ['string', 'null'], minLength: 1, maxLength: 16384 } },
          },
        },
        pagination: {
          type: 'object', additionalProperties: false,
          required: ['page', 'pageSize', 'pagesRead', 'hasMore', 'nextCursor', 'truncated'],
          properties: {
            page: { type: 'integer', minimum: 1, maximum: 1_000_000 },
            pageSize: { type: 'integer', minimum: 1, maximum: 100 },
            pagesRead: { type: 'integer', minimum: 1, maximum: 100 },
            hasMore: { type: ['boolean', 'null'] },
            nextCursor: { type: ['string', 'null'], minLength: 1, maxLength: 2048 },
            truncated: { type: 'boolean' },
          },
        },
      },
    },
  },
  {
    id: 'oa.workflow.todo.count', providers: ['oa'], command: ['oa', 'workflow', 'todo-count'], mcp: { requires: 'oa' },
    description: 'Count pending OA requests for the configured operator without reading the list.', effects: ['read'],
    inputSchema: todoCountInputSchema, outputSchema: todoCountOutputSchema,
    options: [{ name: 'mergeShow', description: 'Respect the configured OA multiple-identity display preference.' },
      { name: 'disturbDataType', description: '0 for all, 1 to exclude muted items, or 2 for muted items only.' },
      { name: 'workflowId', description: 'Exact OA workflow definition ID to filter.' },
      { name: 'requestName', description: 'OA request title filter.' }],
  },
  {
    id: 'oa.workflow.detail', providers: ['oa'], command: ['oa', 'workflow', '+detail'],
    mcp: { requires: 'oa' },
    description: 'Read an OA request for the configured operator.', effects: ['read'],
    options: [{ name: 'requestId', description: 'Exact OA request ID.' }],
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['requestId'], properties: { requestId: oaDecimalId },
    },
    outputSchema: {
      type: 'object', additionalProperties: false, required: Object.keys(workflowDetailOutputProperties), properties: workflowDetailOutputProperties,
    },
  },
  {
    id: 'oa.workflow.request.get', providers: ['oa'], command: ['oa', 'workflow', 'request', 'get'], mcp: { requires: 'oa' },
    description: 'Read an exact OA request through the core OpenAPI route, with optional approval logs.', effects: ['read'],
    inputSchema: coreDetailInputSchema, outputSchema: {
      type: 'object', additionalProperties: false, required: [...Object.keys(workflowDetailOutputProperties), 'logs'],
      properties: { ...workflowDetailOutputProperties, logs: oaCoreDetailLogsSchema },
    },
    options: [{ name: 'requestId', description: 'Exact OA request ID.' }, { name: 'includeLogs', description: 'Include approval logs.' },
      { name: 'logLimit', description: 'Maximum approval log entries, 1–100, with --include-logs.' }],
  },
  { id: 'oa.workflow.request.actions', providers: ['oa'], command: ['oa', 'workflow', 'request', 'actions'], mcp: { requires: 'oa' },
    description: 'Read the OA buttons visible to the current operator on an exact request and optional node.', effects: ['read'],
    options: [{ name: 'requestId', description: 'Exact OA request ID.' }, { name: 'nodeId', description: 'Restrict to this OA node ID.' }],
    inputSchema: requestActionsInputSchema, outputSchema: requestActionsOutputSchema },
  ...(['mine', 'handled', 'all'] as const).map((kind): OperationDefinition => ({
    id: `oa.workflow.request.list.${kind}`, providers: ['oa'], command: ['oa', 'workflow', 'request', `list-${kind}`], mcp: { requires: 'oa' },
    description: {
      mine: 'List request instances initiated by the configured OA operator. Check an exact request before editing.',
      handled: 'List workflow requests already handled by the configured OA operator.',
      all: 'List workflow requests in which the configured OA operator participates.',
    }[kind], effects: ['read'],
    inputSchema: workflowListInputSchema, outputSchema: workflowListOutputSchema,
    options: [{ name: 'page', description: 'One-based list page.' }, { name: 'pageSize', description: 'Page size, 1–100.' },
      { name: 'workflowId', description: 'Exact OA workflow definition ID to filter this list of requests.' },
      { name: 'requestName', description: 'OA-side request title filter applied before pagination.' }],
  })),
  {
    id: 'oa.workflow.request.logs', providers: ['oa'], command: ['oa', 'workflow', 'request', 'logs'], mcp: { requires: 'oa' },
    description: 'Read one page of signing opinions on an exact OA request visible to the configured operator.', effects: ['read'],
    inputSchema: workflowLogPageInputSchema, outputSchema: workflowLogPageOutputSchema,
    options: [{ name: 'requestId', description: 'Exact OA request ID.' }, { name: 'page', description: 'One-based approval log page.' },
      { name: 'pageSize', description: 'Maximum entries per page, 1–100 (default 10).' }],
  },
  {
    id: 'oa.workflow.draft.list', providers: ['oa'], command: ['oa', 'workflow', 'draft', 'list'], mcp: { requires: 'oa' },
    description: 'Find recent known OA request IDs from this operator’s local draft creation records. Check an exact request before editing.', effects: ['read'],
    inputSchema: emptyInput, outputSchema: localDraftListOutputSchema,
  },
  {
    id: 'oa.workflow.draft.inspect', providers: ['oa'], command: ['oa', 'workflow', 'draft', 'inspect'], mcp: { requires: 'oa' },
    description: 'Inspect a selected owned draft and optionally compare known form and field values after a lost creation receipt. Returns no field values.', effects: ['read'],
    options: [{ name: 'requestId', description: 'Exact, user-selected OA request ID.' }],
    inputSchema: workflowDraftInspectInputSchema,
    outputSchema: workflowDraftInspectOutputSchema,
  },
  {
    id: 'oa.workflow.approval.data.list', providers: ['oa'], command: ['oa', 'workflow', 'approval-data', 'list'], mcp: { requires: 'oa' },
    description: 'Discover approval data IDs visible to the current OA operator for a form. Read one page before selecting IDs for attachment detail.',
    effects: ['read'], inputSchema: oaApprovalDataListInputSchema, outputSchema: oaApprovalDataListOutputSchema,
    options: [{ name: 'formId', description: 'Exact OA form ID.' }, { name: 'page', description: 'One-based page, default 1.' },
      { name: 'pageSize', description: 'Page size, 1–200. Defaults to 20.' }],
  },
  {
    id: 'oa.workflow.approval.data.get', providers: ['oa'], command: ['oa', 'workflow', 'approval-data', 'get'], mcp: { requires: 'oa' },
    description: 'Read one OA approval data row and its available attachment download links by approval data ID.', effects: ['read'],
    inputSchema: oaApprovalDataGetInputSchema, outputSchema: oaApprovalDataGetOutputSchema,
    options: [{ name: 'approvalDataId', description: 'Exact OA approval data ID.' }],
  },
  {
    id: 'oa.workflow.approval.data.batch.get', providers: ['oa'], command: ['oa', 'workflow', 'approval-data', 'batch-get'], mcp: { requires: 'oa' },
    description: 'Read up to ten exact OA approval data IDs supplied as approvalDataIds in --input or --json. Lists IDs OA did not return.', effects: ['read'],
    inputSchema: oaApprovalDataBatchInputSchema, outputSchema: oaApprovalDataBatchOutputSchema,
  },
  { id: 'oa.workflow.form.context', providers: ['oa'], command: ['oa', 'workflow', 'form', 'context'], mcp: { requires: 'oa' },
    description: 'Read ordinary draft fields by workflow ID, exact OA name or keyword. For travel or personal home-trip reimbursements use the dedicated expense draft tools. Zero or multiple matches return candidates. Provide workflow ID and draft ID for current draft values.',
    effects: ['read'], inputSchema: workflowFormContextInputSchema, outputSchema: workflowFormContextOutputSchema,
    options: [{ name: 'workflowId', description: 'Exact OA workflow definition ID.' },
      { name: 'workflowName', description: 'Exact name of a workflow the current operator can initiate.' },
      { name: 'keyword', description: 'Keyword in the name of a workflow the current operator can initiate.' },
      { name: 'limit', description: 'Maximum name or keyword candidates to return (default 20, maximum 50).' },
      { name: 'requestId', description: 'Existing owned draft ID. Use with workflow ID to inspect current values.' }] },
  {
    id: 'oa.workflow.form.info', providers: ['oa'], command: ['oa', 'workflow', 'form', 'info'], mcp: { requires: 'oa' },
    description: 'Read the main and detail form metadata associated with an exact OA workflow definition.', effects: ['read'],
    inputSchema: workflowFormInfoInputSchema, outputSchema: workflowFormInfoOutputSchema,
    options: [{ name: 'workflowId', description: 'Exact OA workflow definition ID.' },
      { name: 'needMainFormInfo', description: 'Request main form metadata.' }, { name: 'needDetailFormInfo', description: 'Request detail forms.' },
      { name: 'needMainFieldInfo', description: 'Request main form fields.' }, { name: 'needDetailFieldInfo', description: 'Request detail form fields.' }],
  },
  {
    id: 'oa.workflow.search', providers: ['oa'], command: ['oa', 'workflow', 'search'], mcp: { requires: 'oa' },
    description: 'Read available workflows by keyword. For 差旅报销有哪些流程 use keyword 差旅报销 to list the available standard travel and personal home-trip forms. Only when explicitly asked for the full OA directory set includeOutOfScope. This lookup does not create a draft.',
    effects: ['read'],
    options: [
      { name: 'keyword', description: 'A keyword contained in the OA workflow name.' },
      { name: 'limit', description: 'Maximum candidates to return (default 20, maximum 50).' },
      { name: 'resolveForm', description: 'Read the form and live field definitions when exactly one workflow matches.' },
      { name: 'includeOutOfScope', description: 'Include and label matching workflows outside the current business scope in a directory lookup.' },
    ],
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['keyword'], properties: {
        keyword: workflowSearchTextSchema, limit: workflowSearchLimitSchema,
        resolveForm: { type: 'boolean', description: 'Read the form and live field definitions when exactly one workflow matches.' },
        includeOutOfScope: { type: 'boolean' },
      },
    },
    outputSchema: {
      type: 'object', additionalProperties: false, required: ['items', 'matchCount', 'truncated'],
      properties: {
        ...workflowCandidatePageProperties,
        resolvedForm: { anyOf: [workflowFormResolutionSchema, { type: 'null' }] },
      },
    },
  },
  {
    id: 'oa.workflow.form.resolve', providers: ['oa'], command: ['oa', 'workflow', 'resolve-form'], mcp: { requires: 'oa' },
    description: 'Resolve an exact workflow the current OA operator can initiate, then read its form and field definitions.',
    effects: ['read'],
    options: [
      { name: 'workflowId', description: 'Exact OA workflow ID.' },
      { name: 'workflowName', description: 'Exact OA workflow name.' },
    ],
    inputSchema: {
      oneOf: [
        { type: 'object', additionalProperties: false, required: ['workflowId'], properties: {
          workflowId: { type: 'string', pattern: '^[1-9][0-9]{0,127}(?![\\s\\S])' },
        } },
        { type: 'object', additionalProperties: false, required: ['workflowName'], properties: {
          workflowName: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S', not: { pattern: '[\\u0000-\\u001f\\u007f-\\u009f]' } },
        } },
      ],
    },
    outputSchema: workflowFormResolutionSchema,
  },
  {
    id: 'oa.workflow.fields', providers: ['oa'], command: ['oa', 'workflow', 'fields'], mcp: { requires: 'oa' },
    description: 'Read field definitions for an explicit OA form without enabling writes.', effects: ['read'],
    options: [{ name: 'formId', description: 'Exact OA form ID to inspect.' }],
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['formId'], properties: { formId: oaDecimalId },
    },
    outputSchema: {
      type: 'object', additionalProperties: false, required: ['formId', 'fields'],
      properties: { formId: oaDecimalId, fields: oaFormFieldListSchema },
    },
  },
];

const trackedWrites = registeredOperations.filter(operation => operation.providers?.includes('oa') && operation.effects.includes('remote-write'));
export const trackedOaWriteIds = trackedWrites.map(operation => operation.id);
const statusInputSchema = (operationIds: readonly string[]) => ({ oneOf: [
  { type: 'object', additionalProperties: false, required: ['executionId'], properties: { executionId: executionIdSchema } },
  { type: 'object', additionalProperties: false, required: ['operation', 'idempotencyKey'], properties: {
    operation: { enum: operationIds },
    idempotencyKey: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\u0000-\\u001f\\u007f]+(?![\\s\\S])' },
  } },
] });
function trackedWriteInput(writes: readonly OperationDefinition[], field: 'operation' | 'executionId'): SchemaObject {
  // The execution ID resolves the exact operation before dispatch, even when two operations share an input shape.
  return { [field === 'operation' ? 'oneOf' : 'anyOf']: writes.map(({ id, inputSchema }) => {
    const schema = inputSchema as SchemaObject;
    return { ...schema, properties: { ...schema.properties, [field]: field === 'operation' ? { const: id } : executionIdSchema },
      required: [...schema.required, field] };
  }) };
}
export function oaExecutionOperationsFor(allowed?: ReadonlySet<string>): readonly OperationDefinition[] {
  const writes = allowed ? trackedWrites.filter(operation => allowed.has(operation.id)) : trackedWrites;
  if (writes.length === 0) return [];
  const ids = writes.map(operation => operation.id);
  const trackedWriteResult = { oneOf: [...new Set(writes.map(operation => operation.outputSchema))] };
  const statusResult = allowed ? { ...executionSummarySchema, properties: {
    ...executionSummarySchema.properties, operation: { enum: ids },
  } } : executionSummarySchema;
  return [
    { id: 'operations.prepare', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['operations', 'prepare'], argument: { name: 'operation', required: true },
      description: 'Read and prepare a supported OA write without uploading or saving remotely.', effects: ['read', 'local-state-write'],
      inputSchema: trackedWriteInput(writes, 'operation'), outputSchema: trackedWriteResult },
    { id: 'operations.apply', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['operations', 'apply'], argument: { name: 'executionId', required: true },
      description: 'Apply one prepared OA write with its original input and explicit confirmation.', effects: ['remote-write'],
      inputSchema: trackedWriteInput(writes, 'executionId'), outputSchema: trackedWriteResult },
    { id: 'operations.status', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['operations', 'status'], argument: { name: 'executionId', required: false },
      options: [{ name: 'operation', description: 'Locate by this supported operation plus the original --idempotency-key, instead of an execution ID.' }],
      description: 'Inspect local execution state without credentials or network.', effects: ['read'],
      inputSchema: statusInputSchema(ids), outputSchema: statusResult },
    { id: 'operations.reconcile', providers: ['oa'], mcp: { requires: 'oa', write: true }, command: ['operations', 'reconcile'], argument: { name: 'executionId', required: true },
      description: 'Read back a known OA object using its original input; never replay an uncertain write.', effects: ['read'],
      inputSchema: trackedWriteInput(writes, 'executionId'), outputSchema: trackedWriteResult },
  ];
}

export const operations: readonly OperationDefinition[] = [...registeredOperations, ...oaExecutionOperationsFor(), {
  id: 'api.raw', providers: ['oa'], command: ['api', 'raw'], description: 'Resolve an exact registered OA read route and execute its canonical business operation.', effects: ['read'],
  options: [{ name: 'provider', description: 'The registered oa provider.' }, { name: 'method', description: 'The exact registered HTTP method.' },
    { name: 'path', description: 'The exact registered relative API path; no arbitrary endpoint or credential overrides.' }],
  ...buildRawSchemas(registeredOperations),
}];

export function findOperation(id: string): OperationDefinition | undefined { return operations.find(op => op.id === id); }

export function mcpToolName(id: string): string { return `huaqing_${id.replaceAll('.', '_')}`; }

/** Preferred business entry points used by both MCP discovery and the installed Skill guide. */
export const oaTaskTitles: ReadonlyMap<string, string> = new Map([
  ['oa.workflow.todo', '查询我的审批待办'],
  ['oa.workflow.todo.count', '统计我的待办数量'],
  ['oa.workflow.detail', '按单号查看流程状态和表单值'],
  ['oa.workflow.draft.list', '查找自己可续填的草稿'],
  ['oa.workflow.search', '查可办理流程；差旅报销有哪些流程用关键词「差旅报销」，全部相关模板加 includeOutOfScope'],
  ['oa.workflow.form.context', '取得普通流程新建或续填所需的字段和原值'],
  ['oa.workflow.draft.create', '新建普通流程草稿'],
  ['oa.workflow.form.fill', '续填普通草稿，或给普通出差申请原草稿补附件'],
  ['oa.workflow.travel.application.draft', '保存出差申请草稿'],
  ['oa.expense.draft', '保存普通因公出差的差旅费报销草稿'],
  ['oa.expense.home.draft', '保存个人往返居住地费用报销草稿，同人多张票汇总也走此入口'],
  ['oa.expense.inspect', '查看报销草稿版本与行号，查行程及收款缺项时传 includeFillStatus:true'],
  ['oa.workflow.draft.routes', '查询普通草稿首次提交的可用路线'],
  ['oa.workflow.draft.submit', '首次提交已获授权的普通流程草稿'],
  ['oa.workflow.request.decision.options', '查看当前审批节点可办理的动作'],
]);

export function catalogSnapshot(provider?: 'oa'): object {
  return { schemaVersion: 1, operations: operations.filter(op => provider === undefined || op.providers === undefined || op.providers.includes(provider)).map(op => ({ ...op, availability: 'implemented' })) };
}
