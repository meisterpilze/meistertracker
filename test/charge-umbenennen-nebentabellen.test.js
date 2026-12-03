'use strict';
// Charge umbenennen: alles, was an ihren Beuteln haengt, geht mit.
//
// Blockbuch, "Noch da", automatische Ausbuchungen und die Regal-Abbuchung haben
// keinen Fremdschluessel auf die Charge. Ohne sie blieben Notizen am alten
// Namen haengen, bestaetigte Beutel wuerden wieder gefragt, und der Regal-Abgleich
// legte die Beutel unter der alten Kennung zurueck und naehme sie unter der
// neuen noch einmal. Ausserdem wird nur der Anfang einer Beutelkennung
// umgeschrieben, nicht jede Stelle, an der die alte Kennung vorkommt.
//
// Alle Kennungen und Mengen sind erfunden.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_umbenennen_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

function charge(d, batchId, n, extra = {}) {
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
      ...extra
    },
    [],
    null
  );
  return bags.map((b) => b.id);
}

const one = (d, sql, ...args) => d.prepare(sql).get(...args);

describe('renameBatch und Nebentabellen', () => {
  let d, p;
  beforeEach(() => {
    ({ db: d, path: p } = tmpDb());
  });
  afterEach(() => {
    d.close();
    for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
  });

  // Ein Beutel aus der Zeit, bevor bags vollstaendig gefuehrt wurde, steht nur
  // in scan_log (und in harvests). Gezaehlt wird er (batchStockBags), aber das
  // Umbenennen ging nur nach bags: sein Barcode, "Noch da" und eine Meldung
  // nur nach Beutel blieben unter der alten Kennung.
  it('nimmt auch Beutel mit, die nur in Scans und Ernten stehen', () => {
    charge(d, 'C-1', 2);
    const now = new Date().toISOString();
    d.prepare('INSERT INTO scan_log(time, action, batch, bag) VALUES(?,?,?,?)').run(now, 'ADD', 'C-1', 'C-1-3');
    d.prepare('INSERT INTO scan_log(time, action, batch, bag) VALUES(?,?,?,?)').run(now, 'REMOVE', null, 'C-1-3');
    d.prepare("INSERT INTO barcodes(barcode, entity_type, entity_id, created) VALUES(?, 'bag', ?, ?)").run(
      990001,
      'C-1-3',
      now
    );
    d.prepare('INSERT INTO bag_still_there(bag_id, confirmed_at) VALUES(?,?)').run('C-1-3', now);
    // Ein Beutel einer anderen Charge, deren Kennung mit der alten anfaengt.
    d.prepare('INSERT INTO scan_log(time, action, batch, bag) VALUES(?,?,?,?)').run(now, 'ADD', 'C-1-2', 'C-1-2-1');
    d.prepare("INSERT INTO barcodes(barcode, entity_type, entity_id, created) VALUES(?, 'bag', ?, ?)").run(
      990002,
      'C-1-2-1',
      now
    );

    db.renameBatch(d, 'C-1', 'C-9');

    assert.equal(one(d, 'SELECT entity_id FROM barcodes WHERE barcode=990001').entity_id, 'C-9-3');
    assert.equal(one(d, 'SELECT bag_id FROM bag_still_there').bag_id, 'C-9-3');
    assert.deepEqual(
      d
        .prepare("SELECT bag FROM scan_log WHERE bag LIKE '%-3' ORDER BY id")
        .all()
        .map((r) => r.bag),
      ['C-9-3', 'C-9-3']
    );
    assert.equal(one(d, 'SELECT entity_id FROM barcodes WHERE barcode=990002').entity_id, 'C-1-2-1');
  });

  it('nimmt Blockbuch, Noch da und automatische Ausbuchungen mit', () => {
    charge(d, 'C-1', 2);
    const now = new Date().toISOString();
    assert.ok(db.setBlockGood(d, 'C-1-1', true, 'erika'));
    assert.ok(db.addBlockComment(d, 'C-1-1', 'Testnotiz', 'max'));
    d.prepare('INSERT INTO bag_still_there(bag_id, confirmed_at) VALUES(?,?)').run('C-1-2', now);
    d.prepare('INSERT INTO auto_bookouts(scan_log_id, bag_id, created) VALUES(?,?,?)').run(1, 'C-1-2', now);

    db.renameBatch(d, 'C-1', 'C-9');

    assert.deepEqual(
      { ...one(d, 'SELECT bag_id, batch_id, good FROM block_notes') },
      {
        bag_id: 'C-9-1',
        batch_id: 'C-9',
        good: 1
      }
    );
    assert.equal(one(d, 'SELECT bag_id FROM block_comments').bag_id, 'C-9-1');
    assert.equal(one(d, 'SELECT bag_id FROM bag_still_there').bag_id, 'C-9-2');
    assert.equal(one(d, 'SELECT bag_id FROM auto_bookouts').bag_id, 'C-9-2');
  });

  it('bucht nach dem Umbenennen nichts im Regal nach', () => {
    const item = db.createShelfItem(d, 'Testweizen 1 kg');
    db.moveShelfStock(d, item.id, { count: 10 }, null);
    db.updateShelfItem(d, item.id, { spawnKg: 1 });
    d.prepare("UPDATE shelf_items SET spawn_linked='2000-01-01T00:00:00.000Z'").run();
    charge(d, 'C-2', 3, { shelfDraw: true });
    assert.equal(db.getShelfItem(d, item.id).stock, 7);

    db.renameBatch(d, 'C-2', 'C-3');

    assert.equal(db.syncShelfSpawn(d), 0, 'nichts zurueck, nichts doppelt');
    assert.equal(db.getShelfItem(d, item.id).stock, 7);
    assert.equal(one(d, 'SELECT batch_id FROM shelf_spawn_booked').batch_id, 'C-3');
  });

  it('schreibt nur den Anfang der Beutelkennung um', () => {
    const ids = charge(d, '1', 11);
    assert.ok(ids.includes('1-11'));
    const now = new Date().toISOString();
    d.prepare('INSERT INTO scan_log(time, action, batch, bag) VALUES(?,?,?,?)').run(now, 'MOVE', '1', '1-11');
    d.prepare('INSERT INTO harvests(time, batch, bag, grams) VALUES(?,?,?,?)').run(now, '1', '1-11', 100);

    db.renameBatch(d, '1', '7');

    const bags = d
      .prepare("SELECT bag_id FROM bags WHERE batch_id='7'")
      .all()
      .map((r) => r.bag_id);
    assert.ok(bags.includes('7-11'), 'nicht 7-77');
    assert.equal(one(d, 'SELECT bag FROM scan_log WHERE bag IS NOT NULL').bag, '7-11');
    assert.equal(one(d, 'SELECT bag FROM harvests').bag, '7-11');
    // Barcode und Beutel zeigen auf dieselbe Kennung.
    const codes = d
      .prepare("SELECT entity_id FROM barcodes WHERE entity_type='bag'")
      .all()
      .map((r) => r.entity_id)
      .sort();
    assert.deepEqual(codes, [...bags].sort());
  });

  it('laesst die Beutel einer Charge mit laengerer Kennung in Ruhe', () => {
    charge(d, 'C-4', 1);
    charge(d, 'C-4-2', 1);
    const now = new Date().toISOString();
    d.prepare('INSERT INTO bag_still_there(bag_id, confirmed_at) VALUES(?,?)').run('C-4-2-1', now);

    db.renameBatch(d, 'C-4', 'C-5');

    assert.ok(one(d, "SELECT 1 FROM bags WHERE bag_id='C-4-2-1' AND batch_id='C-4-2'"));
    assert.ok(one(d, "SELECT 1 FROM barcodes WHERE entity_type='bag' AND entity_id='C-4-2-1'"));
    assert.equal(one(d, 'SELECT bag_id FROM bag_still_there').bag_id, 'C-4-2-1');
  });
});
