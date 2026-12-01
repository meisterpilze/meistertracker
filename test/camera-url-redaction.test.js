'use strict';
// The camera module's RTSP URLs are documented as rtsp://user:pass@host/…,
// and capture.py logged them as they were, so the camera password ended up
// in every log line about a stream that would not open. There are no Python
// tests in this repository, so this reads the module as text: every log call
// that mentions a URL must pass it through redact_url() first.
//
// It also pins where the RTSP timeouts are given. cap.set() after
// cv2.VideoCapture() has no effect on the open timeout, because the
// constructor has already opened the stream (or hung trying).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'mushroom_camera');
const CAPTURE = fs.readFileSync(path.join(DIR, 'capture.py'), 'utf8');

// Log calls, joined across lines up to the closing parenthesis of the call.
function logCalls(src) {
  const calls = [];
  const re = /\b(?:log|logger|logging)\.(?:debug|info|warning|warn|error|exception|critical)\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < src.length; end++) {
      if (src[end] === '(') depth++;
      else if (src[end] === ')' && --depth === 0) break;
    }
    calls.push(src.slice(m.index, end + 1));
  }
  return calls;
}

// A URL variable used in the call outside redact_url(...).
function rawUrlArgs(call) {
  const stripped = call.replace(/redact_url\([^()]*\)/g, 'REDACTED');
  // Leave the format string out: words like "url" in the message are fine.
  const args = stripped.replace(/^[^(]*\(\s*(?:[rfb]?"(?:[^"\\]|\\.)*"|[rfb]?'(?:[^'\\]|\\.)*')/, '');
  return args.match(/\b\w*(?:url|rtsp)\w*\b/gi) || [];
}

describe('mushroom_camera: camera URLs in logs', () => {
  it('capture.py has a redact_url() helper that drops the user info', () => {
    assert.match(CAPTURE, /^def redact_url\(/m, 'redact_url() is missing from capture.py');
    assert.match(CAPTURE, /\*\*\*@/, 'redact_url() should show the credentials as ***@');
  });

  it('capture.py logs about the stream, and never the raw URL', () => {
    const calls = logCalls(CAPTURE);
    assert.ok(calls.length >= 2, 'expected the two stream error logs in capture.py');
    for (const call of calls) {
      assert.deepEqual(rawUrlArgs(call), [], 'a log call formats a URL without redact_url(): ' + call);
    }
  });

  it('no module in mushroom_camera logs a URL without redact_url()', () => {
    for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.py'))) {
      const src = fs.readFileSync(path.join(DIR, file), 'utf8');
      for (const call of logCalls(src)) {
        assert.deepEqual(rawUrlArgs(call), [], file + ' logs a URL without redact_url(): ' + call);
      }
    }
  });
});

describe('mushroom_camera: RTSP timeouts', () => {
  it('passes the open timeout to the VideoCapture constructor, not to cap.set()', () => {
    assert.doesNotMatch(
      CAPTURE,
      /\.set\(\s*cv2\.CAP_PROP_OPEN_TIMEOUT_MSEC/,
      'cap.set(CAP_PROP_OPEN_TIMEOUT_MSEC) runs after the stream is opened and has no effect'
    );
    assert.match(
      CAPTURE,
      /cv2\.VideoCapture\(\s*\w+,\s*cv2\.CAP_FFMPEG,\s*\[\s*cv2\.CAP_PROP_OPEN_TIMEOUT_MSEC/,
      'the open timeout should be a constructor parameter'
    );
  });
});
