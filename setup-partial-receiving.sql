-- ============================================================================
-- GS Operational System — Feature 46: receive part of an order
--
-- Until now a receiving could only be confirmed when every item was ticked,
-- so an order that arrived in two trucks, or ten boxes short, stayed
-- "to check" and no Goods Received Report could be printed for it.
--
-- Now each time goods arrive the checker records a DELIVERY: which items came
-- and how many. The receiving stays open, "partly received", for the rest.
--
--   receiving_deliveries      = one arrival of goods against a receiving
--   receiving_delivery_lines  = how many of one item came in that arrival
--   receiving_lines.received_qty = running total received for the item
--
-- A receiving is confirmed when every item has been received in full, or when
-- someone closes it because the rest is not coming (closed_short).
--
-- Receivings confirmed before this script keep their status and date; their
-- items are simply marked as received in full.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-claim-part-payments.sql
-- (it is the last section of setup-all.sql). Safe to re-run.
-- ============================================================================

-- a third status between "to check" and "confirmed". The old rule is dropped
-- whatever name the database gave it, then written again with the new status.
do $$
declare
  c record;
begin
  for c in
    select conname
      from pg_constraint
     where conrelid = 'public.receiving_orders'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%status%'
  loop
    execute format('alter table public.receiving_orders drop constraint %I', c.conname);
  end loop;
end
$$;

alter table public.receiving_orders add constraint receiving_orders_status_check
  check (status in ('pending', 'partial', 'confirmed'));

-- confirmed although some items never came
alter table public.receiving_orders add column if not exists closed_short boolean not null default false;

-- running total received per item, and the checker's count in progress
-- (count_qty: what was counted for the delivery being checked right now, when
--  that is not simply everything still outstanding)
alter table public.receiving_lines add column if not exists received_qty numeric(12,2) not null default 0;
alter table public.receiving_lines add column if not exists count_qty    numeric(12,2);

create table if not exists public.receiving_deliveries (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references public.receiving_orders (id) on delete cascade,
  received_by uuid not null default auth.uid() references auth.users (id),
  received_at timestamptz not null default now()
);

create table if not exists public.receiving_delivery_lines (
  id          uuid primary key default gen_random_uuid(),
  delivery_id uuid not null references public.receiving_deliveries (id) on delete cascade,
  line_id     uuid not null references public.receiving_lines (id) on delete cascade,
  qty         numeric(12,2) not null check (qty > 0)
);

create index if not exists recv_deliv_order_idx    on public.receiving_deliveries (order_id);
create index if not exists recv_dlines_deliv_idx   on public.receiving_delivery_lines (delivery_id);
create index if not exists recv_dlines_line_idx    on public.receiving_delivery_lines (line_id);

-- receivings confirmed the old way: every ticked item came in full
update public.receiving_lines l
set received_qty = l.qty
from public.receiving_orders o
where o.id = l.order_id
  and o.status = 'confirmed'
  and not o.closed_short
  and l.checked
  and l.received_qty = 0
  and not exists (select 1 from public.receiving_deliveries d where d.order_id = o.id);

-- ---------------------------------------------------------------------------
-- Who may read and write deliveries.
--   read   : whoever can see the receiving itself
--   record : the assigned checker or an admin, while the receiving is open
--   undo   : an admin, or the person who recorded it
-- ---------------------------------------------------------------------------
alter table public.receiving_deliveries     enable row level security;
alter table public.receiving_delivery_lines enable row level security;

drop policy if exists "rdv_select" on public.receiving_deliveries;
create policy "rdv_select" on public.receiving_deliveries
  for select to authenticated
  using (exists (
    select 1 from public.receiving_orders o
    where o.id = receiving_deliveries.order_id
      and (o.created_by = auth.uid() or o.assigned_to = auth.uid()
           or public.is_admin() or public.has_perm('tracking'))
  ));

