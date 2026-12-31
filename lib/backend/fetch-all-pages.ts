const PAGE_SIZE = 1000;

// PostgREST 超過 max_rows 會直接截斷且不報錯(正式區上限 1000),
// 資料一多就會靜默少算。這裡逐頁撈到不滿一頁為止;查詢必須有固定排序,否則分頁會錯位。
export async function fetchAllPages<Row>(
  build: () => {
    range: (
      from: number,
      to: number
    ) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }>;
  }
): Promise<{ data: Row[]; error: { message: string } | null }> {
  const rows: Row[] = [];

  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await build().range(offset, offset + PAGE_SIZE - 1);

    if (error) return { data: rows, error };

    const page = data ?? [];
    rows.push(...page);

    if (page.length < PAGE_SIZE) break;
  }

  return { data: rows, error: null };
}
