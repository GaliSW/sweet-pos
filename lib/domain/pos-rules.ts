import { pickOnDuty } from "@/lib/domain/shift-rules";

export type Discount =
  | {
      type: "percentage";
      value: number;
      minOrderAmount?: number | null;
    }
  | {
      type: "fixed_amount";
      value: number;
      minOrderAmount?: number | null;
    };

export type OrderLineInput = {
  unitPrice: number;
  quantity: number;
};

export type OrderTotals = {
  salesAmount: number;
  bundleDiscountAmount: number;
  discountAmount: number;
  manualDiscountAmount: number;
  receivableAmount: number;
  receivedAmount: number;
};

export function calculateBasePay(input: {
  salaryType: "hourly" | "monthly";
  scheduledHours: number;
  hourlyWage: number;
  monthlySalary: number;
}) {
  return Math.round(
    input.salaryType === "monthly"
      ? input.monthlySalary
      : input.scheduledHours * input.hourlyWage
  );
}

export function calculateOrderTotals(input: {
  items: OrderLineInput[];
  discount?: Discount | null;
  // 組合價折抵(先扣組合折抵,訂單折扣以組合後金額計算)
  bundleDiscount?: number;
  // 手動扣款(臨時活動,如滿千送品項),最後才扣、不可扣到負
  manualDiscount?: number;
}): OrderTotals {
  const salesAmount = roundCurrency(
    input.items.reduce((total, item) => total + item.unitPrice * item.quantity, 0)
  );
  const bundleDiscountAmount = Math.min(
    salesAmount,
    Math.max(0, roundCurrency(input.bundleDiscount ?? 0))
  );
  const discountAmount = calculateDiscountAmount(
    roundCurrency(salesAmount - bundleDiscountAmount),
    input.discount
  );
  const manualDiscountAmount = Math.min(
    Math.max(0, roundCurrency(salesAmount - bundleDiscountAmount - discountAmount)),
    Math.max(0, roundCurrency(input.manualDiscount ?? 0))
  );
  const receivableAmount = Math.max(
    0,
    roundCurrency(salesAmount - bundleDiscountAmount - discountAmount - manualDiscountAmount)
  );

  return {
    salesAmount,
    bundleDiscountAmount,
    discountAmount,
    manualDiscountAmount,
    receivableAmount,
    receivedAmount: receivableAmount
  };
}

export type BundleTier = {
  quantity: number;
  price: number;
};

export type BundleDefinition = {
  id: string;
  name: string;
  productIds: string[];
  tiers: BundleTier[];
};

export type BundleLineInput = {
  productId: string;
  unitPrice: number;
  quantity: number;
};

export type AppliedBundleSet = {
  quantity: number;
  price: number;
  discount: number;
};

export type AppliedBundle = {
  bundleId: string;
  name: string;
  sets: AppliedBundleSet[];
  discount: number;
};

