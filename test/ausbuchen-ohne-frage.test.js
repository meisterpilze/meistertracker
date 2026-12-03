'use strict';
// Über der Zeit: die App bucht aus, ohne zu fragen.
//
// Vorher fragte ein Montags-Check auf der Startseite jede Woche "Noch da?" für
// jeden Beutel in Inkubation und Körnerbrut über seiner Zeit, und "Stimmt?" für
// alles, was die App im Fruchtzelt selbst ausgebucht hatte. Ohne Antwort war ein
// Beutel eine Woche nach dem Check weg, ein bis zwei Wochen nach seiner
// Höchstzeit. Die Liste wurde lang, niemand arbeitete sie ab, und ein langsamer
// Beutel, der zwei Wochen länger stand, war zu früh weg. Jetzt gibt es die Karte
// nicht mehr; in Inkubation und Körnerbrut bucht die App vier Wochen nach der
// Höchstzeit aus. Wer an einem Brett sieht, dass einer noch da ist, sagt es dort.
//
// Alle Daten hier sind ausgedacht; die Tage rechnen in Ortszeit, wie die App.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const HTML = quelle('index.html');
const SERVER = quelle('server.js');
const lokal = (...a) => new Date(...a).getTime();
const DAY = 86400000;
// Der erste Augenblick eines Montags (0 Uhr, oder 1 Uhr, wo die Uhr um
// Mitternacht springt).
const montagsAnfang = (ms) => new Date(ms).getDay() === 1 && new Date(ms - 1).getDay() === 0;

describe('Der Montag: Zeilen im Fruchtzelt und Was ansteht', () => {
  it('der nächste Montag um 0 Uhr Ortszeit, ein Montag um 0 Uhr ist er selbst', () => {
    assert.equal(db.brettCheckAb(lokal(2026, 2, 1, 11)), lokal(2026, 2, 2), 'Sonntag → Montag danach');
    assert.equal(db.brettCheckAb(lokal(2026, 2, 2)), lokal(2026, 2, 2), 'Montag 0 Uhr → derselbe');
    assert.equal(
      db.brettCheckAb(lokal(2026, 2, 2, 0, 0, 1)),
      lokal(2026, 2, 9),
      'Montag kurz nach 0 Uhr → der nächste'
    );
    assert.equal(db.brettCheckAb(lokal(2026, 2, 4, 15)), lokal(2026, 2, 9), 'Mittwoch → Montag danach');
  });

  it('in Kalendertagen: die Zeitumstellung verschiebt den Montag nicht', () => {
    // Ende März wird die Uhr vorgestellt; mit festen 24 Stunden läge der Montag
    // danach auf Montag 1 Uhr oder Sonntag 23 Uhr. Wo es 0 Uhr an einem Tag
    // nicht gibt, ist es der erste Augenblick des Montags — und eine Woche
    // später wieder dessen Anfang, nicht 1 Uhr.
    const montag = db.brettCheckAb(lokal(2026, 2, 28, 12));
    assert.ok(montagsAnfang(montag));
    assert.equal(new Date(montag).getDate(), 30);
    const danach = db.brettWocheSpaeter(montag);
    assert.ok(montagsAnfang(danach));
    assert.equal(new Date(danach).getDate(), 6);
  });

  it('der Anfang der Woche: am Montag derselbe, sonst der Montag davor', () => {
    assert.equal(db.brettWochenAnfang(lokal(2026, 2, 2)), lokal(2026, 2, 2));
    assert.equal(db.brettWochenAnfang(lokal(2026, 2, 2, 9)), lokal(2026, 2, 2));
    assert.equal(db.brettWochenAnfang(lokal(2026, 2, 8, 23)), lokal(2026, 2, 2));
  });

  it('ein anderer Wochentag geht auch, wenn der Check einmal woanders liegen soll', () => {
    assert.equal(db.brettCheckAb(lokal(2026, 2, 2, 9), 3), lokal(2026, 2, 4), 'Montag → Mittwoch');
  });
});

