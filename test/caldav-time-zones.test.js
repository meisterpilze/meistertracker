'use strict';
// A time a calendar app sends in UTC or in another time zone is the time it is
// in Berlin.
//
// The app keeps every task and event time as a Berlin wall clock and writes it
// that way: floating DUE times, DTSTART;TZID=Europe/Berlin. The CalDAV PUT read
// the clock as written, whatever stood around it. A calendar app that saves its
// times in UTC sent DUE:20261203T230000Z for a task due at midnight, and the
// task came back due at 23:00 the day before: an hour off in winter, two in
// summer, and a day early in the late evening. A TZID other than Berlin was
// ignored the same way.
//
// icsDateTime now converts a value ending in Z, and one with a TZID Intl knows,
// to Europe/Berlin. A floating time, a Berlin TZID and a whole day stay as they
// are, and so does a TZID Intl does not know.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db.js');
const { quelle, hebeFunktion, hebeKonstante } = require('./helpers/quelle');

const SRC = quelle('server.js');
const konstante = (name) => {
  const m = SRC.match(new RegExp('^const ' + name + ' = [^\\n]*;', 'm'));
  assert.ok(m, name + ' has moved');
  return m[0];
};
// The helpers the conversion brought in, and the formatter cache they share,
// lifted when they are there; without them icsDateTime runs as it stands, and
// the test fails on what it reads.
const vielleicht = (name) => (new RegExp('^function ' + name + '\\(', 'm').test(SRC) ? hebeFunktion(name, SRC) : '');
const zonen = () =>
  [
    /^const _zoneClocks = /m.test(SRC) ? konstante('_zoneClocks') : '',
    ...['_wallClockIn', '_berlinFromZone'].map(vielleicht)
  ].join('\n');

const LESER = [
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
];

const ics = (...zeilen) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...zeilen, 'END:VCALENDAR'].join('\r\n') + '\r\n';

