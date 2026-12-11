/**
 * Adversarial regression tests for guarantees stated in SPEC.md and README.md that the scenario tests do not cover:
 * partial overlaps and peak usage, buffers on both sides, lock ordering across packages and reschedules, expiry racing
 * confirmation, state transitions, idempotency under concurrency, and an unknown budget answer after a hold has lapsed.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { ReservationError, Reservations, type BudgetHolds, type HoldInput } from '../src/reservations.ts';
import { seed, startDatabase } from './harness.ts';

let db: { pool: pg.Pool; stop: () => Promise<void> };
let rs: Reservations;

const T = (hhmm: string, day = '2027-04-01') => `${day}T${hhmm}:00Z`;
const reason = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { if (e instanceof ReservationError) return e.reason; throw e; }
};
let k = 0;
const key = () => `g${++k}`;
const req = (o: Partial<HoldInput> & Pick<HoldInput, 'lines'>): HoldInput => ({ requester: 'agent_a', idempotencyKey: key(), start: T('10:00'), end: T('18:00'), ...o });
/** Units counted against stock right now, by the same rule the implementation uses (lapsed active holds do not count). */
const inUse = async (resourceId: string) => Number((await db.pool.query(
  `select coalesce(sum(l.quantity), 0)::int as n from hold_lines l join holds h on h.id = l.hold_id where l.resource_id = $1
     and (h.state in ('converted', 'uncertain') or (h.state = 'active' and h.expires_at > clock_timestamp()))`, [resourceId])).rows[0].n);
const free = async (resourceId: string, start: string, end: string, quantity = 1) =>
  (await rs.availability({ start, end, lines: [{ resourceId, quantity }] })).lines[0]!.free;

before(async () => { db = await startDatabase(); rs = new Reservations(db.pool); });
after(async () => { await db.stop(); });

