'use strict';
// The consent page says where access goes.
//
// POST /oauth/register is open to anyone and takes any client_name. The consent
// page showed that name and nothing else, so a registration called
// "Meistertracker iPhone" with a redirect to a stranger's server looked exactly
// like the real app, and one click on Allow sent an authorization code there.
// The page now shows the redirect URI's host, says plainly that access goes to
// it, and marks a client registered in the last 24 hours as new.
//
// The GET branch of /oauth/authorize is run here, cut out of server.js, against
// a real database.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');
const routeGet = (() => {
  const von = SRC.indexOf("if (req.url.startsWith('/oauth/authorize')) {");
  assert.ok(von > 0, 'the authorize route has moved');
  const bis = SRC.indexOf("if (req.method === 'POST')", von);
  assert.ok(bis > von, 'the GET branch no longer ends at the POST branch');
  return SRC.slice(von, bis) + '}';
})();
// What the fix brought in is lifted when it is there, so that on a tree
// without it the route runs as it stands and the test fails on the page.
const helfer = /^function oauthConsentTarget\(/m.test(SRC)
  ? [SRC.match(/^const OAUTH_NEW_CLIENT_MS = [^\n]*;/m)[0], hebeFunktion('oauthConsentTarget', SRC)].join('\n')
  : '';

const ERIKA = { user_id: 1, username: 'erika', role: 'admin' };
const STUNDE = 60 * 60 * 1000;

describe('the OAuth consent page', () => {
  let DIR, d, seite;

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_oauth_consent_'));
    d = db.openDb(path.join(DIR, 'test.db'));
    const handle = new Function(
      'db',
      'database',
      'checkAuth',
      'jsonErr',
      'log',
      `${helfer}
      return function (req, res) {
        ${routeGet}
      };`
    )(
      db,
      d,
      () => ERIKA,
      (res, code, msg) => {
        res.writeHead(code);
        res.end(JSON.stringify({ error: msg }));
      },
      () => {}
    );
    seite = (clientId, redirectUri) => {
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        state: 's'
      });
      let status = null;
      let html = '';
      handle(
        { method: 'GET', url: '/oauth/authorize?' + q, headers: {} },
        {
          writeHead(code) {
            status = code;
            return this;
          },
          end(t) {
            html = t || '';
          }
        }
      );
      assert.equal(status, 200, html);
      return html;
    };
    const anlegen = (id, name, uri, alterMs) => {
      db.registerOAuthClient(d, { clientId: id, clientName: name, redirectUris: [uri] });
      d.prepare('UPDATE oauth_clients SET created = ? WHERE client_id = ?').run(
        new Date(Date.now() - alterMs).toISOString(),
        id
      );
    };
    anlegen('verkleidet', 'Meistertracker iPhone', 'https://fremd.example.com/callback', STUNDE);
    anlegen('alt', 'MCP CLI Proxy', 'http://localhost:4416/oauth/callback', 72 * STUNDE);
    anlegen('alt-https', 'Kalender <b>App</b>', 'https://app.example.test/cb', 72 * STUNDE);
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  const ziel = (html) => {
    const m = html.match(/<span class="dest-host">([^<]*)<\/span>/);
    return m ? m[1] : null;
  };

  it('shows the host the access goes to, not only the name the registrant chose', () => {
    const html = seite('verkleidet', 'https://fremd.example.com/callback');
    assert.equal(ziel(html), 'fremd.example.com');
    assert.match(html, /access goes to/);
    assert.match(html, /proves nothing/);
  });

  it('marks a client registered in the last 24 hours as new', () => {
    assert.match(seite('verkleidet', 'https://fremd.example.com/callback'), /New app/);
  });

  it('does not mark an older client as new', () => {
    assert.doesNotMatch(seite('alt-https', 'https://app.example.test/cb'), /New app/);
  });

  it('says a loopback redirect stays on this computer', () => {
    const html = seite('alt', 'http://localhost:4416/oauth/callback');
    assert.equal(ziel(html), 'localhost:4416');
    assert.match(html, /an app on this computer/);
  });

  it('still escapes the name', () => {
    const html = seite('alt-https', 'https://app.example.test/cb');
    assert.ok(html.includes('Kalender &lt;b&gt;App&lt;/b&gt;'));
    assert.ok(!html.includes('<b>App</b>'));
  });
});

describe('oauthConsentTarget', () => {
  it('is there', () => {
    assert.ok(helfer, 'oauthConsentTarget is not in server.js');
  });

  it('draws the line at 24 hours, and calls an unknown age new', () => {
    if (!helfer) return;
    const f = new Function(helfer + '\nreturn oauthConsentTarget;')();
    const jetzt = Date.parse('2026-12-01T12:00:00Z');
    assert.equal(f('https://a.example.com/', '2026-11-30T12:00:01Z', jetzt).isNew, true);
    assert.equal(f('https://a.example.com/', '2026-11-30T11:59:59Z', jetzt).isNew, false);
    assert.equal(f('https://a.example.com/', null, jetzt).isNew, true);
    assert.equal(f('https://a.example.com:8443/x', null, jetzt).host, 'a.example.com:8443');
    assert.equal(f('kein url', null, jetzt).host, 'kein url');
  });
});
