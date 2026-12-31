# 共班業績均分 + 可設定班別 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 下單時由當下所有在班人員均分業績，並讓班別、同時段人數上限、均分開關都能在後台調整。

**Architecture:** 新增 `shift_types`、`schedule_settings`、`order_sellers` 三張表。歸屬在下單時由後端依已發布班表判定並寫入 `order_sellers`，報表與薪資共用同一個均分函式。規則放在 `lib/domain` 的純函式，API route 只負責 I/O。

**Tech Stack:** Next.js 15 App Router、TypeScript、Supabase (Postgres + PostgREST)、Vitest。

規格：`docs/superpowers/specs/2026-12-31-shared-shift-split-and-shift-types-design.md`

## Global Constraints

- 在班 = 該櫃位當日已發布班次，且 `開始 <= 現在 < 結束`（台北時間）；不分班別；同一人只算一次。
- 登記者不在班但有人在班時，登記者不分業績；無人在班或均分關閉時，全歸登記者。
- `cashier_id` 記實際登記者；補單時等於第一位銷售。
- 人數上限預設 3，須為 1 以上整數；只限制排班，**絕不截斷均分對象**。
- 均分到小數第二位，尾數歸第一位銷售，合計必等於原金額。
- 查詢班表或設定失敗時，下單必須回錯誤，不可默默改歸登記者。
- 舊訂單不回溯；班別只能停用，不能刪除；設定全店共用。
- UI 文案用繁體中文；程式註解沿用現有風格。
- **不要執行 `npm run db:reset`**：會清掉使用者的本地資料。套用 migration 用 `npx supabase migration up --local`。
- 不要對正式環境執行 migration 或部署。
- 每個 commit 訊息結尾加上 `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`。
- 分支：`feat/shared-shift-split`。

## File Structure

| 檔案 | 責任 |
|---|---|
| `lib/domain/shift-rules.ts`（新） | 均分、在班判定、班別與設定的型別及預設值 |
| `lib/domain/pos-rules.ts` | `detectShiftConflicts` 改用人數上限 |
| `supabase/migrations/202612310001_shared_shift_split.sql`（新） | 三張表、資料搬移、下單函式 |
| `lib/backend/schedule-config.ts`（新） | 讀取班別與排班設定 |
| `lib/backend/order-sellers.ts`（新） | 將 `order_sellers` 查詢結果轉成銷售人員陣列 |
| `lib/backend/on-duty.ts` | 查在班人員、決定訂單歸屬 |
| `app/api/shift-types/route.ts`、`app/api/schedule-settings/route.ts`（新） | 設定 API |
| `components/shared/StaffPicker.tsx`（新） | 多人選擇器，排班、補單、改單共用 |
| `components/manager/ShiftTypeSettings.tsx`（新） | 班別設定頁 |
| `tests/domain/shift-rules.test.ts`、`tests/e2e/shared-shift.e2e.ts`（新） | 測試 |

---

### Task 1: 均分、在班判定與衝突規則

**Files:**
- Create: `lib/domain/shift-rules.ts`
- Modify: `lib/domain/pos-rules.ts:337-405`
- Modify: `app/api/shifts/publish/route.ts:49-59`
- Test: `tests/domain/shift-rules.test.ts`, `tests/domain/pos-rules.test.ts`

**Interfaces:**
- Produces:
  - `type ShiftTypeOption = { code: string; name: string; startsAt: string; endsAt: string; isRequired: boolean; isActive: boolean; sortOrder: number }`
  - `type ScheduleSettings = { splitEnabled: boolean; maxConcurrentStaff: number }`
  - `defaultShiftTypes: ShiftTypeOption[]`, `defaultScheduleSettings: ScheduleSettings`
  - `splitAmount(amount: number, count: number): number[]`
  - `coversMinute(startsAt: string, endsAt: string, minute: number): boolean`
  - `pickOnDuty<T extends { staffId: string; startsAt: string; endsAt: string }>(shifts: T[], minute: number): T[]`
  - `detectShiftConflicts(shifts: ShiftInput[], maxConcurrentStaff: number): ShiftConflict[]`

- [ ] **Step 1: 寫失敗的測試**

建立 `tests/domain/shift-rules.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import { coversMinute, pickOnDuty, splitAmount } from "@/lib/domain/shift-rules";

const at = (hours: number, minutes = 0) => hours * 60 + minutes;

describe("splitAmount", () => {
  it.each([
    [100, 1, [100]],
    [100, 2, [50, 50]],
    [100, 3, [33.34, 33.33, 33.33]],
    [320, 3, [106.68, 106.66, 106.66]],
    [100, 4, [25, 25, 25, 25]],
    [0, 3, [0, 0, 0]]
  ])("%s 由 %s 人均分", (amount, count, expected) => {
    expect(splitAmount(amount, count)).toEqual(expected);
  });

  it("各份合計必等於原金額", () => {
    for (const amount of [1, 99.99, 1234.56, 980]) {
      for (const count of [1, 2, 3, 4, 7]) {
        const cents = splitAmount(amount, count).reduce(
          (total, share) => total + Math.round(share * 100),
          0
        );
        expect(cents).toBe(Math.round(amount * 100));
      }
    }
  });
});

describe("coversMinute", () => {
  it("含開始、不含結束", () => {
    expect(coversMinute("10:30", "14:30", at(10, 30))).toBe(true);
    expect(coversMinute("10:30:00", "14:30:00", at(14, 29))).toBe(true);
    expect(coversMinute("10:30", "14:30", at(14, 30))).toBe(false);
  });
});

describe("pickOnDuty", () => {
  const shifts = [
    { staffId: "evening", startsAt: "14:30", endsAt: "22:30" },
    { staffId: "midday", startsAt: "10:30", endsAt: "16:30" },
    { staffId: "morning", startsAt: "10:30", endsAt: "14:30" }
  ];
  const idsAt = (minute: number) => pickOnDuty(shifts, minute).map((shift) => shift.staffId);

  it("跨班別依時間判定,依開始時間與人員排序", () => {
    expect(idsAt(at(12))).toEqual(["midday", "morning"]);
    expect(idsAt(at(14, 30))).toEqual(["midday", "evening"]);
    expect(idsAt(at(18))).toEqual(["evening"]);
    expect(idsAt(at(9))).toEqual([]);
  });

  it("同一人有重疊班次時只算一次", () => {
    const duplicated = [...shifts, { staffId: "midday", startsAt: "10:00", endsAt: "13:00" }];
    expect(pickOnDuty(duplicated, at(12)).map((shift) => shift.staffId)).toEqual([
      "midday",
      "morning"
    ]);
  });
});
```

在 `tests/domain/pos-rules.test.ts`，將既有的 `detectShiftConflicts([...])` 呼叫（同一員工重疊的測試）加上第二個參數 `3`，並把整個 `it("allows two staff on the same slot (shared shift) but flags a third", ...)` 換成：

```ts
  describe("同時段人數上限", () => {
    const shift = (id: string, startsAt: string, endsAt: string, counterId = "counter-a") => ({
      id: `shift-${id}`,
      staffId: `staff-${id}`,
      counterId,
      date: "2026-07-05",
      startsAt,
      endsAt
    });

    it("剛好等於上限時允許", () => {
      const shifts = [
        shift("1", "10:30", "14:30"),
        shift("2", "10:30", "16:30"),
        shift("3", "10:30", "14:30")
      ];
      expect(detectShiftConflicts(shifts, 3)).toEqual([]);
    });

    it("跨班別合計超過上限時回報", () => {
      const shifts = [
        shift("1", "10:30", "16:30"),
        shift("2", "14:30", "22:30"),
        shift("3", "14:30", "22:30")
      ];
      expect(detectShiftConflicts(shifts, 3)).toEqual([]);
      expect(detectShiftConflicts(shifts, 2)).toEqual([
        {
          type: "counter_over_capacity",
          shiftIds: ["shift-1", "shift-2", "shift-3"],
          message: "同一櫃位在 2026-07-05 14:30 有 3 人在班,超過上限 2 人"
        }
      ]);
    });

    it("交班相接與不同櫃位不合併計算", () => {
      const shifts = [
        shift("1", "10:30", "14:30"),
        shift("2", "14:30", "22:30"),
        shift("3", "10:30", "22:30", "counter-b")
      ];
      expect(detectShiftConflicts(shifts, 1)).toEqual([]);
    });
  });
```

- [ ] **Step 2: 確認測試失敗**

Run: `npx vitest run tests/domain/shift-rules.test.ts tests/domain/pos-rules.test.ts`
Expected: FAIL，找不到 `@/lib/domain/shift-rules`，且上限測試不符。

- [ ] **Step 3: 實作**

建立 `lib/domain/shift-rules.ts`：

```ts
import { timeToMinutes } from "@/lib/backend/query-helpers";

export type ShiftTypeOption = {
  code: string;
  name: string;
  startsAt: string;
  endsAt: string;
  // 沒排人時是否計入「未排」提醒
  isRequired: boolean;
  isActive: boolean;
  sortOrder: number;
};

export type ScheduleSettings = {
  splitEnabled: boolean;
  // 同一櫃位同一時刻的在班上限;只限制排班,不限制業績均分
  maxConcurrentStaff: number;
};

export const defaultShiftTypes: ShiftTypeOption[] = [
  { code: "morning", name: "早班", startsAt: "10:30", endsAt: "14:30", isRequired: true, isActive: true, sortOrder: 10 },
  { code: "midday", name: "中班", startsAt: "10:30", endsAt: "16:30", isRequired: false, isActive: true, sortOrder: 20 },
  { code: "evening", name: "晚班", startsAt: "14:30", endsAt: "22:30", isRequired: true, isActive: true, sortOrder: 30 }
];

export const defaultScheduleSettings: ScheduleSettings = {
  splitEnabled: true,
  maxConcurrentStaff: 3
};

// 以「分」為單位均分,尾數歸第一位,各份合計必等於原金額。
export function splitAmount(amount: number, count: number): number[] {
  const cents = Math.round(amount * 100);
  const base = Math.floor(cents / count);

  return Array.from({ length: count }, (_, index) =>
    (index === 0 ? cents - base * (count - 1) : base) / 100
  );
}

// 含開始、不含結束:交班整點算下一班。
export function coversMinute(startsAt: string, endsAt: string, minute: number): boolean {
  const start = timeToMinutes(startsAt);
  const end = timeToMinutes(endsAt);

  if (end >= start) return minute >= start && minute < end;

  return minute >= start || minute < end;
}

// 指定時刻的在班人員,不分班別、同一人只算一次;排序固定,尾數歸屬才穩定。
export function pickOnDuty<T extends { staffId: string; startsAt: string; endsAt: string }>(
  shifts: T[],
  minute: number
): T[] {
  const byStaff = new Map<string, T>();
  const sorted = [...shifts].sort(
    (left, right) =>
      timeToMinutes(left.startsAt) - timeToMinutes(right.startsAt) ||
      left.staffId.localeCompare(right.staffId)
  );

  for (const shift of sorted) {
    if (!coversMinute(shift.startsAt, shift.endsAt, minute)) continue;
    if (!byStaff.has(shift.staffId)) byStaff.set(shift.staffId, shift);
  }

  return Array.from(byStaff.values());
}
```

在 `lib/domain/pos-rules.ts` 頂部加入：

