"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import Button from "@/components/ui/Button";
import { useToast } from "@/components/providers/ToastProvider";
import { TH_TEXT } from "@/constants/th";
import { useWallet } from "@/feature/wallet/hooks/useWallet";
import type { AllocationFormValues, MoneyAllocation } from "../hooks/useAllocation";
import { useAllocation } from "../hooks/useAllocation";
import { formatWalletMoney, getEligibleAllocationWallets } from "../lib/allocationWallet";
import { getAllocationDuplicateValues, getAllocationFormValues } from "../lib/allocationFormValues";
import AllocationForm from "./AllocationForm";
import AllocationEditorModal from "./AllocationEditorModal";
import AllocationHistory from "./AllocationHistory";
import AllocationJobs from "./AllocationJobs";
import AllocationEditProgress from "./AllocationEditProgress";
import AllocationEditConfirmation from "./AllocationEditConfirmation";

function AllocationSkeleton() {
  return (
    <div className="grid gap-6">
      <div className="h-[520px] rounded-2xl border border-slate-200/80 bg-white/85 p-6 shadow-xl shadow-slate-200/50 dark:border-slate-800 dark:bg-slate-900/80" />
      <div className="h-72 rounded-2xl border border-slate-200/80 bg-white/85 p-6 shadow-xl shadow-slate-200/50 dark:border-slate-800 dark:bg-slate-900/80" />
    </div>
  );
}

