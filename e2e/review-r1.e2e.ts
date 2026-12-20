import type { Page } from "@playwright/test";
import { expect, formFields, requireFakeCamera, test } from "./fixtures";

const sample = /try the sample/i;
const home = /^home$/i;
const check = /looks right/i;
const record = /^record clip/i;
const today = new Date("2027-03-14T04:30:00Z");
const models = {
  glance: { model: "iris.5.glance", jobId: "job_a" },
  gaze: { model: "iris.5.gaze", jobId: "job_b" },
};
const line = { text: "I need help.", chips: [] };
const both = { held: false, reason: null, ruleVersion: 1, readings: { glance: line, gaze: line } };
const failure = { code: "job-failed", action: "skip", upstreamStatus: 200, upstreamCode: "inference_failed" };
const generation = {
  ok: true, source: "live", pool: "public", model: "slg.3.md", generationId: "generation_fixture",
  expiresAt: 2_000_000_000, durationSeconds: null, url: "/samples/metformin-dose.mp4",
};

test.use({ injectPasscode: false, timezoneId: "America/New_York" });

async function setup(page: Page, { recognition = {}, avatar = {}, status = 200 } = {}) {
  const requests: { count: string | undefined; passcode: boolean }[] = [];
  await page.route("**/api/recognise", async (route) => {
    const request = route.request();
    const fields = formFields(request);
    const body = fields.version ? fields : request.postDataJSON();
    requests.push({ count: fields.clipCount, passcode: Boolean(request.headers()["x-judge-passcode"]) });
    await route.fulfill({ status, json: {
      source: "live", ok: true, pool: "public", version: Number(body.version), sampleId: body.sampleId ?? null,
      cleanup: { status: "deleted" }, models, comparison: both, drafts: { glance: line, gaze: line }, ...recognition,
    } });
  });
  await page.route("**/api/read-back", (route) => route.fulfill({ json: {
    ...generation, version: route.request().postDataJSON().requestedVersion, ...avatar,
  } }));
  return requests;
}

async function openSample(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: sample }).click();
  return page.getByTestId("item-metformin-dose");
}

async function openRecorder(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: /record my own clips/i }).click();
  await page.getByRole("button", { name: /i agree/i }).click();
}

async function captureClip(page: Page) {
  await page.getByRole("button", { name: record }).click();
  const status = page.getByTestId("recorder-status");
  await expect(status).toContainText(/recording/i);
  await page.waitForTimeout(350);
  await page.getByRole("button", { name: /^stop$/i }).click();
  await expect(status).toContainText(/saved/i);
}

async function checkItems(page: Page) {
  await page.getByRole("button", { name: /check my items/i }).click();
}

