'use strict';
// How much a CalDAV client may put into a calendar, and how much reading it
// back may cost.
//
// Every account may write into the shared calendars (checkCalendarAccess), and
// a PUT was limited only per file, to CALDAV_MAX_ICS_BYTES: a worker could
// write file after file until the disk was full. The calendar page's import
// then read all of them with readFileSync on every visit, and a calendar-query
// REPORT built one string of every file in the calendar, whatever that came to.
//
// Now a PUT that would take a calendar past CALDAV_MAX_FILES or
// CALDAV_MAX_CALENDAR_BYTES, or the disk below the floor the small photos
// keep, is answered 507 before anything is written. The import reads
// asynchronously and stops at CALDAV_IMPORT_MAX_BYTES; a REPORT stops at
// CALDAV_REPORT_MAX_BYTES and says so with a 507 entry, as WebDAV does for a
// truncated answer.
//
// The helpers are lifted out of server.js and run against a temp folder.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { quelle, hebeFunktion } = require('./helpers/quelle');

const SRC = quelle('server.js');
const photoCap = require('../scripts/photo-cap.js');

function konstante(name) {
  const m = SRC.match(new RegExp('^const ' + name + ' = [^\\n]*;', 'm'));
  assert.ok(m, name + ' is gone from server.js');
  return m[0];
}

const ics = (uid, pad = 0) =>
  'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:' +
  uid +
  '\r\nDTSTART;VALUE=DATE:20261201\r\nSUMMARY:Termin ' +
  uid +
  '\r\n' +
  'X-PAD:' +
  'x'.repeat(pad) +
  '\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

// opts: the limits and the free-space floor, small enough to reach in a test.
function laden(CAL_DIR, opts = {}) {
  const logs = [];
  const api = new Function(
    'fs',
    'path',
    'photoCap',
    'CAL_DIR',
    'log',
    'grenzen',
    `
    const PHOTO_SMALL_MIN_FREE_BYTES = grenzen.frei;
    const CALDAV_MAX_FILES = grenzen.dateien;
    const CALDAV_MAX_CALENDAR_BYTES = grenzen.bytes;
    const CALDAV_REPORT_MAX_BYTES = grenzen.bericht;
    const CALDAV_IMPORT_MAX_BYTES = grenzen.einlesen;
    ${konstante('CALDAV_MAX_ICS_BYTES')}
    ${konstante('ICS_ITEM_COMPONENTS')}
    ${konstante('CALDAV_USAGE_REFRESH_MS')}
    const caldavUsage = new Map();
    const _icsTooBigLogged = new Set();
    const _caldavImportCutLogged = { at: 0 };
    const CALDAV_CATEGORY_CALS = { meetings: {} };
    const db = { caldavSlug: (u) => u };
    ${[
      'unfoldIcs',
      'parseIcsLine',
      'parseIcsComponents',
      'readCalendarObject',
      'icsProp',
      'icsValue',
      'icsText',
      'icsMaster',
      'icsAppType',
      'icsDateTime'
    ]
      .filter((n) => new RegExp('^function ' + n + '\\(', 'm').test(SRC))
      .map((n) => hebeFunktion(n, SRC))
      .join('\n')}
    ${hebeFunktion('caldavCalendarUsage', SRC)}
    ${hebeFunktion('caldavRoomFor', SRC)}
    ${hebeFunktion('readReportFiles', SRC)}
    ${hebeFunktion('readCaldavImport', SRC)}
    return { caldavCalendarUsage, caldavRoomFor, readReportFiles, readCaldavImport, caldavUsage };
    `
  )(fs, path, photoCap, CAL_DIR, (level, msg, meta) => logs.push({ level, msg, meta }), {
    frei: opts.frei ?? 0,
    dateien: opts.dateien ?? 10000,
    bytes: opts.bytes ?? 32 * 1024 * 1024,
    bericht: opts.bericht ?? 64 * 1024 * 1024,
    einlesen: opts.einlesen ?? 64 * 1024 * 1024
  });
  return { ...api, logs };
}

describe('room in a calendar for a PUT', () => {
  let CAL_DIR, dir;
  beforeEach(() => {
    CAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_calroom_'));
    dir = path.join(CAL_DIR, 'meetings');
    fs.mkdirSync(dir);
  });
  afterEach(() => fs.rmSync(CAL_DIR, { recursive: true, force: true }));

  it('takes a new file while there is room', () => {
    const t = laden(CAL_DIR, { dateien: 3 });
    fs.writeFileSync(path.join(dir, 'a.ics'), ics('a'));
    assert.equal(t.caldavRoomFor('meetings', dir, 'b.ics', 500), null);
  });

  it('refuses a new file past the number a calendar may hold', () => {
    const t = laden(CAL_DIR, { dateien: 3 });
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(dir, n + '.ics'), ics(n));
    assert.match(t.caldavRoomFor('meetings', dir, 'd.ics', 500), /files/);
    // Replacing one of them adds no file.
    assert.equal(t.caldavRoomFor('meetings', dir, 'a.ics', 500), null);
  });

  it('refuses what would take the calendar past its bytes, counting what the file replaces', () => {
    const t = laden(CAL_DIR, { bytes: 4000 });
    fs.writeFileSync(path.join(dir, 'a.ics'), ics('a', 2500));
    assert.match(t.caldavRoomFor('meetings', dir, 'b.ics', 2000), /bytes/);
    // The same file, a little larger, still fits: its old size goes.
    assert.equal(t.caldavRoomFor('meetings', dir, 'a.ics', 3000), null);
  });

  it('keeps count of its own writes between two looks at the folder', () => {
    const t = laden(CAL_DIR, { dateien: 2 });
    t.caldavRoomFor('meetings', dir, 'a.ics', 100);
    // handlePut writes, then the next PUT asks before the folder is read again.
    fs.writeFileSync(path.join(dir, 'a.ics'), ics('a'));
    t.caldavUsage.get('meetings').files++;
    fs.writeFileSync(path.join(dir, 'b.ics'), ics('b'));
    t.caldavUsage.get('meetings').files++;
    assert.match(t.caldavRoomFor('meetings', dir, 'c.ics', 100), /files/);
  });

  it('keeps the disk above the floor the small photos keep', () => {
    const t = laden(CAL_DIR, { frei: Number.MAX_SAFE_INTEGER });
    assert.match(t.caldavRoomFor('meetings', dir, 'a.ics', 100), /disk/);
    assert.ok(
      t.logs.some((l) => l.level === 'warn'),
      'a refused write is logged'
    );
  });
});

