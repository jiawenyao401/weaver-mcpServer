import { createHash } from 'node:crypto';
import { CliError } from '../../runtime/errors.js';
import { LocalState, guard, invalidInput, invalidTransition, label, maxExecutionSteps, validateHash,
  type ExecutionScope, type ExecutionStep } from '../../runtime/state.js';
import { TrackedExecution, type WriteApplication } from '../../runtime/write-execution.js';

const expenseAbandonGraceMs = 5 * 60_000;

interface ExpenseExecution {
  operation: string;
  status: 'prepared' | 'dispatching' | 'succeeded' | 'failed' | 'uncertain';
  owner: string | null;
  objectId: string | null;
  errorCode: string | null;
  expiresAt: number;
}

/** Local safeguards for invoice linking, financial completion and submission; keys contain hashes, never invoice numbers. */
export interface ExpenseResource {
  readonly kind: 'target' | 'invoice';
  readonly resourceKey: string;
}
type ExpenseResourcePhase = 'reserved' | 'linked' | 'uncertain' | 'submitted';
interface ExpenseResourceRow extends ExpenseResource {
  executionId: string;
  targetRequestId: string;
  phase: ExpenseResourcePhase;
  previousExecutionId: string | null;
}
const targetOnlyPatches = new Set(['oa.expense.amend', 'oa.expense.payment.fill', 'oa.expense.itinerary.fill', 'oa.expense.home.fill', 'oa.workflow.form.fill']);
const approvalSteps = new Map([['oa.workflow.request.approve', 'approve-request'], ['oa.workflow.request.reject', 'reject-request']]);
const expenseOperations = new Map([
  ...approvalSteps,
  ['oa.expense.draft', 'workflow-link'],
  ['oa.expense.invoice.save', 'invoice-save'],
  ['oa.expense.invoice.verify', 'verify-invoice'],
  ['oa.expense.invoice.link', 'link-invoice-data'],
  ...Array.from(targetOnlyPatches, operation => [operation, 'save-form-data'] as const),
  ['oa.expense.complete', 'complete-form-data'], ['oa.workflow.submit', 'submit-request'], ['oa.workflow.draft.submit', 'submit-request'],
]);