test.describe("recording review", () => {
  test.use({ permissions: ["camera"] });
  test.beforeAll(requireFakeCamera);

  test("F12: Home confirms replacement before starting a fresh recording run", async ({ page }) => {
    await setup(page);
    await openRecorder(page);
    await captureClip(page);
    await checkItems(page);
    const first = page.getByTestId("item-recording-1");
    await first.getByRole("button", { name: check }).click();
    await page.getByRole("button", { name: home }).click();
    await page.getByRole("button", { name: /record my own clips/i }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(/replace/i);
    // The question must sit with the button that raised it, not further down the page.
    const startActions = page.locator("section", { has: page.getByRole("button", { name: /record my own clips/i }) });
    await expect(startActions.getByRole("alertdialog")).toHaveCount(1);
    await expect(dialog).toBeInViewport();
    await dialog.getByRole("button", { name: /keep/i }).click();
    await page.getByRole("button", { name: /continue with my items/i }).click();
    await expect(first.getByTestId("card-badge")).toContainText(/^on card/i);
    await page.getByRole("button", { name: home }).click();
    await page.getByRole("button", { name: /record my own clips/i }).click();
    await dialog.getByRole("button", { name: /replace/i }).click();
    await captureClip(page);
    await checkItems(page);
    await expect(first.getByTestId("card-badge")).toHaveText("Not on card");
    await expect(page.getByTestId("item-recording-2")).toHaveCount(0);
  });

  test("F13: skipping a recording does not make a fourth slot available", async ({ page }) => {
    const requests = await setup(page, { status: 502, recognition: {
      ok: false, error: failure, comparison: { ...both, held: true, reason: "model-failed", readings: {} }, drafts: {},
    } });
    await openRecorder(page);
    for (let index = 0; index < 3; index++) await captureClip(page);
    await checkItems(page);
    await page.getByTestId("item-recording-1").getByRole("button", { name: /skip this item/i }).click();
    await expect(page.getByTestId("item-recording-2")).toBeVisible();
    await expect(page.getByRole("button", { name: /record another clip/i })).toHaveCount(0);
    expect(requests.map(({ count }) => count)).toEqual(["1", "2", "3"]);
  });

  test("F14: a successful recording can be recorded again without losing its old clip on Back", async ({ page }) => {
    const requests = await setup(page);
    await openRecorder(page);
    await captureClip(page);
    await checkItems(page);
    const first = page.getByTestId("item-recording-1");
    await expect(first.getByTestId("draft")).toBeVisible();
    await first.getByRole("button", { name: /record again/i }).click();
    await page.getByRole("button", { name: /^back$/i }).click();
    await expect(first.getByLabel("Your clip 1")).toBeVisible();
    await expect(first.getByTestId("version")).toHaveText("Version 1");
    await first.getByRole("button", { name: /record again/i }).click();
    await page.getByRole("button", { name: /^record clip 1 again$/i }).click();
    await page.waitForTimeout(350);
    await page.getByRole("button", { name: /^stop$/i }).click();
    await expect(first.getByTestId("version")).toHaveText("Version 2");
    await expect.poll(() => requests.map(({ count }) => count)).toEqual(["1", "1"]);
  });

  test("F15: an unconfirmed deletion is visible and the draft is still usable", async ({ page }) => {
    await setup(page, { recognition: { cleanup: { status: "failed", upstreamStatus: 503, upstreamCode: "unavailable" } } });
    await openRecorder(page);
    await captureClip(page);
    await checkItems(page);
    const first = page.getByTestId("item-recording-1");
    await expect.soft(first).toContainText("We could not confirm the video was deleted at Sign-Speak");
    await first.getByRole("button", { name: check }).click();
    await expect(first.getByTestId("card-badge")).toContainText(/^on card/i);
    await expect(page.getByTestId("privacy-note")).toContainText(/ask Sign-Speak to delete/i);
  });

  for (const readings of [{}, { gaze: line }]) {
    const one = "gaze" in readings;
    test(`F16${one ? "/F23" : ""}: ${one ? "only reading B is available" : "zero readings only allow recovery"}`, async ({ page }) => {
      await setup(page, { status: 502, recognition: {
        ok: false, error: failure, comparison: { ...both, held: true, reason: "model-failed", readings }, drafts: readings,
      } });
      await openRecorder(page);
      await captureClip(page);
      await checkItems(page);
      const first = page.getByTestId("item-recording-1");
      await expect(first.getByTestId("failure")).toBeVisible();
      if (one) {
        await expect.soft(first.getByTestId("held-note")).toContainText(/only reading B/i);
        const avatar = first.getByTestId("readback");
        await expect.soft(avatar).toContainText(/it signs reading B\./i);
        const source = avatar.getByTestId("source");
        await expect.soft(source).toContainText("iris.5.gaze · job_b");
        await expect.soft(source).not.toContainText("job_a");
        await expect(source).toContainText("avatar: live · slg.3.md · generation_fixture");
      } else {
        await expect.soft(first.getByTestId("held-note")).toHaveCount(0);
        await expect.soft(first.getByTestId("readback")).toHaveCount(0);
        for (const action of [/record again/i, /send again/i, /skip this item/i]) {
          await expect.soft(first.getByRole("button", { name: action })).toBeVisible();
        }
      }
    });
  }

  test("F25: trying the sample from an error asks before replacing recordings", async ({ page }) => {
    await setup(page, { status: 503, recognition: {
      ok: false, error: { ...failure, code: "provider-unavailable", action: "try-sample" }, comparison: null, drafts: {},
    } });
    await openRecorder(page);
    await captureClip(page);
    await checkItems(page);
    const first = page.getByTestId("item-recording-1");
    await first.getByRole("button", { name: sample }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(/replace/i);
    await dialog.getByRole("button", { name: /keep/i }).click();
    await expect(first.getByLabel("Your clip 1")).toBeVisible();
  });

  test("F29: the recorder discards a stop delayed beyond ten seconds", async ({ page }) => {
    const requests = await setup(page);
    await page.addInitScript(() => {
      const original = window.setTimeout;
      Object.defineProperty(window, "setTimeout", {
        value: (callback: TimerHandler, delay?: number, ...args: unknown[]) =>
          original(callback, delay === 9900 ? delay + 700 : delay, ...args),
      });
    });
    await openRecorder(page);
    await page.getByRole("button", { name: record }).click();
    await expect(page.getByTestId("recorder-status")).toContainText("That clip ran past 10 seconds", { timeout: 15_000 });
    expect(requests).toHaveLength(0);
  });

  test("F30: a pending stop event cannot upload after leaving the recorder", async ({ page }) => {
    const requests = await setup(page);
    await page.addInitScript(() => {
      const stop = MediaRecorder.prototype.stop;
      MediaRecorder.prototype.stop = function () {
        const callback = this.onstop;
        this.onstop = null;
        this.addEventListener("stop", (event) => {
          Object.assign(window, { releaseStop: () => callback?.call(this, event) });
        }, { once: true });
        stop.call(this);
      };
    });
    await openRecorder(page);
    await page.getByRole("button", { name: record }).click();
    await page.waitForTimeout(350);
    await page.getByRole("button", { name: /^stop$/i }).click();
    await page.waitForFunction(() => "releaseStop" in window);
    await page.getByRole("button", { name: /^back$/i }).click();
    await expect(page.getByRole("heading", { name: "Signed Before You Go" })).toBeVisible();
    await page.evaluate(() => (window as unknown as { releaseStop: () => void }).releaseStop());
    await page.waitForTimeout(500);
    expect(requests).toHaveLength(0);
    await expect(page.getByRole("button", { name: /continue with my items/i })).toHaveCount(0);
  });

  for (const fault of ["missing recorder", "start throws", "track ends"] as const) {
    test(`F31: ${fault} gives a camera recovery action`, async ({ page }) => {
      await setup(page);
      await page.addInitScript((kind) => {
        if (kind === "missing recorder") Object.defineProperty(window, "MediaRecorder", { value: undefined });
        if (kind === "start throws") MediaRecorder.prototype.start = () => { throw new DOMException("Synthetic failure", "NotSupportedError"); };
        if (kind === "track ends") {
          const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
          navigator.mediaDevices.getUserMedia = async (options) => {
            const stream = await get(options);
            const [track] = stream.getVideoTracks();
            Object.assign(window, { endTrack: () => { track.stop(); track.dispatchEvent(new Event("ended")); } });
            return stream;
          };
        }
      }, fault);
      await openRecorder(page);
      if (fault === "start throws") await page.getByRole("button", { name: record }).click();
      if (fault === "track ends") {
        await expect(page.getByRole("button", { name: record })).toBeEnabled();
        await page.evaluate(() => (window as unknown as { endTrack: () => void }).endTrack());
      }
      const blocked = page.getByTestId("camera-blocked");
      await expect(blocked.getByRole("button", { name: /try.*again/i })).toBeVisible();
      await expect(blocked.getByRole("button", { name: sample })).toBeVisible();
    });
  }
});

test("F17/F28: the next calendar day is restored when the user starts over", async ({ page }) => {
  await page.clock.setFixedTime(today);
  await setup(page);
  await openSample(page);
  const date = page.getByLabel("Appointment date");
  await expect.soft(date).toHaveValue("2027-03-14");
  await date.fill("2027-04-12");
  await page.getByRole("button", { name: /start over/i }).click();
  await page.getByRole("button", { name: /yes, delete everything/i }).click();
  await page.getByRole("button", { name: sample }).click();
  await expect(date).toHaveValue("2027-03-14");
});

test("F18: a failed avatar generation names the avatar job", async ({ page }) => {
  await setup(page, { avatar: { ok: false, error: failure } });
  const item = await openSample(page);
  await item.getByRole("button", { name: /sign it back/i }).click();
  await expect(item.getByTestId("readback-failure")).toContainText("the avatar generation failed");
});

test("F19: a stale tab cannot restore an item after the other tab resets", async ({ page, context }) => {
  await setup(page);
  const item = await openSample(page);
  await item.getByRole("button", { name: check }).click();
  await page.reload();
  await expect(item.getByTestId("card-badge")).toContainText(/^on card/i);
  const stale = await context.newPage();
  await stale.goto("/");
  await expect(stale.getByTestId("item-metformin-dose").getByTestId("card-badge")).toContainText(/^on card/i);
  await page.getByRole("button", { name: /start over/i }).click();
  await page.getByRole("button", { name: /yes, delete everything/i }).click();
  await stale.getByRole("button", { name: /show my card/i }).click();
  await expect(stale.getByText("Updated in another tab", { exact: true })).toBeVisible();
  await expect(stale.getByRole("button", { name: /continue with my items/i })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: sample })).toBeVisible();
  await expect(page.getByRole("button", { name: /continue with my items/i })).toHaveCount(0);
});

