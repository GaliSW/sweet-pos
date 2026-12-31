export type GiftFlavorInput = {
  flavorId: string | null;
  flavorName: string;
  spec: string;
  quantity: number;
};

export type CreateOrderItemInput = {
  productId: string;
  quantity: number;
  giftFlavors?: GiftFlavorInput[];
};

export type CreateOrderInput = {
  counterId: string;
  // 銷售人員由後端依當下班表判定;店長補單時可指定
  sellerIds?: string[];
  // 舊格式相容:部署當下還開著的舊頁面仍會送這兩個欄位
  sellerId?: string;
  seller2Id?: string | null;
  cashierId?: string;
  discountId: string | null;
  paymentMethod: string;
  // 手動扣款(臨時活動)與備註
  manualDiscount?: number;
  note?: string;
  // 店長補單:指定訂單時間(ISO);一般員工帶入會被忽略
  createdAt?: string | null;
  items: CreateOrderItemInput[];
};

export type ApiResult<T> =
  | {
      ok: true;
      data: T;
    }
  | {
      ok: false;
      error: string;
    };

// 異動類型由 inventory_movement_types 表設定,值為該表的 code。
export type InventoryMovementType = string;

export type InventoryMovementDirection = "increase" | "decrease" | "count";

export type InventoryMovementTypeOption = {
  code: string;
  name: string;
  direction: InventoryMovementDirection;
  noteRequired: boolean;
  needsReview: boolean;
  isSystem: boolean;
  isActive: boolean;
  sortOrder: number;
};

export type UpsertInventoryMovementTypeInput = {
  code?: string;
  name: string;
  direction?: InventoryMovementDirection;
  noteRequired?: boolean;
  needsReview?: boolean;
  isActive?: boolean;
  sortOrder?: number;
};

export type CreateInventoryMovementInput = {
  counterId: string;
  productId?: string | null;
  flavorId?: string | null;
  movementType: InventoryMovementType;
  quantity: number;
  countedQuantity?: number | null;
  note?: string;
  createdBy?: string;
  // 批次進貨:一次多品項(有 items 時忽略單筆欄位)
  items?: Array<{
    productId?: string | null;
    flavorId?: string | null;
    quantity: number;
  }>;
};

export type UpdateInventoryMovementInput = {
  movementId: string;
  action?: "update" | "review";
  movementType?: InventoryMovementType;
  quantity?: number;
  countedQuantity?: number | null;
  note?: string;
};

// 班別由 shift_types 表設定,值為該表的 code。
export type ShiftCode = string;

export type UpsertShiftInput = {
  counterId: string;
  // 共班:同班段可排多人(空陣列 = 清空該班段);staffId 為舊格式相容
  staffIds?: (string | null)[];
  staffId?: string | null;
  shiftDate: string;
  shiftCode: ShiftCode;
  startsAt: string;
  endsAt: string;
  published?: boolean;
};

export type PublishShiftsInput = {
  month: string;
  counterId?: string | null;
};

export type ApplyPreviousScheduleInput = {
  counterId: string;
  month: string;
};

export type CommissionMode = "daily" | "monthly";

export type DailyPerformanceRow = {
  date: string;
  sellerId: string;
  sellerName: string;
  counterId: string;
  counterName: string;
  orderCount: number;
  salesAmount: number;
  discountAmount: number;
  receivedAmount: number;
  commission: number;
  // 月結員工的每日列不顯示金額,前端顯示「月結」
  commissionMode?: CommissionMode;
};

export type MonthlyPerformanceRow = {
  month: string;
  sellerId: string;
  sellerName: string;
  orderCount: number;
  salesAmount: number;
  discountAmount: number;
  receivedAmount: number;
  commission: number;
  commissionMode?: CommissionMode;
};

export type ReportSummary = {
  orderCount: number;
  salesAmount: number;
  discountAmount: number;
  receivedAmount: number;
  averageOrderValue: number;
};

export type CounterTargetRow = {
  counterId: string;
  counterName: string;
  month: string;
  targetAmount: number;
  achievedAmount: number;
  achievementRate: number;
};

export type PayrollRow = {
  staffId: string;
  staffName: string;
  salaryType: "hourly" | "monthly";
  hourlyWage: number;
  monthlySalary: number;
  shiftCount: number;
  scheduledHours: number;
  basePay: number;
  commission: number;
  estimatedTotal: number;
};

export type UpsertProductInput = {
  id?: string;
  category: "bag" | "gift_box";
  name: string;
  spec: string;
  price: number;
  isActive?: boolean;
  isPopular?: boolean;
  // 庫存來源商品:賣出時改扣此商品庫存(如 9入蔥餅禮盒扣蔥餅袋);僅非自選禮盒適用
  stockSourceProductId?: string | null;
  giftRule?: {
    selectionMode: "select" | "fixed";
    requiredFlavorCount?: number;
    includesScallionCracker?: boolean;
    // 自選禮盒可選口味(空陣列或未帶 = 全部口味可選)
    allowedFlavorIds?: string[];
  } | null;
};

export type UpsertBundleInput = {
  id?: string;
  name: string;
  isActive?: boolean;
  productIds: string[];
  tiers: Array<{ quantity: number; price: number }>;
};

export type UpsertDiscountInput = {
  id?: string;
  name: string;
  discountType: "percentage" | "fixed_amount";
  value: number;
  minOrderAmount?: number | null;
  isActive?: boolean;
};

export type UpsertStaffInput = {
  id?: string;
  email?: string;
  password?: string;
  displayName: string;
  role: "staff" | "manager";
  salaryType: "hourly" | "monthly";
  hourlyWage: number;
  monthlySalary: number;
  isActive?: boolean;
};

export type UpsertCounterInput = {
  id?: string;
  name: string;
  location?: string | null;
  isActive?: boolean;
  monthlyTarget?: {
    month: string;
    targetAmount: number;
  } | null;
};

export type UpsertPaymentMethodInput = {
  code?: string;
  name: string;
  isActive?: boolean;
  sortOrder?: number;
};

export type UpsertShiftTypeInput = {
  code?: string;
  name: string;
  startsAt: string;
  endsAt: string;
  isRequired?: boolean;
  isActive?: boolean;
  sortOrder?: number;
};
