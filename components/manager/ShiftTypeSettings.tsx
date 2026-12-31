"use client";

import { useEffect, useState } from "react";
import {
  defaultScheduleSettings,
  type ScheduleSettings,
  type ShiftTypeOption
} from "@/lib/domain/shift-rules";

const emptyDraft = { name: "", startsAt: "10:30", endsAt: "16:30", isRequired: false };

export function ShiftTypeSettings() {
  const [types, setTypes] = useState<ShiftTypeOption[]>([]);
  const [settings, setSettings] = useState<ScheduleSettings>(defaultScheduleSettings);
  const [maxStaff, setMaxStaff] = useState("");
  const [draft, setDraft] = useState(emptyDraft);
  const [status, setStatus] = useState("讀取班別中...");
  const [saving, setSaving] = useState(true);

  useEffect(() => {
    void loadAll();
  }, []);

  // 設定讀取成功前維持 saving,避免把畫面上的預設值存回去
  async function loadAll() {
    const [typesResult, settingsResult] = await Promise.all([
      request("/api/shift-types"),
      request("/api/schedule-settings")
    ]);

    if (!typesResult.ok || !settingsResult.ok) {
      setStatus(typesResult.error ?? settingsResult.error ?? "讀取失敗");
      return;
    }

    setTypes(typesResult.data.shiftTypes);
    setSettings(settingsResult.data.settings);
    setMaxStaff(String(settingsResult.data.settings.maxConcurrentStaff));
    setStatus(typesResult.data.source === "supabase" ? "班別已同步" : "Demo 模式");
    setSaving(false);
  }

  async function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string) {
    setSaving(true);
    const result = await action();

    if (!result.ok) {
      setStatus(result.error ?? "儲存失敗");
      setSaving(false);
      return false;
    }

    await loadAll();
    setStatus(success);
    return true;
  }

  async function saveSettings() {
    await run(
      () =>
        request("/api/schedule-settings", "PATCH", {
          splitEnabled: settings.splitEnabled,
          maxConcurrentStaff: Number(maxStaff)
        }),
      "排班設定已更新"
    );
  }

  async function addType() {
    if (await run(() => request("/api/shift-types", "POST", draft), "班別已新增")) {
      setDraft(emptyDraft);
    }
  }

  async function moveType(index: number, direction: -1 | 1) {
    const current = types[index];
    const other = types[index + direction];
    if (!other) return;

    await run(async () => {
      const first = await request("/api/shift-types", "PATCH", {
        ...current,
        sortOrder: other.sortOrder
      });
      if (!first.ok) return first;

      return request("/api/shift-types", "PATCH", { ...other, sortOrder: current.sortOrder });
    }, "班別排序已更新");
  }

  function editLocal(code: string, partial: Partial<ShiftTypeOption>) {
    setTypes((current) =>
      current.map((type) => (type.code === code ? { ...type, ...partial } : type))
    );
  }

  return (
    <>
      <section className="section-title">
        <div>
          <h1>班別設定</h1>
          <p>修改預設時間只影響之後新排的班；停用班別不會影響已排的班表。</p>
        </div>
        <span className="pill">{status}</span>
      </section>

      <section className="content-grid">
        <article className="panel data-card type-settings" style={{ gridColumn: "1 / -1" }}>
          <h2>班別清單</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>順序</th>
                  <th>名稱</th>
                  <th>開始</th>
                  <th>結束</th>
                  <th className="check-cell">必排</th>
                  <th>狀態</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {types.map((type, index) => (
                  <tr key={type.code}>
                    <td>
                      <div className="order-buttons">
                        <button
                          aria-label="上移"
                          className="secondary-action"
                          disabled={saving || index === 0}
                          onClick={() => moveType(index, -1)}
                          type="button"
                        >
                          ↑
                        </button>
                        <button
                          aria-label="下移"
                          className="secondary-action"
                          disabled={saving || index === types.length - 1}
                          onClick={() => moveType(index, 1)}
                          type="button"
                        >
                          ↓
                        </button>
                      </div>
                    </td>
                    <td>
                      <input
                        aria-label="班別名稱"
                        type="text"
                        value={type.name}
                        onChange={(event) => editLocal(type.code, { name: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${type.name}開始時間`}
                        type="time"
                        value={type.startsAt}
                        onChange={(event) => editLocal(type.code, { startsAt: event.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`${type.name}結束時間`}
                        type="time"
                        value={type.endsAt}
                        onChange={(event) => editLocal(type.code, { endsAt: event.target.value })}
                      />
                    </td>
                    <td className="check-cell">
                      <input
                        aria-label={`${type.name}必排`}
                        checked={type.isRequired}
                        onChange={(event) =>
                          editLocal(type.code, { isRequired: event.target.checked })
                        }
                        type="checkbox"
                      />
                    </td>
                    <td>
                      <select
                        aria-label={`${type.name}狀態`}
                        value={type.isActive ? "active" : "inactive"}
                        onChange={(event) =>
                          editLocal(type.code, { isActive: event.target.value === "active" })
                        }
                      >
                        <option value="active">啟用</option>
                        <option value="inactive">停用</option>
                      </select>
                    </td>
                    <td>
                      <button
                        className="primary-action slim"
                        disabled={saving}
                        onClick={() =>
                          run(
                            () => request("/api/shift-types", "PATCH", type),
                            `「${type.name}」已更新`
                          )
                        }
                        type="button"
                      >
                        儲存
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </article>

        <article className="panel data-card form-stack type-settings">
          <h2>共班規則</h2>
          <div className="check-options">
            <label className="check-chip">
              <input
                checked={settings.splitEnabled}
                onChange={(event) =>
                  setSettings({ ...settings, splitEnabled: event.target.checked })
                }
                type="checkbox"
              />
              共班時由在班人員均分業績（關閉後全歸登記者）
            </label>
          </div>
          <label className="field">
            <span>同一櫃位同時段人數上限</span>
            <input
              min={1}
              step={1}
              type="number"
              value={maxStaff}
              onChange={(event) => setMaxStaff(event.target.value)}
            />
            <span>上限只在發布班表時檢查；已發布的班次仍由所有在班人員均分。</span>
          </label>
          <div className="form-actions">
            <button
              className="primary-action slim"
              disabled={saving}
              onClick={saveSettings}
              type="button"
            >
              儲存共班規則
            </button>
          </div>
        </article>

        <article className="panel data-card form-stack type-settings">
          <h2>新增班別</h2>
          <label className="field">
            <span>班別名稱</span>
            <input
              placeholder="例如：假日支援"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <div className="field-row">
            <label className="field">
              <span>開始時間</span>
              <input
                type="time"
                value={draft.startsAt}
                onChange={(event) => setDraft({ ...draft, startsAt: event.target.value })}
              />
            </label>
            <label className="field">
              <span>結束時間</span>
              <input
                type="time"
                value={draft.endsAt}
                onChange={(event) => setDraft({ ...draft, endsAt: event.target.value })}
              />
            </label>
          </div>
          <div className="check-options">
            <label className="check-chip">
              <input
                checked={draft.isRequired}
                onChange={(event) => setDraft({ ...draft, isRequired: event.target.checked })}
                type="checkbox"
              />
              必排（沒排人時計入未排提醒）
            </label>
          </div>
          <div className="form-actions">
            <button
              className="primary-action slim"
              disabled={saving}
              onClick={addType}
              type="button"
            >
              新增班別
            </button>
          </div>
        </article>
      </section>
    </>
  );
}

async function request(url: string, method = "GET", body?: unknown) {
  try {
    const response = await fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    });

    return await response.json();
  } catch {
    return { ok: false, error: "連線失敗，請稍後再試" };
  }
}
