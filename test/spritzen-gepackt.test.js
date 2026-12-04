'use strict';
// Gepackt bucht die Spritzen aus.
//
// Eine Bestellung, die gepackt oder verschickt ist, nimmt ihre Spritzen aus dem
// Labor. Eine fertige ihrer Größe geht als verkauft raus. Gibt es keine, wird
// aus einer größeren umgefüllt: die steht dann mit ihrem Rest da ("50 ml, noch
// 40") und bietet im Shop weiter an, was der Rest füllt. Zurücknehmen legt
// alles zurück. Datenbank, kein Browser.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');

let d, dir, a, n, seq;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syp-'));
  d = db.openDb(path.join(dir, 'test.db'));
  a = Number(db.createMushroomStrain(d, { name: 'Testart Mu', kuerzel: 'TM' }));
  for (const ml of [10, 20, 50]) db.setSyringeSku(d, a, ml, 'SPRI-TEST-MU' + ml);
  n = 3000;
  seq = 0;
});
afterEach(() => {
  d.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Jede neue ist einen Tag jünger als die davor.
function spritze(ml) {
  const nr = String(++seq).padStart(2, '0');
  const id = 'SY-TM-041226-' + nr;
  const created = '2026-11-' + nr + 'T00:00:00Z';
  db.insertCultures(d, [{ id, type: 'SY', strainId: a, status: 'active', notes: '', created, ml }]);
  return id;
}
function bestellung(items, status = 'new') {
  n++;
  db.upsertOrder(d, {
    channel: 'billbee',
    channelOrderId: String(n),
    status,
    customerName: 'Erika Musterfrau',
    items: items.map(([ml, qty]) => ({ channelSku: 'SPRI-TEST-MU' + ml, title: 'Testspritze', qty }))
  });
  return d.prepare('SELECT id FROM orders WHERE channel_order_id = ?').get(String(n)).id;
}
const kultur = (id) => ({ ...d.prepare('SELECT status, rest_ml AS rest FROM cultures WHERE id = ?').get(id) });
const zeile = (ml) => db.listSyringeStock(d).find((r) => r.strainId === a && r.ml === ml);
const packen = (id, on = true) => db.setOrderMark(d, id, 'packed', on, 'erika');

describe('Gepackt bucht die Spritzen aus', () => {
  it('eine fertige 10er geht vor der 50er', () => {
    const zehn = spritze(10);
    const fuenfzig = spritze(50);
    packen(bestellung([[10, 1]]));
    assert.equal(kultur(zehn).status, 'sold');
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: null });
  });

  it('nur eine 50er: sie steht mit 40 ml da und bietet weiter an, was der Rest füllt', () => {
    const fuenfzig = spritze(50);
    const id = bestellung([[10, 1]]);
    packen(id);
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 40 });
    const z50 = zeile(50);
    assert.equal(z50.count, 0, 'an opened 50 is not a full 50');
    assert.equal(z50.opened, 1);
    assert.equal(z50.openedMl, 40);
    // Gepackt, nicht verschickt: Billbee zieht die Bestellung noch ab, also ist
    // sie in der gemeldeten Zahl, und der Shop zeigt die vier, die der Rest füllt.
    assert.equal(zeile(10).report, 5);
    assert.equal(zeile(10).ordered, 0, 'packed is no longer waiting for the lab');
    assert.equal(zeile(20).report, 2);
    assert.equal(zeile(50).report, 0);
  });

  it('Gepackt zurücknehmen legt alles zurück', () => {
    const zehn = spritze(10);
    const fuenfzig = spritze(50);
    const id = bestellung([[10, 2]]);
    packen(id);
    assert.equal(kultur(zehn).status, 'sold');
    assert.equal(kultur(fuenfzig).rest, 40);
    packen(id, false);
    assert.deepEqual(kultur(zehn), { status: 'active', rest: null });
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: null });
    assert.equal(d.prepare('SELECT COUNT(*) AS c FROM syringe_order_booked WHERE order_id = ?').get(id).c, 0);
  });

  it('eine leere Spritze geht als verkauft raus', () => {
    const fuenfzig = spritze(50);
    packen(bestellung([[20, 2]]));
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 10 });
    packen(bestellung([[10, 1]]));
    assert.deepEqual(kultur(fuenfzig), { status: 'sold', rest: 0 });
  });

  it('groß zuerst, jede aus dem kleinsten Stück, das reicht', () => {
    const zwanzig = spritze(20);
    const fuenfzig = spritze(50);
    // 20 + 10: die 20er aus der 20er, die 10er aus der 50er.
    packen(
      bestellung([
        [10, 1],
        [20, 1]
      ])
    );
    assert.equal(kultur(zwanzig).status, 'sold');
    assert.equal(kultur(fuenfzig).rest, 40);
  });

  it('eine fertige der Größe geht vor einem Rest, der gerade reicht', () => {
    const fuenfzig = spritze(50);
    packen(bestellung([[10, 3]]));
    assert.equal(kultur(fuenfzig).rest, 20);
    const voll = spritze(20);
    packen(bestellung([[20, 1]]));
    assert.equal(kultur(voll).status, 'sold', 'packed is a ready 20');
    assert.deepEqual(kultur(fuenfzig), { status: 'active', rest: 20 });
  });

  it('unter den Resten der kleinste, der reicht', () => {
    const fuenfzig = spritze(50);
    const zweite = spritze(50);
    packen(bestellung([[20, 2]]));
    assert.equal(kultur(fuenfzig).rest, 10);
    assert.equal(kultur(zweite).rest, null);
    packen(bestellung([[10, 1]]));
    assert.deepEqual(kultur(fuenfzig), { status: 'sold', rest: 0 }, 'the 10 left is used up first');
    assert.equal(kultur(zweite).rest, null);
  });

  it('nichts da: gebucht wird, was geht, und es versucht es nicht jedes Mal neu', () => {
    const id = bestellung([[20, 1]]);
    assert.equal(packen(id), true);
    assert.deepEqual(
      d
        .prepare('SELECT culture_id, ml FROM syringe_order_booked WHERE order_id = ?')
        .all(id)
        .map((r) => ({ ...r })),
      [{ culture_id: null, ml: 0 }]
    );
    assert.equal(db.syncSyringeOrders(d), 0);
  });

  it('verschickt ohne den Haken: der Abgleich bucht es', () => {
    const zehn = spritze(10);
    bestellung([[10, 1]], 'shipped');
    assert.equal(db.syncSyringeOrders(d), 1);
    assert.equal(kultur(zehn).status, 'sold');
    assert.equal(db.syncSyringeOrders(d), 0, 'once');
  });

  it('gepackt und danach storniert bleibt gebucht: das Paket ist raus', () => {
    const zehn = spritze(10);
    const id = bestellung([[10, 1]]);
    packen(id);
    db.upsertOrder(d, { channel: 'billbee', channelOrderId: String(n), status: 'cancelled' });
    db.syncSyringeOrders(d);
    assert.equal(kultur(zehn).status, 'sold');
  });

  it('das Laborfach zählt die fertigen und zeigt die angebrochenen daneben', () => {
    spritze(50);
    spritze(50);
    packen(bestellung([[10, 1]]));
    const f = db.ensureLabFach(d, a, 'SY50');
    const v = db.getLabFach(d, f.id);
    assert.equal(v.have, 1);
    assert.equal(v.opened, 1);
    assert.equal(v.openedMl, 40);
  });
});

