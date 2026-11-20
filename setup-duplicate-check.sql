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
