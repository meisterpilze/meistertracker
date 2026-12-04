'use strict';
// Umfüllen: aus einer 50er eine 20er und drei 10er.
//
// Die neuen Spritzen haben die 50er als Herkunft, und ihre ml gehen dort ab.
// Sonst stünden 100 ml im Bestand, wo 50 sind: die neuen und die alte volle.
// Die alte steht angebrochen da, bis sie leer ist; dann ist sie verbraucht.
// Datenbank und die Prüfung im Dialog, kein Browser.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

let d, dir, a, seq;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syu-'));
  d = db.openDb(path.join(dir, 'test.db'));
  a = Number(db.createMushroomStrain(d, { name: 'Testart Mu', kuerzel: 'TM' }));
  for (const ml of [10, 20, 50]) db.setSyringeSku(d, a, ml, 'SPRI-TEST-MU' + ml);
  seq = 0;
});
afterEach(() => {
  d.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Neue Spritzen, eine je Größe in `mls`, alle aus `parentId`, in einem Rutsch.
function spritzen(mls, parentId = null) {
  const ids = mls.map(() => 'SY-TM-041226-' + String(++seq).padStart(2, '0'));
  db.insertCultures(
    d,
    mls.map((ml, i) => ({
      id: ids[i],
      type: 'SY',
      strainId: a,
      parentId,
      status: 'active',
      notes: '',
      created: '2026-12-04T00:00:00Z',
      ml
    }))
  );
  return ids;
}
const kultur = (id) => ({ ...d.prepare('SELECT status, rest_ml AS rest FROM cultures WHERE id = ?').get(id) });
const zeile = (ml) => db.listSyringeStock(d).find((r) => r.strainId === a && r.ml === ml);

describe('Umfüllen nimmt die ml aus der Spritze, aus der es kommt', () => {
  it('eine 50er zu einer 20er und drei 10ern: 50 ml im Bestand, nicht 100', () => {
    const [fuenfzig] = spritzen([50]);
    spritzen([20, 10, 10, 10], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'used', rest: 0 });
    assert.equal(zeile(50).count, 0);
    assert.equal(zeile(50).opened, 0);
    assert.equal(zeile(20).count, 1);
    assert.equal(zeile(10).count, 3);
    // Der Shop: fünf 10er, aber nur noch eine 20er: drei 10er werden keine 20er.
    assert.equal(zeile(10).report, 5);
    assert.equal(zeile(20).report, 1);
  });

  it('eine 20er aus der 50er: die steht mit 30 ml da und füllt im Shop weiter', () => {
    const [fuenfzig] = spritzen([50]);
    spritzen([20], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 30 });
    assert.equal(zeile(50).count, 0);
    assert.equal(zeile(50).opened, 1);
    assert.equal(zeile(50).openedMl, 30);
    assert.equal(zeile(10).report, 5);
    assert.equal(zeile(20).report, 2);
    assert.equal(zeile(50).report, 0);
  });

  it('nacheinander: jedes Mal geht ab, was abgefüllt wurde', () => {
    const [fuenfzig] = spritzen([50]);
    spritzen([10], fuenfzig);
    spritzen([10], fuenfzig);
    assert.equal(kultur(fuenfzig).rest, 30);
    spritzen([20, 10], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'used', rest: 0 });
  });

  it('mehr als drin ist: leer ist leer, nicht weniger als nichts', () => {
    const [fuenfzig] = spritzen([50]);
    spritzen([20, 20, 20], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'used', rest: 0 });
  });

  it('aus einer schon verkauften: nur die Herkunft, nichts geht ab', () => {
    const [fuenfzig] = spritzen([50]);
    db.updateCulture(d, fuenfzig, { status: 'sold' });
    spritzen([10], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'sold', rest: null });
  });

  it('aus einer Flüssigkultur wie bisher: keine ml irgendwo', () => {
    db.insertCultures(d, [
      { id: 'LC-TM-041226-01', type: 'LC', strainId: a, status: 'active', notes: '', created: '2026-12-04T00:00:00Z' }
    ]);
    spritzen([10, 10], 'LC-TM-041226-01');
    assert.equal(kultur('LC-TM-041226-01').status, 'active');
    assert.equal(zeile(10).count, 2);
  });

  it('nach einer Bestellung angebrochen: das Umfüllen nimmt vom Rest', () => {
    const [fuenfzig] = spritzen([50]);
    db.upsertOrder(d, {
      channel: 'billbee',
      channelOrderId: '3101',
      status: 'shipped',
      customerName: 'Erika Musterfrau',
      items: [{ channelSku: 'SPRI-TEST-MU10', title: 'Testspritze', qty: 1 }]
    });
    db.syncSyringeOrders(d);
    assert.equal(kultur(fuenfzig).rest, 40);
    spritzen([20], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 20 });
  });
});

