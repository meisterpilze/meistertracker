'use strict';
// Liquid-culture syringes, petri dishes and colonised grain spawn: the lab's
// count, reported to Billbee, which passes it on to every shop it runs (Shopify,
// Etsy, eBay — whichever have Billbee's stock sync switched on at Billbee's end).
// A petri dish and each bag size of grain spawn are counted and reported exactly
// like a syringe size, as one more article per species. Grain spawn counts the
// finished bags still on the shelf (db.js, _grainSaleStock); a bag that finishes
// growing changes no data, so the retry loop below is what reports it, within a
// quarter of an hour.
//
// The shelf (Regal) goes the same way, behind its own switch: sterile bags,
// jars and the like, one count per bin, reported per shop SKU as free divided
// by the pack size (db.js, listShelfStock).
//
// ── Why a count and not "+3 / −1" ───────────────────────────────────────────
// Billbee only takes an absolute stock figure; its change field is documented as
// ignored. That turns out to be the right shape anyway. A syringe that sells is
// taken off by Billbee the moment the order comes in, and taken off *again* if
// the lab later reported "−1" when it was scanned out for shipping. Reporting
// what is on the shelf, and letting Billbee subtract what is sold but not yet
// shipped (AutosubtractReservedAmount), counts every sale exactly once.
//
// The consequence to know: **a sold syringe has to leave the lab's count.**
// Until it does, the lab still counts it, and once Billbee marks the order
// shipped it stops subtracting it — so the shops would offer it again. For an
// online order that happens on its own: "Gepackt", or the order arriving as
// shipped, books its syringes out (db.syncSyringeOrders). A syringe sold any
// other way is booked by hand (Verkauft).
//
// ── A syringe size is offered from the bigger ones too ──────────────────────
// A 50 ml syringe fills two 20s and a 10, or five 10s, in a minute. So a size
// is not reported as the finished syringes of that size, but as what the
// species' syringes of that size and larger can still fill once the open orders
// are covered (db.js, _spritzenVorrat), plus this article's own open orders,
// which Billbee takes off again. Two 10s never make a 20. Petri dishes and
// grain spawn are not split: they report the lab's count.
//
// When an order is filled from a bigger syringe, packing books that too: the
// big one stays in the lab with what is left in it (rest_ml) and counts as that
// much, not as a full one. Filled for any other reason, it is booked by hand —
// the big one out, the small ones in — or the lab counts the big one whole.
//
// ── Why recount instead of hooking every write ──────────────────────────────
// Syringes change through a dozen paths: the lab form, the beimpfen window, a
// scan "raus", undo, stocktake, delete, the bulk import, the MCP tools. Hooking
// each would miss the next one somebody adds. Instead every data change asks for
// a recount a few seconds later (debounced), and a species is only reported when
// its count differs from the one Billbee last accepted. Cheap: one GROUP BY.
//
// Skipped in worktree mode for the same reason as the channel poll: a second
// copy of the server carries the same credentials.

const DEBOUNCE_MS = 5000;
const RETRY_MS = 15 * 60 * 1000;
// How often every figure goes out again, changed or not, with Billbee told to
// pass it on to the shops. Billbee forwards only changes, so a shop edited by
// hand stayed wrong until the next sale — nobody should have to press a button
// to find that out. Six SKUs every six hours is nothing against Billbee's
// limits. The first run after a start does it too, a quarter of an hour in.
const RESEND_MS = 6 * 60 * 60 * 1000;

// What Billbee's stock history says was counted, in front of the species name.
function _what(r) {
  if (r.type === 'PD') return 'Petrischalen';
  if (r.type === 'GS') return 'Beutel Körnerbrut ' + r.kg + ' kg';
  return 'Spritzen ' + r.ml + ' ml';
}

// The line in Billbee's stock history. A figure worked out across sizes says
// so, or the history would not match what is in the fridge.
function _reason(r) {
  const was = _what(r) + ' ' + r.name;
  if (r.report === r.count) return r.count + ' ' + was + ' im Labor';
  return r.report + ' ' + was + ' aus allen Größen gerechnet, ' + r.count + ' fertig im Labor';
}

