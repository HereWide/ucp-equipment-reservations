/**
 * Reference implementation: atomic multi-resource equipment holds on PostgreSQL.
 *
 *   availability  free quantity per line (peak in use over the buffer-widened period); nothing is held
 *   hold          all lines or none; resource rows locked FOR UPDATE in id order; idempotent per (requester, key)
 *   confirm       hold -> booking, atomically; a replacement hold swaps itself in for the booking it replaces
 *   reschedule    = a new hold that replaces a booking; the original stays untouched until confirm
 *   cancel        booking cancelled, its hold released
 *   release       give an active hold back; expire: workers release lapsed holds (SKIP LOCKED)
 *   bookWithBudget  cooperation with a separate budget reservation: explicit compensation, never atomic across systems
 *   reconcile*    a person resolves an `uncertain` hold or booking. Never retried automatically.
 *
 * Lock order everywhere: booking -> hold -> resources (id order). Deliberately small: it shows behaviour, it is not a product.
 */
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';

export class ReservationError extends Error {
  readonly reason: string;
  readonly status: number;
  readonly details: Record<string, unknown>;
  constructor(reason: string, status: number, details: Record<string, unknown> = {}) {
    super(reason);
    this.reason = reason;
    this.status = status;
    this.details = details;
  }
}

export type LineInput = { resourceId: string; quantity: number; start?: string; end?: string };
export type HoldInput = { requester: string; idempotencyKey: string; start: string; end: string; lines: LineInput[]; ttlSeconds?: number; replacesBookingId?: string };
export type Hold = { id: string; state: string; start: string; end: string; expiresAt: string; totalMinor: number; currency: string; replacesBookingId: string | null; replayed: boolean };
export type Booking = { id: string; holdId: string; state: string; start: string; end: string; totalMinor: number; currency: string; replayed?: boolean };

/**
 * A separate system that holds money or budget. Only BudgetRefused is a definite "no"; any other failure means "outcome unknown".
 * `reserve` must be idempotent per idempotencyKey (bookWithBudget passes the hold id), and `commit` per (id, amount): repeating
 * either with the same arguments must not create a second hold or a second commitment.
 */
export class BudgetRefused extends Error { readonly reason: string; constructor(reason = 'budget_refused') { super(reason); this.reason = reason; } }
export interface BudgetHolds {
  reserve(r: { ref: string; amountMinor: number; currency: string; idempotencyKey: string }): Promise<{ id: string }>;
  commit(id: string, amountMinor: number): Promise<void>;
  release(id: string): Promise<void>;
}
export type BookOutcome = { outcome: 'confirmed'; hold: Hold; booking: Booking } | { outcome: 'refused'; reason: string; holdId: string } | { outcome: 'uncertain'; holdId: string; booking?: Booking };

const DAY = 86_400_000;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const parseInstant = (s: unknown): number => {
  if (typeof s !== 'string' || !ISO_UTC.test(s) || Number.isNaN(Date.parse(s))) throw new ReservationError('invalid_period', 422, { fix: 'Use an RFC 3339 UTC instant such as 2027-03-01T09:00:00Z.' });
  return Date.parse(s);
};
const iso = (d: Date) => d.toISOString();

/** Peak quantity in use at any instant of [ws, we): the maximum of the running sum at the window start and at each allocation start. */
export function peak(rows: { s: number; e: number; q: number }[], ws: number, we: number): number {
  const points = [ws, ...rows.map((r) => r.s).filter((s) => s > ws && s < we)];
  return Math.max(0, ...points.map((p) => rows.filter((r) => r.s <= p && p < r.e).reduce((n, r) => n + r.q, 0)));
}

type Line = { resourceId: string; quantity: number; s: number; e: number };
type Resource = { id: string; supplier: string; stock: number; before: number; after: number; currency: string; price: number };

