import { expect, test } from "@playwright/test";
import {
  cleanupAllocationActionFixtures,
  createAllocationActionFixture,
  getBangkokDateOffset,
} from "./allocation-action-menu.helpers";
import { dateFieldValue } from "./date-format.helpers";

test("edits, duplicates, and deletes an allocation from its action menu", async ({ page }) => {
  const marker = `E2E allocation action menu ${Date.now()}`;
  let fixture: Awaited<ReturnType<typeof createAllocationActionFixture>> | null = null;

  try {
    await page.goto("/allocation");
    const announcementClose = page.getByRole("button", { name: "ปิดประกาศ" });
    if (await announcementClose.isVisible()) await announcementClose.click();
    await expect(page.getByRole("heading", { name: "จัดสรรเงิน", exact: true })).toBeVisible();
    fixture = await createAllocationActionFixture(page, marker);
    await page.reload();

    const originalRow = page
      .getByTestId("allocation-history-row")
      .filter({ hasText: fixture.originalNote });
    await expect(originalRow).toBeVisible();

    const actionButton = originalRow.locator("button[aria-haspopup='menu']");
    await actionButton.focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    const menuItems = menu.getByRole("menuitem");
    await expect(menuItems.nth(0)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menuItems.nth(1)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(actionButton).toBeFocused();

    await actionButton.click();
    await menu.getByRole("menuitem", { name: "แก้ไขการจัดสรรเงิน" }).click();
    const editDialog = page.getByRole("dialog", { name: "แก้ไขการจัดสรรเงิน" });
    await expect(editDialog).toBeVisible();
    await expect(editDialog.locator("#allocation-editor-date")).toHaveValue(
      dateFieldValue(fixture.allocationDate),
    );
    await expect(editDialog.locator("#allocation-editor-source-wallet")).toHaveValue(
      fixture.sourceWalletId,
    );
    await expect(editDialog.locator("#allocation-editor-destination-0")).toHaveValue(
      fixture.destinationWalletIds[0],
    );
    await expect(editDialog.locator("#allocation-editor-destination-1")).toHaveValue(
      fixture.destinationWalletIds[1],
    );
    await editDialog.locator("#allocation-editor-amount").fill("24");
    await editDialog.locator("#allocation-editor-destination-amount-0").fill("12");
    await editDialog.locator("#allocation-editor-destination-amount-1").fill("12");
    await editDialog.locator("#allocation-editor-note").fill(fixture.editedNote);
    await editDialog.getByRole("button", { name: "บันทึกการแก้ไข" }).click();

    const editConfirmation = page.getByRole("dialog", { name: "ยืนยันการแก้ไข?" });
    await expect(editConfirmation).toBeVisible();
    await editConfirmation.getByRole("button", { name: "บันทึกการแก้ไข" }).click();
    await expect(editDialog).toBeHidden();
    const editProgress = page.getByRole("dialog", { name: "แก้ไขสำเร็จ" });
    await expect(editProgress.getByText("2/2 กระเป๋า")).toBeVisible({ timeout: 20000 });
    await editProgress.getByRole("button", { name: "เสร็จสิ้น" }).click();

    const editedRow = page
      .getByTestId("allocation-history-row")
      .filter({ hasText: fixture.editedNote });
    await expect(editedRow).toBeVisible();
    await editedRow.locator("button[aria-haspopup='menu']").click();
    await page.getByRole("menuitem", { name: "ทำสำเนาการจัดสรรเงิน" }).click();

    const duplicateDialog = page.getByRole("dialog", {
      name: "ทำสำเนาการจัดสรรเงิน",
      exact: true,
    });
    await expect(duplicateDialog).toBeVisible();
    const today = getBangkokDateOffset(0);
    const duplicateDate = duplicateDialog.locator("#allocation-editor-date");
    await expect(duplicateDate).toHaveValue(dateFieldValue(today));
    await expect(duplicateDate).toHaveAttribute("data-max", today);
    await expect(duplicateDialog.locator("#allocation-editor-source-wallet")).toHaveValue(
      fixture.sourceWalletId,
    );
    await expect(duplicateDialog.locator("#allocation-editor-amount")).toHaveValue("24");
    await expect(duplicateDialog.locator("#allocation-editor-destination-0")).toHaveValue(
      fixture.destinationWalletIds[0],
    );
    await expect(duplicateDialog.locator("#allocation-editor-destination-1")).toHaveValue(
      fixture.destinationWalletIds[1],
    );
    await duplicateDialog.locator("#allocation-editor-note").fill(fixture.duplicateNote);
    await duplicateDialog.getByRole("button", { name: "สร้างสำเนา" }).click();

    const duplicateConfirmation = page.getByRole("dialog", {
      name: "ยืนยันการจัดสรรเงิน",
    });
    await expect(duplicateConfirmation).toBeVisible();
    const createRequest = page.waitForRequest(
      (request) => request.url().includes("/api/allocation") && request.method() === "POST",
    );
    await duplicateConfirmation.getByRole("button", { name: "ยืนยันการจัดสรร" }).click();
    const request = await createRequest;
    const payload = request.postDataJSON() as Record<string, unknown>;
    expect(payload).toHaveProperty("allocation_date", today);
    expect(payload).not.toHaveProperty("id");
    expect(payload).not.toHaveProperty("allocation_id");
    expect(JSON.stringify(payload)).not.toContain("transfer_id");

    await expect(duplicateDialog).toBeHidden();
    const progress = page.getByRole("dialog", { name: "ความคืบหน้าการจัดสรร" });
    await expect(progress.getByText(/แบ่งครบแล้ว/)).toBeVisible({ timeout: 20_000 });
    await progress.getByRole("button", { name: "ปิด", exact: true }).click();
    const duplicateRow = page
      .getByTestId("allocation-history-row")
      .filter({ hasText: fixture.duplicateNote });
    await expect(duplicateRow).toBeVisible();
    await expect(editedRow).toBeVisible();

    await duplicateRow.locator("button[aria-haspopup='menu']").click();
    await page.getByRole("menuitem", { name: "ลบการจัดสรรเงิน" }).click();
    const deleteConfirmation = page.getByRole("dialog", { name: "ยืนยันการลบการจัดสรร" });
    await expect(deleteConfirmation).toBeVisible();
    const deletionAccepted = page.waitForResponse((response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname.startsWith("/api/allocation/"),
    );
    await deleteConfirmation.getByRole("button", { name: "ลบการจัดสรร", exact: true }).click();
    expect((await deletionAccepted).status()).toBe(202);

    await expect(duplicateRow).toHaveCount(0);
    await expect(page.getByText("ลบการจัดสรรสำเร็จ", { exact: true })).toBeVisible();
    await expect(editedRow).toBeVisible();

    await editedRow.locator("button[aria-haspopup='menu']").click();
    await page.getByRole("menuitem", { name: "ลบการจัดสรรเงิน" }).click();
    await expect(deleteConfirmation).toBeVisible();
    const legacyDeletionAccepted = page.waitForResponse((response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname.startsWith("/api/allocation/"),
    );
    await deleteConfirmation.getByRole("button", { name: "ลบการจัดสรร", exact: true }).click();
    expect((await legacyDeletionAccepted).status()).toBe(202);
    await expect(editedRow).toHaveCount(0);
  } finally {
    if (fixture) await cleanupAllocationActionFixtures(page, fixture.marker);
  }
});

test("reopens a failed edit and restores the original allocation when leaving", async ({ page }) => {
  const marker = `E2E allocation edit recovery ${Date.now()}`;
  let fixture: Awaited<ReturnType<typeof createAllocationActionFixture>> | null = null;
  try {
    await page.goto("/allocation");
    const announcementClose = page.getByRole("button", { name: "ปิดประกาศ" });
    if (await announcementClose.isVisible()) await announcementClose.click();
    fixture = await createAllocationActionFixture(page, marker);
    const balance = await page.evaluate(async (id) => {
      const response = await fetch("/api/wallet");
      const wallets = await response.json() as { id: string; balance: string }[];
      return Number(wallets.find(wallet => wallet.id === id)?.balance);
    }, fixture.sourceWalletId);
    const amount = Math.floor(balance * 0.75);
    expect(amount).toBeGreaterThan(10);
    await page.reload();
    const row = page.getByTestId("allocation-history-row").filter({ hasText: fixture.originalNote });
    await row.locator("button[aria-haspopup='menu']").click();
    await page.getByRole("menuitem", { name: "แก้ไขการจัดสรรเงิน" }).click();
    const editor = page.getByRole("dialog", { name: "แก้ไขการจัดสรรเงิน" });
    await editor.locator("#allocation-editor-amount").fill(String(amount * 2));
    await editor.locator("#allocation-editor-destination-amount-0").fill(String(amount));
    await editor.locator("#allocation-editor-destination-amount-1").fill(String(amount));
    await editor.getByRole("button", { name: "บันทึกการแก้ไข" }).click();
    await page.getByRole("dialog", { name: "ยืนยันการแก้ไข?" }).getByRole("button", { name: "บันทึกการแก้ไข" }).click();
    const failed = page.getByRole("dialog", { name: "หยุดชั่วคราว" });
    await expect(failed.getByText("1/2 กระเป๋า")).toBeVisible({ timeout: 20000 });
    await expect(failed.getByRole("button", { name: "ทำต่อ" })).toBeEnabled();
    await page.reload();
    await expect(failed.getByText("1/2 กระเป๋า")).toBeVisible({ timeout: 20000 });
    await page.keyboard.press("Escape");
    await failed.getByRole("button", { name: "ยืนยัน", exact: true }).click();
    const reversed = page.getByRole("dialog", { name: "คืนค่ารายการเดิมสำเร็จ" });
    await expect(reversed).toBeVisible({ timeout: 20000 });
    await reversed.getByRole("button", { name: "เสร็จสิ้น" }).click();
    await expect(row.locator("button[aria-haspopup='menu']")).toBeVisible();
    const restored = await page.evaluate(async note => {
      const response = await fetch("/api/allocation");
      const data = await response.json() as { note: string; amount: string }[];
      return data.find(item => item.note === note)?.amount;
    }, fixture.originalNote);
    expect(restored).toBe("10");
  } finally {
    if (fixture) await cleanupAllocationActionFixtures(page, fixture.marker);
  }
});
