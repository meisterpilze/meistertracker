'use strict';
// A malformed percent escape in the URL is answered, and the login gate's
// exemptions and their handlers compare the same path.
//
// The routes decode their parameters with decodeURIComponent, synchronously
// and outside any try. On /api/batches/%E0/bags that throws a URIError, which
// lands in process.on('uncaughtException'), and the request is never answered:
// the phone waits until it times out. The server now answers 400 once, where
// the path is taken, before any route runs.
//
// The gate let /api/health, /api/csp-reports and the GitHub webhook through by
// the path without its query, while their handlers compared req.url exactly.
// /api/health?x therefore passed the gate without a session, missed its own
// handler, and went on through every other route with req.authUser unset.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

describe('a bad percent escape in the URL', () => {
  const von = SRC.indexOf("  const url = req.url.split('?')[0];");
  const bis = SRC.indexOf('  // ── Auth endpoints (public)', von);
  assert.ok(von > 0 && bis > von, 'the start of the routes has moved');
  const vielleicht = (name) => (new RegExp('^function ' + name + '\\(', 'm').test(SRC) ? hebeFunktion(name, SRC) : '');
  const handle = new Function(
    `${hebeFunktion('jsonErr', SRC)}
    ${vielleicht('safeDecode')}
    return function (req, res) {
      ${SRC.slice(von, bis)}
      return 'weiter';
    };`
  )();

  function anfrage(u) {
    let status = null;
    let text = '';
    const res = {
      writeHead(code) {
        status = code;
        return res;
      },
      end(t) {
        text = t || '';
      }
    };
    const weiter = handle({ method: 'GET', url: u, headers: {} }, res);
    return { weiter, status, text };
  }

  for (const u of ['/api/batches/%E0/bags', '/api/zones/%/name', '/api/batches/T-1?q=%E0%A4']) {
    it('answers 400 for ' + u + ' before any route decodes it', () => {
      const a = anfrage(u);
      assert.equal(a.weiter, undefined, 'the request went on to the routes');
      assert.equal(a.status, 400);
      assert.match(a.text, /bad URL encoding/);
    });
  }

  it('lets a well-formed escape through to the routes', () => {
    assert.equal(anfrage('/api/batches/T-%C3%9C1/bags').weiter, 'weiter');
    assert.equal(anfrage('/api/batches/T-1').weiter, 'weiter');
  });

  it('leaves no route decode in front of the check', () => {
    const pruefung = SRC.indexOf('safeDecode(req.url) === null');
    assert.ok(pruefung > 0, 'the central check is missing');
    // Every decodeURIComponent is the helper itself, the CalDAV path decode in
    // its own try, the OAuth-client id inside a try, or a route parameter
    // cut out of the URL after the central check.
    const re = /decodeURIComponent\(([^)]*)\)/g;
    let m;
    while ((m = re.exec(SRC))) {
      const arg = m[1];
      if (/^s$/.test(arg)) continue; // safeDecode
      // The pattern stops at the first ')', so these two are cut short.
      if (arg === "req.url.split('?'") continue; // CalDAV, inside a try
      if (arg === "req.url.split('/'") continue; // OAuth client, inside a try
      assert.ok(/^\w+Match\[1\]$/.test(arg), 'a decode of something else: ' + arg);
      assert.ok(m.index > pruefung, arg + ' is decoded before the central check');
    }
  });
});

describe('the login gate and the handlers it exempts', () => {
  // The condition each handler opens with, evaluated for a request with a query.
  const faelle = [
    ['GET', '/api/health'],
    ['POST', '/api/csp-reports'],
    ['POST', '/api/webhook/github'],
    ['POST', '/api/webhook/shopify']
  ];
  for (const [method, pfad] of faelle) {
    it(method + ' ' + pfad + '?x reaches its handler, as the gate assumes', () => {
      const re = new RegExp(
        "\\n {2}if \\((req\\.method === '" +
          method +
          "' && (?:req\\.)?url === '" +
          pfad.replace(/\//g, '\\/') +
          "')\\) \\{"
      );
      const m = SRC.match(re);
      assert.ok(m, 'the handler of ' + pfad + ' has moved');
      const trifft = new Function('req', 'url', 'return ' + m[1]);
      const req = { method, url: pfad + '?x' };
      assert.ok(trifft(req, req.url.split('?')[0]), 'the handler misses ' + pfad + '?x');
      // And the gate lets exactly that path through.
      assert.match(
        SRC,
        new RegExp("req\\.method === '" + method + "' && url === '" + pfad.replace(/\//g, '\\/') + "';")
      );
    });
  }
});
