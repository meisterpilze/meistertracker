'use strict';
// Ein Foto, das nicht durch die Leinwand der App ging.
//
// savePhotoToDisk speicherte, was kam. Dass darin kein Standort steht, lag an
// der App: sie zeichnet jedes Foto auf eine Leinwand und schickt das neu
// kodierte Bild, und das traegt keine Metadaten. Ein anderer Weg zur API (ein
// Skript, ein MCP-Werkzeug, eine aeltere Seite) schickt, was er hat: ein
// Handyfoto aus der Galerie mit GPS im EXIF und, als "Bewegtes Foto", dem Video
// hinter dem Bild, das den Ort ebenfalls kennt.
//
// Jetzt laeuft auch hier scrubLocation, ueber Bild und Vorschau, wie bei den
// Originalen der Versuchsfotos. Gespeichert und mit seiner Pruefsumme vermerkt
// wird das Bild ohne Standort.
//
// Bilder, Beutel und Koordinaten hier sind ausgedacht.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { kontaminationsrouten } = require('./helpers/kontaminationsrouten');
const { exif, sof, jpeg, TIFF_AT } = require('./helpers/jpeg-bau');

const datenUrl = (buf) => 'data:image/jpeg;base64,' + buf.toString('base64');
// Das Video eines bewegten Fotos, mit einem Ort darin (©xyz).
const VIDEO = Buffer.from(
  '\0\0\0\x18ftypmp42\0\0\0\0mp42isom\0\0\0\x1e\xa9xyz\0\x12\x15\xc7+12.3456+065.4321/',
  'latin1'
);

describe('POST /api/contamination-reports: ein Foto mit Standort', () => {
  let r;
  beforeEach(() => {
    r = kontaminationsrouten();
  });
  afterEach(() => r.schliessen());

  it('speichert Bild und Vorschau ohne GPS und ohne das Video dahinter', async () => {
    const bild = jpeg(exif(true), sof(40, 30));
    const vorschau = jpeg(exif(false), sof(8, 6));
    const a = await r.anfrage('POST', '/api/contamination-reports', {
      type_id: r.db.listContaminationTypes(r.database)[0].id,
      severity: 'minor',
      bag_id: 'XY-0101-01',
      batch_id: 'XY-0101',
      photos: [{ data_url: datenUrl(Buffer.concat([bild, VIDEO])), thumb_data_url: datenUrl(vorschau) }]
    });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    const zeile = r.database
      .prepare('SELECT rel_path, thumb_path, bytes, sha256 FROM contamination_photos WHERE id=?')
      .get(a.json.photoIds[0]);
    const gespeichert = fs.readFileSync(path.join(r.DIR, 'data', zeile.rel_path));
    const klein = fs.readFileSync(path.join(r.DIR, 'data', zeile.thumb_path));

    assert.equal(gespeichert.length, bild.length, 'das Video hinter dem Bild ist abgeschnitten');
    assert.ok(!gespeichert.toString('latin1').includes('xyz'));
    // Die Breitengrade stehen als Brueche hinter dem GPS-Block; 5600/100 ist
    // einer davon. Nichts davon ist mehr da, die Ausrichtung schon.
    const bruch = Buffer.alloc(4);
    bruch.writeUInt32LE(5600);
    assert.equal(gespeichert.indexOf(bruch), -1, 'GPS im Bild');
    bruch.writeUInt32BE(5600);
    assert.equal(klein.indexOf(bruch), -1, 'GPS in der Vorschau');
    assert.equal(gespeichert.readUInt16LE(TIFF_AT + 18), 6, 'steht noch aufrecht');

    assert.equal(zeile.bytes, gespeichert.length);
    assert.equal(zeile.sha256, crypto.createHash('sha256').update(gespeichert).digest('hex'));
  });

  it('laesst ein Foto ohne Standort, wie es ist', async () => {
    const bild = jpeg(exif(true, { gps: false }), sof(40, 30));
    const a = await r.anfrage('POST', '/api/contamination-reports', {
      type_id: r.db.listContaminationTypes(r.database)[0].id,
      severity: 'minor',
      bag_id: 'XY-0101-01',
      batch_id: 'XY-0101',
      photos: [{ data_url: datenUrl(bild) }]
    });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    const zeile = r.database.prepare('SELECT rel_path FROM contamination_photos WHERE id=?').get(a.json.photoIds[0]);
    assert.ok(fs.readFileSync(path.join(r.DIR, 'data', zeile.rel_path)).equals(bild));
  });
});
