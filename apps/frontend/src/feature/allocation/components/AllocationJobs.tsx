"use client";

import { useEffect, useRef, useState } from "react";
import Button from "@/components/ui/Button";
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

export default function AllocationJobs({ revision, onBalanceChanged, jobId, onClose, onReversed, confirmDeletion, deletionStarted }: {
  revision: number;
  onBalanceChanged: () => unknown;
  jobId?: string;
  onClose?: () => void;
  onReversed?: () => void;
  confirmDeletion?: boolean;
  deletionStarted?: boolean;
}) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [confirmation, setConfirmation] = useState<{ jobId: string; action: Exclude<Action, "resume"> } | undefined>(
    confirmDeletion && !deletionStarted && jobId ? { jobId, action: "reverse-all" } : undefined,
  );
  const confirmationJob = jobs.find((job) => job.id === confirmation?.jobId);
  const last = useRef<string | null>(null);
  const awaitingReversal = useRef(Boolean(deletionStarted));
  const reversedCallback = useRef(onReversed);
  useEffect(() => { reversedCallback.current = onReversed; }, [onReversed]);
  const notify = useRef(onBalanceChanged);
  useEffect(() => { notify.current = onBalanceChanged; }, [onBalanceChanged]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      let retry = true;
      try {
        const response = await fetch(jobId ? `/api/allocation-jobs/${jobId}` : "/api/allocation-jobs", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("โหลดงานแบ่งเงินไม่สำเร็จ");
        const result = await response.json();
        const data: Job[] = jobId ? [result as Job] : result as Job[];
        if (controller.signal.aborted) return;
        if (jobId && awaitingReversal.current && data[0]?.state === "reversed") {
          awaitingReversal.current = false;
          void notify.current();
          reversedCallback.current?.();
          return;
        }
        if (jobId && data[0]?.state === "reversal_failed") awaitingReversal.current = false;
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
  }, [revision, refresh, jobId]);

  async function act(job: Job, action: Action) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/allocation-jobs/${job.id}/${action}`, { method: "POST" });
      if (!response.ok) throw new Error();
      if (jobId && action === "reverse-all") awaitingReversal.current = true;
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
      {!jobId && <h2 className="text-lg font-semibold">งานแบ่งเงิน</h2>}
      {jobId && jobs.length === 0 && !error && <p role="status">กำลังโหลดสถานะการจัดสรร...</p>}
      {error && <p role="alert">{error}</p>}
      {!confirmationJob && jobs.map((job) => {
        const completed = job.destinations.filter((item) => item.state === "completed").length;
        const pending = job.destinations.filter((item) => item.state === "pending").length;
        return (
          <article key={job.id} className={jobId ? "space-y-4" : "space-y-3 rounded-md border border-slate-200 p-4 dark:border-slate-700"}>
            <div className="flex flex-wrap justify-between gap-2">
              <h3 className="font-semibold">{job.sourceName} · {formatWalletMoney(job.amount)}</h3>
              <p role="status" aria-live="polite">{confirmDeletion && job.state === "reversing" ? "กำลังลบและย้อนเงิน..." : labels[job.state]} · โอนสำเร็จ {completed}/{job.destinations.length} กระเป๋า</p>
            </div>
            <progress className="h-2 w-full accent-emerald-600" value={completed} max={job.destinations.length || 1} aria-label={`โอนสำเร็จ ${completed} จาก ${job.destinations.length} กระเป๋า`} />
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
            <div className="flex flex-wrap items-center gap-2">
              {job.state === "failed" && <Button disabled={busy} onClick={() => void act(job, "resume")}>ทำต่ออีก {pending} กระเป๋า</Button>}
              <Button variant="secondary" disabled={busy || pending === 0 || job.state === "reversing"} onClick={() => { setError(""); setConfirmation({ jobId: job.id, action: "cancel-remaining" }); }}>ยกเลิกส่วนที่เหลือ</Button>
              <Button variant="danger" disabled={busy || job.state === "reversed" || job.state === "reversing" || (pending === 0 && completed === 0 && job.state !== "reversal_failed")} onClick={() => { setError(""); setConfirmation({ jobId: job.id, action: "reverse-all" }); }}>ยกเลิกทั้งหมด</Button>
              {onClose && <Button className="ml-auto" onClick={onClose}>ปิด</Button>}
            </div>
          </article>
        );
      })}
      {confirmation && confirmationJob && <div className="space-y-4" role="group" aria-label="ยืนยันการยกเลิก">
        <h3 className="text-base font-semibold">{confirmDeletion ? "ยืนยันการลบการจัดสรร" : confirmation.action === "reverse-all" ? "ยืนยันยกเลิกทั้งหมด" : "ยืนยันยกเลิกส่วนที่เหลือ"}</h3>
        <p className="text-sm text-slate-600 dark:text-slate-300">{confirmation.action === "reverse-all"
          ? "ระบบจะย้อนรายการโอนที่ยังมีผลทั้งหมดกลับไปยังกระเป๋าต้นทาง ยอดปลายทางอาจติดลบ"
          : "หยุดแบ่งเงินส่วนที่เหลือ โดยไม่ย้อนรายการที่โอนสำเร็จแล้ว"}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => confirmDeletion && onClose ? onClose() : setConfirmation(undefined)}>กลับ</Button>
          <Button variant="danger" disabled={busy} onClick={() => void act(confirmationJob, confirmation.action)}>{busy ? "กำลังส่งคำสั่ง..." : confirmDeletion ? "ลบการจัดสรร" : "ยืนยันการยกเลิก"}</Button>
        </div>
      </div>}
      {jobId && jobs.length === 0 && onClose && <div className="flex justify-end"><Button onClick={onClose}>ปิด</Button></div>}
    </section>
  );
}
