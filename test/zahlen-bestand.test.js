'use strict';
// Zahlen › Übersicht: was da ist, je Sorte, die Woche und acht Wochen Blöcke.
//
// Die Übersicht zeigte Ernte-Kennzahlen und zehn Diagramme, die meisten leer,
// weil kaum eine Ernte gebucht wird. Jetzt steht oben, was da ist (Körnerbrut
// in kg, Blöcke in Inkubation und Fruchtung, Kulturen im Labor), darunter eine
// Zeile je Sorte, was seit Montag getan wurde, und der Verlauf der Blöcke.
//
// Der Verlauf spielt den Scan-Log zu jedem Montag nach, mit derselben Regel wie
// getStatus(). So ist sein letzter Punkt die Zahl auf der Kachel, und "seit
// Montag" auf der Kachel die Differenz zu seinem vorletzten.
//
// Hier läuft der echte Code aus app.js gegen ausgedachte Chargen. Kein Browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebe, hebeFunktion } = require('./helpers/quelle');

const APP = quelle();
const CSS = quelle('styles.css');

const ZONEN = `
  const ZONES = ['SPAWN', 'INC', 'ZELT1', 'CONTAM'];
  const zones = [
    { id: 'SPAWN', role: 'spawn' },
    { id: 'INC', role: 'incubation' },
    { id: 'ZELT1', role: 'fruiting' },
    { id: 'CONTAM', role: 'contaminated' }
  ];
  const ZONE_BY_ID = Object.fromEntries(zones.map((z) => [z.id, z]));
  const toZone = (l) => (l ? String(l).split(':')[0] : null);`;

const STATUS = [
  hebeFunktion('_emptyStatus', APP),
  hebeFunktion('stageOf', APP),
  hebeFunktion('_statusFromCounts', APP),
  APP.match(/^const OHNE_PLATZ_AB = .*;$/m)[0],
  hebeFunktion('ohnePlatzZaehlt', APP),
  hebeFunktion('_buildStatusByBatch', APP),
  hebeFunktion('getStatus', APP),
  hebeFunktion('_stageBagsOf', APP),
  hebeFunktion('isContamLoc', APP)
].join('\n');

const ZAHLEN = [
  hebeFunktion('getWeekStart', APP),
  hebeFunktion('zlBloeckeAm', APP),
  hebeFunktion('zlMontage', APP),
  hebe([[/^const _zlKontaminiert = [\s\S]*?;$/m, '_zlKontaminiert']], APP),
  hebeFunktion('_zlKornKg', APP),
  hebeFunktion('zlWoche', APP),
  hebe([[/^const KB_ARTEN = .*;$/m, 'KB_ARTEN']], APP),
  hebe([[/^const KB_KURZ = .*;$/m, 'KB_KURZ']], APP),
  hebe([[/^const _kbDa = .*;$/m, '_kbDa']], APP),
  hebe([[/^const _kbBestand = .*;$/m, '_kbBestand']], APP),
  hebeFunktion('zlKulturen', APP),
  hebeFunktion('zlBestand', APP),
  hebeFunktion('_zlSeitMontag', APP),
  hebeFunktion('_zlKorn', APP),
  hebeFunktion('_zlSortenHtml', APP),
  hebeFunktion('_zlWocheHtml', APP)
].join('\n');

// t() gibt den Schlüssel mit seinen Werten zurück, damit ein Test sieht, welcher
// Text mit welcher Zahl gewählt wurde.
function bau(d = {}) {
  return new Function(
    'batches',
    'scanLog',
    '_sbList',
    'cultures',
    'mushroomStrains',
    'sorteRollup',
    'grainKg',
    `const t = (k, p) => (p ? k + '(' + Object.values(p).join('|') + ')' : k);
     const tp = (k, n) => t(k + (n === 1 ? '.one' : '.other'), { n });
     const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
     const loc = () => 'de-DE';
     const _kgText = (n) => n + ' kg';
     const sorteKey = (b) => 'id:' + b.strainId;
     const _strainKeys = (m) => ['id:' + m.id, 'n:' + String(m.name).toLowerCase()];
     const _grFertig = (b) => !b.due || new Date(b.due).getTime() <= Date.now();
     const _grainKgOf = (b) => grainKg(b);
     ${ZONEN}
     let _statusByBatch = null;
     ${STATUS}
     ${ZAHLEN}
     return { zlBloeckeAm, zlMontage, zlWoche, zlKulturen, zlBestand, _zlSeitMontag, _zlSortenHtml, _zlWocheHtml, getStatus, _stageBagsOf };`
  )(
    d.batches || [],
    d.scanLog || [],
    d.sbList || [],
    d.cultures || [],
    d.strains || [],
    () => d.rollup || [],
    d.grainKg || ((b) => (b.qty || 0) * (b.bagKg || 3))
  );
}

