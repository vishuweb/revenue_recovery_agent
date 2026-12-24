// Payment integrity and access control: money is only counted as recovered
// when a verified payment covers the case. Razorpay's API is replaced by a
// stub, so these tests never use the network.
import { afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { getDb, resetDatabase } from '../src/lib/db/database.js';
import { executeRecoveryAction, processFailedPayment, processPendingAutomations } from '../src/lib/engine/orchestrator.js';
import { observeOutcome } from '../src/lib/agent/nodes/observeOutcome.js';
import { processPendingAgentResumptions, runRecoveryAgent } from '../src/lib/agent/graph.js';
import { getRazorpayProvider } from '../src/lib/providers/razorpay.js';
import { getSimulationProvider } from '../src/lib/providers/simulation.js';
import { getCustomerHistory } from '../src/lib/memory/memoryService.js';
import { classifyAttribution } from '../src/lib/engine/attribution.js';
import { GET as getDashboard } from '../src/app/api/dashboard/route.js';
import { checkAccess } from '../src/lib/security/access.js';
import { POST as createOrder } from '../src/app/api/razorpay/order/route.js';
import { POST as verifyPayment } from '../src/app/api/razorpay/verify/route.js';
import { POST as receiveWebhook } from '../src/app/api/webhooks/route.js';

const KEY_SECRET = 'test_key_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';
const AMOUNT = 200000;

let sequence = 0;
const nextId = (prefix) => `${prefix}_${process.pid}_${++sequence}`;
const sign = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
const post = (handler, body, headers = {}) => handler(new Request('http://localhost/api', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
}));
const getCase = (id) => getDb().prepare('SELECT * FROM recovery_cases WHERE id = ?').get(id);
const getActions = (id) => getDb().prepare('SELECT * FROM recovery_actions WHERE case_id = ? ORDER BY rowid').all(id);

async function createPayment(failureReason = 'gateway_error') {
  const db = getDb();
  const customerId = nextId('cust');
  const paymentId = nextId('pay');
  await db.prepare('INSERT INTO customers (id, name, email, plan, mrr, lifetime_value) VALUES (?, ?, ?, ?, ?, ?)')
    .run(customerId, 'Test Customer', `${customerId}@example.com`, 'growth', AMOUNT, 1000000);
  await db.prepare('INSERT INTO payments (id, customer_id, amount, status, failure_reason) VALUES (?, ?, ?, ?, ?)')
    .run(paymentId, customerId, AMOUNT, 'failed', failureReason);
  return { customerId, paymentId };
}

/** An open case with one action of the given type, ready to run. */
async function createCase(actionType = 'retry') {
  const { customerId, paymentId } = await createPayment();
  const { caseId, actionId } = await processFailedPayment(paymentId);
  await getDb().prepare('UPDATE recovery_actions SET action_type = ?, requires_approval = 0, scheduled_at = ? WHERE id = ?')
    .run(actionType, new Date().toISOString(), actionId);
  return { caseId, actionId, customerId, paymentId };
}

const paidWebhook = (caseId, amount) => {
  const body = {
    event: 'payment_link.paid',
    payload: {
      payment: { entity: { id: nextId('pay_link'), amount, method: 'upi' } },
      payment_link: { entity: { id: nextId('plink'), amount, notes: { case_id: caseId } } },
    },
  };
  body.payload.payment.entity.notes = { case_id: caseId };
  return post(receiveWebhook, body, {
    'x-razorpay-signature': sign(WEBHOOK_SECRET, JSON.stringify(body)),
    'x-razorpay-event-id': nextId('evt'),
  });
};

