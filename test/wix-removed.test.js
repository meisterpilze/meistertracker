'use strict';
// Wix is no longer a sales channel. What that means, and what it does not.
//
// The connection is gone: the provider, its settings card, the sync routes and
// the bridge that filed Wix orders into Billbee. Migration 130 deletes the one
// row that still held its credentials, because without the card nobody could
// clear them any more.
//
// The orders it brought in are not gone. They are the shop's history and stay
// under the channel 'wix': they list, filter and count, and the order list and
// the packing board name them as before. These tests hold both halves.
//
// Every name, address and key here is invented.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');
const channels = require('../channels.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

function tmpDb(name) {
  const p = path.join(
    os.tmpdir(),
    'mt_wix_' + name + '_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db'
  );
  return { p, d: db.openDb(p) };
}
function cleanup(p) {
  for (const x of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(p + x);
    } catch {
      /* not there */
    }
  }
}

// An order as the Wix connection stored it, before it was removed.
const WIX_ORDER = {
  channel: 'wix',
  channelOrderId: '1001',
  status: 'new',
  orderDate: '2026-05-04T10:00:00.000Z',
  customerName: 'Erika Musterfrau',
  customerEmail: 'erika@example.de',
  shipName: 'Erika Musterfrau',
  shipStreet: 'Musterweg',
  shipHouse: '1',
  shipCity: 'Musterstadt',
  shipPostal: '00000',
  shipCountry: 'DE',
  totalAmount: 24.9,
  currency: 'EUR',
  items: [
    { channelSku: 'MUSTER-KIT', title: 'Muster Kit', qty: 2, unitPrice: 9.95 },
    { channelSku: 'MUSTER-SPAWN', title: 'Muster Spawn', qty: 1, unitPrice: 5 }
  ]
};

describe('migration 130: the Wix credentials go, and nothing else', () => {
  const KEY = 'ERFUNDENER-TESTKEY-0000';

  it('deletes the wix row from sales_channel_config, key included, in the file too', () => {
    const { p, d } = tmpDb('v130');
    let d2;
    try {
      // The row as the settings card left it.
      d.prepare(
        `INSERT INTO sales_channel_config(channel, enabled, api_key, site_id, client_id, created)
         VALUES('wix', 1, ?, 'site-0000', 'account-0000', '2026-01-01T00:00:00.000Z')`
      ).run(KEY);
      db.updateChannelConfig(d, 'etsy', { enabled: true, clientId: 'ETSY-KEYSTRING' });
      const oid = db.upsertOrder(d, WIX_ORDER);
      db.setOrderMark(d, oid, 'made', true, 'erika');
      d.prepare('DELETE FROM schema_version WHERE version = 130').run();
      d.close();

      d2 = db.openDb(p);
      assert.equal(d2.prepare("SELECT COUNT(*) AS c FROM sales_channel_config WHERE channel = 'wix'").get().c, 0);
      assert.equal(db.getChannelConfig(d2, 'etsy').clientId, 'ETSY-KEYSTRING', 'the other channels keep theirs');
      assert.equal(d2.prepare("SELECT COUNT(*) AS c FROM orders WHERE channel = 'wix'").get().c, 1);
      assert.equal(d2.prepare('SELECT COUNT(*) AS c FROM order_items WHERE order_id = ?').get(oid).c, 2);
      assert.equal(d2.prepare("SELECT COUNT(*) AS c FROM order_marks WHERE channel = 'wix'").get().c, 1);
      d2.close();
      d2 = null;
      const raw = Buffer.concat(['', '-wal'].filter((x) => fs.existsSync(p + x)).map((x) => fs.readFileSync(p + x)));
      assert.equal(raw.includes(Buffer.from(KEY)), false, 'the key is not left in the file or the WAL');
    } finally {
      if (d2) d2.close();
      cleanup(p);
    }
  });

  it('runs on a database that never had Wix set up', () => {
    const { p, d } = tmpDb('v130-leer');
    try {
      d.prepare('DELETE FROM schema_version WHERE version = 130').run();
      d.close();
      const d2 = db.openDb(p);
      assert.ok(d2.prepare('SELECT 1 FROM schema_version WHERE version = 130').get());
      d2.close();
    } finally {
      cleanup(p);
    }
  });
});

