'use strict';
// What a caller without a session may make the server hold, and for how long.
//
// /api/auth/login, /api/auth/setup, /oauth/token, /oauth/register, the GitHub
// webhook and eBay's deletion endpoint answer without a session, and each of
// them buffered the whole body before it checked anything: up to 5 MB, for as
// long as PORT_LIMITS gives a request, which is fifteen minutes so that a 40 MB
// photo original can make it over a slow phone. Forty slow 5 MB bodies to the
// login route took the process from 93 to 297 MB.
//
// Now the routes without a session read at most PUBLIC_BODY_SIZE (16 KB, a
// login is a few hundred bytes), a declared Content-Length over the limit is
// refused before a byte is read, the GitHub webhook wants its signature header
// before it buffers anything, and a request without a session has
// UNAUTH_BODY_MS for its body instead of fifteen minutes. CalDAV and /mcp lift
// that deadline once their own credentials check out.
//
// server.js listens on require, so the readers are lifted out of its source and
// put behind an HTTP server of this file's own, as test/json-body.test.js does.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');

function konstante(name) {
  const m = SRC.match(new RegExp('^const ' + name + ' = ([^;\\n]*);', 'm'));
  assert.ok(m, name + ' is gone from server.js');
  return m[0];
}

const NAMES = ['anyJsonBody', 'jsonBody', 'formBody', 'publicJsonBody', 'publicFormBody', 'jsonErr', 'safeErr'];
const lesen = new Function(
  'log',
  [konstante('MAX_BODY_SIZE'), konstante('PUBLIC_BODY_SIZE'), ...NAMES.map((n) => hebeFunktion(n, SRC))].join('\n') +
    '\nreturn { PUBLIC_BODY_SIZE, ' +
    NAMES.join(', ') +
    ' };'
)(() => {});

// The route the server below runs. Each test sets its own.
let route;
let port;
const server = http.createServer((req, res) => route(req, res));
before(() =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)).then(() => (port = server.address().port))
);
after(() => {
  server.closeAllConnections();
  server.close();
});

// A raw request: the head, then whatever of the body the test sends. Resolves
// with the status line, or with what happened to the socket.
function roh(kopf, koerper, { warten = 3000 } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(kopf + '\r\n\r\n');
      if (koerper) s.write(koerper);
    });
    let text = '';
    const uhr = setTimeout(() => {
      s.destroy();
      resolve({ offen: true, text });
    }, warten);
    s.on('data', (d) => (text += d));
    s.on('close', () => {
      clearTimeout(uhr);
      resolve({ status: Number((text.match(/^HTTP\/1\.1 (\d+)/) || [])[1]) || null, text });
    });
    s.on('error', () => {});
  });
}

describe('bodies on the routes without a session', () => {
  it('is 16 KB, far over any login and far under the 5 MB the rest may send', () => {
    assert.equal(lesen.PUBLIC_BODY_SIZE, 16 * 1024);
  });

  it('refuses a declared length over the limit before reading anything', async () => {
    let erreicht = 0;
    route = (req, res) =>
      lesen.publicJsonBody(req, res, () => {
        erreicht++;
        res.end();
      });
    // Only the head goes out: an answer can only come from the header.
    const r = await roh(
      'POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ' + 5 * 1024 * 1024
    );
    assert.equal(r.status, 413);
    assert.equal(erreicht, 0);
  });

  it('refuses a chunked body once it passes the limit', async () => {
    let erreicht = 0;
    route = (req, res) =>
      lesen.publicFormBody(req, res, () => {
        erreicht++;
        res.end();
      });
    const stueck = 'a'.repeat(8 * 1024);
    const chunk = stueck.length.toString(16) + '\r\n' + stueck + '\r\n';
    const r = await roh(
      'POST /oauth/token HTTP/1.1\r\nHost: x\r\nContent-Type: application/x-www-form-urlencoded\r\nTransfer-Encoding: chunked',
      chunk + chunk + chunk
    );
    assert.equal(r.status, 413);
    assert.equal(erreicht, 0);
  });

  it('still takes a login', async () => {
    route = (req, res) => lesen.publicJsonBody(req, res, (e, data) => res.end(JSON.stringify(data)));
    const body = JSON.stringify({ username: 'erika', password: 'x'.repeat(200) });
    const r = await roh(
      'POST /api/auth/login HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ' +
        body.length,
      body
    );
    assert.equal(r.status, 200);
  });

  it('leaves every other route its 5 MB', async () => {
    route = (req, res) => lesen.jsonBody(req, res, () => res.end('{}'));
    const body = JSON.stringify({ text: 'x'.repeat(64 * 1024) });
    const r = await roh(
      'POST /api/notes HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ' +
        body.length,
      body
    );
    assert.equal(r.status, 200);
  });
});

