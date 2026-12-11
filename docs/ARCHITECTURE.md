# Architecture of the reference implementation

```
 agent ──availability──▶ supplier ──(read after locking)──▶ PostgreSQL
   │
   ├──hold (all lines or none)──▶ lock resource rows in id order ─▶ check peak per line ─▶ insert hold + lines
   ├──reserve budget──▶ budget system (separate; only BudgetRefused is a definite "no")
   ├──confirm──▶ lock hold, then resources; clock read after the locks ─▶ booking
   └──commit budget──▶ budget system
```

| Piece | Where | Notes |
|---|---|---|
| Storage | `src/schema.sql` | Resources with stock and buffers; holds; one row per hold line with the buffer-widened interval; bookings. Money is bigint minor units; instants are timestamptz. |
| Availability | `Reservations.check`, `peak` | Locks the resources in id order, reads occupancy after the lock, takes the peak over the widened period. |
| Hold | `Reservations.hold` | All or nothing. Idempotency is checked after the locks, so identical concurrent requests replay. |
| Reschedule | `Reservations.reschedule`, `confirm` | A replacement hold; the booking is untouched until confirm swaps the holds in one transaction. Price change needs the exact approved total. |
| Expiry | `Reservations.expire` | Lapsed holds stop counting by timestamp; workers mark them `expired` with `FOR UPDATE SKIP LOCKED` and release attached budget holds. |
| Cooperation | `Reservations.bookWithBudget`, `BudgetHolds` | Equipment, budget, confirm, commit, with explicit compensation. Unknown outcomes become `uncertain`. |
| Reconciliation | `reconcileHold`, `reconcileBooking` | A person decides; never automatic. |

## Trust model: callers and authentication

The reference has no network layer and no authentication. It runs inside one supplier's service and trusts its arguments. A deployment MUST supply the following before calling it:

| Call | Who may make it | What the deployment must establish first |
|---|---|---|
| `hold`, `reschedule`, `confirm`, `release`, `cancel`, `bookWithBudget` | A buyer's agent | `requester` is the authenticated buyer (for example through UCP identity linking), never a value taken from the request body. The reference then limits every hold and booking to the requester that created it. |
| `availability` | Anyone the supplier chooses | Nothing is held; rate-limit it, because it reveals free quantities. |
| `reconcileHold`, `reconcileBooking` | A person: the supplier's staff, or the buyer's administrator with evidence from the budget system | Never the agent that made the hold. The reference checks only the requester, so the deployment must restrict these calls. |
| `expire` | Workers | Not exposed to agents. |
| `BudgetHolds` | The supplier's service, calling the buyer's budget system | Authenticated by that system; `reserve` must be idempotent per key and `commit` per (id, amount). |

Resources belong to the supplier running the service; there is no multi-supplier tenancy. One hold is limited to one supplier and one currency, and a reschedule keeps the supplier and currency of the booking it replaces.

A production service adds authentication as above, quotas on active holds, rate limits, an audit trail, notifications for expiry, a reconciliation report, working hours for staff, and a slot index for marketplace-scale availability queries.
