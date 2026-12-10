-- ============================================================================
-- GS Operational System — COMPLETE SETUP (all features)
-- Paste this ENTIRE file into Supabase → SQL Editor → New query → Run.
-- Safe to run more than once.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Database setup
-- Run this ONCE in the Supabase SQL Editor (Dashboard -> SQL Editor -> New query)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. PROFILES table (one row per user, holds role: employee / admin)
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  email      text,
  full_name  text,
  role       text not null default 'employee' check (role in ('employee', 'admin')),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. Helper: is_admin() — SECURITY DEFINER so it can read profiles without
--    triggering row-level-security recursion.
-- ---------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

-- ---------------------------------------------------------------------------
-- 3. Auto-create a profile whenever a new auth user signs up
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, role)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    'employee'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- 4. PAYMENT REQUESTS table
-- ---------------------------------------------------------------------------
create table if not exists public.payment_requests (
  id                  uuid primary key default gen_random_uuid(),
  requester_id        uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title               text not null,
  payee_name          text not null,
  amount              numeric(14,2) not null check (amount >= 0),
  currency            text not null default 'IDR',
  bank_name           text,
  bank_account_name   text,
  bank_account_number text,
  transaction_date    date,
  description         text,
  invoice_path        text,               -- path in the 'invoices' storage bucket
  status              text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by         uuid references auth.users (id),
  reviewed_at         timestamptz,
  review_note         text,
  created_at          timestamptz not null default now()
);

create index if not exists payment_requests_requester_idx on public.payment_requests (requester_id);
create index if not exists payment_requests_status_idx    on public.payment_requests (status);

-- ---------------------------------------------------------------------------
-- 5. Row Level Security
-- ---------------------------------------------------------------------------
alter table public.profiles         enable row level security;
alter table public.payment_requests enable row level security;

-- ---- profiles policies ----
drop policy if exists "profiles_select" on public.profiles;
create policy "profiles_select" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid());

-- safety net so a user can create their own profile row if the trigger didn't
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated
  with check (id = auth.uid());

-- ---- payment_requests policies ----
-- employees create their own; admins can create too (requester_id defaults to auth.uid())
drop policy if exists "pr_insert_own" on public.payment_requests;
create policy "pr_insert_own" on public.payment_requests
  for insert to authenticated
  with check (requester_id = auth.uid());

-- see your own; admins see everything
drop policy if exists "pr_select_own_or_admin" on public.payment_requests;
create policy "pr_select_own_or_admin" on public.payment_requests
  for select to authenticated
  using (requester_id = auth.uid() or public.is_admin());

-- only admins can approve / reject (update)
drop policy if exists "pr_update_admin" on public.payment_requests;
create policy "pr_update_admin" on public.payment_requests
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- requester may delete their own request while still pending
drop policy if exists "pr_delete_own_pending" on public.payment_requests;
create policy "pr_delete_own_pending" on public.payment_requests
  for delete to authenticated
  using (requester_id = auth.uid() and status = 'pending');

-- ---------------------------------------------------------------------------
-- 6. STORAGE bucket for invoices/bills (private)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('invoices', 'invoices', false)
on conflict (id) do nothing;

-- upload only into your own folder:  invoices/<your-user-id>/<file>
drop policy if exists "invoice_upload_own" on storage.objects;
create policy "invoice_upload_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'invoices'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- read your own files, or any if you are an admin
drop policy if exists "invoice_read_own_or_admin" on storage.objects;
create policy "invoice_read_own_or_admin" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'invoices'
    and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin())
  );

-- ============================================================================
-- DONE. After running this:
--   1) Register your account in the web app (Sign up).
--   2) Then promote yourself to admin by running the line below with your email:
--
--        update public.profiles set role = 'admin' where email = 'nikco@golfsolutionsid.com';
--
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 2: Trip Reimbursement Claims
-- Run this ONCE in the Supabase SQL Editor, AFTER setup.sql.
-- (Reproduces the "Golf Solutions — Trip Reimbursement Claim" form.)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. TRIP REIMBURSEMENTS table
-- ---------------------------------------------------------------------------
create table if not exists public.trip_reimbursements (
  id                   uuid primary key default gen_random_uuid(),
  requester_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
  claimant_name        text not null,
  trip_date            date,
  vehicle_option       text check (vehicle_option in ('Motorcycle', 'Car')),
  trip_purpose         text,
  total_km             numeric(10,2) check (total_km is null or total_km >= 0),
  amount               numeric(14,2) check (amount is null or amount >= 0),  -- optional claimed amount
  currency             text not null default 'IDR',
  claim_items          text[] not null default '{}',   -- e.g. {'Parking fees','Toll charges','Other'}
  claim_items_other    text,                            -- free text when 'Other' is selected
  map_screenshot_path  text,                            -- Google Map screenshot (storage: trip-files)
  receipt_path         text,                            -- trip receipt (storage: trip-files)
  status               text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by          uuid references auth.users (id),
  reviewed_at          timestamptz,
  review_note          text,
  created_at           timestamptz not null default now()
);

create index if not exists trip_reimb_requester_idx on public.trip_reimbursements (requester_id);
create index if not exists trip_reimb_status_idx    on public.trip_reimbursements (status);

-- ---------------------------------------------------------------------------
-- 2. Row Level Security (same model as payment_requests)
-- ---------------------------------------------------------------------------
alter table public.trip_reimbursements enable row level security;

drop policy if exists "tr_insert_own" on public.trip_reimbursements;
create policy "tr_insert_own" on public.trip_reimbursements
  for insert to authenticated
  with check (requester_id = auth.uid());

drop policy if exists "tr_select_own_or_admin" on public.trip_reimbursements;
create policy "tr_select_own_or_admin" on public.trip_reimbursements
  for select to authenticated
  using (requester_id = auth.uid() or public.is_admin());

drop policy if exists "tr_update_admin" on public.trip_reimbursements;
create policy "tr_update_admin" on public.trip_reimbursements
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "tr_delete_own_pending" on public.trip_reimbursements;
create policy "tr_delete_own_pending" on public.trip_reimbursements
  for delete to authenticated
  using (requester_id = auth.uid() and status = 'pending');

-- ---------------------------------------------------------------------------
-- 3. STORAGE bucket for trip files (map screenshots + receipts), private
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('trip-files', 'trip-files', false)
on conflict (id) do nothing;

drop policy if exists "trip_upload_own" on storage.objects;
create policy "trip_upload_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'trip-files'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "trip_read_own_or_admin" on storage.objects;
create policy "trip_read_own_or_admin" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'trip-files'
    and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin())
  );