describe('Payment integrity', () => {
  const realFetch = globalThis.fetch;
  let orders;

  before(resetDatabase);

  beforeEach(() => {
    orders = new Map();
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.RAZORPAY_KEY_ID = '';
    process.env.RAZORPAY_KEY_SECRET = '';
    getRazorpayProvider({});
  });

  function useRazorpay() {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
    process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;
    getRazorpayProvider({ keyId: 'rzp_test_key', keySecret: KEY_SECRET });
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(url).pathname.replace('/v1', '');
      if (path === '/payment_links') {
        return Response.json({ id: 'plink_test', short_url: 'https://rzp.test/pay', status: 'created' });
      }
      if (path === '/orders') {
        const order = { id: nextId('order'), status: 'created', ...JSON.parse(options.body) };
        orders.set(order.id, order);
        return Response.json(order);
      }
      const order = orders.get(path.replace('/orders/', ''));
      if (order) return Response.json(order);
      throw new Error(`Unexpected Razorpay call: ${path}`);
    };
  }

  function checkout(caseId, orderId, signature) {
    const paymentId = nextId('pay_checkout');
    return {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature ?? sign(KEY_SECRET, `${orderId}|${paymentId}`),
      caseId,
    };
  }

  test('a simulated signature is rejected when real keys are set', async () => {
    useRazorpay();
    const { caseId } = await createCase();
    const attempt = { ...checkout(caseId, 'order_forged', 'sim_sig'), razorpay_payment_id: 'pay_sim_1' };

    const response = await post(verifyPayment, attempt);

    assert.equal(response.status, 400);
    assert.equal((await getCase(caseId)).status, 'open');
    assert.equal(await getDb().prepare('SELECT id FROM payments WHERE id = ?').get('pay_sim_1'), undefined);
  });

  test('a genuine payment settles the case its order was created for', async () => {
    useRazorpay();
    const { caseId } = await createCase();
    // The amount sent by the browser is ignored in favour of the case's own.
    const order = await (await post(createOrder, { caseId, amount: 100 })).json();
    assert.equal(order.amount, AMOUNT);

    const response = await post(verifyPayment, checkout(caseId, order.orderId));

    assert.equal(response.status, 200);
    const settled = await getCase(caseId);
    assert.equal(settled.status, 'recovered');
    assert.equal(settled.recovered_amount, AMOUNT);
  });

  test('a genuine payment cannot be used for another case', async () => {
    useRazorpay();
    const paid = await createCase();
    const target = await createCase();
    const order = await (await post(createOrder, { caseId: paid.caseId })).json();

    const response = await post(verifyPayment, checkout(target.caseId, order.orderId));

    assert.equal(response.status, 400);
    assert.equal((await getCase(target.caseId)).status, 'open');
  });

  test('without gateway keys, checkout is simulated and says so', async () => {
    const { caseId } = await createCase();
    const response = await post(verifyPayment, checkout(caseId, 'order_mock', 'sim_sig'));
    assert.equal((await response.json()).simulated, true);
    assert.equal((await getCase(caseId)).status, 'recovered');
  });

  test('a Razorpay retry waits for the customer to pay', async () => {
    useRazorpay();
    const { caseId, actionId } = await createCase('retry');

    await executeRecoveryAction(actionId);
    const waiting = await getCase(caseId);
    assert.equal(waiting.status, 'open');
    assert.equal(waiting.recovered_amount, 0);
    assert.equal((await getActions(caseId))[0].result, 'awaiting_payment');

    assert.equal((await paidWebhook(caseId, AMOUNT)).status, 200);
    assert.equal((await getCase(caseId)).status, 'recovered');
  });

  test('the agent pauses after a retry that only sent a payment link', async () => {
    const { caseId } = await createCase();
    const state = { caseId, selected_action: 'retry', execution_result: { success: true } };
    const immediate = await observeOutcome(state);
    const link = await observeOutcome({ ...state, execution_result: { success: true, awaitingPayment: true } });
    assert.equal(immediate.awaiting_real_world_signal, false);
    assert.equal(link.awaiting_real_world_signal, true);
  });

  test('a payment smaller than the amount at risk leaves the case open', async () => {
    const { caseId } = await createCase();
    assert.equal((await paidWebhook(caseId, 100)).status, 200);
    assert.equal((await getCase(caseId)).status, 'open');
  });

  test('webhooks are refused when no secret is configured', async () => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    const { caseId } = await createCase();
    assert.equal((await paidWebhook(caseId, AMOUNT)).status, 503);
    assert.equal((await getCase(caseId)).status, 'open');
  });

  test('a webhook with a wrong or missing signature is refused', async () => {
    const body = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x', amount: 1 } } } };
    assert.equal((await post(receiveWebhook, body)).status, 400);
    assert.equal((await post(receiveWebhook, body, { 'x-razorpay-signature': 'f'.repeat(64) })).status, 400);
  });

  test('simultaneous copies of a paid webhook settle the case once', async () => {
    const { caseId, customerId } = await createCase();
    const paidCount = async () => (await getDb().prepare('SELECT successful_payments AS n FROM customers WHERE id = ?').get(customerId)).n;
    const before = await paidCount();
    const responses = await Promise.all([paidWebhook(caseId, AMOUNT), paidWebhook(caseId, AMOUNT)]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    assert.equal((await getCase(caseId)).status, 'recovered');
    assert.equal(await paidCount(), before + 1);
  });
});