describe('availability calculation', () => {
  it('partial overlaps, enclosure and half-open touching', async () => {
    const r = await seed(db.pool, [{ id: 'cam', stock: 2 }]);
    await rs.hold(req({ start: T('10:00'), end: T('14:00'), lines: [{ resourceId: r.cam!, quantity: 1 }] }));
    assert.deepEqual([
      await free(r.cam!, T('12:00'), T('16:00')), // starts inside
      await free(r.cam!, T('08:00'), T('12:00')), // ends inside
      await free(r.cam!, T('08:00'), T('16:00')), // encloses
      await free(r.cam!, T('11:00'), T('13:00')), // enclosed
      await free(r.cam!, T('14:00'), T('18:00')), // touches after
      await free(r.cam!, T('06:00'), T('10:00')), // touches before
    ], [1, 1, 1, 1, 2, 2]);
    await rs.hold(req({ start: T('12:00'), end: T('16:00'), lines: [{ resourceId: r.cam!, quantity: 1 }] }));
    assert.deepEqual([
      await free(r.cam!, T('08:00'), T('18:00')), // both overlap at 12:00-14:00
      await free(r.cam!, T('14:00'), T('18:00')), // only the second
      await free(r.cam!, T('06:00'), T('10:00')), // neither
      await free(r.cam!, T('10:00'), T('12:00')), // only the first
    ], [0, 1, 2, 1]);
    assert.equal(await reason(rs.hold(req({ start: T('13:00'), end: T('15:00'), lines: [{ resourceId: r.cam!, quantity: 1 }] }))), 'slot_unavailable');
    assert.equal(await reason(rs.hold(req({ start: T('14:00'), end: T('18:00'), lines: [{ resourceId: r.cam!, quantity: 1 }] }))), 'ok');
  });

  it('peak concurrent usage, not the sum of everything in the window', async () => {
    const r = await seed(db.pool, [{ id: 'mic', stock: 3 }]);
    await rs.hold(req({ start: T('10:00'), end: T('12:00'), lines: [{ resourceId: r.mic!, quantity: 2 }] }));
    await rs.hold(req({ start: T('14:00'), end: T('16:00'), lines: [{ resourceId: r.mic!, quantity: 2 }] }));
    assert.equal(await free(r.mic!, T('09:00'), T('17:00')), 1);
    assert.equal(await reason(rs.hold(req({ start: T('09:00'), end: T('17:00'), lines: [{ resourceId: r.mic!, quantity: 1 }] }))), 'ok');
    assert.equal(await reason(rs.hold(req({ start: T('09:00'), end: T('17:00'), lines: [{ resourceId: r.mic!, quantity: 1 }] }))), 'slot_unavailable');
    assert.equal(await free(r.mic!, T('12:00'), T('14:00')), 2);
  });

  it('two lines of one request on one resource: overlapping lines add up, separate slots do not', async () => {
    const r = await seed(db.pool, [{ id: 'van', stock: 1 }]);
    assert.equal(await reason(rs.hold(req({ lines: [
      { resourceId: r.van!, quantity: 1, start: T('08:00'), end: T('11:00') }, { resourceId: r.van!, quantity: 1, start: T('10:00'), end: T('12:00') }] }))), 'slot_unavailable');
    assert.equal(await inUse(r.van!), 0);
    assert.equal(await reason(rs.hold(req({ lines: [
      { resourceId: r.van!, quantity: 1, start: T('08:00'), end: T('10:00') }, { resourceId: r.van!, quantity: 1, start: T('18:00'), end: T('20:00') }] }))), 'ok');
  });

  it('buffers bound a hire from neighbours on both sides', async () => {
    const r = await seed(db.pool, [{ id: 'rig', stock: 1, before: 3600, after: 7200 }]);
    await rs.hold(req({ start: T('08:00'), end: T('10:00'), lines: [{ resourceId: r.rig!, quantity: 1 }] })); // occupies 07:00-12:00
    await rs.hold(req({ start: T('20:00'), end: T('22:00'), lines: [{ resourceId: r.rig!, quantity: 1 }] })); // occupies 19:00-24:00
    const at = (start: string, end: string) => reason(rs.hold(req({ start, end, lines: [{ resourceId: r.rig!, quantity: 1 }] })));
    assert.equal(await at(T('12:59'), T('17:00')), 'slot_unavailable'); // its before-buffer meets the earlier after-buffer
    assert.equal(await at(T('13:00'), T('17:01')), 'slot_unavailable'); // its after-buffer meets the later before-buffer
    assert.equal(await at(T('13:00'), T('17:00')), 'ok');
  });

  it('released, expired and cancelled holds stop counting; uncertain ones do not', async () => {
    const r = await seed(db.pool, [{ id: 'pa', stock: 1 }]);
    const one = () => req({ lines: [{ resourceId: r.pa!, quantity: 1 }] });
    const a = await rs.hold(one());
    await rs.release(a.id, 'agent_a');
    const b = await rs.hold(one());
    await db.pool.query(`update holds set expires_at = now() - interval '1 second' where id = $1`, [b.id]);
    await rs.expire(50);
    assert.equal((await db.pool.query('select state from holds where id = $1', [b.id])).rows[0].state, 'expired');
    const c = await rs.confirm((await rs.hold(one())).id, { requester: 'agent_a' });
    await rs.cancel(c.id, 'agent_a');
    const d = await rs.hold(one());
    await db.pool.query(`update holds set state = 'uncertain', expires_at = now() - interval '1 hour' where id = $1`, [d.id]);
    assert.equal(await reason(rs.hold(one())), 'slot_unavailable');
  });
});