describe('Über der Zeit: der Server', () => {
  let d, p, sid;
  beforeEach(() => {
    p = path.join(os.tmpdir(), 'mt_ausbuchen_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
    d = db.openDb(p);
    sid = Number(db.createMushroomStrain(d, { name: 'Testpilz', kuerzel: 'TP', incMaxDays: 30, tentMaxDays: 20 }));
    d.prepare('UPDATE mushroom_strains SET limits_set = ?').run(new Date(lokal(2025, 10, 1)).toISOString());
  });
  afterEach(() => {
    d.close();
    for (const f of [p, p + '-wal', p + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);
  });
  // Eine Charge, gemacht am Tag `gemacht`, ihre Beutel ab `zeit` an `ort`.
  const charge = (id, n, gemacht) => {
    const bags = Array.from({ length: n }, (_, i) => ({ id: id + '-' + String(i + 1).padStart(2, '0'), bagKg: 3 }));
    db.insertBatch(
      d,
      {
        batchId: id,
        strainId: sid,
        qty: n,
        days: 10,
        substrate: {},
        bagKg: 3,
        batchType: 'block',
        notes: '',
        created: new Date(gemacht).toISOString(),
        due: new Date(gemacht + 10 * DAY).toISOString(),
        bags
      },
      null,
      null
    );
    return bags.map((b) => b.id);
  };
  const stelle = (bags, batch, ort, zeit, action = 'ADD') =>
    db.appendScanEntries(
      d,
      bags.map((bag) => ({ time: new Date(zeit).toISOString(), action, batch, bag, from: null, to: ort })),
      null
    );
  const frist = (bag) => db.brettFristen(d).find((f) => f.bag === bag);

  // Gemacht am 5.1., Höchstzeit 30 Tage: über der Zeit seit dem 4.2., ausgebucht
  // am 4.3., vier Wochen danach.
  const GEMACHT = lokal(2026, 0, 5);
  const GRENZE = GEMACHT + 30 * DAY;

  it('in der Inkubation: vier Wochen nach der Höchstzeit ausgebucht, still', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'INC_R1', GEMACHT);
    const f = frist(bags[0]);
    assert.deepEqual([f.limitAt, f.outAt], [GRENZE, GRENZE + 28 * DAY]);
    assert.equal('askAt' in f, false, 'kein Montag, an dem jemand gefragt wird');
    assert.equal(db.autoBookOuts(d, new Date(GRENZE + 14 * DAY)).length, 0, 'zwei Wochen drüber steht er noch');
    assert.equal(db.autoBookOuts(d, new Date(f.outAt)).length, 1);
    assert.deepEqual(db.listAutoBookouts(d), [], 'niemand wird danach gefragt');
  });

  it('auch ein später Lauf (Server aus) bucht still aus: es gibt keinen Check mehr, der die Zeile zeigt', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'INC_R1', GEMACHT);
    assert.equal(db.autoBookOuts(d, new Date(frist(bags[0]).outAt + 3 * DAY)).length, 1);
    assert.deepEqual(db.listAutoBookouts(d), []);
    assert.equal(d.prepare('SELECT resolved FROM auto_bookouts').get().resolved, 'silent');
  });

  it('ein Beutel, der wieder eingebucht wird, hat ab dann vier Wochen', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'INC_R1', GEMACHT);
    assert.equal(db.autoBookOuts(d, new Date(frist(bags[0]).outAt)).length, 1, 'erst ausgebucht');
    const wieder = lokal(2026, 2, 10, 9);
    stelle(bags, 'TP-050126-01', 'INC_R1', wieder);
    assert.equal(db.autoBookOuts(d, new Date(wieder + 5000)).length, 0, 'nicht gleich wieder');
    assert.equal(frist(bags[0]).outAt, wieder + 28 * DAY);
  });

  it('ein Umzug innerhalb der Inkubation (Raum → Fach) verschiebt das Ausbuchen nicht', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'INC_R1', GEMACHT);
    const vorher = frist(bags[0]).outAt;
    stelle(bags, 'TP-050126-01', 'INC_R1:1', lokal(2026, 1, 20), 'MOVE');
    assert.equal(frist(bags[0]).outAt, vorher);
  });

  it('die Zahlen des Fruchtzelts verschieben nichts; eine längere Zeit in der Inkubation schiebt mit', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'INC_R1', GEMACHT);
    const vorher = frist(bags[0]).outAt;
    db.updateMushroomStrain(d, sid, { tentMin: 3, tentMax: 9, tentMaxDays: 25 }, new Date(lokal(2026, 2, 2, 9)));
    assert.equal(frist(bags[0]).outAt, vorher);
    db.updateMushroomStrain(d, sid, { incMaxDays: 40 }, new Date(lokal(2026, 2, 2, 9, 5)));
    assert.equal(frist(bags[0]).outAt, GEMACHT + (40 + 28) * DAY);
  });

  it('im Fruchtzelt tragen die Zeilen den Montag danach und das Ende der Woche', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'TENT1', lokal(2026, 1, 1));
    db.autoBookOuts(d, new Date(lokal(2026, 2, 3, 14)));
    const [z] = db.listAutoBookouts(d);
    assert.equal(z.checkAt, lokal(2026, 2, 9));
    assert.equal(z.closeAt, lokal(2026, 2, 16));
  });

  it('ein Lauf, der nur Zeilen schließt, sagt es (geschlossen), und der Server gibt dann Bescheid', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'TENT1', lokal(2026, 1, 1));
    db.autoBookOuts(d, new Date(lokal(2026, 2, 3, 14)));
    const r = db.autoBookOuts(d, new Date(lokal(2026, 2, 16)));
    assert.deepEqual(r, []);
    assert.equal(r.geschlossen, 1);
    assert.match(SERVER, /const geschlossen = out\.geschlossen \|\| 0;\s*if \(!out\.length && !geschlossen\) return;/);
  });

  it('der Browser bekommt die Tage des Servers: Regeln mit der Nachfrist und je Beutel outAt', () => {
    const bags = charge('TP-050126-01', 1, GEMACHT);
    stelle(bags, 'TP-050126-01', 'INC_R1', GEMACHT);
    const alles = db.readAll(d);
    assert.deepEqual(alles.brettRules, { confirmDays: 14, checkDay: 1, graceDays: 28 });
    assert.deepEqual(alles.brettFragen, [{ bag: bags[0], outAt: frist(bags[0]).outAt }]);
  });
});

