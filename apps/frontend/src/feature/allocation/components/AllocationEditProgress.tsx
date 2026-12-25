"use client";

import { useEffect, useRef, useState } from "react";
import Button from "@/components/ui/Button";
import { formatWalletMoney } from "../lib/allocationWallet";

interface EditJob {
  id: string;
  state: string;
  failureCode?: string;
  destinations: { position: number; name: string; amount: string; beforeAmount: string; beforeSource?: string; targetSource?: string; state: string }[];
}

const terminal = ["completed", "cancelled_remaining", "reversed"];

export default function AllocationEditProgress({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const [job, setJob] = useState<EditJob | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<"reverse-all" | "cancel-remaining" | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const commandPending = useRef(false);
  const changed = useRef(onChanged);
  useEffect(() => { changed.current = onChanged; }, [onChanged]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let status = "";
    const poll = async () => {
      try {
        const response = await fetch(`/api/allocation-edit-jobs/${id}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const next: EditJob = await response.json();
        if (controller.signal.aborted) return;
        if (!commandPending.current) {
          setJob(next);
          setError(current => current === "ตรวจสอบสถานะไม่ได้ กำลังลองใหม่" ? "" : current);
          const key = JSON.stringify(next);
          if (key !== status) { status = key; changed.current(); }
          if (terminal.includes(next.state)) return;
        }
      } catch {
        if (!controller.signal.aborted) setError("ตรวจสอบสถานะไม่ได้ กำลังลองใหม่");
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id]);
  const done = !!job && terminal.includes(job.state);
  useEffect(() => {
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.current?.focus();
    return () => { document.body.style.overflow = overflow; };
  }, []);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (done) onClose();
        else if (!busy && job?.state !== "reversing") setConfirmation("reverse-all");
      }
      if (event.key === "Tab") {
        const buttons = Array.from(dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        const first = buttons[0], last = buttons.at(-1);
        if (!first) { event.preventDefault(); return; }
        if (!buttons.includes(document.activeElement as HTMLButtonElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [busy, done, job?.state, onClose]);
  const command = async (action: string) => {
    if (commandPending.current) return;
    commandPending.current = true;
    setBusy(true); setError(""); setConfirmation(null);
    try {
      const response = await fetch(`/api/allocation-edit-jobs/${id}/${action}`, { method: "POST" });
      if (!response.ok) throw new Error();
      setJob(await response.json());
      changed.current();
    } catch { setError("ส่งคำสั่งไม่สำเร็จ กรุณาลองอีกครั้ง"); }
    finally { commandPending.current = false; setBusy(false); }
  };
  const count = job?.destinations.filter(item => item.state === "completed").length ?? 0;
  const total = job?.destinations.length ?? 0;
  const reversing = job?.state === "reversing";
  const status = job?.state === "completed" ? "แก้ไขสำเร็จ" : job?.state === "reversed" ? "คืนค่ารายการเดิมสำเร็จ" : job?.state === "cancelled_remaining" ? "ยกเลิกส่วนที่เหลือแล้ว" : reversing ? "กำลังคืนค่ารายการเดิม" : job?.state === "failed" ? "หยุดชั่วคราว" : job?.state === "reversal_failed" ? "คืนค่าไม่สำเร็จ" : "กำลังแก้ไขการจัดสรร";
  return <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4">
    <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="edit-progress-title" className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-6 shadow-xl dark:bg-slate-900">
      <h2 id="edit-progress-title" className="text-lg font-semibold">{status}</h2>
      <div aria-live="polite" className="mt-4 flex justify-between text-sm"><span>แก้ไขสำเร็จ</span><strong>{count}/{total} กระเป๋า</strong></div>
      <progress className="mt-2 h-2 w-full accent-emerald-600" value={count} max={total || 1} />
      <ul className="mt-4 divide-y divide-slate-200 dark:divide-slate-700">
        {job?.destinations.map(item => <li key={item.position} className="flex items-center justify-between gap-3 py-3 text-sm">
          <div className="min-w-0"><p className="break-words font-medium">{item.name}</p><p className="text-slate-500">{formatWalletMoney(item.beforeAmount)} → {formatWalletMoney(item.amount)}</p>{item.beforeSource !== item.targetSource && <p className="break-words text-xs text-slate-500">{item.beforeSource ?? "ไม่มีต้นทางเดิม"} → {item.targetSource ?? "นำออก"}</p>}</div>
          <span className={item.state === "completed" ? "shrink-0 text-emerald-700 dark:text-emerald-400" : "shrink-0 text-slate-500"}>{item.state === "completed" ? "แก้ไขแล้ว" : item.state === "reversed" ? "คืนค่าแล้ว" : item.state === "cancelled" ? "ยกเลิกแล้ว" : "ยังไม่แก้ไข"}</span>
        </li>)}
      </ul>
      {job?.state === "failed" && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{job.failureCode === "insufficient_balance" ? "ยอดเงินต้นทางไม่เพียงพอ" : "แก้ไขไม่สำเร็จ กรุณาตรวจสอบกระเป๋าแล้วลองใหม่"}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{error}</p>}
      {confirmation ? <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-700">
        <p className="text-sm">{confirmation === "reverse-all" ? "คืนรายการที่แก้ไขแล้วให้กลับเป็นค่าเดิมทั้งหมดหรือไม่?" : "เก็บรายการที่แก้ไขสำเร็จ และยกเลิกเฉพาะส่วนที่ยังไม่เสร็จหรือไม่?"}</p>
        <div className="mt-3 flex justify-end gap-2"><Button variant="secondary" onClick={() => setConfirmation(null)}>กลับ</Button><Button variant="danger" onClick={() => void command(confirmation)}>ยืนยัน</Button></div>
      </div> : <div className="mt-5 flex flex-wrap items-center gap-2">
        {!done && <><Button variant="secondary" disabled={!job || busy || reversing || job.state === "reversal_failed"} onClick={() => setConfirmation("cancel-remaining")}>ยกเลิกส่วนที่เหลือ</Button><Button variant="danger" disabled={!job || busy || reversing} onClick={() => setConfirmation("reverse-all")}>ย้อนการแก้ไขทั้งหมด</Button></>}
        {job?.state === "failed" && <Button disabled={busy} onClick={() => void command("resume")}>ทำต่อ</Button>}
        {done && <Button className="ml-auto" onClick={onClose}>เสร็จสิ้น</Button>}
      </div>}
    </div>
  </div>;
}
