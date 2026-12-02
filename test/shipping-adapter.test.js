'use strict';
// Sendcloud adapter (shipping.js) — verified with a mocked global.fetch so no
// network call and (critically) no billable label is ever created.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const ship = require('../shipping.js');

function mockFetch(handler) {
  const orig = global.fetch;
  global.fetch = async (url, opts) => handler(url, opts);
  return () => {
    global.fetch = orig;
  };
}
function jsonRes(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

const cfg = { provider: 'sendcloud', publicKey: 'pub', secretKey: 'sec', defaultWeightG: 1000 };

// A minimally valid ship-to. buyLabel refuses an incomplete address before it
// reaches Sendcloud, so any fixture that expects a request to go out needs one.
const ADDR = {
  shipName: 'Max Mustermann',
  shipStreet: 'Musterstr',
  shipHouse: '5',
  shipPostal: '00000',
  shipCity: 'Musterstadt'
};

describe('sendcloud adapter', () => {
  it('lists methods and filters by weight', async () => {
    const restore = mockFetch(async (url) => {
      assert.ok(url.includes('/shipping_methods'), 'calls shipping_methods');
      return jsonRes(200, {
        shipping_methods: [
          { id: 1, name: 'Light', carrier: 'dpd', min_weight: '0.000', max_weight: '1.000' },
          { id: 2, name: 'Heavy', carrier: 'dhl_de', min_weight: '2.000', max_weight: '5.000' }
        ]
      });
    });
    try {
      const all = await ship.sendcloud.listMethods(cfg, {});
      assert.equal(all.length, 2);
      const light = await ship.sendcloud.listMethods(cfg, { weightG: 500 });
      assert.equal(light.length, 1);
      assert.equal(light[0].id, 1);
    } finally {
      restore();
    }
  });

  it('buys a label with the right parcel body and parses the response', async () => {
    let sent = null;
    const restore = mockFetch(async (url, opts) => {
      sent = { url, body: JSON.parse(opts.body), auth: opts.headers.Authorization };
      return jsonRes(200, {
        parcel: {
          id: 555,
          tracking_number: 'TRK9',
          tracking_url: 'http://t/9',
          carrier: { code: 'dpd' },
          shipment: { id: 8, name: 'DPD Classic' },
          label: { label_printer: 'http://l/a6', normal_printer: ['http://l/a4'] }
        }
      });
    });
    try {
      const order = {
        id: 7,
        channel: 'etsy',
        channelOrderId: 'E-7',
        customerName: 'Max',
        customerEmail: 'm@example.de',
        shipName: 'Max M',
        shipStreet: 'Musterstr',
        shipHouse: '5',
        shipCity: 'Musterstadt',
        shipPostal: '00000',
        shipCountry: 'de'
      };
      const r = await ship.sendcloud.buyLabel(cfg, { order, methodId: 8, weightG: 1500 });
      assert.ok(sent.auth.startsWith('Basic '), 'basic auth header');
      assert.equal(sent.body.parcel.shipment.id, 8);
      assert.equal(sent.body.parcel.request_label, true);
      assert.equal(sent.body.parcel.postal_code, '00000');
      assert.equal(sent.body.parcel.country, 'DE', 'country upper-cased');
      assert.equal(sent.body.parcel.weight, '1.500', 'grams -> kg string');
      assert.equal(sent.body.parcel.order_number, 'etsy-E-7');
      assert.equal(r.trackingNumber, 'TRK9');
      assert.equal(r.labelUrl, 'http://l/a6', 'prefers label-printer (A6/100x150) url');
      assert.equal(r.labelFormat, 'pdf_a6');
      assert.equal(r.providerParcelId, '555');
      assert.equal(r.carrier, 'dpd');
    } finally {
      restore();
    }
  });

  it('announces only (no billable label) when requestLabel is false (test mode)', async () => {
    let sent = null;
    const restore = mockFetch(async (url, opts) => {
      sent = JSON.parse(opts.body);
      return jsonRes(200, { parcel: { id: 556, label: {} } });
    });
    try {
      const order = { id: 8, channel: 'etsy', channelOrderId: 'E-8', ...ADDR, shipCountry: 'de' };
      const r = await ship.sendcloud.buyLabel(cfg, { order, methodId: 8, weightG: 1000, requestLabel: false });
      assert.equal(sent.parcel.request_label, false, 'test mode must NOT request a billable label');
      assert.equal(r.status, 'announced');
    } finally {
      restore();
    }
  });

  it('throws on a Sendcloud error response', async () => {
    const restore = mockFetch(async () => jsonRes(400, { error: { message: 'bad address' } }));
    try {
      await assert.rejects(() => ship.sendcloud.listMethods(cfg, {}), /bad address/);
    } finally {
      restore();
    }
  });

  it('#10 maps a full country name to its ISO-3166 alpha-2 code', async () => {
    let sent = null;
    const restore = mockFetch(async (url, opts) => {
      sent = JSON.parse(opts.body);
      return jsonRes(200, { parcel: { id: 1, label: {} } });
    });
    try {
      await ship.sendcloud.buyLabel(cfg, {
        order: { id: 1, ...ADDR, shipCountry: 'Germany' },
        methodId: 1,
        weightG: 1000,
        requestLabel: false
      });
      assert.equal(sent.parcel.country, 'DE', 'full name "Germany" → DE');
    } finally {
      restore();
    }
  });

  it('#10 rejects an unknown country instead of buying an invalid label', async () => {
    const restore = mockFetch(async () => jsonRes(200, { parcel: { id: 1, label: {} } }));
    try {
      await assert.rejects(
        () =>
          ship.sendcloud.buyLabel(cfg, {
            order: { id: 1, shipCountry: 'Atlantis' },
            methodId: 1,
            weightG: 1000,
            requestLabel: false
          }),
        /Unbekanntes Zielland/
      );
    } finally {
      restore();
    }
  });

  it('#10 refuses a non-EU destination (EU-only — no UK, no Switzerland)', async () => {
    const restore = mockFetch(async () => jsonRes(200, { parcel: { id: 1, label: {} } }));
    try {
      for (const c of ['Switzerland', 'CH', 'United Kingdom', 'GB', 'England', 'US', 'Norway']) {
        await assert.rejects(
          () =>
            ship.sendcloud.buyLabel(cfg, {
              order: { id: 1, shipCountry: c },
              methodId: 1,
              weightG: 1000,
              requestLabel: false
            }),
          /nur innerhalb der EU/,
          'should refuse ' + c
        );
      }
    } finally {
      restore();
    }
  });
});

// Pre-flight address validation. Sendcloud accepts a parcel with a blank house
// number and charges for it, so an incomplete address must never reach the wire.
describe('address guard before a billable label', () => {
  const complete = {
    id: 1,
    channel: 'etsy',
    channelOrderId: 'E-1',
    shipName: 'Max Mustermann',
    shipStreet: 'Musterallee',
    shipHouse: '18',
    shipPostal: '00000',
    shipCity: 'Musterstadt',
    shipCountry: 'DE'
  };

  for (const [field, label] of [
    ['shipStreet', 'Straße'],
    ['shipHouse', 'Hausnummer'],
    ['shipPostal', 'PLZ'],
    ['shipCity', 'Ort']
  ]) {
    it('refuses to buy when ' + field + ' is missing, without calling Sendcloud', async () => {
      let called = false;
      const restore = mockFetch(async () => {
        called = true;
        return jsonRes(200, { parcel: { id: 1 } });
      });
      try {
        const order = { ...complete, [field]: '' };
        await assert.rejects(
          () => ship.sendcloud.buyLabel(cfg, { order, methodId: 8, weightG: 1000 }),
          (e) => e.message.includes(label),
          'error must name the missing field: ' + label
        );
        assert.equal(called, false, 'no HTTP call may be made — that would bill the owner');
      } finally {
        restore();
      }
    });
  }

  it('names every missing field at once so the fix is one pass', async () => {
    const restore = mockFetch(async () => jsonRes(200, {}));
    try {
      const order = { ...complete, shipStreet: '', shipHouse: '', shipCity: '  ' };
      await assert.rejects(
        () => ship.sendcloud.buyLabel(cfg, { order, methodId: 8 }),
        (e) => e.message.includes('Straße') && e.message.includes('Hausnummer') && e.message.includes('Ort')
      );
    } finally {
      restore();
    }
  });

  it('still buys when the address is complete', async () => {
    let body = null;
    const restore = mockFetch(async (url, opts) => {
      body = JSON.parse(opts.body);
      return jsonRes(200, { parcel: { id: 77, tracking_number: 'T1', label: {} } });
    });
    try {
      const r = await ship.sendcloud.buyLabel(cfg, { order: complete, methodId: 8, weightG: 1200 });
      assert.equal(r.providerParcelId, '77');
      assert.equal(body.parcel.house_number, '18', 'house number reaches the carrier');
      assert.equal(body.parcel.postal_code, '00000');
    } finally {
      restore();
    }
  });
});
