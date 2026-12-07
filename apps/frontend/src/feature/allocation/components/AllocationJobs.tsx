"use client";

import { useEffect, useRef, useState } from "react";
import Button from "@/components/ui/Button";
import ConfirmationDialog from "@/components/ui/ConfirmationDialog";
import { formatWalletMoney } from "../lib/allocationWallet";

const labels = {
  queued: "รอดำเนินการ", running: "กำลังแบ่ง", failed: "หยุดชั่วคราว",
  completed: "แบ่งครบแล้ว", cancelled_remaining: "ยกเลิกส่วนที่เหลือแล้ว",
  reversal_failed: "หยุดแล้ว แต่ยังย้อนเงินไม่สำเร็จ", reversed: "ยกเลิกทั้งหมดแล้ว",
  reversing: "กำลังย้อนเงิน",
};
const itemLabels = { pending: "ยังไม่แบ่ง", completed: "โอนแล้ว", cancelled: "ยกเลิกแล้ว", reversed: "ย้อนแล้ว" };
const failures: Record<string, string> = {
  insufficient_balance: "ยอดต้นทางไม่เพียงพอ",
  wallet_unavailable: "กระเป๋าหรือรายการที่เกี่ยวข้องไม่พร้อมใช้งาน",
  processing_failed: "แบ่งเงินไม่สำเร็จ สามารถกดทำต่อได้",
  reversal_failed: "ยังไม่สามารถย้อนเงินได้ กรุณาลองย้อนอีกครั้ง",
};
type Job = {
  id: string; state: keyof typeof labels; sourceName: string; amount: string;
  completedAmount: string; pendingAmount: string;
  failureCode: string | null;
  destinations: Array<{ position: number; name: string; amount: string; state: keyof typeof itemLabels }>;
};
type Action = "resume" | "cancel-remaining" | "reverse-all";

export default function AllocationJobs({ revision, onBalanceChanged }: {
  revision: number;
  onBalanceChanged: () => unknown;
}) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [confirmation, setConfirmation] = useState<{ job: Job; action: Exclude<Action, "resume"> }>();
  const last = useRef<string | null>(null);
  const notify = useRef(onBalanceChanged);
  useEffect(() => { notify.current = onBalanceChanged; }, [onBalanceChanged]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      let retry = true;
      try {
        const response = await fetch("/api/allocation-jobs", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("โหลดงานแบ่งเงินไม่สำเร็จ");
        const data: Job[] = await response.json();
        if (controller.signal.aborted) return;
        const signature = JSON.stringify(data.map((job) => [job.id, job.destinations.map((item) => item.state)]));
        if (last.current !== null && last.current !== signature) void notify.current();
        last.current = signature;
        setJobs(data);
        setError("");
        retry = data.some((job) => ["running", "queued", "reversing"].includes(job.state));
      } catch {
        if (!controller.signal.aborted) setError("โหลดงานแบ่งเงินไม่สำเร็จ");
      } finally {
        if (!controller.signal.aborted && retry) timer = setTimeout(load, 2000);
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision, refresh]);

  async function act(job: Job, action: Action) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/allocation-jobs/${job.id}/${action}`, { method: "POST" });
      if (!response.ok) throw new Error();
      setConfirmation(undefined);
      setRefresh((value) => value + 1);
    } catch {
      setError("ส่งคำสั่งไม่สำเร็จ กรุณาตรวจสอบสถานะก่อนลองอีกครั้ง");
      setRefresh((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="งานแบ่งเงิน" className="space-y-3">
      <h2 className="text-lg font-semibold">งานแบ่งเงิน</h2>
      {error && <p role="alert">{error}</p>}
      {jobs.map((job) => {
        const completed = job.destinations.filter((item) => item.state === "completed").length;
        const pending = job.destinations.filter((item) => item.state === "pending").length;
        return (
          <article key={job.id} className="space-y-3 rounded-md border border-slate-200 p-4 dark:border-slate-700">
            <div className="flex flex-wrap justify-between gap-2">
              <h3 className="font-semibold">{job.sourceName} · {formatWalletMoney(job.amount)}</h3>
              <p role="status">{labels[job.state]} · โอนสำเร็จ {completed}/{job.destinations.length}</p>
            </div>
            <p className="text-sm">แบ่งแล้ว {formatWalletMoney(job.completedAmount)} · เหลือ {formatWalletMoney(job.pendingAmount)}</p>
            <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-700">
              {job.destinations.map((item) => (
                <li key={item.position} className="flex flex-wrap justify-between gap-1 py-2">
                  <span>{item.position}. {item.name} · {formatWalletMoney(item.amount)}</span>
                  <span>{itemLabels[item.state]}</span>
                </li>
              ))}
            </ul>
            {job.failureCode && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{failures[job.failureCode] ?? "ดำเนินการไม่สำเร็จ"}</p>}
            <div className="flex flex-wrap gap-2">
              {job.state === "failed" && <Button disabled={busy} onClick={() => void act(job, "resume")}>ทำต่ออีก {pending} กระเป๋า</Button>}
              {pending > 0 && <Button variant="secondary" disabled={busy} onClick={() => { setError(""); setConfirmation({ job, action: "cancel-remaining" }); }}>ยกเลิกส่วนที่เหลือ</Button>}
              {job.state !== "reversed" && job.state !== "reversing" && (pending > 0 || completed > 0 || job.state === "reversal_failed") && (
                <Button variant="danger" disabled={busy} onClick={() => { setError(""); setConfirmation({ job, action: "reverse-all" }); }}>ยกเลิกทั้งหมด</Button>
              )}
            </div>
          </article>
        );
      })}
      {confirmation && <ConfirmationDialog
        isOpen
        title={confirmation.action === "reverse-all" ? "ยกเลิกทั้งหมด" : "ยกเลิกส่วนที่เหลือ"}
        confirmText="ยืนยันการยกเลิก"
        message={confirmation.action === "reverse-all"
          ? `ยอดที่โอนแล้วตอนนี้ ${formatWalletMoney(confirmation.job.completedAmount)} จะย้อนทุกรายการที่สำเร็จก่อนหยุดงาน ยอดปลายทางอาจติดลบ`
          : "หยุดแบ่งเงินส่วนที่เหลือ โดยไม่ย้อนรายการที่โอนสำเร็จแล้ว"}
        isLoading={busy}
        error={error}
        onConfirm={() => void act(confirmation.job, confirmation.action)}
        onCancel={() => setConfirmation(undefined)}
      />}
    </section>
  );
}