describe('Zurück: löschen oder die Größe korrigieren', () => {
  it('gepackt aus der 50er, dann leer umgefüllt, dann Gepackt zurück: die 10 ml sind wieder da', () => {
    const [fuenfzig] = spritzen([50]);
    db.upsertOrder(d, {
      channel: 'billbee',
      channelOrderId: '3102',
      status: 'new',
      customerName: 'Max Mustermann',
      items: [{ channelSku: 'SPRI-TEST-MU10', title: 'Testspritze', qty: 1 }]
    });
    const id = d.prepare("SELECT id FROM orders WHERE channel_order_id = '3102'").get().id;
    db.setOrderMark(d, id, 'packed', true, 'max');
    spritzen([20, 20], fuenfzig);
    assert.deepEqual(kultur(fuenfzig), { status: 'used', rest: 0 });
    db.setOrderMark(d, id, 'packed', false, 'max');
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 10 });
  });

  it('eine umgefüllte löschen gibt ihre ml zurück', () => {
    const [fuenfzig] = spritzen([50]);
    const [zwanzig] = spritzen([20], fuenfzig);
    assert.equal(db.deleteCulture(d, zwanzig, 'erika'), true);
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: null });
  });

  it('eine leer umgefüllte kommt zurück in den Bestand', () => {
    const [fuenfzig] = spritzen([50]);
    const [, , zehn] = spritzen([20, 20, 10], fuenfzig);
    assert.equal(kultur(fuenfzig).status, 'used');
    db.deleteCulture(d, zehn, 'erika');
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 10 });
  });

  it('eine verkaufte umgefüllte löschen gibt nichts zurück: die ml sind weg', () => {
    const [fuenfzig] = spritzen([50]);
    const [zwanzig] = spritzen([20], fuenfzig);
    db.updateCulture(d, zwanzig, { status: 'sold' });
    db.deleteCulture(d, zwanzig, 'erika');
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 30 });
  });

  it('eine von Hand verbrauchte bekommt nichts zurück', () => {
    const [fuenfzig] = spritzen([50]);
    const [zehn] = spritzen([10], fuenfzig);
    db.updateCulture(d, fuenfzig, { status: 'used' });
    db.deleteCulture(d, zehn, 'erika');
    assert.deepEqual(kultur(fuenfzig), { status: 'used', rest: 40 });
  });

  it('als 10er angelegt, war eine 20er: die 50er gibt die 10 dazu ab', () => {
    const [fuenfzig] = spritzen([50]);
    const [neu] = spritzen([10], fuenfzig);
    db.updateCulture(d, neu, { ml: 20 });
    assert.equal(kultur(fuenfzig).rest, 30);
    db.updateCulture(d, neu, { ml: 10 });
    assert.equal(kultur(fuenfzig).rest, 40);
  });

  it('ein zweites Senden derselben Spritzen nimmt nicht noch einmal', () => {
    const [fuenfzig] = spritzen([50]);
    const neu = {
      id: 'SY-TM-041226-77',
      type: 'SY',
      strainId: a,
      parentId: fuenfzig,
      status: 'active',
      notes: '',
      created: '2026-12-04T00:00:00Z',
      ml: 20
    };
    db.insertCultures(d, [neu]);
    assert.equal(db.insertCultures(d, [neu]).replay, true);
    assert.equal(kultur(fuenfzig).rest, 30);
  });
});

describe('Der Dialog weist ab, was nicht in der Spritze ist', () => {
  const APP = quelle();
  const SY_ML = APP.match(/const SY_ML = \[[^\]]*\];\nconst syMl = [^\n]*\n/)[0];
  const pruefe = (cultures, quelleId, sy) =>
    new Function(
      'cultures',
      `const t = (k, p) => k + ' ' + JSON.stringify(p);
      ${SY_ML}
      ${hebeFunktion('syUmfuellenZuViel', APP)}
      return syUmfuellenZuViel(${JSON.stringify(quelleId)}, ${JSON.stringify(sy)});`
    )(cultures);
  const voll = { id: 'SY-TM-041226-01', type: 'SY', ml: 50, status: 'active' };

  it('was hineinpasst, geht', () => {
    assert.equal(pruefe([voll], voll.id, { 10: 3, 20: 1, 50: 0 }), null);
  });
  it('mehr als drin ist, sagt wie viel', () => {
    assert.equal(pruefe([voll], voll.id, { 10: 0, 20: 3, 50: 0 }), 'sy.zuViel {"rest":50,"ml":60}');
  });
  it('angebrochen zählt der Rest', () => {
    assert.equal(pruefe([{ ...voll, restMl: 20 }], voll.id, { 10: 3, 20: 0, 50: 0 }), 'sy.zuViel {"rest":20,"ml":30}');
  });
  it('keine Spritze als Herkunft, oder eine, die schon raus ist: nichts zu prüfen', () => {
    assert.equal(pruefe([{ id: 'LC-TM-041226-01', type: 'LC' }], 'LC-TM-041226-01', { 10: 9 }), null);
    assert.equal(pruefe([{ ...voll, status: 'sold' }], voll.id, { 50: 2 }), null);
    assert.equal(pruefe([voll], '', { 50: 2 }), null);
  });
  it('Beimpfen und der Schnelldialog fragen beide', () => {
    assert.match(APP, /const zuViel = syUmfuellenZuViel\(_bmp\.id, _bmp\.sy\)/);
    assert.match(APP, /const zuViel = syUmfuellenZuViel\(c\.id, _bmp\.sy\)/);
    assert.match(APP, /const zuViel = syUmfuellenZuViel\(sourceCulture, zahlen \? zahlen\.sy : syN\)/);
  });
});
