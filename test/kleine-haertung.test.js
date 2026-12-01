'use strict';
// Zwei kleine Härtungen im Frontend.
//
// setLocFb schrieb die Meldung per innerHTML, und die Meldung trägt den Namen
// des Platzes, wohin verschoben wurde. Ein Name mit einem Tag darin lief als
// Markup der Seite.
//
// Ein gespeicherter Tag (YYYY-MM-DD) wurde mit new Date() gelesen, also als
// Mitternacht UTC. Westlich von Greenwich ist das der Abend davor: eine
// Aufgabe fällig am 1. stand im Wochenplan und in der Kalenderansicht am 30.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();

describe('setLocFb', () => {
  it('schreibt einen Platznamen als Text, nicht als Markup', () => {
    const el = new Function(
      `
      const el = { className: '', innerHTML: '', classList: { remove: () => {} } };
      const document = { getElementById: () => el };
      const t = (k) => k;
      let _toastTimer = null;
      const clearTimeout = () => {};
      const setTimeout = () => 0;
      ${hebeFunktion('esc', APP)}
      ${hebeFunktion('setLocFb', APP)}
      setLocFb('2 verschoben → <img src=x onerror=alert(1)>');
      return el;
      `
    )();
    assert.equal(el.innerHTML.includes('<img'), false);
    assert.ok(el.innerHTML.startsWith('2 verschoben → &lt;img src=x onerror=alert(1)&gt;'));
    assert.match(el.innerHTML, /<button [^>]*onclick="locUndo\(\)"[^>]*>dash\.undo<\/button>$/);
  });
});

describe('ein gespeicherter Tag ist der Tag hier', () => {
  it('liest YYYY-MM-DD als lokalen Tag, auch westlich von Greenwich', () => {
    const code = `
      process.env.TZ = 'America/New_York';
      ${hebeFunktion('dayFromYmd', APP)}
      const d = dayFromYmd('2026-12-01');
      const s = dayFromYmd('2026-12-01T15:00:00Z');
      console.log(JSON.stringify([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), s.toISOString()]));
    `;
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [2026, 12, 1, 0, '2026-12-01T15:00:00.000Z']);
  });

  it('wird dort benutzt, wo ein gespeicherter Tag gelesen wird', () => {
    assert.equal(/new Date\((?:mt\.dueDate|tk\.dueDate|occDate|ce\.endDate|ev\.date)\)/.test(APP), false);
    assert.match(hebeFunktion('buildWeekPlan', APP), /const due = dayFromYmd\(mt\.dueDate\);/);
  });
});