const bags = (id, n) => Array.from({ length: n }, (_, i) => id + '-' + String(i + 1).padStart(2, '0'));
const scan = (time, action, batch, bag, to, reason) => ({ time, action, batch, bag, from: null, to, reason });

describe('Blöcke an einem Tag, aus dem Scan-Log nachgespielt', () => {
  // Eine Charge Blue Oyster, vier Beutel, am 2.11. in die Inkubation, zwei am
  // 16.11. ins Zelt, einer am 20.11. raus. Daneben Körnerbrut im Spawn tent.
  const b = {
    batchId: 'BO-021126-01',
    strainId: 3,
    batchType: 'block',
    qty: 4,
    bags: bags('BO-021126-01', 4),
    created: '2026-11-02T08:00:00.000Z'
  };
  const g = {
    batchId: 'G-BO-011126-01',
    strainId: 3,
    batchType: 'grain',
    qty: 2,
    bags: bags('G-BO-011126-01', 2),
    created: '2026-11-01T08:00:00.000Z'
  };
  const log = [
    ...b.bags.map((x) => scan('2026-11-02T09:00:00.000Z', 'ADD', b.batchId, x, 'INC:1')),
    ...g.bags.map((x) => scan('2026-11-01T09:00:00.000Z', 'ADD', g.batchId, x, 'SPAWN')),
    scan('2026-11-16T10:00:00.000Z', 'MOVE', b.batchId, b.bags[0], 'ZELT1'),
    scan('2026-11-16T10:00:00.000Z', 'MOVE', b.batchId, b.bags[1], 'ZELT1'),
    scan('2026-11-20T10:00:00.000Z', 'REMOVE', b.batchId, b.bags[1], null)
  ];
  const z = bau({ batches: [b, g], scanLog: log });
  const am = (iso) => z.zlBloeckeAm(Date.parse(iso));

  it('zählt, was an dem Tag stand, nicht was heute steht', () => {
    assert.deepEqual(am('2026-11-01T12:00:00.000Z'), { incubation: 0, fruiting: 0 });
    assert.deepEqual(am('2026-11-09T00:00:00.000Z'), { incubation: 4, fruiting: 0 });
    assert.deepEqual(am('2026-11-17T00:00:00.000Z'), { incubation: 2, fruiting: 2 });
    assert.deepEqual(am('2026-11-23T00:00:00.000Z'), { incubation: 2, fruiting: 1 });
  });

  it('zählt Körnerbrut nicht als Block', () => {
    assert.equal(am('2026-11-09T00:00:00.000Z').incubation, 4);
  });

  it('kommt ohne Grenze auf dieselbe Zahl wie getStatus()', () => {
    const heute = { incubation: 0, fruiting: 0 };
    for (const c of [b, g]) {
      if (c.batchType === 'grain') continue;
      const st = z._stageBagsOf(c);
      heute.incubation += st.incubation;
      heute.fruiting += st.fruiting;
    }
    assert.deepEqual(z.zlBloeckeAm(Infinity), heute);
    assert.deepEqual(heute, { incubation: 2, fruiting: 1 });
  });

  it('zählt die Beutel einer neuen Charge ohne Platz erst ab dem Tag, an dem sie angelegt wurde', () => {
    const neu = {
      batchId: 'KO-021226-01',
      strainId: 5,
      batchType: 'block',
      qty: 3,
      bags: bags('KO-021226-01', 3),
      created: '2026-12-02T08:00:00.000Z',
      createdBy: 'erika'
    };
    const zn = bau({ batches: [neu] });
    assert.deepEqual(zn.zlBloeckeAm(Date.parse('2026-12-01T00:00:00.000Z')), { incubation: 0, fruiting: 0 });
    assert.deepEqual(zn.zlBloeckeAm(Date.parse('2026-12-03T00:00:00.000Z')), { incubation: 3, fruiting: 0 });
  });

  it('lässt den Stand, aus dem getStatus() antwortet, unberührt', () => {
    const zz = bau({ batches: [b], scanLog: log });
    assert.equal(zz.getStatus(b.batchId).total, 3);
    zz.zlBloeckeAm(Date.parse('2026-11-09T00:00:00.000Z'));
    assert.equal(zz.getStatus(b.batchId).total, 3, 'a replay to a past day must not end up in the cache');
  });
});

