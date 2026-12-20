import { mkdirSync } from "node:fs";
import { expect, test } from "./fixtures";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream"] }, permissions: [] });

test("AC3: a refused camera shows the next action instead of a blank screen", async ({ page }) => {
  await page.route("**/api/recognise", (route) => route.abort());
  await page.route("**/api/read-back", (route) => route.abort());
  // Headless Chromium can report a device failure instead of a permission error.
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Camera permission denied", "NotAllowedError"));
  });
  await page.goto("/");
  await page.getByRole("button", { name: /record my own clips/i }).click();
  await page.getByRole("button", { name: /i agree — turn on the camera/i }).click();
  const blocked = page.getByTestId("camera-blocked");
  await expect(blocked.getByRole("heading", { level: 1 })).toHaveText("The camera is blocked");
  await expect(blocked).toContainText("Allow the camera for this site in your browser settings");
  const next = blocked.getByRole("button", { name: /try the sample/i });
  await expect(next).toBeVisible();
  mkdirSync("test-results/evidence", { recursive: true });
  await page.screenshot({ path: "test-results/evidence/05-camera-refused.png", fullPage: true });
  // Recognition is cut off in the browser: this only shows that the next action leads to the sample.
  await next.click();
  await expect(page.getByTestId("item-metformin-dose")).toBeVisible();
});
