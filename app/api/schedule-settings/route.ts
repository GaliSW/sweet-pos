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