// 組合價(指定商品群任選 N 件 $X):同群商品件數自動湊組,以「折抵最大」的
// 組合方式計算(例:4 件時 4件900 優於 2件500x2)。相同商品群若分成多筆組合
// 設定,級距會先合併再一起計算。湊不成組或組合價沒有比較便宜的部分照單價計。
// 回傳總折抵與套用明細;每件商品只會被一個組合使用一次。
export function calculateBundleDiscount(
  items: BundleLineInput[],
  bundles: BundleDefinition[]
): { totalDiscount: number; applied: AppliedBundle[] } {
  const units = items.flatMap((item) =>
    Array.from({ length: Math.max(0, Math.floor(item.quantity)) }, () => ({
      productId: item.productId,
      unitPrice: item.unitPrice,
      used: false
    }))
  );
  const applied: AppliedBundle[] = [];
  let totalDiscount = 0;

  // 商品群完全相同的組合合併級距一起計算
  const mergedBundles = new Map<string, BundleDefinition>();

  for (const bundle of bundles) {
    if (bundle.tiers.length === 0 || bundle.productIds.length === 0) continue;

    const key = Array.from(new Set(bundle.productIds)).sort().join("|");
    const existing = mergedBundles.get(key);

    if (existing) {
      existing.tiers = [...existing.tiers, ...bundle.tiers];
      continue;
    }

    mergedBundles.set(key, {
      ...bundle,
      productIds: [...bundle.productIds],
      tiers: [...bundle.tiers]
    });
  }

  for (const bundle of mergedBundles.values()) {
    const productSet = new Set(bundle.productIds);
    // 單價高的優先入組(折抵對客人最有利)
    const candidates = units
      .filter((unit) => !unit.used && productSet.has(unit.productId))
      .sort((left, right) => right.unitPrice - left.unitPrice);
    const count = candidates.length;

    if (count === 0) continue;

    const prefixSum: number[] = [0];

    for (let index = 0; index < count; index += 1) {
      prefixSum.push(roundCurrency(prefixSum[index] + candidates[index].unitPrice));
    }

    // DP:coverCost[q] = 以組合覆蓋 q 件的最低組合價總和;
    // 折抵 = 被覆蓋件數的單價合計 - 組合價合計,取全部 q 中折抵最大者。
    const coverCost: number[] = Array(count + 1).fill(Number.POSITIVE_INFINITY);
    const tierChoice: (BundleTier | null)[] = Array(count + 1).fill(null);
    coverCost[0] = 0;

    for (let quantity = 1; quantity <= count; quantity += 1) {
      for (const tier of bundle.tiers) {
        if (tier.quantity > quantity) continue;

        const cost = coverCost[quantity - tier.quantity] + tier.price;

        if (cost < coverCost[quantity]) {
          coverCost[quantity] = cost;
          tierChoice[quantity] = tier;
        }
      }
    }

    let bestQuantity = 0;
    let bestDiscount = 0;

    for (let quantity = 1; quantity <= count; quantity += 1) {
      if (!Number.isFinite(coverCost[quantity])) continue;

      const discount = roundCurrency(prefixSum[quantity] - coverCost[quantity]);

      if (discount > bestDiscount) {
        bestDiscount = discount;
        bestQuantity = quantity;
      }
    }

    if (bestQuantity === 0) continue;

    // 回溯使用的級距,依序切分被覆蓋的商品計算各組折抵(合計即 bestDiscount)
    const usedTiers: BundleTier[] = [];
    let remaining = bestQuantity;

    while (remaining > 0) {
      const tier = tierChoice[remaining];

      if (!tier) break;

      usedTiers.push(tier);
      remaining -= tier.quantity;
    }

    usedTiers.sort((left, right) => right.quantity - left.quantity);

    const sets: AppliedBundleSet[] = [];
    let cursor = 0;

    for (const tier of usedTiers) {
      const chunkSum = roundCurrency(prefixSum[cursor + tier.quantity] - prefixSum[cursor]);
      sets.push({
        quantity: tier.quantity,
        price: tier.price,
        discount: roundCurrency(chunkSum - tier.price)
      });
      cursor += tier.quantity;
    }

    for (let index = 0; index < bestQuantity; index += 1) {
      candidates[index].used = true;
    }

    totalDiscount = roundCurrency(totalDiscount + bestDiscount);
    applied.push({
      bundleId: bundle.id,
      name: bundle.name,
      sets,
      discount: bestDiscount
    });
  }

  return { totalDiscount, applied };
}

export function calculateDiscountAmount(
  salesAmount: number,
  discount?: Discount | null
): number {
  if (!discount) return 0;
  if (discount.minOrderAmount != null && salesAmount < discount.minOrderAmount) {
    return 0;
  }

  if (discount.type === "percentage") {
    return roundCurrency(salesAmount * (1 - discount.value));
  }

  return roundCurrency(Math.min(salesAmount, discount.value));
}

export type GiftBoxSelectionInput = {
  name: string;
  mode: "select" | "fixed";
  requiredFlavorCount?: number;
  includesScallionCracker?: boolean;
  selectedFlavors?: string[];
  fixedFlavors?: string[];
};

export type GiftBoxSelectionResult =
  | {
      valid: true;
      includedItems: string[];
    }
  | {
      valid: false;
      message: string;
    };

