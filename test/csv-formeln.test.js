'use strict';
// Eine CSV-Datei, die Excel als Formeln liest.
//
// Der Export der Übersicht schrieb jede Zelle in Anführungszeichen, sonst wie
// sie kam. Sorten- und Artnamen sind freier Text: ein Name, der mit "=" beginnt,
// steht in der Datei als Formel, und Excel oder LibreOffice rechnen sie aus,
// wenn ein Admin den Export öffnet — ein =HYPERLINK(...) ist dann ein Link mit
// den Zahlen daneben im Gepäck.
//
// Jetzt läuft jede Zelle durch csvCell: Text, der mit =, +, -, @, Tabulator
// oder Wagenrücklauf beginnt, bekommt ein Hochkomma davor, und die
// Tabellenkalkulation zeigt ihn als Text. Zahlen bleiben Zahlen, auch negative.
//
// Die Namen hier sind ausgedacht.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const csvCell = new Function(hebeFunktion('csvCell', APP) + '\nreturn csvCell;')();

describe('csvCell', () => {
  it('setzt Text, der als Formel gelesen würde, mit einem Hochkomma davor', () => {
    for (const s of ['=1+2', '+49 170 0000000', '-Austernseitling', '@SUMME(A1)', '\t=1', '\r=1']) {
      assert.equal(csvCell(s), '"\'' + s + '"', JSON.stringify(s));
    }
  });

  it('lässt gewöhnlichen Text und Zahlen, wie sie sind, auch negative', () => {
    assert.equal(csvCell('Austernseitling'), '"Austernseitling"');
    assert.equal(csvCell('KW 49'), '"KW 49"');
    assert.equal(csvCell(-3.5), '"-3.5"');
    assert.equal(csvCell(0), '"0"');
    assert.equal(csvCell(12), '"12"');
  });

  it('verdoppelt Anführungszeichen und schreibt nichts als leere Zelle', () => {
    assert.equal(csvCell('=HYPERLINK("https://example.com")'), '"\'=HYPERLINK(""https://example.com"")"');
    assert.equal(csvCell(null), '""');
    assert.equal(csvCell(undefined), '""');
  });
});

describe('Export der Übersicht', () => {
  function exportiere(harvests) {
    return new Function(
      'harvests',
      `
      let ovPeriod = 'week';
      let kpiHistoryData = null;
      const batches = [];
      const inventory = { log: [] };
      let inhalt = null;
      class Blob {
        constructor(teile) {
          inhalt = teile.join('');
        }
      }
      const URL = { createObjectURL: () => 'blob:x' };
      const document = { createElement: () => ({ click() {} }) };
      ${['fmtDtShort', 'isoWeekNumber', 'localDateStr', 'csvCell', 'exportOverviewCSV'].map((n) => hebeFunktion(n, APP)).join('\n')}
      exportOverviewCSV();
      return inhalt;`
    )(harvests);
  }

  it('schreibt einen Artnamen, der mit "=" beginnt, als Text', () => {
    const jetzt = new Date().toISOString();
    const csv = exportiere([
      { time: jetzt, grams: 1500, species: '=HYPERLINK("https://example.com";"Ernte")' },
      { time: jetzt, grams: 500, species: 'Austernseitling' }
    ]);
    const zeilen = csv.replace(/^﻿/, '').split('\r\n');
    assert.ok(zeilen.includes('"\'=HYPERLINK(""https://example.com"";""Ernte"")";"1.5"'), zeilen.join('\n'));
    assert.ok(zeilen.includes('"Austernseitling";"0.5"'));
    assert.ok(
      zeilen.every((z) => !/^"[=+\-@]|;"[=+\-@]/.test(z)),
      'keine Zelle beginnt mit einem Formelzeichen'
    );
  });
});