-- ============================================================================
-- DONE. Reload the web app — employees will see "Trip Reimbursement",
-- and admins will see a "Trip Reimbursements" tab under Admin Approvals.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 3: Petty Cash Reimbursement
-- Run this ONCE in the Supabase SQL Editor, AFTER setup.sql.
-- Header + line items (keterangan, total, receipt picture) with a grand total.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. HEADER: one petty cash claim
-- ---------------------------------------------------------------------------
create table if not exists public.petty_cash_claims (
  id            uuid primary key default gen_random_uuid(),
  requester_id  uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title         text,
  claim_date    date,
  currency      text not null default 'IDR',
  total_amount  numeric(14,2) not null default 0 check (total_amount >= 0),
  status        text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by   uuid references auth.users (id),
  reviewed_at   timestamptz,
  review_note   text,
  created_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 2. LINES: the individual expense rows
-- ---------------------------------------------------------------------------
create table if not exists public.petty_cash_lines (
  id            uuid primary key default gen_random_uuid(),
  claim_id      uuid not null references public.petty_cash_claims (id) on delete cascade,
  requester_id  uuid not null default auth.uid() references auth.users (id) on delete cascade,
  keterangan    text not null,
  amount        numeric(14,2) not null default 0 check (amount >= 0),
  picture_path  text,                       -- storage: petty-cash bucket
  position      int not null default 0,
  created_at    timestamptz not null default now()
);

create index if not exists petty_claims_requester_idx on public.petty_cash_claims (requester_id);
create index if not exists petty_claims_status_idx    on public.petty_cash_claims (status);
create index if not exists petty_lines_claim_idx      on public.petty_cash_lines (claim_id);

-- ---------------------------------------------------------------------------
-- 3. Row Level Security
-- ---------------------------------------------------------------------------
alter table public.petty_cash_claims enable row level security;
alter table public.petty_cash_lines  enable row level security;

-- ---- claims ----
drop policy if exists "pc_insert_own" on public.petty_cash_claims;
create policy "pc_insert_own" on public.petty_cash_claims
  for insert to authenticated
  with check (requester_id = auth.uid());

drop policy if exists "pc_select_own_or_admin" on public.petty_cash_claims;
create policy "pc_select_own_or_admin" on public.petty_cash_claims
  for select to authenticated
  using (requester_id = auth.uid() or public.is_admin());

drop policy if exists "pc_update_admin" on public.petty_cash_claims;
create policy "pc_update_admin" on public.petty_cash_claims
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "pc_delete_own_pending" on public.petty_cash_claims;
create policy "pc_delete_own_pending" on public.petty_cash_claims
  for delete to authenticated
  using (requester_id = auth.uid() and status = 'pending');

-- ---- lines (owned via requester_id; deleted automatically with the header) ----
drop policy if exists "pcl_insert_own" on public.petty_cash_lines;
create policy "pcl_insert_own" on public.petty_cash_lines
  for insert to authenticated
  with check (requester_id = auth.uid());

drop policy if exists "pcl_select_own_or_admin" on public.petty_cash_lines;
create policy "pcl_select_own_or_admin" on public.petty_cash_lines
  for select to authenticated
  using (requester_id = auth.uid() or public.is_admin());

drop policy if exists "pcl_delete_own" on public.petty_cash_lines;
create policy "pcl_delete_own" on public.petty_cash_lines
  for delete to authenticated
  using (requester_id = auth.uid());

-- ---------------------------------------------------------------------------
-- 4. STORAGE bucket for petty cash receipt pictures (private)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('petty-cash', 'petty-cash', false)
on conflict (id) do nothing;

drop policy if exists "petty_upload_own" on storage.objects;
create policy "petty_upload_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'petty-cash'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "petty_read_own_or_admin" on storage.objects;
create policy "petty_read_own_or_admin" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'petty-cash'
    and ((storage.foldername(name))[1] = auth.uid()::text or public.is_admin())
  );

-- ============================================================================
-- DONE. Reload the web app — employees get "Petty Cash", admins get a
-- "Petty Cash" tab under Admin Approvals.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 4: Disbursement + user bank details
-- Run this ONCE in the Supabase SQL Editor, AFTER setup.sql (and the others).
-- Safe to run more than once.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. User bank account (rekening) on the profile
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists bank_name           text;
alter table public.profiles add column if not exists bank_account_number text;   -- rekening
alter table public.profiles add column if not exists bank_account_name    text;   -- account holder

-- ---------------------------------------------------------------------------
-- 2. "Paid" tracking on every reimbursable type
--    An item is "to disburse" when status = 'approved' AND paid_at IS NULL.
-- ---------------------------------------------------------------------------
alter table public.payment_requests    add column if not exists paid_at timestamptz;
alter table public.payment_requests    add column if not exists paid_by uuid references auth.users (id);
alter table public.trip_reimbursements add column if not exists paid_at timestamptz;
alter table public.trip_reimbursements add column if not exists paid_by uuid references auth.users (id);
alter table public.petty_cash_claims   add column if not exists paid_at timestamptz;
alter table public.petty_cash_claims   add column if not exists paid_by uuid references auth.users (id);

-- ---------------------------------------------------------------------------
-- 3. Security fix: stop a user from changing their own role via profile edit.
--    (Self-service settings now let users update their profile; role must
--     only ever be changed by an admin.)
-- ---------------------------------------------------------------------------
create or replace function public.protect_profile_role()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Only police requests coming from app users (auth.uid() present).
  -- Direct database access (SQL editor / service role) is trusted, so the
  -- initial admin can be promoted there.
  if new.role is distinct from old.role
     and auth.uid() is not null
     and not public.is_admin() then
    new.role := old.role;   -- silently ignore role changes by non-admins
  end if;
  return new;
end;
$$;

drop trigger if exists trg_protect_profile_role on public.profiles;
create trigger trg_protect_profile_role
  before update on public.profiles
  for each row execute function public.protect_profile_role();

-- ============================================================================
-- DONE. Reload the web app:
--   * Everyone gets "My Settings" to save their bank account (rekening).
--   * Admins get a "Disburse" menu listing approved & unpaid items by user.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 5: Item Receiving + Store Movement
-- Run this ONCE in the Supabase SQL Editor, AFTER setup.sql.
-- Safe to run more than once.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. User directory view — lets any signed-in user see names/emails so they
--    can assign tasks (bank details & roles stay private in profiles).
-- ---------------------------------------------------------------------------
create or replace view public.user_directory as
  select id, full_name, email from public.profiles;

revoke all on public.user_directory from anon;
grant select on public.user_directory to authenticated;

-- ---------------------------------------------------------------------------
-- 2. ITEM RECEIVING
-- ---------------------------------------------------------------------------
create table if not exists public.receiving_orders (
  id              uuid primary key default gen_random_uuid(),
  created_by      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  supplier        text,
  ref_number      text,                       -- PO / supplier invoice number
  location        text not null default 'Manhattan' check (location in ('Manhattan','Sedayu','Premiere')),
  notes           text,
  attachment_path text,                       -- PO / invoice file (bucket: receiving-files)
  assigned_to     uuid references auth.users (id),
  status          text not null default 'pending' check (status in ('pending','confirmed')),
  confirmed_by    uuid references auth.users (id),
  confirmed_at    timestamptz,
  created_at      timestamptz not null default now()
);

create table if not exists public.receiving_lines (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references public.receiving_orders (id) on delete cascade,
  item_name  text not null,
  qty        numeric(12,2) not null default 1 check (qty > 0),
  unit       text,
  checked    boolean not null default false,
  position   int not null default 0
);

create index if not exists recv_orders_created_idx  on public.receiving_orders (created_by);
create index if not exists recv_orders_assigned_idx on public.receiving_orders (assigned_to);
create index if not exists recv_lines_order_idx     on public.receiving_lines (order_id);

alter table public.receiving_orders enable row level security;
alter table public.receiving_lines  enable row level security;

drop policy if exists "ro_insert_own" on public.receiving_orders;
create policy "ro_insert_own" on public.receiving_orders
  for insert to authenticated
  with check (created_by = auth.uid());

drop policy if exists "ro_select_participant" on public.receiving_orders;
create policy "ro_select_participant" on public.receiving_orders
  for select to authenticated
  using (created_by = auth.uid() or assigned_to = auth.uid() or public.is_admin());