// The same line for a shelf article: what is free in the bin, and how many of
// them one piece of this SKU takes.
function _shelfReason(r) {
  const pack = r.perUnit > 1 ? ', ' + r.perUnit + ' je Stück' : '';
  const offen = r.ordered ? ', dazu ' + r.ordered + ' offen bestellt' : '';
  return r.stock + ' frei im Regal ' + r.name + pack + offen;
}

// getDatabase, not the handle: a backup restore reopens the database and the
// old handle is closed.
function createSyringeStockSync({ getDatabase, dbApi, channels, log, skip }) {
  let timer = null;
  let interval = null;
  let inFlight = false;
  // What was asked for while a run was going: the strongest flags of every
  // request, and the callers waiting to hear how the run that answers them went.
  let queued = null;
  let lastResend = 0;

  /**
   * Report every species whose count moved. Never throws; the outcome is the
   * return value and the per-species rows (last_error), which the settings card
   * shows.
   *
   * `force` reports every mapped species regardless — the "Jetzt melden" button,
   * and the way to confirm a drop the guard below held back.
   *
   * `resend` also reports every mapped species and has Billbee pass them on to
   * the shops, but unlike `force` it does not override that guard: it runs on
   * its own, and a timer must never empty the shops on a reset.
   */
  async function runOnce({ force = false, resend = false } = {}) {
    if (skip) return { skipped: 'worktree' };
    const database = getDatabase();
    const labOn = dbApi.syringeStockSyncEnabled(database);
    const shelfOn = dbApi.shelfStockSyncEnabled(database);
    if (!labOn && !shelfOn) return { skipped: 'off' };
    const cfg = dbApi.getChannelConfig(database, 'billbee');
    if (!cfg.enabled || !cfg.apiKey || !cfg.clientId || !cfg.clientSecret) return { skipped: 'billbee' };

    // The lab and the shelf, each with its own switch and its own guard: a
    // reset of the lab data must not hold the shelf back, nor the other way.
    const groups = [];
    if (labOn) {
      groups.push({
        what: 'Syringe stock',
        heldMsg:
          'Nicht gemeldet: alle Spritzen sind auf einmal weg. Das sieht nach Zurücksetzen oder Import aus. Stimmt es, „Jetzt an Billbee melden" drücken.',
        rows: dbApi
          .listSyringeStock(database)
          .filter((r) => r.sku)
          .map((r) => ({
            sku: r.sku,
            report: r.report,
            pushedCount: r.pushedCount,
            lastError: r.lastError,
            reason: _reason(r),
            record: (x) => dbApi.recordSyringePush(database, r.strainId, r.slot, x)
          }))
      });
    }
    if (shelfOn) {
      groups.push({
        what: 'Shelf stock',
        heldMsg:
          'Nicht gemeldet: das ganze Regal ist auf einmal leer. Das sieht nach Zurücksetzen oder Import aus. Stimmt es, „Jetzt an Billbee melden" drücken.',
        rows: dbApi.listShelfStock(database).map((r) => ({
          sku: r.sku,
          report: r.report,
          pushedCount: r.pushedCount,
          lastError: r.lastError,
          reason: _shelfReason(r),
          record: (x) => dbApi.recordShelfPush(database, r.sku, x)
        }))
      });
    }

    const prov = channels.getChannelProvider('billbee');
    let pushed = 0;
    let inARow = 0;
    let held = false;
    const errors = [];
    for (const g of groups) {
      const due = g.rows.filter((r) => force || resend || r.pushedCount !== r.report || r.lastError);
      if (!due.length) continue;

      // Every mapped article dropping to zero at once is not a run on the shop,
      // it is a reset of the data (resetOperationalData wipes cultures) or a bad
      // import. Sending that would empty the shops while the fridge is full. Held
      // back and said so; "Jetzt melden" sends it if it is true.
      const before = g.rows.reduce((s, r) => s + (r.pushedCount || 0), 0);
      if (!force && before > 0 && g.rows.every((r) => r.report === 0)) {
        for (const r of due) r.record({ error: g.heldMsg });
        log('warn', g.what + ': everything dropped to zero at once, held back', { before });
        errors.push(g.heldMsg);
        held = true;
        continue;
      }

      let groupPushed = 0;
      for (const r of due) {
        try {
          const res = await prov.setStock(cfg, {
            sku: r.sku,
            count: r.report,
            reason: 'Meistertracker: ' + r.reason,
            // A change Billbee forwards on its own; the button and the periodic
            // resend make it pass unchanged figures on as well.
            resend: force || resend
          });
          r.record({ count: r.report, billbeeStock: res.currentStock });
          groupPushed++;
          inARow = 0;
        } catch (e) {
          const msg = e.message || 'Billbee hat nicht geantwortet';
          r.record({ error: msg });
          errors.push(msg);
          log('warn', g.what + ' push failed', { sku: r.sku, error: msg });
          // Three in a row is a key or a Billbee that is down, not three bad SKUs.
          // The rest stay due and go with the next run.
          if (++inARow >= 3) break;
        }
      }
      if (groupPushed) log('info', g.what + ' reported to Billbee', { pushed: groupPushed });
      pushed += groupPushed;
      if (inARow >= 3) break;
    }
    return held ? { pushed, errors, held: true } : { pushed, errors };
  }

  /** runOnce, with an error as the outcome instead of a throw. */
  async function runCaught(opts) {
    try {
      return await runOnce(opts);
    } catch (e) {
      log('warn', 'Syringe stock sync errored', { error: e.message });
      return { error: e.message };
    }
  }

  /**
   * One run at a time; a request during a run folds into one more run after it.
   * Each caller gets the outcome of the run that answers it: the one it started,
   * or the one after the run it found going.
   *
   * ⚠️ **The follow-up run carries the strongest flags anyone asked for.** It
   * used to run plain, and a request during a run was answered { busy: true } at
   * once. "Jetzt an Billbee melden" pressed while a run was going — and every
   * data change starts one five seconds later — read "0 Artikel an Billbee
   * gemeldet", and a confirmed drop to zero stayed held back.
   */
  async function run(opts) {
    const { force = false, resend = false } = opts || {};
    if (inFlight) {
      if (!queued) queued = { force: false, resend: false, waiting: [] };
      queued.force = queued.force || force;
      queued.resend = queued.resend || resend;
      const waiting = queued.waiting;
      return new Promise((resolve) => waiting.push(resolve));
    }
    inFlight = true;
    try {
      const r = await runCaught({ force, resend });
      while (queued) {
        const next = queued;
        queued = null;
        const n = await runCaught({ force: next.force, resend: next.resend });
        for (const resolve of next.waiting) resolve(n);
      }
      return r;
    } finally {
      inFlight = false;
    }
  }

  /** Something changed somewhere; recount shortly. Cheap to call on every write. */
  function schedule() {
    if (skip) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      run();
    }, DEBOUNCE_MS);
    if (timer.unref) timer.unref();
  }

  /** The retry loop: whatever failed, or changed by a path that did not ask. */
  function start() {
    if (skip) return false;
    if (interval) clearInterval(interval);
    interval = setInterval(() => {
      const due = Date.now() - lastResend >= RESEND_MS;
      run(due ? { resend: true } : undefined).then((r) => {
        // Counted as done only when it went through, so a Billbee that was down
        // gets the resend on the next tick instead of six hours later.
        if (due && r && !r.skipped && !r.error && !r.held && !(r.errors && r.errors.length)) {
          lastResend = Date.now();
        }
      });
    }, RETRY_MS);
    if (interval.unref) interval.unref();
    return true;
  }

  function stop() {
    if (timer) clearTimeout(timer);
    if (interval) clearInterval(interval);
    timer = null;
    interval = null;
  }

  return { run, runOnce, schedule, start, stop };
}

module.exports = { createSyringeStockSync, DEBOUNCE_MS, RETRY_MS, RESEND_MS };
