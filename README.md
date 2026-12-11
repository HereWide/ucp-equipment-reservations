# Multi-resource equipment reservations for agentic commerce (UCP Local Services): draft specification and reference implementation

> **Experimental.** This is a proposal and a working reference implementation. It is not an approved Universal Commerce Protocol capability. It uses the vendor namespace `com.herewide.local_services.equipment_reservations`, under a domain Herewide controls, as UCP's namespace rule requires; the name does not imply approval.

Commercial equipment hire is rarely one resource. A conference package is equipment with quantities, accessories, a technician, and delivery and collection slots, each with buffers between hires. An agent that holds five of six lines has not booked anything, and a reschedule that drops the original before the new dates are secured can lose the booking. This repository specifies and demonstrates how to hold, confirm, reschedule and cancel such a package safely, and how it cooperates with a separate budget reservation.

It builds on the Local Services charter (ucp#922), the Wix Universal Scheduling Protocol (Apache-2.0), ucp issues #479 and #1128, and ucp discussions #1022, #1198 and #1165. See [SPEC.md](SPEC.md) section 2 for what each contributes and what is added.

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
| Reschedule into another currency with the same amount, or to another supplier | Refused (`currency_mismatch`, `invalid_request`); booking unchanged |
| Booking with a budget repeated after an uncertain, refused or completed outcome | The recorded outcome is reported; 0 further budget calls |
| Repeated and concurrent identical requests | One hold; confirm twice returns the same booking |

Latency is a local indication, not a capacity claim. Correctness does not depend on timing: it comes from row locks in a fixed order and a check after the lock.

## Relationship to the purchasing-authority draft

The sibling draft [ucp-purchasing-authority](https://github.com/HereWide/ucp-purchasing-authority) reserves an organisation's budget. This draft reserves the equipment. SPEC.md section 9 shows how they cooperate without claiming distributed atomicity: each step is atomic alone, failures are compensated explicitly, and unknown outcomes are left for a person.

## Commercial examples

- **A conference package.** Two projectors, six microphones, a technician, and delivery and collection slots, with set-up and recovery buffers around the hire. An agent either holds every line, or nothing at all (`slot_unavailable` names the line that failed). It never ends up with five of six.
- **The last unit.** Two agents want the last lighting rig for the same Saturday. Exactly one gets it (measured: 20 of 20 rounds).
- **A wedding moved by a week.** The new dates are held first. If they are not available, the original booking and its stock are untouched. If the price changes, the reschedule is refused until the exact new total is approved.
- **Booking with a company budget.** Equipment is held, then the buyer's budget is reserved. If the budget is refused, the equipment is released at once. If the budget answer is lost, the equipment stays held as `uncertain` for a person to reconcile, so nothing is double-booked or silently dropped.

## Architecture

There are resources with quantities, packages of lines, and holds with a TTL that become bookings on confirmation. Every operation locks the affected resources in a fixed order and re-checks availability, including buffers, after taking the lock. That is why concurrent requests cannot over-allocate and do not deadlock. Periods are half-open UTC intervals, and money is integer minor units. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [SPEC.md](SPEC.md) sections 3 to 9.

## Limitations

- **A reference implementation for evaluating the draft, not a production service.** It uses one PostgreSQL database, with no high availability or multi-region deployment, no rate limiting and no operational tooling.
- **Measurements come from one Windows development machine.** They indicate behaviour; they are not capacity claims. Correctness does not depend on them.
- **This is not an approved UCP capability**, and no UCP council has reviewed it. The schemas' `$id` addresses under https://herewide.com resolve once they are hosted there; until then, use the files in [schemas/](schemas/).
- **Callers are trusted; authentication is the deployment's job.** The reference limits every hold and booking to the requester that made it, but takes the requester's identity as an argument, and leaves restricting reconciliation to staff to the deployment. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#trust-model-callers-and-authentication).
- **The budget cooperation is compensated, not distributed-atomic.** Each step is atomic on its own, failures are undone explicitly, and unknown outcomes are left for a person (SPEC.md section 9).
- **Prices are per unit per started 24-hour period of the hire,** with no local-time-zone pricing, seasonal rates or deposits.
- **No independent security review has taken place.** [SECURITY.md](SECURITY.md) and the specification's security section describe the threat model as written, not an external assessment.

## Status, maintainer and licence

- **Status:** experimental draft 0.1, open for discussion with the UCP Local Services communities. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Maintainer:** [Herewide](https://herewide.com), which builds commercial infrastructure for agentic commerce and so has a commercial interest in this area. The draft is published under Apache-2.0 so that anyone can implement it without Herewide or its products.
- **Attribution:** ideas taken from public UCP discussions and other open work are credited in [SPEC.md](SPEC.md) section 2.
- **Security:** see [SECURITY.md](SECURITY.md). Report vulnerabilities privately through GitHub's private vulnerability reporting.
- **Licence:** Apache License 2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)), the same as the UCP specification. Contributions here are accepted under Apache-2.0 with a Developer Certificate of Origin sign-off. Contributions to the upstream UCP repositories separately require Google's CLA.
