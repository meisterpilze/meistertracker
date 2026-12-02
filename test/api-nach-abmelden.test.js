'use strict';
// Was von der API nach dem Abmelden im Browser liegen bleibt.
//
// jsonOk schickte keinen Cache-Control, das Abmelden kein Clear-Site-Data. Nach
// einem ganz gewöhnlichen Abmelden lagen /api/customers, /api/orders,
// /api/orders/board und /api/data noch im Festplatten-Cache des Browsers: Namen,
// Anschriften und Bestellungen auf einem Tablet, das der Nächste in die Hand
// nimmt.
//
// Jetzt gehen alle Antworten unter /api/ mit "no-store" hinaus, und das
// Abmelden räumt den Cache des Browsers. Den Speicher, von dem die
// Offline-Warteschlange lebt (IndexedDB), und den Merker für ein noch offenes
// Abmelden (localStorage) lässt es stehen.
//
// server.js startet beim Laden einen Server; die Blöcke werden darum aus der
// Quelle geschnitten und gegen Attrappen ausgeführt.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle } = require('./helpers/quelle');

const SRV = quelle('server.js');

function block(von, bis) {
  const a = SRV.indexOf(von);
  const b = SRV.indexOf(bis, a);
  assert.ok(a > 0 && b > a, '"' + von + '" nicht mehr in server.js — der Test muss mitgeführt werden');
  return SRV.slice(a, b);
}

function antwort() {
  const res = { kopf: {}, status: null, inhalt: null };
  res.setHeader = (k, v) => (res.kopf[k] = v);
  res.writeHead = (s, k) => {
    res.status = s;
    Object.assign(res.kopf, k || {});
  };
  res.end = (b) => (res.inhalt = b);
  return res;
}

describe('Antworten der API landen nicht im Cache des Browsers', () => {
  const sicherheit = block('// ── Security headers ──', '// ── Well-known CalDAV discovery');
  const kopf = (url) => {
    const res = antwort();
    new Function('req', 'res', 'protocol', 'requestIsHttps', sicherheit)(
      { url, headers: {} },
      res,
      'https',
      () => true
    );
    return res.kopf;
  };

  it('setzt no-store für alles unter /api/', () => {
    for (const u of ['/api/customers', '/api/orders?status=new', '/api/orders/board', '/api/data', '/api/auth/me']) {
      assert.equal(kopf(u)['Cache-Control'], 'no-store', u);
    }
  });

  it('lässt die Dateien der App ihren eigenen Cache-Control setzen', () => {
    for (const u of ['/', '/app.js', '/lib/chart.min.js', '/login.html', '/apix']) {
      assert.equal(kopf(u)['Cache-Control'], undefined, u);
    }
  });

  it('/api/data fragt mit seinem ETag weiterhin nach, ohne den Cache des Browsers', () => {
    // Die Seite merkt sich das ETag selbst und schickt If-None-Match von Hand
    // (loadData, pollSync; test/lade-etag.test.js). Dafür braucht es keinen
    // Eintrag im Browser-Cache, und die 304 erreicht die Seite trotzdem.
    const daten = block('// GET /api/data', '// GET /api/scan-log');
    assert.match(daten, /res\.writeHead\(304, \{ ETag: etag, 'Cache-Control': 'no-store' \}\)/);
    assert.match(daten, /ETag: etag,\s*'Cache-Control': 'no-store'/);
    assert.doesNotMatch(daten, /private, no-cache/);
  });
});

describe('Abmelden räumt den Cache des Browsers', () => {
  const abmelden = block("if (url === '/api/auth/logout' && req.method === 'POST') {", "if (url === '/api/auth/me'");
  function melde(cookie) {
    const res = antwort();
    const geloescht = [];
    new Function('url', 'req', 'res', 'db', 'database', 'getSessionToken', 'clearSessionCookie', abmelden)(
      '/api/auth/logout',
      { method: 'POST', headers: { cookie } },
      res,
      { deleteSession: (_d, t) => geloescht.push(t) },
      null,
      (req) => ((req.headers.cookie || '').match(/session=(\w+)/) || [])[1],
      (r) => r.setHeader('Set-Cookie', ['session=; Max-Age=0'])
    );
    return { res, geloescht };
  }

  it('beendet die Sitzung und schickt Clear-Site-Data: "cache"', () => {
    const { res, geloescht } = melde('session=abc123');
    assert.equal(res.status, 200);
    assert.deepEqual(geloescht, ['abc123']);
    assert.equal(res.kopf['Clear-Site-Data'], '"cache"');
  });

  it('lässt Warteschlange und Merker stehen: kein "storage", kein "*"', () => {
    // "storage" löschte IndexedDB — die offline gescannten Beutel, die noch
    // auf ihren Benutzer warten — und localStorage mit dem offenen Abmelden.
    const { res } = melde('');
    assert.doesNotMatch(res.kopf['Clear-Site-Data'], /storage|\*|cookies|executionContexts/);
  });
});
