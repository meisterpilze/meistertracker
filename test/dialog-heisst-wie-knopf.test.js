'use strict';
// Ein Dialog heißt wie der Knopf, der ihn öffnet.
//
// "Körnerbrut ansetzen" im Bedarf und in der Tagesliste, und die Kachel
// "Körnerbrut" auf der Startseite, öffneten einen Dialog mit dem Titel
// "Laborarbeit anlegen". Darin stand die Art schon auf Körnerbrut, aber oben
// stand etwas anderes, als man gerade gedrückt hatte, und man fragte sich, ob
// man richtig war.
//
// Geprüft am echten msQuickRender gegen Attrappen, in allen drei Sprachen: der
// Titel ist derselbe Text wie auf dem Knopf.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const SRC = quelle();

function woerterbuecher() {
  global.window = {};
  for (const s of ['de', 'en', 'pt']) {
    delete require.cache[require.resolve(path.join(ROOT, 'lang', s + '.js'))];
    require(path.join(ROOT, 'lang', s + '.js'));
  }
  return global.window.LANG;
}

// Ein Lauf von msQuickRender, ohne Sorte (der Dialog fragt sie dann zuerst
// ab). Zurück kommt der Titel.
function titel({ art, mehrere, intake, lang }) {
  const felder = {};
  const feld = (id) => (felder[id] = felder[id] || { id, value: '', textContent: '', style: {}, innerHTML: '' });
  feld('ms-q-labtype').value = art;
  const code = [
    hebeFunktion('t', SRC),
    hebeFunktion('msqMehrere', SRC),
    hebeFunktion('msqArten', SRC),
    hebeFunktion('_msqIsGrainspawn', SRC),
    hebeFunktion('_msqIsGrain', SRC),
    hebeFunktion('msQuickRender', SRC)
  ].join('\n');
  const leer = () => {};
  new Function(
    'document',
    'LANG',
    'currentLang',
    '_msQuickCtx',
    'msqArtenRender',
    'syMlKnoepfe',
    'stammRender',
    'anlageRender',
    'inocRender',
    'msQuickPreview',
    'msQuickFillCulture',
    '_msqDuebelStueck',
    code + '\nmsQuickRender();'
  )(
    { getElementById: feld },
    woerterbuecher(),
    lang || 'de',
    { mode: 'labor', ms: null, mehrere: !!mehrere, arten: mehrere || [], intake: intake || null, n: {} },
    leer,
    () => '',
    leer,
    leer,
    leer,
    leer,
    leer,
    () => 1
  );
  return felder['ms-q-title'].textContent;
}

describe('Der Titel des Laborarbeit-Dialogs', () => {
  it('heißt "Körnerbrut ansetzen", wenn die Art Körnerbrut ist', () => {
    assert.equal(titel({ art: 'KB' }), 'Körnerbrut ansetzen');
  });

  it('heißt weiter "Laborarbeit anlegen" für Petrischale, Flüssigkultur und Co.', () => {
    for (const art of ['PD', 'LC', 'MC', 'SY']) assert.equal(titel({ art }), 'Laborarbeit anlegen', art);
  });

  it('bleibt "Laborarbeit anlegen", wenn mehrere Arten auf einmal angelegt werden', () => {
    assert.equal(titel({ art: 'KB', mehrere: ['KB', 'PD'] }), 'Laborarbeit anlegen');
  });

  it('ist in jeder Sprache derselbe Text wie auf dem Knopf', () => {
    const L = woerterbuecher();
    for (const lang of ['de', 'en', 'pt']) {
      assert.equal(titel({ art: 'KB', lang }), L[lang]['todo.makeGrain'], lang);
    }
  });

  it('nimmt die Knöpfe beim Wort: Bedarf und Tagesliste tragen diesen Schlüssel', () => {
    // Fällt einer der Knöpfe auf einen anderen Text, stimmt der Titel nicht mehr.
    assert.match(hebeFunktion('_bdZeileHtml', SRC), /'todo\.makeGrain'/, 'der Bedarf-Knopf trägt einen anderen Text');
    assert.match(
      hebeKonstante('PLAN_BTNS', SRC),
      /'todo\.makeGrain'/,
      'der Knopf der Tagesliste trägt einen anderen Text'
    );
  });
});