describe('Über der Zeit: der Browser nimmt den Tag des Servers', () => {
  function frist(vomServer, bestaetigt) {
    return new Function(
      'vomServer',
      'bestaetigt',
      `const brettRules = { confirmDays: 14, checkDay: 1, graceDays: 28 };
      const brettArt = () => ({ incMaxDays: 30, limitsSet: '2025-11-01T00:00:00.000Z' });
      const ZONE_BY_ID = { TESTRAUM: { id: 'TESTRAUM', role: 'incubation' } };
      const toZone = () => 'TESTRAUM';
      const stillThere = bestaetigt ? { 'TB-1-01': bestaetigt } : {};
      const brettFragen = new Map(vomServer ? [['TB-1-01', vomServer]] : []);
      ${['brettFristVon', 'brettFrist'].map((n) => hebeFunktion(n, APP)).join('\n')}
      return brettFrist({ bag: 'TB-1-01', strainId: 3, loc: 'TESTRAUM', type: 'block', made: '2026-01-05T09:00:00.000Z', since: '2026-01-05T09:00:00.000Z' });`
    )(vomServer, bestaetigt);
  }
  const GRENZE = Date.parse('2026-02-04T09:00:00.000Z');

  it('ohne den Server: vier Wochen nach der Höchstzeit', () => {
    const f = frist(null);
    assert.deepEqual([f.limitAt, f.outAt], [GRENZE, GRENZE + 28 * DAY]);
  });

  it('der Server weiß, dass der Beutel später hereinkam: sein Tag gilt', () => {
    const server = { outAt: Date.parse('2026-03-20T00:00:00.000Z') };
    assert.equal(frist(server).outAt, server.outAt);
  });

  it('nach einem "Noch da", das der Server noch nicht kennt, gilt die eigene Rechnung', () => {
    const noch = Date.parse('2026-03-02T09:00:00.000Z');
    const f = frist({ outAt: GRENZE + 28 * DAY }, new Date(noch).toISOString());
    assert.equal(f.limitAt, noch + 14 * DAY);
    assert.equal(f.outAt, noch + 42 * DAY);
  });

  it('am Brett steht bei Beuteln über der Zeit, wann sie rausgehen', () => {
    const zeilen = new Function(
      'zustand',
      `const brettGruppen = (l) => [{ batch: 'TB-1', b: {}, made: '2026-01-05T09:00:00.000Z', bags: l }];
      const brettZustand = () => zustand;
      const sorteName = () => 'Testpilz';
      const kgAufstellung = () => '';
      const spDot = () => '';
      const esc = (x) => String(x);
      const t = (k, p) => k + (p ? JSON.stringify(p) : '');
      const fmtDtShort = (d) => new Date(d).getDate() + '.' + (new Date(d).getMonth() + 1) + '.';
      ${hebeFunktion('_bb', APP)}
      ${hebeFunktion('_brettZeilenHtml', APP)}
      return _brettZeilenHtml([{ bag: 'TB-1-01' }], new Date());`
    );
    const ueber = zeilen({
      k: 'stale',
      txt: 'brett.stale',
      frist: { limitAt: lokal(2026, 1, 4), outAt: lokal(2026, 2, 4, 10) }
    });
    assert.match(ueber, /<small>brett\.made\{"d":"5\.1\."\} · zelt\.outOn\{"d":"4\.3\."\}<\/small>/);
    assert.match(ueber, /data-brett-noch="TB-1"/, '"Noch da" bleibt, für den, der sie vor sich hat');
    const imPlan = zeilen({
      k: 'ok',
      txt: 'brett.dueOn',
      frist: { limitAt: lokal(2026, 1, 4), outAt: lokal(2026, 2, 4) }
    });
    assert.doesNotMatch(imPlan, /zelt\.outOn/, 'nur über der Zeit');
  });

  it('"Als Nächstes ins Fruchtzelt" nimmt einen Block heraus, sobald er über der Zeit ist', () => {
    const plan = hebeFunktion('zeltPlan', APP);
    assert.match(plan, /if \(frist && now\.getTime\(\) >= frist\.limitAt\) continue;/);
    assert.doesNotMatch(plan, /askAt/);
  });
});

