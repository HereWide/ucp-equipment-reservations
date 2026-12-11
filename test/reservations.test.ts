import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import type pg from 'pg';
import { BudgetRefused, ReservationError, Reservations, type BudgetHolds, type HoldInput } from '../src/reservations.ts';
import { percentile, seed, startDatabase } from './harness.ts';

let db: { pool: pg.Pool; stop: () => Promise<void> };
let rs: Reservations;
const results: Record<string, unknown> = {};

const T = (hhmm: string, day = '2027-03-01') => `${day}T${hhmm}:00Z`;
const reason = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { if (e instanceof ReservationError) return e.reason; throw e; }
};
let k = 0;
const key = () => `k${++k}`;
const req = (o: Partial<HoldInput> & Pick<HoldInput, 'lines'>): HoldInput => ({ requester: 'agent_a', idempotencyKey: key(), start: T('10:00'), end: T('18:00'), ...o });
const held = async (resourceId: string) => Number((await db.pool.query(
  `select coalesce(sum(l.quantity), 0)::int as n from hold_lines l join holds h on h.id = l.hold_id where l.resource_id = $1 and h.state in ('active', 'converted', 'uncertain')`, [resourceId])).rows[0].n);

/** A budget in another system: scripted outcomes, with a log of every call. */
function fakeBudget(script: { reserve?: 'ok' | 'refuse' | 'lost'; commit?: 'ok' | 'lost' } = {}) {
  const log: string[] = [];
  const b: BudgetHolds & { log: string[]; released: Map<string, number> } = {
    log, released: new Map(),
    async reserve(r) { log.push('reserve'); if (script.reserve === 'refuse') throw new BudgetRefused('budget_exhausted'); if (script.reserve === 'lost') throw new Error('timeout'); return { id: `bh_${r.ref}` }; },
    async commit() { log.push('commit'); if (script.commit === 'lost') throw new Error('connection reset'); },
    async release(id) { log.push('release'); b.released.set(id, (b.released.get(id) ?? 0) + 1); },
  };
  return b;
}

before(async () => { db = await startDatabase(); rs = new Reservations(db.pool); });
after(async () => {
  mkdirSync(new URL('../results/', import.meta.url), { recursive: true });
  writeFileSync(new URL('../results/latest.json', import.meta.url), JSON.stringify({ at: new Date().toISOString(), node: process.version, platform: `${process.platform}-${process.arch}`, poolSize: Number(process.env.POOL_SIZE ?? 20), ...results }, null, 2));
  await db.stop();
});

describe('contention', () => {
  it('50 simultaneous mixed-quantity holds on 12 units: never over-allocated (3 rounds)', async () => {
    const rounds = [];
    const all: number[] = [];
    for (let round = 0; round < 3; round++) {
      const r = await seed(db.pool, [{ id: 'led', stock: 12 }]);
      const t0 = performance.now();
      const outcomes = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
        const quantity = 1 + (i % 4);
        const t = performance.now();
        const o = await reason(rs.hold(req({ requester: `agent_${i % 5}`, lines: [{ resourceId: r.led!, quantity }] })));
        all.push(performance.now() - t);
        return { o, quantity };
      }));
      const wall = performance.now() - t0;
      const won = outcomes.filter((x) => x.o === 'ok');
      const units = won.reduce((n, x) => n + x.quantity, 0);
      assert.ok(outcomes.every((x) => x.o === 'ok' || x.o === 'slot_unavailable'));
      assert.ok(units <= 12);
      assert.equal(await held(r.led!), units);
      rounds.push({ holds: won.length, units, refused: 50 - won.length, overAllocation: Math.max(0, units - 12), throughputPerS: Math.round(50 / (wall / 1000)) });
    }
    results.contention = { requestsPerRound: 50, stock: 12, rounds, p50Ms: Math.round(percentile(all, 50)), p95Ms: Math.round(percentile(all, 95)) };
    assert.ok(rounds.every((x) => x.overAllocation === 0));
  });

  it('the last unit: exactly one winner in 20 rounds', async () => {
    let exactlyOne = 0;
    for (let round = 0; round < 20; round++) {
      const r = await seed(db.pool, [{ id: 'ptz', stock: 1 }]);
      const outcomes = await Promise.all(['agent_a', 'agent_b'].map((requester) => reason(rs.hold(req({ requester, lines: [{ resourceId: r.ptz!, quantity: 1 }] })))));
      if (outcomes.filter((o) => o === 'ok').length === 1 && outcomes.includes('slot_unavailable')) exactlyOne++;
      assert.equal(await held(r.ptz!), 1);
    }
    results.lastUnit = { rounds: 20, exactlyOne };
    assert.equal(exactlyOne, 20);
  });
});

