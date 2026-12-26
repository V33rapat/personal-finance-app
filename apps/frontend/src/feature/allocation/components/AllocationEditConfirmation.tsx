"use client";

import { useEffect, useRef } from "react";
import Button from "@/components/ui/Button";
import { formatDisplayDate } from "@/lib/dateFormat";
import type { Wallet } from "@/feature/wallet/hooks/useWallet";
import type { AllocationFormValues, MoneyAllocation } from "../hooks/useAllocation";
import { formatWalletMoney } from "../lib/allocationWallet";
import { toMoneyCents } from "../lib/allocationValidation";

interface Props {
  allocation: MoneyAllocation;
  values: AllocationFormValues;
  wallets: Wallet[];
  isSaving: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function AllocationEditConfirmation({ allocation, values, wallets, isSaving, error, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const cancelRef = useRef(onCancel);
  const savingRef = useRef(isSaving);
  useEffect(() => {
    cancelRef.current = onCancel;
    savingRef.current = isSaving;
  }, [isSaving, onCancel]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!savingRef.current) cancelRef.current();
      } else if (event.key === "Tab") {
        const buttons = Array.from(dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        const first = buttons[0], last = buttons.at(-1);
        if (!first) { event.preventDefault(); return; }
        if (!buttons.includes(document.activeElement as HTMLButtonElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKey, true);
    return () => { document.removeEventListener("keydown", handleKey, true); if (previous?.isConnected) previous.focus(); };
  }, []);

  const name = (id: string) => wallets.find(wallet => wallet.id === id)?.name ??
    allocation.destinations.find(destination => destination.wallet_id === id)?.wallet_name ??
    allocation.destinations.find(destination => destination.source_wallet_id === id)?.source_wallet_name ??
    (id === allocation.source_wallet_id ? allocation.source_wallet_name : "ไม่พบกระเป๋า");
  const oldByWallet = new Map(allocation.destinations.map(item => [item.wallet_id, item]));
  const newByWallet = new Map(values.destinations.map(item => [item.wallet_id, item]));
  const dateChanged = allocation.allocation_date !== values.allocation_date;
  const totalChanged = toMoneyCents(allocation.amount) !== toMoneyCents(values.amount);
  const noteChanged = allocation.note.trim() !== values.note.trim();
  const rows = [
    ...values.destinations.filter(item => oldByWallet.has(item.wallet_id)).map(item => ({ id: item.wallet_id, old: oldByWallet.get(item.wallet_id), next: item })),
    ...allocation.destinations.filter(item => !newByWallet.has(item.wallet_id)).map(item => ({ id: item.wallet_id, old: item, next: undefined })),
    ...values.destinations.filter(item => !oldByWallet.has(item.wallet_id)).map(item => ({ id: item.wallet_id, old: undefined, next: item })),
  ];
  const oldSources = [...new Set(allocation.destinations.map(item => item.source_wallet_id ?? allocation.source_wallet_id))];
  const newSources = [...new Set(values.destinations.map(item => item.source_wallet_id ?? values.source_wallet_id))];
  const oldSource = oldSources.length === 1 ? oldSources[0] : allocation.destinations.length ? null : allocation.source_wallet_id;
  const newSource = newSources.length === 1 ? newSources[0] : null;
  const sourceChanged = oldSource !== newSource || (oldSource === null && newSource === null && rows.some(row => row.old && row.next && (row.old.source_wallet_id ?? allocation.source_wallet_id) !== (row.next.source_wallet_id ?? values.source_wallet_id)));
  const newLabel = <span className="text-emerald-700 dark:text-emerald-400"> (ใหม่)</span>;

  return <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4">
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="allocation-edit-confirm-title" className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-lg bg-white shadow-xl dark:bg-slate-900">
      <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-700">
        <h2 id="allocation-edit-confirm-title" className="text-lg font-semibold">ยืนยันการแก้ไข?</h2>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">ตรวจสอบรายละเอียดก่อนบันทึก</p>
      </div>
      <div className="min-h-0 overflow-y-auto px-5 py-4 text-sm">
        <div className="grid gap-4 sm:grid-cols-2">
          <div><h3 className="font-semibold">วันที่จัดสรร</h3><p className="mt-1 break-words">{dateChanged ? <><span className="text-slate-500">เดิม {formatDisplayDate(allocation.allocation_date)}</span><span aria-hidden> → </span><span>{formatDisplayDate(values.allocation_date)}{newLabel}</span></> : formatDisplayDate(values.allocation_date)}</p></div>
          <div><h3 className="font-semibold">กระเป๋าต้นทาง</h3><p className="mt-1 break-words">{sourceChanged ? <><span className="text-slate-500">เดิม {oldSource ? name(oldSource) : "หลายกระเป๋า"}</span> → {newSource ? name(newSource) : "หลายกระเป๋า"}{newLabel}</> : oldSource ? name(oldSource) : "หลายกระเป๋า"}</p>
            {(!oldSource || !newSource) && <ul className="mt-2 space-y-1 text-xs text-slate-500">{rows.map(row => {
              const before = row.old && (row.old.source_wallet_id ?? allocation.source_wallet_id);
              const after = row.next && (row.next.source_wallet_id ?? values.source_wallet_id);
              return <li key={row.id} className="break-words">{name(row.id)}: {before && after && before !== after ? <>เดิม {name(before)} → {name(after)}{newLabel}</> : name((after ?? before)!)}</li>;
            })}</ul>}
          </div>
        </div>
        <div className="mt-4"><h3 className="font-semibold">ยอดจัดสรร</h3><p className="mt-1 break-words">{totalChanged ? <><span className="text-slate-500">เดิม {formatWalletMoney(allocation.amount)}</span> → {formatWalletMoney(values.amount)}{newLabel}</> : formatWalletMoney(values.amount)}</p></div>
        {noteChanged && <div className="mt-4"><h3 className="font-semibold">หมายเหตุ</h3><p className="mt-1 break-words"><span className="text-slate-500">เดิม: {allocation.note || "ไม่มี"}</span><br />{values.note.trim() || "ไม่มี"}{newLabel}</p></div>}
        <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-700">
          <div className="flex justify-between gap-3 font-semibold"><h3>รายการปลายทาง</h3><span>{rows.length} รายการ</span></div>
          <ul className="mt-2 divide-y divide-slate-200 dark:divide-slate-700">
            {rows.map(row => {
              const oldSource = row.old && (row.old.source_wallet_id ?? allocation.source_wallet_id);
              const newSource = row.next && (row.next.source_wallet_id ?? values.source_wallet_id);
              const amountChanged = row.old && row.next && toMoneyCents(row.old.amount) !== toMoneyCents(row.next.amount);
              return <li key={row.id} className="py-3">
                <div className="flex flex-wrap items-center justify-between gap-2"><strong className="break-words">{name(row.id)}</strong><span className={"text-xs font-medium " + (!row.old ? "text-emerald-700 dark:text-emerald-400" : !row.next ? "text-rose-700 dark:text-rose-400" : "text-slate-500")}>{!row.old ? "เพิ่มรายการ" : !row.next ? "นำรายการออก" : amountChanged || oldSource !== newSource ? "แก้ไข" : "ไม่เปลี่ยนยอด"}</span></div>
                <p className="mt-1 break-words">{row.old && row.next && amountChanged ? <><span className="text-slate-500">เดิม {formatWalletMoney(row.old.amount)}</span> → {formatWalletMoney(row.next.amount)}{newLabel}</> : formatWalletMoney((row.next ?? row.old)!.amount)}</p>
              </li>;
            })}
          </ul>
        </div>
        {error && <p role="alert" className="mt-3 text-red-700 dark:text-red-300">{error}</p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 px-5 py-4 dark:border-slate-700"><Button variant="secondary" disabled={isSaving} onClick={onCancel}>กลับไปแก้ไข</Button><Button disabled={isSaving} onClick={onConfirm}>{isSaving ? "กำลังบันทึก..." : "บันทึกการแก้ไข"}</Button></div>
    </div>
  </div>;
}