describe('Migration 133: was schon raus war, bucht nichts', () => {
  it('eine schon verschickte oder gepackte Bestellung nimmt keine Spritze mehr', () => {
    const zehn = spritze(10);
    bestellung([[10, 1]], 'shipped');
    const gepackt = bestellung([[10, 1]]);
    // Gepackt, als es die Regel noch nicht gab: der Haken direkt, ohne Buchung.
    const o = d.prepare('SELECT channel, channel_order_id AS coid FROM orders WHERE id = ?').get(gepackt);
    d.prepare(
      "INSERT INTO order_marks(channel, channel_order_id, kind, marked_by, marked_at) VALUES(?, ?, 'packed', 'erika', ?)"
    ).run(o.channel, o.coid, '2026-12-01T00:00:00Z');
    const offen = bestellung([[10, 1]]);
    d.exec('DROP TABLE syringe_order_booked');
    d.prepare('DELETE FROM schema_version WHERE version = 133').run();
    const file = d.location();
    d.close();
    d = db.openDb(file);
    assert.equal(db.syncSyringeOrders(d), 0);
    assert.equal(kultur(zehn).status, 'active');
    // Was danach gepackt wird, bucht.
    packen(offen);
    assert.equal(kultur(zehn).status, 'sold');
  });
});

describe('App: angebrochen sichtbar, aber nicht im Fach', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  it('das Laborfach nimmt nur volle Spritzen', () => {
    const fn = app.slice(app.indexOf('function _lfKulturen('), app.indexOf('function _lfKulturen(') + 900);
    assert.match(fn, /c\.restMl == null/);
  });
  it('Fach, Sorte und Etikett zeigen den Rest', () => {
    assert.match(app, /t\('lf\.opened', \{ n: f\.opened, ml: f\.openedMl \}\)/);
    assert.match(app, /t\('lf\.opened', \{ n: i\.opened, ml: i\.openedMl \}\)/);
    assert.match(app, /t\('sy\.restMl', \{ rest: c\.restMl/);
  });
  for (const lang of ['de', 'en', 'pt']) {
    it(`Texte in ${lang}`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'lang', lang + '.js'), 'utf8');
      assert.match(src, /'lf\.opened': '[^']*\{n\}[^']*\{ml\}/);
      assert.match(src, /'sy\.restMl': '[^']*\{rest\}[^']*\{ml\}/);
    });
  }
});