describe('Über der Zeit: die Startseite fragt nicht mehr', () => {
  it('es gibt keine Karte Montags-Check, und nichts zeichnet sie', () => {
    assert.ok(!HTML.includes('wk-montag'), 'index.html');
    for (const name of ['renderMontagsCheck', 'brettAlteGruppen', 'brettAutoGruppen', 'brettAutoAntwort'])
      assert.ok(!APP.includes('function ' + name + '('), name);
    for (const lang of ['de', 'en', 'pt']) {
      const L = quelle('lang/' + lang + '.js');
      for (const k of ['montag.title', 'montag.help', 'bretter.stale', 'bretter.auto', 'bretter.correct'])
        assert.ok(!L.includes("'" + k + "'"), lang + ' ' + k);
    }
  });

  it('"Regale und Fruchtzelt" fragt auch nicht, und ihre Klicks kennen keine Antwort', () => {
    const tag = hebeFunktion('renderWorkBretter', APP);
    assert.doesNotMatch(tag, /bretter\.stale|bretter\.auto|Montag/);
    assert.doesNotMatch(hebeFunktion('brettStartKlick', APP), /bretter-noch|bretter-raus|bretter-auto/);
  });

  it('ein neuer Tag ohne neue Daten zeichnet die Startseite neu ("Was ansteht" ist der Tag)', () => {
    const poll = hebeFunktion('pollSync', APP);
    const zweig = poll.slice(poll.indexOf('r.status === 304'), poll.indexOf('const newEtag'));
    assert.match(zweig, /_startseiteTag !== new Date\(\)\.toDateString\(\)\) renderDashBatchTasks\(\)/);
    assert.match(hebeFunktion('renderWorkBretter', APP), /_startseiteTag = now\.toDateString\(\);/);
  });

  it('bei den Grenzen einer Sorte steht, was jetzt passiert', () => {
    for (const [lang, worte] of [
      ['de', 'vier Wochen'],
      ['en', 'four weeks'],
      ['pt', 'quatro semanas']
    ]) {
      const zeile = quelle('lang/' + lang + '.js')
        .split('\n')
        .find((l) => l.includes("'strains.limitsHelp'"));
      assert.ok(zeile.includes(worte), lang);
      assert.doesNotMatch(zeile, /Montag|Monday|segunda/i, lang);
    }
  });
});

