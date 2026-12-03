'use strict';
// Requests another site makes a browser send.
//
// The session cookie is SameSite=Strict, and that was the only thing between
// another site and this one. It holds for every route that needs a session.
// It does not hold for the ones that need none: a page anywhere could post a
// form to /api/auth/login, with a body that is JSON as text/plain, and the
// browser came back logged in to an account of that page's choosing. jsonBody
// read the body whatever its type and asked nothing about where it came from.
//
// Now a JSON body has to say it is one: application/json is a type a page
// cannot send to another site without a preflight, and no route here answers
// one. And a POST, PUT, PATCH or DELETE whose Sec-Fetch-Site is cross-site,
// or whose Origin is present and not this host, is refused before any route.
// A client that is not a browser (curl, a calendar app, an MCP client, the
// GitHub webhook) sends no Origin and passes. /mcp and the OAuth token and
// registration endpoints are called from other origins on purpose (CORS *),
// and authenticate without cookies, so they are left out.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const ROOT = path.join(__dirname, '..');
const SRC = quelle('server.js');

describe('crossSiteRequest', () => {
  const laden = (TRUST_PROXY) =>
    new Function('TRUST_PROXY', hebeFunktion('crossSiteRequest', SRC) + '\nreturn crossSiteRequest;')(TRUST_PROXY);
  const crossSiteRequest = laden(false);
  const req = (headers) => ({ headers });

  it('lets a client through that says nothing about where it came from', () => {
    assert.equal(crossSiteRequest(req({ host: 'example.com:3000' })), false);
    assert.equal(crossSiteRequest(req({})), false);
  });

  it('lets this site through', () => {
    assert.equal(crossSiteRequest(req({ host: 'example.com:3000', origin: 'https://example.com:3000' })), false);
    assert.equal(
      crossSiteRequest(req({ host: 'example.com', origin: 'https://example.com', 'sec-fetch-site': 'same-origin' })),
      false
    );
    assert.equal(crossSiteRequest(req({ host: '[::1]:3000', origin: 'https://[::1]:3000' })), false);
    assert.equal(crossSiteRequest(req({ host: 'Example.COM:3000', origin: 'https://example.com:3000' })), false);
  });

  it('takes the hostname alone when a proxy passed the host without its port', () => {
    assert.equal(crossSiteRequest(req({ host: 'example.com', origin: 'https://example.com:8443' })), false);
  });

  it('refuses another site, by Origin or by Sec-Fetch-Site', () => {
    assert.equal(crossSiteRequest(req({ host: 'example.com:3000', origin: 'https://example.org' })), true);
    assert.equal(crossSiteRequest(req({ host: 'example.com:3000', origin: 'https://example.com:3001' })), true);
    assert.equal(crossSiteRequest(req({ host: 'example.com', origin: 'https://app.example.com' })), true);
    assert.equal(crossSiteRequest(req({ host: 'example.com:3000', 'sec-fetch-site': 'cross-site' })), true);
  });

  // A proxy that passes a Host of its own on (nginx without
  // `proxy_set_header Host $host` sends the upstream's, 127.0.0.1:3000) made
  // every change from the app itself a 403: the browser's Origin is the public
  // name, and that never matched.
  describe('behind a proxy that rewrites Host', () => {
    const intern = { host: '127.0.0.1:3000', origin: 'https://example.com' };

    it('believes the browser that says the request is same-origin', () => {
      assert.equal(crossSiteRequest(req({ ...intern, 'sec-fetch-site': 'same-origin' })), false);
      assert.equal(laden(true)(req({ ...intern, 'sec-fetch-site': 'same-origin' })), false);
    });

    it('takes the host a trusted proxy names, for a browser that sends no Sec-Fetch-Site', () => {
      const vorProxy = laden(true);
      assert.equal(vorProxy(req({ ...intern, 'x-forwarded-host': 'example.com' })), false);
      assert.equal(vorProxy(req({ ...intern, 'x-forwarded-host': 'example.org' })), true);
      // Without TRUST_PROXY the header is anybody's.
      assert.equal(crossSiteRequest(req({ ...intern, 'x-forwarded-host': 'example.com' })), true);
    });

    it('takes the configured PUBLIC_HOSTNAME', () => {
      const vorher = process.env.PUBLIC_HOSTNAME;
      process.env.PUBLIC_HOSTNAME = 'example.com';
      try {
        assert.equal(crossSiteRequest(req(intern)), false);
        assert.equal(crossSiteRequest(req({ ...intern, origin: 'https://example.org' })), true);
      } finally {
        if (vorher === undefined) delete process.env.PUBLIC_HOSTNAME;
        else process.env.PUBLIC_HOSTNAME = vorher;
      }
    });

    it('still refuses another site, whatever the proxy says', () => {
      assert.equal(laden(true)(req({ ...intern, 'sec-fetch-site': 'cross-site' })), true);
      assert.equal(laden(true)(req({ ...intern, origin: 'https://example.org', 'sec-fetch-site': 'same-site' })), true);
    });
  });

  it('refuses an origin that is no origin', () => {
    // A sandboxed frame or a data: page sends "null".
    assert.equal(crossSiteRequest(req({ host: 'example.com:3000', origin: 'null' })), true);
    assert.equal(crossSiteRequest(req({ origin: 'https://example.com' })), true);
  });
});

