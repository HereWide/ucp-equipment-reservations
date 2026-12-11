# Measured results

All figures come from `npm test`, which writes `results/latest.json`. Three consecutive full runs are kept as `results/run-1.json` to `run-3.json`, and the tables below report them. The committed `latest.json` is a later run from a fresh clone (p50 37 ms, p95 147 ms, the same outcomes); every new run overwrites it. Every run passed all 17 tests (14 behaviour tests and 3 schema checks). Twelve regression tests added afterwards in `test/guarantees.test.ts` (partial overlaps, peak usage, buffers on both sides, lock ordering, expiry racing confirmation, state transitions, concurrent idempotency conflicts) record no timings and do not change the figures below. Two more, added on 11 December 2026 after an external review (a reschedule keeps the supplier and currency; a repeated budget-cooperation call makes no further budget calls), also record outcomes only; the figures below were not re-measured.

**Environment:** a Windows 11 development desktop (Intel Core i7-10700K, 16 logical CPUs, 16 GB RAM), also running other development services; Node.js 26.8.1; PostgreSQL 18.7 (embedded binaries, default settings, `max_connections=150`); a client pool of 20 connections; one database on localhost. These are local indications, not capacity claims. Each full run takes about 6 seconds.

## 50 simultaneous holds on 12 units

One resource with stock 12 and a single shared period. In each round, 50 requests of 1 to 4 units (quantity `1 + i mod 4`) from 5 requesters are started together. There are three rounds per run, each on a fresh resource.

| Run | Held (units) per round | Refused (`slot_unavailable`) per round | Over-allocation | p50 | p95 | Throughput per round |
|---|---|---|---|---|---|---|
| 1 | 6 holds, 12 units (x3) | 44 (x3) | 0 | 41 ms | 155 ms | 238 / 951 / 961 req/s |
| 2 | 6 holds, 12 units (x3) | 44 (x3) | 0 | 34 ms | 142 ms | 215 / 1047 / 1216 req/s |
| 3 | 6 holds, 12 units (x3) | 44 (x3) | 0 | 35 ms | 151 ms | 211 / 1021 / 1190 req/s |

- Latency is per request from the call to its result, over the 150 requests of a run. It includes waiting for a pooled connection (50 requests share 20 connections) and for the row lock on the resource, which serialises everyone competing for it by design.
- The first round of each run is slower because the connection pool is still opening connections; later rounds are warm. The run's p50 and p95 mix all three rounds.
- The stored rows were checked after each round: held units equalled the sum of the winning quantities and never exceeded 12.
- Requests for unrelated resources do not share a lock and were not measured here.

## Other scenarios (all runs identical)

| Scenario | Result |
|---|---|
| Two requesters for the last unit, 20 rounds | Exactly one held in 20 of 20 rounds |
| Package of 2 + 1 lines where the second is already held | `slot_unavailable` naming the second resource; 0 units of the first held; its free quantity unchanged |
| Buffers: 60 min before, 120 min after, existing hire ends 14:00 | A start at 16:59 refused, at 17:00 accepted. A hire ending 07:01 refused, ending 07:00 accepted |
| Package: 2 LED walls, technician, delivery slot 08:00 to 10:00, collection slot 18:00 to 20:00, hire 10:00 to 18:00 | Held and confirmed, total 146,000 minor units. A second identical package refused and took no walls. The van was still free at 12:00 to 14:00 |
| Same-price reschedule overlapping the booking's own period | Swapped atomically; original hold released; the freed period immediately bookable |
| Reschedule into a period another requester holds | `slot_unavailable`; booking still `confirmed`, original hold `converted`, original period still blocked for others |
| Price-changing reschedule, 90,000 to 180,000 | Refused `price_changed` with no approval and with the old total approved; booking unchanged; confirmed with approval of exactly 180,000 |
| 8 expiry workers (batches of 3), 40 lapsed holds each with a budget hold | 40 expired in total, 0 twice, 40 budget holds released once each, stock back to zero held |
| A lapsed hold before any worker runs | Its stock is free to others at once; confirming it gives `hold_expired` |
| Budget refusal | Outcome `refused`; hold released immediately; the unit is bookable again |
| Hold lapses between budget reservation and confirmation | `hold_expired`; budget released |
| Budget reservation answer lost | Hold `uncertain`; survives expiry; blocks others; no retry (budget saw one call); released by reconciliation |
| Budget commit answer lost | Booking `uncertain`, blocks others; cancelled by reconciliation, then bookable |
| Reschedule to a resource priced in EUR at the same number as the GBP booking; reschedule to another supplier | `currency_mismatch`; `invalid_request`. Nothing held, booking unchanged. A replacement hold in another currency is also refused at confirmation |
| Booking with a budget repeated after a lost reserve, a lost commit, a refusal or a confirmation | The recorded outcome (`uncertain`, `uncertain`, `refused`, `confirmed`); 0 budget calls. A run stopped after confirmation but before the commit was recorded is finished once with the same budget hold |
| Idempotency | Same key and request returns the same hold; different request on the same key gives `idempotency_conflict`; confirm twice returns the same booking; 10 concurrent identical requests created 1 hold |

## Limits of these results

- One machine, one database, localhost, no network latency; the client and the server share the CPU.
- The same quantity pattern in every round, so the number of winners (6 holds, 12 units) is the same each time. Order within a round varies; the totals do not.
- Over-allocation was tested at one shared period. Partially overlapping periods and buffers are tested for correctness in single-threaded scenarios. The concurrent tests cover packages over overlapping resource sets requested in different orders, reschedules onto other resources, and expiry racing confirmation, at one shared period each.
- The reference does not model staff working hours, quotas or alternatives.

## How to reproduce

```sh
npm install
npm test
cat results/latest.json
```

To test against your own PostgreSQL, run `DATABASE_URL=postgres://... npm test`. Set `POOL_SIZE` to vary the client pool.