describe('locking', () => {
  it('packages over overlapping resource sets in different orders: no deadlock, all or nothing', async () => {
    const r = await seed(db.pool, [{ id: 'a', stock: 3 }, { id: 'b', stock: 3 }, { id: 'c', stock: 3 }]);
    const ids = [r.a!, r.b!, r.c!];
    const orders = [[0, 1, 2], [2, 1, 0], [1, 0, 2], [2, 0, 1], [0, 2, 1], [1, 2, 0]];
    const outcomes = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      reason(rs.hold(req({ requester: `agent_${i}`, lines: orders[i % 6]!.map((j) => ({ resourceId: ids[j]!, quantity: 1 })) })))));
    assert.deepEqual([outcomes.filter((o) => o === 'ok').length, outcomes.filter((o) => o === 'slot_unavailable').length], [3, 27]);
    assert.deepEqual([await inUse(r.a!), await inUse(r.b!), await inUse(r.c!)], [3, 3, 3]);
  });

  it('concurrent reschedules onto other resources, holds and confirmations: no deadlock, nothing over-allocated', async () => {
    const r = await seed(db.pool, [{ id: 'a', stock: 50 }, { id: 'b', stock: 50 }, { id: 'c', stock: 50 }, { id: 'd', stock: 50 }]);
    const bookings = [];
    for (let i = 0; i < 10; i++) bookings.push(await rs.confirm((await rs.hold(req({ lines: [{ resourceId: r.a!, quantity: 1 }, { resourceId: r.b!, quantity: 1 }] }))).id, { requester: 'agent_a' }));
    const moves = bookings.map((b, i) => rs.reschedule({ bookingId: b.id, requester: 'agent_a', idempotencyKey: key(), start: T('12:00'), end: T('18:00'),
      lines: (i % 2 ? [r.d!, r.c!, r.a!] : [r.a!, r.c!, r.d!]).map((resourceId) => ({ resourceId, quantity: 1 })) }).then((h) => rs.confirm(h.id, { requester: 'agent_a', approvedTotalMinor: h.totalMinor })));
    const others = Array.from({ length: 20 }, (_, i) => rs.hold(req({ requester: `agent_${i}`, lines: (i % 2 ? [r.d!, r.b!, r.a!] : [r.a!, r.b!, r.d!]).map((resourceId) => ({ resourceId, quantity: 1 })) })));
    const settled = await Promise.allSettled([...moves, ...others]);
    assert.deepEqual(settled.filter((s) => s.status === 'rejected').map((s) => String((s as PromiseRejectedResult).reason)), []);
    assert.deepEqual([await inUse(r.a!), await inUse(r.b!), await inUse(r.c!), await inUse(r.d!)], [30, 20, 10, 30]);
  });

  it('expiry racing confirmation: never both the confirmation and a competing hold', async () => {
    for (let round = 0; round < 20; round++) {
      const r = await seed(db.pool, [{ id: 'ptz', stock: 1 }]);
      const h = await rs.hold(req({ lines: [{ resourceId: r.ptz!, quantity: 1 }] }));
      await db.pool.query(`update holds set expires_at = clock_timestamp() + make_interval(secs => $2) where id = $1`, [h.id, (round % 10) / 1000]);
      const [confirmed, competitor] = await Promise.all([
        reason(rs.confirm(h.id, { requester: 'agent_a' })),
        reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.ptz!, quantity: 1 }] }))),
        rs.expire(10)]);
      assert.ok(!(confirmed === 'ok' && competitor === 'ok'), `round ${round}`);
      assert.ok(['ok', 'hold_expired'].includes(confirmed) && ['ok', 'slot_unavailable'].includes(competitor));
      assert.ok(await inUse(r.ptz!) <= 1);
    }
  });
});

