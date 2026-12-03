'use strict';
// A refund or a cancellation in the shop sets the order to "Storniert" in Billbee.
//
// Billbee fetches a shop's new orders and does not look at them again. An order
// refunded in Shopify stayed "Bezahlt" there, on the packing list and in reach
// of the timed label rules, until somebody cancelled it by hand as well.
// Shopify now reports refunds and cancellations to POST /api/webhook/shopify,
// and the order is cancelled in Billbee if nothing has happened to it yet. With
// a label bought it is tagged instead, so a person deletes the label; a partial
// refund and a parcel that has gone out change nothing.
//
// All orders here are invented: order 1001, shop order id 9000000001001.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const channels = require('../channels.js');
const { quelle } = require('./helpers/quelle');

const GEHEIM = 'test-shop-webhook-secret';
const CFG = { apiKey: 'BB', clientId: 'erika@example.de', clientSecret: 'api-pw' };
const SHOP_ID = '9000000001001';

const auftrag = (mehr) => ({
  BillBeeOrderId: 500000000001001,
  Id: SHOP_ID,
  OrderNumber: '#1001',
  State: 3,
  TotalCost: 85.26,
  ShippedAt: null,
  ShippingIds: [],
  Tags: [],
  Seller: { Platform: 'Shopify' },
  ...mehr
});

const erstattung = (betrag, mehr) => ({
  id: 1,
  order_id: Number(SHOP_ID),
  transactions: [{ kind: 'refund', status: 'success', amount: String(betrag) }],
  ...mehr
});

describe('the signature of a Shopify delivery', () => {
  const body = Buffer.from('{"id":9000000001001}');
  const sig = crypto.createHmac('sha256', GEHEIM).update(body).digest('base64');

  it('holds for the body it was made over', () => {
    assert.equal(channels.shopifyHmacOk(body, sig, GEHEIM), true);
  });
  it('fails for another body, another secret, and no header at all', () => {
    assert.equal(channels.shopifyHmacOk(Buffer.from('{"id":1}'), sig, GEHEIM), false);
    assert.equal(channels.shopifyHmacOk(body, sig, 'another-secret'), false);
    assert.equal(channels.shopifyHmacOk(body, undefined, GEHEIM), false);
    assert.equal(channels.shopifyHmacOk(body, sig, ''), false);
  });
  it('answers a header of the wrong length instead of throwing', () => {
    assert.equal(channels.shopifyHmacOk(body, 'x', GEHEIM), false);
  });
});

describe('what a delivery asks for', () => {
  it('a cancellation names the order by its id', () => {
    assert.deepEqual(channels.shopifyCancelRequest('orders/cancelled', { id: Number(SHOP_ID), name: '#1001' }), {
      reason: 'cancelled',
      shopOrderId: SHOP_ID,
      refunded: null
    });
  });
  it('a refund adds up the money that went back', () => {
    const r = channels.shopifyCancelRequest('refunds/create', {
      order_id: Number(SHOP_ID),
      transactions: [
        { kind: 'refund', status: 'success', amount: '70.40' },
        { kind: 'refund', status: 'pending', amount: '14.86' },
        { kind: 'refund', status: 'failure', amount: '5.00' },
        { kind: 'sale', status: 'success', amount: '99.00' }
      ]
    });
    assert.deepEqual(r, { reason: 'refund', shopOrderId: SHOP_ID, refunded: 85.26 });
  });
  it('any other topic, and a payload without an order, ask for nothing', () => {
    assert.equal(channels.shopifyCancelRequest('orders/create', { id: 1 }), null);
    assert.equal(channels.shopifyCancelRequest('refunds/create', { transactions: [] }), null);
    assert.equal(channels.shopifyCancelRequest('orders/cancelled', null), null);
  });
});

describe('what happens to the Billbee order', () => {
  const voll = { reason: 'refund', shopOrderId: SHOP_ID, refunded: 85.26 };
  const storno = { reason: 'cancelled', shopOrderId: SHOP_ID, refunded: null };
  const was = (o, r) => channels.billbeeShopCancelDecision(o, r).action;

  it('an untouched order is cancelled, by a full refund and by a cancellation', () => {
    assert.equal(was(auftrag(), voll), 'cancel');
    assert.equal(was(auftrag(), storno), 'cancel');
  });
  it('a partial refund leaves it to be packed', () => {
    assert.equal(was(auftrag(), { ...voll, refunded: 35.2 }), 'none');
    assert.equal(was(auftrag(), { ...voll, refunded: 0 }), 'none');
  });
  it('a refund against an order without a total changes nothing', () => {
    assert.equal(was(auftrag({ TotalCost: null }), voll), 'none');
    assert.equal(was(auftrag({ TotalCost: 0 }), { ...voll, refunded: 0 }), 'none');
  });
  it('with a label bought it is tagged, not cancelled', () => {
    assert.equal(was(auftrag({ ShippingIds: [{ ShippingId: 'TESTLABEL1' }] }), voll), 'tag');
    assert.equal(was(auftrag({ State: 13 }), storno), 'tag');
  });
  it('a parcel that has gone out is left alone: that refund is goodwill', () => {
    assert.equal(was(auftrag({ State: 4 }), voll), 'none');
    assert.equal(was(auftrag({ State: 7 }), voll), 'none');
    assert.equal(was(auftrag({ ShippedAt: '2026-01-05T10:00:00' }), storno), 'none');
  });
  it('an order that is cancelled already stays as it is', () => {
    assert.equal(was(auftrag({ State: 8 }), voll), 'none');
    assert.equal(was(auftrag({ State: 6 }), storno), 'none');
  });
});

