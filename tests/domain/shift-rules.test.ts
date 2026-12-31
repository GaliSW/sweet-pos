import { describe, expect, it } from "vitest";
import { coversMinute, pickOnDuty, splitAmount } from "@/lib/domain/shift-rules";

const at = (hours: number, minutes = 0) => hours * 60 + minutes;

describe("splitAmount", () => {
  it.each([
    [100, 1, [100]],
    [100, 2, [50, 50]],
    [100, 3, [33.34, 33.33, 33.33]],
    [320, 3, [106.68, 106.66, 106.66]],
    [100, 4, [25, 25, 25, 25]],
    [0, 3, [0, 0, 0]]
  ])("%s 由 %s 人均分", (amount, count, expected) => {
    expect(splitAmount(amount, count)).toEqual(expected);
  });

  it("各份合計必等於原金額", () => {
    for (const amount of [1, 99.99, 1234.56, 980]) {
      for (const count of [1, 2, 3, 4, 7]) {
        const cents = splitAmount(amount, count).reduce(
          (total, share) => total + Math.round(share * 100),
          0
        );
        expect(cents).toBe(Math.round(amount * 100));
      }
    }
  });
});

describe("coversMinute", () => {
  it("含開始、不含結束", () => {
    expect(coversMinute("10:30", "14:30", at(10, 30))).toBe(true);
    expect(coversMinute("10:30:00", "14:30:00", at(14, 29))).toBe(true);
    expect(coversMinute("10:30", "14:30", at(14, 30))).toBe(false);
  });
});

describe("pickOnDuty", () => {
  const shifts = [
    { staffId: "evening", startsAt: "14:30", endsAt: "22:30" },
    { staffId: "midday", startsAt: "10:30", endsAt: "16:30" },
    { staffId: "morning", startsAt: "10:30", endsAt: "14:30" }
  ];
  const idsAt = (minute: number) => pickOnDuty(shifts, minute).map((shift) => shift.staffId);

  it("跨班別依時間判定,依開始時間與人員排序", () => {
    expect(idsAt(at(12))).toEqual(["midday", "morning"]);
    expect(idsAt(at(14, 30))).toEqual(["midday", "evening"]);
    expect(idsAt(at(18))).toEqual(["evening"]);
    expect(idsAt(at(9))).toEqual([]);
  });

  it("同一人有重疊班次時只算一次", () => {
    const duplicated = [...shifts, { staffId: "midday", startsAt: "10:00", endsAt: "13:00" }];
    expect(pickOnDuty(duplicated, at(12)).map((shift) => shift.staffId)).toEqual([
      "midday",
      "morning"
    ]);
  });
});