export function validateGiftBoxSelection(
  input: GiftBoxSelectionInput
): GiftBoxSelectionResult {
  if (input.mode === "fixed") {
    return {
      valid: true,
      includedItems: formatFlavorItems(input.fixedFlavors ?? [])
    };
  }

  const selectedFlavors = input.selectedFlavors ?? [];
  const requiredFlavorCount = input.requiredFlavorCount ?? 0;

  if (selectedFlavors.length !== requiredFlavorCount) {
    return {
      valid: false,
      message: `${input.name}需要選擇 ${requiredFlavorCount} 個口味`
    };
  }

  const includedItems = formatFlavorItems(selectedFlavors);

  if (input.includesScallionCracker) {
    includedItems.push("經典原味蔥軋餅 9入/袋");
  }

  return {
    valid: true,
    includedItems
  };
}

export function calculateDailyCommission(dailySales: number): number {
  if (dailySales > 5000) return Math.round(dailySales * 0.02);
  if (dailySales >= 3000) return Math.round(dailySales * 0.01);
  return 0;
}

export type CommissionTier = {
  minDailySales: number;
  rate: number;
};

export const defaultCommissionTiers: CommissionTier[] = [
  { minDailySales: 3000, rate: 0.01 },
  { minDailySales: 5001, rate: 0.02 }
];

export function calculateCommissionByTiers(
  dailySales: number,
  tiers: CommissionTier[]
): number {
  const tier = [...tiers]
    .sort((left, right) => right.minDailySales - left.minDailySales)
    .find((candidate) => dailySales >= candidate.minDailySales);

  return tier ? Math.round(dailySales * tier.rate) : 0;
}

export type ShiftInput = {
  id: string;
  staffId: string;
  counterId: string;
  date: string;
  startsAt: string;
  endsAt: string;
};

export type ShiftConflict = {
  type: "staff_overlap" | "counter_over_capacity";
  shiftIds: string[];
  message: string;
};

export function detectShiftConflicts(
  shifts: ShiftInput[],
  maxConcurrentStaff: number
): ShiftConflict[] {
  const conflicts: ShiftConflict[] = [];
  const counterDays = new Map<string, ShiftInput[]>();

  for (const shift of shifts) {
    const key = `${shift.counterId}|${shift.date}`;
    const list = counterDays.get(key) ?? [];
    list.push(shift);
    counterDays.set(key, list);
  }

  // 在班人數只會在有人上班的時刻增加,檢查每個開始時間就足夠。
  for (const list of counterDays.values()) {
    const starts = new Map(
      list.map((shift) => [timeToMinutes(shift.startsAt), shift.startsAt.slice(0, 5)])
    );

    for (const [minute, label] of [...starts].sort(([left], [right]) => left - right)) {
      const onDuty = pickOnDuty(list, minute);

      if (onDuty.length > maxConcurrentStaff) {
        conflicts.push({
          type: "counter_over_capacity",
          shiftIds: onDuty.map((shift) => shift.id),
          message: `同一櫃位在 ${list[0].date} ${label} 有 ${onDuty.length} 人在班,超過上限 ${maxConcurrentStaff} 人`
        });
      }
    }
  }

  for (let index = 0; index < shifts.length; index += 1) {
    for (let compareIndex = index + 1; compareIndex < shifts.length; compareIndex += 1) {
      const first = shifts[index];
      const second = shifts[compareIndex];

      if (
        first.staffId === second.staffId &&
        first.date === second.date &&
        timeRangesOverlap(first.startsAt, first.endsAt, second.startsAt, second.endsAt)
      ) {
        conflicts.push({
          type: "staff_overlap",
          shiftIds: [first.id, second.id],
          message: `同一員工在 ${first.date} 有重疊班次`
        });
      }
    }
  }

  return conflicts;
}

function formatFlavorItems(flavors: string[]): string[] {
  return flavors.map((flavor) => `${flavor} 6入/袋`);
}

function timeRangesOverlap(
  firstStart: string,
  firstEnd: string,
  secondStart: string,
  secondEnd: string
): boolean {
  const startA = timeToMinutes(firstStart);
  const endA = timeToMinutes(firstEnd);
  const startB = timeToMinutes(secondStart);
  const endB = timeToMinutes(secondEnd);

  return startA < endB && startB < endA;
}

function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