describe('multi-resource holds', () => {
  it('all or nothing: one unavailable line leaves nothing held', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 5 }, { id: 'sound', stock: 1 }]);
    await rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.sound!, quantity: 1 }] }));
    const e = await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 2 }, { resourceId: r.sound!, quantity: 1 }] })).catch((x) => x);
    assert.equal(e.reason, 'slot_unavailable');
    assert.equal(e.details.resourceId, r.sound);
    assert.equal(await held(r.led!), 0);
    assert.deepEqual((await rs.availability({ start: T('10:00'), end: T('18:00'), lines: [{ resourceId: r.led!, quantity: 5 }] })).lines[0]!.free, 5);
    results.allOrNothing = { refusedReason: e.reason, heldAfterRefusal: await held(r.led!) };
  });

  it('buffers: the gap between hires must cover the after-buffer plus the before-buffer', async () => {
    const r = await seed(db.pool, [{ id: 'array', stock: 1, before: 3600, after: 7200 }]);
    await rs.hold(req({ start: T('10:00'), end: T('14:00'), lines: [{ resourceId: r.array!, quantity: 1 }] }));
    const at = (start: string, end: string) => reason(rs.hold(req({ start, end, lines: [{ resourceId: r.array!, quantity: 1 }] })));
    const after = [await at(T('16:59'), T('20:00')), await at(T('17:00'), T('20:00'))];
    const before = [await at(T('04:00'), T('07:01')), await at(T('04:00'), T('07:00'))];
    assert.deepEqual(after, ['slot_unavailable', 'ok']);
    assert.deepEqual(before, ['slot_unavailable', 'ok']);
    results.buffers = { bufferBeforeMin: 60, bufferAfterMin: 120, hireEnds: '14:00', start1659: after[0], start1700: after[1], endsBefore0701: before[0], endsBefore0700: before[1] };
  });

  it('a package of technician, equipment and delivery and collection slots', async () => {
    const r = await seed(db.pool, [{ id: 'wall', stock: 4, price: 50_000 }, { id: 'tech', stock: 1, kind: 'technician', price: 30_000 }, { id: 'van', stock: 1, kind: 'delivery', price: 8_000 }]);
    const pkg = (requester: string, extra: HoldInput['lines'] = []) => req({ requester, lines: [
      { resourceId: r.wall!, quantity: 2 }, { resourceId: r.tech!, quantity: 1 },
      { resourceId: r.van!, quantity: 1, start: T('08:00'), end: T('10:00') },   // delivery slot, before the hire
      { resourceId: r.van!, quantity: 1, start: T('18:00'), end: T('20:00') },   // collection slot, after the hire
      ...extra] });
    const h = await rs.hold(pkg('agent_a'));
    assert.equal(h.totalMinor, 2 * 50_000 + 30_000 + 2 * 8_000);
    const b = await rs.confirm(h.id, { requester: 'agent_a' });
    assert.equal(b.state, 'confirmed');
    assert.equal(await reason(rs.hold(pkg('agent_b'))), 'slot_unavailable'); // technician and van are taken
    assert.equal(await held(r.wall!), 2);                                   // the refusal took none of the walls
    // The van is free during the hire itself: only its two slots are occupied.
    assert.equal(await reason(rs.hold(req({ requester: 'agent_c', lines: [{ resourceId: r.van!, quantity: 1, start: T('12:00'), end: T('14:00') }] }))), 'ok');
    results.package = { lines: 4, totalMinor: h.totalMinor, vanFreeDuringHire: true, secondPackageRefused: true };
  });
});

