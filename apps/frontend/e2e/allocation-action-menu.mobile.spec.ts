import { expect, test } from "@playwright/test";
import {
  cleanupAllocationActionFixtures,
  createAllocationActionFixture,
} from "./allocation-action-menu.helpers";

test("allocation action menu and editor fit on a mobile viewport", async ({ page }) => {
  const marker = `E2E allocation action menu mobile ${Date.now()}`;
  let fixture: Awaited<ReturnType<typeof createAllocationActionFixture>> | null = null;

  try {
    await page.goto("/allocation");
    const announcementClose = page.getByRole("button", { name: "ปิดประกาศ" });
    if (await announcementClose.isVisible()) await announcementClose.click();
    await expect(page.getByRole("heading", { name: "จัดสรรเงิน", exact: true })).toBeVisible();
    fixture = await createAllocationActionFixture(page, marker);
    await page.reload();

    const row = page
      .getByTestId("allocation-history-row")
      .filter({ hasText: fixture.originalNote });
    await expect(row).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);

    await row.locator("button[aria-haspopup='menu']").click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    const viewport = page.viewportSize();
    expect(menuBox).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewport!.width);

    await menu.getByRole("menuitem", { name: "แก้ไขการจัดสรรเงิน" }).click();
    const dialog = page.getByRole("dialog", { name: "แก้ไขการจัดสรรเงิน" });
    await expect(dialog).toBeVisible();
    const dialogBox = await dialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(viewport!.width);
    expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(viewport!.height);
    await expect(dialog.getByRole("button", { name: "ปิดหน้าต่าง" })).toBeVisible();
    await page.mouse.click(1, 1);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(row.locator("button[aria-haspopup='menu']")).toBeFocused();

    await row.locator("button[aria-haspopup='menu']").click();
    await page.getByRole("menuitem", { name: "แก้ไขการจัดสรรเงิน" }).click();
    await dialog.locator("#allocation-editor-amount").fill("12");
    await dialog.locator("#allocation-editor-destination-amount-0").fill("6");
    await dialog.locator("#allocation-editor-destination-amount-1").fill("6");
    await dialog.getByRole("button", { name: "บันทึกการแก้ไข" }).click();
    await page.getByRole("dialog", { name: "ยืนยันการแก้ไข?" }).getByRole("button", { name: "บันทึกการแก้ไข" }).click();
    const progress = page.getByRole("dialog", { name: "แก้ไขสำเร็จ" });
    await expect(progress.getByText("2/2 กระเป๋า")).toBeVisible({ timeout: 20000 });
    const progressBox = await progress.boundingBox();
    expect(progressBox).not.toBeNull();
    expect(progressBox!.x).toBeGreaterThanOrEqual(0);
    expect(progressBox!.y).toBeGreaterThanOrEqual(0);
    expect(progressBox!.x + progressBox!.width).toBeLessThanOrEqual(viewport!.width);
    expect(progressBox!.y + progressBox!.height).toBeLessThanOrEqual(viewport!.height);
    await progress.getByRole("button", { name: "เสร็จสิ้น" }).click();
  } finally {
    if (fixture) await cleanupAllocationActionFixtures(page, fixture.marker);
  }
});
