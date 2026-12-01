// The camera list goes to the browser without the camera's login, and saving
// the edit form, which sends the hidden "***" back, keeps the stored login.
// All addresses and logins here are invented.

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db.js');

describe('camera login stays on the server', () => {
  let d, p, id;
  const stored = () => d.prepare('SELECT rtsp_url AS u FROM camera_cameras WHERE id=?').get(id).u;
  before(() => {
    p = path.join(os.tmpdir(), 'mt_cam_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.db');
    d = db.openDb(p);
    id = db.insertCamera(d, { name: 'Testkamera', rtspUrl: 'rtsp://erika:geheim@cam.example.com:554/stream1' });
  });
  after(() => {
    d.close();
    fs.unlinkSync(p);
  });

  it('the list shows the address without the login', () => {
    const cam = db.listCameras(d).find((c) => c.id === Number(id));
    assert.equal(cam.rtspUrl, 'rtsp://***@cam.example.com:554/stream1');
    assert.doesNotMatch(JSON.stringify(db.listCameras(d)), /geheim|erika/);
  });

  it('saving the form as it came keeps the stored login', () => {
    db.updateCamera(d, id, { rtspUrl: 'rtsp://***@cam.example.com:554/stream1' });
    assert.equal(stored(), 'rtsp://erika:geheim@cam.example.com:554/stream1');
  });

  it('a new host with the hidden login keeps the login', () => {
    db.updateCamera(d, id, { rtspUrl: 'rtsp://***@cam2.example.com/stream2' });
    assert.equal(stored(), 'rtsp://erika:geheim@cam2.example.com/stream2');
  });

  it('a login typed in replaces the stored one', () => {
    db.updateCamera(d, id, { rtspUrl: 'rtsp://max:neu@cam2.example.com/stream2' });
    assert.equal(stored(), 'rtsp://max:neu@cam2.example.com/stream2');
  });

  it('a new camera cannot be added with the hidden login', () => {
    assert.throws(() => db.insertCamera(d, { name: 'Zweite', rtspUrl: 'rtsp://***@cam3.example.com/s' }), /\*\*\*/);
  });
});