```ts
import { pickOnDuty } from "@/lib/domain/shift-rules";
```

從 `ShiftInput` 移除 `shiftCode?: string;`，並將 `ShiftConflict` 與 `detectShiftConflicts` 換成：

```ts
export type ShiftConflict = {
  type: "staff_overlap" | "counter_over_capacity";
  shiftIds: string[];
  message: string;
};

export function detectShiftConflicts(
  shifts: ShiftInput[],
  maxConcurrentStaff: number
): ShiftConflict[] {
  const conflicts: ShiftConflict[] = [];
  const counterDays = new Map<string, ShiftInput[]>();

  for (const shift of shifts) {
    const key = `${shift.counterId}|${shift.date}`;
    const list = counterDays.get(key) ?? [];
    list.push(shift);
    counterDays.set(key, list);
  }

  // 在班人數只會在有人上班的時刻增加,檢查每個開始時間就足夠。
  for (const list of counterDays.values()) {
    const starts = new Map(
      list.map((shift) => [timeToMinutes(shift.startsAt), shift.startsAt.slice(0, 5)])
    );

    for (const [minute, label] of [...starts].sort(([left], [right]) => left - right)) {
      const onDuty = pickOnDuty(list, minute);

      if (onDuty.length > maxConcurrentStaff) {
        conflicts.push({
          type: "counter_over_capacity",
          shiftIds: onDuty.map((shift) => shift.id),
          message: `同一櫃位在 ${list[0].date} ${label} 有 ${onDuty.length} 人在班,超過上限 ${maxConcurrentStaff} 人`
        });
      }
    }
  }

  for (let index = 0; index < shifts.length; index += 1) {
    for (let compareIndex = index + 1; compareIndex < shifts.length; compareIndex += 1) {
      const first = shifts[index];
      const second = shifts[compareIndex];

      if (
        first.staffId === second.staffId &&
        first.date === second.date &&
        timeRangesOverlap(first.startsAt, first.endsAt, second.startsAt, second.endsAt)
      ) {
        conflicts.push({
          type: "staff_overlap",
          shiftIds: [first.id, second.id],
          message: `同一員工在 ${first.date} 有重疊班次`
        });
      }
    }
  }

  return conflicts;
}
```

在 `app/api/shifts/publish/route.ts`，先用預設上限接上（Task 4 會改讀設定）：

```ts
import { defaultScheduleSettings } from "@/lib/domain/shift-rules";
```

移除傳入物件中的 `shiftCode: shift.shift_code as string,`，並將呼叫結尾改為：

```ts
      endsAt: shift.ends_at as string
    })),
    defaultScheduleSettings.maxConcurrentStaff
  );
```

- [ ] **Step 4: 確認通過**

Run: `npm test && npx tsc --noEmit`
Expected: 全部 PASS，且沒有型別錯誤。

- [ ] **Step 5: Commit**

```bash
git add lib/domain app/api/shifts/publish tests/domain
git commit -m "feat: add revenue split and concurrent staff rules" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 2: 資料庫 migration 與 seed

**Files:**
- Create: `supabase/migrations/202612310001_shared_shift_split.sql`
- Modify: `supabase/seed.sql:96-103`

**Interfaces:**
- Produces: 資料表 `shift_types`、`schedule_settings`（固定 `id = 1`）、`order_sellers(order_id, seller_id, position)`；`create_pos_order` 與 `update_pos_order` 新增選填參數 `p_seller_ids uuid[]`。

- [ ] **Step 1: 寫 migration**

```sql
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
```

- [ ] **Step 2: 修正 seed**

`supabase/seed.sql` 班表 insert 的衝突處理改為：

```sql
on conflict (counter_id, shift_date, shift_code, staff_id) do update set
  starts_at = excluded.starts_at,
  ends_at = excluded.ends_at,
  published = excluded.published;
```

- [ ] **Step 3: 套用並驗證**

Run:

```bash
npx supabase migration up --local
q() { docker exec -i supabase_db_sweet-pos psql -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }
q -Atc "select (select count(*) from orders) = (select count(*) from order_sellers where position = 1),
  (select count(*) from orders where seller2_id is not null) = (select count(*) from order_sellers where position = 2)"
q -Atc "select code, starts_at, ends_at, is_required from shift_types order by sort_order"
(echo "begin;"; sed -n '/^insert into public.shifts/,/;$/p' supabase/seed.sql; echo "rollback;") | q
```

Expected: `t|t`；三個班別的時間為 10:30-14:30、10:30-16:30、14:30-22:30；seed 語句顯示 `INSERT 0 2` 後 `ROLLBACK`。

- [ ] **Step 4: 驗證新舊呼叫方式與去重（全部 rollback）**

```bash
q <<'SQL'
begin;
create temp table t as select
  '00000000-0000-4000-8000-000000000401'::uuid c, '00000000-0000-4000-8000-000000000001'::uuid a,
  '00000000-0000-4000-8000-000000000002'::uuid b, '00000000-0000-4000-8000-000000000003'::uuid d,
  '[{"productId":"00000000-0000-4000-8000-000000000103","quantity":1}]'::jsonb items;
create temp table legacy as select create_pos_order(p_counter_id => c, p_seller_id => a, p_cashier_id => a,
  p_discount_id => null, p_payment_method => 'cash', p_items => items, p_seller2_id => b) id from t;
create temp table multi as select create_pos_order(p_counter_id => c, p_seller_id => d, p_cashier_id => a,
  p_discount_id => null, p_payment_method => 'cash', p_items => items, p_seller_ids => array[d, a, d, b]) id from t;
select 'legacy' k, position, right(seller_id::text, 1) who from order_sellers where order_id = (select id from legacy)
union all
select 'multi', position, right(seller_id::text, 1) from order_sellers where order_id = (select id from multi)
order by 1, 2;
rollback;
SQL
```

Expected: `legacy` 依序為 1、2；`multi` 依序為 3、1、2。

- [ ] **Step 5: Commit**

```bash
git add supabase
git commit -m "feat: add shift types, schedule settings and order sellers tables" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 3: 班別與排班設定 API

**Files:**
- Create: `lib/backend/schedule-config.ts`, `app/api/shift-types/route.ts`, `app/api/schedule-settings/route.ts`, `tests/e2e/shared-shift.e2e.ts`
- Modify: `lib/backend/api-types.ts`, `lib/domain/audit-diff.ts:12-65`, `components/manager/AuditLogView.tsx:27-37`

**Interfaces:**
- Consumes: Task 1 的型別與預設值；Task 2 的資料表。
- Produces:
  - `fetchShiftTypes(supabase): Promise<ShiftTypeOption[]>`、`fetchScheduleSettings(supabase): Promise<ScheduleSettings>`，失敗時 throw。
  - `GET /api/shift-types` → `{ shiftTypes, source }`；`POST` → `{ code }`；`PATCH`（需 `code`）→ `{ code }`
  - `GET /api/schedule-settings` → `{ settings, source }`；`PATCH` 接收完整 `ScheduleSettings`

- [ ] **Step 1: 寫失敗的 e2e**

先在背景啟動 `npm run dev`，後續 e2e 都需要它。建立 `tests/e2e/shared-shift.e2e.ts`：

```ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiClient,
  ensureServer,
  loginCookie,
  taipeiToday,
  MANAGER_EMAIL,
  PASSWORD,
  SEED,
  STAFF_A_EMAIL,
  type Api
} from "./helpers";

// 班別與排班設定是全店共用,測試結束時還原設定、停用測試班別。
/* eslint-disable @typescript-eslint/no-explicit-any */

const COUNTER_PREFIX = "E2E共班櫃";
const MANAGER_ID = "00000000-0000-4000-8000-000000000004";

let manager: Api;
let staff: Api;
let counterId = "";
let originalSettings: any;
let customCode = "";

beforeAll(async () => {
  await ensureServer();
  manager = apiClient(await loginCookie(MANAGER_EMAIL, PASSWORD));
  staff = apiClient(await loginCookie(STAFF_A_EMAIL, PASSWORD));

  const counters = await manager.get("/api/counters");
  for (const counter of (counters.data as any).counters as any[]) {
    if (String(counter.name).startsWith(COUNTER_PREFIX)) {
      await manager.del("/api/counters", { id: counter.id, force: true });
    }
  }

  const settings = await manager.get("/api/schedule-settings");
  expect(settings.ok).toBe(true);
  originalSettings = (settings.data as any).settings;
  await manager.patch("/api/schedule-settings", { splitEnabled: true, maxConcurrentStaff: 3 });

  const created = await manager.post("/api/counters", {
    name: `${COUNTER_PREFIX}-${Date.now()}`,
    isActive: true
  });
  expect(created.ok).toBe(true);
  counterId = (created.data as any).counterId;
});

afterAll(async () => {
  if (originalSettings) await manager.patch("/api/schedule-settings", originalSettings);
  if (counterId) await manager.del("/api/counters", { id: counterId, force: true });
  if (customCode) {
    await manager.patch("/api/shift-types", {
      code: customCode,
      name: "E2E班別",
      startsAt: "09:00",
      endsAt: "12:00",
      isActive: false
    });
  }
});

describe("班別與排班設定", () => {
  it("內建中班存在", async () => {
    const result = await staff.get("/api/shift-types");
    expect((result.data as any).shiftTypes.some((type: any) => type.code === "midday")).toBe(true);
  });

  it("店長可新增、修改班別;員工不可", async () => {
    const created = await manager.post("/api/shift-types", {
      name: "E2E班別",
      startsAt: "09:00",
      endsAt: "12:00"
    });
    expect(created.ok).toBe(true);
    customCode = (created.data as any).code;

    const updated = await manager.patch("/api/shift-types", {
      code: customCode,
      name: "E2E班別",
      startsAt: "09:00",
      endsAt: "13:00",
      isRequired: false,
      isActive: true
    });
    expect(updated.ok).toBe(true);

    const list = (await manager.get("/api/shift-types")).data as any;
    expect(list.shiftTypes.find((type: any) => type.code === customCode)).toMatchObject({
      endsAt: "13:00",
      isRequired: false,
      isActive: true
    });

    const body = { name: "x", startsAt: "09:00", endsAt: "12:00" };
    expect((await staff.post("/api/shift-types", body)).ok).toBe(false);
    expect((await manager.post("/api/shift-types", { ...body, endsAt: "09:00" })).ok).toBe(false);
  });

  it("人數上限須為 1 以上整數;員工不可修改", async () => {
    for (const maxConcurrentStaff of [0, 1.5, -1]) {
      const result = await manager.patch("/api/schedule-settings", {
        splitEnabled: true,
        maxConcurrentStaff
      });
      expect(result.ok).toBe(false);
    }
    const denied = await staff.patch("/api/schedule-settings", {
      splitEnabled: false,
      maxConcurrentStaff: 3
    });
    expect(denied.ok).toBe(false);
  });
});
```

第一個測試只確認中班存在，不驗證時間：本地設定可能已被改過，初始時間已在 Task 2 驗證。

- [ ] **Step 2: 確認失敗**

Run: `npx vitest run --config vitest.e2e.config.ts tests/e2e/shared-shift.e2e.ts`
Expected: FAIL，`/api/schedule-settings` 不存在。

- [ ] **Step 3: 實作**

`lib/backend/api-types.ts` 新增：

