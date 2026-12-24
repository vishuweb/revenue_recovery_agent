import { NextResponse } from 'next/server.js';
import { RazorpayProvider, getRazorpayProvider } from '../../../../lib/providers/razorpay.js';
import { getDb, auditLog } from '../../../../lib/db/database.js';
import { settleCaseFromPayment } from '../../../../lib/engine/settlement.js';

const fail = (status, error) => NextResponse.json({ error }, { status });

/**
 * Confirm a Razorpay Checkout payment and, when it belongs to a recovery case,
 * settle that case.
 *
 * With Razorpay keys set, the browser is never trusted: the signature must be
 * valid, and the order is fetched from Razorpay to learn which case it was
 * created for and for how much. Without keys the app has no gateway, so the
 * payment is simulated and marked as such.
 */
export async function POST(request) {
  try {
    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      caseId,
    } = await request.json();

    if (!paymentId || !orderId || !signature) {
      return fail(400, 'razorpay_order_id, razorpay_payment_id, and razorpay_signature are required');
    }

    const provider = getRazorpayProvider();
    const simulated = !process.env.RAZORPAY_KEY_SECRET;

    if (!simulated && !RazorpayProvider.verifyPaymentSignature({
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
    }, process.env.RAZORPAY_KEY_SECRET)) {
      await auditLog({
        entityType: 'payment',
        entityId: paymentId,
        eventType: 'razorpay_signature_verification_failed',
        actor: 'razorpay',
        description: 'Client checkout signature verification failed',
        details: { razorpay_order_id: orderId, razorpay_payment_id: paymentId },
      });
      return fail(400, 'Invalid payment signature');
    }

    // A checkout without a case is the simulator page's test payment.
    if (!caseId) {
      return NextResponse.json({
        success: true,
        simulated,
        message: 'Payment verified. It is not linked to a recovery case, so nothing was settled.',
        paymentId,
        orderId,
      });
    }

    const db = getDb();
    const caseRecord = await db.prepare('SELECT * FROM recovery_cases WHERE id = ?').get(caseId);
    if (!caseRecord) return fail(404, 'Case not found');

    let amount = caseRecord.amount_at_risk;
    if (!simulated) {
      const order = await provider.getOrder(orderId);
      if (order.notes.case_id !== caseId) return fail(400, 'This order belongs to a different case');
      amount = order.amount;
    }

    await db.prepare(`
      INSERT INTO payments (
        id, customer_id, amount, status, method, provider_payment_id, attempted_at, created_at
      ) VALUES (?, ?, ?, 'success', 'card', ?, datetime('now'), datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        status = 'success',
        provider_payment_id = excluded.provider_payment_id,
        attempted_at = excluded.attempted_at
    `).run(paymentId, caseRecord.customer_id, amount, paymentId);

    const settlement = await settleCaseFromPayment(caseId, { amount, providerPaymentId: paymentId });

    await auditLog({
      entityType: 'payment',
      entityId: paymentId,
      eventType: 'razorpay_payment_verified',
      actor: simulated ? 'simulator' : 'razorpay',
      description: `${simulated ? '[SIMULATED] ' : ''}Payment verified: ₹${(amount / 100).toFixed(0)}`,
      details: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, caseId, simulated, ...settlement },
      amount,
    });

    const updatedCase = await db.prepare('SELECT * FROM recovery_cases WHERE id = ?').get(caseId);
    return NextResponse.json({
      success: true,
      simulated,
      message: 'Payment verified',
      paymentId,
      orderId,
      settlement,
      case: updatedCase,
    });
  } catch (error) {
    console.error('Razorpay Payment Verification Error:', error);
    return fail(500, error.message);
  }
}
