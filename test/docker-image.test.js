'use strict';
// Whether the container can actually start.
//
// The Dockerfile's COPY list named server.js, db.js, app.js and mcp-server.js
// and stopped there. server.js also requires channels.js, harvest-feed.js and
// shipping.js at the top level, and none of the three was in the image. The
// build succeeded — nothing in a Docker build resolves a require — and
// `docker run` exited immediately with MODULE_NOT_FOUND.
//
// That is the failure mode worth testing: it is invisible until deploy, and the
// list is edited by hand every time a module is added. So rather than pinning
// the three names that were missing, this walks the require graph from the
// entry point and checks every local module against what the image contains.
// Building the image in CI would catch it too, at rather more than a
// millisecond.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DOCKERFILE = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');

// .dockerignore applies before any COPY: a path it excludes is not in the
// build context at all, so COPY of a directory copies what is left of it, or
// fails when nothing is. It excluded `scripts` while the Dockerfile copied
// scripts/ and server.js requires a dozen modules from there, so the image
// could not be built. This reads it the way Docker does for the plain patterns
// the file uses: each pattern matched against the path and each of its
// parents, `*` within one segment, `**` across segments, `!` re-including, the
// last matching line deciding.
const DOCKERIGNORE = fs.existsSync(path.join(ROOT, '.dockerignore'))
  ? fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
  : '';

function ignoreRules(text) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1).trim();
    line = line.replace(/^\.?\//, '').replace(/\/+$/, '');
    if (!line) continue;
    let re = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '*' && line[i + 1] === '*') {
        re += '.*';
        i++;
        if (line[i + 1] === '/') i++;
      } else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    rules.push({ negate, re: new RegExp('^' + re + '$') });
  }
  return rules;
}

const IGNORE_RULES = ignoreRules(DOCKERIGNORE);

/** Whether the build context leaves `rel` (relative to the repo root) out. */
function dockerIgnored(rel, rules = IGNORE_RULES) {
  const parts = rel.split('/');
  let ignored = false;
  for (const rule of rules) {
    for (let n = 1; n <= parts.length; n++) {
      if (rule.re.test(parts.slice(0, n).join('/'))) {
        ignored = !rule.negate;
        break;
      }
    }
  }
  return ignored;
}

/** Paths the image ends up containing, as written in the COPY lines. */
function copiedPaths() {
  const out = new Set();
  for (const line of DOCKERFILE.split('\n')) {
    const m = line.match(/^COPY\s+(.+)$/);
    if (!m) continue;
    const parts = m[1].trim().split(/\s+/);
    parts.pop(); // the destination
    for (const p of parts) out.add(p.replace(/\/$/, ''));
  }
  return out;
}

/** Local modules reachable from `entry`, transitively. Relative to the repo root. */
function localRequires(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');
    for (const m of src.matchAll(/require\('(\.[^']+)'\)/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (!target.endsWith('.json')) queue.push(target);
      else seen.add(target);
    }
  }
  seen.delete(entry);
  return [...seen];
}