describe('reschedule', () => {
  it('a same-price move is atomic; a failed reschedule keeps the original', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 2 }]);
    const h = await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 2 }] }));
    const b = await rs.confirm(h.id, { requester: 'agent_a' });
    // Failure: another requester holds the target day. The original booking and its stock are untouched.
    await rs.hold(req({ requester: 'agent_b', start: T('10:00', '2027-03-05'), end: T('18:00', '2027-03-05'), lines: [{ resourceId: r.led!, quantity: 1 }] }));
    const failed = await rs.reschedule({ bookingId: b.id, requester: 'agent_a', idempotencyKey: key(), start: T('10:00', '2027-03-05'), end: T('18:00', '2027-03-05'), lines: [{ resourceId: r.led!, quantity: 2 }] }).catch((x) => x);
    assert.equal(failed.reason, 'slot_unavailable');
    const still = (await db.pool.query(`select b.state, h.state as hold_state from bookings b join holds h on h.id = b.hold_id where b.id = $1`, [b.id])).rows[0];
    assert.deepEqual(still, { state: 'confirmed', hold_state: 'converted' });
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.led!, quantity: 1 }] }))), 'slot_unavailable'); // original period still blocked
    // Success: move to 12:00-20:00 on the same day (overlaps the booking's own period, counted once). Same price.
    const mv = await rs.reschedule({ bookingId: b.id, requester: 'agent_a', idempotencyKey: key(), start: T('12:00'), end: T('20:00'), lines: [{ resourceId: r.led!, quantity: 2 }] });
    assert.equal(mv.priceDeltaMinor, 0);
    assert.equal(await held(r.led!), 5); // booking (2) + pending replacement (2) + agent_b's other-day hold (1): all counted until the swap
    const moved = await rs.confirm(mv.id, { requester: 'agent_a' });
    assert.equal(moved.id, b.id);
    assert.equal(moved.start, new Date(T('12:00')).toISOString());
    assert.equal((await db.pool.query(`select state from holds where id = $1`, [h.id])).rows[0].state, 'released');
    assert.equal(await held(r.led!), 3); // moved booking (2) + agent_b's other-day hold (1); the original was released with the swap
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', start: T('10:00'), end: T('11:00'), lines: [{ resourceId: r.led!, quantity: 2 }] }))), 'ok'); // 10:00-11:00 is now free
    results.reschedule = { sameDayMoveAtomic: true, failedRescheduleKeptOriginal: true, originalHoldReleased: true };
  });

  it('a price-changing reschedule needs re-quote and approval of the exact new total', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 2, price: 45_000 }]);
    const b = await rs.confirm((await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 2 }] }))).id, { requester: 'agent_a' });
    assert.equal(b.totalMinor, 90_000);
    const mv = await rs.reschedule({ bookingId: b.id, requester: 'agent_a', idempotencyKey: key(), start: T('10:00', '2027-03-10'), end: T('10:00', '2027-03-12'), lines: [{ resourceId: r.led!, quantity: 2 }] });
    assert.equal(mv.priceDeltaMinor, 90_000); // two days instead of one
    const refused = await rs.confirm(mv.id, { requester: 'agent_a' }).catch((x) => x);
    const wrong = await rs.confirm(mv.id, { requester: 'agent_a', approvedTotalMinor: 90_000 }).catch((x) => x);
    assert.equal(refused.reason, 'price_changed');
    assert.equal(wrong.reason, 'price_changed');
    assert.equal((await db.pool.query('select period_start, total_minor::int as t from bookings where id = $1', [b.id])).rows[0].t, 90_000); // untouched
    const ok = await rs.confirm(mv.id, { requester: 'agent_a', approvedTotalMinor: 180_000 });
    assert.equal(ok.totalMinor, 180_000);
    assert.equal(await held(r.led!), 2);
    results.priceChangingReschedule = { oldTotalMinor: 90_000, newTotalMinor: 180_000, withoutApproval: refused.reason, wrongAmount: wrong.reason, withExactApproval: 'confirmed' };
  });

  it('a reschedule keeps the supplier and the currency, even when the amount is numerically the same', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 1 }]); // GBP 10,000, supplier_<n>
    const supplier = (await db.pool.query('select supplier from resources where id = $1', [r.led])).rows[0].supplier;
    const eur = `${r.led}_eur`, other = `${r.led}_other`;
    await db.pool.query(`insert into resources (id, supplier, kind, name, stock, currency, price_minor) values ($1, $2, 'equipment', 'LED wall (EUR)', 1, 'EUR', 10000), ($3, $4, 'equipment', 'LED wall (other supplier)', 1, 'GBP', 10000)`,
      [eur, supplier, other, `${supplier}_other`]);
    const b = await rs.confirm((await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }))).id, { requester: 'agent_a' });
    const move = (resourceId: string) => rs.reschedule({ bookingId: b.id, requester: 'agent_a', idempotencyKey: key(), start: T('10:00'), end: T('18:00'), lines: [{ resourceId, quantity: 1 }] });
    const currency = await reason(move(eur));
    const supplierChange = await reason(move(other));
    const direct = await reason(rs.hold(req({ replacesBookingId: b.id, lines: [{ resourceId: eur, quantity: 1 }] })));
    assert.deepEqual([currency, supplierChange, direct], ['currency_mismatch', 'invalid_request', 'currency_mismatch']);
    assert.deepEqual([await held(eur), await held(other)], [0, 0]);
    // Defence in depth: a replacement hold in another currency with the same number (however it was made) is not swapped in.
    await db.pool.query(`insert into holds (id, requester, idempotency_key, fingerprint, state, period_start, period_end, total_minor, currency, expires_at, replaces_booking_id)
      values ($1, 'agent_a', $1, 'x', 'active', $2, $3, 10000, 'EUR', now() + interval '10 minutes', $4)`, [`hld_eur_${b.id}`, T('10:00'), T('18:00'), b.id]);
    assert.equal(await reason(rs.confirm(`hld_eur_${b.id}`, { requester: 'agent_a' })), 'currency_mismatch');
    const kept = (await db.pool.query('select state, currency, total_minor::int as t, hold_id from bookings where id = $1', [b.id])).rows[0];
    assert.deepEqual(kept, { state: 'confirmed', currency: 'GBP', t: 10_000, hold_id: b.holdId });
    results.rescheduleConsistency = { otherCurrencySameAmount: currency, otherSupplier: supplierChange, confirmGuard: 'currency_mismatch', bookingUnchanged: true };
  });

  it('cancelling frees the stock, and cancelling twice is harmless', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const b = await rs.confirm((await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }))).id, { requester: 'agent_a' });
    assert.equal((await rs.cancel(b.id, 'agent_a')).state, 'cancelled');
    assert.equal((await rs.cancel(b.id, 'agent_a')).state, 'cancelled');
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.led!, quantity: 1 }] }))), 'ok');
  });
});

