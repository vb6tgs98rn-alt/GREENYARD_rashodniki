-- Расчёты с горничными: цены уборок для конкретной горничной в конкретной квартире,
-- выплаты и отметка оплаты на уборках. Финучёт (app_state) не затрагивается.

-- 1) Цена уборки для горничной в квартире (перекрывает «Цену уборки» квартиры).
create table if not exists public.maid_rates (
  user_id    uuid not null default auth.uid(),
  maid_id    uuid not null references public.maids(id) on delete cascade,
  realty_id  bigint not null,
  price      numeric(12,2) not null check (price >= 0),
  updated_at timestamptz not null default now(),
  primary key (maid_id, realty_id)
);
alter table public.maid_rates enable row level security;
drop policy if exists "maid_rates own" on public.maid_rates;
create policy "maid_rates own" on public.maid_rates for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
grant select, insert, update, delete on public.maid_rates to authenticated;

-- 2) Выплаты горничным.
create table if not exists public.maid_payouts (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid(),
  maid_id         uuid not null references public.maids(id) on delete cascade,
  paid_on         date not null,
  amount          numeric(12,2) not null check (amount >= 0),
  cleanings_count integer not null default 0,
  note            text,
  created_at      timestamptz not null default now()
);
create index if not exists maid_payouts_maid_idx on public.maid_payouts (maid_id, paid_on desc);
alter table public.maid_payouts enable row level security;
drop policy if exists "maid_payouts own" on public.maid_payouts;
create policy "maid_payouts own" on public.maid_payouts for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
grant select, insert, update, delete on public.maid_payouts to authenticated;

-- 3) Поля оплаты на уборке.
--    pay_amount  — сумма, исправленная вручную для этой уборки (null = по цене);
--    paid_amount — сколько фактически заплачено (фиксируется при выплате);
--    payout_id   — в какую выплату вошла (null = не оплачена).
alter table public.cleanings add column if not exists pay_amount  numeric(12,2) check (pay_amount is null or pay_amount >= 0);
alter table public.cleanings add column if not exists paid_amount numeric(12,2);
alter table public.cleanings add column if not exists payout_id   uuid references public.maid_payouts(id) on delete set null;
create index if not exists cleanings_unpaid_idx on public.cleanings (maid_id) where payout_id is null and status = 'completed';

-- 4) Атомарные операции (security invoker: работают под RLS вызывающего).
create or replace function public.maid_payout_create(p_maid_id uuid, p_paid_on date, p_items jsonb, p_note text default null)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id uuid;
  v_total numeric(12,2);
  v_count integer;
  v_updated integer;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Не выбрано ни одной уборки';
  end if;
  select coalesce(sum((i->>'amount')::numeric), 0), count(*) into v_total, v_count
    from jsonb_array_elements(p_items) i;
  insert into maid_payouts (maid_id, paid_on, amount, cleanings_count, note)
    values (p_maid_id, p_paid_on, v_total, v_count, p_note)
    returning id into v_id;
  update cleanings c
     set payout_id = v_id,
         paid_amount = (i->>'amount')::numeric,
         updated_at = now()
    from jsonb_array_elements(p_items) i
   where c.id = (i->>'id')::uuid
     and c.maid_id = p_maid_id
     and c.payout_id is null;
  get diagnostics v_updated = row_count;
  if v_updated <> v_count then
    raise exception 'Часть уборок уже оплачена или не найдена — обновите список';
  end if;
  return v_id;
end;
$$;

create or replace function public.maid_payout_cancel(p_payout_id uuid)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  update cleanings set payout_id = null, paid_amount = null, updated_at = now() where payout_id = p_payout_id;
  delete from maid_payouts where id = p_payout_id;
end;
$$;

revoke all on function public.maid_payout_create(uuid, date, jsonb, text) from public, anon;
revoke all on function public.maid_payout_cancel(uuid) from public, anon;
grant execute on function public.maid_payout_create(uuid, date, jsonb, text) to authenticated;
grant execute on function public.maid_payout_cancel(uuid) to authenticated;