drop policy if exists "rdv_insert" on public.receiving_deliveries;
create policy "rdv_insert" on public.receiving_deliveries
  for insert to authenticated
  with check (
    received_by = auth.uid()
    and exists (
      select 1 from public.receiving_orders o
      where o.id = receiving_deliveries.order_id
        and o.status in ('pending', 'partial')
        and (o.assigned_to = auth.uid() or public.is_admin())
    )
  );

drop policy if exists "rdv_delete" on public.receiving_deliveries;
create policy "rdv_delete" on public.receiving_deliveries
  for delete to authenticated
  using (public.is_admin() or received_by = auth.uid());

drop policy if exists "rdl_select" on public.receiving_delivery_lines;
create policy "rdl_select" on public.receiving_delivery_lines
  for select to authenticated
  using (exists (
    select 1 from public.receiving_deliveries d
    join public.receiving_orders o on o.id = d.order_id
    where d.id = receiving_delivery_lines.delivery_id
      and (o.created_by = auth.uid() or o.assigned_to = auth.uid()
           or public.is_admin() or public.has_perm('tracking'))
  ));

-- a line may only be added to a delivery you recorded yourself, and only for
-- an item of the same receiving
drop policy if exists "rdl_insert" on public.receiving_delivery_lines;
create policy "rdl_insert" on public.receiving_delivery_lines
  for insert to authenticated
  with check (exists (
    select 1 from public.receiving_deliveries d
    join public.receiving_lines l on l.order_id = d.order_id
    where d.id = receiving_delivery_lines.delivery_id
      and l.id = receiving_delivery_lines.line_id
      and d.received_by = auth.uid()
  ));

-- ---------------------------------------------------------------------------
-- Keep the item totals and the receiving's status in step with the deliveries.
--   every item received in full -> confirmed, by and on the last delivery
--   something received           -> partial
--   nothing received (all undone)-> pending
-- The checker's ticks for the item are cleared: they have been recorded.
-- ---------------------------------------------------------------------------
create or replace function public.sync_receiving_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line  uuid;
  v_order uuid;
  v_open  integer;
  v_got   integer;
  v_by    uuid;
  v_at    timestamptz;
begin
  if tg_op = 'DELETE' then
    v_line := old.line_id;
  else
    v_line := new.line_id;
  end if;

  update public.receiving_lines l
     set received_qty = coalesce((select sum(x.qty)
                                    from public.receiving_delivery_lines x
                                   where x.line_id = v_line), 0),
         checked   = false,
         count_qty = null
   where l.id = v_line
  returning l.order_id into v_order;

  -- the item is gone (its receiving is being deleted): nothing to keep in step
  if v_order is null then
    return null;
  end if;

  select count(*) filter (where l.received_qty < l.qty),
         count(*) filter (where l.received_qty > 0)
    into v_open, v_got
    from public.receiving_lines l
   where l.order_id = v_order;

  if v_open = 0 then
    select d.received_by, d.received_at into v_by, v_at
      from public.receiving_deliveries d
     where d.order_id = v_order
     order by d.received_at desc
     limit 1;

    update public.receiving_orders
       set status       = 'confirmed',
           confirmed_by = coalesce(v_by, confirmed_by),
           confirmed_at = coalesce(v_at, now()),
           closed_short = false
     where id = v_order;
  elsif v_got > 0 then
    update public.receiving_orders
       set status = 'partial', confirmed_by = null, confirmed_at = null, closed_short = false
     where id = v_order;
  else
    update public.receiving_orders
       set status = 'pending', confirmed_by = null, confirmed_at = null, closed_short = false
     where id = v_order;
  end if;

  return null;
end;
$$;

drop trigger if exists trg_sync_receiving_progress on public.receiving_delivery_lines;
create trigger trg_sync_receiving_progress
  after insert or update or delete on public.receiving_delivery_lines
  for each row execute function public.sync_receiving_progress();

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Reload the web app. In a receiving, tick what has arrived — and lower
-- the number where fewer came than ordered — then confirm. The receiving
-- stays open, "partly received", until the rest arrives or it is closed.
-- ============================================================================
