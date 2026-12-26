"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/providers/ToastProvider";
import { TH_TEXT } from "@/constants/th";
import type { Wallet } from "@/feature/wallet/hooks/useWallet";
import { readApiResponse } from "@/lib/api";
import { getAllocationValidationError } from "../lib/allocationValidation";

interface ApiAllocationDestination {
  source_wallet_id?: string;
  source_wallet_name?: string;
  transfer_id: string;
  wallet_id: string;
  wallet_name: string;
  amount: string | number;
}

interface ApiAllocation {
  edit_job_id?: string;
  edit_job_state?: string;
  job_id?: string;
  job_state?: string;
  planned_amount?: string;
  id: string;
  source_wallet_id: string;
  source_wallet_name: string;
  amount: string | number;
  allocation_date: string;
  note: string | null;
  created_at: string;
  updated_at: string;
  destinations: ApiAllocationDestination[];
}

export interface AllocationDestinationValues {
  source_wallet_id?: string;
  wallet_id: string;
  amount: string;
}

export interface AllocationFormValues {
  source_wallet_id: string;
  amount: string;
  allocation_date: string;
  note: string;
  destinations: AllocationDestinationValues[];
}

export interface MoneyAllocation {
  edit_job_id?: string;
  edit_job_state?: string;
  job_id?: string;
  job_state?: string;
  planned_amount?: string;
  id: string;
  source_wallet_id: string;
  source_wallet_name: string;
  amount: string;
  allocation_date: string;
  note: string;
  created_at: string;
  updated_at: string;
  destinations: Array<{
    source_wallet_id?: string;
    source_wallet_name?: string;
    transfer_id: string;
    wallet_id: string;
    wallet_name: string;
    amount: string;
  }>;
}

interface UseAllocationOptions {
  wallets: Wallet[];
  onChanged?: () => void | Promise<void>;
}

function getDateOnly(value: string | null | undefined) {
  return value ? value.split("T")[0] : "";
}

function mapApiAllocation(allocation: ApiAllocation): MoneyAllocation {
  return {
    edit_job_id: allocation.edit_job_id,
    edit_job_state: allocation.edit_job_state,
    job_id: allocation.job_id,
    job_state: allocation.job_state,
    planned_amount: allocation.planned_amount,
    id: allocation.id,
    source_wallet_id: allocation.source_wallet_id,
    source_wallet_name: allocation.source_wallet_name,
    amount: String(allocation.amount ?? "0"),
    allocation_date: getDateOnly(allocation.allocation_date),
    note: allocation.note ?? "",
    created_at: allocation.created_at,
    updated_at: allocation.updated_at,
    destinations: Array.isArray(allocation.destinations)
      ? allocation.destinations.map((destination) => ({
          transfer_id: destination.transfer_id,
          source_wallet_id: destination.source_wallet_id,
          source_wallet_name: destination.source_wallet_name,
          wallet_id: destination.wallet_id,
          wallet_name: destination.wallet_name,
          amount: String(destination.amount ?? "0"),
        }))
      : [],
  };
}

function toPayload(values: AllocationFormValues) {
  return {
    source_wallet_id: values.source_wallet_id,
    amount: Number(values.amount),
    allocation_date: values.allocation_date,
    note: values.note.trim() || null,
    destinations: values.destinations.map((destination) => ({
      wallet_id: destination.wallet_id,
      source_wallet_id: destination.source_wallet_id,
      amount: Number(destination.amount),
    })),
  };
}

