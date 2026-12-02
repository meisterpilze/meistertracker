'use strict';
// Bestellungen importieren und Bedarf reservieren: beide Routen schreiben alles
// oder nichts.
//
// Der Import nahm die Bestellungen eine nach der anderen. War die dritte
// ungültig, kam 400 zurück, und die ersten zwei waren trotzdem drin. Eine
// Reservierung schrieb Zeile für Zeile und lief auf einen Fremdschlüsselfehler,
// sobald eine Zeilen-ID nicht mehr galt: upsertOrder baut die Zeilen einer
// Bestellung bei jedem Abgleich neu. Dann war ein Teil reserviert und die
// Bestellung stand trotzdem nicht auf "in Produktion".
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { routen } = require('./helpers/routen');

const ABSCHNITT = {
  name: 'bestellungen_import',
  von: '// Orders — manual / CSV import',
  bis: '// Orders — detail / set status',
  helfer: ['jsonOk', 'jsonErr', 'safeErr', 'requireShipping', 'anyJsonBody'],
  konstanten: ['MAX_BODY_SIZE'],
  liestUrl: true
};
const ERIKA = { user_id: 1, username: 'erika', role: 'admin' };

const bestellung = (nr, extra) => ({
  channel: 'wix',
  channelOrderId: String(nr),
  customerName: 'Erika Musterfrau',
  customerEmail: 'erika@example.com',
  items: [
    { channelSku: 'WX-A', title: 'Testartikel A', qty: 1 },
    { channelSku: 'WX-B', title: 'Testartikel B', qty: 2 }
  ],
  ...extra
});

describe('Bestellungen: Import und Reservierung', () => {
  let r;
  before(() => {
    r = routen(ABSCHNITT, { benutzer: [{ id: 1, username: 'erika', role: 'admin' }] });
  });
  after(() => r.schliessen());

  // anyJsonBody liest den Body selbst, also kommt er als Buffer.
  // Mit seinem Typ: anyJsonBody nimmt nur application/json an (cross-site.test.js).
  const importieren = (body) =>
    r.anfrage('POST', '/api/orders/import', Buffer.from(JSON.stringify(body)), ERIKA, {
      'content-type': 'application/json'
    });
  const anzahl = () => r.database.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  const zeilen = (nr) =>
    r.database
      .prepare(
        'SELECT i.id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.channel_order_id = ? ORDER BY i.id'
      )
      .all(String(nr))
      .map((x) => x.id);

  it('importiert keine, wenn eine der Bestellungen ungültig ist', async () => {
    const res = await importieren({ orders: [bestellung(1001), bestellung(1002), { channel: 'wix' }] });
    assert.equal(res.status, 400);
    assert.equal(anzahl(), 0, 'die ersten zwei sind auch nicht drin');
  });

  it('nimmt eine Bestellung zurück, wenn eine spätere beim Schreiben scheitert', async () => {
    // Ein Betrag, den SQLite nicht speichern kann: das fällt erst beim Schreiben auf.
    const kaputt = bestellung(1003, { totalAmount: { betrag: 12 } });
    const res = await importieren([bestellung(1001), kaputt]);
    assert.notEqual(res.status, 200);
    assert.equal(anzahl(), 0);
  });

  it('importiert alle, wenn alle gültig sind', async () => {
    const res = await importieren([bestellung(1001), bestellung(1002)]);
    assert.equal(res.status, 200);
    assert.equal(res.json.imported, 2);
    assert.equal(anzahl(), 2);
  });

  it('antwortet 409 auf eine Reservierung mit Zeilen von vor dem Abgleich, und reserviert nichts', async () => {
    const alt = zeilen(1001);
    await importieren(bestellung(1001)); // wie der Abgleich: neue Zeilen-IDs
    assert.notDeepEqual(zeilen(1001), alt);
    const res = await r.anfrage(
      'POST',
      '/api/orders/reserve',
      {
        allocations: [
          { orderItemId: zeilen(1002)[0], qty: 1 },
          { orderItemId: alt[1], qty: 2 }
        ]
      },
      ERIKA
    );
    assert.equal(res.status, 409);
    assert.match(res.json.error, /reload/i);
    assert.equal(r.database.prepare('SELECT COUNT(*) AS n FROM order_allocations').get().n, 0);

    const ok = await r.anfrage(
      'POST',
      '/api/orders/reserve',
      {
        allocations: [
          { orderItemId: zeilen(1002)[0], qty: 1 },
          { orderItemId: zeilen(1001)[1], qty: 2 }
        ]
      },
      ERIKA
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(
      r.database
        .prepare("SELECT status FROM orders WHERE channel_order_id IN ('1001', '1002') ORDER BY channel_order_id")
        .all()
        .map((x) => x.status),
      ['in_production', 'in_production']
    );
  });
});
