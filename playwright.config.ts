import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.PREVIEW_URL;
// A .y4m or .mjpeg file the browser serves as its camera; the remote run converts a sample clip into it.
const fakeCamera = process.env.FAKE_CAMERA;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  // Each run spends real recognition credit, so failures are never retried.
  retries: 0,
  workers: 1,
  fullyParallel: false,
  timeout: 420_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
    ["json", { outputFile: "test-results/report.json" }],
  ],
  use: {
    baseURL,
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    // Traces would record the bypass and passcode headers.
    trace: "off",
    video: "off",
    screenshot: "off",
    ...devices["Desktop Chrome"],
    launchOptions: {
      args: fakeCamera
        ? ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${fakeCamera}`]
        : [],
    },
  },
});