describe('expiry', () => {
  it('8 workers over 40 lapsed holds: each released exactly once, with its budget hold', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 100 }]);
    const budget = fakeBudget();
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const h = await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }));
      await db.pool.query(`update holds set expires_at = now() - interval '1 minute', budget_ref = $2 where id = $1`, [h.id, `bh_${h.id}`]);
      ids.push(h.id);
    }
    const lapsed = await Promise.all(Array.from({ length: 8 }, async () => {
      const mine: string[] = [];
      for (;;) { const { expired } = await rs.expire(3, budget); if (!expired.length) return mine; mine.push(...expired); }
    }));
    const flat = lapsed.flat();
    assert.equal(flat.length, 40);
    assert.equal(new Set(flat).size, 40);
    assert.ok([...budget.released.values()].every((n) => n === 1) && budget.released.size === 40);
    assert.equal(await held(r.led!), 0);
    results.expiry = { workers: 8, lapsed: 40, expiredTotal: flat.length, expiredTwice: flat.length - new Set(flat).size, budgetReleasesOnce: budget.released.size };
  });

  it('a lapsed hold cannot be confirmed, and its stock is not counted while it lapses', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const h = await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }));
    await db.pool.query(`update holds set expires_at = now() - interval '1 second' where id = $1`, [h.id]);
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.led!, quantity: 1 }] }))), 'ok'); // lapsed hold counts as free before any worker runs
    assert.equal(await reason(rs.confirm(h.id, { requester: 'agent_a' })), 'hold_expired');
  });
});