function expenseTargetKey(targetRequestId: string): string {
  return createHash('sha256').update(JSON.stringify(['target', targetRequestId])).digest('hex');
}
function expenseIdentifiers(applicationScope: string, executionId: string, targetRequestId: string): void {
  validateHash(applicationScope); label(executionId);
  if (typeof targetRequestId !== 'string' || /^[1-9][0-9]{0,127}(?![\s\S])/.exec(targetRequestId)?.[0] !== targetRequestId) throw invalidInput();
}
function knownExpenseWorkflowCreate(steps: readonly ExecutionStep[], targetRequestId: string): boolean {
  const creates = steps.filter(step => step.stepId === 'workflow-create');
  return creates.length === 1 && creates[0]!.status === 'succeeded' && creates[0]!.objectId === targetRequestId;
}
function invoiceAdmissionReceipt(steps: readonly ExecutionStep[]): string | null {
  const reuse = steps.find(step => step.stepId === 'invoice-reuse');
  if (reuse) {
    if (steps.some(step => step.stepId.startsWith('invoice-save')) || reuse.status !== 'succeeded' ||
      !reuse.objectId || !/^[1-9][0-9]{0,127}$/u.test(reuse.objectId)) return null;
    return reuse.objectId;
  }
  const save = steps.find(step => step.stepId === 'invoice-save');
  const receipts = steps.filter(step => step.stepId.startsWith('invoice-save.receipt.'));
  if (!save || save.status !== 'succeeded' || save.objectId === null || !/^[1-9][0-9]{0,127}$/u.test(save.objectId) ||
      receipts.length !== 1 || receipts[0]!.stepId !== 'invoice-save.receipt.0' || receipts[0]!.status !== 'succeeded' ||
      receipts[0]!.objectId !== save.objectId) return null;
  return save.objectId;
}
function invoiceAdmissionVerified(steps: readonly ExecutionStep[]): boolean {
  const infoId = invoiceAdmissionReceipt(steps);
  return infoId !== null && steps.some(step => step.stepId === 'invoice-verified' && step.status === 'succeeded' && step.objectId === infoId);
}
function invoiceAdmissionReleasable(steps: readonly ExecutionStep[]): boolean {
  if (steps.some(step => step.stepId === 'invoice-original-upload')) {
    // OCR uploads/preview do not create ticket entities. Only an actual admission or a reuse receipt can need financial recovery.
    return !steps.some(step => ['invoice-save', 'invoice-reuse'].includes(step.stepId) &&
      !(step.status === 'failed' && step.errorCode === 'WRITE_NOT_DISPATCHED'));
  }
  for (const step of steps) if (step.stepId === 'invoice-upload' || step.stepId === 'invoice-save') {
    if (step.status !== 'succeeded') {
      if (step.status === 'failed' && step.errorCode === 'WRITE_NOT_DISPATCHED') continue;
      return false;
    }
    if (step.stepId === 'invoice-save' && !invoiceAdmissionVerified(steps)) return false;
  }
  return true;
}
const workflowAuthenticityStep = /^(invoice\.[0-9])\.authenticity$/u;
function workflowAdmissionsReleasable(steps: readonly ExecutionStep[]): boolean {
  for (const step of steps) {
    const admission = /^(invoice\.[0-9])\.(upload|save)$/u.exec(step.stepId);
    if (!admission) continue;
    if (step.status !== 'succeeded') {
      if (step.status === 'failed' && step.errorCode === 'WRITE_NOT_DISPATCHED') continue;
      return false;
    }
    if (admission[2] !== 'save') continue;
    const receipts = steps.filter(child => child.stepId.startsWith(`${step.stepId}.receipt.`));
    if (step.objectId === null || !/^[1-9][0-9]{0,127}$/u.test(step.objectId) || receipts.length !== 1 ||
        receipts[0]!.stepId !== `${step.stepId}.receipt.0` || receipts[0]!.status !== 'succeeded' ||
        receipts[0]!.objectId !== step.objectId || !steps.some(verified => verified.stepId === `${admission[1]}.verified` &&
          verified.status === 'succeeded' && verified.objectId === step.objectId)) return false;
  }
  return true;
}
function definitiveVerificationRejection(errorCode: string | null): boolean {
  return errorCode === 'OA_INVOICE_VERIFICATION_REJECTED' || errorCode === 'OAUP1|OA_INVOICE_VERIFICATION_NOT_APPLICABLE|invoice-verify|1674' ||
    errorCode === 'OAUP1|OA_INVOICE_VERIFICATION_QUOTA|invoice-verify|6022' || errorCode === 'OAUP1|OA_INVOICE_VERIFICATION_QUOTA|invoice-verify|6028';
}
function expenseWorkflowBeforeLink(steps: readonly ExecutionStep[], targetRequestId: string): boolean {
  if (!knownExpenseWorkflowCreate(steps, targetRequestId)) return false;
  return steps.every(step => {
    if (step.status !== 'succeeded') return false;
    if (step.stepId === 'workflow-create' || /^support\.[0-9]$/u.test(step.stepId)) return true;
    if (/^(?:created-base|link-base)\.[a-f0-9]{64}$/u.test(step.stepId)) return step.objectId === targetRequestId;
    if (/^invoice\.[0-9]\.(?:preview|reuse)$/u.test(step.stepId)) return step.objectId !== null;
    const verified = /^(invoice\.[0-9])\.verified$/u.exec(step.stepId);
    if (verified) return step.objectId !== null && steps.some(saved => saved.stepId === `${verified[1]}.save` &&
      saved.status === 'succeeded' && saved.objectId === step.objectId);
    if (/^invoice\.[0-9]\.(?:upload|save)$/u.test(step.stepId)) {
      const receipts = steps.filter(child => child.stepId.startsWith(`${step.stepId}.receipt.`));
      return receipts.length > 0 && receipts.length <= 100 && step.errorCode === null &&
        receipts.every((child, index) => child.stepId === `${step.stepId}.receipt.${index}` &&
          child.status === 'succeeded' && child.objectId !== null && child.errorCode === null) &&
        new Set(receipts.map(child => child.objectId)).size === receipts.length &&
        step.objectId === (receipts.length === 1 ? receipts[0]!.objectId : null);
    }
    const child = /^(invoice\.[0-9]\.(?:upload|save))\.receipt\.(?:0|[1-9][0-9]?)$/u.exec(step.stepId);
    return child !== null && steps.some(parent => parent.stepId === child[1] && parent.status === 'succeeded');
  });
}
function resourceConflict(): CliError {
  return new CliError('OA_EXPENSE_RESOURCE_CONFLICT', 'This OA draft or invoice is already reserved by another execution.', {
    exitCode: 6, hint: 'Inspect the existing execution and reconcile its known result; do not change the idempotency key to repeat a write.',
  });
}

