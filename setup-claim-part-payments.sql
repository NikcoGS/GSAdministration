-- ============================================================================
-- GS Operational System — Feature 45: part-payment for trip and petty cash claims
--
-- Until now only invoices (payment requests) could be part-paid. A trip claim
-- or petty cash claim was stamped paid in full the moment any transfer was
-- recorded against it, so a transfer that fell short left nothing in Disburse.
--
-- Claims now work like invoices:
--   claim_allocations = how much of one transfer went to one claim.
--   A claim is paid when its allocations cover its amount; until then it stays
--   approved-and-unpaid, with paid_amount holding what has been sent so far.
--
-- Claims settled before this script keep their paid date and get no
-- allocation rows; nothing about them changes.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-requester-payment-slip.sql
-- (it is the last section of setup-all.sql). Safe to re-run.
-- ============================================================================

create table if not exists public.claim_allocations (
  id         uuid primary key default gen_random_uuid(),
  batch_id   uuid not null references public.disbursement_batches (id) on delete cascade,
  trip_id    uuid references public.trip_reimbursements (id) on delete cascade,
  petty_id   uuid references public.petty_cash_claims (id) on delete cascade,
  amount     numeric(16,2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  -- one row belongs to exactly one claim
  constraint claim_allocations_one_claim check (num_nonnulls(trip_id, petty_id) = 1)
);

create index if not exists claim_alloc_trip_idx  on public.claim_allocations (trip_id);
create index if not exists claim_alloc_petty_idx on public.claim_allocations (petty_id);
create index if not exists claim_alloc_batch_idx on public.claim_allocations (batch_id);

-- running total of what has been paid against each claim
alter table public.trip_reimbursements add column if not exists paid_amount numeric(16,2) not null default 0;
alter table public.petty_cash_claims   add column if not exists paid_amount numeric(16,2) not null default 0;

-- claims already settled were settled in full
update public.trip_reimbursements
set paid_amount = amount
where paid_at is not null and paid_amount = 0 and amount is not null;

update public.petty_cash_claims
set paid_amount = total_amount
where paid_at is not null and paid_amount = 0 and total_amount is not null;

-- ---------------------------------------------------------------------------
-- Who may read and write the rows: the same rule as invoice allocations.
-- ---------------------------------------------------------------------------
alter table public.claim_allocations enable row level security;

drop policy if exists "claim_alloc_select" on public.claim_allocations;
create policy "claim_alloc_select" on public.claim_allocations
  for select to authenticated
  using (
    public.can_view_all()
    or exists (select 1 from public.trip_reimbursements t
               where t.id = claim_allocations.trip_id and t.requester_id = auth.uid())
    or exists (select 1 from public.petty_cash_claims c
               where c.id = claim_allocations.petty_id and c.requester_id = auth.uid())
  );

drop policy if exists "claim_alloc_insert" on public.claim_allocations;
create policy "claim_alloc_insert" on public.claim_allocations
  for insert to authenticated with check (public.can_review());

drop policy if exists "claim_alloc_delete" on public.claim_allocations;
create policy "claim_alloc_delete" on public.claim_allocations
  for delete to authenticated using (public.can_review());

-- ---------------------------------------------------------------------------
-- Keep paid_amount / paid_at in step with the allocations.
-- paid_at is set only when the claim is FULLY covered, and is the date of the
-- LAST transfer that cleared it (midday, so it cannot slip a day in another
-- timezone) — the same rule sync_payment_progress() applies to invoices.
-- A claim with no amount recorded counts as zero: one allocation closes it.
-- ---------------------------------------------------------------------------
create or replace function public.sync_claim_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_trip    uuid;
  v_petty   uuid;
  v_count   integer;
  v_total   numeric(16,2);
  v_amount  numeric(16,2);
  v_paid_on timestamptz;
begin
  if tg_op = 'DELETE' then
    v_trip  := old.trip_id;
    v_petty := old.petty_id;
  else
    v_trip  := new.trip_id;
    v_petty := new.petty_id;
  end if;

  if v_trip is not null then
    select count(*), coalesce(sum(a.amount), 0),
           max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at))
      into v_count, v_total, v_paid_on
      from public.claim_allocations a
      left join public.disbursement_batches b on b.id = a.batch_id
     where a.trip_id = v_trip;

    select coalesce(t.amount, 0) into v_amount
      from public.trip_reimbursements t where t.id = v_trip;

    update public.trip_reimbursements
       set paid_amount = v_total,
           paid_at = case
             when v_count > 0 and v_amount is not null and v_total >= v_amount - 0.01
               then coalesce(v_paid_on, now())
             else null
           end
     where id = v_trip;

  elsif v_petty is not null then
    select count(*), coalesce(sum(a.amount), 0),
           max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at))
      into v_count, v_total, v_paid_on
      from public.claim_allocations a
      left join public.disbursement_batches b on b.id = a.batch_id
     where a.petty_id = v_petty;

    select coalesce(c.total_amount, 0) into v_amount
      from public.petty_cash_claims c where c.id = v_petty;

    update public.petty_cash_claims
       set paid_amount = v_total,
           paid_at = case
             when v_count > 0 and v_amount is not null and v_total >= v_amount - 0.01
               then coalesce(v_paid_on, now())
             else null
           end
     where id = v_petty;
  end if;

  return null;
