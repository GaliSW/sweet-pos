import { describe, expect, it } from "vitest";
import { fetchAllPages } from "@/lib/backend/fetch-all-pages";

// 模擬 PostgREST:單次最多回 1000 筆且不報錯
function source(total: number, failAt?: number) {
  const calls: number[] = [];
  const rows = Array.from({ length: total }, (_, index) => index);

  return {
    calls,
    build: () => ({
      range: async (from: number, to: number) => {
        calls.push(from);
        if (from === failAt) return { data: null, error: { message: "boom" } };
        return { data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null };
      }
    })
  };
}

describe("fetchAllPages", () => {
  it.each([0, 999, 1000, 1001, 2500])("%i 筆全部讀完且不重複", async (total) => {
    const { build } = source(total);
    const result = await fetchAllPages(build);

    expect(result.error).toBeNull();
    expect(new Set(result.data).size).toBe(total);
    expect(result.data).toHaveLength(total);
  });

  it("任何一頁失敗都要回報錯誤", async () => {
    const { build, calls } = source(2500, 1000);
    const result = await fetchAllPages(build);

    expect(result.error).toEqual({ message: "boom" });
    expect(calls).toEqual([0, 1000]);
  });
});