describe('reading files for a REPORT', () => {
  let CAL_DIR;
  beforeEach(() => (CAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_calreport_'))));
  afterEach(() => fs.rmSync(CAL_DIR, { recursive: true, force: true }));

  it('reads them all, in order, while they fit', async () => {
    const t = laden(CAL_DIR);
    const pfade = ['a', 'b', 'c'].map((n) => {
      fs.writeFileSync(path.join(CAL_DIR, n + '.ics'), ics(n));
      return path.join(CAL_DIR, n + '.ics');
    });
    pfade.splice(1, 0, path.join(CAL_DIR, 'weg.ics'));
    const r = await t.readReportFiles(pfade);
    assert.equal(r.full, false);
    assert.equal(r.contents.length, 4);
    assert.equal(r.contents[1], null, 'a file that vanished is null, in its place');
    assert.match(r.contents[3], /UID:c/);
  });

  it('stops before the answer passes its cap, and says so', async () => {
    const t = laden(CAL_DIR, { bericht: 5000 });
    const pfade = [];
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(CAL_DIR, i + '.ics'), ics(String(i), 1500));
      pfade.push(path.join(CAL_DIR, i + '.ics'));
    }
    const r = await t.readReportFiles(pfade);
    assert.equal(r.full, true);
    assert.ok(r.contents.length < 10 && r.contents.length >= 1, r.contents.length + ' files read');
    assert.ok(r.contents.reduce((s, c) => s + c.length, 0) <= 5000);
  });
});

describe('the calendar import', () => {
  let CAL_DIR;
  beforeEach(() => {
    CAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_calimport_'));
    fs.mkdirSync(path.join(CAL_DIR, 'meetings'));
    fs.mkdirSync(path.join(CAL_DIR, 'max'));
  });
  afterEach(() => fs.rmSync(CAL_DIR, { recursive: true, force: true }));

  it('reads the events of the calendars the caller may see', async () => {
    fs.writeFileSync(path.join(CAL_DIR, 'meetings', 'a.ics'), ics('a'));
    fs.writeFileSync(path.join(CAL_DIR, 'max', 'b.ics'), ics('b'));
    const t = laden(CAL_DIR);
    const fuerErika = await t.readCaldavImport({ username: 'erika', role: 'user' });
    assert.deepEqual(
      fuerErika.map((e) => e.uid),
      ['a']
    );
    const fuerMax = await t.readCaldavImport({ username: 'max', role: 'user' });
    assert.deepEqual(fuerMax.map((e) => e.uid).sort(), ['a', 'b']);
    assert.equal(fuerMax.find((e) => e.uid === 'a').summary, 'Termin a');
  });

  it('stops reading at its byte cap', async () => {
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(CAL_DIR, 'meetings', i + '.ics'), ics(String(i), 1000));
    const t = laden(CAL_DIR, { einlesen: 5000 });
    const r = await t.readCaldavImport({ username: 'erika', role: 'admin' });
    assert.ok(r.length >= 1 && r.length < 20, r.length + ' events read');
    assert.ok(t.logs.some((l) => l.level === 'warn' && /import/i.test(l.msg)));
  });

  it('reads without blocking the thread', () => {
    const f = hebeFunktion('readCaldavImport', SRC);
    assert.doesNotMatch(f, /readFileSync|readdirSync|statSync/);
  });
});

describe('where server.js uses them', () => {
  it('asks for room before a PUT writes, and answers 507 without it', () => {
    const put = hebeFunktion('handlePut', SRC);
    const frage = put.indexOf('caldavRoomFor(');
    assert.ok(frage > 0 && frage < put.indexOf('fs.writeFileSync(filePath, body'), 'room is asked after the write');
    assert.match(put.slice(frage, frage + 400), /507/);
  });

  it('reads REPORT files through the cap, in both branches', () => {
    const r = hebeFunktion('handleReport', SRC);
    assert.equal((r.match(/readReportFiles\(/g) || []).length, 2);
    assert.doesNotMatch(r, /Promise\.all\(\s*(targets|files)\.map/);
    assert.match(r, /507 Insufficient Storage/);
  });

  it('serves the import from readCaldavImport', () => {
    const a = SRC.indexOf("req.url === '/api/caldav/import'");
    assert.match(SRC.slice(a, a + 600), /readCaldavImport\(req\.authUser\)/);
  });
});
