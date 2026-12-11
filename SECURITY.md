# Security

This repository holds a reference implementation for discussion. It is not a hardened service and has not been audited.

**Reporting:** please report suspected vulnerabilities in the protocol or the code privately through GitHub's private vulnerability reporting (the **Security** tab of https://github.com/HereWide/ucp-equipment-reservations, "Report a vulnerability"), not in a public issue.

**What the design defends against:** over-allocation of stock under concurrency, partial multi-resource holds, deadlocks between overlapping packages, holds that are never released, duplicate bookings from retries, a reschedule that loses the original booking, a price change slipping through a reschedule, and unsafe retries of ambiguous outcomes. See SPEC.md §5 and §11 for each defence and its test.

**Known limits:**
- No authentication or authorisation: the reference trusts the `requester` it is given. A real service authenticates agents (for example with UCP identity linking).
- No quota on active holds per requester: a requester can hold stock it never confirms until the TTL ends.
- Availability queries are not rate-limited and reveal free stock.
- Pricing is a deliberately simple illustration.

**What it never does:** store payment data, move money, or retry an irreversible step automatically.