describe('cooperation with a budget reservation', () => {
  it('budget refusal releases the equipment at once', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const o = await rs.bookWithBudget(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }), fakeBudget({ reserve: 'refuse' }));
    assert.equal(o.outcome, 'refused');
    assert.equal(await held(r.led!), 0);
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.led!, quantity: 1 }] }))), 'ok');
    results.budgetRefusal = { outcome: o.outcome, heldAfter: 0 };
  });

  it('both held: confirmed and committed; a confirmation refusal releases the budget hold', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const budget = fakeBudget();
    const o = await rs.bookWithBudget(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }), budget);
    assert.equal(o.outcome, 'confirmed');
    assert.deepEqual(budget.log, ['reserve', 'commit']);
    // A second hold that lapses between the budget step and confirmation: the budget hold is released.
    const r2 = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const lapsing = fakeBudget();
    lapsing.reserve = async (x) => { await db.pool.query(`update holds set expires_at = now() - interval '1 second' where id = $1`, [x.ref]); return { id: `bh_${x.ref}` }; };
    const o2 = await rs.bookWithBudget(req({ lines: [{ resourceId: r2.led!, quantity: 1 }] }), lapsing);
    assert.deepEqual([o2.outcome, (o2 as { reason: string }).reason, lapsing.log], ['refused', 'hold_expired', ['release']]);
    results.budgetCooperation = { happyPath: budget.log, lapsedBetweenSteps: { outcome: o2.outcome, budgetCalls: lapsing.log } };
  });

  it('an uncertain outcome stays held for reconciliation, never released by expiry or retried', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const budget = fakeBudget({ reserve: 'lost' });
    const o = await rs.bookWithBudget(req({ lines: [{ resourceId: r.led!, quantity: 1 }] }), budget);
    assert.equal(o.outcome, 'uncertain');
    const holdId = (o as { holdId: string }).holdId;
    await db.pool.query(`update holds set expires_at = now() - interval '1 hour' where id = $1`, [holdId]);
    assert.deepEqual((await rs.expire(50)).expired.includes(holdId), false);
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.led!, quantity: 1 }] }))), 'slot_unavailable'); // still held
    assert.deepEqual(budget.log, ['reserve']); // nothing retried
    assert.equal((await rs.reconcileHold(holdId, 'agent_a', 'release')).state, 'released');
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.led!, quantity: 1 }] }))), 'ok');
    // A lost commit leaves a booking `uncertain` (equipment confirmed, money unknown) until a person settles it.
    const r2 = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const o2 = await rs.bookWithBudget(req({ lines: [{ resourceId: r2.led!, quantity: 1 }] }), fakeBudget({ commit: 'lost' }));
    assert.equal(o2.outcome, 'uncertain');
    const bookingId = (o2 as { booking: { id: string } }).booking.id;
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r2.led!, quantity: 1 }] }))), 'slot_unavailable');
    assert.equal((await rs.reconcileBooking(bookingId, 'agent_a', 'cancelled')).state, 'cancelled');
    assert.equal(await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r2.led!, quantity: 1 }] }))), 'ok');
    results.uncertain = { lostReserve: 'hold stays uncertain, survives expiry, reconciled by release', lostCommit: 'booking uncertain, reconciled by cancel', automaticRetries: 0 };
  });

  it('repeating a call after an uncertain, refused or completed outcome never calls the budget system again', async () => {
    const once = async (script: Parameters<typeof fakeBudget>[0]) => {
      const r = await seed(db.pool, [{ id: 'led', stock: 1 }]);
      const input = req({ lines: [{ resourceId: r.led!, quantity: 1 }] });
      const first = await rs.bookWithBudget(input, fakeBudget(script));
      const again = fakeBudget();
      const second = await rs.bookWithBudget(input, again);
      return { first, second, calls: again.log, holdId: (first as { holdId?: string }).holdId ?? (first as { hold: { id: string } }).hold.id, input };
    };
    const lostReserve = await once({ reserve: 'lost' });
    assert.deepEqual([lostReserve.first.outcome, lostReserve.second.outcome, lostReserve.calls], ['uncertain', 'uncertain', []]);
    assert.equal((await db.pool.query('select state from holds where id = $1', [lostReserve.holdId])).rows[0].state, 'uncertain');
    const lostCommit = await once({ commit: 'lost' });
    assert.deepEqual([lostCommit.first.outcome, lostCommit.second.outcome, lostCommit.calls], ['uncertain', 'uncertain', []]);
    assert.equal((lostCommit.second as { booking: { state: string } }).booking.state, 'uncertain');
    const refused = await once({ reserve: 'refuse' });
    assert.deepEqual([refused.second.outcome, (refused.second as { reason: string }).reason, refused.calls], ['refused', 'budget_refused', []]);
    const done = await once({});
    assert.deepEqual([done.second.outcome, done.calls], ['confirmed', []]);
    assert.equal((done.second as { booking: { id: string } }).booking.id, (done.first as { booking: { id: string } }).booking.id);
    // The first call confirmed the booking but stopped before recording its commit: a repeat finishes that same commitment
    // (same budget hold, same amount), once, and creates nothing new.
    await db.pool.query('update holds set budget_committed_at = null where id = $1', [done.holdId]);
    const resume = fakeBudget();
    const resumed = await rs.bookWithBudget(done.input, resume);
    assert.deepEqual([resumed.outcome, resume.log], ['confirmed', ['reserve', 'commit']]);
    assert.equal(Number((await db.pool.query('select count(*) from bookings where hold_id = $1', [done.holdId])).rows[0].count), 1);
    results.repeatedCalls = { afterLostReserve: { outcome: 'uncertain', budgetCalls: 0 }, afterLostCommit: { outcome: 'uncertain', budgetCalls: 0 }, afterRefusal: { outcome: 'refused', budgetCalls: 0 }, afterConfirmed: { outcome: 'confirmed', budgetCalls: 0 }, afterStopBeforeCommitRecorded: { outcome: 'confirmed', budgetCalls: resume.log } };
  });
});

