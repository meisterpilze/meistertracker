'use strict';
// Abmelden, for everyone.
//
// The only logout button stood under Admin › Benutzer. The Admin entry is
// revealed by showAdminNav() for admins alone, so a user who is not one had no
// way out of the app: not on a desk, not on a phone. On a phone that is handed
// from one person to the next, that means the next person works under the
// first one's name.
//
// The button now also stands at the bottom of the menu, which is the sidebar on
// a desk and the sheet behind "Mehr" on a phone, with the name of whoever is
// signed in beside it. This file holds where it is, that nothing hides it, and
// what a tap does. Text and lifted functions, no browser.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hebe: hebeTeile, hebeFunktion } = require('./helpers/quelle');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');

function hebe(name) {
  const m = APP.match(new RegExp('\\n((?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\})'));
  assert.ok(m, name + '() not found in app.js');
  return m[1];
}

const FUSS = HTML.slice(HTML.indexOf('<div class="sb-footer">'), HTML.indexOf('</aside>'));
const KNOPF = (FUSS.match(/<button[^>]*id="sb-logout"[^>]*>/) || [''])[0];

describe('Abmelden: where it stands', () => {
  it('is in the foot of the menu, which every layout shows', () => {
    assert.ok(FUSS.length > 0, 'the foot of the sidebar was not found');
    assert.ok(KNOPF, 'no #sb-logout in the foot of the menu');
  });

  it('is there for everyone: nothing in the markup hides it', () => {
    // #n-settings beside it starts with display:none and is revealed for admins.
    assert.doesNotMatch(KNOPF, /display:\s*none|hidden/);
  });

  it('is not a page: it carries no data-page and no id of a nav entry', () => {
    // The search lists every .sb-btn[data-page] as a page, and the router clears
    // and sets "active" on entries by their page.
    assert.doesNotMatch(KNOPF, /data-page=|id="n-/);
  });

  it('says "Abmelden" in every language, and leaves room for the name', () => {
    assert.match(
      FUSS,
      /<span data-i18n="users\.logout">Abmelden<\/span\s*><span class="sb-logout-user" id="sb-logout-user"><\/span>/
    );
    for (const lang of ['de', 'en', 'pt']) {
      const window = {};
      new Function('window', fs.readFileSync(path.join(ROOT, 'lang', lang + '.js'), 'utf8'))(window);
      assert.ok(window.LANG[lang]['users.logout'], lang + ': users.logout is missing');
    }
  });

  it('is not hidden by the stylesheet, on a desk or on a phone', () => {
    const hidden = [...CSS.matchAll(/([^{}]*\.sb-(?:footer|logout)\b[^{}]*)\{([^}]*)\}/g)].filter(
      (m) => !/sb-logout-user/.test(m[1]) && /display:\s*none/.test(m[2])
    );
    assert.deepEqual(
      hidden.map((m) => m[1].trim()),
      []
    );
  });

  it('keeps the button under Admin › Benutzer', () => {
    assert.match(HTML, /<button id="btn-43"[^>]*data-i18n="users\.logout"/);
  });
});

describe('Abmelden: what a tap does', () => {
  it('asks about unsaved work first, then signs out', () => {
    assert.match(
      APP,
      /\$\('sb-logout'\)\.addEventListener\('click', \(\) => \{\s*if \(mayLeavePage\(\)\) doLogout\(\);\s*\}\);/
    );
  });

  it('signs out on the server and goes to the login page', () => {
    // Only once the server has said yes: see "without a connection" below.
    assert.match(hebe('sendLogout'), /fetch\('\/api\/auth\/logout', \{ method: 'POST' \}\)/);
    assert.match(hebe('finishLogout'), /if \(await sendLogout\(\)\) \{[^}]*window\.location\.href = '\/login\.html'/);
    assert.match(hebe('doLogout'), /await finishLogout\(true\);/);
  });
});

describe('Abmelden: who is signed in', () => {
  const zeige = (currentUser) => {
    const el = { textContent: 'vorher' };
    new Function('document', 'currentUser', hebe('showLogoutName') + '\nshowLogoutName();')(
      { getElementById: (id) => (id === 'sb-logout-user' ? el : null) },
      currentUser
    );
    return el.textContent;
  };

  it('writes the name beside the button', () => {
    assert.equal(zeige({ username: 'erika', role: 'user' }), 'erika');
  });

  it('writes nothing before anyone is known', () => {
    assert.equal(zeige(null), '');
  });

  it('is filled when the user is loaded', () => {
    assert.match(hebe('loadCurrentUser'), /showAdminNav\(\);\s*showLogoutName\(\);/);
  });
});

