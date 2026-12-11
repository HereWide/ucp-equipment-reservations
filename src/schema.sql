-- Reference schema: multi-resource equipment reservations.
-- All instants are timestamptz (UTC). Periods are half-open [start, end). Money is bigint minor units.

create table if not exists resources (
  id text primary key,
  supplier text not null,
  kind text not null check (kind in ('equipment', 'accessory', 'technician', 'delivery', 'collection')),
  name text not null,
  stock int not null check (stock >= 0),
  buffer_before_s int not null default 0 check (buffer_before_s >= 0),
  buffer_after_s int not null default 0 check (buffer_after_s >= 0),
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  price_minor bigint not null default 0 check (price_minor >= 0)   -- per unit, per started 24-hour period of the hire
);

create table if not exists holds (
  id text primary key,
  requester text not null,
  idempotency_key text not null,
  fingerprint text not null,
  state text not null check (state in ('active', 'converted', 'released', 'expired', 'uncertain')),
  period_start timestamptz not null,
  period_end timestamptz not null,
  total_minor bigint not null check (total_minor >= 0),
  currency char(3) not null,
  expires_at timestamptz not null,
  replaces_booking_id text,
  budget_ref text,
  budget_committed_at timestamptz,   -- set by bookWithBudget once the budget system has accepted the commit
  reason text,
  created_at timestamptz not null default now(),
  check (period_end > period_start),
  unique (requester, idempotency_key)
);
create index if not exists holds_expiry on holds (expires_at) where state = 'active';

-- One row per line of a hold. occ_* is the occupied interval: the line's period widened by the resource's buffers.
create table if not exists hold_lines (
  id bigserial primary key,
  hold_id text not null references holds (id),
  resource_id text not null references resources (id),
  quantity int not null check (quantity > 0),
  occ_start timestamptz not null,
  occ_end timestamptz not null,
  check (occ_end > occ_start)
);
create index if not exists hold_lines_resource on hold_lines (resource_id, occ_start, occ_end);

create table if not exists bookings (
  id text primary key,
  hold_id text not null references holds (id),       -- the hold whose lines the booking currently occupies
  requester text not null,
  state text not null check (state in ('confirmed', 'cancelled', 'uncertain')),
  period_start timestamptz not null,
  period_end timestamptz not null,
  total_minor bigint not null,
  currency char(3) not null,
  created_at timestamptz not null default now()
);