test("F20: an IndexedDB transaction aborted after put is reported as unsaved", async ({ page }) => {
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (this.name === "state") request.addEventListener("success", () => this.transaction.abort());
      return request;
    };
  });
  await setup(page);
  const item = await openSample(page);
  await expect(item.getByTestId("draft")).toBeVisible();
  await expect(page.getByText(/not saved on this device/i)).toBeVisible();
});

test("F21: a denied IndexedDB getter falls back to working in memory", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "indexedDB", {
    get() { throw new DOMException("Storage is disabled", "SecurityError"); },
  }));
  await setup(page);
  const item = await openSample(page);
  await expect(item.getByTestId("draft")).toBeVisible();
  await expect(page.getByText(/this browser is not saving/i)).toBeVisible();
});

test("F22: a passcode that cannot be sent in the header uses the public pool", async ({ page }) => {
  const requests = await setup(page);
  await page.goto("/");
  await page.getByTestId("judge-passcode").fill("錯誤");
  await page.getByRole("button", { name: sample }).click();
  await expect(page.getByTestId("item-metformin-dose").getByTestId("draft")).toBeVisible();
  await expect(page.getByTestId("pool-notice")).toContainText("Passcode not accepted");
  expect(requests.map(({ passcode }) => passcode)).toEqual([false, false, false]);
});