export function useAllocation({ wallets, onChanged }: UseAllocationOptions) {
  const router = useRouter();
  const { showToast } = useToast();
  const [allocations, setAllocations] = useState<MoneyAllocation[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingJob = useRef<{ payload: string; key: string } | null>(null);
  const pendingEdit = useRef<{ payload: string; key: string } | null>(null);
  const [jobRevision, setJobRevision] = useState(0);

  const loadAllocations = useCallback(async (background = false) => {
    if (!background) {
      setIsLoading(true);
      setError(null);
    }

    try {
      const response = await fetch("/api/allocation");
      const data = await readApiResponse<ApiAllocation[]>(response, router);
      const nextAllocations = Array.isArray(data) ? data.map(mapApiAllocation) : [];

      setAllocations(nextAllocations);
      return nextAllocations;
    } catch (err) {
      if (background) return [];
      const message = err instanceof Error ? err.message : TH_TEXT.allocation.loadFailed;

      setError(message);
      showToast({
        title: TH_TEXT.allocation.loadFailed,
        description: message,
        type: "error",
      });
      return [];
    } finally {
      if (!background) setIsLoading(false);
    }
  }, [router, showToast]);

  const createAllocation = useCallback(
    async (values: AllocationFormValues, onJobCreated?: (id: string) => void) => {
      const validationError = getAllocationValidationError(values, wallets);

      if (validationError || isSaving) {
        if (validationError) {
          setError(validationError);
        }
        return false;
      }

      setIsSaving(true);
      setError(null);

      try {
          const payload = JSON.stringify(toPayload(values));
          if (pendingJob.current?.payload !== payload) {
            pendingJob.current = { payload, key: crypto.randomUUID() };
          }
          const response = await fetch("/api/allocation-jobs", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": pendingJob.current.key },
            body: payload,
          });
          const job = await readApiResponse<{ jobId: string }>(response, router);
          pendingJob.current = null;
          setJobRevision((current) => current + 1);
          onJobCreated?.(job.jobId);
          return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : TH_TEXT.allocation.createFailed;

        setError(message);
        return false;
      } finally {
        setIsSaving(false);
      }
    },
    [isSaving, router, wallets]
  );

  const updateAllocation = useCallback(
    async (id: string, values: AllocationFormValues, expectedUpdatedAt?: string, onEditStarted?: (id: string) => void) => {
      const existing = allocations.find((allocation) => allocation.id === id) ?? null;
      const validationError = getAllocationValidationError(values, wallets, existing);

      if (validationError || isSaving) {
        if (validationError) {
          setError(validationError);
        }
        return false;
      }

      setIsSaving(true);
      setError(null);

      try {
        const payload = JSON.stringify({ ...toPayload(values), expected_updated_at: expectedUpdatedAt });
        if (pendingEdit.current?.payload !== id + payload) pendingEdit.current = { payload: id + payload, key: crypto.randomUUID() };
        const response = await fetch(`/api/allocation/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "Idempotency-Key": pendingEdit.current.key },
          body: payload,
        });
        const data = await readApiResponse<ApiAllocation | { editJobId: string }>(response, router);
        pendingEdit.current = null;
        if ("editJobId" in data) {
          onEditStarted?.(data.editJobId);
          return true;
        }
        const allocation = mapApiAllocation(data);

        setAllocations((current) =>
          current.map((item) => (item.id === allocation.id ? allocation : item))
        );
        await onChanged?.();
        showToast({ title: TH_TEXT.allocation.updateSuccess });
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : TH_TEXT.allocation.updateFailed;

        setError(message);
        showToast({
          title: TH_TEXT.allocation.updateFailed,
          description: message,
          type: "error",
        });
        return false;
      } finally {
        setIsSaving(false);
      }
    },
    [allocations, isSaving, onChanged, router, showToast, wallets]
  );

  const deleteAllocation = useCallback(
    async (id: string, version?: string) => {
      if (isSaving) {
        return false;
      }

      setIsSaving(true);
      setError(null);

      try {
        const response = await fetch(`/api/allocation/${id}`, { method: "DELETE", headers: version ? { "If-Unmodified-Since": version } : undefined });
        return await readApiResponse<{ jobId: string; state: string }>(response, router);
      } catch (err) {
        const message = err instanceof Error ? err.message : TH_TEXT.allocation.deleteFailed;

        setError(message);
        showToast({
          title: TH_TEXT.allocation.deleteFailed,
          description: message,
          type: "error",
        });
        return false;
      } finally {
        setIsSaving(false);
      }
    },
    [isSaving, router, showToast]
  );

  useEffect(() => {
    void loadAllocations();
  }, [loadAllocations]);

  const hasActiveJobs = allocations.some(({ job_state }) =>
    job_state === "queued" || job_state === "running" || job_state === "reversing");
  useEffect(() => {
    if (jobRevision > 0) void loadAllocations(true);
  }, [jobRevision, loadAllocations]);
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => void loadAllocations(true), 2000);
    return () => clearInterval(timer);
  }, [hasActiveJobs, loadAllocations]);

  return {
    allocations,
    isLoading,
    isSaving,
    error,
    loadAllocations,
    createAllocation,
    jobRevision,
    updateAllocation,
    deleteAllocation,
    reload: loadAllocations,
  };
}