describe('Scheduled work', () => {
  const simulator = getSimulationProvider();
  const realRetry = simulator.retryPayment;

  before(resetDatabase);
  afterEach(() => { simulator.retryPayment = realRetry; });

  test('a temporary provider error is tried again, then dead-lettered', async () => {
    const { caseId } = await createCase('retry');
    let calls = 0;
    simulator.retryPayment = async () => { calls++; throw new Error('Payment gateway timeout'); };

    const db = getDb();
    for (let sweep = 1; sweep <= 4; sweep++) {
      await processPendingAutomations();
      assert.equal(calls, sweep, `sweep ${sweep} must call the provider once`);

      // Nothing is due yet, so another sweep straight away must do nothing.
      await processPendingAutomations();
      assert.equal(calls, sweep);

      // Pretend the backoff has passed.
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      await db.prepare("UPDATE recovery_actions SET executed_at = ? WHERE case_id = ? AND executed_at IS NOT NULL").run(longAgo, caseId);
      await db.prepare("UPDATE recovery_actions SET scheduled_at = ? WHERE case_id = ? AND status = 'pending'").run(longAgo, caseId);
    }

    const statuses = (await getActions(caseId)).map((action) => action.status);
    assert.deepEqual(statuses, ['failed', 'failed', 'failed', 'dead_letter']);
  });

  test('the backoff doubles and respects the minimum retry interval', async () => {
    const { caseId, actionId } = await createCase('retry');
    simulator.retryPayment = async () => { throw new Error('network connection refused'); };
    const start = Date.now();
    await executeRecoveryAction(actionId);
    const next = (await getActions(caseId)).at(-1);
    const minutes = (new Date(next.scheduled_at) - start) / 60000;
    assert.ok(minutes >= 30 && minutes < 31, `expected about 30 minutes, got ${minutes}`);
  });

  test('a paused agent case resumes on the day it becomes due', async () => {
    const { paymentId } = await createPayment('authentication_failed');
    const { caseId, decision } = await runRecoveryAgent(paymentId);
    assert.equal(decision.stopReason, 'awaiting_customer_response');

    await getDb().prepare('UPDATE recovery_actions SET scheduled_at = ? WHERE case_id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), caseId);
    const sweep = await processPendingAgentResumptions();
    assert.ok(sweep.results.some((result) => result.caseId === caseId));
  });

  test('the agent remembers what worked when a webhook settles a paused case', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const { customerId, paymentId } = await createPayment('authentication_failed');
    const { caseId, decision } = await runRecoveryAgent(paymentId);
    assert.deepEqual(await getCustomerHistory(customerId), []);

    await paidWebhook(caseId, AMOUNT);

    const [memory, ...others] = await getCustomerHistory(customerId);
    assert.equal(memory.action_type, decision.action);
    assert.equal(memory.outcome, 'success');
    assert.equal(others.length, 0);
  });
});

describe('Access control', () => {
  const production = { NODE_ENV: 'production', ADMIN_PASSWORD: 'correct horse', CRON_SECRET: 'cron-secret' };
  const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
  const status = (pathname, headers = {}, { method = 'GET', env = production } = {}) => {
    const result = checkAccess({ method, pathname, headers: new Headers(headers), env });
    return result.allowed ? 200 : result.status;
  };

  test('pages and API routes need the operator password', () => {
    for (const path of ['/', '/customers', '/api/customers', '/api/razorpay/order', '/api/webhooks/simulate']) {
      assert.equal(status(path), 401, path);
      assert.equal(status(path, basic('admin', 'wrong')), 401, path);
      assert.equal(status(path, basic('someone', 'correct horse')), 401, path);
      assert.equal(status(path, basic('admin', 'correct horse')), 200, path);
    }
    assert.equal(status('/api/customers', { authorization: 'Basic %%%' }), 401);
  });

  test('the signed webhook stays reachable for Razorpay', () => {
    assert.equal(status('/api/webhooks', {}, { method: 'POST' }), 200);
  });

  test('cron accepts its own secret, and only for the cron route', () => {
    const bearer = { authorization: 'Bearer cron-secret' };
    assert.equal(status('/api/cron', bearer), 200);
    assert.equal(status('/api/customers', bearer), 401);
    assert.equal(status('/api/cron', { authorization: 'Bearer ' }, { env: { ...production, CRON_SECRET: '' } }), 401);
  });

  test('production refuses to run without a password; development stays open', () => {
    assert.equal(status('/', {}, { env: { NODE_ENV: 'production' } }), 503);
    assert.equal(status('/', {}, { env: { NODE_ENV: 'development' } }), 200);
  });

  test('another website cannot use a logged-in browser to change data', () => {
    const login = basic('admin', 'correct horse');
    const write = { method: 'POST' };
    assert.equal(status('/api/simulator', { ...login, 'sec-fetch-site': 'cross-site' }, write), 403);
    assert.equal(status('/api/simulator', { ...login, 'sec-fetch-site': 'same-origin' }, write), 200);
    assert.equal(status('/api/simulator', { ...login, origin: 'https://evil.test', host: 'recovr.test' }, write), 403);
    assert.equal(status('/api/simulator', { ...login, origin: 'https://recovr.test', host: 'recovr.test' }, write), 200);
    assert.equal(status('/api/cron', { ...login, 'sec-fetch-site': 'cross-site' }), 403);
  });
});

describe('Reporting', () => {
  before(resetDatabase);

  test('the recovery rate counts open cases as not recovered', async () => {
    const paid = await createCase();
    await createCase();
    await post(verifyPayment, {
      razorpay_order_id: 'order_mock', razorpay_payment_id: nextId('pay_sim'), razorpay_signature: 'sim_sig', caseId: paid.caseId,
    });
    const dashboard = await (await getDashboard()).json();
    assert.equal(dashboard.recoveryRate, 50);
    assert.equal(dashboard.totalAtRisk, 2 * AMOUNT);
  });

  test('a payment made through a retry link is credited as assisted', () => {
    const attribution = classifyAttribution(
      { status: 'recovered', recovered_amount: AMOUNT },
      [{ action_type: 'retry', status: 'completed', result: 'awaiting_payment', executed_at: new Date().toISOString() }],
    );
    assert.equal(attribution.type, 'assisted');
  });
});
