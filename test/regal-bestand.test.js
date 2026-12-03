'use strict';
// Regal: fertige Ware als eine Zahl je Artikel. Am Fach hängt ein Etikett mit
// einer Nummer aus der Barcode-Liste; Scannen öffnet Rein, Raus und Zählen.
// Diese Tests halten fest, was die Zahl tun darf und was nicht.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

function tmpDb() {
  const p = path.join(os.tmpdir(), 'mt_regal_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
  return { path: p, db: db.openDb(p) };
}

describe('Regal-Bestand', () => {
  let d, p;
  before(() => {
    ({ db: d, path: p } = tmpDb());
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('legt einen Artikel bei 0 an, mit einer Nummer aus der Barcode-Liste', () => {
    const a = db.createShelfItem(d, '  Testartikel   A ');
    assert.equal(a.name, 'Testartikel A');
    assert.equal(a.stock, 0);
    assert.ok(a.barcode >= 1000000);
    const bc = db.getAllBarcodes(d).find((b) => b.barcode === a.barcode);
    assert.deepEqual([bc.entity_type, bc.entity_id], ['shelf', String(a.id)]);
    assert.ok(
      db.readAll(d).shelf.some((x) => x.id === a.id),
      '/api/data trägt die Liste mit'
    );
  });

  it('nimmt keinen zweiten Artikel mit demselben Namen und keinen leeren', () => {
    assert.throws(() => db.createShelfItem(d, 'testartikel a'), /schon im Regal/);
    assert.throws(() => db.createShelfItem(d, '   '), /Namen/);
    assert.throws(() => db.createShelfItem(d, 'x'.repeat(61)), /zu lang/);
  });

  it('bucht rein, raus und gezählt, und schreibt jede Bewegung in den Verlauf', () => {
    const a = db.createShelfItem(d, 'Testartikel B');
    assert.equal(db.moveShelfStock(d, a.id, { delta: 5 }, null).item.stock, 5);
    assert.equal(db.moveShelfStock(d, a.id, { delta: -2 }, null).item.stock, 3);
    assert.equal(db.moveShelfStock(d, a.id, { count: 12 }, null).item.stock, 12);
    const log = db.listShelfLog(d, a.id, 10);
    assert.deepEqual(
      log.map((e) => [e.kind, e.delta, e.running]),
      [
        ['count', 9, 12],
        ['out', -2, 3],
        ['in', 5, 5]
      ]
    );
  });

  it('nimmt nicht mehr raus, als da ist, und sagt, was zu tun ist', () => {
    const a = db.createShelfItem(d, 'Testartikel C');
    db.moveShelfStock(d, a.id, { delta: 2 }, null);
    assert.throws(() => db.moveShelfStock(d, a.id, { delta: -3 }, null), /nur 2,.*Gepackt.*zählen/);
    assert.equal(db.getShelfItem(d, a.id).stock, 2);
  });

  it('verlangt ganze Zahlen', () => {
    const a = db.createShelfItem(d, 'Testartikel D');
    assert.throws(() => db.moveShelfStock(d, a.id, { delta: 0 }, null));
    assert.throws(() => db.moveShelfStock(d, a.id, { delta: 1.5 }, null));
    assert.throws(() => db.moveShelfStock(d, a.id, { count: -1 }, null));
    assert.equal(db.moveShelfStock(d, a.id, { count: 0 }, null).item.stock, 0, '0 zu zählen ist erlaubt');
  });

  it('nimmt die letzte Buchung zurück, aber nur die letzte und nur einmal', () => {
    const a = db.createShelfItem(d, 'Testartikel E');
    const erst = db.moveShelfStock(d, a.id, { delta: 4 }, null);
    const dann = db.moveShelfStock(d, a.id, { count: 10 }, null);
    assert.throws(() => db.undoShelfMove(d, erst.logId, null), /schon gezählt/);
    assert.equal(db.undoShelfMove(d, dann.logId, null).stock, 4);
    assert.throws(() => db.undoShelfMove(d, dann.logId, null), /schon zurückgenommen/);
    assert.equal(db.undoShelfMove(d, erst.logId, null).stock, 0);
    const log = db.listShelfLog(d, a.id, 10);
    assert.ok(
      log.every((e) => e.undone),
      'beide stehen als zurückgenommen im Verlauf'
    );
  });

  it('nimmt einen Artikel aus der Liste, ohne seine Nummer zu verlieren', () => {
    const a = db.createShelfItem(d, 'Testartikel F');
    const weg = db.updateShelfItem(d, a.id, { active: false });
    assert.equal(weg.active, false);
    assert.equal(weg.barcode, a.barcode);
    assert.throws(() => db.moveShelfStock(d, a.id, { delta: 1 }, null), /aus der Regal-Liste/);
    // Der Name ist wieder frei, solange der alte Artikel aus der Liste ist.
    const neu = db.createShelfItem(d, 'Testartikel F');
    assert.throws(() => db.updateShelfItem(d, a.id, { active: true }), /schon im Regal/);
    db.updateShelfItem(d, neu.id, { name: 'Testartikel F neu' });
    assert.equal(db.updateShelfItem(d, a.id, { active: true }).active, true);
  });
});

// Bestellungen aus dem Bestellungen-Hub nehmen den Bestand runter. Die Bestellung
// kommt hier so herein, wie der Abgleich mit Billbee sie ablegt (db.upsertOrder).
describe('Regal und Bestellungen', () => {
  let d, p;
  let nr = 1000;
  const bestellung = (items, status) =>
    db.upsertOrder(d, {
      channel: 'billbee',
      channelOrderId: String(++nr),
      status: status || 'new',
      customerName: 'Erika Musterfrau',
      items
    });
  const storno = (ref, items) =>
    db.upsertOrder(d, {
      channel: 'billbee',
      channelOrderId: ref,
      status: 'cancelled',
      customerName: 'Erika Musterfrau',
      items
    });
  const stand = (id) => {
    const x = db.getShelfItem(d, id);
    return [x.stock, x.held];
  };
  before(() => {
    ({ db: d, path: p } = tmpDb());
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('bucht eine neue Bestellung ab, und dieselbe beim nächsten Abgleich nicht noch einmal', () => {
    const a = db.createShelfItem(d, 'Testbeutel');
    db.moveShelfStock(d, a.id, { count: 20 }, null);
    db.setShelfSku(d, a.id, 'TEST-1', 1);
    db.setShelfSku(d, a.id, 'TEST-3ER', 3);
    bestellung([
      { channelSku: 'TEST-1', qty: 2, title: 'Testbeutel' },
      { channelSku: 'test-3er', qty: 1, title: 'Testbeutel 3er' },
      { channelSku: 'ANDERES', qty: 5, title: 'Nicht im Regal' }
    ]);
    assert.equal(db.syncShelfOrders(d), 2);
    assert.equal(db.getShelfItem(d, a.id).stock, 15, '2 + ein 3er-Pack = 5 Beutel');
    assert.equal(db.syncShelfOrders(d), 0);
    assert.equal(db.getShelfItem(d, a.id).stock, 15);
    const log = db.listShelfLog(d, a.id, 10);
    assert.equal(log[0].kind, 'order');
    assert.equal(log[0].ref, String(nr));
  });

  it('nimmt zurück, wenn dieselbe Bestellung storniert wird', () => {
    const a = db.createShelfItem(d, 'Testbeutel Zurueck');
    db.moveShelfStock(d, a.id, { count: 10 }, null);
    db.setShelfSku(d, a.id, 'TEST-ZURUECK', 1);
    const items = [{ channelSku: 'TEST-ZURUECK', qty: 3 }];
    bestellung(items);
    db.syncShelfOrders(d);
    assert.equal(db.getShelfItem(d, a.id).stock, 7);
    db.upsertOrder(d, { channel: 'billbee', channelOrderId: String(nr), status: 'cancelled', items });
    db.syncShelfOrders(d);
    assert.equal(db.getShelfItem(d, a.id).stock, 10);
  });

  it('bucht keine Bestellung nach, die vor dem Anhängen der SKU kam', () => {
    const a = db.createShelfItem(d, 'Testbeutel Alt');
    db.moveShelfStock(d, a.id, { count: 8 }, null);
    bestellung([{ channelSku: 'TEST-ALT', qty: 2 }]);
    d.prepare("UPDATE orders SET imported='2000-01-01T00:00:00.000Z' WHERE channel_order_id=?").run(String(nr));
    db.setShelfSku(d, a.id, 'TEST-ALT', 1);
    assert.equal(db.syncShelfOrders(d), 0);
    assert.equal(db.getShelfItem(d, a.id).stock, 8);
  });

  it('geht unter 0, wenn mehr verkauft ist als da war', () => {
    const a = db.createShelfItem(d, 'Testbeutel Knapp');
    db.moveShelfStock(d, a.id, { count: 1 }, null);
    db.setShelfSku(d, a.id, 'TEST-KNAPP', 1);
    bestellung([{ channelSku: 'TEST-KNAPP', qty: 3 }]);
    db.syncShelfOrders(d);
    assert.equal(db.getShelfItem(d, a.id).stock, -2);
  });

  it('lässt Rein und Raus auch nach einer Bestellung zurücknehmen', () => {
    const a = db.createShelfItem(d, 'Testbeutel Undo');
    db.setShelfSku(d, a.id, 'TEST-UNDO', 1);
    db.moveShelfStock(d, a.id, { count: 10 }, null);
    const rein = db.moveShelfStock(d, a.id, { delta: 5 }, null);
    bestellung([{ channelSku: 'TEST-UNDO', qty: 1 }]);
    db.syncShelfOrders(d);
    assert.equal(db.undoShelfMove(d, rein.logId, null).stock, 9);
    const order = db.listShelfLog(d, a.id, 10).find((e) => e.kind === 'order');
    assert.throws(() => db.undoShelfMove(d, order.id, null), /storniert/);
  });

  // Verkauft, aber noch nicht gepackt: die Beutel liegen noch im Fach. Wer dann
  // zählt, zählt sie mit; frei ist das Gezählte minus sie. Sonst ist die
  // Bestellung beim Zählen weg und beim Packen geht nichts mehr runter.
  it('zählt Beutel ungepackter Bestellungen nicht als frei, auch nach dem Auffüllen', () => {
    const a = db.createShelfItem(d, 'Testbeutel Packen');
    db.setShelfSku(d, a.id, 'TEST-PACKEN', 1);
    db.moveShelfStock(d, a.id, { count: 10 }, null);
    const orderId = bestellung([{ channelSku: 'TEST-PACKEN', qty: 3 }]);
    db.syncShelfOrders(d);
    let x = db.getShelfItem(d, a.id);
    assert.deepEqual([x.stock, x.held], [7, 3], 'frei 7, im Regal 10');
    assert.deepEqual(
      x.heldOrders.map((o) => [o.ref, o.qty]),
      [[String(nr), 3]]
    );
    db.moveShelfStock(d, a.id, { delta: 5 }, null);
    const gezaehlt = db.moveShelfStock(d, a.id, { count: 15 }, null);
    assert.deepEqual([gezaehlt.counted, gezaehlt.held, gezaehlt.item.stock], [15, 3, 12], '15 gezählt, 3 verkauft');
    assert.equal(db.listShelfLog(d, a.id, 1)[0].held, 3, 'der Verlauf merkt sich, wie viele dabei verkauft waren');
    db.setOrderMark(d, orderId, 'packed', true, 'erika');
    x = db.getShelfItem(d, a.id);
    assert.deepEqual([x.stock, x.held], [12, 0], 'gepackt: frei bleibt 12, im Regal jetzt 12');
    assert.equal(db.moveShelfStock(d, a.id, { count: 12 }, null).item.stock, 12);
  });

  it('sagt bei einer unbezahlten Bestellung, dass sie nicht auf der Packliste steht', () => {
    const a = db.createShelfItem(d, 'Testbeutel Unbezahlt');
    db.setShelfSku(d, a.id, 'TEST-UNBEZAHLT', 1);
    db.moveShelfStock(d, a.id, { count: 5 }, null);
    bestellung([{ channelSku: 'TEST-UNBEZAHLT', qty: 1 }]);
    const unbezahlt = String(nr);
    bestellung([{ channelSku: 'TEST-UNBEZAHLT', qty: 1 }]);
    d.prepare('UPDATE orders SET raw_json = ? WHERE channel_order_id = ?').run(
      JSON.stringify({ OrderNumber: String(nr), State: 3 }),
      String(nr)
    );
    db.syncShelfOrders(d);
    const x = db.getShelfItem(d, a.id);
    assert.deepEqual(
      x.heldOrders.map((o) => [o.ref, o.onBoard]),
      [
        [unbezahlt, false],
        [String(nr), true]
      ]
    );
    assert.deepEqual(
      db
        .listShelfItems(d)
        .find((y) => y.id === a.id)
        .heldOrders.map((o) => o.ref),
      x.heldOrders.map((o) => o.ref),
      'die Liste rechnet dasselbe in einer Abfrage'
    );
  });

  it('lässt beim Zählen frei unter 0 gehen, wenn weniger da ist als verkauft', () => {
    const a = db.createShelfItem(d, 'Testbeutel Weniger');
    db.setShelfSku(d, a.id, 'TEST-WENIGER', 1);
    db.moveShelfStock(d, a.id, { count: 5 }, null);
    bestellung([{ channelSku: 'TEST-WENIGER', qty: 4 }]);
    db.syncShelfOrders(d);
    assert.equal(db.moveShelfStock(d, a.id, { count: 2 }, null).item.stock, -2);
  });

  // Gepackt mit Beuteln, die nie eingebucht waren: das Fach steht bei 0, nicht
  // darunter, und frei sagt nur, was die offenen Bestellungen noch brauchen.
  it('lässt das Fach nie unter 0 fallen, frei zeigt nur, was offene Bestellungen fehlt', () => {
    const a = db.createShelfItem(d, 'Testbeutel Boden');
    db.setShelfSku(d, a.id, 'TEST-BODEN', 1);
    const gepackt = bestellung([{ channelSku: 'TEST-BODEN', qty: 8 }]);
    bestellung([{ channelSku: 'TEST-BODEN', qty: 3 }]);
    db.syncShelfOrders(d);
    let x = db.getShelfItem(d, a.id);
    assert.deepEqual([x.stock, x.held], [-11, 11], 'leeres Fach, 11 verkauft: im Regal 0');
    db.setOrderMark(d, gepackt, 'packed', true, 'erika');
    x = db.getShelfItem(d, a.id);
    assert.deepEqual([x.stock, x.held], [-3, 3], 'gepackt ohne Einbuchen: im Regal 0, nicht -8');
    const e = db.listShelfLog(d, a.id, 1)[0];
    assert.deepEqual([e.kind, e.delta, e.running], ['floor', 8, -3]);
    assert.equal(db.floorShelfStock(d), 0, 'ein zweiter Lauf tut nichts');
    assert.equal(db.moveShelfStock(d, a.id, { delta: 2 }, null).item.stock, -1, 'Add geht auch auf ein Minus');
    assert.equal(db.moveShelfStock(d, a.id, { count: 2 }, null).item.stock, -1, '2 gezählt, 3 verkauft');
    // Schon vorher darunter (vor dieser Regel): das nächste Add hebt erst an.
    d.prepare('UPDATE shelf_items SET stock=-20 WHERE id=?').run(a.id);
    assert.equal(db.moveShelfStock(d, a.id, { delta: 1 }, null).item.stock, -2);
    d.prepare('UPDATE shelf_items SET stock=-20 WHERE id=?').run(a.id);
    assert.equal(db.floorShelfStock(d), 1);
    assert.equal(db.getShelfItem(d, a.id).stock, -3);
  });

  // Storniert, aber noch nicht abgeglichen: der Import setzt die Bestellung
  // sofort auf storniert, ihre Beutel legt erst syncShelfOrders zurück. Bis dahin
  // fehlen sie in held und sind noch von frei abgezogen. Wer in der Zeit bucht,
  // zählt oder packt, darf sie nicht für weg halten, sonst legt der Abgleich sie
  // ein zweites Mal ins Fach.
  it('legt eine Stornierung nur einmal zurück, auch wenn vor dem Abgleich jemand am Fach war', () => {
    const rein = db.createShelfItem(d, 'Testbeutel Storno Rein');
    db.setShelfSku(d, rein.id, 'TEST-STORNO-REIN', 1);
    const reinItems = [{ channelSku: 'TEST-STORNO-REIN', qty: 3 }];
    bestellung(reinItems);
    db.syncShelfOrders(d);
    assert.deepEqual(stand(rein.id), [-3, 3], 'leeres Fach, 3 verkauft');
    storno(String(nr), reinItems);
    db.moveShelfStock(d, rein.id, { delta: 1 }, null);
    assert.deepEqual(stand(rein.id), [1, 0], 'ein Beutel eingebucht, sonst liegt nichts da');
    assert.equal(db.syncShelfOrders(d), 0, 'der nächste Abgleich legt nichts mehr hin');

    const zaehlen = db.createShelfItem(d, 'Testbeutel Storno Zaehlen');
    db.setShelfSku(d, zaehlen.id, 'TEST-STORNO-ZAEHLEN', 1);
    const zaehlenItems = [{ channelSku: 'TEST-STORNO-ZAEHLEN', qty: 3 }];
    bestellung(zaehlenItems);
    db.syncShelfOrders(d);
    storno(String(nr), zaehlenItems);
    db.moveShelfStock(d, zaehlen.id, { count: 0 }, null);
    db.syncShelfOrders(d);
    assert.deepEqual(stand(zaehlen.id), [0, 0], 'leer gezählt, und leer bleibt es');

    const packen = db.createShelfItem(d, 'Testbeutel Storno Packen');
    db.setShelfSku(d, packen.id, 'TEST-STORNO-PACKEN', 1);
    const packenItems = [{ channelSku: 'TEST-STORNO-PACKEN', qty: 3 }];
    bestellung(packenItems);
    const storniert = String(nr);
    const gepackt = bestellung([{ channelSku: 'TEST-STORNO-PACKEN', qty: 2 }]);
    db.syncShelfOrders(d);
    assert.deepEqual(stand(packen.id), [-5, 5]);
    storno(storniert, packenItems);
    db.setOrderMark(d, gepackt, 'packed', true, 'erika');
    db.syncShelfOrders(d);
    assert.deepEqual(stand(packen.id), [0, 0], 'die 2 Gepackten waren nie eingebucht, die 3 Stornierten zählen nicht');
  });

  // Gepackt zurückgenommen heißt fast immer: vertippt, die Beutel waren nie weg.
  // Dann hatte auch der Boden, den das Packen gesetzt hat, keinen Grund, und er
  // geht mit zurück; sonst stünden Beutel im Regal, die es nicht gibt.
  it('nimmt mit Gepackt auch den Boden zurück, den das Packen gesetzt hat', () => {
    const a = db.createShelfItem(d, 'Testbeutel Vertippt');
    db.setShelfSku(d, a.id, 'TEST-VERTIPPT', 1);
    const vertippt = bestellung([{ channelSku: 'TEST-VERTIPPT', qty: 8 }]);
    bestellung([{ channelSku: 'TEST-VERTIPPT', qty: 3 }]);
    db.syncShelfOrders(d);
    db.setOrderMark(d, vertippt, 'packed', true, 'erika');
    assert.deepEqual(stand(a.id), [-3, 3]);
    db.setOrderMark(d, vertippt, 'packed', false, 'erika');
    assert.deepEqual(stand(a.id), [-11, 11], 'wie vor dem Tippen');
    const boden = db.listShelfLog(d, a.id, 1)[0];
    assert.deepEqual([boden.kind, boden.delta, boden.undone], ['floor', 8, true]);
    // Rückgängig nach einem Etikett-Scan nimmt denselben Weg, in dessen Transaktion.
    db.setOrderMark(d, vertippt, 'packed', true, 'erika');
    db.undoShippingLabelScan(d, { packed: [vertippt] }, 'erika');
    assert.deepEqual(stand(a.id), [-11, 11]);
    // Fehlte schon vorher etwas, kam das nicht von dieser Bestellung: das bleibt
    // gehoben, zurück geht nur ihr Teil.
    d.prepare('UPDATE shelf_items SET stock=-13 WHERE id=?').run(a.id);
    db.setOrderMark(d, vertippt, 'packed', true, 'erika');
    assert.deepEqual(stand(a.id), [-3, 3]);
    db.setOrderMark(d, vertippt, 'packed', false, 'erika');
    assert.deepEqual(stand(a.id), [-11, 11]);
    // Eben erst mit dem Etikett gekommen, noch nicht abgeglichen: Gepackt bucht
    // sie zuerst, sonst höbe der nächste Abgleich das Fach ohne sie, und
    // Zurücknehmen fände nichts.
    const neu = bestellung([{ channelSku: 'TEST-VERTIPPT', qty: 2 }]);
    db.setOrderMark(d, neu, 'packed', true, 'erika');
    assert.deepEqual(stand(a.id), [-11, 11], 'die 2 waren nie eingebucht');
    assert.equal(db.syncShelfOrders(d), 0);
    db.setOrderMark(d, neu, 'packed', false, 'erika');
    assert.deepEqual(stand(a.id), [-13, 13]);
  });

  // Gepackt, und danach storniert oder erstattet der Shop: die Beutel sind mit
  // dem Paket raus. Kommt es zurück, bucht man sie mit Rein ein.
  it('legt eine Bestellung, die nach dem Packen storniert wird, nicht zurück ins Fach', () => {
    const a = db.createShelfItem(d, 'Testbeutel Gepackt Storno');
    db.setShelfSku(d, a.id, 'TEST-PACKSTORNO', 1);
    db.moveShelfStock(d, a.id, { count: 10 }, null);
    const items = [{ channelSku: 'TEST-PACKSTORNO', qty: 3 }];
    const id = bestellung(items);
    db.syncShelfOrders(d);
    db.setOrderMark(d, id, 'packed', true, 'erika');
    assert.deepEqual(stand(a.id), [7, 0]);
    storno(String(nr), items);
    assert.equal(db.syncShelfOrders(d), 0);
    assert.deepEqual(stand(a.id), [7, 0], 'die 3 sind mit dem Paket raus');
    // Gepackt zurückgenommen: dann lagen sie doch noch da, und die Stornierung gibt sie frei.
    db.setOrderMark(d, id, 'packed', false, 'erika');
    db.syncShelfOrders(d);
    assert.deepEqual(stand(a.id), [10, 0]);
  });

  // Vor der Regel oben legte der Abgleich auch eine gepackte Bestellung zurück,
  // sobald sie storniert war, und ihre Buchung verschwand. Die neue Regel buchte
  // jede solche Bestellung beim ersten Abgleich nach dem Update noch einmal ab,
  // obwohl das Fach seither gezählt sein kann: zu wenig im Fach, ohne dass
  // jemand etwas verkauft hat.
  it('bucht eine früher schon zurückgelegte, gepackte Stornierung nicht noch einmal ab', () => {
    const a = db.createShelfItem(d, 'Testbeutel Alt Storno');
    db.setShelfSku(d, a.id, 'TEST-ALTSTORNO', 1);
    db.moveShelfStock(d, a.id, { count: 10 }, null);
    const items = [{ channelSku: 'TEST-ALTSTORNO', qty: 3 }];
    const id = bestellung(items);
    db.syncShelfOrders(d);
    db.setOrderMark(d, id, 'packed', true, 'erika');
    storno(String(nr), items);
    // So hat der Abgleich vor der Regel sie hinterlassen: keine Buchung mehr,
    // die 3 zurück im Fach, und danach hat jemand 9 gezählt. Von Hand, denn
    // moveShelfStock gleicht vorher ab, mit der Regel von heute.
    d.prepare('DELETE FROM shelf_order_booked WHERE order_id=?').run(id);
    d.prepare('UPDATE shelf_items SET stock=9 WHERE id=?').run(a.id);
    assert.deepEqual(stand(a.id), [9, 0]);
    assert.equal(db.syncShelfOrders(d), 0);
    assert.deepEqual(stand(a.id), [9, 0], 'die 3 gingen ein zweites Mal ab');
  });

  it('hält nichts für stornierte, Reklamationen und Bestellungen außerhalb der Packliste', () => {
    const a = db.createShelfItem(d, 'Testbeutel Halten');
    db.setShelfSku(d, a.id, 'TEST-HALTEN', 1);
    db.moveShelfStock(d, a.id, { count: 20 }, null);
    const items = [{ channelSku: 'TEST-HALTEN', qty: 1 }];
    bestellung(items);
    const storniert = String(nr);
    bestellung(items);
    const reklamation = String(nr);
    bestellung(items);
    const alt = String(nr);
    bestellung(items);
    db.syncShelfOrders(d);
    assert.equal(db.getShelfItem(d, a.id).held, 4);
    db.upsertOrder(d, { channel: 'billbee', channelOrderId: storniert, status: 'cancelled', items });
    db.upsertOrder(d, { channel: 'billbee', channelOrderId: reklamation, raw: { State: 5 }, items });
    d.prepare("UPDATE orders SET order_date='2000-01-01T00:00:00.000Z' WHERE channel_order_id=?").run(alt);
    db.syncShelfOrders(d);
    const x = db.getShelfItem(d, a.id);
    assert.deepEqual(
      x.heldOrders.map((o) => o.ref),
      [String(nr)]
    );
    assert.equal(x.stock, 17, 'die stornierte ist zurück, die anderen drei sind verkauft');
  });

  it('nimmt ein Zählen mit Bestellungen wieder genau zurück', () => {
    const a = db.createShelfItem(d, 'Testbeutel Zaehlen');
    db.setShelfSku(d, a.id, 'TEST-ZAEHLEN', 1);
    db.moveShelfStock(d, a.id, { count: 6 }, null);
    bestellung([{ channelSku: 'TEST-ZAEHLEN', qty: 2 }]);
    db.syncShelfOrders(d);
    const z = db.moveShelfStock(d, a.id, { count: 9 }, null);
    assert.equal(z.item.stock, 7);
    assert.equal(db.undoShelfMove(d, z.logId, null).stock, 4);
  });

  it('hängt eine SKU nur an ein Fach', () => {
    const a = db.createShelfItem(d, 'Testbeutel X');
    const b = db.createShelfItem(d, 'Testbeutel Y');
    db.setShelfSku(d, a.id, 'TEST-X', 1);
    assert.throws(() => db.setShelfSku(d, b.id, 'test-x', 1), /hängt schon an/);
    assert.throws(() => db.setShelfSku(d, b.id, 'MIT LEER', 1), /ohne Leerzeichen/);
    assert.deepEqual(db.setShelfSku(d, a.id, 'TEST-X', 0).skus, []);
  });

  it('meldet ein Fach einmal, wenn es auf den Alarm-Stand fällt, und wieder, wenn es erneut fällt', () => {
    const a = db.createShelfItem(d, 'Testbeutel Alarm');
    assert.equal(a.minStock, 10);
    db.moveShelfStock(d, a.id, { count: 30 }, null);
    db.shelfLowAlerts(d); // alle anderen Testfächer melden sich hier einmal
    assert.deepEqual(db.shelfLowAlerts(d), []);
    db.moveShelfStock(d, a.id, { count: 11 }, null);
    assert.deepEqual(db.shelfLowAlerts(d), [], '11 liegt über dem Alarm bei 10');
    db.moveShelfStock(d, a.id, { delta: -1 }, null);
    assert.deepEqual(
      db.shelfLowAlerts(d).map((x) => x.id),
      [a.id],
      'bei 10 geht der Alarm raus'
    );
    db.moveShelfStock(d, a.id, { delta: -1 }, null);
    assert.deepEqual(db.shelfLowAlerts(d), [], 'nur einmal');
    db.moveShelfStock(d, a.id, { delta: 20 }, null);
    db.shelfLowAlerts(d);
    db.moveShelfStock(d, a.id, { count: 3 }, null);
    assert.deepEqual(
      db.shelfLowAlerts(d).map((x) => x.id),
      [a.id],
      'nach dem Auffüllen ist er wieder scharf'
    );
    assert.equal(db.updateShelfItem(d, a.id, { minStock: 2 }).minStock, 2);
    assert.throws(() => db.updateShelfItem(d, a.id, { minStock: -1 }), /Alarm-Stand/);
  });
});
