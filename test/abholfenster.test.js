'use strict';
// Abholfenster stehen auf der Seite Abholungen.
//
// Ein Abholfenster ist ein Termin der Kategorie pickup, und der Ernte-Feed
// bietet die kommenden an. Angelegt wurden sie nur im Kalender; seit der
// ausgeblendet ist (AUSGEBLENDET), gab es keinen Weg mehr dorthin. Jetzt steht
// über den Abholungen eine Karte: die kommenden Fenster, ein Tipp öffnet den
// Termin, und "+ Abholfenster" legt einen an, im selben Dialog wie im Kalender.
// Text und gehobene Funktionen, kein Browser.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');

function seite(id) {
  const von = HTML.indexOf('<div class="page" id="p-' + id + '"');
  assert.ok(von >= 0, 'no page p-' + id);
  const bis = HTML.indexOf('<div class="page" id="p-', von + 1);
  return HTML.slice(von, bis < 0 ? undefined : bis);
}

// renderPickupWindows gegen ein ausgedachtes Heute und ausgedachte Termine.
function liste(calendarEvents, pickupLocations = []) {
  const box = { innerHTML: '' };
  new Function(
    'document',
    'calendarEvents',
    'pickupLocations',
    `const t = (k) => k;
     const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
     const localDateStr = () => '2026-12-10';
     ${hebeFunktion('renderPickupWindows', APP)}
     renderPickupWindows();`
  )({ getElementById: (id) => (id === 'pickupwin-list' ? box : null) }, calendarEvents, pickupLocations);
  return box.innerHTML;
}
const fenster = (id, startDate, extra = {}) => ({
  id,
  title: 'Abholung',
  category: 'pickup',
  startDate,
  startTime: '10:00',
  endTime: '12:00',
  ...extra
});

describe('Abholfenster: die Liste', () => {
  it('zeigt die kommenden Fenster, das früheste zuerst, und keine anderen Termine', () => {
    const html = liste(
      [
        fenster('b', '2026-12-13'),
        fenster('a', '2026-12-12', { locationId: 1 }),
        fenster('alt', '2026-12-01'),
        { ...fenster('x', '2026-12-12'), category: 'meeting' }
      ],
      [{ id: 1, name: 'Musterweg' }]
    );
    const ids = [...html.matchAll(/data-pickupwin="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids, ['a', 'b']);
    assert.match(html, /12\.12\. 10:00–12:00 · Abholung · Musterweg/);
  });

  it('eine Serie steht, solange sie läuft, mit ihrer Wiederholung', () => {
    const html = liste([
      fenster('serie', '2026-11-01', { recurrence: 'weekly' }),
      fenster('vorbei', '2026-11-01', { recurrence: 'weekly', recurrenceUntil: '2026-12-01' })
    ]);
    assert.match(html, /data-pickupwin="serie"/);
    assert.match(html, /calEntry\.rec\.weekly/);
    assert.doesNotMatch(html, /data-pickupwin="vorbei"/);
  });

  it('ohne Fenster sagt sie es, statt leer zu stehen', () => {
    assert.match(liste([]), /pickupWin\.none/);
  });
});

describe('Abholfenster: wo und wie', () => {
  it('die Karte steht auf Abholungen, über der Liste der Abholungen', () => {
    const s = seite('pickups');
    const karte = s.indexOf('id="pickupwin-card"');
    assert.ok(karte >= 0, 'no card on Abholungen');
    assert.ok(karte < s.indexOf('id="t-pickups"'));
    assert.match(s, /<button type="button" class="btn btn-sm" id="pickupwin-add"/, 'a small button, not full width');
  });

  it('der Knopf legt ein Abholfenster an, ein Tipp auf eine Zeile öffnet den Termin', () => {
    assert.match(APP, /fensterNeu\.addEventListener\('click', \(\) => openEntryModal\('pickup', null, '10:00'\)\)/);
    assert.match(APP, /if \(ev\) openEntryModal\('event', null, null, ev\);/);
  });

  it('nach dem Speichern oder Löschen im Dialog steht die Liste neu', () => {
    // saveEntry und deleteEntry rufen renderCalendar(); die Liste muss davor
    // stehen, denn bei ausgeblendetem Kalender kehrt es gleich zurück.
    const rc = hebeFunktion('renderCalendar', APP);
    assert.ok(rc.indexOf('renderPickupWindows();') < rc.indexOf('if (!title) return;'));
  });

  it('jede Sprache hat die Texte', () => {
    for (const lang of ['de', 'en', 'pt']) {
      const src = quelle('lang/' + lang + '.js');
      for (const k of ['pickupWin.title', 'pickupWin.add', 'pickupWin.desc', 'pickupWin.none'])
        assert.match(src, new RegExp("'" + k.replace('.', '\\.') + "': '"), lang + ' ' + k);
    }
  });
});
