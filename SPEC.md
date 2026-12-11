# Multi-resource equipment reservations for agentic commerce

**Status:** experimental draft (0.1, 10 December 2026). This is **not** an approved UCP capability. The extension name used in the examples, `com.herewide.local_services.equipment_reservations`, is a vendor namespace under a domain Herewide controls, as UCP's namespace authority rules require; its schemas are to be hosted at the matching https://herewide.com origin. A UCP council may rename it on adoption. The key words MUST, SHOULD and MAY are used as in RFC 2119, for discussion; nothing here is normative until a council adopts it.

Wire names are `snake_case` (see [schemas/](schemas/)). The reference implementation uses `camelCase` internally; that is a language convention, not part of the proposal.

## 1. Problem

The Local Services charter (ucp#922) names rentals, "exclusive use of equipment for a duration", and "real-time slot computation over staff and resource calendars, with holds" as its core primitive. In commercial equipment hire (for example a business that hires AV equipment to conferences), one booking is rarely one resource:

- **Equipment and accessories:** two LED walls, a sound system, cables and rigging. Each has a limited **quantity** and the same hire period.
- **A technician:** one person, whose time is also exclusive.
- **Delivery and collection:** a van is needed in a slot *before* the hire starts and another *after* it ends, but not during it.
- **Buffers between hires:** a unit needs prep, testing and transport before it can go out again. The gap between two hires of one unit must cover the first hire's after-buffer plus the second hire's before-buffer.

Operators know how this breaks. Stock is double-booked when two buyers see the same availability. Holds are never released, so stock stays blocked. A request for six things succeeds for five, and the buyer is left with a partial booking. A reschedule drops the original booking before the new dates are secured. A booking is confirmed but nobody authorised the money, or the money is taken for a booking that was never confirmed.

An agent buying on behalf of an organisation makes each of these more likely: it retries, it runs in parallel with other agents, and it can be interrupted between steps. This draft specifies the behaviour a supplier needs so that those cases are impossible or detectable, and it ships a small reference implementation with tests that show each claim.

## 2. What exists, and how this builds on it

This draft does not propose a competing scheduling standard. It adds one requirement set (atomic multi-resource holds with quantities and buffers) on top of work already in progress. Credit, as read on 10 December 2026 and rechecked on 11 December 2026 against UCP release 2026-08-25 (with the main branch for drafts not yet released) and USP version 2026-08-20:

| Prior work | What it gives | What this draft adds |
|---|---|---|
| **ucp#922** (issue: Local Services charter) | Rentals and holds are in scope | Concrete behaviour for equipment hire |
| **Wix Universal Scheduling Protocol** (USP, Apache-2.0) | Terms: resources and resource requirements, `rental` vertical, holds with `active`/`expired`/`released`/`converted`, hold conversion and its failure matrix, `slot_unavailable`, `hold_expired`, `invalid_transition`, idempotent replay of a converted hold; service-level `buffer_before` and `buffer_after` | One hold over *several* resources at once, with per-line quantities of interchangeable stock and per-line periods; buffers on the resource rather than the service |
| **ucp discussion #1022** (mbenvenuto; comments including the resource and buffer points and the catalog-side input from the Meta contributor) | Services versus bookable resources; two-phase hold and commit; setup and cleanup buffers | Buffers as a stated rule for adjacent hires, with a tested boundary |
| **ucp#479** (issue; nanne-rl, booking availability) | Day and slot views, `available_count`, capacity | Availability that returns the **peak** free quantity over the widened period |
| **ucp discussion #1198** (saschawitaseck) | Long provisional holds and ranked second holds for venues | Not covered. This draft is the short-lease hold only; see open question 3 |
| **ucp#1128** (issue; Flyger1an) | Price-changing reschedule: quote first, keep the original until the buyer approves | Adopted in §7 and tested for multi-line holds |
| **ucp discussion #1165** (mortgages11-sketch) | Quote-first enquiry that precedes any slot | Out of scope here; a quote leads to a hold, which this draft covers |
| **UCP lodging booking capability** (`dev.ucp.lodging.booking`; a draft on the UCP main branch, not in release 2026-08-25) | A booking session that may place a temporary soft hold on inventory, with cancellation | A similar lifecycle; no room or rate inventory here |
| **[ucp-purchasing-authority](https://github.com/HereWide/ucp-purchasing-authority/blob/main/SPEC.md)** (sibling draft) | Concurrency-safe organisational budget reservation | §9: the two reservations cooperate |

We did not use `ligament-oss/ucp-scheduling-extension` (no licence). No code, text or schemas were copied from another project; USP's hold state names and three of its reason codes are reused as identifiers, for compatibility.

## 3. Model

| Concept | Definition | USP term |
|---|---|---|
| **Resource** | Something with `stock` (a quantity of interchangeable units), a `kind` (`equipment`, `accessory`, `technician`, `delivery`, `collection`), a buffer before and after each hire, a currency and a per-unit price | Resource (`rental`) |
| **Line** | A resource, a positive integer quantity, and optionally its own period (a delivery slot) | Resource requirement |
| **Package** | A named bundle of lines | Service with resource requirements |
| **Hold** | All lines of a request, occupied for a TTL: `active`, then `converted`, `released` or `expired`; `uncertain` is the extra state of §9 | Hold (same four states) |
| **Booking** | A confirmed hold: `confirmed`, `cancelled`, or `uncertain` | Booking |
| **Occupancy** | A line's period widened by its resource's buffers: `[start - before, end + after)` | (internal) |

**Time.** All instants are RFC 3339 UTC. Periods are **half-open** `[start, end)`: a hire that ends at 14:00 and one that starts at 14:00 do not overlap before buffers are applied. Local time zones belong at the edge (display, working hours), not in the reservation.

**Quantities** are integers. A resource with stock 12 can be held by many requests so long as, at every instant, the quantities in use sum to at most 12.

**Availability** of a line is `stock - peak`, where `peak` is the maximum quantity in use at any instant of the line's widened period. It is not the sum of everything that merely overlaps: two non-overlapping hires inside a long window do not add up. A refusal names the resource, the quantity requested and the quantity free.

**Buffers.** Two hires of one unit conflict when their widened intervals overlap. Equivalently, the gap between them must be at least the first one's after-buffer plus the second one's before-buffer. A delivery line occupies the van only in its own slot, before and after the hire, not during it.

**Price** is illustrative: `quantity x unit price x started 24-hour periods of the hire`, summed. A supplier may price however it likes; the reservation only needs a total in minor units and a currency (§7 depends on the total changing).

## 4. Atomic multi-resource holds

A hold request names a period, a list of lines, an idempotency key and optionally a TTL. The supplier MUST:

1. Hold **every** line or **none**. If any line is unavailable, nothing is held and the refusal is `slot_unavailable` with the first short resource.
2. Count capacity from the moment the hold is created, not when it is confirmed (as USP does for `group` and `reservation` holds).
3. Expire the hold at `expires_at`. After that instant its quantities MUST NOT count against anyone, even before a clean-up worker has run.
4. Return the total price and `expires_at`.

TTL is the supplier's choice within a stated range (the reference accepts 1 second to 24 hours, default 15 minutes; USP says businesses SHOULD set a hold TTL between 5 and 10 minutes, and equipment packages usually need longer because a person or a budget approval may sit in the path).

## 5. Concurrency rules

These are the rules that make the all-or-nothing guarantee hold under parallel buyers.

1. **Lock in a fixed order.** Every operation that adds or keeps occupancy (hold, confirm, marking a hold `uncertain`) locks the resource rows it touches, in resource id order (`SELECT … ORDER BY id FOR UPDATE`). A fixed order means two packages that overlap on several resources cannot deadlock. Holding the lock is what serialises competitors for one resource. Requests for unrelated resources do not wait for each other. Operations that only free stock (release, cancel, expiry) need no resource lock: a competitor that has not yet seen the freed stock is refused, never over-allocated.
2. **Check after locking.** Availability is read after the locks are held, using a clock read after the locks (`clock_timestamp()`), never before.
3. **Confirm locks too.** Confirmation, and turning an active hold `uncertain` (§9), lock the same resource rows and read the clock after them. Otherwise a competing request that already treated an expiring hold as free could commit while the original is confirmed at the last instant, and the stock would be over-allocated. With the lock, one of the two is serialised first and the other sees the result.
4. **Lazy expiry plus a worker.** A lapsed hold stops counting by its timestamp alone. A worker marks it `expired` for tidiness and to run compensations. Many workers MAY run at once: each claims lapsed holds with `FOR UPDATE SKIP LOCKED`, so each hold is released exactly once.
5. **Lock order across tables:** booking, then hold, then resources. A reschedule hold releases the replacement it supersedes after taking the resource locks; that is safe because every operation that locks a replacement hold together with other rows takes the booking first.
6. The invariant "units in use never exceed stock at any instant" is checked by the tests against the stored rows, not only by the responses. The one deliberate exception: while a reschedule is pending, the booking and its replacement both stay stored, and stock is counted for them once against the new hold only; other requesters see both.

## 6. Idempotency, confirmation, cancellation, expiry

**Idempotency.** `(requester, idempotency_key)` is unique. The same key with the same request returns the **same hold** (marked `replayed`). The same key with a different request is `idempotency_conflict`. Identical concurrent requests produce one hold. Confirming a hold that is already `converted` returns the **same booking** (USP's idempotent replay). Releasing a hold that is not active, and cancelling a cancelled booking, are not errors.

**Confirmation.** Converts an `active` hold to a booking in one transaction; the stock is already occupied, so confirmation cannot fail for lack of stock. It fails only if the hold lapsed or was released (`hold_expired`), is in a state that cannot convert, such as `uncertain` (`invalid_transition`), or, for a reschedule, the total changed without approval (`price_changed`, §7). A hold found lapsed at confirmation is marked `expired`.

**Cancellation.** Marks the booking `cancelled` and releases its hold and any pending reschedule hold in one transaction. Money owed back is the supplier's policy and out of scope; the response SHOULD say what was paid so the buyer's agent can claim it.

**Expiry.** An unconfirmed hold lapses and its stock returns. If a budget hold is attached (§9), the worker releases that too.

## 7. Rescheduling

A reschedule is **a new hold first, then the release of the old**.

1. The agent requests a hold with `replaces_booking_id`. The new period is checked and held atomically over every line. The booking's own current stock is not counted against the new hold, so a move that overlaps the old period works; it is counted once.
2. **The booking is untouched** until the new hold is confirmed. If the new hold fails (`slot_unavailable`, or the booking is cancelled or `uncertain` and the refusal is `invalid_transition`), the original booking and its stock are exactly as they were. A failure never releases the original.
3. At most one reschedule is pending per booking: a new request supersedes the previous one.
4. **Confirming the new hold** swaps it in for the old in one transaction: the booking now occupies the new hold, and the old hold is released.
5. **Supplier and currency stay the same.** The replacement hold MUST use the supplier and currency of the booking. Another supplier is refused as `invalid_request` and another currency as `currency_mismatch`, even when the amount is numerically the same, so `price_delta_minor` and the price rule below always compare amounts in one currency.
6. **Price changes need re-quote and re-authorisation** (following ucp#1128). The reschedule response carries `price_delta_minor`. If the new total differs from the booking's, confirmation MUST be refused as `price_changed` unless the caller passes `approved_total_minor` exactly equal to the new total. A dearer move needs the buyer's authority for the new total or at least the difference (see §9); a cheaper one needs the buyer's explicit acceptance, and any credit is the supplier's policy. A wrong or stale approval is refused the same way.

## 8. Failure cases (stable reason codes)

| Reason | HTTP | Meaning | Agent action |
|---|---|---|---|
| `slot_unavailable` | 409 | A line is short. `details` names the resource, requested and free | Choose another period or quantity; nothing was held |
| `unknown_resource` | 404 | A resource id is not known | Fix the request |
| `invalid_request` | 422 | Bad quantity, line count, TTL, or lines from more than one supplier | Fix the request |
| `invalid_period` | 422 | Not an RFC 3339 UTC instant, or `end` not after `start` | Fix the request |
| `currency_mismatch` | 422 | Lines priced in different currencies, or a reschedule into a currency other than the booking's | Split the request, or book separately |
| `idempotency_conflict` | 409 | Same key, different request | Use a new key |
| `hold_expired` | 410 | The hold lapsed or was released | Request a new hold |
| `invalid_transition` | 409 | The hold or booking cannot do this from its state | Read its state |
| `price_changed` | 409 | The total differs and no matching approval was given | Re-quote, re-authorise, confirm with `approved_total_minor` |
| `unknown_hold`, `unknown_booking` | 404 | Not found for this requester | Fix the identifier |
| `budget_refused` | 409 | The cooperating budget refused (§9) | Escalate to a person; the equipment hold has been released |

A refusal never leaves a partial hold behind.

## 9. Cooperation with a purchasing-authority or budget reservation

In practice an organisation's money is reserved in a different system from the supplier's equipment. See the sibling draft [ucp-purchasing-authority](https://github.com/HereWide/ucp-purchasing-authority/blob/main/SPEC.md), which specifies a concurrency-safe budget reservation. This draft does **not** claim distributed atomicity across the two. Each step is atomic on its own, failures are compensated explicitly, and anything ambiguous is left for a person.

The booking is confirmed **only when both are held**:

1. **Hold the equipment** (§4). Its id is the checkout reference.
2. **Reserve the budget** for the hold's total, with the hold id as the budget's idempotency key.
3. **Confirm the hold** (§6).
4. **Commit the budget.**

| What happens | Compensation |
|---|---|
| Budget **refuses** (policy, exhausted, requester revoked) | The equipment hold is **released at once**, without waiting for its TTL |
| The hold **lapses** after the budget was reserved | The expiry worker releases the budget hold with it. Confirmation refuses (`hold_expired`) and the agent releases the budget |
| **Confirmation is refused** | The budget hold is released. If that release fails too, the budget's own TTL is the backstop |
| The budget answer is **lost or ambiguous** (timeout, connection reset) | The equipment hold becomes `uncertain`: it stays held, expiry skips it, nothing is retried. A person reconciles: confirm or release |
| The budget answer is lost **after the hold has lapsed** | The hold is not revived, because its stock may already be held by someone else: the outcome is `hold_expired`. Any budget that was reserved lapses by its own TTL, and reconciliation flags it |
| The budget **commit** answer is lost after confirmation | The booking becomes `uncertain`: equipment confirmed, money unknown. A person reconciles: it stands, or it is cancelled |

**Repeating the whole sequence** with the same requester and idempotency key reports the outcome already recorded for that hold (`uncertain`, `refused` or `confirmed`) and makes no further call to the budget system. Only a sequence that stopped after confirmation but before the commit was recorded is finished, with the same budget hold and amount; the budget system MUST therefore treat a repeated reserve (same key) and commit (same hold and amount) as the same operation.

Only an explicit refusal is treated as a "no". Any other failure is treated as "outcome unknown", because an automatic retry or compensation on an unknown outcome can double-book or double-spend. A separate reconciliation check SHOULD flag the three disagreements that can still arise: a hold lapsed with budget still held, a confirmed booking with no committed budget, and committed budget with no confirmed booking.

The same pattern fits a reschedule that raises the price: obtain authority for the difference (or the new total), then confirm with `approved_total_minor`.

## 10. Mapping onto UCP checkout and USP

| UCP checkout | This draft |
|---|---|
| Create checkout | **Place a hold.** The hold id is the checkout reference an authority receipt binds to |
| Update checkout | Reschedule while held: a new hold replaces it. A hold's lines are not mutated |
| `ready_for_complete` | Hold `active` and, if required, budget held |
| `requires_escalation` | Budget approval pending (the authority draft's escalation) |
| Complete checkout | **Confirm**, with the authority receipt checked live where one is required |
| `completed` with an order | Booking |
| Cancel checkout | Release the hold |
| `Idempotency-Key` header | `(requester, idempotency_key)`, same replay and conflict semantics |

In UCP's extension model this draft would be a vendor extension that declares `extends: dev.ucp.shopping.checkout` and adds top-level fields to the checkout object; UCP has no `extensions` wrapper. See [examples/ucp-checkout-mapping.json](examples/ucp-checkout-mapping.json).

| USP | This draft |
|---|---|
| `rental` vertical, `resources[]` | Resources with quantities. A rental of several resources is a hold with several lines |
| Hold (`active`, `expired`, `released`, `converted`) | Same, plus `uncertain` |
| `slot_unavailable`, `hold_expired`, `invalid_transition` | Same codes |
| Hold conversion is atomic and a replay returns the same booking | Same |
| `POST /availability/holds` | Hold request with several lines |
| Reschedule (USP 5.3.6) | New hold first; adds the price-change rule following ucp#1128 |

**Not covered:** slot bitmaps and availability feeds, booking questions, staff working hours and multi-day shifts (a technician is simply a resource with stock 1 here), payment actions, ranked and long provisional holds (#1198), quote-first enquiries (#1165), and an external supplier exposing these holds through the UCP gateway.

## 11. Security considerations

- **Over-allocation under concurrency:** prevented by row locks in a fixed order, a check after the lock, and a clock read after the lock. The tests check stored occupancy, not only responses.
- **Deadlock:** the fixed lock order.
- **Resource exhaustion by holds:** an agent can hold stock it never confirms. Mitigations: short TTLs, a cap on lines (50) and on TTL (24 hours), per-requester rate limits and quotas on active holds (a supplier policy, not implemented in the reference).
- **Duplicate bookings:** idempotency keys, and replay of a converted hold.
- **Unsafe retries of ambiguous outcomes:** `uncertain` is never retried automatically, and repeating a request after any recorded outcome makes no further budget call (§9).
- **Cross-requester access:** holds and bookings are read and changed only by the requester that created them. A real supplier also needs authentication of agents, which this draft assumes (UCP identity linking), and must restrict reconciliation to people rather than the requesting agent. The reference implementation documents what each call trusts (docs/ARCHITECTURE.md, "Trust model").
- **Stale availability:** a query can be out of date by the time a hold is requested. The hold is the authority, not the query.

## 12. Privacy considerations

Holds and bookings carry a requester identifier, resources, periods and a total, and no personal data. Delivery addresses, contact details and on-site staff identity are needed in practice and are deliberately outside the reservation: they belong in the checkout or order, under the data-minimisation rules of the relevant UCP capability. Availability can reveal stock levels and a supplier's utilisation; a supplier SHOULD return only free quantity for the lines asked about and rate-limit availability queries.

## 13. Open questions for the council

1. Should multi-resource, quantity-bearing holds be a core Local Services capability, an extension of the rental vertical, or a USP profile?
2. Should `uncertain` be a standard hold and booking state, and who may resolve it?
3. Short-lease holds and #1198's long provisional holds with ranks: one hold object with a `kind`, or two?
4. Where do buffers live: on the resource (as here), on the service, or per booking?
5. Should availability return an `alternative_start` when a line is short? This is cheap to compute for one resource and costly for packages.
6. Should staff working hours and multi-day shifts be part of the reservation or an availability input?
7. Which party runs reconciliation across booking and budget, and what should the signal be (webhook, status poll)?
8. Is a per-day price model useful, or should the reservation take a supplier-supplied total only?
