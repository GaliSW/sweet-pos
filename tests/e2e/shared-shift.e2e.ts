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