end;
$$;

drop trigger if exists trg_sync_claim_progress on public.claim_allocations;
create trigger trg_sync_claim_progress
  after insert or update or delete on public.claim_allocations
  for each row execute function public.sync_claim_progress();

-- ---------------------------------------------------------------------------
-- Correcting a transfer's date re-dates what it settled. Same function as
-- before, with claims that have allocations now dated the way invoices are:
-- by the last transfer across all of their allocations.
-- ---------------------------------------------------------------------------
create or replace function public.resync_batch_dates()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.paid_date is distinct from old.paid_date then
    update public.payment_requests p
    set paid_at = x.paid_on
    from (
      select a.payment_request_id as id,
             max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at)) as paid_on
      from public.payment_allocations a
      left join public.disbursement_batches b on b.id = a.batch_id
      where a.payment_request_id in (
        select payment_request_id from public.payment_allocations where batch_id = new.id
      )
      group by a.payment_request_id
    ) x
    where p.id = x.id
      and p.paid_at is not null;

    update public.trip_reimbursements t
    set paid_at = x.paid_on
    from (
      select a.trip_id as id,
             max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at)) as paid_on
      from public.claim_allocations a
      left join public.disbursement_batches b on b.id = a.batch_id
      where a.trip_id in (
        select trip_id from public.claim_allocations where batch_id = new.id and trip_id is not null
      )
      group by a.trip_id
    ) x
    where t.id = x.id
      and t.paid_at is not null;

    update public.petty_cash_claims c
    set paid_at = x.paid_on
    from (
      select a.petty_id as id,
             max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at)) as paid_on
      from public.claim_allocations a
      left join public.disbursement_batches b on b.id = a.batch_id
      where a.petty_id in (
        select petty_id from public.claim_allocations where batch_id = new.id and petty_id is not null
      )
      group by a.petty_id
    ) x
    where c.id = x.id
      and c.paid_at is not null;

    -- items settled before allocations existed, linked only by batch_id
    if new.paid_date is not null then
      update public.payment_requests p
      set paid_at = (new.paid_date + time '12:00')::timestamptz
      where p.batch_id = new.id
        and p.paid_at is not null
        and not exists (select 1 from public.payment_allocations a where a.payment_request_id = p.id);

      update public.trip_reimbursements t
      set paid_at = (new.paid_date + time '12:00')::timestamptz
      where t.batch_id = new.id
        and t.paid_at is not null
        and not exists (select 1 from public.claim_allocations a where a.trip_id = t.id);

      update public.petty_cash_claims c
      set paid_at = (new.paid_date + time '12:00')::timestamptz
      where c.batch_id = new.id
        and c.paid_at is not null
        and not exists (select 1 from public.claim_allocations a where a.petty_id = c.id);
    end if;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- A requester may see every transfer that paid toward their claim, not only
-- the latest one. Same function as before, plus the two claim_allocations
-- checks at the end.
-- ---------------------------------------------------------------------------
create or replace function public.can_see_batch(b uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select public.can_view_all()
      or exists (select 1 from public.payment_requests p
                 where p.batch_id = b and p.requester_id = auth.uid())
      or exists (select 1 from public.payment_allocations a
                 join public.payment_requests p on p.id = a.payment_request_id
                 where a.batch_id = b and p.requester_id = auth.uid())
      or exists (select 1 from public.trip_reimbursements t
                 where t.batch_id = b and t.requester_id = auth.uid())
      or exists (select 1 from public.petty_cash_claims c
                 where c.batch_id = b and c.requester_id = auth.uid())
      or exists (select 1 from public.claim_allocations a
                 join public.trip_reimbursements t on t.id = a.trip_id
                 where a.batch_id = b and t.requester_id = auth.uid())
      or exists (select 1 from public.claim_allocations a
                 join public.petty_cash_claims c on c.id = a.petty_id
                 where a.batch_id = b and c.requester_id = auth.uid());
$$;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Reload the web app. In the payment form, paying less than a claim's
-- outstanding amount now leaves the balance in Disburse. A claim that was
-- already marked paid although the transfer fell short can be put right from
-- its detail: "Not paid in full".
-- ============================================================================