describe('idempotency', () => {
  it('repeats return the same hold and booking; a different request on the same key conflicts', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 3 }]);
    const input = req({ idempotencyKey: 'same', lines: [{ resourceId: r.led!, quantity: 2 }] });
    const [a, b] = [await rs.hold(input), await rs.hold(input)];
    assert.deepEqual([a.id === b.id, a.replayed, b.replayed], [true, false, true]);
    assert.equal(await reason(rs.hold({ ...input, lines: [{ resourceId: r.led!, quantity: 1 }] })), 'idempotency_conflict');
    assert.equal(await held(r.led!), 2);
    const c1 = await rs.confirm(a.id, { requester: 'agent_a' }), c2 = await rs.confirm(a.id, { requester: 'agent_a' });
    assert.deepEqual([c1.id === c2.id, c2.replayed], [true, true]);
    assert.equal((await rs.release(a.id, 'agent_a')).state, 'converted'); // releasing a converted hold does nothing
    // Ten concurrent identical requests: one hold.
    const r2 = await seed(db.pool, [{ id: 'led', stock: 1 }]);
    const same = req({ idempotencyKey: 'burst', lines: [{ resourceId: r2.led!, quantity: 1 }] });
    const ids = await Promise.all(Array.from({ length: 10 }, () => rs.hold(same).then((h) => h.id)));
    assert.equal(new Set(ids).size, 1);
    assert.equal(await held(r2.led!), 1);
    results.idempotency = { replayHoldSame: true, differentRequestSameKey: 'idempotency_conflict', confirmTwiceSameBooking: true, tenConcurrentIdenticalRequests: { holds: 1 } };
  });
});
