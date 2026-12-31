import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiClient,
  ensureServer,
  loginCookie,
  suspendTodayShifts,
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
let restoreShifts: (() => Promise<void>) | undefined;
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

  restoreShifts = await suspendTodayShifts(manager);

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
  // 測試櫃刪除後才還原,避免與測試班次重疊
  await restoreShifts?.();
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

  it("櫃位匯出包含所有銷售人員與班別名稱", async () => {
    const records = await manager.get(`/api/counters/records?counterId=${counterId}`);
    expect(records.ok).toBe(true);
    const names = ((records.data as any).orders as any[]).map(
      (order) => order.sellerName.split("、").length
    );
    expect(names).toContain(3);
    expect(names).toContain(4);
    expect(((records.data as any).shifts as any[]).every((shift) => shift.shiftLabel)).toBe(true);
  });

  it("無人在班時歸登記者", async () => {
    for (const code of ["morning", "midday", "evening"]) {
      expect((await saveShift(code, [])).ok).toBe(true);
    }
    expect(sellerIds(await placeOrder(staff, "nobody"))).toEqual([SEED.staffA]);
  });
});