export default function AllocationPage() {
  const { showToast } = useToast();
  const [activeEditor, setActiveEditor] = useState<{
    mode: "edit" | "duplicate";
    allocation: MoneyAllocation;
  } | null>(null);
  const [pendingValues, setPendingValues] = useState<AllocationFormValues | null>(null);
  const [pendingOperation, setPendingOperation] = useState<{
    type: "create" | "update" | "duplicate";
    allocationId?: string;
  } | null>(null);
  const [deletingAllocation, setDeletingAllocation] = useState<MoneyAllocation | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deletePreviewError, setDeletePreviewError] = useState("");
  const [deleteJobId, setDeleteJobId] = useState<string | null>(null);
  const [deleteJobError, setDeleteJobError] = useState("");
  const [formVersion, setFormVersion] = useState(0);
  const [progressJobId, setProgressJobId] = useState<string | null>(null);
  const [editProgressId, setEditProgressId] = useState<string | null>(null);
  const [confirmJobDeletion, setConfirmJobDeletion] = useState(false);
  const [deletionStarted, setDeletionStarted] = useState(false);
  const {
    wallets,
    isLoading: isWalletLoading,
    error: walletError,
    reloadWallets,
  } = useWallet();
  const {
    allocations,
    isLoading: isAllocationLoading,
    isSaving,
    error: allocationError,
    createAllocation,
    jobRevision,
    updateAllocation,
    deleteAllocation,
    loadAllocations,
  } = useAllocation({ wallets, onChanged: reloadWallets });
  const eligibleWallets = useMemo(() => getEligibleAllocationWallets(wallets), [wallets]);
  const mixedPendingSources = !!pendingValues?.destinations.some(destination => destination.source_wallet_id && destination.source_wallet_id !== pendingValues.source_wallet_id);
  const refundSources = useMemo(() => {
    const sources = new Map<string, { name: string; cents: number }>();
    if (!deletingAllocation) return [];
    for (const destination of deletingAllocation.destinations) {
      const id = destination.source_wallet_id ?? deletingAllocation.source_wallet_id;
      const previous = sources.get(id);
      sources.set(id, { name: destination.source_wallet_name ?? deletingAllocation.source_wallet_name, cents: (previous?.cents ?? 0) + Math.round(Number(destination.amount) * 100) });
    }
    return [...sources.entries()];
  }, [deletingAllocation]);
  const activeEditId = allocations.find(a => a.edit_job_id)?.edit_job_id;
  if (!editProgressId && activeEditId) setEditProgressId(activeEditId);
  const visibleEditId = editProgressId ?? activeEditId;
  useEffect(() => {
    if (!deleteJobId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch(`/api/allocation-jobs/${deleteJobId}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const job = await response.json();
        if (controller.signal.aborted) return;
        if (job.state === "reversed") {
          setDeleteJobId(null);
          setDeletingAllocation(null);
          void reloadWallets();
          void loadAllocations(true);
          showToast({ title: "ลบการจัดสรรสำเร็จ" });
          return;
        }
        if (job.state === "reversal_failed") {
          setDeleteJobId(null);
          setDeleteJobError("ยังลบการจัดสรรไม่สำเร็จ กรุณาตรวจสอบกระเป๋าที่เกี่ยวข้องแล้วลองอีกครั้ง");
          void loadAllocations(true);
          return;
        }
        setDeleteJobError("");
      } catch {
        if (controller.signal.aborted) return;
        setDeleteJobError("ตรวจสอบสถานะไม่ได้ กำลังลองใหม่ โปรดรอสักครู่");
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [deleteJobId, loadAllocations, reloadWallets, showToast]);
  const initialValues = useMemo(
    () => {
      if (!activeEditor) return undefined;

      return activeEditor.mode === "edit"
        ? getAllocationFormValues(activeEditor.allocation)
        : getAllocationDuplicateValues(activeEditor.allocation);
    },
    [activeEditor]
  );

  const handleEdit = (allocation: MoneyAllocation) => setActiveEditor({ mode: "edit", allocation });

  const handleDuplicate = (allocation: MoneyAllocation) =>
    setActiveEditor({ mode: "duplicate", allocation });

  const handleCreateSubmit = (values: AllocationFormValues) => {
    setPendingOperation({ type: "create" });
    setPendingValues(values);
  };

  const handleEditorSubmit = (values: AllocationFormValues) => {
    if (!activeEditor) return;

    setPendingOperation(
      activeEditor.mode === "edit"
        ? { type: "update", allocationId: activeEditor.allocation.id }
        : { type: "duplicate" },
    );
    setPendingValues(values);
  };

  const handleCloseEditor = () => {
    if (isSaving) return;

    setActiveEditor(null);
    setPendingValues(null);
    setPendingOperation(null);
  };

  const handleCancelConfirmation = () => {
    setPendingValues(null);
    setPendingOperation(null);
  };

  const handleConfirmSubmit = async () => {
    if (!pendingValues || !pendingOperation || isSaving) {
      return;
    }

    const success = pendingOperation.type === "update" && pendingOperation.allocationId
      ? await updateAllocation(pendingOperation.allocationId, pendingValues, activeEditor?.allocation.updated_at, setEditProgressId)
      : await createAllocation(
          pendingValues,
          setProgressJobId,
        );

    if (success) {
      setPendingValues(null);
      setPendingOperation(null);
      setActiveEditor(null);
      setFormVersion((current) => current + 1);
    }
  };

  const handleDelete = async () => {
    if (!deletingAllocation || isSaving) {
      return;
    }

    const result = await deleteAllocation(deletingAllocation.id, deletingAllocation.updated_at);

    if (result) {
      if (activeEditor?.allocation.id === deletingAllocation.id) {
        setActiveEditor(null);
      }
      setDeleteJobError("");
      setDeleteJobId(result.jobId);
    }
  };

  const openDelete = async (allocation: MoneyAllocation) => {
    setDeletingAllocation(allocation);
    setDeletePreviewError("");
    setDeleteJobError("");
    setDeleteLoading(true);
    try {
      const response = await fetch(`/api/allocation/${allocation.id}`, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const latest = await response.json();
      setDeletingAllocation(latest);
    } catch {
      setDeletePreviewError("โหลดรายละเอียดไม่สำเร็จ กรุณาปิดหน้าต่างและลองอีกครั้ง");
    } finally {
      setDeleteLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <header>
        <p className="text-xs font-semibold uppercase tracking-widest text-violet-600 dark:text-violet-400">
          {TH_TEXT.allocation.eyebrow}
        </p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
          {TH_TEXT.allocation.title}
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-500 dark:text-slate-400">
          {TH_TEXT.allocation.subtitle}
        </p>
      </header>

      {walletError && (
        <div className="flex flex-col gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/70 dark:bg-red-950/30 dark:text-red-300 sm:flex-row sm:items-center sm:justify-between">
          <p>{walletError}</p>
          <Button variant="secondary" size="sm" disabled={isWalletLoading} onClick={reloadWallets}>
            {TH_TEXT.allocation.retry}
          </Button>
        </div>
      )}

      {isWalletLoading ? (
        <AllocationSkeleton />
      ) : eligibleWallets.length < 2 ? (
        <section className="flex min-h-[360px] items-center justify-center rounded-2xl border border-slate-200/80 bg-white/85 p-8 text-center shadow-xl shadow-slate-200/50 dark:border-slate-800 dark:bg-slate-900/80 dark:shadow-slate-950/40">
          <div>
            <h2 className="text-lg font-bold text-slate-900 dark:text-slate-50">
              {TH_TEXT.allocation.noWalletsTitle}
            </h2>
            <p className="mt-2 max-w-md text-sm leading-6 text-slate-500 dark:text-slate-400">
              {TH_TEXT.allocation.noWalletsDescription}
            </p>
            <Link
              href="/wallet"
              className="mt-6 inline-flex items-center justify-center rounded-xl bg-violet-600 px-4 py-3 text-sm font-semibold text-white transition hover:bg-violet-700"
            >
              {TH_TEXT.allocation.manageWallets}
            </Link>
          </div>
        </section>
      ) : (
        <>
          <AllocationForm
            key={`create-${formVersion}`}
            wallets={wallets}
            isSaving={isSaving}
            error={allocationError}
            mode="create"
            onSubmit={handleCreateSubmit}
          />

          <AllocationHistory
            allocations={allocations}
            isLoading={isAllocationLoading}
            isSaving={isSaving}
            onEdit={handleEdit}
            onDuplicate={handleDuplicate}
            onDelete={(allocation) => void openDelete(allocation)}
            onTrack={(allocation) => {
              if (allocation.edit_job_id) { setEditProgressId(allocation.edit_job_id); return; }
              setConfirmJobDeletion(false);
              setDeletionStarted(false);
              setProgressJobId(allocation.job_id ?? null);
            }}
          />
        </>
      )}

      {(progressJobId || (pendingValues && pendingOperation?.type !== "update")) && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="allocation-progress-title" className="relative max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-white p-6 shadow-xl dark:bg-slate-900">
            {progressJobId ? <>
              <h2 id="allocation-progress-title" className="mb-4 text-lg font-semibold">{confirmJobDeletion ? "การลบการจัดสรร" : "ความคืบหน้าการจัดสรร"}</h2>
              <AllocationJobs revision={jobRevision} onBalanceChanged={() => { void reloadWallets(); void loadAllocations(true); }} jobId={progressJobId} confirmDeletion={confirmJobDeletion} deletionStarted={deletionStarted} onClose={() => { setProgressJobId(null); setConfirmJobDeletion(false); setDeletionStarted(false); void loadAllocations(true); }} onReversed={() => { setProgressJobId(null); setConfirmJobDeletion(false); setDeletionStarted(false); showToast({ title: confirmJobDeletion ? "ลบการจัดสรรสำเร็จ" : "ยกเลิกและย้อนรายการทั้งหมดสำเร็จ" }); }} />
            </> : pendingValues && <>
              <h2 id="allocation-progress-title" className="text-lg font-semibold">ยืนยันการจัดสรรเงิน</h2>
              <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">ตรวจสอบรายละเอียดก่อนเริ่มจัดสรร</p>
              <dl className="mt-5 space-y-3 text-sm">
                <div><dt className="text-slate-500">กระเป๋าต้นทาง</dt><dd className="mt-1 font-semibold">{mixedPendingSources ? "หลายกระเป๋า" : wallets.find((wallet) => wallet.id === pendingValues.source_wallet_id)?.name ?? TH_TEXT.common.none}</dd></div>
                <div className="flex justify-between gap-4"><dt>ยอดจัดสรรทั้งหมด</dt><dd className="font-semibold">{formatWalletMoney(pendingValues.amount)}</dd></div>
              </dl>
              <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-700">
                <div className="flex justify-between text-sm font-semibold"><h3>กระเป๋าปลายทาง</h3><span>{pendingValues.destinations.length} ใบ</span></div>
                <ol className="mt-2 divide-y divide-slate-200 text-sm dark:divide-slate-700">{pendingValues.destinations.map((destination, index) => <li key={`${destination.wallet_id}-${index}`} className="flex justify-between gap-4 py-3"><span>{index + 1}. {mixedPendingSources && `${wallets.find(wallet => wallet.id === (destination.source_wallet_id ?? pendingValues.source_wallet_id))?.name ?? TH_TEXT.common.none} → `}{wallets.find((wallet) => wallet.id === destination.wallet_id)?.name ?? TH_TEXT.allocation.destinationWallet}</span><span className="shrink-0">{formatWalletMoney(destination.amount)}</span></li>)}</ol>
              </div>
              {allocationError && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{allocationError}</p>}
              <div className="mt-5 flex flex-wrap justify-end gap-3"><Button variant="secondary" disabled={isSaving} onClick={handleCancelConfirmation}>กลับไปแก้ไข</Button><Button disabled={isSaving} onClick={() => void handleConfirmSubmit()}>{isSaving ? "กำลังส่งคำขอ..." : "ยืนยันการจัดสรร"}</Button></div>
            </>}
          </div>
        </div>
      )}

      {activeEditor && initialValues && (
        <AllocationEditorModal
          allocation={activeEditor.allocation}
          mode={activeEditor.mode}
          initialValues={initialValues}
          wallets={wallets}
          isSaving={isSaving}
          error={allocationError}
          onClose={handleCloseEditor}
          onSubmit={handleEditorSubmit}
        />
      )}
      {visibleEditId && <AllocationEditProgress key={visibleEditId} id={visibleEditId} onChanged={() => { void reloadWallets(); void loadAllocations(true); }} onClose={() => { void loadAllocations(true).then(() => setEditProgressId(null)); }} />}

      {pendingValues && pendingOperation?.type === "update" && activeEditor && (
        <AllocationEditConfirmation allocation={activeEditor.allocation} values={pendingValues} wallets={wallets} isSaving={isSaving} error={allocationError} onConfirm={() => void handleConfirmSubmit()} onCancel={handleCancelConfirmation} />
      )}

      {deletingAllocation && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <div role="dialog" aria-modal="true" aria-labelledby="delete-allocation-title" className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-white p-6 shadow-xl dark:bg-slate-900">
          <h2 id="delete-allocation-title" className="text-lg font-semibold">ยืนยันการลบการจัดสรร</h2>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">การลบจะย้อนเงินที่จัดสรรกลับไปยังกระเป๋าต้นทาง</p>
          {deleteLoading ? <p role="status" className="mt-4">กำลังโหลดรายละเอียด...</p> : deletePreviewError ? <p role="alert" className="mt-4 text-red-700">{deletePreviewError}</p> : <>
            <h3 className="mt-5 text-sm font-semibold">กระเป๋าที่จะถูกดึงเงินกลับ</h3>
            <ul className="mt-2 divide-y divide-slate-200 text-sm dark:divide-slate-700">{deletingAllocation.destinations.map((item) => <li key={item.transfer_id} className="flex justify-between gap-4 py-2"><span>{item.wallet_name}</span><span className="shrink-0 font-medium text-red-700 dark:text-red-400">−{formatWalletMoney(item.amount)}</span></li>)}</ul>
            <h3 className="mt-5 text-sm font-semibold">กระเป๋าที่จะได้รับเงินคืน</h3>
            {refundSources.map(([id, source]) => <div key={id} className="mt-2 flex justify-between gap-4 text-sm"><span>{source.name}</span><span className="shrink-0 font-medium text-emerald-700 dark:text-emerald-400">+{formatWalletMoney(String(source.cents / 100))}</span></div>)}
            <p className="mt-5 text-sm text-amber-700 dark:text-amber-300">ยอดในกระเป๋าที่ถูกดึงเงินกลับอาจติดลบได้</p>
          </>}
          {allocationError && <p role="alert" className="mt-3 text-sm text-red-700">{allocationError}</p>}
          {deleteJobError && <p role="alert" className="mt-3 text-sm text-red-700">{deleteJobError}</p>}
          <div className="mt-6 flex flex-wrap justify-end gap-3"><Button variant="secondary" disabled={isSaving || !!deleteJobId} onClick={() => setDeletingAllocation(null)}>กลับ</Button><Button variant="danger" disabled={isSaving || !!deleteJobId || deleteLoading || !!deletePreviewError} onClick={() => void handleDelete()}>{isSaving ? "กำลังส่งคำสั่ง..." : deleteJobId ? "กำลังลบและย้อนเงิน..." : "ลบการจัดสรร"}</Button></div>
        </div>
      </div>}
    </div>
  );
}