describe('the Dockerfile copies everything the server needs', () => {
  const copied = copiedPaths();
  const covered = (rel) => copied.has(rel) || copied.has(path.posix.dirname(rel));

  it('copies the entry point itself', () => {
    assert.ok(copied.has('server.js'));
    assert.match(DOCKERFILE, /CMD \["node", "server\.js"\]/);
  });

  for (const rel of localRequires('server.js')) {
    it('copies ' + rel, () => {
      assert.ok(fs.existsSync(path.join(ROOT, rel)), rel + ' is required but not in the repository');
      assert.ok(covered(rel), rel + ' is required by the server but never COPYed into the image');
      assert.ok(!dockerIgnored(rel), rel + ' is required by the server but excluded by .dockerignore');
    });
  }

  it('the three that were missing are named explicitly', () => {
    // Belt and braces: if the graph walk above ever stops finding them (a
    // dynamic require, a refactor into a directory), this still fails.
    for (const f of ['channels.js', 'harvest-feed.js', 'shipping.js']) {
      assert.ok(copied.has(f), f + ' is back out of the image');
    }
  });

  it('copies the static files the server serves by name', () => {
    const SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const staticBlock = SRC.slice(SRC.indexOf('// Static files'), SRC.indexOf('// Path traversal protection'));
    for (const m of staticBlock.matchAll(/path\.join\(DIR, '([^']+)'\)/g)) {
      assert.ok(copied.has(m[1]) || copied.has(path.posix.dirname(m[1])), m[1] + ' is served but not in the image');
    }
  });

  it('reads .dockerignore the way Docker does, for the patterns it uses', () => {
    const rules = ignoreRules('# a comment\nnode_modules\n*.db\nscripts/\n!scripts/keep.js\ndocs/**/*.md\n');
    assert.ok(dockerIgnored('node_modules', rules));
    assert.ok(dockerIgnored('node_modules/x/index.js', rules), 'an excluded directory excludes its contents');
    assert.ok(dockerIgnored('meistertracker.db', rules));
    assert.ok(!dockerIgnored('lib/x.db', rules), '`*` does not cross a directory');
    assert.ok(dockerIgnored('scripts/drop.js', rules));
    assert.ok(!dockerIgnored('scripts/keep.js', rules), '`!` re-includes');
    assert.ok(dockerIgnored('docs/a/b/c.md', rules));
    assert.ok(!dockerIgnored('server.js', rules));
  });

  it('.dockerignore excludes nothing the Dockerfile COPYs', () => {
    for (const p of copiedPaths()) {
      assert.ok(!dockerIgnored(p), p + ' is COPYed by the Dockerfile but excluded by .dockerignore');
    }
  });

  it('.dockerignore keeps every ./scripts module server.js requires', () => {
    const SRC = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const fromScripts = [...SRC.matchAll(/require\('\.\/(scripts\/[^']+)'\)/g)].map((m) => m[1]);
    assert.ok(fromScripts.length > 0, 'server.js no longer requires anything from scripts/; update this test');
    for (const rel of localRequires('server.js')) {
      if (!rel.startsWith('scripts/')) continue;
      if (!fromScripts.includes(rel)) fromScripts.push(rel);
    }
    for (const rel of fromScripts) {
      assert.ok(fs.existsSync(path.join(ROOT, rel)), rel + ' is required but not in the repository');
      assert.ok(covered(rel), rel + ' is required but never COPYed into the image');
      assert.ok(!dockerIgnored(rel), rel + ' is required by the server but excluded by .dockerignore');
    }
  });

  // server.js listens on 127.0.0.1 when TRUST_PROXY is set and HOST is not.
  // Inside a container that is the container's own loopback: the published
  // port, and the proxy in front of it, reach nothing, while the HEALTHCHECK,
  // which asks from inside, still says healthy. So the image sets HOST.
  it('listens where a published port reaches it, also with TRUST_PROXY', () => {
    const env = {};
    for (const m of DOCKERFILE.matchAll(/^ENV (\w+)=(\S+)$/gm)) env[m[1]] = m[2];
    assert.ok(DOCKERFILE.indexOf('\nENV HOST=') < DOCKERFILE.indexOf('CMD ['), 'ENV HOST has to come before CMD');
    const zeile = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').match(/^const HOST =[\s\S]*?;$/m);
    assert.ok(zeile, 'const HOST has moved');
    const host = new Function('process', zeile[0] + '\nreturn HOST;')({ env: { ...env, TRUST_PROXY: 'true' } });
    assert.equal(host, '0.0.0.0');
  });

  it('still runs as a non-root user', () => {
    assert.match(DOCKERFILE, /adduser/);
    assert.match(DOCKERFILE, /^USER app$/m);
    assert.ok(DOCKERFILE.indexOf('\nUSER app') < DOCKERFILE.indexOf('CMD ['), 'USER has to come before CMD');
  });
});