describe('die Punkte des Verlaufs', () => {
  it('sind die Montage der letzten acht Wochen, der älteste zuerst, jeder um 0 Uhr', () => {
    const z = bau();
    const tage = z.zlMontage(new Date(2026, 11, 3, 15, 30));
    assert.equal(tage.length, 8);
    assert.ok(tage.every((d) => d.getDay() === 1 && d.getHours() === 0 && d.getMinutes() === 0));
    assert.deepEqual(
      [tage[0], tage[7]].map((d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()]),
      [
        [2026, 10, 12],
        [2026, 11, 30]
      ]
    );
  });

  it('nimmt an einem Montag diesen Montag als letzten', () => {
    const tage = bau().zlMontage(new Date(2026, 10, 30, 9, 0));
    assert.equal(tage[7].getDate(), 30);
  });
});

describe('die Woche', () => {
  const mo = new Date();
  mo.setDate(mo.getDate() - ((mo.getDay() + 6) % 7));
  mo.setHours(0, 0, 0, 0);
  const nach = (h) => new Date(mo.getTime() + h * 36e5).toISOString();
  const vorher = new Date(mo.getTime() - 864e5).toISOString();

  const z = bau({
    batches: [
      { batchId: 'BO-1', batchType: 'block', qty: 20, created: nach(2) },
      { batchId: 'BO-2', batchType: 'block', qty: 10, created: nach(3) },
      { batchId: 'BO-0', batchType: 'block', qty: 99, created: vorher },
      {
        batchId: 'G-1',
        batchType: 'grain',
        qty: 2,
        bags: ['G-1-01', 'G-1-02'],
        bagKg: 3,
        bagWeights: { 'G-1-02': 5 },
        created: nach(4)
      },
      { batchId: 'G-0', batchType: 'grain', qty: 9, bagKg: 3, created: vorher }
    ],
    sbList: [
      { subId: 'SUB-1', targetKg: 40, created: nach(1) },
      { subId: 'SUB-0', targetKg: 99, created: vorher }
    ],
    scanLog: [
      scan(nach(5), 'MOVE', 'BO-1', 'BO-1-01', 'ZELT1'),
      scan(nach(6), 'MOVE', 'BO-1', 'BO-1-01', 'INC'),
      scan(nach(5), 'MOVE', 'BO-1', 'BO-1-02', 'ZELT1'),
      scan(nach(7), 'MOVE', 'BO-1', 'BO-1-02', 'INC', 'undo'),
      scan(nach(5), 'MOVE', 'BO-1', 'BO-1-03', 'INC', 'no-shelf'),
      scan(vorher, 'MOVE', 'BO-0', 'BO-0-01', 'ZELT1'),
      scan(nach(8), 'REMOVE', 'BO-1', 'BO-1-04', null, 'contam_tricho'),
      scan(nach(8), 'MOVE', 'G-1', 'G-1-01', 'CONTAM'),
      scan(nach(9), 'REMOVE', 'G-1', 'G-1-02', null, 'spawn:BO-2'),
      scan(vorher, 'REMOVE', 'BO-0', 'BO-0-02', null, 'contam_unknown')
    ]
  });
  const w = z.zlWoche(mo);

  it('zählt die Blöcke und die Chargen, die seit Montag angesetzt wurden', () => {
    assert.equal(w.bloecke, 30);
    assert.equal(w.bloeckeChargen, 2);
  });

  it('zählt die Körnerbrut in Beuteln und Kilogramm, jedes Glas mit seinem Gewicht', () => {
    assert.equal(w.korn, 2);
    assert.equal(w.kornKg, 8);
  });

  it('zählt die Ansätze und ihre Kilogramm', () => {
    assert.equal(w.mix, 1);
    assert.equal(w.mixKg, 40);
  });

  it('zählt jeden umgezogenen Beutel einmal, und nur Umzüge, die jemand gescannt hat', () => {
    // BO-1-01 zweimal, BO-1-02 einmal (das Rückgängig zählt nicht), BO-1-03 nur
    // von der App umgebucht.
    assert.equal(w.umgezogen, 2);
  });

  it('zählt Kontaminationen nach ihrer Meldung oder ihrem Raum, Körnerbrut für sich', () => {
    assert.equal(w.kontam, 2);
    assert.equal(w.kontamKorn, 1);
    assert.equal(w.kontamBloecke, 1);
  });

  it('eine Meldung nur mit dem Beutel zählt nach der Charge, in deren Liste er steht', () => {
    const nurBeutel = bau({
      batches: [{ batchId: 'G-2', batchType: 'grain', qty: 1, bags: ['G-2-01'], bagKg: 3, created: vorher }],
      scanLog: [scan(nach(8), 'REMOVE', null, 'g-2-01', null, 'contam_tricho')]
    }).zlWoche(mo);
    assert.equal(nurBeutel.kontam, 1);
    assert.equal(nurBeutel.kontamKorn, 1);
    assert.equal(nurBeutel.kontamBloecke, 0);
  });

  it('zeigt eine Kontamination rot, keine Kontamination nicht', () => {
    assert.match(z._zlWocheHtml(w), /<li class="rot"><span class="zl-w-was">zl\.w\.contam/);
    const leer = z._zlWocheHtml({ ...w, kontam: 0, kontamKorn: 0, kontamBloecke: 0 });
    assert.doesNotMatch(leer, /class="rot"/);
    assert.match(leer, /zl\.w\.contam<\/span><span class="zl-w-wert">zl\.bags\.other\(0\)/, 'a count starts at 0');
  });
});

