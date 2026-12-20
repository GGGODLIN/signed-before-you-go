import { mkdirSync, writeFileSync } from "node:fs";
import type { Locator, Page, Request } from "@playwright/test";
import {
  collect, expect, expectReadBackVideo, formFields, judgePasscode, requireFakeCamera, test, waitUntil, type ReadBack, type Recognition,
} from "./fixtures";

const evidence = "test-results/evidence";
const RECORDED = "your recording · live IRIS 5";
const hideDock = "[data-testid=card-dock] { visibility: hidden !important; }";
type MediaCall = { video: unknown; audio: unknown };

async function shot(target: Page | Locator, name: string) {
  mkdirSync(evidence, { recursive: true });
  await target.screenshot({ path: `${evidence}/${name}.png`, style: hideDock, ...("goto" in target ? { fullPage: true } : {}) });
}

function writeEvidence(name: string, data: unknown) {
  mkdirSync(evidence, { recursive: true });
  writeFileSync(`${evidence}/${name}.json`, JSON.stringify(data, null, 2));
}

async function watchCamera(page: Page) {
  await page.addInitScript(() => {
    const log = window as unknown as { mediaCalls: MediaCall[] };
    log.mediaCalls = [];
    const devices = navigator.mediaDevices;
    if (!devices?.getUserMedia) return;
    const original = devices.getUserMedia.bind(devices);
    devices.getUserMedia = (constraints) => {
      log.mediaCalls.push({ video: constraints?.video ?? null, audio: constraints?.audio ?? null });
      return original(constraints);
    };
  });
  return () => page.evaluate(() => (window as unknown as { mediaCalls: MediaCall[] }).mediaCalls);
}

function isUpload(request: Request): boolean {
  return request.method() === "POST" && new URL(request.url()).pathname === "/api/recognise"
    && (request.headers()["content-type"] ?? "").startsWith("multipart/form-data");
}