drop policy if exists "ro_update_participant" on public.receiving_orders;
create policy "ro_update_participant" on public.receiving_orders
  for update to authenticated
  using (
    assigned_to = auth.uid()
    or public.is_admin()
    or (created_by = auth.uid() and status = 'pending')
  );

drop policy if exists "ro_delete_own_pending" on public.receiving_orders;
create policy "ro_delete_own_pending" on public.receiving_orders
  for delete to authenticated
  using ((created_by = auth.uid() and status = 'pending') or public.is_admin());

drop policy if exists "rl_insert" on public.receiving_lines;
create policy "rl_insert" on public.receiving_lines
  for insert to authenticated
  with check (exists (
    select 1 from public.receiving_orders o
    where o.id = order_id and o.created_by = auth.uid() and o.status = 'pending'
  ));

drop policy if exists "rl_select" on public.receiving_lines;
create policy "rl_select" on public.receiving_lines
  for select to authenticated
  using (exists (
    select 1 from public.receiving_orders o
    where o.id = order_id
      and (o.created_by = auth.uid() or o.assigned_to = auth.uid() or public.is_admin())
  ));

drop policy if exists "rl_update" on public.receiving_lines;
create policy "rl_update" on public.receiving_lines
  for update to authenticated
  using (exists (
    select 1 from public.receiving_orders o
    where o.id = order_id
      and (o.assigned_to = auth.uid() or public.is_admin()
           or (o.created_by = auth.uid() and o.status = 'pending'))
  ));

drop policy if exists "rl_delete" on public.receiving_lines;
create policy "rl_delete" on public.receiving_lines
  for delete to authenticated
  using (exists (
    select 1 from public.receiving_orders o
    where o.id = order_id
      and ((o.created_by = auth.uid() and o.status = 'pending') or public.is_admin())
  ));

-- ---------------------------------------------------------------------------
-- 3. STORE MOVEMENT
-- ---------------------------------------------------------------------------
create table if not exists public.store_movements (
  id            uuid primary key default gen_random_uuid(),
  created_by    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  from_location text not null check (from_location in ('Manhattan','Sedayu','Premiere')),
  to_location   text not null check (to_location in ('Manhattan','Sedayu','Premiere')),
  notes         text,
  assigned_to   uuid references auth.users (id),
  status        text not null default 'pending' check (status in ('pending','preparing','completed')),
  completed_by  uuid references auth.users (id),
  completed_at  timestamptz,
  created_at    timestamptz not null default now()
);

create table if not exists public.movement_lines (
  id          uuid primary key default gen_random_uuid(),
  movement_id uuid not null references public.store_movements (id) on delete cascade,
  item_name   text not null,
  qty         numeric(12,2) not null default 1 check (qty > 0),
  unit        text,
  position    int not null default 0
);

create index if not exists mov_created_idx  on public.store_movements (created_by);
create index if not exists mov_assigned_idx on public.store_movements (assigned_to);
create index if not exists mov_lines_idx    on public.movement_lines (movement_id);

alter table public.store_movements enable row level security;
alter table public.movement_lines  enable row level security;

drop policy if exists "sm_insert_own" on public.store_movements;
create policy "sm_insert_own" on public.store_movements
  for insert to authenticated
  with check (created_by = auth.uid());

drop policy if exists "sm_select_participant" on public.store_movements;
create policy "sm_select_participant" on public.store_movements
  for select to authenticated
  using (created_by = auth.uid() or assigned_to = auth.uid() or public.is_admin());

drop policy if exists "sm_update_participant" on public.store_movements;
create policy "sm_update_participant" on public.store_movements
  for update to authenticated
  using (
    assigned_to = auth.uid()
    or public.is_admin()
    or (created_by = auth.uid() and status = 'pending')
  );

drop policy if exists "sm_delete_own_pending" on public.store_movements;
create policy "sm_delete_own_pending" on public.store_movements
  for delete to authenticated
  using ((created_by = auth.uid() and status = 'pending') or public.is_admin());

drop policy if exists "ml_insert" on public.movement_lines;
create policy "ml_insert" on public.movement_lines
  for insert to authenticated
  with check (exists (
    select 1 from public.store_movements m
    where m.id = movement_id and m.created_by = auth.uid() and m.status = 'pending'
  ));

drop policy if exists "ml_select" on public.movement_lines;
create policy "ml_select" on public.movement_lines
  for select to authenticated
  using (exists (
    select 1 from public.store_movements m
    where m.id = movement_id
      and (m.created_by = auth.uid() or m.assigned_to = auth.uid() or public.is_admin())
  ));

drop policy if exists "ml_delete" on public.movement_lines;
create policy "ml_delete" on public.movement_lines
  for delete to authenticated
  using (exists (
    select 1 from public.store_movements m
    where m.id = movement_id
      and ((m.created_by = auth.uid() and m.status = 'pending') or public.is_admin())
  ));

-- ---------------------------------------------------------------------------
-- 4. STORAGE bucket for PO / invoice attachments.
--    Any signed-in employee can view (assignees need to open the PO);
--    uploads go to the uploader's own folder.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('receiving-files', 'receiving-files', false)
on conflict (id) do nothing;

drop policy if exists "recv_upload_own" on storage.objects;
create policy "recv_upload_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'receiving-files'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "recv_read_auth" on storage.objects;
create policy "recv_read_auth" on storage.objects
  for select to authenticated
  using (bucket_id = 'receiving-files');

-- ============================================================================
-- DONE. Reload the web app — everyone gets "Receiving" and "Store Movement".
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 6: Payment batches
-- Every "Mark paid" / "Mark all paid" action creates one payment batch, so
-- paid items can be grouped by the payment they were settled in.
-- Run ONCE in the Supabase SQL Editor. Safe to run more than once.
-- ============================================================================

create table if not exists public.disbursement_batches (
  id         uuid primary key default gen_random_uuid(),
  created_by uuid not null default auth.uid() references auth.users (id),
  created_at timestamptz not null default now(),
  note       text
);

alter table public.disbursement_batches enable row level security;

drop policy if exists "batch_insert_admin" on public.disbursement_batches;
create policy "batch_insert_admin" on public.disbursement_batches
  for insert to authenticated
  with check (public.is_admin());

drop policy if exists "batch_select_admin" on public.disbursement_batches;
create policy "batch_select_admin" on public.disbursement_batches
  for select to authenticated
  using (public.is_admin());

-- link every payable item to the batch that settled it
alter table public.payment_requests    add column if not exists batch_id uuid references public.disbursement_batches (id);
alter table public.trip_reimbursements add column if not exists batch_id uuid references public.disbursement_batches (id);
alter table public.petty_cash_claims   add column if not exists batch_id uuid references public.disbursement_batches (id);

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 7: Supplier vs Expense payment requests
-- Run ONCE in the Supabase SQL Editor. Safe to run more than once.
-- ============================================================================

alter table public.payment_requests add column if not exists request_type text not null default 'expense';
alter table public.payment_requests drop constraint if exists payment_requests_request_type_check;
alter table public.payment_requests add constraint payment_requests_request_type_check
  check (request_type in ('expense', 'supplier'));

