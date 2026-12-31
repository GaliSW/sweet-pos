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
