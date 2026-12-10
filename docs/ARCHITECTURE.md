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

A production service adds authentication, quotas on active holds, rate limits, an audit trail, notifications for expiry, a reconciliation report, working hours for staff, and a slot index for marketplace-scale availability queries.