describe('Jetzt da und je Sorte', () => {
  const heute = Date.now();
  const tag = (d) => new Date(heute + d * 864e5).toISOString();
  const z = bau({
    rollup: [
      { key: 'id:3', name: 'Blue Oyster', imProgramm: true, incubation: 40, fruiting: 8 },
      { key: 'id:7', name: 'Shiitake', imProgramm: true, incubation: 12, fruiting: 0 },
      { key: 'id:9', name: 'Pioppino', imProgramm: false, incubation: 0, fruiting: 2 },
      { key: 'id:11', name: 'Chestnut', imProgramm: false, incubation: 0, fruiting: 0 }
    ],
    strains: [
      { id: 3, name: 'Blue Oyster' },
      { id: 4, name: 'Lions Mane' },
      { id: 9, name: 'Pioppino', imProgramm: false },
      { id: 12, name: 'Enoki', imProgramm: false }
    ],
    batches: [
      { batchId: 'G-BO-1', strainId: 3, batchType: 'grain', qty: 4, bagKg: 3, due: tag(-2) },
      { batchId: 'G-BO-2', strainId: 3, batchType: 'grain', qty: 2, bagKg: 3, due: tag(5) },
      { batchId: 'G-PI-1', strainId: 9, batchType: 'grain', qty: 1, bagKg: 3, due: tag(-9) }
    ],
    cultures: [
      { type: 'LC', status: 'active' },
      { type: 'LC', status: 'stored' },
      { type: 'PD', status: 'active' },
      { type: 'PD', status: 'active', researchAt: '2026-11-01' },
      { type: 'SY', status: 'used' },
      { type: 'DU', status: 'active' }
    ]
  });
  const { sorten, summe } = z.zlBestand();
  const von = (name) => sorten.find((s) => s.name === name);

  it('teilt die Körnerbrut einer Sorte in fertig und wachsend', () => {
    assert.equal(von('Blue Oyster').fertig, 12);
    assert.equal(von('Blue Oyster').waechst, 6);
  });

  it('summiert alles, was da ist, auch von Sorten außer Programm', () => {
    assert.deepEqual(summe, { fertig: 15, waechst: 6, incubation: 52, fruiting: 10 });
  });

  it('nimmt eine Sorte im Programm auf, von der nichts da ist, mit Nullen', () => {
    assert.deepEqual(
      { ...von('Lions Mane') },
      { key: 'id:4', name: 'Lions Mane', imProgramm: true, fertig: 0, waechst: 0, incubation: 0, fruiting: 0 }
    );
    assert.equal(von('Enoki'), undefined, 'out of the programme and nothing there: no row');
  });

  it('schreibt die Sorten im Programm nach Namen, mit 0, wo nichts ist', () => {
    const html = z._zlSortenHtml(sorten);
    const namen = [...html.matchAll(/<th scope="row">([^<]+)/g)].map((m) => m[1]);
    assert.deepEqual(namen, ['Blue Oyster', 'Lions Mane', 'Shiitake', 'zl.outOfProgramme']);
    assert.match(html, /<th scope="row">Lions Mane<\/th><td>0 kg<\/td><td>0<\/td><td>0<\/td>/);
    assert.match(html, /<td>18 kg<small>zl\.grainGrowing\(6 kg\)<\/small><\/td><td>40<\/td><td>8<\/td>/);
  });

  it('fasst die Sorten außer Programm mit Bestand in einer Zeile zusammen, mit ihren Namen', () => {
    const html = z._zlSortenHtml(sorten);
    assert.match(
      html,
      /<tr class="zl-aus"><th scope="row">zl\.outOfProgramme<small>Pioppino<\/small><\/th><td>3 kg<\/td><td>0<\/td><td>2<\/td><\/tr>/
    );
    assert.doesNotMatch(html, /Chestnut/, 'nothing there, so not named');
  });

  it('zählt die Kulturen im Labor je Art, ohne die in der Forschung und die verbrauchten', () => {
    assert.deepEqual(z.zlKulturen(), { MC: 0, LC: 2, PD: 1, SY: 0 });
  });

  it('sagt, wie viel sich seit Montag geändert hat, mit Vorzeichen', () => {
    assert.equal(z._zlSeitMontag(12), 'zl.sinceMonday(+12)');
    assert.equal(z._zlSeitMontag(-8), 'zl.sinceMonday(−8)');
    assert.equal(z._zlSeitMontag(0), 'zl.sameAsMonday');
  });
});

