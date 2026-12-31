import { NextResponse } from "next/server";
import type { UpsertStaffInput } from "@/lib/backend/api-types";
import { requireRole } from "@/lib/auth/guards";
import { writeAuditLog } from "@/lib/backend/audit";
import { createSupabaseAdminClient, hasSupabaseAdminEnv } from "@/lib/db/server";
import { currentShiftStaff } from "@/lib/domain/sample-data";

export async function GET() {
  const guard = await requireRole("manager");

  if (guard.failure) return guard.failure;

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: {
        staff: currentShiftStaff.map((staff, index) => ({
          id: staff.id,
          email: `staff-${String.fromCharCode(97 + index)}@example.local`,
          displayName: staff.name,
          role: "staff",
          salaryType: index === 0 ? "monthly" : "hourly",
          hourlyWage: 190,
          monthlySalary: index === 0 ? 36000 : 0,
          isActive: true
        })),
        source: "demo"
      }
    });
  }

  const supabase = createSupabaseAdminClient();
  const [profilesResult, usersResult] = await Promise.all([
    supabase.from("profiles").select("*").order("role").order("display_name"),
    supabase.auth.admin.listUsers({ page: 1, perPage: 1000 })
  ]);

  if (profilesResult.error) {
    return NextResponse.json({ ok: false, error: profilesResult.error.message }, { status: 500 });
  }

  const emailById = new Map(
    (usersResult.data?.users ?? []).map((user) => [user.id, user.email ?? ""])
  );

  return NextResponse.json({
    ok: true,
    data: {
      staff: (profilesResult.data ?? []).map((profile) => ({
        id: profile.id,
        email: emailById.get(profile.id as string) ?? "",
        displayName: profile.display_name,
        role: profile.role,
        salaryType: profile.salary_type ?? "hourly",
        hourlyWage: Number(profile.hourly_wage),
        monthlySalary: Number(profile.monthly_salary ?? 0),
        isActive: profile.is_active
      })),
      source: "supabase"
    }
  });
}

export async function POST(request: Request) {
  const guard = await requireRole("manager");

  if (guard.failure) return guard.failure;

  const input = (await request.json()) as UpsertStaffInput;
  const validation = validateStaffInput(input, { requireCredentials: true });

  if (!validation.ok) {
    return NextResponse.json(validation, { status: 400 });
  }

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: { staffId: crypto.randomUUID(), source: "demo" }
    });
  }

  const supabase = createSupabaseAdminClient();
  const { data: created, error: createError } = await supabase.auth.admin.createUser({
    email: input.email as string,
    password: input.password as string,
    email_confirm: true,
    user_metadata: { display_name: input.displayName.trim() }
  });

  if (createError || !created.user) {
    return NextResponse.json(
      { ok: false, error: createError?.message ?? "建立帳號失敗" },
      { status: 400 }
    );
  }

  const { error: profileError } = await supabase.from("profiles").insert({
    id: created.user.id,
    display_name: input.displayName.trim(),
    role: input.role,
    salary_type: input.salaryType ?? "hourly",
    hourly_wage: input.hourlyWage,
    monthly_salary: input.monthlySalary ?? 0,
    is_active: input.isActive ?? true
  });

  if (profileError) {
    await supabase.auth.admin.deleteUser(created.user.id);
    return NextResponse.json({ ok: false, error: profileError.message }, { status: 400 });
  }

  await writeAuditLog(supabase, {
    actor: guard.profile ?? null,
    action: "create",
    entity: "profiles",
    entityId: created.user.id,
    entityLabel: input.displayName.trim(),
    after: await fetchStaffSnapshot(supabase, created.user.id)
  });

  return NextResponse.json({
    ok: true,
    data: { staffId: created.user.id, source: "supabase" }
  });
}

export async function PATCH(request: Request) {
  const guard = await requireRole("manager");

  if (guard.failure) return guard.failure;

  const input = (await request.json()) as UpsertStaffInput;

  if (!input.id) {
    return NextResponse.json({ ok: false, error: "缺少員工編號" }, { status: 400 });
  }

  const validation = validateStaffInput(input, { requireCredentials: false });

  if (!validation.ok) {
    return NextResponse.json(validation, { status: 400 });
  }

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: { staffId: input.id, source: "demo" }
    });
  }

  if (guard.profile && guard.profile.id === input.id && input.role !== "manager") {
    return NextResponse.json({ ok: false, error: "不可移除自己的店長權限" }, { status: 400 });
  }

  const supabase = createSupabaseAdminClient();
  const beforeSnapshot = await fetchStaffSnapshot(supabase, input.id);
  const { data, error } = await supabase
    .from("profiles")
    .update({
      display_name: input.displayName.trim(),
      role: input.role,
      salary_type: input.salaryType ?? "hourly",
      hourly_wage: input.hourlyWage,
      monthly_salary: input.monthlySalary ?? 0,
      is_active: input.isActive ?? true
    })
    .eq("id", input.id)
    .select("id")
    .single();

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
  }

  if (input.password) {
    const { error: passwordError } = await supabase.auth.admin.updateUserById(input.id, {
      password: input.password
    });

    if (passwordError) {
      return NextResponse.json({ ok: false, error: passwordError.message }, { status: 400 });
    }
  }

  await writeAuditLog(supabase, {
    actor: guard.profile ?? null,
    action: "update",
    entity: "profiles",
    entityId: input.id,
    entityLabel: input.displayName.trim(),
    before: beforeSnapshot,
    after: await fetchStaffSnapshot(supabase, input.id)
  });

  return NextResponse.json({
    ok: true,
    data: { staffId: data.id, source: "supabase" }
  });
}

