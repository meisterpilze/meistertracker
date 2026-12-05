'use strict';
// Regal → Billbee: was je SKU gemeldet wird, der eigene Schalter, und dass das
// Regal und das Labor sich gegenseitig nicht aufhalten.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { createSyringeStockSync } = require('../syringe-stock.js');

const BILLBEE_CFG = { enabled: true, apiKey: 'test-key', clientId: 'erika@example.com', clientSecret: 'test-pw' };

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_regalbb_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

describe('Regal an Billbee', () => {
  let d, p, fach, sent, fail, sync;
  let nr = 1000;
  const bestellung = (items, status = 'new') => {
    nr++;
    db.upsertOrder(d, { channel: 'billbee', channelOrderId: String(nr), status, items });
    db.syncShelfOrders(d);
    return nr;
  };
  // Das Freie auf eine Zahl bringen. Nicht über "Das ist der Bestand": das
  // rechnet die Beutel offener Bestellungen heraus, und hier zählt das Freie.
  const frei = (n) => db.moveShelfStock(d, fach.id, { delta: n - db.getShelfItem(d, fach.id).stock }, null);
  const zeile = (sku) => db.listShelfStock(d).find((r) => r.sku === sku);
  before(() => {
    ({ db: d, path: p } = tmpDb());
    fach = db.createShelfItem(d, 'Testbeutel');
    db.setShelfSku(d, fach.id, 'TEST-1x', 1);
    db.setShelfSku(d, fach.id, 'TEST-2x', 2);
    db.setShelfSku(d, fach.id, 'TEST-6x', 6);
    frei(10);
    sync = createSyringeStockSync({
      getDatabase: () => d,
      dbApi: db,
      channels: {
        getChannelProvider: () => ({
          async setStock(cfg, args) {
            if (fail && fail(args)) throw new Error('Billbee kennt die SKU ' + args.sku + ' nicht.');
            sent.push(args);
            return { ok: true, currentStock: args.count };
          }
        })
      },
      log: () => {},
      skip: false
    });
  });
  after(() => {
    sync.stop();
    d.close();
    fs.unlinkSync(p);
  });

  it('teilt das Freie durch die Beutel je Stück und rundet ab', () => {
    assert.equal(zeile('TEST-1x').report, 10);
    assert.equal(zeile('TEST-2x').report, 5);
    assert.equal(zeile('TEST-6x').report, 1);
  });

  it('meldet nichts, solange der Schalter aus ist', async () => {
    db.updateChannelConfig(d, 'billbee', BILLBEE_CFG);
    sent = [];
    assert.equal((await sync.runOnce()).skipped, 'off');
    assert.equal(sent.length, 0);
  });

  it('meldet mit dem Regal-Schalter allein, ohne den für das Labor', async () => {
    db.setShelfStockSyncEnabled(d, true);
    assert.equal(db.syringeStockSyncEnabled(d), false);
    sent = [];
    const r = await sync.runOnce();
    assert.equal(r.pushed, 3);
    assert.deepEqual(
      sent.map((x) => [x.sku, x.count]),
      [
        ['TEST-1x', 10],
        ['TEST-2x', 5],
        ['TEST-6x', 1]
      ]
    );
    assert.match(sent[1].reason, /10 frei im Regal Testbeutel, 2 je Stück/);
    assert.equal(zeile('TEST-2x').pushedCount, 5);
    assert.ok(zeile('TEST-2x').pushedAt);
  });

  it('meldet nichts noch einmal, wenn sich nichts geändert hat', async () => {
    sent = [];
    assert.equal((await sync.runOnce()).pushed, 0);
    assert.equal(sent.length, 0);
  });

  it('zählt eine offene Bestellung wieder dazu, weil Billbee sie selbst abzieht', async () => {
    // Zwei 2er bestellt: vier Beutel gehen aus dem Freien (10 → 6).
    const auftrag = bestellung([{ channelSku: 'TEST-2x', qty: 2, title: 'Testbeutel 2er' }]);
    assert.equal(db.getShelfItem(d, fach.id).stock, 6);
    assert.equal(zeile('TEST-1x').report, 6);
    // 3 frei + 2 offen: Billbee zieht die 2 ab, der Shop zeigt 3.
    assert.equal(zeile('TEST-2x').free, 3);
    assert.equal(zeile('TEST-2x').report, 5);
    assert.equal(zeile('TEST-6x').report, 1);
    // Verschickt: Billbee zieht nicht mehr ab, die Beutel bleiben draußen.
    db.upsertOrder(d, {
      channel: 'billbee',
      channelOrderId: String(auftrag),
      status: 'shipped',
      items: [{ channelSku: 'TEST-2x', qty: 2, title: 'Testbeutel 2er' }]
    });
    db.syncShelfOrders(d);
    assert.equal(db.getShelfItem(d, fach.id).stock, 6);
    assert.equal(zeile('TEST-2x').report, 3);
    sent = [];
    await sync.runOnce();
    assert.deepEqual(
      sent.map((x) => [x.sku, x.count]),
      [
        ['TEST-1x', 6],
        ['TEST-2x', 3]
      ],
      'the 6-pack did not change and is not sent again'
    );
  });

  it('meldet 0 und nichts Negatives, wenn mehr verkauft ist als da war', () => {
    frei(1);
    assert.equal(zeile('TEST-2x').report, 0);
    // Drei einzelne bestellt, einer war da: der Bestand steht auf -2.
    const auftrag = bestellung([{ channelSku: 'TEST-1x', qty: 3, title: 'Testbeutel' }]);
    assert.equal(db.getShelfItem(d, fach.id).stock, -2);
    assert.equal(zeile('TEST-1x').free, 0);
    // Nur die offene Bestellung, die Billbee wieder abzieht: der Shop zeigt 0.
    assert.equal(zeile('TEST-1x').report, 3);
    assert.equal(zeile('TEST-2x').report, 0);
    db.upsertOrder(d, {
      channel: 'billbee',
      channelOrderId: String(auftrag),
      status: 'shipped',
      items: [{ channelSku: 'TEST-1x', qty: 3, title: 'Testbeutel' }]
    });
    db.syncShelfOrders(d);
    assert.equal(zeile('TEST-1x').report, 0);
    frei(6);
  });

  it('hält einen Fehler an der SKU fest und versucht sie beim nächsten Lauf wieder', async () => {
    await sync.runOnce();
    frei(12);
    fail = (x) => x.sku === 'TEST-2x';
    sent = [];
    const r = await sync.runOnce();
    assert.equal(r.pushed, 2);
    assert.equal(r.errors.length, 1);
    assert.match(zeile('TEST-2x').lastError, /kennt die SKU/);
    fail = null;
    sent = [];
    await sync.runOnce();
    assert.deepEqual(
      sent.map((x) => x.sku),
      ['TEST-2x']
    );
    assert.equal(zeile('TEST-2x').lastError, null);
  });

  it('hält ein auf einmal leeres Regal zurück, bis jemand „Jetzt melden" drückt', async () => {
    frei(0);
    sent = [];
    const r = await sync.runOnce();
    assert.equal(r.held, true);
    assert.equal(sent.length, 0);
    assert.match(zeile('TEST-1x').lastError, /Regal ist auf einmal leer/);
    const f = await sync.runOnce({ force: true });
    assert.equal(f.pushed, 3);
    assert.ok(sent.every((x) => x.count === 0 && x.resend === true));
    frei(8);
    await sync.runOnce();
  });

  it('ein stillgelegtes Fach meldet nichts mehr', () => {
    const alt = db.createShelfItem(d, 'Testglas alt');
    db.setShelfSku(d, alt.id, 'TEST-ALT', 1);
    assert.ok(zeile('TEST-ALT'));
    db.updateShelfItem(d, alt.id, { active: false });
    assert.equal(zeile('TEST-ALT'), undefined);
  });

  it('ein zurückgehaltenes Labor hält das Regal nicht auf', async () => {
    const art = Number(db.createMushroomStrain(d, { name: 'Testart Regal', kuerzel: 'TR' }));
    db.setSyringeSku(d, art, 10, 'SPRI-TEST-REGAL');
    db.setSyringeStockSyncEnabled(d, true);
    // Als waeren drei Spritzen gemeldet und jetzt alle weg.
    db.recordSyringePush(d, art, 10, { count: 3, billbeeStock: 3 });
    frei(10);
    sent = [];
    const r = await sync.runOnce();
    assert.equal(r.held, true);
    assert.deepEqual(
      sent.map((x) => x.sku),
      ['TEST-1x', 'TEST-2x'],
      'the shelf went out, the syringes did not'
    );
  });
});

describe('Migration 134', () => {
  it('ergänzt die Spalten an einer Tabelle von vorher und lässt die SKUs stehen', () => {
    const { db: d, path: p } = tmpDb();
    const fach = db.createShelfItem(d, 'Testbeutel Migration');
    db.setShelfSku(d, fach.id, 'TEST-MIG', 3);
    for (const c of ['pushed_count', 'pushed_at', 'billbee_stock', 'last_error', 'last_try']) {
      d.exec('ALTER TABLE shelf_item_skus DROP COLUMN ' + c);
    }
    d.prepare('DELETE FROM schema_version WHERE version = 134').run();
    d.close();
    const d2 = db.openDb(p);
    try {
      const r = db.listShelfStock(d2).find((x) => x.sku === 'TEST-MIG');
      assert.equal(r.perUnit, 3);
      assert.equal(r.pushedCount, null);
    } finally {
      d2.close();
      fs.unlinkSync(p);
    }
  });
});