describe('how long a request without a session may take to send its body', () => {
  const bodyDeadline = new Function(hebeFunktion('bodyDeadline', SRC) + '\nreturn bodyDeadline;')();

  it('is short', () => {
    const m = konstante('UNAUTH_BODY_MS').match(/= (.*);/)[1];
    const ms = new Function('return ' + m)();
    assert.ok(ms >= 10 * 1000 && ms <= 60 * 1000, 'UNAUTH_BODY_MS is ' + ms);
  });

  it('closes a body that stops arriving', async () => {
    route = (req, res) => {
      bodyDeadline(req, 200);
      req.on('data', () => {});
      req.on('end', () => res.end('{}'));
    };
    const t0 = Date.now();
    const r = await roh('POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Length: 1000', '{"user', { warten: 3000 });
    assert.equal(r.offen, undefined, 'the connection was still open after three seconds');
    assert.ok(Date.now() - t0 < 2000);
  });

  it('leaves a request alone whose body is in', async () => {
    route = (req, res) => {
      bodyDeadline(req, 100);
      // An answer that takes longer than the deadline is not the body's fault.
      req.on('data', () => {});
      req.on('end', () => setTimeout(() => res.end('{}'), 300));
    };
    const r = await roh('POST /x HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 2', '{}');
    assert.equal(r.status, 200);
  });

  it('can be lifted once the caller turns out to have credentials', async () => {
    route = (req, res) => {
      const lift = bodyDeadline(req, 100);
      lift();
      req.on('data', () => {});
      req.on('end', () => res.end('{}'));
    };
    const s = net.connect(port, '127.0.0.1');
    s.write('PUT /caldav/x.ics HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 4\r\n\r\nBE');
    await new Promise((r) => setTimeout(r, 400));
    s.write('GI');
    const text = await new Promise((resolve) => {
      let t = '';
      s.on('data', (d) => (t += d));
      s.on('close', () => resolve(t));
    });
    assert.match(text, /^HTTP\/1\.1 200/);
  });
});

describe('where server.js applies them', () => {
  const zwischen = (von, bis) => {
    const a = SRC.indexOf(von);
    const b = SRC.indexOf(bis, a + von.length);
    assert.ok(a > 0 && b > a, 'section "' + von + '" has moved');
    return SRC.slice(a, b);
  };

  it('reads login, setup and both OAuth bodies with the small limit', () => {
    assert.match(
      zwischen("url === '/api/auth/login' && req.method === 'POST'", "url === '/api/auth/logout'"),
      /publicJsonBody\(req, res,/
    );
    assert.match(
      zwischen("url === '/api/auth/setup' && req.method === 'POST'", "url === '/api/auth/login'"),
      /publicJsonBody\(req, res,/
    );
    assert.match(
      zwischen("req.url === '/oauth/register') {\n      if (!checkOAuthRate", "req.url === '/oauth/token') {"),
      /publicJsonBody\(req, res,/
    );
    assert.match(
      zwischen("req.url === '/oauth/token') {\n      if (!checkOAuthRate", 'parser(req, res,'),
      /publicJsonBody : publicFormBody/
    );
  });

  it('wants the GitHub signature header before it buffers the webhook', () => {
    const r = zwischen("if (req.method === 'POST' && url === '/api/webhook/github') {", "req.on('end'");
    const kopf = r.indexOf("req.headers['x-hub-signature-256']");
    assert.ok(kopf > 0 && kopf < r.indexOf("req.on('data'"), 'the signature header is asked for after the body');
  });

  it('holds the eBay deletion body to the small limit', () => {
    const r = zwischen('if (/^\\/api\\/channels\\/ebay\\/deletion(?:\\?|$)/.test(req.url)) {', "req.on('end'");
    assert.match(r, /PUBLIC_BODY_SIZE/);
    assert.doesNotMatch(r, /MAX_BODY_SIZE/);
  });

  it('gives a request without a session the short deadline, before any route', () => {
    const h = hebeFunktion('handleRequest', SRC);
    const frist = h.indexOf('bodyDeadline(req, UNAUTH_BODY_MS)');
    assert.ok(frist > 0, 'handleRequest does not set the deadline');
    assert.ok(frist < h.indexOf("req.url.startsWith('/caldav')"), 'the deadline comes after the first route');
    assert.match(h.slice(0, frist), /checkAuth\(req\)/);
  });

  it('lifts it for CalDAV and /mcp once their credentials check out', () => {
    const caldav = hebeFunktion('caldavLogin', SRC);
    assert.ok(caldav.indexOf('req.liftBodyDeadline') > caldav.indexOf('refundLoginKdfToken(caldavIP)'));
    const mcp = zwischen("if (req.url === '/mcp' || req.url.startsWith('/mcp?')) {", 'checkMcpRate(req)');
    assert.ok(mcp.indexOf('req.liftBodyDeadline') > mcp.indexOf('if (!mcpAuth)'));
  });
});