describe('icsDateTime reads a time in UTC or another zone as Berlin time', () => {
  let lies;
  before(() => {
    const r = new Function(
      [konstante('ICS_ITEM_COMPONENTS'), ...LESER.map((n) => hebeFunktion(n, SRC)), zonen()].join('\n') +
        '\nreturn { readCalendarObject, unfoldIcs, icsDateTime };'
    )();
    // DUE of a VTODO, or any other property, as icsDateTime reads it.
    lies = (zeile, name = 'DUE') => {
      const obj = r.readCalendarObject(r.unfoldIcs(ics('BEGIN:VTODO', 'UID:t-1', zeile, 'END:VTODO')));
      const t = r.icsDateTime(obj.items[0], name);
      return t && { date: t.date, time: t.time, allDay: t.allDay };
    };
  });
  const um = (date, time) => ({ date, time, allDay: false });

  it('a UTC time in winter is an hour later, and a late one the next day', () => {
    assert.deepEqual(lies('DUE:20261203T080000Z'), um('2026-12-03', '09:00'));
    assert.deepEqual(lies('DUE:20261203T230000Z'), um('2026-12-04', '00:00'));
  });

  it('a UTC time in summer is two hours later', () => {
    assert.deepEqual(lies('DUE:20260715T070000Z'), um('2026-07-15', '09:00'));
    assert.deepEqual(lies('DUE:20260715T223000Z'), um('2026-07-16', '00:30'));
  });

  it('across the spring change', () => {
    // 29 March 2026: 02:00 CET becomes 03:00 CEST, at 01:00 UTC.
    assert.deepEqual(lies('DUE:20260329T005900Z'), um('2026-03-29', '01:59'));
    assert.deepEqual(lies('DUE:20260329T010000Z'), um('2026-03-29', '03:00'));
  });

  it('across the autumn change, where Berlin passes 02:30 twice', () => {
    // 25 October 2026: 03:00 CEST becomes 02:00 CET, at 01:00 UTC.
    assert.deepEqual(lies('DUE:20261025T003000Z'), um('2026-10-25', '02:30'));
    assert.deepEqual(lies('DUE:20261025T013000Z'), um('2026-10-25', '02:30'));
    assert.deepEqual(lies('DUE:20261025T020000Z'), um('2026-10-25', '03:00'));
  });

  it('a time in another zone, with that zone’s own summer time', () => {
    // New York is six hours behind Berlin in December and in July.
    assert.deepEqual(lies('DUE;TZID=America/New_York:20261203T090000'), um('2026-12-03', '15:00'));
    assert.deepEqual(lies('DUE;TZID=America/New_York:20260715T200000'), um('2026-07-16', '02:00'));
    // Between the American and the European change it is five.
    assert.deepEqual(lies('DUE;TZID=America/New_York:20260310T090000'), um('2026-03-10', '14:00'));
    assert.deepEqual(lies('DUE;TZID="Asia/Tokyo":20261203T090000'), um('2026-12-03', '01:00'));
  });

  it('a time that happens twice in its zone is the first, one that never happens counts from before the gap', () => {
    // RFC 5545 §3.3.5. 1 November 2026, 01:30 in New York: EDT first, at
    // 05:30 UTC. 8 March 2026, 02:30 does not exist there and is read with the
    // offset before the gap, EST: 07:30 UTC.
    assert.deepEqual(lies('DUE;TZID=America/New_York:20261101T013000'), um('2026-11-01', '06:30'));
    assert.deepEqual(lies('DUE;TZID=America/New_York:20260308T023000'), um('2026-03-08', '08:30'));
  });

  it('UTC as a zone name is UTC', () => {
    assert.deepEqual(lies('DUE;TZID=UTC:20261203T230000'), um('2026-12-04', '00:00'));
    assert.deepEqual(lies('DUE;TZID=Etc/UTC:20260715T070000'), um('2026-07-15', '09:00'));
  });

  it('leaves a floating time, a Berlin time and a whole day as they are', () => {
    assert.deepEqual(lies('DUE:20261203T230000'), um('2026-12-03', '23:00'));
    assert.deepEqual(lies('DUE;TZID=Europe/Berlin:20260715T223000'), um('2026-07-15', '22:30'));
    assert.deepEqual(lies('DUE;VALUE=DATE:20261203'), { date: '2026-12-03', time: null, allDay: true });
  });

  it('reads a zone it does not know as written, as it always did', () => {
    assert.deepEqual(lies('DUE;TZID=W. Europe Standard Time:20261203T230000'), um('2026-12-03', '23:00'));
    assert.deepEqual(lies('DUE;TZID=Nirgendwo/Musterstadt:20261203T230000'), um('2026-12-03', '23:00'));
  });

  it('still refuses what is not a date', () => {
    assert.equal(lies('DUE:2026-12-03T23:00:00Z'), null);
    assert.equal(lies('DUE;VALUE=DATE:20261203T230000Z'), null);
  });
});