```ts
export type UpsertShiftTypeInput = {
  code?: string;
  name: string;
  startsAt: string;
  endsAt: string;
  isRequired?: boolean;
  isActive?: boolean;
  sortOrder?: number;
};
```

建立 `lib/backend/schedule-config.ts`：

```ts
import type { createSupabaseAdminClient } from "@/lib/db/server";
import type { ScheduleSettings, ShiftTypeOption } from "@/lib/domain/shift-rules";

type Client = ReturnType<typeof createSupabaseAdminClient>;

export async function fetchShiftTypes(supabase: Client): Promise<ShiftTypeOption[]> {
  const { data, error } = await supabase
    .from("shift_types")
    .select("code, name, starts_at, ends_at, is_required, is_active, sort_order")
    .order("sort_order")
    .order("created_at");

  if (error) throw new Error(`無法讀取班別:${error.message}`);

  return (data ?? []).map((row) => ({
    code: String(row.code),
    name: String(row.name),
    startsAt: String(row.starts_at).slice(0, 5),
    endsAt: String(row.ends_at).slice(0, 5),
    isRequired: Boolean(row.is_required),
    isActive: Boolean(row.is_active),
    sortOrder: Number(row.sort_order)
  }));
}

export async function fetchScheduleSettings(supabase: Client): Promise<ScheduleSettings> {
  const { data, error } = await supabase
    .from("schedule_settings")
    .select("split_enabled, max_concurrent_staff")
    .eq("id", 1)
    .single();

  if (error) throw new Error(`無法讀取排班設定:${error.message}`);

  return {
    splitEnabled: Boolean(data.split_enabled),
    maxConcurrentStaff: Number(data.max_concurrent_staff)
  };
}
```

建立 `app/api/shift-types/route.ts`：

```ts
import { NextResponse } from "next/server";
import type { UpsertShiftTypeInput } from "@/lib/backend/api-types";
import { requireRole } from "@/lib/auth/guards";
import { writeAuditLog } from "@/lib/backend/audit";
import { fetchShiftTypes } from "@/lib/backend/schedule-config";
import { createSupabaseAdminClient, hasSupabaseAdminEnv } from "@/lib/db/server";
import { defaultShiftTypes } from "@/lib/domain/shift-rules";

const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

// 所有登入者可讀;新增 / 修改限店長。班別只能停用,不提供刪除。
export async function GET() {
  const guard = await requireRole();
  if (guard.failure) return guard.failure;

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: { shiftTypes: defaultShiftTypes, source: "demo" }
    });
  }

  try {
    const shiftTypes = await fetchShiftTypes(createSupabaseAdminClient());
    return NextResponse.json({ ok: true, data: { shiftTypes, source: "supabase" } });
  } catch (error) {
    return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const guard = await requireRole("manager");
  if (guard.failure) return guard.failure;

  const input = (await request.json()) as UpsertShiftTypeInput;
  const validation = validateInput(input);
  if (!validation.ok) return NextResponse.json(validation, { status: 400 });

  const code = `custom_${crypto.randomUUID().replaceAll("-", "")}`;

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({ ok: true, data: { code, source: "demo" } });
  }

  const supabase = createSupabaseAdminClient();
  const { data: last } = await supabase
    .from("shift_types")
    .select("sort_order")
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const { error } = await supabase.from("shift_types").insert({
    code,
    name: input.name.trim(),
    starts_at: input.startsAt,
    ends_at: input.endsAt,
    is_required: input.isRequired ?? false,
    is_active: input.isActive ?? true,
    sort_order: input.sortOrder ?? Number(last?.sort_order ?? 0) + 10
  });

  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });

  await writeAuditLog(supabase, {
    actor: guard.profile ?? null,
    action: "create",
    entity: "shift_types",
    entityId: code,
    entityLabel: input.name.trim(),
    after: await fetchSnapshot(supabase, code)
  });

  return NextResponse.json({ ok: true, data: { code, source: "supabase" } });
}

export async function PATCH(request: Request) {
  const guard = await requireRole("manager");
  if (guard.failure) return guard.failure;

  const input = (await request.json()) as UpsertShiftTypeInput;
  if (!input.code) {
    return NextResponse.json({ ok: false, error: "缺少班別編號" }, { status: 400 });
  }
  const validation = validateInput(input);
  if (!validation.ok) return NextResponse.json(validation, { status: 400 });

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({ ok: true, data: { code: input.code, source: "demo" } });
  }

  const supabase = createSupabaseAdminClient();
  const before = await fetchSnapshot(supabase, input.code);

  if (!before) {
    return NextResponse.json({ ok: false, error: "找不到班別" }, { status: 404 });
  }

  // 只改預設時間,已排的班次各自存有時間,不受影響。
  const { error } = await supabase
    .from("shift_types")
    .update({
      name: input.name.trim(),
      starts_at: input.startsAt,
      ends_at: input.endsAt,
      is_required: input.isRequired ?? before.is_required,
      is_active: input.isActive ?? before.is_active,
      sort_order: input.sortOrder ?? before.sort_order,
      updated_at: new Date().toISOString()
    })
    .eq("code", input.code);

  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });

  await writeAuditLog(supabase, {
    actor: guard.profile ?? null,
    action: "update",
    entity: "shift_types",
    entityId: input.code,
    entityLabel: String(before.name),
    before,
    after: await fetchSnapshot(supabase, input.code)
  });

  return NextResponse.json({ ok: true, data: { code: input.code, source: "supabase" } });
}

function validateInput(input: UpsertShiftTypeInput) {
  if (!input.name?.trim()) return { ok: false as const, error: "班別名稱不可空白" };
  if (input.name.trim().length > 20) {
    return { ok: false as const, error: "班別名稱不可超過 20 個字" };
  }
  if (!timePattern.test(input.startsAt ?? "") || !timePattern.test(input.endsAt ?? "")) {
    return { ok: false as const, error: "時間格式必須是 HH:MM" };
  }
  if (input.startsAt === input.endsAt) {
    return { ok: false as const, error: "上下班時間不能相同" };
  }
  if (input.sortOrder != null && !Number.isInteger(input.sortOrder)) {
    return { ok: false as const, error: "排序必須是整數" };
  }
  return { ok: true as const };
}

async function fetchSnapshot(supabase: ReturnType<typeof createSupabaseAdminClient>, code: string) {
  const { data } = await supabase
    .from("shift_types")
    .select("code, name, starts_at, ends_at, is_required, is_active, sort_order")
    .eq("code", code)
    .maybeSingle();

  return data ?? null;
}
```

建立 `app/api/schedule-settings/route.ts`：

```ts
import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/guards";
import { writeAuditLog } from "@/lib/backend/audit";
import { fetchScheduleSettings } from "@/lib/backend/schedule-config";
import { createSupabaseAdminClient, hasSupabaseAdminEnv } from "@/lib/db/server";
import { defaultScheduleSettings, type ScheduleSettings } from "@/lib/domain/shift-rules";

export async function GET() {
  const guard = await requireRole("manager");
  if (guard.failure) return guard.failure;

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: { settings: defaultScheduleSettings, source: "demo" }
    });
  }

  try {
    const settings = await fetchScheduleSettings(createSupabaseAdminClient());
    return NextResponse.json({ ok: true, data: { settings, source: "supabase" } });
  } catch (error) {
    return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const guard = await requireRole("manager");
  if (guard.failure) return guard.failure;

  const input = (await request.json()) as ScheduleSettings;

  if (typeof input.splitEnabled !== "boolean") {
    return NextResponse.json({ ok: false, error: "缺少共班均分設定" }, { status: 400 });
  }
  if (!Number.isInteger(input.maxConcurrentStaff) || input.maxConcurrentStaff < 1) {
    return NextResponse.json({ ok: false, error: "人數上限必須是 1 以上的整數" }, { status: 400 });
  }

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({ ok: true, data: { settings: input, source: "demo" } });
  }

  const supabase = createSupabaseAdminClient();

  try {
    const before = await fetchScheduleSettings(supabase);
    const { error } = await supabase
      .from("schedule_settings")
      .update({
        split_enabled: input.splitEnabled,
        max_concurrent_staff: input.maxConcurrentStaff,
        updated_at: new Date().toISOString()
      })
      .eq("id", 1);

    if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });

    const settings = await fetchScheduleSettings(supabase);
    await writeAuditLog(supabase, {
      actor: guard.profile ?? null,
      action: "update",
      entity: "schedule_settings",
      entityId: "1",
      entityLabel: "排班設定",
      before,
      after: settings
    });

    return NextResponse.json({ ok: true, data: { settings, source: "supabase" } });
  } catch (error) {
    return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
  }
}
```

`lib/domain/audit-diff.ts`：`ENTITY_LABELS` 加入

```ts
  shift_types: "班別",
  schedule_settings: "排班設定",
```

`FIELD_LABELS` 加入

```ts
  // shift_types / schedule_settings
  starts_at: "開始時間",
  ends_at: "結束時間",
  is_required: "必排",
  splitEnabled: "共班均分",
  maxConcurrentStaff: "同時段人數上限",
```

`components/manager/AuditLogView.tsx` 的 `ENTITY_OPTIONS` 加入 `"shift_types"`、`"schedule_settings"`。

- [ ] **Step 4: 確認通過**

Run: `npx vitest run --config vitest.e2e.config.ts tests/e2e/shared-shift.e2e.ts && npm test && npx tsc --noEmit`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add app/api lib components/manager/AuditLogView.tsx tests/e2e
git commit -m "feat: add shift type and schedule settings APIs" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 4: 排班 API 支援自訂班別與人數上限

**Files:**
- Modify: `app/api/shifts/route.ts`, `app/api/shifts/publish/route.ts`, `app/api/shifts/apply-previous/route.ts`, `lib/backend/api-types.ts:92-104`
- Test: `tests/e2e/shared-shift.e2e.ts`

**Interfaces:**
- Consumes: `fetchScheduleSettings`、`fetchShiftTypes`、`detectShiftConflicts(shifts, max)`。
- Produces: `type ShiftCode = string`；`POST /api/shifts` 發布衝突時回 400 與 `{ ok: false, error, conflicts }`；`apply-previous` 回傳 `skippedCount: number`。

- [ ] **Step 1: 寫失敗的 e2e**

加到 `tests/e2e/shared-shift.e2e.ts` 結尾：

