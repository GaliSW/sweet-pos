-- 共班業績均分 + 後台可設定班別。
--
-- 1) shift_types:班別改由資料表設定,只能停用、不能刪除(舊班表要對得回班別)。
-- 2) schedule_settings:全店單列設定(均分開關、同時段人數上限)。
-- 3) order_sellers:一筆訂單可掛任意人數的銷售人員。
--    orders.seller_id 保留為第一位銷售;seller2_id 仍寫入第二位,供舊版程式讀取。
-- 4) create_pos_order / update_pos_order 新增選填 p_seller_ids;沒帶時由
--    p_seller_id / p_seller2_id 組成,舊版程式仍可呼叫。

create table public.shift_types (
  code text primary key,
  name text not null check (length(trim(name)) > 0),
  starts_at time not null,
  ends_at time not null,
  is_required boolean not null default false,
  is_active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (starts_at <> ends_at)
);

insert into public.shift_types (code, name, starts_at, ends_at, is_required, sort_order) values
  ('morning', '早班', '10:30', '14:30', true, 10),
  ('midday', '中班', '10:30', '16:30', false, 20),
  ('evening', '晚班', '14:30', '22:30', true, 30);

alter table public.shifts drop constraint shifts_shift_code_check;
alter table public.shifts
  add constraint shifts_shift_code_fkey
  foreign key (shift_code) references public.shift_types(code);

create table public.schedule_settings (
  id integer primary key default 1 check (id = 1),
  split_enabled boolean not null default true,
  max_concurrent_staff integer not null default 3 check (max_concurrent_staff >= 1),
  updated_at timestamptz not null default now()
);

insert into public.schedule_settings (id) values (1);

create table public.order_sellers (
  order_id uuid not null references public.orders(id) on delete cascade,
  seller_id uuid not null references public.profiles(id),
  position integer not null check (position >= 1),
  primary key (order_id, seller_id),
  unique (order_id, position)
);

create index order_sellers_seller_id_idx on public.order_sellers (seller_id);

insert into public.order_sellers (order_id, seller_id, position)
select id, seller_id, 1 from public.orders
union all
select id, seller2_id, 2 from public.orders
where seller2_id is not null and seller2_id <> seller_id;

alter table public.shift_types enable row level security;
alter table public.schedule_settings enable row level security;
alter table public.order_sellers enable row level security;

create policy "shift types readable" on public.shift_types
  for select to authenticated using (true);
create policy "managers manage shift types" on public.shift_types
  for all to authenticated
  using ((select private.is_manager())) with check ((select private.is_manager()));
create policy "managers manage schedule settings" on public.schedule_settings
  for all to authenticated
  using ((select private.is_manager())) with check ((select private.is_manager()));
create policy "sellers read own order shares and managers read all" on public.order_sellers
  for select to authenticated
  using (seller_id = (select auth.uid()) or (select private.is_manager()));

grant select on public.shift_types, public.schedule_settings, public.order_sellers to authenticated;
grant all on public.shift_types, public.schedule_settings, public.order_sellers to service_role;

-- 去除 null 與重複,保留原順序
create function private.normalize_seller_ids(p_seller_ids uuid[])
returns uuid[]
language sql
immutable
set search_path = ''
as $$
  select array_agg(d.seller_id order by d.first_position)
  from (
    select t.seller_id, min(t.position) as first_position
    from unnest(p_seller_ids) with ordinality as t(seller_id, position)
    where t.seller_id is not null
    group by t.seller_id
  ) d;
$$;

revoke execute on function private.normalize_seller_ids(uuid[]) from public, anon, authenticated;

-- 簽名改變,先 drop 舊版避免多載造成 PostgREST 呼叫歧義
drop function public.create_pos_order(uuid, uuid, uuid, uuid, text, jsonb, uuid, numeric, numeric, text, timestamptz);
drop function public.update_pos_order(uuid, uuid, uuid, text, jsonb, uuid, timestamptz, uuid, numeric, numeric, text);