// Abmelden without a connection.
//
// The session cookie is HttpOnly, so only the server can end the session. A tap
// on "Abmelden" offline never reached it: the service worker answered the POST
// with 503, the page went to the login page all the same, and the login page
// found the session still valid and forwarded straight back into the app. On a
// shared tablet the next person then worked under the previous one's name, for
// as long as the session lasts (seven days).
//
// Now the login page comes only after the server has said yes. Until then the
// logout is owed: a flag in localStorage that the app and the login page both
// read, and send first.
describe('Abmelden: without a connection', () => {
  const KEY = 'mt-logout-pending';

  function speicher(start) {
    const m = new Map(Object.entries(start || {}));
    return {
      m,
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k)
    };
  }

  // The page's half: doLogout and what it calls, against a server that answers
  // or does not. `antwort` is what the next logout POST gets: 'ok', a status
  // the service worker made up (503), or 'weg' for a rejected fetch.
  function seite(start) {
    const localStorage = speicher(start);
    const posts = [];
    const toasts = [];
    const timer = [];
    const window = {
      location: { href: '/' },
      hoerer: {},
      addEventListener(typ, fn) {
        (this.hoerer[typ] = this.hoerer[typ] || []).push(fn);
      }
    };
    let antwort = 'weg';
    const fetch = async (url, opts) => {
      posts.push((opts && opts.method) + ' ' + url);
      if (antwort === 'weg') throw new TypeError('Failed to fetch');
      return { ok: antwort === 'ok', status: antwort === 'ok' ? 200 : antwort };
    };
    const api = new Function(
      'fetch',
      'localStorage',
      'window',
      'toast',
      't',
      'loadLang',
      'setInterval',
      'clearInterval',
      `
      let currentLang = 'de';
      ${hebeTeile([
        [/^const LOGOUT_PENDING_KEY = .*$/m, 'LOGOUT_PENDING_KEY'],
        [/^const LOGOUT_RETRY_MS = .*$/m, 'LOGOUT_RETRY_MS'],
        [/^let _logoutRetryTimer = .*$/m, '_logoutRetryTimer']
      ])}
      ${['logoutPending', 'sendLogout', 'finishLogout', 'doLogout'].map((n) => hebeFunktion(n)).join('\n')}
      return { doLogout, finishLogout, logoutPending };`
    )(
      fetch,
      localStorage,
      window,
      (msg, kind) => toasts.push([msg, kind]),
      (k) => k,
      async () => {},
      (fn, ms) => timer.push({ fn, ms }) && timer.length,
      () => {}
    );
    return {
      api,
      posts,
      toasts,
      timer,
      window,
      localStorage,
      antworte: (a) => (antwort = a)
    };
  }
  const ruhe = () => new Promise((r) => setImmediate(r));

  it('goes to the login page once the server has ended the session, and owes nothing', async () => {
    const s = seite();
    s.antworte('ok');
    await s.api.doLogout();
    assert.deepEqual(s.posts, ['POST /api/auth/logout']);
    assert.equal(s.window.location.href, '/login.html');
    assert.equal(s.localStorage.getItem(KEY), null);
    assert.deepEqual(s.toasts, []);
  });

  for (const [wie, antwort] of [
    ['the fetch fails', 'weg'],
    ['the service worker answers 503', 503]
  ]) {
    it('stays signed in and says so when ' + wie, async () => {
      const s = seite();
      s.antworte(antwort);
      await s.api.doLogout();
      await ruhe();
      assert.equal(s.window.location.href, '/', 'no login page that forwards straight back');
      assert.equal(s.localStorage.getItem(KEY), '1', 'the logout is owed');
      assert.deepEqual(s.toasts, [['users.logoutOffline', 'err']]);
    });
  }

  it('sends it again when the network is back, and then goes to the login page', async () => {
    const s = seite();
    await s.api.doLogout();
    await ruhe();
    assert.equal(s.timer.length, 1, 'tried again every few seconds: onLine stays true when only the server is gone');
    assert.equal((s.window.hoerer.online || []).length, 1);
    // Still nothing: tried again, quietly.
    await s.timer[0].fn();
    assert.equal(s.window.location.href, '/');
    assert.equal(s.toasts.length, 1, 'said once, not every few seconds');
    s.antworte('ok');
    await s.window.hoerer.online[0]({ type: 'online' });
    assert.equal(s.window.location.href, '/login.html');
    assert.equal(s.localStorage.getItem(KEY), null);
    assert.equal(s.posts.length, 3);
  });

  it('a second tap says it again, without a second timer', async () => {
    const s = seite();
    await s.api.doLogout();
    await s.api.doLogout();
    await ruhe();
    assert.equal(s.toasts.length, 2);
    assert.equal(s.timer.length, 1);
    assert.equal(s.window.hoerer.online.length, 1);
  });

  it('the app sends an owed logout first thing when it opens', () => {
    const start = APP.slice(APP.indexOf('\ninitEventListeners();\nsbSyncInert();'));
    assert.match(start.slice(0, 400), /if \(logoutPending\(\)\) finishLogout\(true\);\s*loadCurrentUser\(\);/);
  });

  for (const lang of ['de', 'en', 'pt']) {
    it(lang + ' says that signing out needs a connection', () => {
      const window = {};
      new Function('window', fs.readFileSync(path.join(ROOT, 'lang', lang + '.js'), 'utf8'))(window);
      assert.ok(window.LANG[lang]['users.logoutOffline'], lang + ': users.logoutOffline is missing');
    });
  }
});

