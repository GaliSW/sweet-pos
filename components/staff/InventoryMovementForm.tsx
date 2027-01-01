"use client";

import type { FormEvent, TouchEvent as ReactTouchEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CreateInventoryMovementInput,
  InventoryMovementType,
  InventoryMovementTypeOption
} from "@/lib/backend/api-types";
import { defaultInventoryMovementTypes, SALE_MOVEMENT_CODE } from "@/lib/domain/inventory";
import { counters as fallbackCounters, products as fallbackProducts } from "@/lib/domain/sample-data";
import { PurchaseModal } from "@/components/shared/PurchaseModal";
import { COUNTER_CHANGED_EVENT, getSelectedCounterId } from "@/lib/shared/counter-preference";

type ItemOption = {
  key: string;
  productId: string | null;
  flavorId: string | null;
  label: string;
};

type InventoryMovement = {
  id: string;
  counterName: string;
  itemKey: string;
  itemName: string;
  itemSpec: string;
  movementType: InventoryMovementType;
  movementLabel: string;
  quantity: number;
  countedQuantity: number | null;
  note: string | null;
  createdById: string;
  createdByName: string;
  createdAt: string;
  updatedByName: string;
};

type InventorySummary = {
  counterName: string;
  itemKey: string;
  productId: string | null;
  flavorId: string | null;
  itemName: string;
  itemSpec: string;
  stock: number;
};

const fallbackItems: ItemOption[] = fallbackProducts
  .filter((product) => product.category === "bag")
  .map((product) => ({
    key: `product:${product.id}`,
    productId: product.id,
    flavorId: null,
    label: `${product.name}（${product.spec}）`
  }));