alter table public.payment_requests add column if not exists ref_number    text;            -- PO / invoice number
alter table public.payment_requests add column if not exists items         jsonb;           -- [{item_name, qty, unit, unit_price, idr_estimate}]
alter table public.payment_requests add column if not exists fx_rate       numeric(16,6);   -- foreign currency -> IDR rate used
alter table public.payment_requests add column if not exists idr_estimate  numeric(16,2);   -- estimated total in IDR

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 8: link receiving to approved purchases
-- Run ONCE in the Supabase SQL Editor. Safe to run more than once.
-- ============================================================================

alter table public.receiving_orders
  add column if not exists payment_request_id uuid references public.payment_requests (id);

create index if not exists recv_orders_pr_idx on public.receiving_orders (payment_request_id);

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 9: Payment input with proof attachment
-- "Mark paid" becomes a payment entry: date, amount, bank ref, note, and the
-- transfer receipt, stored on the payment batch. Run ONCE. Safe to re-run.
-- ============================================================================

alter table public.disbursement_batches add column if not exists paid_date    date;
alter table public.disbursement_batches add column if not exists amount       numeric(16,2);
alter table public.disbursement_batches add column if not exists currency     text;
alter table public.disbursement_batches add column if not exists bank_ref     text;            -- transfer reference number
alter table public.disbursement_batches add column if not exists fees         numeric(16,2);   -- transaction / remittance fees
alter table public.disbursement_batches add column if not exists note         text;
alter table public.disbursement_batches add column if not exists proof_path   text;            -- storage: payment-proofs
alter table public.disbursement_batches add column if not exists verification jsonb;           -- AI check result

-- private bucket for transfer receipts (admins only)
insert into storage.buckets (id, name, public)
values ('payment-proofs', 'payment-proofs', false)
on conflict (id) do nothing;

drop policy if exists "proof_upload_admin" on storage.objects;
create policy "proof_upload_admin" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'payment-proofs'
    and public.is_admin()
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "proof_read_admin" on storage.objects;
create policy "proof_read_admin" on storage.objects
  for select to authenticated
  using (bucket_id = 'payment-proofs' and public.is_admin());

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 10: actual IDR repricing after payment
-- When a foreign-currency invoice is paid, the items are repriced in IDR
-- using the actual paid value (excl. bank fees); foreign stays as info.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.payment_requests add column if not exists idr_actual     numeric(16,2);  -- actual IDR paid, excl. fees
alter table public.payment_requests add column if not exists fx_rate_actual numeric(16,6);  -- realized rate used for repricing

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 11: invoice charges (biaya) on supplier payments
-- PPN, biaya kirim, handling etc. as named charges separate from item lines.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.payment_requests add column if not exists charges jsonb;  -- [{name, amount, idr_amount?}]

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 15: fields for the GS Purchasing compilation
-- Adds the few invoice facts the compilation spreadsheet needs that the app
-- did not store yet. Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.payment_requests add column if not exists invoice_date    date;
alter table public.payment_requests add column if not exists buyer           text;            -- which entity bought (PT SGI, CV TKO, ...)
alter table public.payment_requests add column if not exists payment_terms   text;            -- e.g. C.O.D, Bank Transfer, 30 days
alter table public.payment_requests add column if not exists gross_subtotal  numeric(16,2);   -- items before discount, as printed
alter table public.payment_requests add column if not exists discount_total  numeric(16,2);   -- total discount, as printed

-- ============================================================================
-- DONE. Reload the web app.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 20: per-user feature access
-- Admins choose which features each person can use. Enforced in the database,
-- not only in the menus. Run ONCE in the Supabase SQL Editor. Safe to re-run.
--
-- Feature keys: payment, trip, petty, siteops, approval, disburse, tracking, purchasing
-- permissions = NULL  ->  fall back to the role defaults (nothing changes for
-- existing users): admins get everything, employees get the request features.
-- ============================================================================

alter table public.profiles add column if not exists permissions text[];

-- ---------------------------------------------------------------------------
-- 1. Does the current user have a given feature?
-- ---------------------------------------------------------------------------
create or replace function public.has_perm(feature text)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((
    select case
      when p.permissions is not null then feature = any(p.permissions)
      when p.role = 'admin'          then true
      else feature in ('payment', 'trip', 'petty', 'siteops')
    end
    from public.profiles p
    where p.id = auth.uid()
  ), false);
$$;

-- can review money: approve/reject, or record payments
create or replace function public.can_review()
returns boolean language sql security definer stable set search_path = public as $$
  select public.has_perm('approval') or public.has_perm('disburse');
$$;

-- can see everyone's records (any oversight feature)
create or replace function public.can_view_all()
returns boolean language sql security definer stable set search_path = public as $$
  select public.can_review() or public.has_perm('tracking') or public.has_perm('purchasing');
$$;

-- ---------------------------------------------------------------------------
-- 2. Money tables: see your own unless you have an oversight feature;
--    only reviewers may approve / reject / mark paid.
-- ---------------------------------------------------------------------------
drop policy if exists "pr_select_own_or_admin" on public.payment_requests;
create policy "pr_select_own_or_admin" on public.payment_requests
  for select to authenticated
  using (requester_id = auth.uid() or public.can_view_all());

drop policy if exists "pr_update_admin" on public.payment_requests;
create policy "pr_update_admin" on public.payment_requests
  for update to authenticated
  using (public.can_review()) with check (public.can_review());

drop policy if exists "tr_select_own_or_admin" on public.trip_reimbursements;
create policy "tr_select_own_or_admin" on public.trip_reimbursements
  for select to authenticated
  using (requester_id = auth.uid() or public.can_view_all());

drop policy if exists "tr_update_admin" on public.trip_reimbursements;
create policy "tr_update_admin" on public.trip_reimbursements
  for update to authenticated
  using (public.can_review()) with check (public.can_review());

drop policy if exists "pc_select_own_or_admin" on public.petty_cash_claims;
create policy "pc_select_own_or_admin" on public.petty_cash_claims
  for select to authenticated
  using (requester_id = auth.uid() or public.can_view_all());

drop policy if exists "pc_update_admin" on public.petty_cash_claims;
create policy "pc_update_admin" on public.petty_cash_claims
  for update to authenticated
  using (public.can_review()) with check (public.can_review());

drop policy if exists "pcl_select_own_or_admin" on public.petty_cash_lines;
create policy "pcl_select_own_or_admin" on public.petty_cash_lines
  for select to authenticated
  using (requester_id = auth.uid() or public.can_view_all());

-- ---------------------------------------------------------------------------
-- 3. Creating records requires the matching feature
-- ---------------------------------------------------------------------------
drop policy if exists "pr_insert_own" on public.payment_requests;
create policy "pr_insert_own" on public.payment_requests
  for insert to authenticated
  with check (requester_id = auth.uid() and public.has_perm('payment'));

drop policy if exists "tr_insert_own" on public.trip_reimbursements;
create policy "tr_insert_own" on public.trip_reimbursements
  for insert to authenticated
  with check (requester_id = auth.uid() and public.has_perm('trip'));

drop policy if exists "pc_insert_own" on public.petty_cash_claims;
create policy "pc_insert_own" on public.petty_cash_claims
  for insert to authenticated
  with check (requester_id = auth.uid() and public.has_perm('petty'));

drop policy if exists "ro_insert_own" on public.receiving_orders;
create policy "ro_insert_own" on public.receiving_orders
  for insert to authenticated
  with check (created_by = auth.uid() and public.has_perm('siteops'));

drop policy if exists "sm_insert_own" on public.store_movements;
create policy "sm_insert_own" on public.store_movements
  for insert to authenticated
  with check (created_by = auth.uid() and public.has_perm('siteops'));