test("F23: replayed readings and a live avatar have distinct labels", async ({ page }) => {
  await setup(page, { status: 503, recognition: { ok: false, error: failure, drafts: {}, comparison: null } });
  const item = await openSample(page);
  const label = item.getByTestId("readback").getByTestId("source");
  await expect.soft(label).toContainText("replayed sample · metformin-dose");
  await expect(label).toContainText("avatar: live · slg.3.md · generation_fixture");
});

test("F23: agreed drafts label only the reading used to make the avatar", async ({ page }) => {
  await setup(page);
  const item = await openSample(page);
  await item.getByRole("button", { name: /sign it back/i }).click();
  const label = item.getByTestId("readback").getByTestId("source");
  await expect(label).toContainText("iris.5.glance · job_a");
  await expect(label).not.toContainText("job_b");
  await expect(label).toContainText("avatar: live · slg.3.md · generation_fixture");
});

test("F24: an older request cannot replace the latest pool notice", async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let starts = 0;
  await setup(page);
  await page.route("**/api/recognise", async (route) => {
    const body = route.request().postDataJSON();
    const old = route.request().headers()["x-judge-passcode"] === "older-fixture";
    if (old) { starts++; await held; }
    await route.fulfill({ json: {
      ok: true, source: "live", pool: old ? "judge" : "public", version: body.version,
      sampleId: body.sampleId, cleanup: { status: "deleted" }, models, comparison: both, drafts: { glance: line, gaze: line },
    } });
  });
  try {
    await page.goto("/");
    await page.getByTestId("judge-passcode").fill("older-fixture");
    await page.getByRole("button", { name: sample }).click();
    await expect.poll(() => starts).toBe(3);
    await page.getByRole("button", { name: home }).click();
    await page.getByTestId("judge-passcode").fill("newer-fixture");
    await page.getByRole("button", { name: sample }).click();
    const dialog = page.getByRole("alertdialog");
    if (await dialog.isVisible()) await dialog.getByRole("button", { name: /replace/i }).click();
    await expect(page.getByTestId("pool-notice")).toContainText("Passcode not accepted");
    const delayed = page.waitForResponse((response) => response.url().endsWith("/api/recognise") &&
      response.request().headers()["x-judge-passcode"] === "older-fixture");
    release();
    await delayed;
    await page.waitForTimeout(500);
    await expect(page.getByTestId("pool-notice")).toContainText("Passcode not accepted");
  } finally {
    release();
  }
});

