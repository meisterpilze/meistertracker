'use strict';
// "+ Laborarbeit anlegen" steht nur, wo etwas angelegt wird.
//
// Der Hauptknopf der Laborseite stand über allen fünf Ansichten, auch über
// Abstammung (ein Stammbaum zum Nachsehen) und Kontamination (eine Liste von
// Berichten). Dort ist er die falsche Antwort auf die Frage, was man hier tun
// kann.
//
// Geprüft am echten openStab gegen Attrappen: jede Ansicht, und der Weg zurück.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const SRC = quelle();
const HTML = quelle('index.html');

function oeffne(sub) {
  const knopf = { id: 'btn-lab-work', hidden: false };
  const klassen = () => ({ add() {}, remove() {}, contains: () => false });
  const doc = {
    getElementById: (id) => (id === 'btn-lab-work' ? knopf : { id, classList: klassen() }),
    querySelectorAll: () => []
  };
  const leer = () => {};
  const namen = [
    'zurueckMerk',
    'setPageTitle',
    'renderCultures',
    'lwUpdate',
    'renderLabLog',
    'fillLineageSelect',
    'renderContamReports',
    'stabLandable'
  ];
  new Function(
    'document',
    ...namen,
    [hebeKonstante('LAB_WORK_VIEWS', SRC), hebeFunktion('openStab', SRC)].join('\n') +
      '\nopenStab("lab", ' +
      JSON.stringify(sub) +
      ');'
  )(doc, ...namen.map(() => leer));
  return !knopf.hidden;
}

describe('"+ Laborarbeit anlegen" auf der Laborseite', () => {
  it('steht über Laborbestand, Körnerbrut und Kulturen', () => {
    for (const sub of ['stock', 'grain', 'cultures']) assert.equal(oeffne(sub), true, sub);
  });

  it('steht nicht über Abstammung und Kontamination', () => {
    for (const sub of ['lineage', 'contam']) assert.equal(oeffne(sub), false, sub);
  });

  it('kennt jede Ansicht der Laborseite', () => {
    // Kommt eine Ansicht dazu, muss jemand entscheiden, ob der Knopf darüber
    // gehört. Ohne diesen Test verschwände er dort still.
    const ansichten = [...HTML.matchAll(/id="st-lab-([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ansichten, ['stock', 'grain', 'cultures', 'lineage', 'contam']);
  });
});