-- ---------------------------------------------------------------------------
-- 4. Site ops: people with "tracking" can see every receiving / movement
-- ---------------------------------------------------------------------------
drop policy if exists "ro_select_participant" on public.receiving_orders;
create policy "ro_select_participant" on public.receiving_orders
  for select to authenticated
  using (created_by = auth.uid() or assigned_to = auth.uid()
         or public.is_admin() or public.has_perm('tracking'));

drop policy if exists "sm_select_participant" on public.store_movements;
create policy "sm_select_participant" on public.store_movements
  for select to authenticated
  using (created_by = auth.uid() or assigned_to = auth.uid()
         or public.is_admin() or public.has_perm('tracking'));

-- ---------------------------------------------------------------------------
-- 5. Admins manage other people's profiles (role + permissions)
-- ---------------------------------------------------------------------------
drop policy if exists "profiles_update_admin" on public.profiles;
create policy "profiles_update_admin" on public.profiles
  for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "profiles_select" on public.profiles;
create policy "profiles_select" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin() or public.can_view_all());

-- ---------------------------------------------------------------------------
-- 6. Payment batches follow the same reviewer rule
-- ---------------------------------------------------------------------------
drop policy if exists "batch_insert_admin" on public.disbursement_batches;
create policy "batch_insert_admin" on public.disbursement_batches
  for insert to authenticated with check (public.can_review());

drop policy if exists "batch_select_admin" on public.disbursement_batches;
create policy "batch_select_admin" on public.disbursement_batches
  for select to authenticated using (public.can_view_all());

-- ============================================================================
-- DONE. Everyone keeps working exactly as before until you set permissions
-- for someone in Admin -> Users & Access.
-- ============================================================================

-- ============================================================================
-- GS Operational System — new sign-ups start with NO access
-- An admin must grant features in Admin -> Users & Access before the person
-- can do anything. Existing users are untouched.
-- Run ONCE in the Supabase SQL Editor, AFTER setup-permissions.sql.
-- ============================================================================

-- New profiles get an EMPTY permission list (not NULL, which means "role default").
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, role, permissions)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    'employee',
    '{}'::text[]          -- no access at all until an admin grants it
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- Anyone who signed up but has never been given access (empty list) stays
-- locked out. To grant access, use Admin -> Users & Access in the app, or:
--
--   -- give someone the standard employee features:
--   update public.profiles
--   set permissions = array['payment','trip','petty','siteops']
--   where email = 'someone@golfsolutionsid.com';
--
--   -- make someone a full admin (NULL = "everything for their role"):
--   update public.profiles
--   set role = 'admin', permissions = null
--   where email = 'someone@golfsolutionsid.com';
-- ---------------------------------------------------------------------------

-- Safety net: make sure the current admins can still get in.
-- (Only touches admins who were left on the old "role default" behaviour.)
update public.profiles
set permissions = null
where role = 'admin' and permissions = '{}'::text[];

select email, role,
       case when permissions is null then 'role default (all for admin)'
            when array_length(permissions, 1) is null then 'NO ACCESS - awaiting approval'
            else array_to_string(permissions, ', ') end as access
from public.profiles
order by role desc, email;

-- ============================================================================
-- GS Operational System — dismiss purchases that need no goods receiving
-- Service invoices (consultancy, courier, commission) never get received, so
-- they can be removed from the "ready to receive" list without touching the
-- payment record itself.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

create table if not exists public.receiving_dismissals (
  payment_request_id uuid primary key references public.payment_requests (id) on delete cascade,
  dismissed_by       uuid not null default auth.uid() references auth.users (id),
  dismissed_at       timestamptz not null default now(),
  reason             text
);

alter table public.receiving_dismissals enable row level security;

-- anyone who works in site operations can see / manage the list
drop policy if exists "rd_select" on public.receiving_dismissals;
create policy "rd_select" on public.receiving_dismissals
  for select to authenticated
  using (public.has_perm('siteops') or public.is_admin() or public.has_perm('tracking'));

drop policy if exists "rd_insert" on public.receiving_dismissals;
create policy "rd_insert" on public.receiving_dismissals
  for insert to authenticated
  with check (dismissed_by = auth.uid() and (public.has_perm('siteops') or public.is_admin()));

drop policy if exists "rd_delete" on public.receiving_dismissals;
create policy "rd_delete" on public.receiving_dismissals
  for delete to authenticated
  using (public.has_perm('siteops') or public.is_admin());

-- ============================================================================
-- DONE. Dismissing is reversible — the app can restore a hidden purchase.
-- ============================================================================

-- Tell the API layer to pick up the new table immediately
notify pgrst, 'reload schema';

-- ============================================================================
-- GS Operational System — trip claims split into mileage + additional fees
-- trip_value      = total_km x the rate for the vehicle (1,500 motorcycle /
--                   3,000 car per km, set in config.js)
-- additional_fees = parking, toll and similar out-of-pocket costs
-- amount          = trip_value + additional_fees (the total claimed)
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.trip_reimbursements add column if not exists trip_value      numeric(14,2);
alter table public.trip_reimbursements add column if not exists additional_fees numeric(14,2);

-- ============================================================================
-- DONE. Existing claims keep their single "amount"; new ones store the split.
-- ============================================================================

-- ============================================================================
-- GS Operational System — multiple payments per invoice (deposits, instalments)
-- and one transfer covering several invoices.
--
-- A payment batch = one real bank transfer.
-- An allocation   = how much of that transfer was applied to a given invoice.
-- An invoice is fully paid when its allocations cover its amount.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-payment-input.sql.
-- Safe to re-run. Existing fully-paid records are backfilled automatically.
-- ============================================================================

create table if not exists public.payment_allocations (
  id                 uuid primary key default gen_random_uuid(),
  batch_id           uuid not null references public.disbursement_batches (id) on delete cascade,
  payment_request_id uuid not null references public.payment_requests (id) on delete cascade,
  amount             numeric(16,2) not null check (amount > 0),
  created_at         timestamptz not null default now()
);

create index if not exists alloc_request_idx on public.payment_allocations (payment_request_id);
create index if not exists alloc_batch_idx   on public.payment_allocations (batch_id);

-- running total of what has been paid against each invoice
alter table public.payment_requests add column if not exists paid_amount numeric(16,2) not null default 0;

alter table public.payment_allocations enable row level security;

drop policy if exists "alloc_select" on public.payment_allocations;
create policy "alloc_select" on public.payment_allocations
  for select to authenticated
  using (public.can_view_all() or exists (
    select 1 from public.payment_requests p
    where p.id = payment_request_id and p.requester_id = auth.uid()));

drop policy if exists "alloc_insert" on public.payment_allocations;
create policy "alloc_insert" on public.payment_allocations
  for insert to authenticated with check (public.can_review());

drop policy if exists "alloc_delete" on public.payment_allocations;
create policy "alloc_delete" on public.payment_allocations
  for delete to authenticated using (public.can_review());

-- ---------------------------------------------------------------------------
-- Keep paid_amount / paid_at in step with the allocations.
-- paid_at is set only when the invoice is FULLY covered, so partially paid
-- invoices stay visible in Disburse with their remaining balance.
-- ---------------------------------------------------------------------------
create or replace function public.sync_payment_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request uuid;
  v_total   numeric(16,2);
  v_amount  numeric(16,2);
