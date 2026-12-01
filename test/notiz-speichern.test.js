'use strict';
// Notiz und Aufgabenhaken: gespeichert ist erst, was der Server hat.
//
// apiPatch wirft nicht, es antwortet { error } (offline, Server weg, abgelehnt).
// saveNote schrieb den Text trotzdem in die Charge und schloss das Fenster: die
// Notiz sah gespeichert aus, und der nächste Abgleich holte den alten Text
// zurück. Was getippt war, war weg. toggleTask hakte die Aufgabe ab und ließ den
// Haken stehen, auch wenn der Server ihn nicht genommen hatte.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();

function notizLauf(antwort, schliessenVorher) {
  return new Function(
    'antwort',
    'schliessenVorher',
    `
    return (async () => {
      const fenster = { open: false };
      const textEl = { value: '', fehler: null };
      const els = {
        'm-note-text': textEl,
        'm-note-title': { textContent: '' },
        'm-note': { classList: { add: () => (fenster.open = true), remove: () => (fenster.open = false) } }
      };
      const document = { getElementById: (id) => els[id] };
      const setTimeout = () => {};
      const t = (k) => k;
      const patches = [];
      let gerendert = 0;
      const fehler = [];
      const batches = [{ batchId: 'TB-01', notes: 'alt' }];
      let noteId = null;
      let _noteSaving = false;
      const apiPatch = async (url, body) => { patches.push([url, body]); return antwort; };
      const renderBatches = () => gerendert++;
      const fieldError = (el, msg) => fehler.push([el, msg]);
      ${hebeFunktion('openNote', APP)}
      ${hebeFunktion('closeNote', APP)}
      ${hebeFunktion('saveNote', APP)}
      openNote('TB-01');
      textEl.value = '  neuer Text  ';
      const p = saveNote();
      if (schliessenVorher) closeNote();
      await p;
      return { b: batches[0], patches, gerendert, fehler, open: fenster.open, noteId, text: textEl.value };
    })();
    `
  )(antwort, schliessenVorher);
}

describe('saveNote', () => {
  it('schließt das Fenster erst, wenn der Server den Text hat', async () => {
    const r = await notizLauf({ ok: true });
    assert.deepEqual(r.patches, [['/api/batches/TB-01', { notes: 'neuer Text' }]]);
    assert.equal(r.b.notes, 'neuer Text');
    assert.equal(r.gerendert, 1);
    assert.equal(r.open, false);
    assert.deepEqual(r.fehler, []);
  });

  it('lässt bei einem Fehler das Fenster offen, den Text drin und sagt es', async () => {
    const r = await notizLauf({ error: 'offline' });
    assert.equal(r.open, true);
    assert.equal(r.noteId, 'TB-01');
    assert.equal(r.text, '  neuer Text  ');
    assert.equal(r.b.notes, 'alt', 'lokal bleibt, was der Server hat');
    assert.deepEqual(r.fehler, [['m-note-text', 'note.saveFailed']]);
  });

  it('holt das Fenster mit dem Text zurück, wenn es inzwischen zu war', async () => {
    const r = await notizLauf({ error: 'offline' }, true);
    assert.equal(r.open, true);
    assert.equal(r.noteId, 'TB-01');
    assert.equal(r.text, 'neuer Text');
    assert.equal(r.b.notes, 'alt');
    assert.equal(r.fehler.length, 1);
  });
});

function hakenLauf(antwort) {
  return new Function(
    'antwort',
    `
    return (async () => {
      const t = (k) => k;
      const toasts = [];
      const toast = (m, k) => toasts.push([m, k]);
      const pushes = [];
      const caldav = { enabled: true };
      const pushTaskCaldav = (task) => pushes.push(task.id);
      const renderCalendar = () => {};
      const updateTodoBadge = () => {};
      const manualTasks = [{ id: 7, done: false, caldavUid: 'u', caldavSynced: 'x' }];
      const apiPatch = async () => antwort;
      ${hebeFunktion('toggleTask', APP)}
      await toggleTask(7);
      return { task: manualTasks[0], toasts, pushes };
    })();
    `
  )(antwort);
}

describe('toggleTask', () => {
  it('hakt ab und schiebt zum Kalender, wenn der Server es nimmt', async () => {
    const r = await hakenLauf({ ok: true });
    assert.equal(r.task.done, true);
    assert.deepEqual(r.pushes, [7]);
    assert.deepEqual(r.toasts, []);
  });

  it('nimmt den Haken zurück und sagt es, wenn der Server ihn nicht nimmt', async () => {
    const r = await hakenLauf({ error: 'offline' });
    assert.equal(r.task.done, false);
    assert.equal(r.task.caldavSynced, 'x');
    assert.deepEqual(r.pushes, []);
    assert.deepEqual(r.toasts, [['tasks.toggleFailed', 'err']]);
  });
});
