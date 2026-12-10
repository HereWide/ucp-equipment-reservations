# Multi-resource equipment reservations for agentic commerce (UCP Local Services): draft specification and reference implementation

> **Experimental.** This is a proposal and a working reference implementation. It is not an approved Universal Commerce Protocol capability. The vendor namespace in the examples (`com.example.equipment_reservations`) is a placeholder.

Commercial equipment hire is rarely one resource. A conference package is equipment with quantities, accessories, a technician, and delivery and collection slots, each with buffers between hires. An agent that holds five of six lines has not booked anything, and a reschedule that drops the original before the new dates are secured can lose the booking. This repository specifies and demonstrates how to hold, confirm, reschedule and cancel such a package safely, and how it cooperates with a separate budget reservation.

It builds on the Local Services charter (ucp#922), the Wix Universal Scheduling Protocol (Apache-2.0), and ucp discussions #1022, #1198, #1165 and #1128 and issue #479. See [SPEC.md](SPEC.md) section 2 for what each contributes and what is added.

- **[SPEC.md](SPEC.md):** atomic multi-resource holds with a TTL, buffers, concurrency rules, idempotency, confirmation, rescheduling (new hold first, price changes need re-authorisation), cancellation, expiry, cooperation with a budget reservation, stable reason codes, mapping onto UCP checkout and USP, and open questions.
- **[schemas/](schemas/):** JSON Schema (draft 2020-12) for the resource, package, availability query and response, hold request and response, booking, reschedule and refusal.
- **[src/](src/):** a small reference implementation in TypeScript on PostgreSQL (about 300 lines, no framework).
- **[test/](test/):** reproducible tests for each claim. Each run writes measured results to `results/latest.json`.

## Reproduce in one command

```sh
npm ci            # exact versions from package-lock.json (or: npm install)
npm test
```

You need Node.js 23.6 or later; TypeScript runs natively. The tests start a throwaway PostgreSQL from the `@embedded-postgres` binaries, with no Docker needed. To use your own PostgreSQL 15+ instead, set `DATABASE_URL` to an empty database. The tests create and drop their own schema.

## What the tests show (measured, not claimed)

See [docs/BENCHMARK.md](docs/BENCHMARK.md) for the method, the environment and the numbers of three consecutive runs.

| Scenario | Result |
|---|---|
| 50 simultaneous mixed-quantity holds (1 to 4 units) on 12 units, 3 rounds per run | 12 units held every round, **0 over-allocation**; p50 34 to 41 ms, p95 142 to 155 ms |
| The last unit, two requesters, 20 rounds | Exactly one winner in 20 of 20 |
| A package where one line is unavailable | Refused as `slot_unavailable`; nothing held |
| Buffers of 60 min before and 120 min after | A start 1 minute inside the buffer is refused; at the boundary it is accepted |
| Technician, equipment, delivery and collection slots | Held and confirmed as one package; the van stays free during the hire |
| Same-price reschedule; failed reschedule | Atomic swap; a failed one leaves the original booking and its stock untouched |
| Price-changing reschedule | Refused (`price_changed`) without the exact new total approved |
| 8 expiry workers over 40 lapsed holds | 40 expired, none twice, each attached budget hold released once |
| Budget refusal | Equipment released at once |
| Lost budget answer | Equipment stays held as `uncertain`, survives expiry, nothing retried; a person reconciles |
| Repeated and concurrent identical requests | One hold; confirm twice returns the same booking |

Latency is a local indication, not a capacity claim. Correctness does not depend on timing: it comes from row locks in a fixed order and a check after the lock.

## Relationship to the purchasing-authority draft

The sibling draft [ucp-purchasing-authority](../ucp-purchasing-authority/) reserves an organisation's budget. This draft reserves the equipment. SPEC.md section 9 shows how they cooperate without claiming distributed atomicity: each step is atomic alone, failures are compensated explicitly, and unknown outcomes are left for a person.

## Status, contributing and licence

- **Status:** draft 0.1, open for discussion with the UCP Local Services community. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security:** see [SECURITY.md](SECURITY.md) and sections 5 and 11 of the specification.
- **Licence:** Apache License 2.0, the same as the UCP specification. Contributions to the upstream UCP repositories require Google's CLA. This repository needs none, but it accepts contributions under Apache-2.0 with a Developer Certificate of Origin sign-off.