begin
  v_request := coalesce(new.payment_request_id, old.payment_request_id);

  select coalesce(sum(amount), 0) into v_total
  from public.payment_allocations where payment_request_id = v_request;

  select amount into v_amount from public.payment_requests where id = v_request;

  update public.payment_requests
  set paid_amount = v_total,
      -- fully paid (within one currency unit of rounding) -> stamp paid_at
      paid_at = case
        when v_amount is not null and v_total >= v_amount - 0.01 then coalesce(paid_at, now())
        else null
      end
  where id = v_request;

  return null;
end;
$$;

drop trigger if exists trg_sync_payment_progress on public.payment_allocations;
create trigger trg_sync_payment_progress
  after insert or update or delete on public.payment_allocations
  for each row execute function public.sync_payment_progress();

-- ---------------------------------------------------------------------------
-- Backfill: every invoice already marked paid gets one allocation for its full
-- amount, against the batch that settled it, so history stays consistent.
-- ---------------------------------------------------------------------------
insert into public.payment_allocations (batch_id, payment_request_id, amount)
select p.batch_id, p.id, p.amount
from public.payment_requests p
where p.paid_at is not null
  and p.batch_id is not null
  and p.amount is not null
  and p.amount > 0
  and not exists (
    select 1 from public.payment_allocations a where a.payment_request_id = p.id
  );

-- anything paid without a batch (older data) still shows as settled
update public.payment_requests
set paid_amount = amount
where paid_at is not null and paid_amount = 0 and amount is not null;

notify pgrst, 'reload schema';

select count(*) filter (where paid_at is not null)                     as fully_paid,
       count(*) filter (where paid_amount > 0 and paid_at is null)     as partially_paid,
       count(*) filter (where status = 'approved' and paid_amount = 0) as not_started
from public.payment_requests;

-- ============================================================================
-- GS Operational System — allow zero-value settlements
-- Some approved invoices come to nothing (fully discounted, cancelled charge,
-- goods sent free of charge). They still need to be closed off, otherwise they
-- sit in Disburse forever. Allow an allocation of 0 so the settlement is still
-- recorded — with its date, who did it and any note.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.payment_allocations drop constraint if exists payment_allocations_amount_check;
alter table public.payment_allocations add  constraint payment_allocations_amount_check check (amount >= 0);

-- Payment batches may also total zero.
alter table public.disbursement_batches drop constraint if exists disbursement_batches_amount_check;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. A zero payment marks a zero-value invoice as settled; it does not
-- close an invoice that still has a real balance outstanding.
-- ============================================================================

-- ============================================================================
-- GS Operational System — an invoice is paid on the day the money moved
--
-- paid_at was being stamped with now() by the allocation trigger, i.e. the
-- moment somebody keyed the payment in. For a transfer entered a week later —
-- or for the whole imported history — that is the wrong date, and it is the
-- date the purchasing book, the exports and Odoo all read.
--
-- From now on paid_at is derived from the transfer itself: the paid_date on
-- the payment batch that settled the invoice. Existing rows are corrected.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-partial-payments.sql.
-- Safe to re-run.
-- ============================================================================

create or replace function public.sync_payment_progress()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request uuid;
  v_total   numeric(16,2);
  v_amount  numeric(16,2);
  v_paid_on timestamptz;
begin
  v_request := coalesce(new.payment_request_id, old.payment_request_id);

  select coalesce(sum(amount), 0) into v_total
  from public.payment_allocations where payment_request_id = v_request;

  select amount into v_amount from public.payment_requests where id = v_request;

  -- the day the money actually moved. An invoice settled in instalments is
  -- paid on the date of the LAST transfer that cleared it. Midday, so the
  -- stored timestamp cannot slip to the day before in another timezone.
  select max(coalesce((b.paid_date + time '12:00')::timestamptz, a.created_at))
    into v_paid_on
    from public.payment_allocations a
    left join public.disbursement_batches b on b.id = a.batch_id
   where a.payment_request_id = v_request;

  update public.payment_requests
  set paid_amount = v_total,
      -- fully paid (within one currency unit of rounding) -> stamp paid_at.
      -- Recomputed rather than kept, so correcting a transfer's date corrects
      -- the invoices it settled.
      paid_at = case
        when v_amount is not null and v_total >= v_amount - 0.01 then coalesce(v_paid_on, now())
        else null
      end
  where id = v_request;

  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- Correct the history: every settled item takes the date of the transfer that
-- settled it. Rows with no batch, or a batch with no date, are left alone.
-- ---------------------------------------------------------------------------
update public.payment_requests p
set paid_at = x.paid_on
from (
  select a.payment_request_id as id,
         max((b.paid_date + time '12:00')::timestamptz) as paid_on
  from public.payment_allocations a
  join public.disbursement_batches b on b.id = a.batch_id
  where b.paid_date is not null
  group by a.payment_request_id
) x
where p.id = x.id
  and p.paid_at is not null
  and p.paid_at::date is distinct from x.paid_on::date;

-- invoices settled before allocations existed, linked only by batch_id
update public.payment_requests p
set paid_at = (b.paid_date + time '12:00')::timestamptz
from public.disbursement_batches b
where b.id = p.batch_id
  and b.paid_date is not null
  and p.paid_at is not null
  and p.paid_at::date is distinct from b.paid_date;

update public.trip_reimbursements t
set paid_at = (b.paid_date + time '12:00')::timestamptz
from public.disbursement_batches b
where b.id = t.batch_id
  and b.paid_date is not null
  and t.paid_at is not null
  and t.paid_at::date is distinct from b.paid_date;

update public.petty_cash_claims c
set paid_at = (b.paid_date + time '12:00')::timestamptz
from public.disbursement_batches b
where b.id = c.batch_id
  and b.paid_date is not null
  and c.paid_at is not null
  and c.paid_at::date is distinct from b.paid_date;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Check the result — every settled invoice should now agree with its
-- transfer. Anything listed here has no dated transfer behind it.
-- ============================================================================
select p.ref_number, p.payee_name, p.paid_at::date as paid_on, b.paid_date as transfer_date
from public.payment_requests p
left join public.disbursement_batches b on b.id = p.batch_id
where p.paid_at is not null
  and (b.paid_date is null or p.paid_at::date is distinct from b.paid_date)
order by p.paid_at desc;
-- ============================================================================
-- GS Operational System — correcting a payment that was keyed in wrong
--
-- The payment modal defaults to today, but a transfer is often entered days
-- after it was made. Until now there was no way to fix that date, and the date
-- on the transfer is the date every item it settled counts as paid.
--
-- This lets reviewers edit a payment record, and makes the settled items
-- follow it automatically — the paid date stays derived from the transfer,
-- never typed twice.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-paid-date.sql.
-- Safe to re-run.
-- ============================================================================

-- reviewers may correct a payment they can already see
drop policy if exists "batch_update_admin" on public.disbursement_batches;
create policy "batch_update_admin" on public.disbursement_batches
  for update to authenticated
  using (public.can_review())
  with check (public.can_review());

