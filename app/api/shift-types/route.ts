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
