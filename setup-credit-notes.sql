-- ============================================================================
-- GS Operational System — Feature 47: supplier credit notes in Disburse
--
-- A supplier's credit note (goods returned, price corrected, overpayment) is
-- money they owe us. It is used up by paying them less: the invoice is still
-- settled in full, part by transfer and part by the credit note.
--
--   credit_notes        = one credit note from a supplier, and how much of it
--                         has been used (used_amount, kept by the database)
--   credit_allocations  = how much of one credit note went to one invoice
--
-- An invoice's paid_amount now counts both: what was transferred
-- (payment_allocations) and what was covered by credit notes
-- (credit_allocations). It is paid when the two together cover it.
--
-- Run ONCE in the Supabase SQL Editor (it is also the last section of
-- setup-all.sql). Safe to re-run.
-- ============================================================================

create table if not exists public.credit_notes (
  id               uuid primary key default gen_random_uuid(),
  created_by       uuid not null default auth.uid() references auth.users (id),
  payee_name       text not null,               -- the supplier, as on their invoices
  ref_number       text,                        -- the supplier's credit note number
  note_date        date,
  amount           numeric(16,2) not null check (amount > 0),
  currency         text not null default 'IDR',
  used_amount      numeric(16,2) not null default 0,
  reason           text,                        -- what it is for
  attachment_paths text[],                      -- the document (bucket: invoices)
  closed_at        timestamptz,                 -- balance will not be used (refunded, expired)
  closed_by        uuid references auth.users (id),
  close_reason     text,
  created_at       timestamptz not null default now()
);

create table if not exists public.credit_allocations (
  id                 uuid primary key default gen_random_uuid(),
  -- a credit note that has been used cannot be deleted
  credit_note_id     uuid not null references public.credit_notes (id) on delete restrict,
  payment_request_id uuid not null references public.payment_requests (id) on delete cascade,
  -- the payment it was applied in, when a transfer was made at the same time
  batch_id           uuid references public.disbursement_batches (id) on delete cascade,
  amount             numeric(16,2) not null check (amount > 0),
  applied_date       date not null default current_date,
  applied_by         uuid default auth.uid() references auth.users (id),
  created_at         timestamptz not null default now()
);

create index if not exists credit_notes_open_idx   on public.credit_notes (closed_at);
create index if not exists credit_alloc_note_idx   on public.credit_allocations (credit_note_id);
create index if not exists credit_alloc_req_idx    on public.credit_allocations (payment_request_id);
create index if not exists credit_alloc_batch_idx  on public.credit_allocations (batch_id);

-- ---------------------------------------------------------------------------
-- Who may read and write.
--   credit notes : read by everyone who sees all payment records, and by the
--                  person whose invoice a note was used on; written by reviewers
--   allocations  : the same rule as payment_allocations
-- ---------------------------------------------------------------------------
create or replace function public.can_see_credit_note(n uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select public.can_view_all()
      or exists (select 1 from public.credit_allocations a
                 join public.payment_requests p on p.id = a.payment_request_id
                 where a.credit_note_id = n and p.requester_id = auth.uid());
$$;

alter table public.credit_notes       enable row level security;
alter table public.credit_allocations enable row level security;

drop policy if exists "cn_select" on public.credit_notes;
create policy "cn_select" on public.credit_notes
  for select to authenticated
  using (public.can_see_credit_note(id));

drop policy if exists "cn_insert" on public.credit_notes;
create policy "cn_insert" on public.credit_notes
  for insert to authenticated
  with check (public.can_review() and created_by = auth.uid());

drop policy if exists "cn_update" on public.credit_notes;
create policy "cn_update" on public.credit_notes
  for update to authenticated
  using (public.can_review()) with check (public.can_review());

drop policy if exists "cn_delete" on public.credit_notes;
create policy "cn_delete" on public.credit_notes
  for delete to authenticated
  using (public.can_review());

drop policy if exists "ca_select" on public.credit_allocations;
create policy "ca_select" on public.credit_allocations
  for select to authenticated
  using (public.can_view_all() or exists (
    select 1 from public.payment_requests p
    where p.id = credit_allocations.payment_request_id and p.requester_id = auth.uid()));

drop policy if exists "ca_insert" on public.credit_allocations;
create policy "ca_insert" on public.credit_allocations
  for insert to authenticated with check (public.can_review());

drop policy if exists "ca_delete" on public.credit_allocations;
create policy "ca_delete" on public.credit_allocations
  for delete to authenticated using (public.can_review());

-- the app links a credit to the transfer it came off right after recording it
drop policy if exists "ca_update" on public.credit_allocations;
create policy "ca_update" on public.credit_allocations
  for update to authenticated
  using (public.can_review()) with check (public.can_review());

-- ---------------------------------------------------------------------------
-- Keep paid_amount / paid_at of an invoice in step with BOTH its transfers and
-- its credit notes. Same function as before (setup-paid-date.sql) with the
-- credit notes added; it now runs for changes to either table.
--   paid_at = the day of the LAST transfer or credit that cleared the invoice.
--   A credit applied together with a transfer carries that transfer's date.
-- ---------------------------------------------------------------------------
create or replace function public.sync_payment_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request   uuid;
  v_total     numeric(16,2);
  v_credit    numeric(16,2);
  v_amount    numeric(16,2);
  v_paid_on   timestamptz;
  v_credit_on timestamptz;
begin
  v_request := coalesce(new.payment_request_id, old.payment_request_id);

  select coalesce(sum(amount), 0) into v_total
  from public.payment_allocations where payment_request_id = v_request;

  select coalesce(sum(amount), 0) into v_credit
  from public.credit_allocations where payment_request_id = v_request;

  v_total := v_total + v_credit;

  select amount into v_amount from public.payment_requests where id = v_request;

  -- the day the money actually moved. Midday, so the stored timestamp cannot
  -- slip to the day before in another timezone.
  select max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at))
    into v_paid_on
    from public.payment_allocations a
    left join public.disbursement_batches b on b.id = a.batch_id
   where a.payment_request_id = v_request;

  select max((coalesce(b.paid_date, c.applied_date) + time '12:00')::timestamptz)
    into v_credit_on
    from public.credit_allocations c
    left join public.disbursement_batches b on b.id = c.batch_id
   where c.payment_request_id = v_request;

  if v_credit_on is not null and (v_paid_on is null or v_credit_on > v_paid_on) then
    v_paid_on := v_credit_on;
  end if;

  update public.payment_requests
  set paid_amount = v_total,
      -- fully covered (within one currency unit of rounding) -> stamp paid_at.
      -- Recomputed rather than kept, so correcting a date corrects the invoice.
      paid_at = case
        when v_amount is not null and v_total >= v_amount - 0.01 then coalesce(v_paid_on, now())
        else null
      end
  where id = v_request;

  return null;