create function public.create_pos_order(
  p_counter_id uuid,
  p_seller_id uuid,
  p_cashier_id uuid,
  p_discount_id uuid,
  p_payment_method text,
  p_items jsonb,
  p_seller2_id uuid default null,
  p_bundle_discount numeric default 0,
  p_manual_discount numeric default 0,
  p_note text default null,
  p_created_at timestamptz default null,
  p_seller_ids uuid[] default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_id uuid;
  v_order_no text;
  v_seller_ids uuid[];
  v_sales_amount numeric(12,2);
  v_bundle_discount numeric(12,2);
  v_discount_amount numeric(12,2);
  v_manual_discount numeric(12,2);
  v_receivable_amount numeric(12,2);
begin
  if auth.role() = 'authenticated' and p_cashier_id <> auth.uid() and not private.is_manager() then
    raise exception '不可替其他員工建立訂單';
  end if;

  if not exists (
    select 1 from public.payment_methods
    where code = p_payment_method and is_active
  ) then
    raise exception '付款方式不存在或已停用';
  end if;

  v_seller_ids := private.normalize_seller_ids(
    coalesce(p_seller_ids, array[p_seller_id, p_seller2_id])
  );

  if v_seller_ids is null then
    raise exception '訂單至少需要一位銷售人員';
  end if;

  v_order_id := gen_random_uuid();
  v_order_no := 'POS-' || to_char(coalesce(p_created_at, now()), 'YYYYMMDDHH24MISS') || '-' || upper(substr(v_order_id::text, 1, 6));

  insert into public.orders (
    id, order_no, counter_id, seller_id, seller2_id, cashier_id, discount_id, payment_method,
    sales_amount, discount_amount, receivable_amount, received_amount, status, note, created_at
  ) values (
    v_order_id, v_order_no, p_counter_id, v_seller_ids[1], v_seller_ids[2], p_cashier_id, p_discount_id,
    p_payment_method, 0, 0, 0, 0, 'completed', nullif(trim(coalesce(p_note, '')), ''),
    coalesce(p_created_at, now())
  );

  insert into public.order_sellers (order_id, seller_id, position)
  select v_order_id, t.seller_id, t.position
  from unnest(v_seller_ids) with ordinality as t(seller_id, position);

  v_sales_amount := public.write_pos_order_items(
    v_order_id, v_order_no, p_counter_id, p_cashier_id, p_items
  );
  v_bundle_discount := least(v_sales_amount, greatest(0, coalesce(p_bundle_discount, 0)));
  v_discount_amount := public.calculate_order_discount(
    greatest(0, v_sales_amount - v_bundle_discount), p_discount_id
  );
  v_manual_discount := least(
    greatest(0, v_sales_amount - v_bundle_discount - v_discount_amount),
    greatest(0, coalesce(p_manual_discount, 0))
  );
  v_receivable_amount := greatest(
    0, v_sales_amount - v_bundle_discount - v_discount_amount - v_manual_discount
  );

  update public.orders
    set sales_amount = v_sales_amount,
        bundle_discount_amount = v_bundle_discount,
        discount_amount = v_discount_amount,
        manual_discount_amount = v_manual_discount,
        receivable_amount = v_receivable_amount,
        received_amount = v_receivable_amount
    where id = v_order_id;

  return v_order_id;
end;
$$;

create function public.update_pos_order(
  p_order_id uuid,
  p_seller_id uuid,
  p_discount_id uuid,
  p_payment_method text,
  p_items jsonb,
  p_edited_by uuid,
  p_created_at timestamptz,
  p_seller2_id uuid default null,
  p_bundle_discount numeric default 0,
  p_manual_discount numeric default 0,
  p_note text default null,
  p_seller_ids uuid[] default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order record;
  v_seller_ids uuid[];
  v_sales_amount numeric(12,2);
  v_bundle_discount numeric(12,2);
  v_discount_amount numeric(12,2);
  v_manual_discount numeric(12,2);
  v_receivable_amount numeric(12,2);
begin
  select * into v_order from public.orders where id = p_order_id;

  if not found then
    raise exception '找不到訂單';
  end if;

  if v_order.status <> 'completed' then
    raise exception '已作廢訂單不可修改';
  end if;

  if not exists (
    select 1 from public.payment_methods
    where code = p_payment_method and is_active
  ) then
    raise exception '付款方式不存在或已停用';
  end if;

  v_seller_ids := private.normalize_seller_ids(
    coalesce(p_seller_ids, array[p_seller_id, p_seller2_id])
  );

  if v_seller_ids is null then
    raise exception '訂單至少需要一位銷售人員';
  end if;

  delete from public.inventory_movements
    where order_id = p_order_id and movement_type = 'sale';
  delete from public.order_preorder_items where order_id = p_order_id;
  delete from public.order_items where order_id = p_order_id;
  delete from public.order_sellers where order_id = p_order_id;

  insert into public.order_sellers (order_id, seller_id, position)
  select p_order_id, t.seller_id, t.position
  from unnest(v_seller_ids) with ordinality as t(seller_id, position);

  v_sales_amount := public.write_pos_order_items(
    p_order_id, v_order.order_no, v_order.counter_id, p_edited_by, p_items
  );
  v_bundle_discount := least(v_sales_amount, greatest(0, coalesce(p_bundle_discount, 0)));
  v_discount_amount := public.calculate_order_discount(
    greatest(0, v_sales_amount - v_bundle_discount), p_discount_id
  );
  v_manual_discount := least(
    greatest(0, v_sales_amount - v_bundle_discount - v_discount_amount),
    greatest(0, coalesce(p_manual_discount, 0))
  );
  v_receivable_amount := greatest(
    0, v_sales_amount - v_bundle_discount - v_discount_amount - v_manual_discount
  );

  update public.orders
    set seller_id = v_seller_ids[1],
        seller2_id = v_seller_ids[2],
        discount_id = p_discount_id,
        payment_method = p_payment_method,
        sales_amount = v_sales_amount,
        bundle_discount_amount = v_bundle_discount,
        discount_amount = v_discount_amount,
        manual_discount_amount = v_manual_discount,
        receivable_amount = v_receivable_amount,
        received_amount = v_receivable_amount,
        note = nullif(trim(coalesce(p_note, '')), ''),
        created_at = coalesce(p_created_at, created_at),
        edited_by = p_edited_by,
        edited_at = now()
    where id = p_order_id;

  return p_order_id;
end;
$$;

-- 程式一律用 service_role 呼叫。不再開放 authenticated 直接呼叫:
-- 這兩個函式會照傳入的人員寫業績,update 版也沒有店長檢查。
revoke execute on function public.create_pos_order(uuid, uuid, uuid, uuid, text, jsonb, uuid, numeric, numeric, text, timestamptz, uuid[]) from public, anon, authenticated;
revoke execute on function public.update_pos_order(uuid, uuid, uuid, text, jsonb, uuid, timestamptz, uuid, numeric, numeric, text, uuid[]) from public, anon, authenticated;
grant execute on function public.create_pos_order(uuid, uuid, uuid, uuid, text, jsonb, uuid, numeric, numeric, text, timestamptz, uuid[]) to service_role;
grant execute on function public.update_pos_order(uuid, uuid, uuid, text, jsonb, uuid, timestamptz, uuid, numeric, numeric, text, uuid[]) to service_role;

notify pgrst, 'reload schema';