// The login page's half. It forwarded into the app whenever /api/auth/me said
// yes; with a logout owed, that yes belongs to whoever signed out.
describe('Login page: an owed logout comes first', () => {
  const LOGIN = fs.readFileSync(path.join(ROOT, 'login.js'), 'utf8');
  const KEY = 'mt-logout-pending';

  async function oeffne({ owed, logout, me = 200, login = 200 }) {
    const m = new Map(owed ? [[KEY, '1']] : []);
    const localStorage = {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k)
    };
    const calls = [];
    const antworten = { logout: [].concat(logout), me: [].concat(me) };
    const fetch = async (url, opts) => {
      calls.push(((opts && opts.method) || 'GET') + ' ' + url);
      if (url === '/api/auth/logout') {
        const a = antworten.logout.length > 1 ? antworten.logout.shift() : antworten.logout[0];
        if (a === 'weg') throw new TypeError('Failed to fetch');
        return { ok: a === 200, status: a, json: async () => ({}) };
      }
      if (url === '/api/auth/me') {
        const a = antworten.me.length > 1 ? antworten.me.shift() : antworten.me[0];
        return { ok: a === 200, status: a, json: async () => ({}) };
      }
      if (url === '/api/auth/setup-required') return { ok: true, json: async () => ({ setupRequired: false }) };
      if (url === '/api/auth/login') return { ok: login === 200, status: login, json: async () => ({}) };
      throw new Error('unexpected ' + url);
    };
    const els = {};
    const el = () => ({
      style: {},
      textContent: '',
      value: '',
      classList: { add() {}, remove() {} },
      addEventListener(typ, fn) {
        this['on' + typ] = fn;
      }
    });
    const document = { getElementById: (id) => (els[id] = els[id] || el()) };
    const window = { location: { href: '/login.html', search: '', origin: 'https://example.com' } };
    await new Function('document', 'window', 'fetch', 'localStorage', 'return ' + LOGIN.trim())(
      document,
      window,
      fetch,
      localStorage
    );
    return { calls, window, els, m, feld: document.getElementById };
  }

  it('without anything owed, forwards a valid session into the app as before', async () => {
    const s = await oeffne({ owed: false });
    assert.deepEqual(s.calls, ['GET /api/auth/me']);
    assert.equal(s.window.location.href, '/');
  });

  it('sends the owed logout before asking who is signed in', async () => {
    const s = await oeffne({ owed: true, logout: 200, me: 401 });
    assert.deepEqual(s.calls.slice(0, 2), ['POST /api/auth/logout', 'GET /api/auth/me']);
    assert.equal(s.m.get(KEY), undefined, 'settled');
    assert.equal(s.window.location.href, '/login.html');
  });

  for (const logout of ['weg', 503]) {
    it('does not forward while the logout is owed and cannot be sent (' + logout + ')', async () => {
      const s = await oeffne({ owed: true, logout, me: 200 });
      assert.equal(s.window.location.href, '/login.html', 'forwarded under the old session');
      assert.ok(!s.calls.includes('GET /api/auth/me'));
      assert.equal(s.m.get(KEY), '1');
      assert.equal(s.els.error.style.display, 'block', 'and says why');
    });
  }

  it('a new login tries the owed logout first, and leaves nothing owed behind it', async () => {
    const s = await oeffne({ owed: true, logout: ['weg', 200], me: 200 });
    s.feld('username').value = 'max';
    s.feld('password').value = 'testpass123';
    await s.els.form.onsubmit({ preventDefault() {} });
    const i = s.calls.indexOf('POST /api/auth/login');
    assert.ok(i > 0, 'logged in');
    assert.equal(s.calls[i - 1], 'POST /api/auth/logout', 'the old session ended first');
    assert.equal(s.m.get(KEY), undefined);
    assert.equal(s.window.location.href, '/');
  });

  it('a login that replaces the cookie leaves nothing owed, even if the logout never went through', async () => {
    // The new cookie replaces the old one in this browser, so an owed logout
    // sent afterwards would end the new session instead.
    const s = await oeffne({ owed: true, logout: ['weg', 503], me: 200 });
    s.feld('username').value = 'max';
    s.feld('password').value = 'testpass123';
    await s.els.form.onsubmit({ preventDefault() {} });
    assert.ok(s.calls.includes('POST /api/auth/login'));
    assert.equal(s.m.get(KEY), undefined);
    assert.equal(s.window.location.href, '/');
  });
});
