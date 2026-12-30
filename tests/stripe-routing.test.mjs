import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { onRequestPost, sessionBelongsToSite } from '../functions/api/webhook.js';

const secret = 'local-test-signing-secret';

function sign(body) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

function memoryCases(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];
  return {
    store,
    writes,
    api: {
      get: async (key, type) => {
        if (!store.has(key)) return null;
        const value = store.get(key);
        if (type === 'json') {
          try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; }
        }
        return value;
      },
      put: async (key, value) => {
        store.set(key, value);
        writes.push(key);
      },
    },
  };
}

async function deliver(session, {
  source = 'amigo',
  type = 'checkout.session.completed',
  eventId = 'evt_local_test',
  cases = memoryCases(),
} = {}) {
  const body = JSON.stringify({ id: eventId, type, data: { object: session } });
  const headers = { 'stripe-signature': sign(body) };
  const response = await onRequestPost({
    request: new Request('https://example.test/api/webhook', { method: 'POST', headers, body }),
    env: { SITE_SOURCE: source, STRIPE_WEBHOOK_SECRET: secret, CASES: cases.api },
  });
  return { response, cases, json: await response.json() };
}

for (const source of ['amigo', 'mama']) {
  const prefix = source === 'mama' ? 'MA' : 'AM';
  const other = source === 'mama' ? 'amigo' : 'mama';
  const otherPrefix = source === 'mama' ? 'AM' : 'MA';

  test(`${source}: shared-account routing accepts own metadata or legacy reference only`, () => {
    assert.equal(sessionBelongsToSite({ metadata: { source_site: source } }, source), true);
    assert.equal(sessionBelongsToSite({ client_reference_id: `${prefix}-ABC123` }, source), true);
    assert.equal(sessionBelongsToSite({ metadata: { source_site: source }, client_reference_id: `${prefix}-ABC123` }, source), true);
    assert.equal(sessionBelongsToSite({ metadata: { source_site: other }, client_reference_id: `${prefix}-ABC123` }, source), false);
    assert.equal(sessionBelongsToSite({ metadata: { source_site: source }, client_reference_id: `${otherPrefix}-ABC123` }, source), false);
    assert.equal(sessionBelongsToSite({ client_reference_id: 'TF-ABC123' }, source), false);
    assert.equal(sessionBelongsToSite({}, source), false);
  });

  test(`${source}: signed events for another site make no case writes`, async () => {
    const { response, cases, json } = await deliver({
      payment_status: 'paid',
      metadata: { source_site: other },
      client_reference_id: `${otherPrefix}-ABC123`,
    }, { source });
    assert.equal(response.status, 200);
    assert.equal(json.ignored, true);
    assert.deepEqual(cases.writes, []);
  });

  test(`${source}: own paid event is processed; duplicate makes no writes`, async () => {
    const trackingCode = `${prefix}-CASE01`;
    const cases = memoryCases({
      [`case:${trackingCode}`]: JSON.stringify({
        tracking_code: trackingCode,
        status: 'payment_pending',
        notes: {},
      }),
    });
    const session = {
      id: 'cs_local_test',
      payment_status: 'paid',
      metadata: { source_site: source },
      client_reference_id: trackingCode,
    };
    const first = await deliver(session, { source, cases, eventId: 'evt_paid_once' });
    assert.equal(first.response.status, 200);
    assert.equal(JSON.parse(cases.store.get(`case:${trackingCode}`)).status, 'payment_complete');
    const second = await deliver(session, { source, cases, eventId: 'evt_paid_once' });
    assert.equal(second.json.duplicate, true);
    assert.deepEqual(second.cases.writes.slice(first.cases.writes.length), []);
  });

  test(`${source}: Payment Link fallback with site prefix fulfills the matching case`, async () => {
    const trackingCode = `${prefix}-PLINK1`;
    const cases = memoryCases({
      [`case:${trackingCode}`]: JSON.stringify({
        tracking_code: trackingCode,
        status: 'payment_pending',
        notes: {},
      }),
    });
    const { response, json } = await deliver({
      id: 'cs_plink',
      payment_status: 'paid',
      client_reference_id: trackingCode,
    }, { source, cases, eventId: 'evt_plink' });
    assert.equal(response.status, 200);
    assert.equal(json.ignored, undefined);
    assert.equal(JSON.parse(cases.store.get(`case:${trackingCode}`)).status, 'payment_complete');
  });

  test(`${source}: missing, delayed, and unknown payment statuses never fulfill`, async () => {
    for (const status of [undefined, 'unpaid', 'requires_payment_method', 'no_payment_required', 'unexpected']) {
      const { cases } = await deliver({
        payment_status: status,
        metadata: { source_site: source },
        client_reference_id: `${prefix}-ABC123`,
      }, { source });
      assert.deepEqual(cases.writes, []);
    }
  });

  test(`${source}: unpaid completed stays pending until async_payment_succeeded`, async () => {
    const trackingCode = `${prefix}-ASYNC1`;
    const cases = memoryCases({
      [`case:${trackingCode}`]: JSON.stringify({
        tracking_code: trackingCode,
        status: 'payment_pending',
        notes: {},
      }),
    });
    const unpaid = await deliver({
      id: 'cs_async',
      payment_status: 'unpaid',
      metadata: { source_site: source },
      client_reference_id: trackingCode,
    }, { source, cases, eventId: 'evt_async_completed' });
    assert.deepEqual(unpaid.cases.writes, []);
    assert.equal(JSON.parse(cases.store.get(`case:${trackingCode}`)).status, 'payment_pending');

    const paid = await deliver({
      id: 'cs_async',
      payment_status: 'paid',
      metadata: { source_site: source },
      client_reference_id: trackingCode,
    }, { source, cases, eventId: 'evt_async_succeeded', type: 'checkout.session.async_payment_succeeded' });
    assert.equal(paid.response.status, 200);
    assert.equal(JSON.parse(cases.store.get(`case:${trackingCode}`)).status, 'payment_complete');
  });

  test(`${source}: unassigned shared Payment Links are acknowledged without fulfillment`, async () => {
    const { response, cases, json } = await deliver({
      id: 'cs_unassigned',
      payment_status: 'paid',
    }, { source });
    assert.equal(response.status, 200);
    assert.equal(json.ignored, true);
    assert.deepEqual(cases.writes, []);
  });
}

test('invalid signatures are rejected before routing', async () => {
  const cases = memoryCases();
  const body = JSON.stringify({
    id: 'evt_bad_sig',
    type: 'checkout.session.completed',
    data: { object: { payment_status: 'paid', metadata: { source_site: 'amigo' } } },
  });
  const response = await onRequestPost({
    request: new Request('https://example.test/api/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 't=1,v1=deadbeef' },
      body,
    }),
    env: { SITE_SOURCE: 'amigo', STRIPE_WEBHOOK_SECRET: secret, CASES: cases.api },
  });
  assert.equal(response.status, 400);
  assert.deepEqual(cases.writes, []);
});