describe('where handleRequest asks', () => {
  const h = hebeFunktion('handleRequest', SRC);
  const frage = h.indexOf('crossSiteRequest(req)');

  it('asks before any route', () => {
    assert.ok(frage > 0, 'handleRequest does not ask');
    for (const route of [
      "req.url.startsWith('/caldav')",
      "req.url.startsWith('/oauth/')",
      "url === '/api/auth/login'"
    ]) {
      assert.ok(frage < h.indexOf(route), 'asked after ' + route);
    }
  });

  it('asks for every method that changes something, and only those', () => {
    const bedingung = h.slice(h.lastIndexOf('if (', frage), frage);
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.match(bedingung, new RegExp("'" + m + "'"));
    assert.doesNotMatch(bedingung, /'GET'|'OPTIONS'/);
  });

  it('leaves out exactly the routes other origins call on purpose', () => {
    const m = SRC.match(/^const CROSS_ORIGIN_ROUTES = (\/.*\/);$/m);
    assert.ok(m, 'CROSS_ORIGIN_ROUTES has moved');
    const re = new Function('return ' + m[1])();
    for (const ja of ['/mcp', '/mcp?x=1', '/oauth/token', '/oauth/register']) assert.ok(re.test(ja), ja);
    for (const nein of ['/oauth/authorize', '/api/auth/login', '/mcpx', '/oauth/tokens', '/api/mcp/token']) {
      assert.equal(re.test(nein), false, nein);
    }
  });
});

describe('a JSON body has to say it is one', () => {
  const lesen = new Function(
    'MAX_BODY_SIZE',
    'log',
    ['anyJsonBody', 'jsonBody', 'jsonErr', 'safeErr'].map((n) => hebeFunktion(n, SRC)).join('\n') +
      '\nreturn { anyJsonBody, jsonBody };'
  )(5 * 1024 * 1024, () => {});
  let erreicht = 0;
  let port;
  const server = http.createServer((req, res) =>
    lesen.jsonBody(req, res, (e, data) => {
      erreicht++;
      res.end(JSON.stringify(data));
    })
  );
  before(() => new Promise((r) => server.listen(0, '127.0.0.1', r)).then(() => (port = server.address().port)));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const post = (type, body) =>
    new Promise((resolve, reject) => {
      const headers = type ? { 'Content-Type': type } : {};
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', agent: false, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      r.on('error', reject);
      r.end(body);
    });

  it('refuses text/plain, a form and no type at all, before the route', async () => {
    const vorher = erreicht;
    for (const type of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', null]) {
      assert.equal(await post(type, '{"username":"erika","password":"x"}'), 415, String(type));
    }
    assert.equal(erreicht, vorher);
  });

  it('takes application/json, with or without a charset', async () => {
    assert.equal(await post('application/json', '{}'), 200);
    assert.equal(await post('application/json; charset=utf-8', '{}'), 200);
    assert.equal(await post('Application/JSON', '{}'), 200);
  });
});

describe('every client the app ships sends JSON as JSON', () => {
  // Each fetch() or authFetch() that sends JSON.stringify(...) as its body,
  // with the type it declares. _apiCall builds its options apart from the
  // call and is checked on its own below.
  function aufrufe(datei) {
    const s = fs.readFileSync(path.join(ROOT, datei), 'utf8');
    const out = [];
    const re = /\b(?:authFetch|fetch)\(/g;
    let m;
    while ((m = re.exec(s))) {
      let i = m.index + m[0].length;
      for (let tiefe = 1; tiefe && i < s.length; i++) {
        if (s[i] === '(') tiefe++;
        else if (s[i] === ')') tiefe--;
      }
      const call = s.slice(m.index, i);
      if (/body:\s*(JSON\.stringify|'\{)/.test(call)) {
        out.push({
          zeile: s.slice(0, m.index).split('\n').length,
          json: /'Content-Type':\s*'application\/json'/.test(call)
        });
      }
    }
    return out;
  }

  for (const datei of ['app.js', 'login.js', 'sw.js']) {
    it(datei, () => {
      const ohne = aufrufe(datei).filter((a) => !a.json);
      assert.deepEqual(ohne, [], datei + ' sends JSON without saying so on these lines');
    });
  }

  it('app.js: apiPost, apiPatch and apiPut', () => {
    const f = hebeFunktion('_apiCall', quelle('app.js'));
    assert.match(
      f,
      /if \(body\) \{\s*opts\.headers\['Content-Type'\] = 'application\/json';\s*opts\.body = JSON\.stringify\(body\);/
    );
  });

  it('found the calls it checks', () => {
    assert.ok(aufrufe('app.js').length >= 15);
    assert.ok(aufrufe('login.js').length >= 1);
    assert.ok(aufrufe('sw.js').length >= 1);
  });
});