export async function DELETE(request: Request) {
  const guard = await requireRole("manager");

  if (guard.failure) return guard.failure;

  const input = (await request.json()) as { id?: string };

  if (!input.id) {
    return NextResponse.json({ ok: false, error: "缺少員工編號" }, { status: 400 });
  }

  if (!hasSupabaseAdminEnv()) {
    return NextResponse.json({
      ok: true,
      data: { staffId: input.id, mode: "deleted", source: "demo" }
    });
  }

  if (guard.profile && guard.profile.id === input.id) {
    return NextResponse.json({ ok: false, error: "不可刪除自己的帳號" }, { status: 400 });
  }

  const supabase = createSupabaseAdminClient();
  const beforeSnapshot = await fetchStaffSnapshot(supabase, input.id);
  const [ordersResult, sharesResult, shiftsResult, movementsResult] = await Promise.all([
    supabase
      .from("orders")
      .select("id", { count: "exact", head: true })
      .or(`seller_id.eq.${input.id},cashier_id.eq.${input.id}`),
    supabase
      .from("order_sellers")
      .select("order_id", { count: "exact", head: true })
      .eq("seller_id", input.id),
    supabase.from("shifts").select("id", { count: "exact", head: true }).eq("staff_id", input.id),
    supabase
      .from("inventory_movements")
      .select("id", { count: "exact", head: true })
      .or(`created_by.eq.${input.id},reviewed_by.eq.${input.id}`)
  ]);

  const error =
    ordersResult.error ?? sharesResult.error ?? shiftsResult.error ?? movementsResult.error;

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  const referenceCount =
    (ordersResult.count ?? 0) +
    (sharesResult.count ?? 0) +
    (shiftsResult.count ?? 0) +
    (movementsResult.count ?? 0);

  if (referenceCount > 0) {
    const { error: deactivateError } = await supabase
      .from("profiles")
      .update({ is_active: false })
      .eq("id", input.id);

    if (deactivateError) {
      return NextResponse.json({ ok: false, error: deactivateError.message }, { status: 400 });
    }

    // 這個分支實際行為是停用而非刪除,如實記為 update。
    await writeAuditLog(supabase, {
      actor: guard.profile ?? null,
      action: "update",
      entity: "profiles",
      entityId: input.id,
      entityLabel: (beforeSnapshot?.display_name as string) ?? null,
      before: beforeSnapshot,
      after: await fetchStaffSnapshot(supabase, input.id)
    });

    return NextResponse.json({
      ok: true,
      data: {
        staffId: input.id,
        mode: "deactivated",
        message: "員工已有訂單 / 班表 / 庫存紀錄，帳號已停用（保留歷史資料）",
        source: "supabase"
      }
    });
  }

  const { error: deleteProfileError } = await supabase
    .from("profiles")
    .delete()
    .eq("id", input.id);

  if (deleteProfileError) {
    return NextResponse.json({ ok: false, error: deleteProfileError.message }, { status: 400 });
  }

  const { error: deleteUserError } = await supabase.auth.admin.deleteUser(input.id);

  if (deleteUserError) {
    return NextResponse.json({ ok: false, error: deleteUserError.message }, { status: 400 });
  }

  await writeAuditLog(supabase, {
    actor: guard.profile ?? null,
    action: "delete",
    entity: "profiles",
    entityId: input.id,
    entityLabel: (beforeSnapshot?.display_name as string) ?? null,
    before: beforeSnapshot
  });

  return NextResponse.json({
    ok: true,
    data: { staffId: input.id, mode: "deleted", source: "supabase" }
  });
}

function validateStaffInput(
  input: UpsertStaffInput,
  options: { requireCredentials: boolean }
) {
  if (!input.displayName?.trim()) return { ok: false as const, error: "缺少姓名" };
  if (input.role !== "staff" && input.role !== "manager") {
    return { ok: false as const, error: "角色必須是員工或店長" };
  }
  const salaryType = input.salaryType ?? "hourly";
  if (salaryType !== "hourly" && salaryType !== "monthly") {
    return { ok: false as const, error: "薪資類型必須是時薪或月薪" };
  }
  if (!Number.isFinite(Number(input.hourlyWage)) || Number(input.hourlyWage) < 0) {
    return { ok: false as const, error: "時薪不可為負數" };
  }
  if (!Number.isFinite(Number(input.monthlySalary ?? 0)) || Number(input.monthlySalary ?? 0) < 0) {
    return { ok: false as const, error: "月薪不可為負數" };
  }
  if (input.role === "staff" && salaryType === "hourly" && Number(input.hourlyWage) <= 0) {
    return { ok: false as const, error: "時薪制員工的時薪必須大於 0" };
  }
  if (input.role === "staff" && salaryType === "monthly" && Number(input.monthlySalary ?? 0) <= 0) {
    return { ok: false as const, error: "月薪制員工的月薪必須大於 0" };
  }

  if (options.requireCredentials) {
    if (!input.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.email)) {
      return { ok: false as const, error: "Email 格式不正確" };
    }
    if (!input.password || input.password.length < 8) {
      return { ok: false as const, error: "密碼至少需要 8 個字元" };
    }
  } else if (input.password && input.password.length < 8) {
    return { ok: false as const, error: "密碼至少需要 8 個字元" };
  }

  return { ok: true as const };
}

// 只讀 profiles 資料列。這張表沒有密碼欄位,所以快照天然不含密碼;
// 絕不可改成把 UpsertStaffInput 存進去 —— 那裡面有 password。
async function fetchStaffSnapshot(
  supabase: ReturnType<typeof createSupabaseAdminClient>,
  staffId: string
) {
  const { data } = await supabase
    .from("profiles")
    .select(
      "id, display_name, role, salary_type, hourly_wage, monthly_salary, is_active, commission_mode"
    )
    .eq("id", staffId)
    .maybeSingle();

  return data ?? null;
}
