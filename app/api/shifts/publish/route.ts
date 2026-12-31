import { NextResponse } from "next/server";
import type { PublishShiftsInput } from "@/lib/backend/api-types";
import { requireRole } from "@/lib/auth/guards";
import { fetchAllPages } from "@/lib/backend/fetch-all-pages";
import { monthRange } from "@/lib/backend/query-helpers";
import { fetchScheduleSettings } from "@/lib/backend/schedule-config";
import { createSupabaseAdminClient, hasSupabaseAdminEnv } from "@/lib/db/server";
import { detectShiftConflicts } from "@/lib/domain/pos-rules";

export async function POST(request: Request) {
  const guard = await requireRole("manager");

  if (guard.failure) return guard.failure;

  const input = (await request.json()) as PublishShiftsInput;

  if (!input.month || !/^\d{4}-\d{2}$/.test(input.month)) {
    return NextResponse.json({ ok: false, error: "月份格式必須是 YYYY-MM" }, { status: 400 });
  }

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: {
        publishedCount: 0,
        conflicts: [],
        source: "demo"
      }
    });
  }

  const supabase = createSupabaseAdminClient();
  const [startDate, endDate] = monthRange(input.month);

  // 檢查範圍是全部櫃位的整月班次,必須分頁讀完,否則超過單次上限的衝突會漏掉
  const { data: shifts, error } = await fetchAllPages(() =>
    supabase
      .from("shifts")
      .select("id, counter_id, staff_id, shift_date, shift_code, starts_at, ends_at, published")
      .gte("shift_date", startDate)
      .lt("shift_date", endDate)
      .order("id")
  );

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  let maxConcurrentStaff: number;

  try {
    ({ maxConcurrentStaff } = await fetchScheduleSettings(supabase));
  } catch (settingsError) {
    return NextResponse.json(
      { ok: false, error: (settingsError as Error).message },
      { status: 500 }
    );
  }

  const conflicts = detectShiftConflicts(
    (shifts ?? []).map((shift) => ({
      id: shift.id as string,
      staffId: shift.staff_id as string,
      counterId: shift.counter_id as string,
      date: shift.shift_date as string,
      startsAt: shift.starts_at as string,
      endsAt: shift.ends_at as string
    })),
    maxConcurrentStaff
  );

  if (conflicts.length > 0) {
    return NextResponse.json(
      { ok: false, error: "班表有衝突,請先修正再發布", conflicts },
      { status: 400 }
    );
  }

  // 以條件更新而非 .in(班次編號):班次一多會讓網址過長而發布失敗
  let publishQuery = supabase
    .from("shifts")
    .update({ published: true }, { count: "exact" })
    .gte("shift_date", startDate)
    .lt("shift_date", endDate)
    .eq("published", false);

  if (input.counterId) publishQuery = publishQuery.eq("counter_id", input.counterId);

  const { count: publishedCount, error: updateError } = await publishQuery;

  if (updateError) {
    return NextResponse.json({ ok: false, error: updateError.message }, { status: 400 });
  }

  return NextResponse.json({
    ok: true,
    data: {
      publishedCount: publishedCount ?? 0,
      conflicts: [],
      source: "supabase"
    }
  });
}