describe('carried over to Billbee', () => {
  let echt;
  let rufe;
  let liste;

  beforeEach(() => {
    echt = globalThis.fetch;
    rufe = [];
    liste = [auftrag()];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      rufe.push({
        method: (init && init.method) || 'GET',
        url: u,
        body: init && init.body ? JSON.parse(init.body) : null
      });
      const antwort = u.includes('/orders?')
        ? { Data: liste, Paging: { TotalPages: 1 } }
        : { ErrorCode: 0, ErrorMessage: null };
      return new Response(JSON.stringify(antwort), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  });
  afterEach(() => {
    globalThis.fetch = echt;
  });

  const schreibend = () => rufe.filter((r) => r.method !== 'GET');

  it('a full refund sets the order to state 8', async () => {
    const out = await channels.applyShopifyCancellation(CFG, 'refunds/create', erstattung(85.26));
    assert.equal(out.action, 'cancel');
    assert.equal(out.orderNumber, '#1001');
    assert.equal(schreibend().length, 1);
    assert.equal(schreibend()[0].method, 'PUT');
    assert.match(schreibend()[0].url, /\/orders\/500000000001001\/orderstate$/);
    assert.deepEqual(schreibend()[0].body, { NewStateId: 8 });
  });

  it('a partial refund writes nothing', async () => {
    const out = await channels.applyShopifyCancellation(CFG, 'refunds/create', erstattung(35.2));
    assert.equal(out.action, 'none');
    assert.equal(schreibend().length, 0);
  });

  it('with a label bought the tag is attached and the state stays', async () => {
    liste = [auftrag({ State: 13, ShippingIds: [{ ShippingId: 'TESTLABEL1' }], Tags: ['Ausland'] })];
    const out = await channels.applyShopifyCancellation(CFG, 'orders/cancelled', { id: Number(SHOP_ID) });
    assert.equal(out.action, 'tag');
    assert.equal(schreibend().length, 1);
    // POST attaches. PUT would replace the tags the merchant's own rules set.
    assert.equal(schreibend()[0].method, 'POST');
    assert.match(schreibend()[0].url, /\/orders\/500000000001001\/tags$/);
    assert.deepEqual(schreibend()[0].body, { Tags: [channels.BILLBEE_SHOP_CANCEL_TAG] });
  });

  it('does not attach the tag a second time', async () => {
    liste = [auftrag({ State: 13, Tags: [channels.BILLBEE_SHOP_CANCEL_TAG] })];
    const out = await channels.applyShopifyCancellation(CFG, 'orders/cancelled', { id: Number(SHOP_ID) });
    assert.equal(out.action, 'tag');
    assert.equal(schreibend().length, 0);
  });

  it('an order of the same number from another shop is not touched', async () => {
    liste = [auftrag({ Seller: { Platform: 'Etsy' } })];
    const out = await channels.applyShopifyCancellation(CFG, 'orders/cancelled', { id: Number(SHOP_ID) });
    assert.equal(out.action, 'none');
    assert.equal(out.why, 'not in Billbee');
    assert.equal(schreibend().length, 0);
  });

  it('a topic it does not handle never reaches Billbee', async () => {
    const out = await channels.applyShopifyCancellation(CFG, 'orders/create', { id: Number(SHOP_ID) });
    assert.equal(out.action, 'none');
    assert.equal(rufe.length, 0);
  });
});

describe('the route in server.js', () => {
  const SRC = quelle('server.js');
  const a = SRC.indexOf("if (req.method === 'POST' && url === '/api/webhook/shopify') {");
  const route = SRC.slice(a, SRC.indexOf('eBay Marketplace Account Deletion / Closure', a));

  it('is there, and the login gate lets it through', () => {
    assert.ok(a > 0, 'the Shopify webhook route has moved');
    assert.match(SRC, /const isShopWebhook = req\.method === 'POST' && url === '\/api\/webhook\/shopify';/);
    assert.match(SRC, /!isShopWebhook &&/);
  });
  it('wants the signature header before it buffers a byte, and caps the body', () => {
    const kopf = route.indexOf("req.headers['x-shopify-hmac-sha256']");
    assert.ok(kopf > 0 && kopf < route.indexOf("req.on('data'"), 'the signature header is asked for after the body');
    assert.match(route, /size > SHOP_WEBHOOK_BODY/);
  });
  it('checks the signature before it parses or answers ok', () => {
    const pruefung = route.indexOf('channels.shopifyHmacOk(rawBody, sig, secret)');
    assert.ok(pruefung > 0);
    assert.ok(pruefung < route.indexOf('JSON.parse('), 'the body is parsed before the signature is checked');
    assert.ok(pruefung < route.indexOf('jsonOk(res'), 'ok is answered before the signature is checked');
  });
  it('writes nothing to Billbee from a worktree copy', () => {
    assert.ok(route.indexOf('if (WORKTREE_MODE) return;') < route.indexOf('applyShopifyCancellation'));
  });
  it('logs the order number, not the payload', () => {
    assert.doesNotMatch(route, /log\([^)]*payload/);
  });
});
