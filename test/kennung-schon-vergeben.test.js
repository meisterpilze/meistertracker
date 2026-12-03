'use strict';
// Eine Kennung, die schon vergeben ist.
//
// Das Telefon zählt die nächste Kennung aus seiner eigenen Liste hoch, und die
// kann alt sein. Zwei Telefone, die gleichzeitig Spritzen derselben Sorte
// anlegen oder Beutel an dieselbe Charge hängen, schicken dieselben Kennungen.
// Der Server schrieb die zweite Kultur über die erste (Größe, Herkunft, Notiz,
// Datum, und eine verbrauchte Spritze war wieder im Bestand) und ließ die
// zweiten Beutel still fallen, antwortete beide Male "ok" mit Barcodes, die
// schon vergeben waren, und das zweite Telefon druckte doppelte Etiketten.
//
// Jetzt weist er so eine Anfrage mit 409 ab und nennt die Kennungen. Dieselbe
// Anfrage noch einmal (gleiche Kennung, gleicher Inhalt) bleibt erlaubt und
// ändert nichts; sie trägt replay: true, denn ein zweites Telefon mit genau
// demselben Inhalt sieht für den Server genauso aus. Die App nimmt darum
// beides als "schon vergeben": nichts gespeichert, nichts gedruckt, Liste neu
// laden. Außer sie hat genau diese Anlage selbst schon einmal geschickt und
// keine klare Antwort bekommen (kein Netz, ein Fehler am Server): dann war das
// replay ihre eigene erste Anfrage. Alle Kennungen und Namen sind erfunden.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');
const { routen } = require('./helpers/routen');
const { quelle, hebeFunktion } = require('./helpers/quelle');

function frischeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_vergeben_'));
  const d = db.openDb(path.join(dir, 'test.db'));
  return {
    d,
    weg() {
      d.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const IDS = ['SY-BSP-021226-01', 'SY-BSP-021226-02', 'SY-BSP-021226-03'];
const spritzen = (strainId, ml, notes, created) =>
  IDS.map((id) => ({ id, type: 'SY', strainId, status: 'active', created, notes, ml }));

describe('db: eine Kultur-Kennung, die es schon gibt', () => {
  let t, strain;
  before(() => {
    t = frischeDb();
    strain = Number(db.createMushroomStrain(t.d, { name: 'Beispielpilz', kuerzel: 'BSP' }));
  });
  after(() => t.weg());

  const zeilen = () => t.d.prepare('SELECT id, notes, ml, status, created FROM cultures ORDER BY id').all();

  it('ein zweites Telefon mit denselben Kennungen überschreibt nichts', () => {
    const a = db.insertCultures(t.d, spritzen(strain, 10, 'Telefon A', '2026-12-02T09:00:00.000Z'));
    assert.equal(a.replay, undefined);
    t.d.prepare("UPDATE cultures SET status='used' WHERE id=?").run(IDS[0]);
    const vorher = zeilen();

    let fehler = null;
    try {
      db.insertCultures(t.d, spritzen(strain, 50, 'Telefon B', '2026-12-02T09:00:05.000Z'));
    } catch (e) {
      fehler = e;
    }
    assert.ok(fehler, 'die zweite Anfrage wird abgewiesen');
    assert.equal(fehler.code, 'ID_TAKEN');
    assert.deepEqual(fehler.taken, IDS);
    assert.ok(db.isSafeError(fehler.message), 'die Meldung darf ans Telefon: ' + fehler.message);
    assert.deepEqual(zeilen(), vorher, 'Größe, Notiz, Datum und "verbraucht" bleiben, wie Telefon A sie hat');
  });

  it('dieselbe Anfrage noch einmal ändert nichts und bekommt dieselben Barcodes', () => {
    const ids = ['PD-BSP-021226-01', 'PD-BSP-021226-02'];
    const anfrage = ids.map((id) => ({
      id,
      type: 'PD',
      strainId: strain,
      status: 'active',
      created: '2026-12-02T10:15:42.123Z',
      notes: ''
    }));
    const erst = db.insertCultures(t.d, anfrage);
    const stand = db.getDataVersion(t.d);
    const nochmal = db.insertCultures(t.d, anfrage);
    assert.equal(nochmal.replay, true);
    assert.deepEqual(nochmal.cultureBarcodes, erst.cultureBarcodes);
    assert.equal(db.getDataVersion(t.d), stand, 'nichts geschrieben');
  });

  it('eine verbrauchte Kultur kommt durch eine Wiederholung nicht zurück in den Bestand', () => {
    const c = {
      id: 'LC-BSP-021226-01',
      type: 'LC',
      strainId: strain,
      status: 'active',
      created: '2026-12-02T11:00:00.000Z',
      notes: ''
    };
    db.insertCultures(t.d, [c]);
    t.d.prepare("UPDATE cultures SET status='used' WHERE id=?").run(c.id);
    assert.throws(
      () => db.insertCultures(t.d, [c]),
      (e) => e.code === 'ID_TAKEN'
    );
    assert.equal(db.getCultureById(t.d, c.id).status, 'used');
  });

  it('neue und vergebene Kennungen in einer Anfrage: es wird keine angelegt', () => {
    const neu = { id: 'MC-BSP-021226-09', type: 'MC', strainId: strain, created: '2026-12-02T12:00:00.000Z' };
    const alt = { id: IDS[1], type: 'SY', strainId: strain, created: '2026-12-02T12:00:00.000Z', ml: 20 };
    assert.throws(
      () => db.insertCultures(t.d, [neu, alt]),
      (e) => e.code === 'ID_TAKEN' && e.taken.join() === IDS[1]
    );
    assert.equal(db.getCultureById(t.d, neu.id), null);
  });

  it('dieselbe Kennung zweimal in einer Anfrage wird abgewiesen statt überschrieben', () => {
    const c = { id: 'MC-BSP-021226-10', type: 'MC', strainId: strain, created: '2026-12-02T12:30:00.000Z' };
    assert.throws(() => db.insertCultures(t.d, [c, Object.assign({}, c, { notes: 'zweite' })]), {
      code: 'ID_TAKEN'
    });
    assert.equal(db.getCultureById(t.d, c.id), null);
  });
});

describe('db: eine Beutel-Kennung, die es schon gibt', () => {
  let t;
  before(() => {
    t = frischeDb();
    db.setInventoryAbsolute(t.d, 'hardwood', 500, 'count', 'Inventur', null);
    db.setInventoryAbsolute(t.d, 'wheatbran', 200, 'count', 'Inventur', null);
    const charge = (batchId, bags) => ({
      batchId,
      species: 'Beispielpilz',
      qty: bags.length,
      days: 14,
      bagKg: 3,
      batchType: 'block',
      substrate: { hardwood: 80, wheatbran: 20, rh: 0, gypsum: false },
      created: '2026-12-01T10:00:00.000Z',
      due: '2026-12-15T10:00:00.000Z',
      bags
    });
    db.insertBatch(t.d, charge('T-0001', ['T-0001-01', 'T-0001-02']));
    db.insertBatch(t.d, charge('T-0002', ['T-0002-01']));
  });
  after(() => t.weg());

  const beutel = (id) =>
    t.d
      .prepare('SELECT bag_id, bag_kg FROM bags WHERE batch_id=? ORDER BY bag_id')
      .all(id)
      .map((r) => r.bag_id + ':' + r.bag_kg);
  const menge = (id) => t.d.prepare('SELECT qty FROM batches WHERE batch_id=?').get(id).qty;
  const holz = () => t.d.prepare('SELECT stock_hardwood AS v FROM inventory WHERE id=1').get().v;

  it('ein zweites Telefon mit anderer Beutelgröße bekommt 409, nichts wird gebucht', () => {
    const a = db.addBagsToBatch(t.d, 'T-0001', ['T-0001-03', 'T-0001-04'], 4, null, null);
    assert.equal(a.replay, undefined);
    const vorher = { beutel: beutel('T-0001'), menge: menge('T-0001'), holz: holz() };
    assert.throws(
      () => db.addBagsToBatch(t.d, 'T-0001', ['T-0001-03', 'T-0001-04'], 4, 5, null),
      (e) => e.code === 'ID_TAKEN' && e.taken.join() === 'T-0001-03,T-0001-04' && db.isSafeError(e.message)
    );
    assert.deepEqual({ beutel: beutel('T-0001'), menge: menge('T-0001'), holz: holz() }, vorher);
  });

  it('ein Teil schon vergeben: auch der freie Beutel wird nicht angelegt', () => {
    const vorher = { beutel: beutel('T-0001'), menge: menge('T-0001'), holz: holz() };
    assert.throws(
      () => db.addBagsToBatch(t.d, 'T-0001', ['T-0001-04', 'T-0001-05'], 5, null, null),
      (e) => e.code === 'ID_TAKEN' && e.taken.join() === 'T-0001-04'
    );
    assert.deepEqual({ beutel: beutel('T-0001'), menge: menge('T-0001'), holz: holz() }, vorher);
  });

  it('eine Kennung, die eine andere Charge trägt, wird abgewiesen statt fremd beschriftet', () => {
    const vorher = beutel('T-0002');
    assert.throws(
      () => db.addBagsToBatch(t.d, 'T-0002', ['T-0001-01'], 2, null, null),
      (e) => e.code === 'ID_TAKEN' && e.taken.join() === 'T-0001-01'
    );
    assert.deepEqual(beutel('T-0002'), vorher);
    assert.equal(menge('T-0002'), 1);
  });

  it('dieselbe Anfrage noch einmal: dieselben Barcodes, replay, nichts gebucht', () => {
    const erst = db.addBagsToBatch(t.d, 'T-0002', ['T-0002-02'], 2, null, null);
    const vorher = { beutel: beutel('T-0002'), holz: holz(), stand: db.getDataVersion(t.d) };
    // Inzwischen kam ein dritter Beutel dazu; die alte Anzahl darf ihn nicht wegzählen.
    db.addBagsToBatch(t.d, 'T-0002', ['T-0002-03'], 3, null, null);
    const nochmal = db.addBagsToBatch(t.d, 'T-0002', ['T-0002-02'], 2, null, null);
    assert.equal(nochmal.replay, true);
    assert.deepEqual(nochmal.bagBarcodes, erst.bagBarcodes);
    assert.equal(menge('T-0002'), 3, 'die Anzahl der Wiederholung wird nicht geschrieben');
    assert.ok(holz() < vorher.holz, 'nur der dritte Beutel hat Holz gekostet');
    const nachDritten = holz();
    db.addBagsToBatch(t.d, 'T-0002', ['T-0002-02'], 2, null, null);
    assert.equal(holz(), nachDritten);
  });
});

describe('Routen: 409 mit den Kennungen', () => {
  describe('POST /api/cultures', () => {
    const ABSCHNITT = {
      name: 'kulturrouten',
      von: '// -- Cultures --',
      bis: 'const cultureRenameMatch',
      helfer: ['jsonOk', 'jsonErr', 'safeErr', 'validateRequired', 'validateEnum', 'validateDate'],
      literale: ['CULTURE_TYPES', 'CULTURE_STATUSES']
    };
    let r, strain;
    before(() => {
      r = routen(ABSCHNITT, { benutzer: [{ id: 1, username: 'erika' }] });
      strain = Number(r.db.createMushroomStrain(r.database, { name: 'Beispielpilz', kuerzel: 'BSP' }));
    });
    after(() => r.schliessen());

    it('die zweite Anfrage mit denselben Kennungen bekommt 409 und die Kennungen', async () => {
      const a = await r.anfrage('POST', '/api/cultures', {
        cultures: spritzen(strain, 10, 'A', '2026-12-02T09:00:00.000Z')
      });
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.equal(a.json.replay, undefined);
      const b = await r.anfrage('POST', '/api/cultures', {
        cultures: spritzen(strain, 50, 'B', '2026-12-02T09:00:05.000Z')
      });
      assert.equal(b.status, 409);
      assert.deepEqual(b.json, { error: 'id_taken', taken: IDS });
    });

    it('dieselbe Anfrage noch einmal: 200, dieselben Barcodes, replay', async () => {
      const body = {
        cultures: [{ id: 'PD-BSP-021226-01', type: 'PD', strainId: strain, created: '2026-12-02T10:00:00.000Z' }]
      };
      const a = await r.anfrage('POST', '/api/cultures', body);
      const b = await r.anfrage('POST', '/api/cultures', body);
      assert.equal(b.status, 200);
      assert.equal(b.json.replay, true);
      assert.deepEqual(b.json.cultureBarcodes, a.json.cultureBarcodes);
    });
  });

  describe('PATCH /api/batches/:id/bags', () => {
    const ABSCHNITT = {
      name: 'beutelrouten',
      von: 'const batchMatch = req.url.match(',
      bis: 'const batchIdMatch = req.url.match(',
      helfer: ['jsonOk', 'jsonErr', 'safeErr', 'validateBagId', 'validateBagKg', 'validateBagList'],
      konstanten: ['ID_CHARSET_RE']
    };
    let r;
    before(() => {
      r = routen(ABSCHNITT, { benutzer: [{ id: 1, username: 'max' }] });
      r.db.insertBatch(r.database, {
        batchId: 'T-0003',
        species: 'Beispielpilz',
        qty: 1,
        days: 14,
        bagKg: 3,
        batchType: 'block',
        substrate: {},
        created: '2026-12-01T10:00:00.000Z',
        due: '2026-12-15T10:00:00.000Z',
        bags: ['T-0003-01']
      });
    });
    after(() => r.schliessen());

    it('Beutel, die ein anderes Telefon gerade angelegt hat: 409 und welche', async () => {
      const a = await r.anfrage('PATCH', '/api/batches/T-0003/bags', { add: ['T-0003-02'], newQty: 2 });
      assert.equal(a.status, 200, JSON.stringify(a.json));
      const b = await r.anfrage('PATCH', '/api/batches/T-0003/bags', {
        add: ['T-0003-02', 'T-0003-03'],
        newQty: 3
      });
      assert.equal(b.status, 409);
      assert.deepEqual(b.json, { error: 'id_taken', taken: ['T-0003-02'] });
    });

    it('dieselbe Anfrage noch einmal: 200 mit replay', async () => {
      const b = await r.anfrage('PATCH', '/api/batches/T-0003/bags', { add: ['T-0003-02'], newQty: 2 });
      assert.equal(b.status, 200);
      assert.equal(b.json.replay, true);
    });
  });
});

// ── Die App ─────────────────────────────────────────────────────────────────
const APP = quelle();
const t = (k, p) => k + (p ? ' ' + JSON.stringify(p) : '');

// Die Erinnerung an Anlagen ohne klare Antwort, wie in app.js.
const UNKLAR =
  APP.match(/^const _anlagenUnklar = .*;$/m)[0] +
  '\n' +
  hebeFunktion('anlageEigenerReplay', APP) +
  '\n' +
  hebeFunktion('anlageUnklar', APP) +
  '\n';

// kulturenAnlegen() gegen Attrappen; `antwort` ist, was der Server sagt, oder
// eine Liste von Antworten, eine je Anlage.
function kulturen(antwort) {
  const mit = { toast: [], sync: 0, zu: 0, bodies: [] };
  const antworten = Array.isArray(antwort) ? antwort.slice() : null;
  const registry = new Map();
  const f = new Function(
    'apiPost',
    'toast',
    't',
    'syncNow',
    'cprClose',
    'renderLabLog',
    'fillCultureSelect',
    'barcodeRegistry',
    'barcodeByEntity',
    'abbrev',
    'todayStr',
    'SY_ML',
    'let cultures = [];\n' +
      UNKLAR +
      hebeFunktion('maxCultureSuffix', APP) +
      '\n' +
      hebeFunktion('kulturenAnlegen', APP) +
      '\nreturn { kulturenAnlegen, liste: () => cultures };'
  )(
    async (url, body) => {
      mit.bodies.push(JSON.parse(JSON.stringify(body)));
      return antworten ? antworten.shift() : antwort;
    },
    (m) => mit.toast.push(m),
    t,
    async () => {
      mit.sync++;
      return true;
    },
    () => mit.zu++,
    () => {},
    () => {},
    registry,
    new Map(),
    () => 'BSP',
    () => '021226',
    [10, 20, 50]
  );
  return Object.assign(f, { mit, registry });
}

// confirmAddBags() und printNewBags() gegen Attrappen. Die Antwort des Servers
// kommt erst, wenn der Test antworten() ruft: dazwischen kann er "drucken" tippen.
function beutelFenster(antwort, bags) {
  const mit = { fb: [], sync: 0, gedruckt: [], body: null };
  const knoten = new Map();
  const el = (id) => {
    if (!knoten.has(id))
      knoten.set(id, {
        style: {},
        value: id === 'ab-qty' ? '1' : '',
        textContent: '',
        innerHTML: '',
        disabled: false,
        classList: { add() {}, remove() {} }
      });
    return knoten.get(id);
  };
  let antworten;
  const batch = { batchId: 'T-0001', batchType: 'block', bagKg: 3, qty: bags.length, bags: bags.slice() };
  const f = new Function(
    'batches',
    'document',
    'apiPatch',
    'setFb',
    't',
    'syncNow',
    'esc',
    'fieldError',
    'parseDecimal',
    'renderBatches',
    'updateSD',
    'addBagsToLocation',
    'zoneDisplayName',
    'barcodeRegistry',
    'barcodeByEntity',
    'ensureBagBarcodes',
    'makeBagZPL',
    'sendToPrinter',
    'printedFb',
    "let addBagsBatchId = 'T-0001';\nlet _lastNewBags = [];\nlet _abZone = null;\nlet _abSaved = null;\n" +
      UNKLAR +
      hebeFunktion('confirmAddBags', APP) +
      '\n' +
      hebeFunktion('printNewBags', APP) +
      '\nreturn { confirmAddBags, printNewBags };'
  )(
    [batch],
    { getElementById: el, createElement: () => ({ click() {} }) },
    (url, body) => {
      mit.body = body;
      const jetzt = Array.isArray(antwort) ? antwort.shift() : antwort;
      return new Promise((r) => (antworten = () => r(jetzt)));
    },
    (art, m) => mit.fb.push(m),
    t,
    async () => {
      mit.sync++;
      return true;
    },
    (s) => String(s),
    () => {},
    Number,
    () => {},
    () => {},
    () => {},
    (z) => z,
    new Map(),
    new Map(),
    async () => {},
    (ids) => 'ZPL ' + ids.join(','),
    async (zpl) => {
      mit.gedruckt.push(zpl);
      return null;
    },
    () => {}
  );
  return Object.assign(f, { mit, batch, antworten: () => antworten() });
}

describe('App: eine vergebene Kennung druckt nichts', () => {
  const ms = { id: 3, name: 'Beispielpilz', kuerzel: 'BSP' };
  const wann = new Date('2026-12-02T09:00:00.000Z');

  for (const [fall, antwort] of [
    ['409 id_taken', { error: 'id_taken', taken: ['PD-BSP-021226-01'] }],
    [
      'replay (ein anderes Telefon mit genau demselben Inhalt)',
      { ok: true, replay: true, cultureBarcodes: { 'PD-BSP-021226-01': 100001 } }
    ]
  ]) {
    it('Kultur, ' + fall + ': nicht gespeichert, gesagt, Liste neu geladen', async () => {
      const h = kulturen(antwort);
      const { newC, saved } = h.kulturenAnlegen({ type: 'PD', ms, wann, qty: 1 });
      assert.deepEqual(
        newC.map((c) => c.id),
        ['PD-BSP-021226-01']
      );
      await assert.rejects(saved);
      assert.deepEqual(h.liste(), [], 'die Kultur steht nicht mehr in der Liste');
      assert.equal(h.registry.size, 0, 'kein Barcode, also kein Etikett');
      assert.equal(h.mit.sync, 1, 'der Stand wird gleich neu geholt');
      assert.equal(h.mit.zu, 1, 'das Etiketten-Fenster geht zu');
      assert.match(h.mit.toast[0], /^lab\.idTaken /);
      assert.match(h.mit.toast[0], /PD-BSP-021226-01/);
    });
  }

  it('Kultur, mehrere Posten (leise): der Grund steht in der Sammelmeldung', async () => {
    const h = kulturen({ error: 'id_taken', taken: ['PD-BSP-021226-01'] });
    const { saved } = h.kulturenAnlegen({ type: 'PD', ms, wann, qty: 1, leise: true });
    await assert.rejects(saved, /^Error: lab\.idTakenWhy/);
    assert.equal(h.mit.toast.length, 0, 'meldeSpeicherFehler sagt es, einmal für alle Posten');
    assert.equal(h.mit.sync, 1);
  });

  for (const [fall, antwort] of [
    ['409 id_taken', { error: 'id_taken', taken: ['T-0001-03'] }],
    ['replay', { ok: true, replay: true, bagBarcodes: { 'T-0001-03': 100002 } }]
  ]) {
    it('Beutel, ' + fall + ': "Drucken" vor der Antwort druckt nichts', async () => {
      const h = beutelFenster(antwort, ['T-0001-01', 'T-0001-02']);
      h.confirmAddBags();
      assert.deepEqual(h.mit.body.add, ['T-0001-03']);
      const druck = h.printNewBags();
      h.antworten();
      await druck;
      assert.deepEqual(h.mit.gedruckt, []);
      assert.deepEqual(h.batch.bags, ['T-0001-01', 'T-0001-02'], 'zurückgenommen');
      assert.equal(h.mit.sync, 1);
      assert.match(h.mit.fb[0], /^addBags\.idsTaken /);
    });
  }

  it('Beutel, gespeichert: gedruckt wird, sobald der Server es hat', async () => {
    const h = beutelFenster({ ok: true, bagBarcodes: { 'T-0001-03': 100003 } }, ['T-0001-01', 'T-0001-02']);
    h.confirmAddBags();
    const druck = h.printNewBags();
    h.antworten();
    await druck;
    assert.deepEqual(h.mit.gedruckt, ['ZPL T-0001-03']);
    assert.equal(h.mit.sync, 0);
  });

  // Die Antwort auf die erste Anlage ging unterwegs verloren (Netzwechsel,
  // Server neu gestartet), die Beutel waren aber gespeichert. Wer noch einmal
  // tippt, schickt dieselben Kennungen, und der Server sagt replay. Das hieß
  // hier "ein anderes Telefon": kein Etikett, kein Platz, und wer es ein
  // drittes Mal versuchte, legte die Beutel doppelt an.
  it('Beutel, replay nach einer eigenen Anlage ohne Antwort: gespeichert und gedruckt', async () => {
    const h = beutelFenster(
      [
        { error: 'Failed to fetch', unklar: true },
        { ok: true, replay: true, bagBarcodes: { 'T-0001-03': 100004 } }
      ],
      ['T-0001-01', 'T-0001-02']
    );
    h.confirmAddBags();
    h.antworten();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.batch.bags, ['T-0001-01', 'T-0001-02'], 'nach dem Fehler zurückgenommen');
    h.confirmAddBags();
    assert.deepEqual(h.mit.body.add, ['T-0001-03'], 'dieselbe Kennung noch einmal');
    const druck = h.printNewBags();
    h.antworten();
    await druck;
    assert.deepEqual(h.mit.gedruckt, ['ZPL T-0001-03']);
    assert.deepEqual(h.batch.bags, ['T-0001-01', 'T-0001-02', 'T-0001-03']);
    assert.equal(h.mit.sync, 0);
  });

  it('Beutel, replay nach einer klaren Absage: weiter ein anderes Telefon', async () => {
    const h = beutelFenster(
      [{ error: 'batch not found' }, { ok: true, replay: true, bagBarcodes: { 'T-0001-03': 100004 } }],
      ['T-0001-01', 'T-0001-02']
    );
    h.confirmAddBags();
    h.antworten();
    await new Promise((r) => setImmediate(r));
    h.confirmAddBags();
    const druck = h.printNewBags();
    h.antworten();
    await druck;
    assert.deepEqual(h.mit.gedruckt, []);
    assert.match(h.mit.fb[1], /^addBags\.idsTaken /);
  });

  it('Kultur, replay nach einer eigenen Anlage ohne Antwort: gespeichert, mit dem Zeitpunkt der ersten', async () => {
    const ms3 = { id: 3, name: 'Beispielpilz', kuerzel: 'BSP' };
    const h = kulturen([
      { error: 'HTTP 502', unklar: true },
      { ok: true, replay: true, cultureBarcodes: { 'PD-BSP-021226-01': 100005 } }
    ]);
    const erst = h.kulturenAnlegen({ type: 'PD', ms: ms3, wann: new Date('2026-12-02T09:00:00.000Z'), qty: 1 });
    await assert.rejects(erst.saved);
    assert.deepEqual(h.liste(), []);
    // Ohne gewähltes Datum ist der Zeitpunkt "jetzt", also ein anderer.
    const zweit = h.kulturenAnlegen({ type: 'PD', ms: ms3, wann: new Date('2026-12-02T09:00:40.000Z'), qty: 1 });
    await zweit.saved;
    assert.equal(h.mit.bodies[1].cultures[0].id, 'PD-BSP-021226-01');
    assert.equal(
      h.mit.bodies[1].cultures[0].created,
      '2026-12-02T09:00:00.000Z',
      'derselbe Zeitpunkt wie beim ersten Mal'
    );
    assert.deepEqual(
      h.liste().map((c) => c.id),
      ['PD-BSP-021226-01']
    );
    assert.equal(h.registry.get(100005).id, 'PD-BSP-021226-01');
    assert.equal(h.mit.sync, 0);
  });

  it('die nächste Nummer ist die höchste plus eins, nicht die letzte in der Liste', () => {
    // Nach Text sortiert, wie der Server die Beutel liefert: "-100" steht vor "-11",
    // zuletzt kommt "-99". Daraus wurde "-100", den es schon gibt.
    const bags = Array.from({ length: 100 }, (_, i) => 'T-0001-' + String(i + 1).padStart(2, '0')).sort();
    assert.equal(bags[bags.length - 1], 'T-0001-99');
    const h = beutelFenster({ ok: true }, bags);
    h.confirmAddBags();
    assert.deepEqual(h.mit.body.add, ['T-0001-101']);
  });

  it('das Fenster merkt sich das Speichern, auf das printNewBags wartet', () => {
    assert.match(APP, /^let _abSaved = null;$/m);
  });

  for (const lang of ['de', 'en', 'pt']) {
    it(lang + ' hat die drei Meldungen', () => {
      const src = quelle(path.join('lang', lang + '.js'));
      for (const k of ['lab.idTaken', 'lab.idTakenWhy', 'addBags.idsTaken'])
        assert.match(src, new RegExp("'" + k + "':"));
    });
  }
});
