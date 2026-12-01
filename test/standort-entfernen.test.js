'use strict';
// Entfernen in der Standortansicht und Charge platzieren: über den Scan-Weg.
//
// locRemoveSelected und confirmBatchAdd riefen apiPost('/api/scan-log') selbst
// und sahen nur auf r.ids. Ein Fehler blieb stumm, die Beutel standen auf dem
// Telefon als entfernt oder platziert da, bis der nächste Abgleich sie
// zurückholte. Offline fehlte die Markierung _queued, und Rückgängig meldete
// für jeden Eintrag ohne _serverId einen Fehlschlag, obwohl das Entfernen
// später doch beim Server ankam. Jetzt gehen beide über postScanEntries, und
// locUndo nimmt den allgemeinen Weg: aus der Warteschlange holen, oder löschen,
// sobald die Kennung da ist.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();

// antworten: eine Antwort je POST, der Reihe nach; ein Eintrag 'warten' hält
// den POST offen, bis der Test ihn mit lauf.loese(antwort) beantwortet.
function umgebung(antworten) {
  return new Function(
    'antworten',
    `
    const posts = [];
    const deletes = [];
    const fb = [];
    const locFb = [];
    const swNachrichten = [];
    let offen = null;
    const t = (k, p) => k + (p ? JSON.stringify(p) : '');
    const setFb = (k, m) => fb.push([k, m]);
    const setLocFb = (m) => locFb.push(m);
    const toast = () => {};
    const fieldError = (el, m) => fb.push(['field', el, m]);
    const askConfirm = async () => true;
    const updateSD = () => {};
    const renderBatches = () => {};
    const renderZones = () => {};
    const refresh = () => {};
    const syncNow = () => {};
    const closeBatchAdd = () => {};
    const modeRunUntally = () => {};
    const handleZoneMismatch = () => false;
    const setTimeout = (fn) => fn();
    const navigator = { serviceWorker: { controller: { postMessage: (m) => swNachrichten.push(m) } } };
    let uuid = 0;
    const newScanUuid = () => 'uuid-' + ++uuid;
    const currentUser = { username: 'erika' };
    const batches = [{ batchId: 'TB-01', species: 'Testart', strain: null, bags: ['TB-01-01', 'TB-01-02'] }];
    const scanLog = [];
    const movements = [];
    const sessionEntries = [];
    let sessionStartTime = null;
    let _scanTempIdCounter = 0;
    const scan = { count: 0 };
    let lastLocUndoEntries = [];
    const selectedLocBags = new Map();
    const els = { 'ba-batch': { value: 'TB-01' }, 'ba-loc': { value: 'R1' } };
    const document = { getElementById: (id) => els[id] };
    let n = 0;
    const apiPost = (url, body) => {
      posts.push([url, body]);
      const a = antworten[n++];
      if (a === 'warten') return new Promise((res) => (offen = res));
      return Promise.resolve(a);
    };
    const apiDelete = (url) => {
      deletes.push(url);
      return Promise.resolve({ ok: true });
    };
    ${hebeFunktion('setEntryServerId', APP)}
    ${hebeFunktion('dropQueuedScanEntry', APP)}
    ${hebeFunktion('postScanEntries', APP)}
    ${hebeFunktion('locRemoveSelected', APP)}
    ${hebeFunktion('locUndo', APP)}
    ${hebeFunktion('confirmBatchAdd', APP)}
    const ruhe = () => new Promise((r) => globalThis.setTimeout(r, 0));
    return {
      posts, deletes, fb, locFb, swNachrichten, scanLog, movements, sessionEntries,
      waehle() {
        selectedLocBags.set('TB-01-01', { batchId: 'TB-01', loc: 'R1' });
        selectedLocBags.set('TB-01-02', { batchId: 'TB-01', loc: 'R1' });
      },
      entfernen: async () => { await locRemoveSelected(); await ruhe(); await ruhe(); },
      rueckgaengig: async () => { locUndo(); await ruhe(); await ruhe(); },
      platzieren: async () => { confirmBatchAdd(); await ruhe(); await ruhe(); },
      loese: async (a) => { offen(a); await ruhe(); await ruhe(); }
    };
    `
  )(antworten);
}

describe('Entfernen in der Standortansicht', () => {
  it('nimmt das Entfernen zurück und sagt es, wenn der Server es nicht nimmt', async () => {
    const u = umgebung([{ error: 'Serverfehler' }, { error: 'Serverfehler' }]);
    u.waehle();
    await u.entfernen();
    assert.equal(u.posts.length, 2, 'einmal wiederholt');
    assert.equal(u.scanLog.length, 0, 'die Beutel stehen wieder, wo sie standen');
    assert.equal(u.movements.length, 0);
    assert.ok(u.fb.some(([k, m]) => k === 'err' && m.startsWith('scanFb.notSaved')));
  });

  it('holt einen offline wartenden Eintrag beim Rückgängig aus der Warteschlange', async () => {
    const u = umgebung([{ ok: true, queued: true }]);
    u.waehle();
    await u.entfernen();
    assert.equal(u.scanLog.length, 2);
    await u.rueckgaengig();
    assert.equal(u.scanLog.length, 0);
    assert.deepEqual(
      u.swNachrichten.map((m) => [m.type, m.clientUuid]),
      [
        ['drop-queued-scan', 'uuid-1'],
        ['drop-queued-scan', 'uuid-2']
      ]
    );
    assert.deepEqual(u.fb.at(-1), ['ok', 'scanFb.undoOk']);
  });

  it('löscht einen noch unterwegs befindlichen Eintrag, sobald seine Kennung da ist', async () => {
    const u = umgebung(['warten']);
    u.waehle();
    await u.entfernen();
    await u.rueckgaengig();
    assert.deepEqual(u.fb.at(-1), ['ok', 'scanFb.undoOk']);
    assert.deepEqual(u.deletes, []);
    await u.loese({ ok: true, ids: [41, 42] });
    assert.deepEqual(u.deletes, ['/api/scan-log/41', '/api/scan-log/42']);
  });
});

describe('Charge platzieren', () => {
  it('nimmt das Platzieren zurück und sagt es, wenn der Server es nicht nimmt', async () => {
    const u = umgebung([{ error: 'Serverfehler' }, { error: 'Serverfehler' }]);
    await u.platzieren();
    assert.equal(u.posts.length, 2);
    assert.equal(u.scanLog.length, 0);
    assert.equal(u.sessionEntries.length, 0);
    assert.ok(u.fb.some(([k, m]) => k === 'err' && m.startsWith('scanFb.notSaved')));
  });
});
