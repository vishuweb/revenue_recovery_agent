import { getDb, auditLog } from '../db/database.js';
import { recordOutcome } from '../memory/memoryService.js';
import { processRecoveryOutcome } from './orchestrator.js';

const NOTIFICATION_CHANNELS = new Set(['email', 'sms', 'cart_reminder']);

/**
 * Close a recovery case because a payment arrived outside the engine: from a
 * webhook or a verified checkout.
 *
 * The amount received must cover the amount at risk, so a small payment can
 * never mark a large case as recovered. When the case was paused by the agent,
 * the result is also written to the agent's memory. The resume sweep skips
 * recovered cases, so nothing else would record it.
 *
 * @param {string} caseId
 * @param {{ amount: number, providerPaymentId: string }} payment - amount in paise
 * @returns {Promise<{ recovered: boolean, reason?: string }>}
 */
export async function settleCaseFromPayment(caseId, { amount, providerPaymentId }) {
  const db = getDb();
  const caseRow = await db.prepare('SELECT * FROM recovery_cases WHERE id = ?').get(caseId);
  if (!caseRow) return { recovered: false, reason: 'case_not_found' };

  const received = Number(amount);
  const expected = Number(caseRow.amount_at_risk);
  if (!Number.isFinite(received) || received <= 0 || received < expected) {
    await auditLog({
      entityType: 'case',
      entityId: caseId,
      eventType: 'settlement_amount_too_low',
      actor: 'system',
      description: 'Payment received, but it does not cover the amount at risk. The case stays open.',
      details: { providerPaymentId, received: amount ?? null, expected },
    });
    return { recovered: false, reason: 'amount_too_low' };
  }

  const outcome = await processRecoveryOutcome(caseId, { success: true, providerPaymentId, amount: received });
  if (!outcome?.recovered) return { recovered: false, reason: outcome?.reason || 'not_recovered' };

  if (caseRow.ai_reasoning?.startsWith('[Agent')) await rememberSuccess(db, caseRow);
  return { recovered: true };
}

/** The payment is already settled, so a memory failure is logged, not thrown. */
async function rememberSuccess(db, caseRow) {
  try {
    const action = await db.prepare(
      'SELECT * FROM recovery_actions WHERE case_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(caseRow.id);
    if (!action) return;
    await recordOutcome({
      customerId: caseRow.customer_id,
      caseId: caseRow.id,
      failureCategory: caseRow.failure_category,
      actionType: action.action_type,
      success: true,
      discountPercent: action.discount_percent || null,
      channel: NOTIFICATION_CHANNELS.has(action.action_type) ? action.action_type : null,
      detail: { settledByPayment: true },
    });
  } catch (error) {
    console.error(`Could not record agent memory for case ${caseRow.id}:`, error);
  }
}