describe('orders imported from Wix are history, and still read', () => {
  let p, d, wixId;
  before(() => {
    ({ p, d } = tmpDb('alt'));
    wixId = db.upsertOrder(d, WIX_ORDER);
    db.upsertOrder(d, {
      channel: 'etsy',
      channelOrderId: '1002',
      orderDate: '2026-05-05T10:00:00.000Z',
      customerName: 'Erika Musterfrau',
      customerEmail: 'erika@example.de',
      totalAmount: 10,
      items: [{ channelSku: 'MUSTER-KIT', title: 'Muster Kit', qty: 1 }]
    });
  });
  after(() => {
    d.close();
    cleanup(p);
  });

  it('list, filter and count like any other channel', () => {
    assert.equal(db.listOrders(d).length, 2);
    assert.deepEqual(
      db.listOrders(d, { channel: 'wix' }).map((o) => [o.channelOrderId, o.itemCount]),
      [['1001', 2]]
    );
    const erika = db.listCustomers(d).find((c) => c.email === 'erika@example.de');
    assert.equal(erika.orderCount, 2);
    assert.ok(erika.channels.includes('wix') && erika.channels.includes('etsy'));
    const board = db.listBoardOrders(d, { sinceIso: '2026-05-01T00:00:00.000Z' });
    assert.deepEqual(
      board.map((o) => o.channel),
      ['wix', 'etsy']
    );
    assert.equal(db.getOrderForShipping(d, wixId).shipCity, 'Musterstadt', 'a label can still be bought for one');
  });

  it('are named Wix on the order list and the packing board', () => {
    const APP = quelle();
    const src = ['_ohChannelLabel', '_ohChannel', '_obShop'].map((n) => hebeFunktion(n, APP)).join('\n');
    const esc = (s) => String(s);
    const t = (k) => k;
    const { _ohChannel, _obShop } = new Function('esc', 't', src + '\nreturn { _ohChannel, _obShop };')(esc, t);
    assert.equal(_ohChannel('wix'), '<span class="oh-ch oh-ch-wix">Wix</span>');
    assert.equal(_obShop({ channel: 'wix' }), '<span class="oh-ch oh-ch-wix">Wix</span>');
  });
});

describe('the Wix connection is gone', () => {
  it('is no longer a channel that can be configured or fetched', () => {
    const { p, d } = tmpDb('weg');
    try {
      assert.throws(() => db.updateChannelConfig(d, 'wix', { apiKey: 'X' }), /unknown channel/);
      assert.equal(
        db.listChannelConfigs(d).some((c) => c.channel === 'wix'),
        false
      );
      assert.throws(() => channels.getChannelProvider('wix'), /unknown channel/);
    } finally {
      d.close();
      cleanup(p);
    }
  });

  it('has no route, no tracking write-back and no settings card', () => {
    const SERVER = quelle('server.js');
    const routes = [...SERVER.matchAll(/\\\/api\\\/channels\\\/\(([a-z|]+)\)/g)].map((m) => m[1]);
    assert.ok(routes.length >= 5, 'the channel routes are still found in server.js');
    for (const r of routes) assert.equal(r.split('|').includes('wix'), false, r);
    const pushList = SERVER.match(/\[([^\]]*)\]\.includes\(order\.channel\)/);
    assert.ok(pushList, 'the tracking write-back list is still found in server.js');
    assert.equal(pushList[1].includes('wix'), false);
    const HTML = quelle('index.html');
    assert.equal(HTML.includes('id="wix-'), false);
    assert.equal(HTML.includes('value="wix"'), false);
  });
});