-- ---------------------------------------------------------------------------
-- Re-date everything a corrected transfer settled.
-- Invoices are dated by the LAST transfer that cleared them, so an invoice
-- paid in instalments is recomputed across all of its transfers, not just
-- the one being edited.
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

    -- items settled before allocations existed, linked only by batch_id
    if new.paid_date is not null then
      update public.payment_requests p
      set paid_at = (new.paid_date + time '12:00')::timestamptz
      where p.batch_id = new.id
        and p.paid_at is not null
        and not exists (select 1 from public.payment_allocations a where a.payment_request_id = p.id);

      update public.trip_reimbursements t
      set paid_at = (new.paid_date + time '12:00')::timestamptz
      where t.batch_id = new.id and t.paid_at is not null;

      update public.petty_cash_claims c
      set paid_at = (new.paid_date + time '12:00')::timestamptz
      where c.batch_id = new.id and c.paid_at is not null;
    end if;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_resync_batch_dates on public.disbursement_batches;
create trigger trg_resync_batch_dates
  after update on public.disbursement_batches
  for each row execute function public.resync_batch_dates();

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Open any paid invoice and use "Correct payment" in its payment
-- history to fix the date, amount, fees or reference of the transfer.
-- ============================================================================
-- ============================================================================
-- GS Operational System — landed cost on invoices entered in the app
--
-- Landed cost is the unit price once the invoice's charges (PPN, biaya kirim,
-- handling) are spread over the lines, prorated by value. It came across on
-- the 102 invoices imported from the purchasing spreadsheet, but nothing in
-- the app ever calculated it, so every invoice entered since has gone in
-- without one — whether it was paid or not.
--
-- The app now works it out on save. This fills in the ones already entered.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

with net as (
  select p.id,
         coalesce(sum(coalesce((i->>'qty')::numeric, 1) * coalesce((i->>'unit_price')::numeric, 0)), 0) as items_net
  from public.payment_requests p,
       lateral jsonb_array_elements(p.items) i
  where p.items is not null and jsonb_typeof(p.items) = 'array'
  group by p.id
),
extra as (
  select p.id,
         coalesce(sum(coalesce((c->>'amount')::numeric, 0)), 0) as charges_total
  from public.payment_requests p
  left join lateral jsonb_array_elements(coalesce(p.charges, '[]'::jsonb)) c on true
  group by p.id
)
update public.payment_requests p
set items = (
  select jsonb_agg(
           i || jsonb_build_object(
             'landed_unit_price',
             round(coalesce((i->>'unit_price')::numeric, 0)
                   * (1 + extra.charges_total / net.items_net), 6)
           )
           order by ord
         )
  from jsonb_array_elements(p.items) with ordinality as t(i, ord)
)
from net, extra
where net.id = p.id
  and extra.id = p.id
  and net.items_net > 0
  -- only invoices no line of which has been costed yet
  and not exists (
    select 1 from jsonb_array_elements(p.items) x where x ? 'landed_unit_price'
  );

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Anything still listed here has item lines but no landed cost — an
-- invoice whose lines total zero, which cannot be prorated.
-- ============================================================================
select ref_number, payee_name, invoice_date, amount, currency
from public.payment_requests
where items is not null
  and jsonb_typeof(items) = 'array'
  and jsonb_array_length(items) > 0
  and not exists (select 1 from jsonb_array_elements(items) x where x ? 'landed_unit_price')
order by invoice_date desc nulls last;
-- ============================================================================
-- GS Operational System — invoice files readable by the people who check goods
--
-- The invoices bucket was locked to whoever uploaded the file plus admins, a
-- rule from the very first setup that the later per-feature permissions never
-- extended. So a checker opening a purchase from Receiving saw the invoice
-- button but got "attachment unavailable", and the same happened to anyone
-- with Purchasing Book or approval access who is not an admin.
--
-- Reading now follows feature access: your own uploads, site operations
-- (receiving), and anyone who can already see every purchase. Uploading is
-- unchanged — only the requester writes to their own folder.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-permissions.sql.
-- Safe to re-run.
-- ============================================================================

drop policy if exists "invoice_read_own_or_admin" on storage.objects;
create policy "invoice_read_own_or_admin" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'invoices'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or public.is_admin()
      or public.has_perm('siteops')
      or public.can_view_all()
    )
  );

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Anyone with Site operations access can now open the invoice behind a
-- purchase they are receiving.
-- ============================================================================
-- ============================================================================
-- GS Operational System — the requester can see that they were paid
--
-- Payment records and transfer slips were readable by reviewers only, so the
-- person waiting on the money had no way to see the proof it was sent. This
-- lets someone read a payment — and open its slip — when it settled one of
-- THEIR OWN requests. Nobody gains sight of anyone else's payments.
--
-- Also lets non-admin reviewers (approval / disburse access) upload a slip;
-- that was still limited to the admin role from before per-feature access.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-partial-payments.sql.
-- Safe to re-run.
-- ============================================================================

-- may the signed-in user see this payment batch?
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
                 where c.batch_id = b and c.requester_id = auth.uid());
$$;

drop policy if exists "batch_select_admin" on public.disbursement_batches;
create policy "batch_select_admin" on public.disbursement_batches
  for select to authenticated
  using (public.can_see_batch(id));

-- may the signed-in user open this slip file?
create or replace function public.can_see_proof(path text)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (select 1 from public.disbursement_batches b
                 where b.proof_path = path and public.can_see_batch(b.id));
$$;

drop policy if exists "proof_read_admin" on storage.objects;
create policy "proof_read_admin" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'payment-proofs'
    and (public.is_admin() or public.can_view_all() or public.can_see_proof(name))
  );

drop policy if exists "proof_upload_admin" on storage.objects;
create policy "proof_upload_admin" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'payment-proofs'
    and (public.is_admin() or public.can_review())
    and (storage.foldername(name))[1] = auth.uid()::text
  );

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. A requester opening one of their paid requests now sees the payment
-- date, reference and a "View payment slip" button.
-- ============================================================================
-- ============================================================================
-- GS Operational System — cancelling a disbursement
--
-- An approved item sometimes must not be paid after all: the invoice was
-- voided, the supplier credited it, it was a duplicate, or it was settled
-- another way. Rejecting it would misrecord a decision that was taken after
-- approval, so it gets its own status, with who cancelled it, when and why.
--
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.payment_requests    drop constraint if exists payment_requests_status_check;
alter table public.payment_requests    add  constraint payment_requests_status_check
  check (status in ('pending', 'approved', 'rejected', 'cancelled'));

alter table public.trip_reimbursements drop constraint if exists trip_reimbursements_status_check;
alter table public.trip_reimbursements add  constraint trip_reimbursements_status_check
  check (status in ('pending', 'approved', 'rejected', 'cancelled'));

alter table public.petty_cash_claims   drop constraint if exists petty_cash_claims_status_check;
alter table public.petty_cash_claims   add  constraint petty_cash_claims_status_check
  check (status in ('pending', 'approved', 'rejected', 'cancelled'));

alter table public.payment_requests    add column if not exists cancelled_by  uuid references auth.users (id);
alter table public.payment_requests    add column if not exists cancelled_at  timestamptz;
alter table public.payment_requests    add column if not exists cancel_reason text;
alter table public.trip_reimbursements add column if not exists cancelled_by  uuid references auth.users (id);
alter table public.trip_reimbursements add column if not exists cancelled_at  timestamptz;
alter table public.trip_reimbursements add column if not exists cancel_reason text;
alter table public.petty_cash_claims   add column if not exists cancelled_by  uuid references auth.users (id);
alter table public.petty_cash_claims   add column if not exists cancelled_at  timestamptz;
alter table public.petty_cash_claims   add column if not exists cancel_reason text;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Reviewers get a "✕ Cancel" button on every item in Disburse, and a
-- cancelled item can be restored from its detail popup.
-- ============================================================================
-- ============================================================================
-- GS Operational System — Expense Tracker access
--
-- The Expense Tracker (trip reimbursements, petty cash, expense payments)
-- is gated by a new feature, "expenses". Admins have it already. For anyone
-- granted the feature on its own, reading everyone's claims must be allowed
-- by the database too — so "see everything" now includes that feature.
--
-- Run ONCE in the Supabase SQL Editor, AFTER setup-permissions.sql.
-- Safe to re-run.
-- ============================================================================

