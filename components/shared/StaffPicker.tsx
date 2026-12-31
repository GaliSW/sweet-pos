"use client";

export type StaffRef = { id: string; name: string };

// 可加入任意人數的人員清單;已停用的人員不在 options 內,仍會依 value 顯示。
export function StaffPicker({
  label,
  options,
  value,
  onChange
}: {
  label: string;
  options: StaffRef[];
  value: StaffRef[];
  onChange: (next: StaffRef[]) => void;
}) {
  const available = options.filter((option) => !value.some((staff) => staff.id === option.id));

  return (
    <div className="field staff-picker">
      <span>{label}</span>
      {value.length > 0 ? (
        <ul>
          {value.map((staff) => (
            <li key={staff.id}>
              {staff.name}
              <button
                aria-label={`移除 ${staff.name}`}
                onClick={() => onChange(value.filter((current) => current.id !== staff.id))}
                type="button"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <select
        aria-label={`${label}：加入人員`}
        disabled={available.length === 0}
        value=""
        onChange={(event) => {
          const staff = options.find((option) => option.id === event.target.value);
          if (staff) onChange([...value, staff]);
        }}
      >
        <option value="">＋ 加入人員</option>
        {available.map((staff) => (
          <option key={staff.id} value={staff.id}>
            {staff.name}
          </option>
        ))}
      </select>
    </div>
  );
}