```ts
function saveShift(shiftCode: string, staffIds: string[], extra: Record<string, unknown> = {}) {
  return manager.post("/api/shifts", {
    counterId,
    staffIds,
    shiftDate: taipeiToday(),
    shiftCode,
    startsAt: "00:00",
    endsAt: "23:59",
    published: true,
    ...extra
  });
}

function setSettings(splitEnabled: boolean, maxConcurrentStaff: number) {
  return manager.patch("/api/schedule-settings", { splitEnabled, maxConcurrentStaff });
}

async function onDutyIds(): Promise<string[]> {
  const result = await staff.get(`/api/shifts/on-duty?counterId=${counterId}`);
  expect(result.ok).toBe(true);
  return ((result.data as any).sellers as any[]).map((seller) => seller.id).sort();
}

describe("排班人數上限", () => {
  it("跨班別合計 3 人可發布,第 4 人被擋且不影響原班表", async () => {
    expect((await saveShift("morning", [SEED.staffA, SEED.staffB])).ok).toBe(true);
    expect((await saveShift("midday", [SEED.staffC])).ok).toBe(true);

    const blocked = await saveShift("evening", [MANAGER_ID]);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("超過上限 3 人");

    // 覆寫既有班段被擋時,原班段必須保留
    expect((await saveShift("midday", [SEED.staffC, MANAGER_ID])).ok).toBe(false);
    const shifts = await manager.get(
      `/api/shifts?counterId=${counterId}&month=${taipeiToday().slice(0, 7)}`
    );
    const midday = ((shifts.data as any).shifts as any[]).filter(
      (shift) => shift.shiftCode === "midday"
    );
    expect(midday.map((shift) => shift.staffId)).toEqual([SEED.staffC]);
    expect(midday[0].shiftLabel).toBeTruthy();
  });

  it("超過上限的班可存草稿,但不可發布整月", async () => {
    expect((await saveShift("evening", [MANAGER_ID], { published: false })).ok).toBe(true);
    const published = await manager.post("/api/shifts/publish", {
      month: taipeiToday().slice(0, 7),
      counterId
    });
    expect(published.ok).toBe(false);
    expect((await saveShift("evening", [])).ok).toBe(true);
  });

  it("同一人班次重疊時不可發布", async () => {
    const result = await saveShift("evening", [SEED.staffA]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("重疊班次");
  });

  it("不存在的班別回可讀錯誤", async () => {
    const result = await saveShift("nope", [SEED.staffA]);
    expect(result.error).toBe("找不到班別，請重新整理後再試");
  });
});
```

- [ ] **Step 2: 確認失敗**

Run: `npx vitest run --config vitest.e2e.config.ts tests/e2e/shared-shift.e2e.ts`
Expected: 「排班人數上限」的測試 FAIL。

- [ ] **Step 3: 實作**

`lib/backend/api-types.ts`：

```ts
// 班別由 shift_types 表設定,值為該表的 code。
export type ShiftCode = string;
```

並將 `staffIds` 的註解改為 `// 共班:同班段可排多人(空陣列 = 清空該班段);staffId 為舊格式相容`。

`app/api/shifts/route.ts`：
- 刪除 `shiftLabels`，`import type` 移除 `ShiftCode`。
- 新增 import：

```ts
import { fetchScheduleSettings } from "@/lib/backend/schedule-config";
import { detectShiftConflicts } from "@/lib/domain/pos-rules";
```

- GET 的 select 結尾改為 `counters(name), profiles(display_name), shift_types(name)`，並將兩個班別欄位改為：

```ts
        shiftCode: shift.shift_code,
        shiftLabel: relationName(shift.shift_types),
```

- POST 刪除 `if (staffIds.length > 2) {...}`，在原位置（刪除舊班段**之前**）加入：

```ts
  const { data: shiftType, error: shiftTypeError } = await supabase
    .from("shift_types")
    .select("code")
    .eq("code", input.shiftCode)
    .maybeSingle();

  if (shiftTypeError) {
    return NextResponse.json({ ok: false, error: shiftTypeError.message }, { status: 500 });
  }

  if (!shiftType) {
    return NextResponse.json(
      { ok: false, error: "找不到班別，請重新整理後再試" },
      { status: 400 }
    );
  }

  if (input.published && staffIds.length > 0) {
    try {
      const conflicts = await findPublishConflicts(supabase, input, staffIds);

      if (conflicts.length > 0) {
        return NextResponse.json(
          {
            ok: false,
            error: conflicts.map((conflict) => conflict.message).join(";"),
            conflicts
          },
          { status: 400 }
        );
      }
    } catch (error) {
      return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
    }
  }
```

共班註解改為 `// 共班:同班段可排多人。以「刪除該班段全部列、重建每人一列」取代 upsert。`，並在檔案內加入：

```ts
// 將這個班段與當日其他已發布班次(含其他櫃位)一起檢查,只回報與這個班段有關的衝突。
async function findPublishConflicts(
  supabase: ReturnType<typeof createSupabaseAdminClient>,
  input: UpsertShiftInput,
  staffIds: string[]
) {
  const [settings, shiftsResult] = await Promise.all([
    fetchScheduleSettings(supabase),
    supabase
      .from("shifts")
      .select("id, counter_id, staff_id, shift_code, starts_at, ends_at")
      .eq("shift_date", input.shiftDate)
      .eq("published", true)
  ]);

  if (shiftsResult.error) throw new Error(shiftsResult.error.message);

  const others = (shiftsResult.data ?? [])
    .filter(
      (shift) => shift.counter_id !== input.counterId || shift.shift_code !== input.shiftCode
    )
    .map((shift) => ({
      id: shift.id as string,
      staffId: shift.staff_id as string,
      counterId: shift.counter_id as string,
      date: input.shiftDate,
      startsAt: shift.starts_at as string,
      endsAt: shift.ends_at as string
    }));
  const incoming = staffIds.map((staffId) => ({
    id: `new:${staffId}`,
    staffId,
    counterId: input.counterId,
    date: input.shiftDate,
    startsAt: input.startsAt,
    endsAt: input.endsAt
  }));

  return detectShiftConflicts([...others, ...incoming], settings.maxConcurrentStaff).filter(
    (conflict) => conflict.shiftIds.some((id) => id.startsWith("new:"))
  );
}
```

`app/api/shifts/publish/route.ts`：移除 `defaultScheduleSettings` import，改為 `import { fetchScheduleSettings } from "@/lib/backend/schedule-config";`。在檢查 `if (error)` 之後加入：

```ts
  let maxConcurrentStaff: number;

  try {
    ({ maxConcurrentStaff } = await fetchScheduleSettings(supabase));
  } catch (settingsError) {
    return NextResponse.json(
      { ok: false, error: (settingsError as Error).message },
      { status: 500 }
    );
  }
```

`detectShiftConflicts` 的第二個參數改為 `maxConcurrentStaff`。

`app/api/shifts/apply-previous/route.ts`：加入 `import { fetchShiftTypes } from "@/lib/backend/schedule-config";`，並在 `const targetDays` 之前加入：

```ts
  let activeCodes: Set<string>;

  try {
    const shiftTypes = await fetchShiftTypes(supabase);
    activeCodes = new Set(shiftTypes.filter((type) => type.isActive).map((type) => type.code));
  } catch (typesError) {
    return NextResponse.json(
      { ok: false, error: (typesError as Error).message },
      { status: 500 }
    );
  }

  // 已停用的班別不再帶入新月份
  const applicableShifts = (previousShifts ?? []).filter((shift) =>
    activeCodes.has(shift.shift_code as string)
  );
  const skippedCount = (previousShifts ?? []).length - applicableShifts.length;
```

`const rows = (previousShifts ?? [])` 改為 `const rows = applicableShifts`，回傳 data 加入 `skippedCount`。

- [ ] **Step 4: 確認通過**

Run: `npx vitest run --config vitest.e2e.config.ts tests/e2e/shared-shift.e2e.ts && npx tsc --noEmit`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add app/api/shifts lib/backend/api-types.ts tests/e2e
git commit -m "feat: enforce configurable concurrent staff limit when publishing shifts" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 5: 訂單歸屬、報表與薪資

**Files:**
- Create: `lib/backend/order-sellers.ts`
- Modify: `lib/backend/on-duty.ts`, `app/api/shifts/on-duty/route.ts`, `app/api/orders/route.ts`, `app/api/reports/route.ts`, `app/api/payroll/route.ts`, `app/api/counters/records/route.ts`, `app/api/staff/route.ts:223-246`, `lib/backend/api-types.ts:14-30`
- Test: `tests/e2e/shared-shift.e2e.ts`, `tests/e2e/pos-flows.e2e.ts`

**Interfaces:**
- Consumes: `pickOnDuty`、`splitAmount`、`fetchScheduleSettings`、RPC 參數 `p_seller_ids`。
- Produces:
  - `type OrderSeller = { id: string; name: string }`、`mapOrderSellers(value: unknown): OrderSeller[]`、`joinSellerNames(sellers: OrderSeller[]): string`
  - `getOnDutySellers(supabase, counterId, at?): Promise<OrderSeller[]>`（失敗時 throw）
  - `resolveOrderSellers(supabase, counterId, registrar: OrderSeller): Promise<OrderSeller[]>`
  - `GET /api/orders` 每筆含 `sellers: OrderSeller[]` 與 `sellerName`（以「、」連接）；移除 `sellerId`、`seller2Id`、`seller2Name`
  - `POST /api/orders` 回傳 `sellers: string[]`；補單、改單接受 `sellerIds: string[]`
  - `GET /api/shifts/on-duty` → `{ sellers: OrderSeller[], splitEnabled: boolean, source }`
  - `GET /api/counters/records` 訂單只有 `sellerName`（已連接），班次新增 `shiftLabel`

- [ ] **Step 1: 寫失敗的 e2e**

加到 `tests/e2e/shared-shift.e2e.ts` 結尾。此時班表為早班 A、B，中班 C，全日在班：

```ts
async function placeOrder(api: Api, note: string, quantity = 1, extra: Record<string, unknown> = {}) {
  const created = await api.post("/api/orders", {
    counterId,
    discountId: null,
    paymentMethod: "cash",
    note,
    items: [{ productId: SEED.bagCracker, quantity }],
    ...extra
  });
  expect(created.ok).toBe(true);
  return findOrder(manager, note);
}

async function findOrder(api: Api, note: string) {
  const today = taipeiToday();
  const result = await api.get(`/api/orders?from=${today}&to=${today}&counterId=${counterId}`);
  expect(result.ok).toBe(true);
  return ((result.data as any).orders as any[]).find((order) => order.note === note);
}

const sellerIds = (order: any) => (order.sellers as any[]).map((seller) => seller.id).sort();
const threeStaff = [SEED.staffA, SEED.staffB, SEED.staffC].sort();

describe("業績均分", () => {
  it("3 人在班時均分,且報表合計等於訂單金額", async () => {
    expect(await onDutyIds()).toEqual(threeStaff);
    const order = await placeOrder(staff, "three-way");
    expect(sellerIds(order)).toEqual(threeStaff);

    const today = taipeiToday();
    const report = await manager.get(
      `/api/reports?from=${today}&to=${today}&counterId=${counterId}`
    );
    const rows = (report.data as any).daily as any[];
    expect(rows.map((row) => row.receivedAmount).sort()).toEqual([106.66, 106.66, 106.68]);
  });

  it("員工查詢時仍看得到完整銷售人員,報表只計自己的份額", async () => {
    expect(sellerIds(await findOrder(staff, "three-way"))).toEqual(threeStaff);

    const today = taipeiToday();
    const report = await staff.get(
      `/api/reports?from=${today}&to=${today}&counterId=${counterId}`
    );
    expect((report.data as any).summary.receivedAmount).toBeLessThan(107);
  });

  it("登記者不在班:業績歸在班人員,收銀為登記者", async () => {
    const order = await placeOrder(manager, "manager-helps");
    expect(sellerIds(order)).toEqual(threeStaff);
    expect(order.cashierId).toBe(MANAGER_ID);
  });

  it("店長補單與改單可指定 3 人以上,空名單被拒", async () => {
    const order = await placeOrder(manager, "backfill", 1, {
      sellerIds: [...threeStaff, MANAGER_ID],
      createdAt: new Date().toISOString()
    });
    expect(order.sellers).toHaveLength(4);
    expect(order.cashierId).toBe(threeStaff[0]);

    const edit = {
      orderId: order.id,
      action: "update",
      paymentMethod: "cash",
      note: "backfill",
      items: [{ productId: SEED.bagCracker, quantity: 1 }]
    };
    expect((await manager.patch("/api/orders", { ...edit, sellerIds: [] })).ok).toBe(false);
    expect((await manager.patch("/api/orders", { ...edit, sellerIds: [SEED.staffB] })).ok).toBe(true);
    expect(sellerIds(await findOrder(manager, "backfill"))).toEqual([SEED.staffB]);
  });

  it("上限調為 4 後可排第 4 人並均分;調低上限不截斷均分對象", async () => {
    await setSettings(true, 4);
    expect((await saveShift("evening", [MANAGER_ID])).ok).toBe(true);
    await setSettings(true, 2);
    expect(await onDutyIds()).toHaveLength(4);
    expect((await placeOrder(staff, "four-way")).sellers).toHaveLength(4);
    await setSettings(true, 3);
  });

  it("關閉均分時全歸登記者", async () => {
    await setSettings(false, 3);
    expect(sellerIds(await placeOrder(staff, "split-off"))).toEqual([SEED.staffA]);
    await setSettings(true, 3);
  });

  it("薪資與報表的抽成一致", async () => {
    await placeOrder(staff, "large", 100);
    const today = taipeiToday();
    const month = today.slice(0, 7);
    const [report, payroll] = await Promise.all([
      manager.get(`/api/reports?from=${month}-01&to=${today}&counterId=${counterId}`),
      manager.get(`/api/payroll?month=${month}&counterId=${counterId}`)
    ]);

    for (const id of threeStaff) {
      const reportRow = ((report.data as any).monthly as any[]).find((row) => row.sellerId === id);
      const payrollRow = ((payroll.data as any).payroll as any[]).find((row) => row.staffId === id);
      expect(reportRow.commission).toBeGreaterThan(0);
      expect(payrollRow.commission).toBe(reportRow.commission);
    }
  });

  it("無人在班時歸登記者", async () => {
    for (const code of ["morning", "midday", "evening"]) {
      expect((await saveShift(code, [])).ok).toBe(true);
    }
    expect(sellerIds(await placeOrder(staff, "nobody"))).toEqual([SEED.staffA]);
  });
});
```

