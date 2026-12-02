'use strict';
// What a click on a link to another site tells that site about the instance.
//
// The server sent "Referrer-Policy: strict-origin-when-cross-origin", so every
// request from the app to another site carried the instance's origin in its
// Referer: the shop's order page in Billbee, a supplier's site, duckdns.org.
// The links themselves had noopener but not noreferrer. An instance's address
// is not something to hand out (CLAUDE.md), and a Referer hands it to every
// site linked from the app.
//
// Now the policy is same-origin, and every link that opens another site in a
// new tab carries noreferrer as well, for a browser that does not honour the
// header for it.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, quelle } = require('./helpers/quelle');

const SRV = quelle('server.js');
const APP = quelle('app.js');

describe('Referrer-Policy', () => {
  it('sends the Referer only to the instance itself', () => {
    const a = SRV.indexOf('// ── Security headers ──');
    const b = SRV.indexOf('// ── Well-known CalDAV discovery', a);
    assert.ok(a > 0 && b > a, 'the security header block moved — this test needs to follow it');
    const kopf = {};
    new Function('req', 'res', 'protocol', 'requestIsHttps', SRV.slice(a, b))(
      { url: '/', headers: {} },
      { setHeader: (k, v) => (kopf[k] = v) },
      'https',
      () => true
    );
    assert.equal(kopf['Referrer-Policy'], 'same-origin');
  });
});

describe('links that open another site', () => {
  // Every <a target="_blank"> the app writes, in the markup, the code and the
  // translations (lang/*.js carries the duckdns.org link in a sentence).
  const quellen = ['index.html', 'app.js', 'lang/de.js', 'lang/en.js', 'lang/pt.js'].map((f) => [
    f,
    fs.readFileSync(path.join(ROOT, f), 'utf8')
  ]);
  const links = [];
  for (const [f, src] of quellen) {
    for (const m of src.matchAll(/<a\b[^>]*\btarget="_blank"[^>]*>/g)) {
      const href = (m[0].match(/\bhref="([^"]*)"/) || [])[1];
      const rel = (m[0].match(/\brel="([^"]*)"/) || [])[1] || '';
      links.push({ f, href, rel: rel.split(/\s+/), tag: m[0] });
    }
  }

  // The app's own files open in a new tab too: a label PDF, a photo. They stay
  // on the instance, so a Referer to it tells it nothing. Which variables those
  // are is checked below, so a renamed one does not pass as own by accident.
  const eigen = (href) => /^\/(?!\/)/.test(href) || href === '${pdf}' || href.startsWith('${esc(url)}');

  it('finds the links (the pattern still matches)', () => {
    assert.ok(links.length >= 8, 'only ' + links.length + ' links found');
    assert.ok(links.some((l) => !eigen(l.href)));
  });

  it('every link to another site carries noopener and noreferrer', () => {
    const ohne = links.filter((l) => !eigen(l.href) && !(l.rel.includes('noopener') && l.rel.includes('noreferrer')));
    assert.deepEqual(
      ohne.map((l) => l.f + ': ' + l.tag),
      []
    );
  });

  it('what counts as the app’s own is built from its own paths', () => {
    assert.match(APP, /const pdf = '\/api\/ship\/label\/' \+ r\.id \+ '\/pdf';/);
    assert.match(APP, /const url = '\/api\/experiments\/' \+ v\.id \+ '\/photos\/' \+ encodeURIComponent\(f\.uuid\);/);
  });
});