describe('CalDAV PUT stores a UTC time as the Berlin time it is', () => {
  let DIR, d, handlePut;
  const ERIKA = { headers: {}, caldavUser: { username: 'erika', role: 'admin' }, caldavUserSlug: 'erika' };
  const put = (kalender, datei, body) => {
    let status = null;
    handlePut(['calendars', kalender, datei], body, ERIKA, {
      writeHead(code) {
        status = code;
        return this;
      },
      end() {}
    });
    return status;
  };

  before(() => {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mt_caldav_zeitzonen_'));
    d = db.openDb(path.join(DIR, 'test.db'));
    const teile = [
      konstante('CALDAV_MAX_ICS_BYTES'),
      konstante('ICS_ITEM_COMPONENTS'),
      hebeKonstante('KNOWN_CATEGORIES', SRC),
      hebeKonstante('CALDAV_PRIO_MAP', SRC),
      hebeKonstante('CALDAV_CATEGORY_COLORS', SRC),
      ...LESER.map((n) => hebeFunktion(n, SRC)),
      zonen(),
      ...[
        '_allDayLastDate',
        'caldavRecordAllowed',
        'generateUID',
        'escapeIcsText',
        'foldIcsLines',
        'buildRRuleLine',
        'formatExceptionDate',
        'buildExdateLine',
        'pickupLocationLabel',
        'customEventToVEVENT',
        'handlePut'
      ].map((n) => hebeFunktion(n, SRC))
    ];
    handlePut = new Function(
      'db',
      'database',
      'path',
      'fs',
      'DIR',
      `
      const CAL_DIR = DIR;
      const log = () => {};
      const checkCalendarAccess = () => true;
      const ensureCalDir = (name) => {
        const p = path.join(CAL_DIR, name);
        fs.mkdirSync(p, { recursive: true });
        return p;
      };
      const invalidateCtag = () => {};
      const recordChange = () => {};
      const broadcastSSE = () => {};
      const autoPushTaskCaldav = () => {};
      const deleteIcsFile = () => {};
      // Room in the calendar is test/caldav-calendar-room.test.js's subject.
      const caldavRoomFor = () => null;
      const caldavUsage = new Map();
      ${teile.join('\n')}
      return handlePut;`
    )(db, d, path, fs, DIR);

    db.insertTask(d, {
      text: 'Autoklav prüfen',
      assignee: 'erika',
      created: '2026-11-16T08:00:00Z',
      caldavUid: 'uid-autoklav',
      dueDate: '2026-12-03',
      dueTime: '09:00'
    });
    db.insertCalendarEvent(d, {
      id: 'sitzung',
      title: 'Teamsitzung',
      startDate: '2026-12-05',
      startTime: '09:00',
      endTime: '10:00',
      category: 'meeting'
    });
  });
  after(() => {
    d.close();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it('a task due at midnight, sent in UTC, stays due at midnight on its day', () => {
    const body = ics(
      'BEGIN:VTODO',
      'UID:uid-autoklav',
      'SUMMARY:Autoklav prüfen',
      'DUE:20261203T230000Z',
      'X-MEISTERPILZE-ASSIGNEE:erika',
      'END:VTODO'
    );
    assert.equal(put('erika', 'uid-autoklav.ics', body), 201);
    const t = d.prepare('SELECT due_date, due_time FROM manual_tasks WHERE caldav_uid = ?').get('uid-autoklav');
    assert.deepEqual({ ...t }, { due_date: '2026-12-04', due_time: '00:00' });
  });

  it('an event moved in an app that saves UTC keeps its Berlin times', () => {
    const body = ics(
      'BEGIN:VEVENT',
      'UID:cev-sitzung@meisterpilze',
      'SUMMARY:Teamsitzung',
      'DTSTART:20261205T090000Z',
      'DTEND:20261205T100000Z',
      'X-MEISTERPILZE-TYPE:custom-event',
      'END:VEVENT'
    );
    assert.equal(put('meetings', 'sitzung.ics', body), 201);
    const e = db.getCalendarEventById(d, 'sitzung');
    assert.deepEqual(
      [e.start_date, e.start_time, e.end_date, e.end_time],
      ['2026-12-05', '10:00', '2026-12-05', '11:00']
    );
  });

  it('a new event from another zone lands at its Berlin time', () => {
    const body = ics(
      'BEGIN:VEVENT',
      'UID:extern-1@example.com',
      'SUMMARY:Lieferung',
      'DTSTART;TZID=America/New_York:20260715T200000',
      'DTEND;TZID=America/New_York:20260715T210000',
      'END:VEVENT'
    );
    assert.equal(put('meisterpilze', 'extern-1.ics', body), 201);
    const e = db.readCalendarEventByCaldavUid(d, 'extern-1@example.com');
    assert.ok(e, 'the event is created');
    assert.deepEqual([e.startDate, e.startTime, e.endDate, e.endTime], ['2026-07-16', '02:00', '2026-07-16', '03:00']);
  });
});