更新 `tests/e2e/pos-flows.e2e.ts`：
- 在 `beforeAll` 建立櫃位前加入變數與設定，並在 `afterAll` 開頭還原：

```ts
let originalSettings: any;
```
```ts
  originalSettings = ((await manager.get("/api/schedule-settings")).data as any).settings;
  await manager.patch("/api/schedule-settings", { splitEnabled: true, maxConcurrentStaff: 3 });
```
```ts
  if (originalSettings) await manager.patch("/api/schedule-settings", originalSettings);
```

`let originalSettings` 放在 `/* eslint-disable */` 註解之後。
- describe 改名為 `下單:共班均分 / 轉帳 / 組合價 / 手動扣款`，第一個測試改名為 `員工下單由當班兩人均分,收銀=登記者,轉帳可用`，並將歸屬相關的三行斷言換成：

```ts
    expect(order.sellers.map((seller: any) => seller.name).sort()).toEqual(["林小芸", "陳柏宇"].sort());
    expect(order.cashierName).toBe("林小芸");
```

- 補單測試刪除 `expect(backfill.seller2Name).toBe("");`。
- spoof 測試改名為 `員工帶 sellerId 與過去日期會被忽略,照班表歸屬`，歸屬斷言換成：

```ts
    expect(spoof.sellers.map((seller: any) => seller.name).sort()).toEqual(["林小芸", "陳柏宇"].sort());
```

- 報表測試的當日斷言與註解換成：

```ts
    // 今天的訂單都由林小芸與陳柏宇均分
    const today = taipeiToday();
    const todayRows = data.daily.filter((row: any) => row.date === today);
    const staffARow = todayRows.find((row: any) => row.sellerName === "林小芸");
    const staffBRow = todayRows.find((row: any) => row.sellerName === "陳柏宇");
    expect(staffARow.receivedAmount).toBeGreaterThan(0);
    expect(staffARow.receivedAmount).toBe(staffBRow.receivedAmount);
    expect(staffARow.commissionMode).toBeDefined();
```

- [ ] **Step 2: 確認失敗**

Run: `npm run test:e2e`
Expected: 業績均分相關測試 FAIL。

- [ ] **Step 3: 實作共用查詢**

建立 `lib/backend/order-sellers.ts`：

```ts
import { relationDisplayName } from "@/lib/backend/query-helpers";

export type OrderSeller = { id: string; name: string };

// 對應 select:sellers:order_sellers(seller_id, position, profiles(display_name))
export function mapOrderSellers(value: unknown): OrderSeller[] {
  const rows = (value ?? []) as Array<{
    seller_id: string;
    position: number;
    profiles: unknown;
  }>;

  return [...rows]
    .sort((left, right) => left.position - right.position)
    .map((row) => ({ id: row.seller_id, name: relationDisplayName(row.profiles) }));
}

export function joinSellerNames(sellers: OrderSeller[]): string {
  return sellers.map((seller) => seller.name).join("、");
}
```

`lib/backend/on-duty.ts` 整檔換成：

```ts
import type { createSupabaseAdminClient } from "@/lib/db/server";
import type { OrderSeller } from "@/lib/backend/order-sellers";
import { relationDisplayName, taipeiDate, timeToMinutes } from "@/lib/backend/query-helpers";
import { fetchScheduleSettings } from "@/lib/backend/schedule-config";
import { pickOnDuty } from "@/lib/domain/shift-rules";

type Client = ReturnType<typeof createSupabaseAdminClient>;

function taipeiTimeMinutes(at: Date) {
  const time = at.toLocaleTimeString("en-GB", { timeZone: "Asia/Taipei", hour12: false });
  return timeToMinutes(time);
}

// 依台北時間找出此刻在該櫃「已發布班表」的所有在班人員,不分班別。
// 查詢失敗必須 throw:回空陣列會讓業績被默默改歸登記者。
export async function getOnDutySellers(
  supabase: Client,
  counterId: string,
  at: Date = new Date()
): Promise<OrderSeller[]> {
  const { data, error } = await supabase
    .from("shifts")
    .select("staff_id, starts_at, ends_at, profiles(display_name)")
    .eq("counter_id", counterId)
    .eq("shift_date", taipeiDate(at.toISOString()))
    .eq("published", true);

  if (error) throw new Error(`無法讀取班表:${error.message}`);

  const shifts = (data ?? []).map((shift) => ({
    staffId: shift.staff_id as string,
    name: relationDisplayName(shift.profiles),
    startsAt: String(shift.starts_at),
    endsAt: String(shift.ends_at)
  }));

  return pickOnDuty(shifts, taipeiTimeMinutes(at)).map((shift) => ({
    id: shift.staffId,
    name: shift.name
  }));
}

// 訂單歸屬:在班人員均分;無人在班或均分關閉時歸登記者。
export async function resolveOrderSellers(
  supabase: Client,
  counterId: string,
  registrar: OrderSeller
): Promise<OrderSeller[]> {
  const settings = await fetchScheduleSettings(supabase);

  if (!settings.splitEnabled) return [registrar];

  const onDuty = await getOnDutySellers(supabase, counterId);

  return onDuty.length > 0 ? onDuty : [registrar];
}
```

`app/api/shifts/on-duty/route.ts`：加入 `import { fetchScheduleSettings } from "@/lib/backend/schedule-config";`，demo 回傳改為 `{ sellers: [], splitEnabled: true, source: "demo" }`，並將 `const supabase` 之後換成：

```ts
  const supabase = createSupabaseAdminClient();

  try {
    const [sellers, settings] = await Promise.all([
      getOnDutySellers(supabase, counterId),
      fetchScheduleSettings(supabase)
    ]);

    return NextResponse.json({
      ok: true,
      data: { sellers, splitEnabled: settings.splitEnabled, source: "supabase" }
    });
  } catch (error) {
    return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
  }
}
```

- [ ] **Step 4: 實作訂單 API**

`lib/backend/api-types.ts` 的 `CreateOrderInput`，將銷售人員欄位換成：

```ts
  // 銷售人員由後端依當下班表判定;店長補單時可指定
  sellerIds?: string[];
  // 舊格式相容:部署當下還開著的舊頁面仍會送這兩個欄位
  sellerId?: string;
  seller2Id?: string | null;
```

`app/api/orders/route.ts`：

新增 import：

```ts
import { resolveOrderSellers } from "@/lib/backend/on-duty";
import { joinSellerNames, mapOrderSellers } from "@/lib/backend/order-sellers";
```

檔案內新增：

```ts
function requestedSellerIds(input: {
  sellerIds?: string[];
  sellerId?: string;
  seller2Id?: string | null;
}): string[] {
  const ids = input.sellerIds ?? [input.sellerId, input.seller2Id];

  return Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
}
```

GET：
- select 移除 `seller_id, seller2_id,`、`seller:profiles!orders_seller_id_fkey(display_name)`、`seller2:profiles!orders_seller2_id_fkey(display_name)`，加入 `sellers:order_sellers(seller_id, position, profiles(display_name)), mine:order_sellers(seller_id)`。
- 員工篩選換成：

```ts
  if (isStaff && guard.profile) {
    // 篩選只作用在 mine,sellers 仍保留完整名單
    query = query
      .eq("mine.seller_id", guard.profile.id)
      .or(`cashier_id.eq.${guard.profile.id},mine.not.is.null`);
  }
```

- `orders: (orders ?? []).map((order) => ({` 改為函式本體，先算出 `sellers`：

```ts
      orders: (orders ?? []).map((order) => {
        const sellers = mapOrderSellers(order.sellers);

        return {
          id: order.id,
          orderNo: order.order_no,
          createdAt: order.created_at,
          counterId: order.counter_id,
          counterName: relationName(order.counters),
          sellers,
          sellerName: joinSellerNames(sellers),
          cashierId: order.cashier_id,
          cashierName: relationDisplayName(order.cashier),
          discountId: order.discount_id,
          paymentMethod: order.payment_method,
          paymentLabel: resolvePaymentLabel(order.payment_method as string, paymentMethods ?? []),
          salesAmount: Number(order.sales_amount),
          bundleDiscountAmount: Number(order.bundle_discount_amount ?? 0),
          discountAmount: Number(order.discount_amount),
          manualDiscountAmount: Number(order.manual_discount_amount ?? 0),
          note: order.note,
          receivedAmount: Number(order.received_amount),
          status: order.status,
          voidReason: order.void_reason,
          voidedByName: relationDisplayName(order.voider),
          editedByName: relationDisplayName(order.editor),
          hasPreorder: (preordersByOrder.get(order.id as string) ?? []).length > 0,
          preorderItems: preordersByOrder.get(order.id as string) ?? [],
          canVoid:
            order.status === "completed" &&
            (!guard.profile ||
              guard.profile.role === "manager" ||
              ([order.cashier_id, ...sellers.map((seller) => seller.id)].includes(
                guard.profile.id
              ) &&
                taipeiDate(order.created_at as string) === today)),
          canEdit:
            order.status === "completed" && (!guard.profile || guard.profile.role === "manager"),
          items: itemsByOrder.get(order.id as string) ?? []
        };
      }),
```

