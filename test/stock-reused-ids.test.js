// Stock bookkeeping when an id comes back, a request repeats, or a block holds coir.
//
// Mix and Charge ids are reused after a delete, so the ledger can hold rows of
// an earlier, already-refunded holder of the same id. A delete has to credit
// back only what is still owed. All figures below are invented.

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_reuse_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

const stock = (d, mat) => d.prepare('SELECT stock_' + mat + ' AS v FROM inventory WHERE id=1').get().v;

function block(batchId, substrate, bags) {
  return {
    batchId,
    species: 'Pleurotus ostreatus',
    strain: 'Test',
    qty: bags.length,
    days: 21,
    substrate: Object.assign({ rh: 0, gypsum: false }, substrate),
    bagKg: 3,
    batchType: 'block',
    created: '2024-01-01T00:00:00Z',
    due: '2024-01-22T00:00:00Z',
    bags
  };
}

describe('stock with reused ids', () => {
  let d, p, strain;
  before(() => {
    ({ db: d, path: p } = tmpDb());
    strain = db.createMushroomStrain(d, {
      name: 'Beispielpilz',
      kuerzel: 'BSP',
      recBatchType: 'block',
      recSubstrate: 'holzkleie',
      recBagKg: 5,
      recHardwoodPct: 85,
      recWheatbranPct: 15,
      recCornPct: 0,
      recGypsumPct: 1,
      recRhPct: 60,
      recSpawnPct: 5,
      recIncDays: 60
    });
    for (const [mat, v] of [
      ['hardwood', 500],
      ['wheatbran', 200],
      ['gypsum', 20],
      ['coir', 100]
    ])
      db.setInventoryAbsolute(d, mat, v, 'count', 'Inventur', null);
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('a mix deleted twice under the same id refunds only what it took', () => {
    const start = stock(d, 'hardwood');
    db.createSubstrateBatch(d, { subId: 'MIX-01', recipeStrainId: strain, targetKg: 50 }, null);
    db.deleteSubstrateBatch(d, 'MIX-01', null);
    assert.equal(stock(d, 'hardwood').toFixed(3), start.toFixed(3));
    db.createSubstrateBatch(d, { subId: 'MIX-01', recipeStrainId: strain, targetKg: 50 }, null);
    db.deleteSubstrateBatch(d, 'MIX-01', null);
    assert.equal(stock(d, 'hardwood').toFixed(3), start.toFixed(3), 'no pellets out of nowhere');
  });

  it('a Charge re-created under a deleted id without a deduction refunds nothing', () => {
    const bags = ['C-1-01', 'C-1-02'];
    const start = stock(d, 'hardwood');
    db.insertBatch(d, block('C-1', { hardwood: 100, wheatbran: 0 }, bags));
    db.applyInventoryDelta(d, 'hardwood', -6, 'batch', 'C-1');
    db.deleteBatchById(d, 'C-1');
    assert.equal(stock(d, 'hardwood').toFixed(3), start.toFixed(3));
    // Same id again, this time booked nothing (stocktake stock, or MCP).
    db.insertBatch(d, block('C-1', { hardwood: 100, wheatbran: 0 }, bags));
    db.deleteBatchById(d, 'C-1');
    assert.equal(stock(d, 'hardwood').toFixed(3), start.toFixed(3), 'the old refund is not paid twice');
  });

  it('adding the same bags twice takes the stock once', () => {
    db.insertBatch(d, block('C-2', { hardwood: 100, wheatbran: 0 }, ['C-2-01']));
    const start = stock(d, 'hardwood');
    db.addBagsToBatch(d, 'C-2', ['C-2-02', 'C-2-03'], 3);
    const once = stock(d, 'hardwood');
    assert.ok(start - once > 0, 'the first add takes stock');
    db.addBagsToBatch(d, 'C-2', ['C-2-02', 'C-2-03'], 3);
    assert.equal(stock(d, 'hardwood').toFixed(3), once.toFixed(3), 'the repeat takes nothing');
  });

  it('counts coir towards the 100 %', () => {
    assert.doesNotThrow(() => db.insertBatch(d, block('C-3', { hardwood: 50, wheatbran: 0, coir: 50 }, ['C-3-01'])));
    assert.throws(
      () => db.insertBatch(d, block('C-4', { hardwood: 30, wheatbran: 0, coir: 30 }, ['C-4-01'])),
      /must total 100%/
    );
  });
});