end;
$$;

drop trigger if exists trg_sync_credit_progress on public.credit_allocations;
create trigger trg_sync_credit_progress
  after insert or update or delete on public.credit_allocations
  for each row execute function public.sync_payment_progress();

-- ---------------------------------------------------------------------------
-- Keep a credit note's used_amount in step, and refuse to use more of a note
-- than it is worth. The note is locked first, so two people applying the same
-- note at the same moment cannot both get through.
-- ---------------------------------------------------------------------------
create or replace function public.sync_credit_use()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note   uuid;
  v_used   numeric(16,2);
  v_amount numeric(16,2);
begin
  if tg_op = 'DELETE' then
    v_note := old.credit_note_id;
  else
    v_note := new.credit_note_id;
  end if;

  select n.amount into v_amount
    from public.credit_notes n
   where n.id = v_note
     for update;

  -- the note itself is gone: nothing to keep in step
  if v_amount is null then
    return null;
  end if;

  select coalesce(sum(a.amount), 0) into v_used
    from public.credit_allocations a
   where a.credit_note_id = v_note;

  if tg_op <> 'DELETE' and v_used > v_amount + 0.01 then
    raise exception 'This credit note does not have that much left to use (worth %, % used with this entry)', v_amount, v_used;
  end if;

  update public.credit_notes set used_amount = v_used where id = v_note;

  return null;
end;
$$;

drop trigger if exists trg_sync_credit_use on public.credit_allocations;
create trigger trg_sync_credit_use
  after insert or update or delete on public.credit_allocations
  for each row execute function public.sync_credit_use();

-- ---------------------------------------------------------------------------
-- Correcting a transfer's date. resync_batch_dates() re-dates the invoices
-- from their transfers alone, so this runs after it (triggers on one table
-- fire in name order) and has every invoice that also carries a credit note
-- worked out again in full: the credits applied in that payment take its new
-- date, and the row update is what makes sync_payment_progress() run.
-- ---------------------------------------------------------------------------
create or replace function public.credit_follow_batch_date()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.paid_date is distinct from old.paid_date then
    update public.credit_allocations c
       set applied_date = case
             when c.batch_id = new.id then coalesce(new.paid_date, c.applied_date)
             else c.applied_date
           end
     where c.batch_id = new.id
        or c.payment_request_id in (
             select a.payment_request_id
               from public.payment_allocations a
              where a.batch_id = new.id
           );
  end if;
  return null;
end;
$$;

drop trigger if exists trg_zz_credit_follow_batch on public.disbursement_batches;
create trigger trg_zz_credit_follow_batch
  after update on public.disbursement_batches
  for each row execute function public.credit_follow_batch_date();

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Reload the web app. Disburse has a "Credit notes" button to record a
-- supplier's credit note; when that supplier is paid, the payment form offers
-- to take the credit off the transfer.
-- ============================================================================