describe('Zelt zählen holt die eigenen Ausbuchungen zuerst zurück', () => {
  it('Zelt zählen: mehr da als gezählt holt zuerst die eigenen Ausbuchungen zurück, dann erst aus der Inkubation', () => {
    const gesendet = [];
    const geschrieben = [];
    let meldung = '';
    new Function(
      'gesendet',
      'geschrieben',
      'fertig',
      `let autoBookouts = [
        { id: 1, batch: 'TB-1', loc: 'ZELT9', created: '2026-03-03T10:00:00.000Z' },
        { id: 2, batch: 'TB-1', loc: 'ZELT9', created: '2026-03-04T10:00:00.000Z' },
        { id: 3, batch: 'TB-2', loc: 'ZELT9', created: '2026-03-04T10:00:00.000Z' }
      ];
      const batchById = (b) => ({ strainId: b === 'TB-1' ? 5 : 6 });
      const toZone = (l) => String(l).split(':')[0];
      const brettArt = () => ({ name: 'Testpilz' });
      const t = (k, p) => k + (p ? JSON.stringify(p) : '');
      const apiPost = (url, body) => { gesendet.push([url, body]); return Promise.resolve({ ok: true }); };
      const syncNow = () => {};
      const toast = () => {};
      const zones = [{ id: 'INK9', role: 'incubation' }];
      const brettPlaetze = () => new Map([['INK9', [{ bag: 'TB-1-09', batch: 'TB-1', to: 'INK9' }]]]);
      const _brettInfo = (e) => ({ bag: e.bag, batch: e.batch, strainId: 5, type: 'block', due: '2026-02-01' });
      const brettAelter = () => 0;
      const brettSchreibe = (items) => { geschrieben.push(...items); return items; };
      ${hebeFunktion('brettZeltZaehlen', APP)}
      brettZeltZaehlen({ zone: 'ZELT9', strainId: 5 }, [{ bag: 'TB-1-01' }], 4, fertig);`
    )(gesendet, geschrieben, (m) => (meldung = m));
    // Gezählt 4, die App hatte 1: die zwei Testpilz-Ausbuchungen dieses Zelts
    // kommen zurück (die jüngste zuerst), der vierte aus der Inkubation.
    assert.deepEqual(gesendet, [['/api/auto-bookouts/resolve', { ids: [2, 1], how: 'still_there' }]]);
    assert.deepEqual(
      geschrieben.map((g) => [g.action, g.x.bag]),
      [['MOVE', 'TB-1-09']]
    );
    assert.match(meldung, /brett\.restored\{"n":2\}/);
  });
});

describe('Was ansteht: was nur knapp ist, steht am Montag', () => {
  const checkSpalte = new Function(
    `const brettRules = { confirmDays: 14, checkDay: 1, graceDays: 28 }; ${hebeFunktion('checkSpalte', APP)} return checkSpalte;`
  )();
  const woche = (ab) =>
    Array.from({ length: 7 }, (_, i) => {
      const d = new Date(ab);
      d.setDate(d.getDate() + i);
      return { offset: i, date: d, weekday: d.getDay() };
    });

  it('an einem Mittwoch: knapp in der Montagsspalte, was brennt heute', () => {
    const tage = woche(lokal(2026, 2, 4));
    assert.equal(tage[checkSpalte(tage, false)].weekday, 1);
    assert.equal(checkSpalte(tage, false), 5);
    assert.equal(checkSpalte(tage, true), 0);
  });

  it('am Montag selbst steht alles heute', () => {
    assert.equal(checkSpalte(woche(lokal(2026, 2, 2)), false), 0);
  });

  it('die Woche legt Bestand und Labor danach, nicht mehr alles auf heute', () => {
    const plan = hebeFunktion('buildWeekPlan', APP);
    assert.match(plan, /put\(checkSpalte\(days, a\.urgent\), \{/);
    assert.match(plan, /const off = checkSpalte\(days, l\.empty\);/);
  });
});