PATCH：
- 輸入型別加入 `sellerIds?: string[];`。
- update 的銷售檢查換成：

```ts
    const sellerIds = requestedSellerIds(input);

    if (sellerIds.length === 0) {
      return NextResponse.json({ ok: false, error: "缺少銷售人員" }, { status: 400 });
    }
```

- `update_pos_order` 參數改為 `p_seller_id: sellerIds[0]`、`p_seller_ids: sellerIds`，移除 `p_seller2_id`。
- 作廢的 select 改為 `"id, order_no, cashier_id, created_at, status, order_sellers(seller_id)"`，權限檢查改為：

```ts
    const handlerIds = [
      order.cashier_id,
      ...(order.order_sellers ?? []).map((seller: { seller_id: string }) => seller.seller_id)
    ];

    if (!handlerIds.includes(guard.profile.id)) {
```

POST：從 `// 店長補單` 到 seller 判定結束，換成：

```ts
  // 店長補單:可指定銷售人員與訂單時間(業績/抽成照指定內容入帳)
  const backfillSellerIds = isManager ? requestedSellerIds(input) : [];
  const isBackfill = backfillSellerIds.length > 0;

  if (isManager && input.sellerIds && !isBackfill) {
    return NextResponse.json({ ok: false, error: "缺少銷售人員" }, { status: 400 });
  }

  const registrar = {
    id: guard.profile?.id ?? process.env.DEMO_CASHIER_ID ?? defaultCashierId,
    name: guard.profile?.displayName ?? ""
  };
  let sellerIds = backfillSellerIds;
  let sellerNames: string[] = [];

  if (!isBackfill) {
    // 銷售人員不由前端指定:依下單當下的已發布班表,由在班人員均分。
    try {
      const sellers = await resolveOrderSellers(supabase, input.counterId, registrar);
      sellerIds = sellers.map((seller) => seller.id);
      sellerNames = sellers.map((seller) => seller.name);
    } catch (error) {
      return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
    }
  }
```

`create_pos_order` 參數改為：

```ts
    p_seller_id: sellerIds[0],
    p_seller_ids: sellerIds,
    // 收銀記實際登記者;補單沿用第一位銷售
    p_cashier_id: isBackfill ? sellerIds[0] : registrar.id,
```

移除 `p_seller2_id`，成功回傳的 data 加入 `sellers: sellerNames`。

- [ ] **Step 5: 實作報表、薪資、匯出與刪除員工**

`app/api/reports/route.ts`：
- import `mapOrderSellers`（`@/lib/backend/order-sellers`）與 `splitAmount`（`@/lib/domain/shift-rules`），移除未使用的 `relationDisplayName`。
- 訂單 select 換成：

```ts
        "id, created_at, counter_id, discount_id, sales_amount, bundle_discount_amount, discount_amount, manual_discount_amount, received_amount, sellers:order_sellers(seller_id, position, profiles(display_name)), mine:order_sellers(seller_id), counters(name)"
```

- 員工篩選換成：

```ts
    if (isStaff && guard.profile) {
      // 篩選只作用在 mine;sellers 必須保留完整名單,否則均分人數會算錯
      query = query.eq("mine.seller_id", guard.profile.id).not("mine", "is", null);
    }
```

- `sellers: [...]` 與上方註解換成 `// 共班訂單由所有銷售人員均分` 及 `sellers: mapOrderSellers(order.sellers),`。
- `const share = ...` 到三個 share 變數換成：

```ts
    const salesShares = splitAmount(order.salesAmount, order.sellers.length);
    const discountShares = splitAmount(order.discountAmount, order.sellers.length);
    const receivedShares = splitAmount(order.receivedAmount, order.sellers.length);

    for (const [index, seller] of order.sellers.entries()) {
      const salesShare = salesShares[index];
      const discountShare = discountShares[index];
      const receivedShare = receivedShares[index];
```

- 註解「共班已各半」改為「共班已均分」，「自己的那一半」改為「自己的份額」。

`app/api/payroll/route.ts`：
- 訂單 select 換成 `"counter_id, received_amount, created_at, order_sellers(seller_id, position)"`。
- import `roundCurrency`（加到既有 query-helpers import）與 `splitAmount`。
- 訂單迴圈換成：

```ts
  for (const order of ordersResult.data ?? []) {
    // 共班訂單由所有銷售人員均分,與報表使用同一個函式
    const sellerIds = [...(order.order_sellers ?? [])]
      .sort((left, right) => left.position - right.position)
      .map((seller) => seller.seller_id as string);
    const shares = splitAmount(Number(order.received_amount), sellerIds.length);
    const date = taipeiDate(order.created_at);

    for (const [index, sellerId] of sellerIds.entries()) {
      const key = `${date}|${sellerId}`;
      sellerDayReceived.set(
        key,
        roundCurrency((sellerDayReceived.get(key) ?? 0) + shares[index])
      );
      sellerMonthReceived.set(
        sellerId,
        roundCurrency((sellerMonthReceived.get(sellerId) ?? 0) + shares[index])
      );
    }
  }
```

`app/api/counters/records/route.ts`：
- import `joinSellerNames, mapOrderSellers`。
- 訂單 select 的 `seller:...`、`seller2:...` 換成 `sellers:order_sellers(seller_id, position, profiles(display_name))`。
- 輸出改為 `sellerName: joinSellerNames(mapOrderSellers(order.sellers)),` 並移除 `seller2Name`。
- 班次 select 加入 `shift_types(name)`，輸出加入 `shiftLabel: relationName(shift.shift_types),`。

`app/api/staff/route.ts` 刪除員工的引用檢查，加入第四個查詢，避免只掛共班的員工被當成沒有紀錄：

```ts
  const [ordersResult, sharesResult, shiftsResult, movementsResult] = await Promise.all([
    supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .or(`seller_id.eq.${input.id},cashier_id.eq.${input.id}`),
    supabase
      .from("order_sellers")
      .select("order_id", { count: "exact", head: true })
      .eq("seller_id", input.id),
```

`error` 與 `referenceCount` 同樣加入 `sharesResult`：

```ts
  const error =
    ordersResult.error ?? sharesResult.error ?? shiftsResult.error ?? movementsResult.error;
```
```ts
  const referenceCount =
    (ordersResult.count ?? 0) +
    (sharesResult.count ?? 0) +
    (shiftsResult.count ?? 0) +
    (movementsResult.count ?? 0);
```

- [ ] **Step 6: 確認通過**

Run: `npm run test:e2e && npm test && npx tsc --noEmit`
Expected: 全部 PASS。

- [ ] **Step 7: Commit**

```bash
git add app/api lib/backend tests/e2e
git commit -m "feat: split order revenue across all on-duty staff" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 6: 訂單、匯出與 POS 畫面

**Files:**
- Create: `components/shared/StaffPicker.tsx`
- Modify: `components/shared/OrdersExplorer.tsx`, `components/manager/CounterSettings.tsx:141-217`, `components/pos/PosRegister.tsx`, `app/globals.css`

**Interfaces:**
- Consumes: Task 5 的 API 格式。
- Produces: `StaffPicker({ label, options, value, onChange }: { label: string; options: StaffRef[]; value: StaffRef[]; onChange: (next: StaffRef[]) => void })`；`type StaffRef = { id: string; name: string }`

- [ ] **Step 1: 建立 StaffPicker**

```tsx
"use client";

export type StaffRef = { id: string; name: string };

