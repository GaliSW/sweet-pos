import { relationDisplayName } from "@/lib/backend/query-helpers";

export type OrderSeller = { id: string; name: string };

// 對應 select:sellers:order_sellers(seller_id, position, profiles(display_name))
export function mapOrderSellers(value: unknown): OrderSeller[] {
  const rows = (value ?? []) as Array<{
    seller_id: string;
    position: number;
    profiles: unknown;
  }>;

  return [...rows]
    .sort((left, right) => left.position - right.position)
    .map((row) => ({ id: row.seller_id, name: relationDisplayName(row.profiles) }));
}

export function joinSellerNames(sellers: OrderSeller[]): string {
  return sellers.map((seller) => seller.name).join("、");
}
