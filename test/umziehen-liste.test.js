'use strict';
// The list of Chargen in the flows (Umziehen, Ernten, Kontamination): one
// button per Charge with its id, its Sorte and where it stands.
//
// On a phone the rows lay over each other once there were more Chargen than
// the list's height: the list is a flex column, every row shrank to its
// min-height, and the button centred its three lines, so they spilled out
// above and below. The place stood on a third line of its own besides.
//
// Stylesheet only, no browser.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle } = require('./helpers/quelle');

const CSS = quelle('styles.css');
const regel = (sel) => {
  const m = CSS.match(new RegExp('\\n' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\{[^}]*\\}'));
  assert.ok(m, 'no rule for ' + sel);
  return m[0];
};

describe('The list of Chargen in a flow', () => {
  it('scrolls as a column whose rows keep their height', () => {
    assert.match(regel('.wkf-list'), /display: flex;[\s\S]*flex-direction: column;[\s\S]*overflow-y: auto;/);
    assert.match(regel('.wkf-row'), /flex: none;/);
  });

  it('breaks a long Charge id in its column instead of running under the place', () => {
    const id = regel('.wkf-row-id');
    assert.match(id, /min-width: 0;/);
    assert.match(id, /overflow-wrap: anywhere;/);
  });

  it('puts the id and the place on the first line of a phone, the Sorte on the second', () => {
    const a = CSS.indexOf('/* The flow on a phone.');
    assert.ok(a >= 0, 'no phone block for the flow');
    const telefon = CSS.slice(a, CSS.indexOf('\n}\n', a));
    assert.match(telefon, /@media \(max-width: 768px\) \{/);
    assert.match(telefon, /\.wkf-row \{\s*grid-template-columns: minmax\(0, 1fr\) auto;/);
    assert.match(telefon, /\.wkf-row-meta \{\s*grid-column: 1 \/ -1;\s*grid-row: 2;/);
  });
});