// The value reaches the page through a binding, so it never appears as a Playwright call argument in reports.
async function enterJudgePasscode(page: Page) {
  // The home screen renders only after saved state loads from IndexedDB, which can finish after goto resolves.
  await expect(page.getByTestId("judge-passcode")).toBeVisible();
  await page.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>("[data-testid=judge-passcode]");
    if (!input) throw new Error("no judge passcode field");
    const value = await (window as unknown as { readJudgePasscode: () => Promise<string> }).readJudgePasscode();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openRecorder(page: Page) {
  await page.getByRole("button", { name: /record my own clips/i }).click();
  await page.getByRole("button", { name: /i agree — turn on the camera/i }).click();
  await expect(page.getByTestId("camera-preview")).toBeVisible();
}

async function recordFor(page: Page, milliseconds: number) {
  await page.getByRole("button", { name: /^record clip/i }).click();
  await expect(page.getByTestId("recorder-status")).toContainText(/recording/i);
  await page.waitForTimeout(milliseconds);
  await page.getByRole("button", { name: /^stop/i }).click();
  await expect(page.getByTestId("recorder-status")).toContainText(/saved/i);
}

test.describe("self-recorded clips", () => {
  test.use({ injectPasscode: false, permissions: ["camera"] });
  test.beforeAll(requireFakeCamera);

  test("AC1 AC2 AC5 AC6: consent comes before the camera, no microphone, a recording reaches the card on the judge pool", async ({ page }) => {
    const mediaCalls = await watchCamera(page);
    await page.exposeFunction("readJudgePasscode", () => judgePasscode());
    const uploads: Request[] = [];
    const passcodeOutsideApi: string[] = [];
    page.on("request", (request) => {
      if (isUpload(request)) uploads.push(request);
      if (request.headers()["x-judge-passcode"] && !new URL(request.url()).pathname.startsWith("/api/")) {
        passcodeOutsideApi.push(request.url());
      }
    });
    const recognitions = collect<Recognition>(page, "/api/recognise");
    const readBacks = collect<ReadBack>(page, "/api/read-back");

    await page.goto("/");
    await enterJudgePasscode(page);
    await page.getByRole("button", { name: /record my own clips/i }).click();

    await test.step("AC1: the statement comes first and nothing is uploaded or filmed before agreeing", async () => {
      const consent = page.getByTestId("consent");
      await expect(consent.getByRole("heading", { level: 1 })).toHaveText("Before the camera turns on");
      for (const text of ["Sign-Speak", "two IRIS 5 models", "stores nothing", "only in this browser", "14 days", "30 days", "no microphone"]) {
        await expect(consent).toContainText(text);
      }
      await expect(page.getByTestId("camera-preview")).toHaveCount(0);
      expect(await mediaCalls()).toEqual([]);
      expect(uploads).toHaveLength(0);
      await shot(page, "05-consent");
      await page.getByRole("button", { name: /i agree — turn on the camera/i }).click();
      await expect(page.getByTestId("camera-preview")).toBeVisible();
    });

    await test.step("AC2: the browser is asked for the camera only", async () => {
      const calls = await mediaCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].video).toBeTruthy();
      expect(calls[0].audio === true || (typeof calls[0].audio === "object" && calls[0].audio !== null)).toBe(false);
      const permissions = await page.evaluate(async () => ({
        camera: (await navigator.permissions.query({ name: "camera" as PermissionName })).state,
        microphone: (await navigator.permissions.query({ name: "microphone" as PermissionName })).state,
      }));
      expect(permissions.camera).toBe("granted");
      expect(permissions.microphone).not.toBe("granted");
      writeEvidence("05-camera-only", { getUserMedia: calls, permissions });
      await shot(page, "05-camera-only");
    });

    await test.step("AC5: record one clip and send it after consent", async () => {
      await recordFor(page, 5_000);
      await waitUntil(() => recognitions.length >= 1, 240_000, "live recognition of the recorded clip");
      const fields = formFields(uploads[0]);
      expect(Number(fields.durationSeconds)).toBeGreaterThan(3);
      expect(Number(fields.durationSeconds)).toBeLessThanOrEqual(10);
      expect(fields.clipCount).toBe("1");
      expect(fields.version).toBe("1");
      expect(fields["clip.type"]).toMatch(/^video\/(mp4|webm)/);
      expect(uploads[0].headers()["x-judge-passcode"] === judgePasscode()).toBe(true);
      writeEvidence("05-upload-fields", fields);
    });

    const result = recognitions[0].body;
    await test.step("AC6: a valid passcode puts the request on the judge pool", async () => {
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.pool).toBe("judge");
      await expect(page.getByTestId("pool-notice")).toContainText("Judge passcode accepted");
    });

    await test.step("AC5: the recorded item goes through readings, chips, read-back, check and the card", async () => {
      await page.getByRole("button", { name: /check my items/i }).click();
      const entry = page.getByTestId("item-recording-1");
      await expect(entry.getByTestId("version")).toHaveText("Version 1");
      const comparison = result.comparison;
      if (!comparison) throw new Error("no comparison");
      const label = async (source: Locator, models: ("glance" | "gaze")[]) => {
        await expect(source).toContainText(RECORDED);
        for (const model of models) await expect(source).toContainText(result.models[model].jobId ?? "missing");
      };
      if (comparison.held) {
        for (const model of ["glance", "gaze"] as const) {
          const reading = entry.getByTestId(`reading-${model}`);
          await expect(reading.getByTestId("reading-text")).toHaveText(comparison.readings[model]?.text ?? "missing");
          await expect(reading.getByTestId("chip-value")).toHaveText(comparison.readings[model]?.chips.map(({ value }) => value) ?? []);
          await label(reading.getByTestId("source"), [model]);
        }
      } else {
        const draft = entry.getByTestId("draft");
        await expect(draft.getByTestId("reading-text")).toHaveText(comparison.readings.glance?.text ?? "missing");
        await expect(draft.getByTestId("chip-value")).toHaveText(comparison.readings.glance?.chips.map(({ value }) => value) ?? []);
        await label(draft.getByTestId("source"), ["glance", "gaze"]);
      }
      const wantsReadBack = comparison.held || (comparison.readings.glance?.chips.length ?? 0) > 0;
      expect(wantsReadBack, "the metformin camera clip should yield chips or a disagreement").toBe(true);
      await waitUntil(() => readBacks.some(({ requestBody }) => requestBody.requestedVersion === 1), 120_000, "automatic read-back");
      const seen = readBacks.find(({ requestBody }) => requestBody.requestedVersion === 1);
      expect(seen?.body.pool).toBe("judge");
      await expectReadBackVideo(entry.getByTestId("readback").locator("video"), seen?.body);
      await expect(entry.getByTestId("readback").getByTestId("source")).toContainText(seen?.body.generationId ?? "missing");
      await shot(entry, "05-recorded-item");

      if (comparison.held) await entry.getByTestId("reading-gaze").getByRole("button", { name: /use this reading/i }).click();
      const text = comparison.held ? comparison.readings.gaze?.text : comparison.readings.glance?.text;
      await entry.getByRole("button", { name: /looks right/i }).click();
      await expect(entry.getByTestId("card-badge")).toHaveText(/^on card/i);
      await page.getByRole("button", { name: /show my card/i }).click();
      const card = page.getByTestId("visit-card");
      await expect(card.getByRole("heading", { level: 1 })).toHaveText("I need an ASL interpreter");
      const item = card.getByTestId("card-item").filter({ hasText: text ?? "missing" });
      await expect(item).toHaveCount(1);
      await label(item.getByTestId("source"), comparison.held ? ["gaze"] : ["glance", "gaze"]);
      await shot(page, "05-recorded-card");
    });

    expect(passcodeOutsideApi).toEqual([]);
    writeEvidence("05-recorded-run", {
      upload: formFields(uploads[0]),
      recognition: { pool: result.pool, models: result.models, held: result.comparison?.held, reason: result.comparison?.reason },
      readBacks: readBacks.map(({ requestBody, body }) => ({ version: requestBody.requestedVersion, ok: body.ok, pool: body.pool, generationId: body.generationId })),
    });
  });

  test("AC4: recording stops by itself at 10 seconds and a fourth clip cannot start", async ({ page }) => {
    const uploads: Record<string, string>[] = [];
    // These clips only exercise the recorder; recognition is cut off in the browser so no credit is spent.
    await page.route("**/api/recognise", async (route) => {
      uploads.push(formFields(route.request()));
      await route.abort();
    });
    await page.route("**/api/read-back", (route) => route.abort());
    await page.goto("/");
    await openRecorder(page);

    const started = Date.now();
    await page.getByRole("button", { name: /^record clip 1/i }).click();
    await expect(page.getByTestId("recorder-status")).toContainText(/recording/i);
    await expect(page.getByTestId("recorder-status")).toContainText(/saved/i, { timeout: 15_000 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(9_000);
    expect(elapsed).toBeLessThan(12_000);
    await waitUntil(() => uploads.length === 1, 10_000, "first clip upload");
    expect(Number(uploads[0].durationSeconds)).toBeGreaterThanOrEqual(9.5);
    expect(Number(uploads[0].durationSeconds)).toBeLessThanOrEqual(10);

    await recordFor(page, 1_500);
    await recordFor(page, 1_500);
    await waitUntil(() => uploads.length === 3, 10_000, "three clip uploads");
    expect(uploads.map(({ clipCount }) => clipCount)).toEqual(["1", "2", "3"]);
    await expect(page.getByTestId("clip-limit")).toContainText("3 of 3");
    await expect(page.getByRole("button", { name: /^record clip/i })).toBeDisabled();
    await shot(page, "05-ten-seconds-and-limit");

    await page.getByRole("button", { name: /check my items/i }).click();
    await expect(page.locator("[data-testid^='item-recording-']")).toHaveCount(3);
    await expect(page.getByRole("button", { name: /record another clip/i })).toHaveCount(0);
    writeEvidence("05-ten-seconds-and-limit", { elapsedMs: elapsed, uploads });
  });

  test("AC6: a wrong passcode keeps the public pool and says so", async ({ page }) => {
    const headers: (string | undefined)[] = [];
    let releaseOtherSamples!: () => void;
    const otherSamples = new Promise<void>((resolve) => { releaseOtherSamples = resolve; });
    await page.route("**/api/recognise", async (route) => {
      const body = route.request().postDataJSON() as { sampleId?: string };
      // The real request stays the latest one; aborting the others earlier would start replay read-backs.
      if (body.sampleId !== "penicillin-allergy") {
        await otherSamples;
        return route.abort().catch(() => undefined);
      }
      headers.push(route.request().headers()["x-judge-passcode"]);
      await route.fallback();
    });
    await page.route("**/api/read-back", async (route) => {
      await otherSamples;
      await route.abort().catch(() => undefined);
    });
    const recognitions = collect<Recognition>(page, "/api/recognise");

    try {
      await page.goto("/");
      await page.getByTestId("judge-passcode").fill("000000000000");
      await page.getByRole("button", { name: /try the sample/i }).click();
      await waitUntil(() => recognitions.length >= 1, 240_000, "one live recognition");
      const result = recognitions[0].body;
      expect(headers).toEqual(["000000000000"]);
      expect(result.pool).toBe("public");
      const notice = page.getByTestId("pool-notice");
      await expect(notice).toContainText("Passcode not accepted");
      await expect(notice).toContainText("public quota");
      await shot(page, "05-wrong-passcode");

      const stored = await page.evaluate(() => new Promise<string>((resolve) => {
        const request = indexedDB.open("signed-before-you-go");
        request.onsuccess = () => {
          const store = request.result.transaction("state", "readonly").objectStore("state").get("app");
          store.onsuccess = () => resolve(JSON.stringify(store.result ?? null));
        };
      }));
      expect(stored.includes("000000000000")).toBe(false);
      expect(await page.evaluate(() => JSON.stringify(localStorage) + document.cookie)).not.toContain("000000000000");
      await page.reload();
      await page.getByRole("button", { name: /^home$/i }).click();
      await expect(page.getByTestId("judge-passcode")).toHaveValue("");
      writeEvidence("05-wrong-passcode", { sentHeader: "000000000000", pool: result.pool, jobIds: result.models });
    } finally {
      releaseOtherSamples();
    }
  });
});
