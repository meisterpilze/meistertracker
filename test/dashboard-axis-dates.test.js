'use strict';
// Dates on the Zahlen chart's axis follow the interface language.
//
// The old dashboard axes had the weekdays written into the code in German
// ("Mo", "Di") and the months in English, so the English dashboard read
// "Mo 28.09" and the German year chart read "May", "Oct". The labels come from
// Intl in the user's locale. The one chart left on Zahlen (Blöcke, letzte 8
// Wochen) labels its Mondays with fmtDayMonth.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebe, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();

// LOCALE_MAP comes out of app.js rather than being restated here: it is what
// decides the output, and a copy would let exactly that change through.
function bauen(lang) {
  return new Function(
    [
      'let currentLang = ' + JSON.stringify(lang) + ';',
      hebe([[/^const LOCALE_MAP = .*$/m, 'LOCALE_MAP']], APP),
      hebeFunktion('loc', APP),
      hebeFunktion('fmtDayMonth', APP),
      'return { fmtDayMonth };'
    ].join('\n')
  )();
}

const TAG = new Date(2026, 9, 1);

describe('dates on the Zahlen axis', () => {
  it('English: British day/month', () => {
    assert.equal(bauen('en').fmtDayMonth(TAG), '01/10');
  });

  it('German: day.month, without the trailing full stop', () => {
    assert.equal(bauen('de').fmtDayMonth(TAG), '01.10');
  });

  it('Portuguese', () => {
    assert.equal(bauen('pt').fmtDayMonth(TAG), '01/10');
  });

  it('the chart labels its Mondays with this helper, and "today" in words', () => {
    const src = hebeFunktion('renderZahlen', APP);
    assert.match(src, /montage\.map\(\(d\) => fmtDayMonth\(d\)\)\.concat\(t\('zl\.today'\)\)/);
    assert.doesNotMatch(src, /'Mo', 'Di'|'Jan', 'Feb'|'KW '/);
  });
});
