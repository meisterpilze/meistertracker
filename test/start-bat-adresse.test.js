'use strict';
// START.bat nennt, woher man die App neu holt, wenn sie ohne Git dasteht
// (ein ZIP-Download hat keine Updates). Dort stand noch die Adresse von vor dem
// Umzug des Repositorys; wer ihr folgte, holte sich einen alten Stand oder
// nichts. Die Adresse ist die aus package.json, an einer Stelle gepflegt.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { quelle } = require('./helpers/quelle');

const BAT = quelle('START.bat');
const PAKET = JSON.parse(quelle('package.json'));

describe('START.bat: woher die App kommt', () => {
  it('schickt zum Klonen dorthin, wo das Repository steht', () => {
    const repo = PAKET.repository.url.replace(/^git\+/, '');
    const zeilen = BAT.split(/\r?\n/).filter((z) => /git clone https:\/\//.test(z));
    assert.ok(zeilen.length > 0, 'kein Klon-Hinweis in START.bat');
    for (const z of zeilen) assert.ok(z.includes('git clone ' + repo), z.trim());
  });
});
