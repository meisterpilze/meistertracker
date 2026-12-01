'use strict';
// Neustart der Daten: was eine Koernerbrut-Charge aus dem Regal genommen hat,
// darf danach nicht zurueck ins Regal wandern, und der Materialbestand steht
// ganz auf null. Alle Kennungen und Mengen sind erfunden.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_neustart_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

function charge(d, batchId, n) {
  const bags = [];
  for (let i = 1; i <= n; i++) bags.push({ id: batchId + '-' + i, bagKg: 1 });
  const now = new Date();
  db.insertBatch(
    d,
    {
      batchId,
      species: 'Pleurotus ostreatus',
      qty: n,
      days: 14,
      bagKg: 1,
      batchType: 'grain',
      created: now.toISOString(),
      due: new Date(now.getTime() + 14 * 864e5).toISOString(),
      bags,
      shelfDraw: true
    },
    [],
    null
  );
}

describe('Neustart und Regal', () => {
  let d, p, item;
  beforeEach(() => {
    ({ db: d, path: p } = tmpDb());
    item = db.createShelfItem(d, 'Testweizen 1 kg');
    db.moveShelfStock(d, item.id, { count: 10 }, null);
    db.updateShelfItem(d, item.id, { spawnKg: 1 });
    d.prepare("UPDATE shelf_items SET spawn_linked='2000-01-01T00:00:00.000Z'").run();
  });
  afterEach(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('legt nach dem Neustart keine Beutel zurueck ins Regal', () => {
    charge(d, 'C-1', 4);
    assert.equal(db.getShelfItem(d, item.id).stock, 6);
    db.resetOperationalData(d, { growing: true }, null);
    db.syncShelfSpawn(d);
    assert.equal(db.getShelfItem(d, item.id).stock, 6, 'die vier Beutel bleiben ausgebucht');
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM shelf_spawn_booked').get().n, 0);
  });

  it('setzt jeden Materialbestand auf null', () => {
    const cols = d
      .prepare('PRAGMA table_info(inventory)')
      .all()
      .map((c) => c.name)
      .filter((n) => n.startsWith('stock_'));
    assert.ok(cols.includes('stock_corn') && cols.includes('stock_soyhull'));
    d.prepare('UPDATE inventory SET ' + cols.map((c) => c + '=7').join(', ') + ' WHERE id=1').run();
    db.resetOperationalData(d, { stock: true }, null);
    const row = d.prepare('SELECT * FROM inventory WHERE id=1').get();
    for (const c of cols) assert.equal(row[c], 0, c);
  });
});
