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
