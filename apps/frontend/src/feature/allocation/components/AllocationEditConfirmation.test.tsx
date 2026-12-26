import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import AllocationEditConfirmation from "./AllocationEditConfirmation";
import type { MoneyAllocation, AllocationFormValues } from "../hooks/useAllocation";
import type { Wallet } from "@/feature/wallet/hooks/useWallet";

const allocation: MoneyAllocation = {
  id: "a", source_wallet_id: "source", source_wallet_name: "ต้นทาง", amount: "150",
  allocation_date: "2026-12-10", note: "", created_at: "", updated_at: "",
  destinations: [
    { transfer_id: "1", wallet_id: "one", wallet_name: "ลงทุน", amount: "80" },
    { transfer_id: "2", wallet_id: "old", wallet_name: "รายเดือน", amount: "70" },
  ],
};
const values: AllocationFormValues = {
  source_wallet_id: "source", amount: "150", allocation_date: "2026-12-12", note: "",
  destinations: [{ wallet_id: "one", amount: "100" }, { wallet_id: "new", amount: "50" }],
};
const wallets = [
  { id: "source", name: "ต้นทาง" }, { id: "one", name: "ลงทุน" },
  { id: "old", name: "รายเดือน" }, { id: "new", name: "รายสัปดาห์" },
] as Wallet[];

describe("allocation edit confirmation", () => {
  it("shows old and new dates, changed amounts, and added and removed wallets", () => {
    const html = renderToStaticMarkup(<AllocationEditConfirmation allocation={allocation} values={values} wallets={wallets} isSaving={false} error={null} onCancel={() => {}} onConfirm={() => {}} />);
    expect(html).toContain("10/12/2026");
    expect(html).toContain("12/12/2026");
    expect(html).toContain("รายเดือน");
    expect(html).toContain("รายสัปดาห์");
    expect(html).toContain("นำรายการออก");
    expect(html).toContain("เพิ่มรายการ");
    expect(html).toContain("ลงทุน");
    expect(html).toContain("80.00");
    expect(html).toContain("100.00");
    expect(html.indexOf("ลงทุน")).toBeLessThan(html.indexOf("รายเดือน"));
    expect(html.indexOf("รายเดือน")).toBeLessThan(html.indexOf("รายสัปดาห์"));
    expect(html).toContain("(ใหม่)");
  });

  it("shows a changed source in the source section and keeps it out of destination rows", () => {
    const changed = { ...values, source_wallet_id: "new", destinations: [{ wallet_id: "one", amount: "100" }] };
    const html = renderToStaticMarkup(<AllocationEditConfirmation allocation={allocation} values={changed} wallets={wallets} isSaving={false} error={null} onCancel={() => {}} onConfirm={() => {}} />);
    expect(html).toContain("เดิม ต้นทาง");
    const destinationHeading = html.indexOf("<h3>รายการปลายทาง</h3>");
    expect(destinationHeading).toBeGreaterThan(0);
    expect(html.indexOf("รายสัปดาห์")).toBeLessThan(destinationHeading);
    expect(html.slice(destinationHeading)).not.toContain("ต้นทาง:");
  });
});