describe('state transitions', () => {
  it('released, expired, superseded and uncertain holds cannot be confirmed by an ordinary confirmation', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 10 }]);
    const one = () => req({ lines: [{ resourceId: r.led!, quantity: 1 }] });
    const released = await rs.hold(one());
    await rs.release(released.id, 'agent_a');
    assert.equal(await reason(rs.confirm(released.id, { requester: 'agent_a' })), 'hold_expired');
    const expired = await rs.hold(one());
    await db.pool.query(`update holds set expires_at = now() - interval '1 second' where id = $1`, [expired.id]);
    await rs.expire(50);
    assert.equal(await reason(rs.confirm(expired.id, { requester: 'agent_a' })), 'hold_expired');
    const uncertain = await rs.hold(one());
    await db.pool.query(`update holds set state = 'uncertain' where id = $1`, [uncertain.id]);
    assert.equal(await reason(rs.confirm(uncertain.id, { requester: 'agent_a' })), 'invalid_transition');
    assert.equal((await db.pool.query('select state from holds where id = $1', [uncertain.id])).rows[0].state, 'uncertain');
    assert.equal(await reason(rs.reconcileHold(released.id, 'agent_a', 'release')), 'invalid_transition');
    assert.equal(await reason(rs.confirm(released.id, { requester: 'agent_b' })), 'unknown_hold');
  });

  it('a second reschedule supersedes the first, even onto overlapping dates; a cancelled booking cannot be rescheduled', async () => {
    const r = await seed(db.pool, [{ id: 'led', stock: 2 }]);
    const b = await rs.confirm((await rs.hold(req({ lines: [{ resourceId: r.led!, quantity: 2 }] }))).id, { requester: 'agent_a' });
    const move = (start: string, end: string) => rs.reschedule({ bookingId: b.id, requester: 'agent_a', idempotencyKey: key(), start, end, lines: [{ resourceId: r.led!, quantity: 2 }] });
    const first = await move(T('10:00', '2027-04-05'), T('18:00', '2027-04-05'));
    const second = await move(T('12:00', '2027-04-05'), T('20:00', '2027-04-05'));
    assert.equal((await db.pool.query('select state from holds where id = $1', [first.id])).rows[0].state, 'released');
    assert.equal(await reason(rs.confirm(first.id, { requester: 'agent_a' })), 'hold_expired');
    assert.equal((await rs.confirm(second.id, { requester: 'agent_a' })).start, new Date(T('12:00', '2027-04-05')).toISOString());
    assert.equal(await inUse(r.led!), 2);
    await rs.cancel(b.id, 'agent_a');
    assert.equal(await reason(move(T('10:00', '2027-04-07'), T('18:00', '2027-04-07'))), 'invalid_transition');
    assert.equal(await inUse(r.led!), 0);
  });
});

describe('idempotency under concurrency', () => {
  it('one key, different bodies at once: one hold, the rest idempotency_conflict', async () => {
    const r = await seed(db.pool, [{ id: 'a', stock: 5 }, { id: 'b', stock: 5 }, { id: 'c', stock: 5 }]);
    const ids = [r.a!, r.b!, r.c!];
    const outcomes = await Promise.all(Array.from({ length: 9 }, (_, i) =>
      reason(rs.hold(req({ idempotencyKey: 'contested', lines: [{ resourceId: ids[i % 3]!, quantity: 1 + Math.floor(i / 3) }] })))));
    assert.equal(outcomes.filter((o) => o === 'ok').length, 1);
    assert.equal(outcomes.filter((o) => o === 'idempotency_conflict').length, 8);
    assert.equal(Number((await db.pool.query(`select count(*) from holds where idempotency_key = 'contested'`)).rows[0].count), 1);
  });
});

describe('budget cooperation edge', () => {
  it('a lost budget answer after the hold has lapsed does not revive the hold', async () => {
    const r = await seed(db.pool, [{ id: 'rig', stock: 1 }]);
    let competitor = '';
    const budget: BudgetHolds = {
      async reserve(x) {
        await db.pool.query(`update holds set expires_at = now() - interval '1 second' where id = $1`, [x.ref]);
        competitor = await reason(rs.hold(req({ requester: 'agent_b', lines: [{ resourceId: r.rig!, quantity: 1 }] })));
        throw new Error('timeout');
      },
      async commit() { throw new Error('not reached'); },
      async release() { throw new Error('not reached'); },
    };
    const o = await rs.bookWithBudget(req({ lines: [{ resourceId: r.rig!, quantity: 1 }] }), budget);
    assert.equal(competitor, 'ok');
    assert.deepEqual([o.outcome, (o as { reason?: string }).reason], ['refused', 'hold_expired']);
    assert.equal(await inUse(r.rig!), 1);
    assert.notEqual(await reason(rs.reconcileHold(o.holdId, 'agent_a', 'confirm')), 'ok');
    assert.equal(await inUse(r.rig!), 1);
  });
});