export function InventoryMovementForm() {
  const [items, setItems] = useState<ItemOption[]>(fallbackItems);
  const [counters, setCounters] = useState(fallbackCounters);
  const [movements, setMovements] = useState<InventoryMovement[]>([]);
  const [movementTypes, setMovementTypes] = useState<InventoryMovementTypeOption[]>(
    defaultInventoryMovementTypes
  );
  const [summary, setSummary] = useState<InventorySummary[]>([]);
  const [movementType, setMovementType] = useState<InventoryMovementType>("opening_count");
  const [itemKey, setItemKey] = useState(fallbackItems[0]?.key ?? "");
  const [counterId, setCounterId] = useState("");
  // 切換櫃位後,前一個櫃位較晚回來的結果不可覆蓋目前櫃位
  const latestCounterRef = useRef("");
  const [quantity, setQuantity] = useState("0");
  const [countedQuantity, setCountedQuantity] = useState("");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("讀取庫存資料中...");
  const [submitting, setSubmitting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  // 庫存摘要拖曳排序中的列;ref 供觸控結束時讀取最新順序
  const [dragKey, setDragKey] = useState<string | null>(null);
  const summaryRef = useRef<InventorySummary[]>([]);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [recordSearch, setRecordSearch] = useState("");
  const [recordType, setRecordType] = useState<"all" | InventoryMovementType>("all");
  const [me, setMe] = useState<{ id: string; role: "staff" | "manager" } | null>(null);

  const currentType = movementTypes.find((type) => type.code === movementType);
  const requiresCount = currentType?.direction === "count";
  const requiresNote = Boolean(currentType?.noteRequired);
  // 紀錄篩選列出所有手動類型(含已停用,舊紀錄仍要能篩);新增表單只列啟用中的,
  // 編輯舊紀錄時保留它原本的類型讓下拉能正確顯示。
  const recordTypeOptions = movementTypes.filter((type) => type.code !== SALE_MOVEMENT_CODE);
  const formTypeOptions = recordTypeOptions.filter(
    (type) => type.isActive || (editingId && type.code === movementType)
  );

  useEffect(() => {
    setCounterId(getSelectedCounterId());

    const onCounterChanged = (event: Event) => {
      setCounterId((event as CustomEvent<string>).detail);
    };

    window.addEventListener(COUNTER_CHANGED_EVENT, onCounterChanged);
    void loadCatalog();

    return () => window.removeEventListener(COUNTER_CHANGED_EVENT, onCounterChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    latestCounterRef.current = counterId;
    setMovements([]);
    setSummary([]);
    if (counterId) void loadInventory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counterId]);

  useEffect(() => {
    if (requiresCount) setQuantity("0");
  }, [requiresCount]);

  const filteredMovements = useMemo(() => {
    const keyword = recordSearch.trim().toLowerCase();

    return movements.filter((movement) => {
      if (recordType !== "all" && movement.movementType !== recordType) return false;
      if (!keyword) return true;

      return [movement.itemName, movement.movementLabel, movement.note ?? "", movement.createdByName]
        .join(" ")
        .toLowerCase()
        .includes(keyword);
    });
  }, [movements, recordSearch, recordType]);
  const currentCounterName =
    counters.find((counter) => counter.id === counterId)?.name ?? counters[0]?.name ?? "";

  async function loadCatalog() {
    const [catalogResult, meResult, typesResult] = await Promise.all([
      fetch("/api/catalog").then((response) => response.json()),
      fetch("/api/me")
        .then((response) => response.json())
        .catch(() => null),
      fetch("/api/inventory-movement-types")
        .then((response) => response.json())
        .catch(() => null)
    ]);

    if (meResult?.ok) {
      setMe({ id: meResult.data.id, role: meResult.data.role });
    }

    if (typesResult?.ok) {
      setMovementTypes(typesResult.data.movementTypes ?? defaultInventoryMovementTypes);
    }

    if (!catalogResult.ok) return;

    const data = catalogResult.data;
    setCounters(data.counters ?? fallbackCounters);
    setCounterId((current) => current || data.counters?.[0]?.id || "");

    if (data.source !== "supabase") return;

    // 可管庫存的商品:袋裝 + 固定口味禮盒(自選禮盒扣的是口味庫存,不在此列)
    const selectModeIds = new Set(
      (data.giftRules ?? [])
        .filter((rule: { selection_mode: string }) => rule.selection_mode === "select")
        .map((rule: { product_id: string }) => rule.product_id)
    );

    const nextItems: ItemOption[] = [
      ...(data.products ?? [])
        .filter(
          (product: { id: string; category: string; stock_source_product_id?: string | null }) =>
            !product.stock_source_product_id &&
            (product.category === "bag" || !selectModeIds.has(product.id))
        )
        .map((product: { id: string; category: string; name: string; spec: string }) => ({
          key: `product:${product.id}`,
          productId: product.id,
          flavorId: null,
          label: `${product.name}（${product.spec}${product.category === "gift_box" ? "・禮盒" : ""}）`
        })),
      ...(data.flavors ?? []).map((flavor: { id: string; name: string; spec: string }) => ({
        key: `flavor:${flavor.id}`,
        productId: null,
        flavorId: flavor.id,
        label: `${flavor.name}（${flavor.spec}・禮盒口味）`
      }))
    ];

    setItems(nextItems);
    setItemKey((current) =>
      nextItems.some((item) => item.key === current) ? current : nextItems[0]?.key ?? ""
    );
  }

  async function loadInventory() {
    const response = await fetch(`/api/inventory?counterId=${counterId}`);
    const result = await response.json();

    if (latestCounterRef.current !== counterId) return;

    if (!result.ok) {
      setStatus(result.error);
      return;
    }

    setMovements(result.data.movements ?? []);
    setSummary(result.data.summary ?? []);
    setStatus(result.data.source === "supabase" ? "已連線本地資料庫" : "Demo 模式");
  }

  useEffect(() => {
    summaryRef.current = summary;
  }, [summary]);

  // 手機觸控:按住 ⠿ 把手上下滑即時換位,放開儲存
  function handleTouchMove(event: ReactTouchEvent) {
    if (!dragKey) return;

    const touch = event.touches[0];
    const element = document.elementFromPoint(touch.clientX, touch.clientY);
    const targetKey = element?.closest("tr[data-item-key]")?.getAttribute("data-item-key");

    if (!targetKey || targetKey === dragKey) return;

    setSummary((current) => {
      const rows = [...current];
      const from = rows.findIndex((row) => row.itemKey === dragKey);
      const to = rows.findIndex((row) => row.itemKey === targetKey);

      if (from < 0 || to < 0) return current;

      const [moved] = rows.splice(from, 1);
      rows.splice(to, 0, moved);
      return rows;
    });
  }

  function handleTouchEnd() {
    if (!dragKey) return;

    setDragKey(null);
    void persistSortOrder(summaryRef.current);
  }

  // 拖曳調整庫存摘要順序:順序存於商品/口味(全店共用),POS 與品項清單同步套用
  function handleSortDrop(targetKey: string) {
    if (!dragKey || dragKey === targetKey) {
      setDragKey(null);
      return;
    }

    const rows = [...summary];
    const from = rows.findIndex((row) => row.itemKey === dragKey);
    const to = rows.findIndex((row) => row.itemKey === targetKey);

    setDragKey(null);

    if (from < 0 || to < 0) return;

    const [moved] = rows.splice(from, 1);
    rows.splice(to, 0, moved);
    setSummary(rows);
    void persistSortOrder(rows);
  }

  async function persistSortOrder(rows: InventorySummary[]) {
    const response = await fetch("/api/inventory/sort", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: rows.map((row) => ({ productId: row.productId, flavorId: row.flavorId }))
      })
    });
    const result = await response.json();

    setStatus(result.ok ? "排序已儲存（POS 與品項清單同步套用）" : result.error);
  }

  function canEdit(movement: InventoryMovement) {
    if (!me) return false;
    if (me.role === "manager") return true;
    return movement.createdById === me.id;
  }

  function startEdit(movement: InventoryMovement) {
    setRecordsOpen(false); // 關閉紀錄彈窗,回到表單編輯
    setEditingId(movement.id);
    setMovementType(movement.movementType);
    setItemKey(movement.itemKey);
    setQuantity(String(Math.abs(movement.quantity)));
    setCountedQuantity(movement.countedQuantity == null ? "" : String(movement.countedQuantity));
    setNote(movement.note ?? "");
  }

  function cancelEdit() {
    setEditingId(null);
    setQuantity("0");
    setCountedQuantity("");
    setNote("");
  }

  async function deleteMovement(movement: InventoryMovement) {
    if (!window.confirm(`確定刪除這筆「${movement.movementLabel} / ${movement.itemName}」紀錄？`)) {
      return;
    }

    setSubmitting(true);
    const response = await fetch("/api/inventory", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ movementId: movement.id })
    });
    const result = await response.json();
    setSubmitting(false);

    if (!result.ok) {
      setStatus(result.error);
      return;
    }

    setStatus("紀錄已刪除");
    if (editingId === movement.id) cancelEdit();
    await loadInventory();
  }

  async function submitMovement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setStatus("儲存中...");

    const item = items.find((candidate) => candidate.key === itemKey);

    let response: Response;

    if (editingId) {
      response = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          movementId: editingId,
          action: "update",
          movementType,
          quantity: Number(quantity),
          countedQuantity: countedQuantity === "" ? null : Number(countedQuantity),
          note
        })
      });
    } else {
      const payload: CreateInventoryMovementInput = {
        counterId,
        productId: item?.productId,
        flavorId: item?.flavorId,
        movementType,
        quantity: Number(quantity),
        countedQuantity: countedQuantity === "" ? null : Number(countedQuantity),
        note
      };

      response = await fetch("/api/inventory", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
    }

    const result = await response.json();

    setSubmitting(false);

    if (!result.ok) {
      setStatus(result.error);
      return;
    }

    setStatus(editingId ? "紀錄已更新" : "庫存異動已儲存");
    setEditingId(null);
    setNote("");
    setCountedQuantity("");
    setQuantity(requiresCount ? "0" : "1");
    await loadInventory();
  }

  return (
    <section className="content-grid">
      <form className="panel data-card inventory-form" onSubmit={submitMovement}>
        <div className="panel-header">
          <h2>{editingId ? "編輯異動紀錄" : "新增異動"}</h2>
          <div className="toolbar">
            <button
              className="secondary-action"
              onClick={() => setRecordsOpen(true)}
              type="button"
            >
              最近紀錄
            </button>
            <button
              className="secondary-action"
              onClick={() => setPurchaseOpen(true)}
              type="button"
            >
              進貨
            </button>
          </div>
        </div>
        <label className="field">
          <span>櫃位（由上方「目前櫃位」決定）</span>
          <input disabled value={currentCounterName} />
        </label>
        <label className="field">
          <span>異動類型</span>
          <select
            value={movementType}
            onChange={(event) => setMovementType(event.target.value as InventoryMovementType)}
          >
            {formTypeOptions.map((option) => (
              <option key={option.code} value={option.code}>
                {option.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>品項（袋裝商品或禮盒口味）</span>
          <select
            disabled={Boolean(editingId)}
            value={itemKey}
            onChange={(event) => setItemKey(event.target.value)}
          >
            {items.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <div className="field-row">
          <label className="field">
            <span>異動數量</span>
            <input
              disabled={requiresCount}
              inputMode="numeric"
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
            />
            <small>盤點不需填異動量；扣庫存的類型（如試吃、報廢）會自動轉成負數。</small>
          </label>
          <label className="field">
            <span>實際盤點庫存{requiresCount ? "" : "（可留空）"}</span>
            <input
              inputMode="numeric"
              placeholder={requiresCount ? "必填" : "非盤點異動可留空"}
              value={countedQuantity}
              onChange={(event) => setCountedQuantity(event.target.value)}
            />
            <small>開班、交班與下班盤點一定要填目前架上實際數量。</small>
          </label>
        </div>
        <label className="field">
          <span>原因 / 備註{requiresNote ? "（必填）" : ""}</span>
          <input
            placeholder="例如：顧客試吃、包裝破損、倉庫補貨、盤點差異"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <div className="form-actions">
          {editingId ? (
            <button className="secondary-action" onClick={cancelEdit} type="button">
              取消編輯
            </button>
          ) : null}
          <button className="primary-action" disabled={submitting} type="submit">
            {submitting ? "儲存中" : editingId ? "更新紀錄" : "儲存異動"}
          </button>
        </div>
        <p className="form-status">{status}</p>
      </form>

      <section className="panel data-card">
        <div className="panel-header">
          <h2>庫存摘要</h2>
          <span className="pill">拖曳列可自訂排序</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>櫃位</th>
                <th>品項</th>
                <th>推估庫存</th>
              </tr>
            </thead>
            <tbody>
              {summary.map((row) => (
                <tr
                  className={`drag-row ${dragKey === row.itemKey ? "dragging" : ""}`}
                  data-item-key={row.itemKey}
                  draggable
                  key={row.itemKey}
                  onDragEnd={() => setDragKey(null)}
                  onDragOver={(event) => event.preventDefault()}
                  onDragStart={() => setDragKey(row.itemKey)}
                  onDrop={() => handleSortDrop(row.itemKey)}
                >
                  <td>{row.counterName}</td>
                  <td>
                    <span
                      aria-hidden
                      className="drag-handle"
                      onTouchEnd={handleTouchEnd}
                      onTouchMove={handleTouchMove}
                      onTouchStart={() => setDragKey(row.itemKey)}
                    >
                      ⠿
                    </span>
                    {row.itemName}（{row.itemSpec}）
                  </td>
                  <td>
                    <span className={row.stock <= 10 ? "status warn" : "status"}>{row.stock}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {recordsOpen ? (
        <div className="modal-backdrop" onClick={() => setRecordsOpen(false)} role="presentation">
          <section
            aria-label={`${currentCounterName} 庫存異動紀錄`}
            className="modal order-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="panel-header">
              <div>
                <h2>{currentCounterName} 異動紀錄</h2>
                <p>共 {filteredMovements.length} 筆</p>
              </div>
              <button
                aria-label="關閉紀錄"
                className="icon-btn"
                onClick={() => setRecordsOpen(false)}
                type="button"
              >
                <svg
                  aria-hidden="true"
                  fill="none"
                  height="18"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeWidth="2.2"
                  viewBox="0 0 24 24"
                  width="18"
                >
                  <path d="M5 5l14 14M19 5L5 19" />
                </svg>
              </button>
            </div>
            <div className="order-modal-body">
              <div className="toolbar">
                <label className="field compact">
                  <span>搜尋</span>
                  <input
                    placeholder="品項、備註、人員"
                    value={recordSearch}
                    onChange={(event) => setRecordSearch(event.target.value)}
                  />
                </label>
                <label className="field compact">
                  <span>類型</span>
                  <select
                    value={recordType}
                    onChange={(event) =>
                      setRecordType(event.target.value as "all" | InventoryMovementType)
                    }
                  >
                    <option value="all">全部</option>
                    {recordTypeOptions.map((option) => (
                      <option key={option.code} value={option.code}>
                        {option.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>時間</th>
                      <th>類型</th>
                      <th>品項</th>
                      <th>數量</th>
                      <th>備註</th>
                      <th>建立 / 更新</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMovements.map((movement) => (
                      <tr key={movement.id}>
                        <td>{formatTime(movement.createdAt)}</td>
                        <td>{movement.movementLabel}</td>
                        <td>{movement.itemName}</td>
                        <td>{movement.countedQuantity ?? movement.quantity}</td>
                        <td>{movement.note ?? "-"}</td>
                        <td>
                          {movement.createdByName}
                          {movement.updatedByName ? `（${movement.updatedByName} 更新）` : ""}
                        </td>
                        <td>
                          {canEdit(movement) ? (
                            <div className="toolbar">
                              <button
                                className="secondary-action"
                                onClick={() => startEdit(movement)}
                                type="button"
                              >
                                編輯
                              </button>
                              <button
                                className="secondary-action"
                                disabled={submitting}
                                onClick={() => deleteMovement(movement)}
                                type="button"
                              >
                                刪除
                              </button>
                            </div>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                    {filteredMovements.length === 0 ? (
                      <tr>
                        <td colSpan={7}>沒有符合條件的紀錄</td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="modal-actions">
              <button
                className="secondary-action"
                onClick={() => setRecordsOpen(false)}
                type="button"
              >
                關閉
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {purchaseOpen ? (
        <PurchaseModal
          counterId={counterId}
          counterName={currentCounterName}
          onClose={() => setPurchaseOpen(false)}
          onSaved={(message) => {
            setPurchaseOpen(false);
            setStatus(message);
            void loadInventory();
          }}
        />
      ) : null}
    </section>
  );
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}
