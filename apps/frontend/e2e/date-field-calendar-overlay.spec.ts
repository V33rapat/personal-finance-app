import { expect, test } from "@playwright/test";
import { dateFieldValue } from "./date-format.helpers";
import { getBangkokToday } from "./spending-budget.helpers";
import { openTransferForm } from "./transfer-wallet-validation.helpers";

test.describe("Transfer date calendar overlay", () => {
  test("renders in a portal above the blurred form card", async ({ page }) => {
    await openTransferForm(page);
    await page
      .getByRole("button", { name: "เลือกวันที่จากปฏิทิน: วันที่โอน" })
      .click();

    const calendar = page.locator(
      '[role="dialog"][aria-label="เลือกวันที่จากปฏิทิน: วันที่โอน"]',
    );
    await expect(calendar).toBeVisible();

    expect(
      await calendar.evaluate((element) => element.parentElement === document.body),
    ).toBe(true);

    const bounds = await calendar.boundingBox();
    const viewport = page.viewportSize();
    expect(bounds).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport!.width);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport!.height);

    const topmostIsCalendar = await calendar.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const points = [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + 12, rect.top + 12],
        [rect.right - 12, rect.bottom - 12],
      ];
      return points.every(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit !== null && element.contains(hit);
      });
    });
    expect(topmostIsCalendar).toBe(true);

    const today = getBangkokToday();
    await calendar
      .getByRole("button", {
        name: `เลือกวันที่จากปฏิทิน: ${dateFieldValue(today)}`,
        exact: true,
      })
      .click();
    await expect(page.getByTestId("transfer-date")).toHaveValue(
      dateFieldValue(today),
    );
    await expect(calendar).toBeHidden();
  });
});