create or replace function public.can_view_all()
returns boolean language sql security definer stable set search_path = public as $$
  select public.can_review()
      or public.has_perm('tracking')
      or public.has_perm('purchasing')
      or public.has_perm('expenses');
$$;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Grant "Expense tracker" to a person in Users & Access and they can
-- open it.
-- ============================================================================
-- ============================================================================
-- GS Operational System — product master for the Name Finder
--
-- The Golf Solutions product list (name, SKU, brand, item category) as
-- exported from Odoo. The Name Finder matches supplier descriptions against
-- it and proposes names and SKUs in the same convention for anything new.
-- Refresh it from the Name Finder's "Update master" upload whenever the
-- Odoo list changes.
--
-- Run ONCE in the Supabase SQL Editor, then run seed-product-master.sql.
-- Safe to re-run.
-- ============================================================================

create table if not exists public.product_master (
  sku            text primary key,
  name           text not null,
  brand          text,
  item_category  text,
  cost           numeric(16,2),
  weight_g       numeric(10,2),
  updated_at     timestamptz not null default now(),
  updated_by     uuid references auth.users (id)
);

create index if not exists product_master_brand_idx on public.product_master (brand);
create index if not exists product_master_cat_idx   on public.product_master (item_category);

alter table public.product_master enable row level security;

-- product names are internal reference data: anyone signed in may read them
drop policy if exists "pm_select" on public.product_master;
create policy "pm_select" on public.product_master
  for select to authenticated using (true);

-- only the Name Finder's keepers change the list
drop policy if exists "pm_write" on public.product_master;
create policy "pm_write" on public.product_master
  for all to authenticated
  using (public.is_admin() or public.has_perm('names'))
  with check (public.is_admin() or public.has_perm('names'));

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Now run seed-product-master.sql to load the current list.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 40: several files per attachment
-- Every picker (expense invoice, supplier invoice/PO, trip map screenshots and
-- receipts, petty cash line photos, receiving PO, payment slip) now takes many
-- files. The first file stays in the original single-path column, so rows
-- saved earlier and older code keep working; the whole list lives in a
-- *_paths array beside it.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

alter table public.payment_requests     add column if not exists invoice_paths        text[];
alter table public.trip_reimbursements  add column if not exists map_screenshot_paths text[];
alter table public.trip_reimbursements  add column if not exists receipt_paths        text[];
alter table public.petty_cash_lines     add column if not exists picture_paths        text[];
alter table public.receiving_orders     add column if not exists attachment_paths     text[];
alter table public.disbursement_batches add column if not exists proof_paths          text[];

-- A requester may open every slip of the transfer that paid them, not only
-- the first one (the storage policy on payment-proofs calls this per file).
create or replace function public.can_see_proof(path text)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from public.disbursement_batches b
    where (b.proof_path = path or path = any(coalesce(b.proof_paths, '{}'::text[])))
      and public.can_see_batch(b.id)
  );
$$;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Reload the web app — every attachment box now accepts several files,
-- and the detail views list each one.
-- ============================================================================

-- ============================================================================
-- GS Operational System — Feature 43: "this invoice is already in the system"
-- A new payment request is compared with every request already entered, by
-- anyone — row-level security only lets a person read their own requests, so
-- the app cannot make this check on its own.
--
-- A match is:
--   * the same invoice number, ignoring case, spaces and punctuation
--     ("INV-2026/0815" = "inv 2026 0815"); or
--   * when either side has no invoice number: the same payee, amount and
--     currency, entered in the last 30 days.
--
-- It returns only what the warning shows (number, payee, amount, date, status,
-- who entered it), and only for a request the caller could describe already.
-- Run ONCE in the Supabase SQL Editor. Safe to re-run.
-- ============================================================================

create or replace function public.find_duplicate_requests(p_checks jsonb)
returns table (
  idx            int,          -- which entry of p_checks this row answers (0-based)
  id             uuid,
  ref_number     text,
  payee_name     text,
  title          text,
  amount         numeric,
  currency       text,
  invoice_date   date,
  status         text,
  is_paid        boolean,
  created_at     timestamptz,
  requester_name text,
  is_mine        boolean,
  by_ref         boolean       -- true: matched on the invoice number
)
language sql
security definer
stable
set search_path = public
as $$
  with c as (
    select (t.ord - 1)::int as idx,
           nullif(upper(regexp_replace(coalesce(t.x->>'ref_number', ''), '[^A-Za-z0-9]', '', 'g')), '') as ref,
           nullif(lower(regexp_replace(coalesce(t.x->>'payee_name', ''), '[^A-Za-z0-9]', '', 'g')), '') as payee,
           case when (t.x->>'amount') ~ '^[0-9]+(\.[0-9]+)?$' then (t.x->>'amount')::numeric end as amount,
           upper(coalesce(nullif(t.x->>'currency', ''), 'IDR')) as currency
    from jsonb_array_elements(
           case when jsonb_typeof(p_checks) = 'array' then p_checks else '[]'::jsonb end
         ) with ordinality as t(x, ord)
  ),
  p as (
    select r.id, r.ref_number, r.payee_name, r.title, r.amount, r.currency, r.invoice_date,
           r.status, r.paid_at, r.created_at, r.requester_id,
           nullif(upper(regexp_replace(coalesce(r.ref_number, ''), '[^A-Za-z0-9]', '', 'g')), '') as nref,
           nullif(lower(regexp_replace(coalesce(r.payee_name, ''), '[^A-Za-z0-9]', '', 'g')), '') as npayee
    from public.payment_requests r
  )
  select c.idx, p.id, p.ref_number, p.payee_name, p.title, p.amount, p.currency, p.invoice_date,
         p.status, p.paid_at is not null, p.created_at,
         coalesce(nullif(pr.full_name, ''), pr.email, '—'),
         p.requester_id = auth.uid(),
         (c.ref is not null and p.nref is not null and p.nref = c.ref)
  from c
  join p
    on (c.ref is not null and p.nref = c.ref)
    or ((c.ref is null or p.nref is null)
        and c.payee is not null and p.npayee = c.payee
        and c.amount is not null and c.amount > 0 and p.amount = c.amount
        and upper(coalesce(p.currency, 'IDR')) = c.currency
        and p.created_at > now() - interval '30 days')
  left join public.profiles pr on pr.id = p.requester_id
  where auth.uid() is not null
    and (public.is_admin() or public.has_perm('payment') or public.can_view_all())
  order by c.idx, p.created_at desc
  limit 300;
$$;

revoke all on function public.find_duplicate_requests(jsonb) from public;
revoke all on function public.find_duplicate_requests(jsonb) from anon;
grant execute on function public.find_duplicate_requests(jsonb) to authenticated;

notify pgrst, 'reload schema';

-- ============================================================================
-- DONE. Reload the web app — New Payment Request now warns, on all three
-- forms, when the invoice being entered is already in the system.
-- ============================================================================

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