describe('die Seite', () => {
  const HTML = quelle('index.html');
  const panel = HTML.slice(HTML.indexOf('id="sp-dash-overview"'), HTML.indexOf('id="sp-dash-blocks"'));

  it('hat die vier Teile, in dieser Reihenfolge', () => {
    const ids = ['zl-jetzt', 'zl-sorten', 'zl-woche', 'zl-verlauf'].map((id) => panel.indexOf('id="' + id + '"'));
    assert.ok(
      ids.every((i) => i > 0),
      'a part is missing'
    );
    assert.deepEqual(
      [...ids].sort((a, b) => a - b),
      ids
    );
  });

  it('hat keine Ernte, keinen Zeitraum-Schalter, keinen CSV-Export und keinen Schnappschuss-Knopf mehr', () => {
    assert.doesNotMatch(panel, /harvest|setOvPeriod|exportOverviewCSV|takeKpiSnapshot/i);
    for (const f of [
      'renderOverviewKPIs',
      'renderOverviewCharts',
      'renderKpiHistory',
      'takeKpiSnapshot',
      'exportOverviewCSV',
      'setOvPeriod'
    ])
      assert.doesNotMatch(APP, new RegExp('function ' + f + '\\('), f + ' is still in app.js');
  });

  it('nimmt die Farben aus dem Stylesheet, auch im Diagramm', () => {
    const code = APP.slice(APP.indexOf('// ─── ZAHLEN ─'), APP.indexOf('function zlVerlaufZeichnen'));
    const diagramm = hebeFunktion('zlVerlaufZeichnen', APP);
    for (const [name, src] of [
      ['Zahlen', code],
      ['zlVerlaufZeichnen', diagramm]
    ])
      assert.doesNotMatch(src, /#[0-9a-f]{3,6}\b|rgba?\(/i, name + ' writes a colour of its own');
    assert.match(diagramm, /_zlFarbe\('--myzel'\)/);
    assert.match(diagramm, /_zlFarbe\('--hut'\)/);
    const regeln = CSS.slice(CSS.indexOf('/* ═══ ZAHLEN ═'), CSS.indexOf('/* The shared confirm dialog'));
    assert.ok(regeln.length > 100, 'no Zahlen block in styles.css');
    assert.doesNotMatch(regeln, /#[0-9a-f]{3,6}\b|rgba?\(/i, 'the Zahlen styles write a colour of their own');
  });

  it('setzt auf einem Schreibtisch je zwei Teile nebeneinander', () => {
    const desk = CSS.slice(CSS.indexOf('/* ═══ DESK: NO LIST ACROSS THE FULL WIDTH'));
    assert.match(desk, /\.zl \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  });

  for (const l of ['de', 'en', 'pt']) {
    it(l + ': hat jedes Wort der Seite', () => {
      global.window = {};
      const p = require('path').join(__dirname, '..', 'lang', l + '.js');
      delete require.cache[require.resolve(p)];
      require(p);
      const L = global.window.LANG[l];
      const keys = new Set([...APP.matchAll(/\bt[p]?\('(zl\.[a-zA-Z.]+)'/g)].map((m) => m[1]));
      for (const m of HTML.matchAll(/data-i18n(?:-aria-label)?="(zl\.[a-zA-Z.]+)"/g)) keys.add(m[1]);
      assert.ok(keys.size > 20, 'expected the page to use many zl keys, found ' + keys.size);
      for (const k of keys) {
        if (APP.includes("tp('" + k + "'")) {
          assert.ok(L[k + '.one'] && L[k + '.other'], l + ' ' + k + '.one/.other');
        } else assert.ok(L[k], l + ' ' + k);
      }
      assert.ok(!Object.keys(L).some((k) => k.startsWith('dash.ov.')), 'the old overview words are gone');
    });
  }
});