// 可加入任意人數的人員清單;已停用的人員不在 options 內,仍會依 value 顯示。
export function StaffPicker({
  label,
  options,
  value,
  onChange
}: {
  label: string;
  options: StaffRef[];
  value: StaffRef[];
  onChange: (next: StaffRef[]) => void;
}) {
  const available = options.filter((option) => !value.some((staff) => staff.id === option.id));

  return (
    <div className="field staff-picker">
      <span>{label}</span>
      {value.length > 0 ? (
        <ul>
          {value.map((staff) => (
            <li key={staff.id}>
              {staff.name}
              <button
                aria-label={`移除 ${staff.name}`}
                onClick={() => onChange(value.filter((current) => current.id !== staff.id))}
                type="button"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <select
        aria-label={`${label}：加入人員`}
        disabled={available.length === 0}
        value=""
        onChange={(event) => {
          const staff = options.find((option) => option.id === event.target.value);
          if (staff) onChange([...value, staff]);
        }}
      >
        <option value="">＋ 加入人員</option>
        {available.map((staff) => (
          <option key={staff.id} value={staff.id}>
            {staff.name}
          </option>
        ))}
      </select>
    </div>
  );
}
```

`app/globals.css` 在 `.schedule-editor {` 之前加入：

```css
.staff-picker ul {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.staff-picker li {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-left: 12px;
  border-radius: 999px;
  color: var(--accent-strong);
  background: var(--accent-soft);
  font-size: 14px;
  font-weight: 700;
}

.staff-picker li button {
  min-width: 36px;
  min-height: 36px;
  border: 0;
  color: inherit;
  background: transparent;
  font-size: 18px;
  cursor: pointer;
}
```

- [ ] **Step 2: 更新 OrdersExplorer**

- 加入 `import { StaffPicker, type StaffRef } from "@/components/shared/StaffPicker";`。
- `OrderRow`：`sellerId`、`sellerName`、`seller2Id`、`seller2Name` 換成 `sellers: StaffRef[]; sellerName: string;`。
- `EditDraft` 與 `BackfillDraft`：`sellerId`、`seller2Id` 換成 `sellers: StaffRef[];`。
- 搜尋的兩行 `seller2Name` 換成 `order.sellers.length > 1 ? "共班" : "",`。
- `startEdit` 的兩個 seller 欄位換成 `sellers: order.sellers,`。
- `startBackfill` 的兩個 seller 欄位換成 `sellers: staffOptions.slice(0, 1),`。
- `saveEdit` 在商品檢查後加入：

```ts
    if (editDraft.sellers.length === 0) {
      setStatus("訂單至少需要一位銷售人員");
      return;
    }
```

- `saveEdit` 與 `submitBackfill` 送出的兩個 seller 欄位，分別換成 `sellerIds: editDraft.sellers.map((staff) => staff.id),` 與 `sellerIds: backfillDraft.sellers.map((staff) => staff.id),`。
- `submitBackfill` 的檢查改為 `if (!backfillDraft.counterId || backfillDraft.sellers.length === 0) {`。
- 清單欄位換成：

```tsx
                    {order.sellerName}
                    {order.sellers.length > 1 ? <span className="status"> 共班</span> : null}
```

- 明細換成：

```tsx
                  {detailOrder.counterName}｜銷售：{detailOrder.sellerName}
                  {detailOrder.sellers.length > 1 ? "（共班，業績均分）" : ""}｜收銀：
                  {detailOrder.cashierName}
```

- 編輯表單的「業績歸屬（主銷售）」與「第二銷售」兩個 `<label>` 換成：

```tsx
              <StaffPicker
                label="銷售人員（多人時業績均分）"
                onChange={(sellers) => setEditDraft({ ...editDraft, sellers })}
                options={staffOptions}
                value={editDraft.sellers}
              />
```

- 補單表單的「銷售人員」與「第二銷售」兩個 `<label>` 換成：

```tsx
              <StaffPicker
                label="銷售人員（多人時業績均分）"
                onChange={(sellers) => setBackfillDraft({ ...backfillDraft, sellers })}
                options={staffOptions}
                value={backfillDraft.sellers}
              />
```

- [ ] **Step 3: 更新匯出**

`components/manager/CounterSettings.tsx`：
- `ExportOrder` 移除 `seller2Name`，匯出改為 `銷售: order.sellerName,`。
- `ExportShift` 的 `shiftCode: string;` 改為 `shiftLabel: string;`，匯出改為 `班別: shift.shiftLabel,`。

- [ ] **Step 4: 更新 POS**

`components/pos/PosRegister.tsx` 新增 state：

```tsx
  const [onDuty, setOnDuty] = useState<{ names: string[]; splitEnabled: boolean } | null>(null);
```

`useEffect([counterId])` 內的 `void loadStock(counterId);` 後加入 `void loadOnDuty(counterId);`，並新增：

```tsx
  // 僅供顯示;實際歸屬由後端在下單當下重新判定
  async function loadOnDuty(targetCounterId: string) {
    try {
      const result = await fetch(`/api/shifts/on-duty?counterId=${targetCounterId}`).then(
        (response) => response.json()
      );

      setOnDuty(
        result.ok && result.data.source === "supabase"
          ? {
              names: result.data.sellers.map((seller: { name: string }) => seller.name),
              splitEnabled: result.data.splitEnabled
            }
          : null
      );
    } catch {
      setOnDuty(null);
    }
  }

  function sellerLabel() {
    if (!onDuty) return "結帳時依班表判定";
    if (!onDuty.splitEnabled) return `${sellerName || "登入者"}（業績歸登記者）`;
    if (onDuty.names.length === 0) return `目前無排班，將記在${sellerName || "登入者"}名下`;

    return onDuty.names.join("、") + (onDuty.names.length > 1 ? "（共班，業績均分）" : "");
  }
```

訂單完成訊息換成（以後端實際寫入者為準），並在 `void loadStock(counterId);` 後加入 `void loadOnDuty(counterId);`：

```tsx
      const sellerNames =
        ((result.data.sellers ?? []) as string[]).filter(Boolean).join("、") ||
        sellerName ||
        "記在你名下";

      setNotice(
        `訂單完成：${sellerNames} / ${resolvePaymentLabel(paymentMethod, paymentMethods)} / 應收 $${totals.receivableAmount}`
      );
```

銷售人員欄位改為 `<span>銷售人員（依班表自動判定）</span>`，input 的 value 改為 `sellerLabel()`。

- [ ] **Step 5: 驗證**

Run: `npx tsc --noEmit && npm test && grep -rn "seller2" app components lib --include=*.ts --include=*.tsx`
Expected: 型別與測試通過；`seller2` 只剩 `api-types.ts` 與 `app/api/orders/route.ts` 的舊格式相容處理。

用 `/browse` 登入本地環境（`staff-a@example.local`、`manager@example.local`，密碼 `password123`）檢查：
1. POS 的銷售人員欄位正確顯示無排班的狀態。
2. 店長補單可加入 3 人並移除其中 1 人，完成後清單顯示「共班」，明細顯示「業績均分」。
3. 編輯該訂單時，帶入完整的銷售人員。

- [ ] **Step 6: Commit**

```bash
git add components app/globals.css
git commit -m "feat: show and edit multiple sellers in orders and POS" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 7: 班別設定頁

**Files:**
- Create: `components/manager/ShiftTypeSettings.tsx`, `app/manager/shift-types/page.tsx`
- Modify: `components/shared/nav-links.ts:12`

**Interfaces:**
- Consumes: `/api/shift-types`、`/api/schedule-settings`、`ShiftTypeOption`、`ScheduleSettings`。

- [ ] **Step 1: 建立元件**

```tsx
"use client";

import { useEffect, useState } from "react";
import {
  defaultScheduleSettings,
  type ScheduleSettings,
  type ShiftTypeOption
} from "@/lib/domain/shift-rules";

const emptyDraft = { name: "", startsAt: "10:30", endsAt: "16:30", isRequired: false };

export function ShiftTypeSettings() {
  const [types, setTypes] = useState<ShiftTypeOption[]>([]);
  const [settings, setSettings] = useState<ScheduleSettings>(defaultScheduleSettings);
  const [maxStaff, setMaxStaff] = useState("");
  const [draft, setDraft] = useState(emptyDraft);
  const [status, setStatus] = useState("讀取班別中...");
  const [saving, setSaving] = useState(true);

  useEffect(() => {
    void loadAll();
  }, []);

  // 設定讀取成功前維持 saving,避免把畫面上的預設值存回去
  async function loadAll() {
    const [typesResult, settingsResult] = await Promise.all([
      request("/api/shift-types"),
      request("/api/schedule-settings")
    ]);

    if (!typesResult.ok || !settingsResult.ok) {
      setStatus(typesResult.error ?? settingsResult.error ?? "讀取失敗");
      return;
    }

    setTypes(typesResult.data.shiftTypes);
    setSettings(settingsResult.data.settings);
    setMaxStaff(String(settingsResult.data.settings.maxConcurrentStaff));
    setStatus(typesResult.data.source === "supabase" ? "班別已同步" : "Demo 模式");
    setSaving(false);
  }

  async function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string) {
    setSaving(true);
    const result = await action();

    if (!result.ok) {
      setStatus(result.error ?? "儲存失敗");
      setSaving(false);
      return false;
    }

    await loadAll();
    setStatus(success);
    return true;
  }

  async function saveSettings() {
    await run(
      () =>
        request("/api/schedule-settings", "PATCH", {
          splitEnabled: settings.splitEnabled,
          maxConcurrentStaff: Number(maxStaff)
        }),
      "排班設定已更新"
    );
  }

  async function addType() {
    if (await run(() => request("/api/shift-types", "POST", draft), "班別已新增")) {
      setDraft(emptyDraft);
    }
  }

  async function moveType(index: number, direction: -1 | 1) {
    const current = types[index];
    const other = types[index + direction];
    if (!other) return;

    await run(async () => {
      const first = await request("/api/shift-types", "PATCH", {
        ...current,
        sortOrder: other.sortOrder
      });
      if (!first.ok) return first;

      return request("/api/shift-types", "PATCH", { ...other, sortOrder: current.sortOrder });
    }, "班別排序已更新");
  }

  function editLocal(code: string, partial: Partial<ShiftTypeOption>) {
    setTypes((current) =>
      current.map((type) => (type.code === code ? { ...type, ...partial } : type))
    );
  }

  return (
    <>
      <section className="section-title">
        <div>
          <h1>班別設定</h1>
          <p>修改預設時間只影響之後新排的班；停用班別不會影響已排的班表。</p>
        </div>
        <span className="pill">{status}</span>
      </section>

      <section className="content-grid">
        <article className="panel data-card form-stack type-settings">
          <h2>共班規則</h2>
          <div className="check-options">
            <label className="check-chip">
              <input
                checked={settings.splitEnabled}
                onChange={(event) =>
                  setSettings({ ...settings, splitEnabled: event.target.checked })
                }
                type="checkbox"
              />
              共班時由在班人員均分業績（關閉後全歸登記者）
            </label>
          </div>
          <label className="field">
            <span>同一櫃位同時段人數上限</span>
            <input
              min={1}
              step={1}
              type="number"
              value={maxStaff}
              onChange={(event) => setMaxStaff(event.target.value)}
            />
          </label>
          <p>上限只在發布班表時檢查；已發布的班次仍由所有在班人員均分。</p>
          <div className="form-actions">
            <button
              className="primary-action slim"
              disabled={saving}
              onClick={saveSettings}
              type="button"
            >
              儲存共班規則
            </button>
          </div>
        </article>

        <article className="panel data-card type-settings">
          <h2>班別清單</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>順序</th>
                  <th>名稱</th>
                  <th>開始</th>
                  <th>結束</th>
                  <th className="check-cell">必排</th>
                  <th>狀態</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {types.map((type, index) => (
                  <tr key={type.code}>
                    <td>
                      <div className="order-buttons">
                        <button
                          aria-label="上移"
                          className="secondary-action"
                          disabled={saving || index === 0}
                          onClick={() => moveType(index, -1)}
                          type="button"
                        >
                          ↑
                        </button>
                        <button
                          aria-label="下移"
                          className="secondary-action"
                          disabled={saving || index === types.length - 1}
                          onClick={() => moveType(index, 1)}
                          type="button"
                        >
                          ↓
                        </button>
                      </div>
                    </td>
                    <td>
                      <input
                        aria-label="班別名稱"
                        type="text"
                        value={type.name}
                        onChange={(event) => editLocal(type.code, { name: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${type.name}開始時間`}
                        type="time"
                        value={type.startsAt}
                        onChange={(event) => editLocal(type.code, { startsAt: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${type.name}結束時間`}
                        type="time"
                        value={type.endsAt}
                        onChange={(event) => editLocal(type.code, { endsAt: event.target.value })}
                      />
                    </td>
                    <td className="check-cell">
                      <input
                        aria-label={`${type.name}必排`}
                        checked={type.isRequired}
                        onChange={(event) =>
                          editLocal(type.code, { isRequired: event.target.checked })
                        }
                        type="checkbox"
                      />
                    </td>
                    <td>
                      <select
                        aria-label={`${type.name}狀態`}
                        value={type.isActive ? "active" : "inactive"}
                        onChange={(event) =>
                          editLocal(type.code, { isActive: event.target.value === "active" })
                        }
                      >
                        <option value="active">啟用</option>
                        <option value="inactive">停用</option>
                      </select>
                    </td>
                    <td>
                      <button
                        className="primary-action slim"
                        disabled={saving}
                        onClick={() =>
                          run(
                            () => request("/api/shift-types", "PATCH", type),
                            `「${type.name}」已更新`
                          )
                        }
                        type="button"
                      >
                        儲存
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>

        <article className="panel data-card form-stack type-settings">
          <h2>新增班別</h2>
          <label className="field">
            <span>班別名稱</span>
            <input
              placeholder="例如：假日支援"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <div className="field-row">
            <label className="field">
              <span>開始時間</span>
              <input
                type="time"
                value={draft.startsAt}
                onChange={(event) => setDraft({ ...draft, startsAt: event.target.value })}
              />
            </label>
            <label className="field">
              <span>結束時間</span>
              <input
                type="time"
                value={draft.endsAt}
                onChange={(event) => setDraft({ ...draft, endsAt: event.target.value })}
              />
            </label>
          </div>
          <div className="check-options">
            <label className="check-chip">
              <input
                checked={draft.isRequired}
                onChange={(event) => setDraft({ ...draft, isRequired: event.target.checked })}
                type="checkbox"
              />
              必排（沒排人時計入未排提醒）
            </label>
          </div>
          <div className="form-actions">
            <button
              className="primary-action slim"
              disabled={saving}
              onClick={addType}
              type="button"
            >
              新增班別
            </button>
          </div>
        </article>
      </section>
    </>
  );
}

async function request(url: string, method = "GET", body?: unknown) {
  try {
    const response = await fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    });

    return await response.json();
  } catch {
    return { ok: false, error: "連線失敗，請稍後再試" };
  }
}
```

- [ ] **Step 2: 建立頁面與導覽**

`app/manager/shift-types/page.tsx`：

```tsx
import { ShiftTypeSettings } from "@/components/manager/ShiftTypeSettings";
import { ManagerShell } from "@/components/shared/ManagerShell";

export default function ManagerShiftTypesPage() {
  return (
    <ManagerShell>
      <ShiftTypeSettings />
    </ManagerShell>
  );
}
```

`components/shared/nav-links.ts` 在「排班」後加入：

```ts
  { href: "/manager/shift-types", label: "班別" },
```

- [ ] **Step 3: 驗證**

Run: `npx tsc --noEmit`
Expected: 沒有錯誤。

用 `/browse` 以店長登入 `/manager/shift-types`，檢查桌面與 390px 寬度：
1. 顯示早、中、晚班與正確時間。
2. 上限改成 4、重新整理後仍為 4，再改回 3；輸入 0 會顯示錯誤。
3. 排序上移、下移有效，操作後還原。
4. `/manager/audit` 可看到「排班設定」與「班別」的中文紀錄。

- [ ] **Step 4: Commit**

```bash
git add app/manager/shift-types components
git commit -m "feat: add shift type settings page" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 8: 排班頁支援自訂班別與多人

**Files:**
- Modify: `components/manager/SchedulePlanner.tsx`, `app/manager/schedule/page.tsx:10`, `app/globals.css:1513-1521,1925-1933`

**Interfaces:**
- Consumes: `StaffPicker`、`StaffRef`、`ShiftTypeOption`、`defaultShiftTypes`、`/api/shift-types`、`apply-previous` 的 `skippedCount`。

- [ ] **Step 1: 更新型別、state 與衍生資料**

在 `SchedulePlanner.tsx`：
- 加入 import：

```tsx
import type { CSSProperties } from "react";
import { StaffPicker, type StaffRef } from "@/components/shared/StaffPicker";
import { defaultShiftTypes, type ShiftTypeOption } from "@/lib/domain/shift-rules";
```

- 刪除 `StaffOption`、`shiftLabels`、`defaultShiftTimes`，`StaffOption` 的用法改為 `StaffRef`。
- `ShiftAssignment` 換成：

```tsx
type ShiftAssignment = {
  staff: StaffRef[];
  startsAt: string;
  endsAt: string;
  published: boolean;
};
```

- 新增 state：

```tsx
  const [shiftTypes, setShiftTypes] = useState<ShiftTypeOption[]>(defaultShiftTypes);
```

- `selectedAssignment` 與 `missingCount` 換成：

```tsx
  // 已停用但本月有排班的班別仍要顯示,避免班次隱形
  const visibleTypes = useMemo(() => {
    const scheduledCodes = new Set(
      Object.entries(assignments)
        .filter(([, assignment]) => assignment.staff.length > 0)
        .map(([key]) => key.slice(11))
    );
    return shiftTypes.filter((type) => type.isActive || scheduledCodes.has(type.code));
  }, [assignments, shiftTypes]);
  const selectedType = shiftTypes.find((type) => type.code === selectedSlot.shiftCode);
  const selectedAssignment =
    assignments[slotKey(selectedSlot.date, selectedSlot.shiftCode)] ??
    createDefaultAssignment(selectedType);
  const missingCount = useMemo(
    () =>
      days
        .flatMap((date) =>
          shiftTypes
            .filter((type) => type.isActive && type.isRequired)
            .map((type) => slotKey(date, type.code))
        )
        .filter((key) => !assignments[key]?.staff.length).length,
    [assignments, days, shiftTypes]
  );
```

`slotKey` 的格式是 `YYYY-MM-DD-<code>`，前 11 個字元是日期與分隔符。

- `useEffect(() => { void loadCatalog(); }, []);` 內加入 `void loadShiftTypes();`，並新增：

```tsx
  async function loadShiftTypes() {
    const result = await fetch("/api/shift-types")
      .then((response) => response.json())
      .catch(() => null);

    if (!result?.ok) {
      setStatus(result?.error ?? "無法載入班別");
      return;
    }

    const nextTypes = result.data.shiftTypes as ShiftTypeOption[];
    setShiftTypes(nextTypes);
    setSelectedSlot((current) => {
      if (nextTypes.some((type) => type.code === current.shiftCode && type.isActive)) {
        return current;
      }
      const firstActive = nextTypes.find((type) => type.isActive);
      return firstActive ? { ...current, shiftCode: firstActive.code } : current;
    });
  }
```

- [ ] **Step 2: 更新讀取、編輯與儲存**

`loadShifts` 的迴圈與註解換成：

```tsx
    // 同一班段每人一列,合併成一個班段
    for (const shift of result.data.shifts ?? []) {
      const key = slotKey(shift.shiftDate, shift.shiftCode);
      const staff = { id: shift.staffId, name: shift.staffName };
      const existing = nextAssignments[key];

      if (existing) {
        existing.staff.push(staff);
        continue;
      }

      nextAssignments[key] = {
        staff: [staff],
        startsAt: shift.startsAt,
        endsAt: shift.endsAt,
        published: shift.published
      };
    }
```

demo 資料的班次沒有 `staffId`，因此在賦值前先判斷來源：`for (const shift of result.data.source === "supabase" ? result.data.shifts ?? [] : []) {`。

- 刪除 `assignStaff` 與 `assignStaff2`。
- `updateSelectedAssignment` 內的 `createDefaultAssignment(selectedSlot.shiftCode)` 改為 `createDefaultAssignment(selectedType)`。
- `saveSelectedShift` 的 `staffIds` 改為 `selectedAssignment.staff.map((staff) => staff.id),`。
- `applyPreviousMonth` 成功訊息換成：

```tsx
        : `已套用 ${result.data.sourceMonth} 班表(${result.data.appliedCount} 班,草稿)${
            result.data.skippedCount > 0 ? `,略過已停用班別 ${result.data.skippedCount} 班` : ""
          }`
```

`createDefaultAssignment` 換成：

```tsx
function createDefaultAssignment(type?: ShiftTypeOption): ShiftAssignment {
  return {
    staff: [],
    published: false,
    startsAt: type?.startsAt ?? "10:30",
    endsAt: type?.endsAt ?? "14:30"
  };
}
```

- [ ] **Step 3: 更新畫面**

`<div className="calendar">` 改為：

```tsx
      <div
        className="calendar"
        style={{ "--shift-count": Math.max(1, visibleTypes.length) } as CSSProperties}
      >
```

每日班別的 `.map` 整段換成：

```tsx
              {visibleTypes.map((type) => {
                const active = selectedSlot.date === date && selectedSlot.shiftCode === type.code;
                const assignment =
                  assignments[slotKey(date, type.code)] ?? createDefaultAssignment(type);

                return (
                  <button
                    className={`shift ${type.code} ${active ? "active" : ""}`}
                    key={type.code}
                    onClick={() => selectSlot(date, type.code)}
                    type="button"
                  >
                    <span>
                      {type.name}
                      {assignment.staff.length > 0
                        ? assignment.published
                          ? " ✓已發布"
                          : " ・草稿"
                        : ""}
                    </span>
                    <strong>
                      {assignment.staff.map((staff) => staff.name).join("、") || "未排"}
                    </strong>
                    <small>
                      {assignment.startsAt}-{assignment.endsAt} / {calculateHours(assignment)}h
                    </small>
                  </button>
                );
              })}
```

編輯面板：
- `{shiftLabels[selectedSlot.shiftCode]}` 改為 `{selectedType?.name ?? ""}`。
- 「指派員工（主班）」與「共班人員」兩個 `<label>` 換成：

```tsx
        <StaffPicker
          label="排班人員（可多人共班）"
          onChange={(staff) => updateSelectedAssignment({ staff })}
          options={staffOptions}
          value={selectedAssignment.staff}
        />
```

- 清空按鈕改為 `onClick={() => updateSelectedAssignment({ staff: [] })}`。
- `split-example` 的第一個 `<span>` 換成 `<span>早班 10:30-14:30 與中班 10:30-16:30 重疊的時段，業績由兩班人員均分。</span>`。

`app/manager/schedule/page.tsx` 的說明改為 `<p>班別、預設時間與人數上限可在「班別」頁調整。</p>`。

- [ ] **Step 4: 更新樣式**

`app/globals.css`：`.shift` 規則內加入預設配色 `color: var(--ink-soft);` 與 `background: var(--soft);`，並在 `.shift.evening` 之前加入：

```css
.shift.midday {
  color: var(--success);
  background: var(--success-soft);
}
```

手機版 `.day` 的註解與欄寬改為：

```css
  /* 每天一列:日期(含星期) | 各班別 */
```
```css
    grid-template-columns: 58px repeat(var(--shift-count, 2), minmax(0, 1fr));
```

- [ ] **Step 5: 驗證**

Run: `npx tsc --noEmit && npm test`
Expected: PASS

用 `/browse` 以店長登入 `/manager/schedule`，選擇測試用櫃位，檢查桌面與 390px 寬度：
1. 每天顯示早、中、晚班；「未排」數量不含中班。
2. 中班加入 2 人並發布，重新整理後仍顯示 2 人與 10:30-16:30。
3. 早班再加 2 人並發布，顯示超過上限的錯誤，原班表不變。
4. 停用中班後，本月仍顯示已排的中班；完成後重新啟用。
5. 刪除測試時建立的班次。

- [ ] **Step 6: Commit**

```bash
git add components/manager/SchedulePlanner.tsx app/manager/schedule app/globals.css
git commit -m "feat: schedule configurable shift types with multiple staff" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 9: 完整驗證與文件

**Files:**
- Modify: `README.md`（Backend Scope Implemented）

- [ ] **Step 1: 更新 README**

在 `GET/POST /api/shifts` 之後加入：

```markdown
- `GET/POST/PATCH /api/shift-types` for configurable shift types (deactivate only, no delete).
- `GET/PATCH /api/schedule-settings` for the revenue split toggle and the per-counter concurrent staff limit.
- POS orders split revenue equally across everyone on duty at order time (`order_sellers`);
  the registrar gets the full amount when nobody is on duty or splitting is off.
```

- [ ] **Step 2: 完整測試**

Run: `npm test && npx tsc --noEmit && npm run test:e2e`
Expected: 全部 PASS。

停止自己啟動的 dev server 後執行 `npm run build`，避免兩者同時寫入 `.next`。
Expected: build 成功。

- [ ] **Step 3: 確認本地資料已還原**

```bash
docker exec -i supabase_db_sweet-pos psql -U postgres -d postgres -Atc "select split_enabled, max_concurrent_staff from schedule_settings; select count(*) from counters where name like 'E2E%'; select count(*) from orders o where not exists (select 1 from order_sellers s where s.order_id = o.id)"
```

Expected: `t|3`、`0`、`0`。

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: describe shift types and shared shift revenue split" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

## 上線（由使用者執行或明確授權後進行）

1. 對正式資料庫套用 `202612310001_shared_shift_split.sql`。舊版程式仍可下單。
2. 部署新版程式。
3. 店長確認當日班表已發布且人員正確。均分在部署後立即生效。

若需退版，只退程式即可，不用還原 migration。注意：舊版只讀前兩位銷售，3 人以上的訂單在舊版報表會改由 2 人均分；重新上線新版後恢復正確。