/** OA draft and invoice claims share the execution ledger and its original SQLite transactions. */
export class OaResourceState extends LocalState {
  /** Hold the target through the write and independent readback. A first submit permanently claims the target. */
  async applyTrackedDraftChange(applicationScope: string, scope: ExecutionScope, application: WriteApplication,
    targetRequestId: string, dispatchAndObserve: (tracker: TrackedExecution) => Promise<void>) {
    if (!targetOnlyPatches.has(application.operation) && !approvalSteps.has(application.operation) && application.operation !== 'oa.workflow.draft.submit') throw invalidTransition();
    const { executionId } = application;
    let claimed = false;
    try {
      return await TrackedExecution.apply(this, scope, application, async tracker => {
        this.claimExpenseResources(applicationScope, executionId, targetRequestId, []);
        claimed = true;
        await dispatchAndObserve(tracker);
        if (application.operation === 'oa.workflow.draft.submit') this.confirmExpenseResources(applicationScope, executionId, targetRequestId, 'submitted');
        else this.releaseVerifiedDraftPatchResources(applicationScope, executionId, targetRequestId);
        return targetRequestId;
      });
    } catch (failure) {
      if (claimed) try {
        if (!this.releaseExpenseResources(applicationScope, executionId, targetRequestId)) {
          this.markExpenseResourcesUncertain(applicationScope, executionId, targetRequestId);
        }
      } catch { /* Preserve the original error and the recorded write evidence. */ }
      throw failure;
    }
  }

