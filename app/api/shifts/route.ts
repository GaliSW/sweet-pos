import { NextResponse } from "next/server";
import type { UpsertShiftInput } from "@/lib/backend/api-types";
import { requireRole } from "@/lib/auth/guards";
import { fetchAllPages } from "@/lib/backend/fetch-all-pages";
import { fetchScheduleSettings } from "@/lib/backend/schedule-config";
import { createSupabaseAdminClient, hasSupabaseAdminEnv } from "@/lib/db/server";
import { detectShiftConflicts } from "@/lib/domain/pos-rules";
import { staffShifts } from "@/lib/domain/sample-data";

export async function GET(request: Request) {
  const guard = await requireRole();

  if (guard.failure) return guard.failure;

  const { searchParams } = new URL(request.url);
  const isStaff = guard.profile?.role === "staff";
  const staffId = isStaff ? guard.profile?.id ?? null : searchParams.get("staffId");
  const counterId = searchParams.get("counterId");
  const month = searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
  const [startDate, endDate] = monthRange(month);

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: {
        shifts: staffShifts,
        source: "demo"
      }
    });
  }

  const supabase = createSupabaseAdminClient();
  const buildQuery = () => {
    let query = supabase
      .from("shifts")
      .select("id, counter_id, staff_id, shift_date, shift_code, starts_at, ends_at, published, counters(name), profiles(display_name), shift_types(name)")
      .gte("shift_date", startDate)
      .lt("shift_date", endDate)
      .order("shift_date", { ascending: true })
      .order("starts_at", { ascending: true })
      .order("id");

    if (staffId) query = query.eq("staff_id", staffId);
    if (counterId) query = query.eq("counter_id", counterId);
    if (isStaff) query = query.eq("published", true);

    return query;
  };

  const { data, error } = await fetchAllPages(buildQuery);

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    data: {
      shifts: (data ?? []).map((shift) => ({
        id: shift.id,
        counterId: shift.counter_id,
        counterName: relationName(shift.counters),
        staffId: shift.staff_id,
        staffName: relationDisplayName(shift.profiles),
        shiftDate: shift.shift_date,
        shiftCode: shift.shift_code,
        shiftLabel: relationName(shift.shift_types),
        startsAt: trimSeconds(shift.starts_at),
        endsAt: trimSeconds(shift.ends_at),
        published: shift.published
      })),
      source: "supabase"
    }
  });
}

export async function POST(request: Request) {
  const guard = await requireRole("manager");

  if (guard.failure) return guard.failure;

  const input = (await request.json()) as UpsertShiftInput;
  const validation = validateShiftInput(input);

  if (!validation.ok) {
    return NextResponse.json(validation, { status: 400 });
  }

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: {
        shiftId: crypto.randomUUID(),
        source: "demo"
      }
    });
  }

  const supabase = createSupabaseAdminClient();

  const { data: counter, error: counterError } = await supabase
    .from("counters")
    .select("id")
    .eq("id", input.counterId)
    .maybeSingle();

  if (counterError) {
    return NextResponse.json({ ok: false, error: counterError.message }, { status: 500 });
  }

  if (!counter) {
    return NextResponse.json(
      { ok: false, error: "所選櫃位不存在或已被刪除，請重新整理後再選擇櫃位" },
      { status: 400 }
    );
  }

  // 共班:同班段可排多人。以「刪除該班段全部列、重建每人一列」取代 upsert。
  const staffIds = Array.from(
    new Set(
      (input.staffIds ?? (input.staffId ? [input.staffId] : [])).filter(
        (id): id is string => Boolean(id)
      )
    )
  );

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

  const { error: deleteError } = await supabase
    .from("shifts")
    .delete()
    .match({
      counter_id: input.counterId,
      shift_date: input.shiftDate,
      shift_code: input.shiftCode
    });

  if (deleteError) {
    return NextResponse.json({ ok: false, error: deleteError.message }, { status: 400 });
  }

  if (staffIds.length === 0) {
    return NextResponse.json({
      ok: true,
      data: {
        shiftIds: [],
        source: "supabase"
      }
    });
  }

  const { data, error } = await supabase
    .from("shifts")
    .insert(
      staffIds.map((staffId) => ({
        counter_id: input.counterId,
        staff_id: staffId,
        shift_date: input.shiftDate,
        shift_code: input.shiftCode,
        starts_at: input.startsAt,
        ends_at: input.endsAt,
        published: input.published ?? false
      }))
    )
    .select("id");

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
  }

  return NextResponse.json({
    ok: true,
    data: {
      shiftIds: (data ?? []).map((row) => row.id as string),
      source: "supabase"
    }
  });
}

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

function validateShiftInput(input: UpsertShiftInput) {
  if (!input.counterId) return { ok: false as const, error: "缺少櫃位" };
  if (!input.shiftDate) return { ok: false as const, error: "缺少日期" };
  if (!input.shiftCode) return { ok: false as const, error: "缺少班別" };
  if (!input.startsAt || !input.endsAt) return { ok: false as const, error: "缺少上下班時間" };
  if (input.startsAt === input.endsAt) {
    return { ok: false as const, error: "上下班時間不能相同" };
  }

  return { ok: true as const };
}

function monthRange(month: string) {
  const [year, monthIndex] = month.split("-").map(Number);
  const start = new Date(Date.UTC(year, monthIndex - 1, 1));
  const end = new Date(Date.UTC(year, monthIndex, 1));

  return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)] as const;
}

function trimSeconds(time: string) {
  return time.slice(0, 5);
}

function relationName(value: unknown) {
  if (Array.isArray(value)) return value[0]?.name ?? "";
  if (value && typeof value === "object" && "name" in value) return String(value.name);
  return "";
}

function relationDisplayName(value: unknown) {
  if (Array.isArray(value)) return value[0]?.display_name ?? "";
  if (value && typeof value === "object" && "display_name" in value) {
    return String(value.display_name);
  }
  return "";
}
