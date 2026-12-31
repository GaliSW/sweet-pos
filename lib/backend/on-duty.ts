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