  /** Atomically reserve the known target (always included) and every current invoice before a financial step. */
  claimExpenseResources(applicationScope: string, executionId: string, targetRequestId: string, resources: readonly ExpenseResource[]): void {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    if (!Array.isArray(resources) || resources.length > 101) throw invalidInput();
    const targetKey = expenseTargetKey(targetRequestId);
    const requested: ExpenseResource[] = [{ kind: 'target', resourceKey: targetKey }];
    const seen = new Set<string>();
    for (const resource of resources) {
      if (!resource || (resource.kind !== 'target' && resource.kind !== 'invoice')) throw invalidInput();
      validateHash(resource.resourceKey);
      if (seen.has(resource.resourceKey) || (resource.kind === 'target' && resource.resourceKey !== targetKey) ||
          (resource.kind === 'invoice' && resource.resourceKey === targetKey)) throw invalidInput();
      seen.add(resource.resourceKey);
      if (resource.kind !== 'target') requested.push({ kind: resource.kind, resourceKey: resource.resourceKey });
    }
    guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId);
      const steps = this.getSteps(executionId);
      // Only the fixed default workflow can reserve after its known create and invoice admission.
      // Legacy drafts and every step at or after the financial write remain outside this seam.
      const beforeFinancialWrite = execution.operation === 'oa.expense.draft'
        ? expenseWorkflowBeforeLink(steps, targetRequestId)
        : steps.length === 0;
      if (execution.status !== 'dispatching' || execution.owner === null || !beforeFinancialWrite) throw invalidTransition();
      if ((targetOnlyPatches.has(execution.operation) || approvalSteps.has(execution.operation) || execution.operation === 'oa.workflow.draft.submit') && requested.length !== 1) throw invalidTransition();
      if (['oa.expense.invoice.save', 'oa.expense.invoice.verify'].includes(execution.operation) &&
          requested.filter(resource => resource.kind === 'invoice').length !== 1) throw invalidTransition();
      if (this.db.prepare(`SELECT 1 FROM expense_resource_claim WHERE application_scope = ? AND execution_id = ? AND target_request_id <> ? LIMIT 1`)
        .get(applicationScope, executionId, targetRequestId)) throw invalidTransition();
      const current = requested.map(resource => ({ resource, row: this.db.prepare(`SELECT kind, resource_key AS resourceKey,
        execution_id AS executionId, target_request_id AS targetRequestId, phase, previous_execution_id AS previousExecutionId
        FROM expense_resource_claim WHERE application_scope = ? AND resource_key = ?`).get(applicationScope, resource.resourceKey) as ExpenseResourceRow | undefined }));
      // Check the whole set before transferring anything; a failed invoice claim cannot leave a new target reservation.
      for (const { resource, row } of current) {
        if (!row) continue;
        // An approval temporarily borrows the already-submitted request. Invoice claims and any live writer stay fenced.
        if (approvalSteps.has(execution.operation) && row.kind === 'target' && resource.kind === 'target' &&
          row.targetRequestId === targetRequestId && row.phase === 'submitted') {
          const owner = this.expenseExecution(row.executionId);
          if (['succeeded', 'uncertain'].includes(owner.status) &&
            ['oa.workflow.submit', 'oa.workflow.draft.submit'].includes(owner.operation)) continue;
        }
        if (row.kind !== resource.kind || row.targetRequestId !== targetRequestId || row.phase === 'submitted' ||
            (row.executionId !== executionId && (!this.transferableExpenseResource(row) ||
              execution.operation === 'oa.expense.invoice.save' && resource.kind === 'invoice'))) throw resourceConflict();
      }
      const insert = this.db.prepare(`INSERT INTO expense_resource_claim
        (application_scope, resource_key, kind, execution_id, target_request_id, phase) VALUES (?, ?, ?, ?, ?, 'reserved')`);
      const transfer = this.db.prepare(`UPDATE expense_resource_claim SET execution_id = ?, previous_execution_id = ?, phase = 'reserved'
        WHERE application_scope = ? AND resource_key = ?`);
      for (const { resource, row } of current) {
        if (!row) insert.run(applicationScope, resource.resourceKey, resource.kind, executionId, targetRequestId);
        else if (row.executionId !== executionId) transfer.run(executionId, row.executionId, applicationScope, resource.resourceKey);
      }
    }).immediate());
  }

  /** Admission preparation is read-only, but cannot bypass another entry point's pending invoice. */
  assertInvoiceAdmissionAvailable(applicationScope: string, targetRequestId: string, invoiceKey: string, executionId?: string): void {
    expenseIdentifiers(applicationScope, executionId ?? 'invoice-admission-preflight', targetRequestId); validateHash(invoiceKey);
    const targetKey = expenseTargetKey(targetRequestId); if (invoiceKey === targetKey) throw invalidInput();
    guard(() => {
      const rows = this.db.prepare(`SELECT kind, resource_key AS resourceKey, execution_id AS executionId,
        target_request_id AS targetRequestId, phase, previous_execution_id AS previousExecutionId
        FROM expense_resource_claim WHERE application_scope = ? AND resource_key IN (?, ?)`)
        .all(applicationScope, targetKey, invoiceKey) as ExpenseResourceRow[];
      for (const row of rows) {
        const kind = row.resourceKey === targetKey ? 'target' : 'invoice';
        if (row.kind !== kind || row.targetRequestId !== targetRequestId || row.phase === 'submitted' ||
            row.executionId !== executionId && (kind === 'invoice' || !this.transferableExpenseResource(row))) throw resourceConflict();
      }
    });
  }

  /** Add the canonical number while keeping the source claim. An existing reservation identifies the only entity eligible for reuse. */
  reserveRecognizedInvoice(applicationScope: string, executionId: string, targetRequestId: string, originalKey: string,
    numberKey: string): string | null {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    validateHash(originalKey); validateHash(numberKey);
    if (new Set([originalKey, numberKey, expenseTargetKey(targetRequestId)]).size !== 3) throw invalidInput();
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId), steps = this.getSteps(executionId);
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (execution.operation !== 'oa.expense.invoice.save' || execution.status !== 'dispatching' || execution.owner === null ||
        rows.length !== 2 || !rows.some(row => row.kind === 'invoice' && row.resourceKey === originalKey) ||
        !rows.some(row => row.kind === 'target' && row.resourceKey === expenseTargetKey(targetRequestId)) ||
        rows.some(row => row.phase !== 'reserved') || !steps.some(step => step.stepId === 'invoice-original-upload' && step.status === 'succeeded') ||
        !steps.some(step => step.stepId === 'invoice-preview' && step.status === 'succeeded') ||
        steps.some(step => step.stepId.startsWith('invoice-save') || step.stepId === 'invoice-reuse')) throw invalidTransition();
      const prior = this.db.prepare(`SELECT kind, resource_key AS resourceKey, execution_id AS executionId,
        target_request_id AS targetRequestId, phase, previous_execution_id AS previousExecutionId
        FROM expense_resource_claim WHERE application_scope = ? AND resource_key = ?`).get(applicationScope, numberKey) as ExpenseResourceRow | undefined;
      if (!prior) {
        this.db.prepare(`INSERT INTO expense_resource_claim (application_scope, resource_key, kind, execution_id, target_request_id, phase)
          VALUES (?, ?, 'invoice', ?, ?, 'reserved')`).run(applicationScope, numberKey, executionId, targetRequestId);
        return null;
      }
      if (prior.kind !== 'invoice' || prior.targetRequestId !== targetRequestId || prior.phase !== 'reserved' ||
        !this.transferableExpenseResource(prior)) throw resourceConflict();
      const existingId = invoiceAdmissionReceipt(this.getSteps(prior.executionId));
      if (!existingId) throw resourceConflict();
      this.db.prepare(`UPDATE expense_resource_claim SET execution_id = ?, previous_execution_id = ?
        WHERE application_scope = ? AND resource_key = ?`).run(executionId, prior.executionId, applicationScope, numberKey);
      return existingId;
    }).immediate());
  }

  /** A positive, source-matched admission readback resolves safeguards without claiming a form link. */
  confirmInvoiceAdmissionResources(applicationScope: string, executionId: string, targetRequestId: string, infoId: string): void {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    if (!/^[1-9][0-9]{0,127}$/u.test(infoId)) throw invalidInput();
    guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId), steps = this.getSteps(executionId);
      if (execution.operation !== 'oa.expense.invoice.save' || !['uncertain', 'succeeded'].includes(execution.status) ||
          invoiceAdmissionReceipt(steps) !== infoId || execution.objectId !== infoId) throw invalidTransition();
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      // Legacy v1 executions did not reserve resources; their positive readback remains supported.
      if (rows.length === 0) {
        if (this.db.prepare(`SELECT 1 FROM expense_resource_claim WHERE application_scope = ? AND execution_id = ? LIMIT 1`)
          .get(applicationScope, executionId)) throw resourceConflict();
        return;
      }
      const verified = steps.find(step => step.stepId === 'invoice-verified');
      if (verified && (verified.status !== 'succeeded' || verified.objectId !== infoId)) throw invalidTransition();
      const targetKey = expenseTargetKey(targetRequestId);
      // A later admission can take the target while the earlier verified invoice stays reserved.
      // Its reconciliation observes the earlier receipt without changing either reservation.
      const original = steps.some(step => step.stepId === 'invoice-original-upload');
      if (verified && rows.length <= (original ? 2 : 1) && rows.every(row => row.kind === 'invoice' && row.phase === 'reserved') &&
          this.db.prepare(`SELECT 1 FROM expense_resource_claim WHERE application_scope = ? AND resource_key = ?
            AND kind = 'target' AND target_request_id = ? AND execution_id <> ?`)
            .get(applicationScope, targetKey, targetRequestId, executionId)) return;
      if (rows.length !== (original ? 3 : 2) || !rows.some(row => row.kind === 'target' && row.resourceKey === targetKey) ||
          !rows.some(row => row.kind === 'invoice') || rows.some(row => !['reserved', 'uncertain'].includes(row.phase))) throw resourceConflict();
      if (!verified) {
        if (steps.length >= maxExecutionSteps) throw invalidTransition();
        this.db.prepare(`INSERT INTO step (execution_id, step_id, status, object_id, error_code, updated_at)
          VALUES (?, 'invoice-verified', 'succeeded', ?, NULL, ?)`).run(executionId, infoId, this.time());
      }
      this.db.prepare(`UPDATE expense_resource_claim SET phase = 'reserved', previous_execution_id = NULL
        WHERE application_scope = ? AND execution_id = ? AND target_request_id = ?`).run(applicationScope, executionId, targetRequestId);
    }).immediate());
  }

  /** Known pre-save failures may release; unknown upload/save receipts never do. */
  releaseInvoiceAdmissionResources(applicationScope: string, executionId: string, targetRequestId: string, originalKey?: string): boolean {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    if (originalKey !== undefined) validateHash(originalKey);
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId);
      const steps = this.getSteps(executionId);
      if (execution.operation !== 'oa.expense.invoice.save' || !['failed', 'uncertain'].includes(execution.status) ||
          !invoiceAdmissionReleasable(steps)) return false;
      if (this.db.prepare(`SELECT 1 FROM expense_resource_claim WHERE application_scope = ? AND execution_id = ? AND target_request_id <> ? LIMIT 1`)
        .get(applicationScope, executionId, targetRequestId)) return false;
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (rows.some(row => row.phase === 'linked' || row.phase === 'submitted')) return false;
      const upload = steps.find(step => step.stepId === 'invoice-original-upload');
      if (upload && !(upload.status === 'failed' && upload.errorCode === 'WRITE_NOT_DISPATCHED')) {
        if (!originalKey || !rows.some(row => row.kind === 'invoice' && row.resourceKey === originalKey)) return false;
        this.rollbackExpenseResources(applicationScope, executionId, targetRequestId, originalKey);
        this.db.prepare(`UPDATE expense_resource_claim SET phase = 'uncertain'
          WHERE application_scope = ? AND execution_id = ? AND resource_key = ?`).run(applicationScope, executionId, originalKey);
      } else this.rollbackExpenseResources(applicationScope, executionId, targetRequestId);
      return true;
    }).immediate());
  }

  /** Restore any same-draft admission claim after settled verification or exact live proof. */
  releaseExpenseInvoiceVerification(applicationScope: string, executionId: string, targetRequestId: string,
    infoId?: string, completedHere = false): boolean {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    if ((infoId !== undefined && !/^[1-9][0-9]{0,127}$/u.test(infoId)) || (completedHere && infoId === undefined)) throw invalidInput();
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId), steps = this.getSteps(executionId);
      if (execution.operation !== 'oa.expense.invoice.verify' || steps.length > 1 ||
          steps.some(step => !['verify-invoice', 'observe-invoice-authenticity'].includes(step.stepId))) throw invalidTransition();
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (rows.length === 0) return true;
      if (rows.length !== 2 || rows.some(row => !['reserved', 'uncertain'].includes(row.phase))) throw invalidTransition();
      const step = steps[0];
      if (infoId === undefined) {
        const undispatched = execution.status === 'failed' && (!step || step.status === 'failed' && step.errorCode === 'WRITE_NOT_DISPATCHED');
        if (!undispatched && !(execution.status === 'uncertain' && definitiveVerificationRejection(execution.errorCode))) return false;
      } else {
        if ([execution.objectId, step?.objectId].some(id => id != null && id !== infoId)) throw invalidTransition();
        if (completedHere) {
          if (execution.status !== 'dispatching' || (step && step.status !== 'succeeded')) throw invalidTransition();
        } else if (!this.settleVerificationOwner(executionId, execution)) return false;
      }
      this.rollbackExpenseResources(applicationScope, executionId, targetRequestId);
      return true;
    }).immediate());
  }

  /** Only a live, complete business readback can authorize callers to confirm a link or submission. */
  confirmExpenseResources(applicationScope: string, executionId: string, targetRequestId: string, phase: 'linked' | 'submitted', recovering = false): void {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    if (phase !== 'linked' && phase !== 'submitted') throw invalidInput();
    guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId);
      const allowedOperation = phase === 'linked'
        ? execution.operation === 'oa.expense.complete' || execution.operation === 'oa.expense.invoice.link' || execution.operation === 'oa.expense.draft'
        : execution.operation === 'oa.workflow.submit' || execution.operation === 'oa.workflow.draft.submit';
      const financialStep = expenseOperations.get(execution.operation)!;
      if (!allowedOperation || !['dispatching', 'uncertain', 'succeeded'].includes(execution.status) ||
          !this.getSteps(executionId).some(step => step.stepId === financialStep && step.status !== 'failed') ||
          (execution.objectId !== null && execution.objectId !== targetRequestId)) throw invalidTransition();
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (!rows.some(row => row.kind === 'target' && row.resourceKey === expenseTargetKey(targetRequestId)) ||
          rows.some(row => row.phase === 'submitted' && phase !== 'submitted')) throw resourceConflict();
      // A separate observer can report what OA returned while the original writer still owns its reservation.
      if (recovering && phase === 'linked' && !this.settleVerificationOwner(executionId, execution)) return;
      this.db.prepare(`UPDATE expense_resource_claim SET phase = ?, previous_execution_id = NULL
        WHERE application_scope = ? AND execution_id = ? AND target_request_id = ?`).run(phase, applicationScope, executionId, targetRequestId);
    }).immediate());
  }

  /** Preserve ownership after any possibly dispatched write. No lease or elapsed time releases this phase. */
  markExpenseResourcesUncertain(applicationScope: string, executionId: string, targetRequestId: string): void {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId);
      if (!['dispatching', 'uncertain'].includes(execution.status)) return;
      this.db.prepare(`UPDATE expense_resource_claim SET phase = 'uncertain'
        WHERE application_scope = ? AND execution_id = ? AND target_request_id = ? AND phase = 'reserved'`)
        .run(applicationScope, executionId, targetRequestId);
    }).immediate());
  }

  /** A persisted runtime failure before any real dispatch may undo only this execution's reservation. */
  releaseExpenseResources(applicationScope: string, executionId: string, targetRequestId: string): boolean {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId);
      if (execution.status !== 'failed' || execution.errorCode !== 'WRITE_NOT_DISPATCHED' || this.getSteps(executionId)
        .some(step => step.status !== 'failed' || step.errorCode !== 'WRITE_NOT_DISPATCHED')) return false;
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (rows.some(row => row.phase === 'linked' || row.phase === 'submitted')) return false;
      this.rollbackExpenseResources(applicationScope, executionId, targetRequestId); return true;
    }).immediate());
  }

  /** Release a sparse draft patch after exact readback, restoring the previous financial claim if one existed. */
  releaseVerifiedDraftPatchResources(applicationScope: string, executionId: string, targetRequestId: string, recovering = false): void {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId);
      const saved = this.getSteps(executionId).find(step => step.stepId === (approvalSteps.get(execution.operation) ?? 'save-form-data'));
      if (!(targetOnlyPatches.has(execution.operation) || approvalSteps.has(execution.operation)) || !['dispatching', 'uncertain', 'succeeded'].includes(execution.status) ||
          !saved || saved.status === 'failed' || (saved.objectId !== null && saved.objectId !== targetRequestId) ||
          (execution.objectId !== null && execution.objectId !== targetRequestId)) throw invalidTransition();
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (rows.length === 0) return;
      if (rows.length !== 1 || rows[0]!.kind !== 'target' || rows[0]!.resourceKey !== expenseTargetKey(targetRequestId) ||
          !['reserved', 'uncertain'].includes(rows[0]!.phase)) throw invalidTransition();
      if (recovering && !this.settleVerificationOwner(executionId, execution)) return;
      this.rollbackExpenseResources(applicationScope, executionId, targetRequestId);
    }).immediate());
  }

  /** Only known, verified admissions without any link dispatch may release the local reservation. */
  releaseUnlinkedExpenseWorkflow(applicationScope: string, executionId: string, targetRequestId: string): boolean {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId), steps = this.getSteps(executionId);
      if (execution.operation !== 'oa.expense.draft' || !['failed', 'uncertain'].includes(execution.status) ||
          !knownExpenseWorkflowCreate(steps, targetRequestId) || steps.some(step => step.stepId === 'workflow-link') ||
          (execution.objectId !== null && execution.objectId !== targetRequestId)) return false;
      if (!workflowAdmissionsReleasable(steps) || steps.some(step => workflowAuthenticityStep.test(step.stepId) &&
          step.status !== 'succeeded' && !(step.status === 'failed' && step.errorCode === 'WRITE_NOT_DISPATCHED') &&
          !definitiveVerificationRejection(execution.errorCode))) return false;
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (rows.some(row => row.phase === 'linked' || row.phase === 'submitted')) return false;
      this.rollbackExpenseResources(applicationScope, executionId, targetRequestId); return true;
    }).immediate());
  }

  /** After read-only recovery, release or restore claims only for the original, still-unlinked draft. */
  confirmUnlinkedExpenseWorkflowVerification(applicationScope: string, executionId: string, targetRequestId: string,
    proved: readonly { stepId: string; infoId: string }[]): boolean {
    expenseIdentifiers(applicationScope, executionId, targetRequestId);
    if (proved.length === 0 || new Set(proved.map(item => item.stepId)).size !== proved.length ||
        proved.some(item => !workflowAuthenticityStep.test(item.stepId) || !/^[1-9][0-9]{0,127}$/u.test(item.infoId))) throw invalidInput();
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId), steps = this.getSteps(executionId);
      if (execution.operation !== 'oa.expense.draft' || !knownExpenseWorkflowCreate(steps, targetRequestId) ||
          (execution.objectId !== null && execution.objectId !== targetRequestId) || steps.some(step => step.stepId === 'workflow-link') ||
          !workflowAdmissionsReleasable(steps)) return false;
      const dispatched = steps.filter(step => workflowAuthenticityStep.test(step.stepId) && step.status !== 'failed');
      if (dispatched.length !== proved.length || dispatched.some(step => {
        const proof = proved.find(item => item.stepId === step.stepId);
        const prefix = workflowAuthenticityStep.exec(step.stepId)![1];
        return !proof || (step.objectId !== null && step.objectId !== proof.infoId) ||
          !steps.some(known => (known.stepId === `${prefix}.reuse` || known.stepId === `${prefix}.verified`) &&
            known.status === 'succeeded' && known.objectId === proof.infoId);
      })) return false;
      const rows = this.expenseResourceRows(applicationScope, executionId, targetRequestId);
      if (rows.some(row => !['reserved', 'uncertain'].includes(row.phase)) || !this.settleVerificationOwner(executionId, execution)) return false;
      this.rollbackExpenseResources(applicationScope, executionId, targetRequestId);
      return true;
    }).immediate());
  }

  private settleVerificationOwner(executionId: string, execution: ExpenseExecution): boolean {
    if (execution.status === 'uncertain' || execution.status === 'succeeded') return true;
    const now = this.time();
    if (execution.status !== 'dispatching' || now - execution.expiresAt <= expenseAbandonGraceMs) return false;
    // Fresh OA proof resolved the verification. Fence an expired owner before releasing unlinked claims.
    this.db.prepare(`UPDATE execution SET status = 'uncertain', owner = NULL, error_code = 'WRITE_EXECUTION_UNCERTAIN', updated_at = ?
      WHERE id = ?`).run(now, executionId);
    this.db.prepare(`UPDATE step SET status = 'uncertain', error_code = 'WRITE_EXECUTION_UNCERTAIN', updated_at = ?
      WHERE execution_id = ? AND status = 'dispatching'`).run(now, executionId);
    return true;
  }

  /** Recover only a stale, zero-step crash. Clearing owner prevents its old process from starting an HTTP step later. */
  abandonExpiredUndispatchedExpense(applicationScope: string, executionId: string): boolean {
    validateHash(applicationScope); label(executionId);
    return guard(() => this.db.transaction(() => {
      const execution = this.expenseExecution(executionId), now = this.time();
      if (execution.status !== 'dispatching' || now - execution.expiresAt <= expenseAbandonGraceMs || this.getSteps(executionId).length !== 0) return false;
      const changed = this.db.prepare(`UPDATE execution SET status = 'failed', owner = NULL, error_code = 'WRITE_NOT_DISPATCHED', updated_at = ?
        WHERE id = ? AND status = 'dispatching' AND NOT EXISTS (SELECT 1 FROM step WHERE execution_id = ?)`)
        .run(now, executionId, executionId).changes === 1;
      if (!changed) return false;
      this.rollbackExpenseResources(applicationScope, executionId); return true;
    }).immediate());
  }

  private expenseExecution(executionId: string): ExpenseExecution {
    const row = this.db.prepare(`SELECT operation, status, owner, object_id AS objectId, error_code AS errorCode,
      expires_at AS expiresAt FROM execution WHERE id = ?`).get(executionId) as ExpenseExecution | undefined;
    if (!row || !expenseOperations.has(row.operation)) throw invalidTransition();
    return row;
  }

  private expenseResourceRows(applicationScope: string, executionId: string, targetRequestId: string): ExpenseResourceRow[] {
    return this.db.prepare(`SELECT kind, resource_key AS resourceKey, execution_id AS executionId, target_request_id AS targetRequestId,
      phase, previous_execution_id AS previousExecutionId FROM expense_resource_claim
      WHERE application_scope = ? AND execution_id = ? AND target_request_id = ?`).all(applicationScope, executionId, targetRequestId) as ExpenseResourceRow[];
  }

  private transferableExpenseResource(row: ExpenseResourceRow): boolean {
    if (row.phase === 'linked') return true;
    if (!['reserved', 'uncertain'].includes(row.phase)) return false;
    const owner = this.expenseExecution(row.executionId);
    return owner.operation === 'oa.expense.invoice.save' && ['succeeded', 'uncertain'].includes(owner.status) &&
      invoiceAdmissionVerified(this.getSteps(row.executionId));
  }

  private rollbackExpenseResources(applicationScope: string, executionId: string, targetRequestId?: string, keepKey?: string): void {
    const targetFilter = (targetRequestId === undefined ? '' : ' AND target_request_id = ?') + (keepKey === undefined ? '' : ' AND resource_key <> ?');
    const parameters = [applicationScope, executionId, ...(targetRequestId === undefined ? [] : [targetRequestId]), ...(keepKey === undefined ? [] : [keepKey])];
    this.db.prepare(`DELETE FROM expense_resource_claim WHERE application_scope = ? AND execution_id = ? AND phase IN ('reserved', 'uncertain')
      AND previous_execution_id IS NULL${targetFilter}`).run(...parameters);
    this.db.prepare(`UPDATE expense_resource_claim SET execution_id = previous_execution_id, previous_execution_id = NULL,
      phase = CASE WHEN previous_execution_id IN (SELECT id FROM execution WHERE operation = 'oa.expense.invoice.save') THEN 'reserved'
        WHEN previous_execution_id IN (SELECT id FROM execution WHERE operation IN ('oa.workflow.submit','oa.workflow.draft.submit')) THEN 'submitted'
        ELSE 'linked' END
      WHERE application_scope = ? AND execution_id = ? AND phase IN ('reserved', 'uncertain') AND previous_execution_id IS NOT NULL${targetFilter}`).run(...parameters);
  }
}