test("F26/F27: card and reset focus move, and checked counts have a status region", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 620 });
  await setup(page);
  const item = await openSample(page);
  const reset = page.getByRole("button", { name: /start over/i });
  await reset.click();
  const keep = page.getByRole("button", { name: /keep them/i });
  await expect.soft(keep).toBeFocused();
  await keep.click();
  await expect.soft(reset).toBeFocused();
  await item.getByRole("button", { name: check }).click();
  await expect.soft(page.getByTestId("card-dock").getByRole("status")).toContainText("1 of 3 on card");
  const show = page.getByRole("button", { name: /show my card/i });
  await show.click();
  const heading = page.getByRole("heading", { name: "I need an ASL interpreter" });
  await expect.soft(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  await page.getByRole("button", { name: /back to my items/i }).click();
  await reset.click();
  await page.getByRole("button", { name: /yes, delete everything/i }).click();
  await expect(page.getByRole("heading", { name: "Signed Before You Go" })).toBeFocused();
});

test("F32: privacy and consent say that edited English goes to Sign-Speak for the avatar", async ({ page }) => {
  await page.goto("/");
  await expect.soft(page.getByTestId("privacy-note")).toContainText(/English.*edits.*Sign-Speak.*avatar/i);
  await page.getByRole("button", { name: /record my own clips/i }).click();
  await expect(page.getByTestId("consent")).toContainText(/English.*edits.*Sign-Speak.*avatar/i);
});

test("F33/F34: long values wrap on mobile and focus has at least 3:1 contrast", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 620 });
  const dose = { text: "I take 5 mg.", chips: [{ kind: "number", value: "5", start: 7, end: 8 }] };
  await setup(page, { recognition: { comparison: { ...both, readings: { glance: dose, gaze: dose } } } });
  const item = await openSample(page);
  await item.getByRole("button", { name: "Edit 5" }).click();
  await item.getByLabel("New value").fill("sulfamethoxazole".repeat(8));
  await item.getByRole("button", { name: "Save" }).click();
  await expect.soft.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  const chip = item.getByRole("button", { name: /^edit sulfamethoxazole/i });
  await chip.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(chip).toBeFocused();
  await expect(chip).toHaveCSS("outline-style", "solid");
  const colors = await chip.evaluate((button) => {
    const root = getComputedStyle(document.documentElement);
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: number[]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    const outline = luminance(getComputedStyle(button).outlineColor.match(/\d+/g)!.slice(0, 3).map(Number));
    return ["--background", "--panel", "--warn-soft", "--danger-soft"].map((name) => {
      const hex = root.getPropertyValue(name).trim().slice(1);
      const bytes = hex.length === 3 ? Array.from(hex, (digit) => digit.repeat(2)) : hex.match(/../g) ?? [];
      const background = luminance(bytes.map((byte) => parseInt(byte, 16)));
      return (Math.max(outline, background) + 0.05) / (Math.min(outline, background) + 0.05);
    });
  });
  expect.soft(Math.min(...colors)).toBeGreaterThanOrEqual(3);
  await item.getByRole("button", { name: check }).click();
  await page.getByRole("button", { name: /show my card/i }).click();
  await expect.soft.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});