export class Reservations {
  readonly pool: pg.Pool;
  constructor(pool: pg.Pool) { this.pool = pool; }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  private static lines(input: { start: string; end: string; lines: LineInput[] }): { start: number; end: number; lines: Line[] } {
    const start = parseInstant(input.start), end = parseInstant(input.end);
    if (end <= start) throw new ReservationError('invalid_period', 422, { fix: 'end must be after start (half-open interval).' });
    if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > 50) throw new ReservationError('invalid_request', 422, { fix: 'Between 1 and 50 lines.' });
    const lines = input.lines.map((l) => {
      if (!Number.isSafeInteger(l.quantity) || l.quantity < 1) throw new ReservationError('invalid_request', 422, { fix: 'quantity must be a positive integer.' });
      const s = l.start ? parseInstant(l.start) : start, e = l.end ? parseInstant(l.end) : end;
      if (e <= s) throw new ReservationError('invalid_period', 422);
      return { resourceId: l.resourceId, quantity: l.quantity, s, e };
    });
    return { start, end, lines };
  }

  /** Occupied rows of one resource overlapping [from, to): converted and uncertain holds always, active holds until they expire. */
  private static async occupied(c: pg.PoolClient, resourceId: string, from: number, to: number, exclude: string[]) {
    const r = await c.query<{ s: Date; e: Date; q: number }>(
      `select l.occ_start as s, l.occ_end as e, l.quantity as q from hold_lines l join holds h on h.id = l.hold_id
        where l.resource_id = $1 and l.occ_start < $3 and l.occ_end > $2 and h.id <> all($4::text[])
          and (h.state in ('converted', 'uncertain') or (h.state = 'active' and h.expires_at > clock_timestamp()))`,
      [resourceId, new Date(from), new Date(to), exclude]);
    return r.rows.map((x) => ({ s: x.s.getTime(), e: x.e.getTime(), q: x.q }));
  }

  /** Lock the resources in id order, then compute free quantity per line, counting earlier lines of the same request. */
  private static async check(c: pg.PoolClient, lines: Line[], exclude: string[]) {
    const ids = [...new Set(lines.map((l) => l.resourceId))].sort();
    const res = await c.query<{ id: string; supplier: string; stock: number; buffer_before_s: number; buffer_after_s: number; currency: string; price_minor: string }>(
      'select id, supplier, stock, buffer_before_s, buffer_after_s, currency, price_minor::text from resources where id = any($1) order by id for update', [ids]);
    if (res.rowCount !== ids.length) throw new ReservationError('unknown_resource', 404);
    const byId = new Map<string, Resource>(res.rows.map((r) => [r.id, { id: r.id, supplier: r.supplier, stock: r.stock, before: r.buffer_before_s * 1000, after: r.buffer_after_s * 1000, currency: r.currency, price: Number(r.price_minor) }]));
    if (new Set([...byId.values()].map((r) => r.supplier)).size > 1) throw new ReservationError('invalid_request', 422, { fix: 'One supplier per hold.' });
    if (new Set([...byId.values()].map((r) => r.currency)).size > 1) throw new ReservationError('currency_mismatch', 422);
    const placed: { resourceId: string; s: number; e: number; q: number }[] = [];
    const out = [];
    for (const l of lines) {
      const r = byId.get(l.resourceId)!;
      const occ = { s: l.s - r.before, e: l.e + r.after };
      const rows = [...(await Reservations.occupied(c, r.id, occ.s, occ.e, exclude)), ...placed.filter((p) => p.resourceId === r.id && p.s < occ.e && p.e > occ.s)];
      const free = r.stock - peak(rows, occ.s, occ.e);
      out.push({ ...l, occ, free, ok: l.quantity <= free, resource: r });
      placed.push({ resourceId: r.id, s: occ.s, e: occ.e, q: l.quantity });
    }
    return out;
  }

  /** What is free for these lines. Holds nothing, so the answer may be stale by the time a hold is requested. */
  async availability(input: { start: string; end: string; lines: LineInput[] }) {
    const p = Reservations.lines(input);
    const checked = await this.tx((c) => Reservations.check(c, p.lines, []));
    return { available: checked.every((l) => l.ok), lines: checked.map((l) => ({ resourceId: l.resourceId, requested: l.quantity, free: Math.max(0, l.free), available: l.ok })) };
  }

  private static view(h: Record<string, any>, replayed: boolean): Hold {
    return { id: h.id, state: h.state, start: iso(h.period_start), end: iso(h.period_end), expiresAt: iso(h.expires_at), totalMinor: Number(h.total_minor), currency: h.currency, replacesBookingId: h.replaces_booking_id, replayed };
  }

  /** Hold every line or none. The same (requester, key) with the same request returns the same hold; a different request is `idempotency_conflict`. */
  async hold(input: HoldInput): Promise<Hold> {
    const p = Reservations.lines(input);
    const ttl = input.ttlSeconds ?? 900;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400) throw new ReservationError('invalid_request', 422, { fix: 'ttlSeconds between 1 and 86400.' });
    const norm = p.lines.map((l) => [l.resourceId, l.quantity, l.s, l.e] as const).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const fingerprint = createHash('sha256').update(JSON.stringify([p.start, p.end, norm, input.replacesBookingId ?? null])).digest('base64url');
    try {
      return await this.tx(async (c) => {
        const exclude: string[] = [];
        let original: { supplier: string; currency: string } | undefined;
        if (input.replacesBookingId) {
          const b = await c.query<{ hold_id: string; state: string; currency: string }>('select hold_id, state, currency from bookings where id = $1 and requester = $2 for update', [input.replacesBookingId, input.requester]);
          if (b.rowCount === 0) throw new ReservationError('unknown_booking', 404);
          if (b.rows[0]!.state !== 'confirmed') throw new ReservationError('invalid_transition', 409, { state: b.rows[0]!.state });
          const s = await c.query<{ supplier: string }>('select distinct r.supplier from hold_lines l join resources r on r.id = l.resource_id where l.hold_id = $1', [b.rows[0]!.hold_id]);
          original = { supplier: s.rows[0]!.supplier, currency: b.rows[0]!.currency };
          // The booking's own stock is counted once, so an overlapping move works. A pending reschedule of the same booking is
          // superseded below in this transaction, so it must not block its replacement either.
          const pending = await c.query<{ id: string }>("select id from holds where replaces_booking_id = $1 and state = 'active'", [input.replacesBookingId]);
          exclude.push(b.rows[0]!.hold_id, ...pending.rows.map((x) => x.id));
        }
        const checked = await Reservations.check(c, p.lines, exclude);
        // A reschedule moves a booking in time or onto other units; it never changes who supplies it or the currency it is priced
        // in. Otherwise an equal number in another currency would pass as "price unchanged", and the price delta would be meaningless.
        if (original) {
          const r = checked[0]!.resource;
          if (r.supplier !== original.supplier) throw new ReservationError('invalid_request', 422, { fix: 'A reschedule stays with the same supplier. Book the other supplier separately.' });
          if (r.currency !== original.currency) throw new ReservationError('currency_mismatch', 422, { fix: 'A reschedule stays in the currency of the original booking.' });
        }
        // After the resource locks: concurrent identical requests serialise here and the later one replays.
        const prior = await c.query('select * from holds where requester = $1 and idempotency_key = $2', [input.requester, input.idempotencyKey]);
        if (prior.rowCount) {
          if (prior.rows[0].fingerprint !== fingerprint) throw new ReservationError('idempotency_conflict', 409);
          return Reservations.view(prior.rows[0], true);
        }
        const short = checked.find((l) => !l.ok);
        if (short) throw new ReservationError('slot_unavailable', 409, { resourceId: short.resourceId, requested: short.quantity, free: Math.max(0, short.free) });
        const days = Math.ceil((p.end - p.start) / DAY);
        const total = checked.reduce((n, l) => n + l.quantity * l.resource.price * days, 0);
        const id = `hld_${randomUUID()}`;
        const h = await c.query(
          `insert into holds (id, requester, idempotency_key, fingerprint, state, period_start, period_end, total_minor, currency, expires_at, replaces_booking_id)
           values ($1, $2, $3, $4, 'active', $5, $6, $7, $8, clock_timestamp() + make_interval(secs => $9), $10) returning *`,
          [id, input.requester, input.idempotencyKey, fingerprint, new Date(p.start), new Date(p.end), total, checked[0]!.resource.currency, ttl, input.replacesBookingId ?? null]);
        for (const l of checked) await c.query('insert into hold_lines (hold_id, resource_id, quantity, occ_start, occ_end) values ($1, $2, $3, $4, $5)', [id, l.resourceId, l.quantity, new Date(l.occ.s), new Date(l.occ.e)]);
        // One pending reschedule per booking: a new request supersedes the previous one.
        if (input.replacesBookingId) await c.query(`update holds set state = 'released', reason = 'superseded' where replaces_booking_id = $1 and state = 'active' and id <> $2`, [input.replacesBookingId, id]);
        return Reservations.view(h.rows[0], false);
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ReservationError('idempotency_conflict', 409);
      throw e;
    }
  }

  /** A reschedule is a new hold that replaces a booking. The booking and its stock are untouched until `confirm`. */
  async reschedule(input: Omit<HoldInput, 'replacesBookingId'> & { bookingId: string }): Promise<Hold & { priceDeltaMinor: number }> {
    const old = await this.pool.query<{ total_minor: string }>('select total_minor::text from bookings where id = $1 and requester = $2', [input.bookingId, input.requester]);
    if (old.rowCount === 0) throw new ReservationError('unknown_booking', 404);
    const h = await this.hold({ ...input, replacesBookingId: input.bookingId });
    return { ...h, priceDeltaMinor: h.totalMinor - Number(old.rows[0].total_minor) };
  }

  /** Convert an active hold. A replacement hold swaps in for its booking (old hold released) only if the price is unchanged or the caller approves exactly the new total. */
  async confirm(holdId: string, opts: { requester: string; approvedTotalMinor?: number; allowUncertain?: boolean }): Promise<Booking> {
    try {
      return await this.tx(async (c) => {
        const pre = await c.query<{ replaces_booking_id: string | null }>('select replaces_booking_id from holds where id = $1 and requester = $2', [holdId, opts.requester]);
        if (pre.rowCount === 0) throw new ReservationError('unknown_hold', 404);
        const replaces = pre.rows[0]!.replaces_booking_id;
        const old = replaces ? (await c.query<{ id: string; hold_id: string; state: string; total_minor: string; currency: string }>('select id, hold_id, state, total_minor::text, currency from bookings where id = $1 for update', [replaces])).rows[0] : undefined;
        const hold = (await c.query('select * from holds where id = $1 for update', [holdId])).rows[0];
        if (hold.state === 'converted') {
          const b = (await c.query('select * from bookings where hold_id = $1', [holdId])).rows[0];
          if (!b) throw new ReservationError('invalid_transition', 409, { state: 'converted' });
          return { ...Reservations.booking(b), replayed: true };
        }
        if (hold.state === 'uncertain' && !opts.allowUncertain) throw new ReservationError('invalid_transition', 409, { state: hold.state, fix: 'An uncertain hold is settled by reconciliation.' });
        if (hold.state !== 'active' && hold.state !== 'uncertain') throw new ReservationError('hold_expired', 410, { state: hold.state });
        await c.query('select 1 from resources where id in (select resource_id from hold_lines where hold_id = $1) order by id for update', [holdId]);
        // The clock is read AFTER the resource locks: a competing hold that already treated this one as lapsed was serialised first.
        if (hold.state === 'active' && (await c.query('select $1::timestamptz <= clock_timestamp() as gone', [hold.expires_at])).rows[0].gone) throw new ReservationError('hold_expired', 410);
        if (old) {
          if (old.state !== 'confirmed') throw new ReservationError('invalid_transition', 409, { state: old.state });
          // Amounts are only comparable in one currency (also enforced when the replacement hold is made).
          if (old.currency !== hold.currency) throw new ReservationError('currency_mismatch', 422);
          if (Number(old.total_minor) !== Number(hold.total_minor) && opts.approvedTotalMinor !== Number(hold.total_minor))
            throw new ReservationError('price_changed', 409, { previousTotalMinor: Number(old.total_minor), newTotalMinor: Number(hold.total_minor), fix: 'Re-quote, obtain authority for the new total, then confirm with approvedTotalMinor.' });
          await c.query(`update holds set state = 'released', reason = 'rescheduled' where id = $1`, [old.hold_id]);
          await c.query(`update holds set state = 'converted' where id = $1`, [holdId]);
          const b = await c.query('update bookings set hold_id = $2, period_start = $3, period_end = $4, total_minor = $5 where id = $1 returning *', [old.id, holdId, hold.period_start, hold.period_end, hold.total_minor]);
          return Reservations.booking(b.rows[0]);
        }
        await c.query(`update holds set state = 'converted' where id = $1`, [holdId]);
        const b = await c.query(
          `insert into bookings (id, hold_id, requester, state, period_start, period_end, total_minor, currency) values ($1, $2, $3, 'confirmed', $4, $5, $6, $7) returning *`,
          [`bkg_${randomUUID()}`, holdId, hold.requester, hold.period_start, hold.period_end, hold.total_minor, hold.currency]);
        return Reservations.booking(b.rows[0]);
      });
    } catch (e) {
      if (e instanceof ReservationError && e.reason === 'hold_expired') await this.pool.query(`update holds set state = 'expired' where id = $1 and state = 'active' and expires_at <= clock_timestamp()`, [holdId]);
      throw e;
    }
  }

  private static booking(b: Record<string, any>): Booking {
    return { id: b.id, holdId: b.hold_id, state: b.state, start: iso(b.period_start), end: iso(b.period_end), totalMinor: Number(b.total_minor), currency: b.currency };
  }

  /** Release an active hold early. Releasing twice is not an error. */
  async release(holdId: string, requester: string, reason = 'released'): Promise<{ state: string }> {
    return this.tx(async (c) => {
      const h = await c.query<{ state: string }>('select state from holds where id = $1 and requester = $2 for update', [holdId, requester]);
      if (h.rowCount === 0) throw new ReservationError('unknown_hold', 404);
      if (h.rows[0]!.state !== 'active') return { state: h.rows[0]!.state };
      await c.query(`update holds set state = 'released', reason = $2 where id = $1`, [holdId, reason]);
      return { state: 'released' };
    });
  }

  /** Cancel a booking and free its stock. Idempotent. Any pending reschedule hold goes with it. */
  async cancel(bookingId: string, requester: string): Promise<Booking> {
    return this.tx(async (c) => {
      const b = (await c.query('select * from bookings where id = $1 and requester = $2 for update', [bookingId, requester])).rows[0];
      if (!b) throw new ReservationError('unknown_booking', 404);
      if (b.state === 'cancelled') return Reservations.booking(b);
      await c.query(`update holds set state = 'released', reason = 'cancelled' where (id = $1 or (replaces_booking_id = $2 and state = 'active')) and state in ('converted', 'active', 'uncertain')`, [b.hold_id, bookingId]);
      return Reservations.booking((await c.query(`update bookings set state = 'cancelled' where id = $1 returning *`, [bookingId])).rows[0]);
    });
  }

  /** Expiry worker. Any number may run at once: SKIP LOCKED means each lapsed hold is claimed by exactly one. Budget holds are released afterwards. */
  async expire(batch = 25, budget?: BudgetHolds): Promise<{ expired: string[]; budgetReleaseFailed: string[] }> {
    const rows = await this.tx(async (c) => (await c.query<{ id: string; budget_ref: string | null }>(
      `update holds set state = 'expired' where id in (select id from holds where state = 'active' and expires_at <= clock_timestamp() order by expires_at limit $1 for update skip locked) returning id, budget_ref`, [batch])).rows);
    const failed: string[] = [];
    for (const r of rows) if (budget && r.budget_ref) await budget.release(r.budget_ref).catch(() => failed.push(r.id)); // left for reconciliation; the budget side also expires
    return { expired: rows.map((r) => r.id), budgetReleaseFailed: failed };
  }

  /** Equipment first, budget second, confirm third, commit last. Every step is atomic alone; failures are compensated, never assumed atomic together. */
  async bookWithBudget(input: HoldInput, budget: BudgetHolds): Promise<BookOutcome> {
    const hold = await this.hold(input);
    // A repeat of an earlier call (same requester and key) reports what that call recorded. After an uncertain, refused or
    // completed outcome it never calls the budget system again: no second reservation, no retried commit, no compensation
    // that would undo a hold a person is reconciling.
    if (hold.replayed && hold.state !== 'active') {
      const recorded = await this.recordedOutcome(hold);
      if (recorded) return recorded;
      // Otherwise the earlier call confirmed the booking but did not record the commit (it stopped, or is still running):
      // the steps below finish that same commitment, with the same budget hold and amount (see BudgetHolds).
    }
    let ref: string;
    try {
      ref = (await budget.reserve({ ref: hold.id, amountMinor: hold.totalMinor, currency: hold.currency, idempotencyKey: hold.id })).id;
    } catch (e) {
      if (e instanceof BudgetRefused) { await this.release(hold.id, input.requester, 'budget_refused'); return { outcome: 'refused', reason: e.reason, holdId: hold.id }; }
      // Unknown outcome: keep the equipment held, do not retry, a person reconciles. A hold that has already lapsed is not
      // revived (its stock may be someone else's by now); the budget side's TTL and reconciliation cover any budget held.
      if (!(await this.markUncertain(hold.id))) return { outcome: 'refused', reason: 'hold_expired', holdId: hold.id };
      return { outcome: 'uncertain', holdId: hold.id };
    }
    await this.pool.query('update holds set budget_ref = $2 where id = $1', [hold.id, ref]);
    let booking: Booking;
    try {
      booking = await this.confirm(hold.id, { requester: input.requester });
    } catch (e) {
      if (!(e instanceof ReservationError)) { await this.markUncertain(hold.id); return { outcome: 'uncertain', holdId: hold.id }; }
      await budget.release(ref).catch(() => undefined); // compensation; if this fails too the budget hold lapses by its own TTL
      return { outcome: 'refused', reason: e.reason, holdId: hold.id };
    }
    try {
      await budget.commit(ref, hold.totalMinor);
    } catch {
      await this.pool.query(`update bookings set state = 'uncertain' where id = $1 and state = 'confirmed'`, [booking.id]);
      return { outcome: 'uncertain', holdId: hold.id, booking: { ...booking, state: 'uncertain' } };
    }
    // If this write is lost, a repeat re-sends the same commit, which BudgetHolds accepts idempotently.
    await this.pool.query('update holds set budget_committed_at = now() where id = $1', [hold.id]).catch(() => undefined);
    return { outcome: 'confirmed', hold: { ...hold, state: 'converted' }, booking };
  }

  /** The outcome an earlier bookWithBudget call recorded for this hold, or null if it confirmed the booking without recording the commit. */
  private async recordedOutcome(hold: Hold): Promise<BookOutcome | null> {
    if (hold.state === 'uncertain') return { outcome: 'uncertain', holdId: hold.id };
    const h = (await this.pool.query<{ reason: string | null; committed: boolean }>('select reason, budget_committed_at is not null as committed from holds where id = $1', [hold.id])).rows[0]!;
    if (hold.state !== 'converted') return { outcome: 'refused', reason: hold.state === 'expired' ? 'hold_expired' : (h.reason ?? hold.state), holdId: hold.id };
    const b = (await this.pool.query('select * from bookings where hold_id = $1', [hold.id])).rows[0];
    if (!b) return { outcome: 'refused', reason: 'invalid_transition', holdId: hold.id };
    const booking = { ...Reservations.booking(b), replayed: true };
    if (booking.state === 'uncertain') return { outcome: 'uncertain', holdId: hold.id, booking };
    if (h.committed) return { outcome: 'confirmed', hold, booking };
    return null;
  }

  /** Turn a still-live active hold into `uncertain`. Same lock order and clock rule as `confirm`, so a lapsed hold whose stock a competitor has taken is never revived. */
  private markUncertain(holdId: string): Promise<boolean> {
    return this.tx(async (c) => {
      const pre = await c.query<{ replaces_booking_id: string | null }>('select replaces_booking_id from holds where id = $1', [holdId]);
      if (pre.rows[0]?.replaces_booking_id) await c.query('select 1 from bookings where id = $1 for update', [pre.rows[0].replaces_booking_id]);
      const h = await c.query<{ state: string }>('select state from holds where id = $1 for update', [holdId]);
      if (h.rows[0]?.state !== 'active') return false;
      await c.query('select 1 from resources where id in (select resource_id from hold_lines where hold_id = $1) order by id for update', [holdId]);
      const r = await c.query(`update holds set state = 'uncertain' where id = $1 and state = 'active' and expires_at > clock_timestamp()`, [holdId]);
      return r.rowCount === 1;
    });
  }

  /** A person settles an `uncertain` hold: confirm it (if the money is confirmed) or release the equipment. */
  async reconcileHold(holdId: string, requester: string, decision: 'confirm' | 'release'): Promise<{ state: string; booking?: Booking }> {
    if (decision === 'confirm') { const booking = await this.confirm(holdId, { requester, allowUncertain: true }); return { state: 'converted', booking }; }
    const r = await this.pool.query(`update holds set state = 'released', reason = 'reconciled' where id = $1 and requester = $2 and state = 'uncertain'`, [holdId, requester]);
    if (r.rowCount === 0) throw new ReservationError('invalid_transition', 409);
    return { state: 'released' };
  }

  /** A person settles an `uncertain` booking: it stands (confirmed) or is cancelled. */
  async reconcileBooking(bookingId: string, requester: string, decision: 'confirmed' | 'cancelled'): Promise<Booking> {
    if (decision === 'cancelled') return this.cancel(bookingId, requester);
    const r = await this.pool.query(`update bookings set state = 'confirmed' where id = $1 and requester = $2 and state = 'uncertain' returning *`, [bookingId, requester]);
    if (r.rowCount === 0) throw new ReservationError('invalid_transition', 409);
    return Reservations.booking(r.rows[0]);
  }
}
