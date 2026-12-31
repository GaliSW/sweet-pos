import { ManagerShell } from "@/components/shared/ManagerShell";
import { SchedulePlanner } from "@/components/manager/SchedulePlanner";

export default function ManagerSchedulePage() {
  return (
    <ManagerShell>
      <section className="section-title">
        <div>
          <h1>月排班</h1>
          <p>班別、預設時間與人數上限可在「班別」頁調整。</p>
        </div>
      </section>

      <SchedulePlanner />
    </ManagerShell>
  );
}
