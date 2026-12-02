'use strict';
// Fehlende Körnerbrut heißt überall gleich.
//
// Dieselbe Lücke stand an vier Stellen in vier Wortlauten: die Kachel
// Körnerbrut sagte "5 Sorten ohne Körner" und darunter "3 überfällig, 2 fällig",
// "Was ansteht" sagte "Körnerbrut 5, 3 überfällig", der Bedarf und die
// Chargenseite sagten "Jetzt ansetzen" und "Körner fehlen". Gemeint waren
// überall dieselben zwei Fälle: 'now' (keine Körnerbrut, nichts in der
// Inkubation) zählt die Kachel als überfällig, 'nospawn' (Inkubation läuft,
// aber keine Körnerbrut für danach) als fällig (wkTileDue).
//
// Jetzt tragen alle vier Stellen das Wort der Kachel und die Worte der
// Fälligkeit, in jeder Sprache.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle();

function sprache(l) {
  global.window = {};
  delete require.cache[require.resolve(path.join(ROOT, 'lang', l + '.js'))];
  require(path.join(ROOT, 'lang', l + '.js'));
  return global.window.LANG[l];
}
// "{n} überfällig" → "überfällig". Der Wortstamm genügt: im Portugiesischen
// richtet sich die Endung nach dem Wort davor (atrasadas, atrasado).
const wort = (s) => s.replace('{n}', '').trim().toLowerCase();
const stamm = (s) => wort(s).slice(0, 6);

describe('Fehlende Körnerbrut', () => {
  for (const l of ['de', 'en', 'pt']) {
    it(l + ': nennt überall die Körnerbrut, wie die Kachel', () => {
      const L = sprache(l);
      const name = L['work.grain'].toLowerCase();
      for (const k of ['batch.supply.now', 'batch.supply.nospawn', 'work.atGrain.one', 'work.atGrain.other'])
        assert.ok(L[k].toLowerCase().includes(name), `${k}: "${L[k]}" sagt nicht "${L['work.grain']}"`);
    });

    it(l + ': sagt überfällig und fällig mit den Worten der Kachel', () => {
      const L = sprache(l);
      assert.ok(wort(L['batch.supply.now']).includes(stamm(L['work.grp.late.other'])), L['batch.supply.now']);
      assert.ok(wort(L['batch.supply.nospawn']).includes(wort(L['work.dueN.other'])), L['batch.supply.nospawn']);
    });
  }

  it('zählt auf der Kachel "now" als überfällig, so wie die Worte es sagen', () => {
    // Bricht diese Zuordnung, stimmen die Worte oben nicht mehr.
    assert.match(SRC, /overdue: s\.supply === 'now'/);
    assert.match(hebeFunktion('wkTileDue', SRC), /it\.overdue \? 1 : 0/);
  });
});
