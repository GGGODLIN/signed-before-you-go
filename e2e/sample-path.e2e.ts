import { mkdirSync, writeFileSync } from "node:fs";
import type { APIResponse, Locator, Page } from "@playwright/test";
import {
  collect, expect, expectReadBackVideo, fetchWithSecrets, test, waitUntil, type ReadBack, type Recognition,
} from "./fixtures";

const evidence = "test-results/evidence";
const LIVE = "pre-recorded input · live IRIS 5";
const REPLAY = "replayed sample";
const appointmentDate = "2027-01-04";
const samples = ["appointment-three-oclock", "metformin-dose", "penicillin-allergy"] as const;
type Model = "glance" | "gaze";

// The fixed card bar would otherwise be painted over the middle of full-page and element shots.
const hideDock = "[data-testid=card-dock] { visibility: hidden !important; }";

async function shot(target: Page | Locator, name: string) {
  mkdirSync(evidence, { recursive: true });
  await target.screenshot({ path: `${evidence}/${name}.png`, style: hideDock, ...("goto" in target ? { fullPage: true } : {}) });
}

function writeEvidence(name: string, data: unknown) {
  mkdirSync(evidence, { recursive: true });
  writeFileSync(`${evidence}/${name}.json`, JSON.stringify(data, null, 2));
}

function item(page: Page, sampleId: string): Locator {
  return page.getByTestId(`item-${sampleId}`);
}

async function startSample(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: /try the sample/i }).click();
}

async function expectLiveSource(source: Locator, receipts: { model: string; jobId: string | null }[]) {
  await expect(source).toContainText(LIVE);
  for (const { model, jobId } of receipts) {
    expect(jobId, `job id for ${model}`).toBeTruthy();
    await expect(source).toContainText(model);
    await expect(source).toContainText(jobId ?? "missing job id");
  }
}

async function openCard(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /show my card/i }).click();
  const card = page.getByTestId("visit-card");
  await expect(card.getByRole("heading", { level: 1 })).toHaveText("I need an ASL interpreter");
  return card;
}

async function closeCard(page: Page) {
  await page.getByRole("button", { name: /back to my items/i }).click();
  await expect(page.getByTestId("visit-card")).toHaveCount(0);
}

function shownText(result: Recognition): string {
  const readings = result.comparison?.readings;
  const text = result.comparison?.held ? readings?.gaze?.text : readings?.glance?.text;
  if (!text) throw new Error(`no reading for ${result.sampleId}`);
  return text;
}

// The route handler holds one real response until the test releases it, so the
// delivery order is fixed while both recognitions still run against the live API.
function holdRecognition(page: Page, subject: string, heldVersion: number) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const fetched: Promise<APIResponse>[] = [];
  const ready = page.route("**/api/recognise", async (route) => {
    const body = route.request().postDataJSON() as { sampleId?: string; version?: number };
    // Other samples never leave the browser, so they cost nothing.
    if (body.sampleId !== subject) return route.abort();
    const response = fetchWithSecrets(route);
    fetched.push(response);
    if (body.version === heldVersion) await released;
    await route.fulfill({ response: await response });
  });
  return { ready, release, fetched };
}

test("AC1 AC2 AC4 AC5 AC7 AC8: a judge reaches a checked card from the live sample without a camera", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    const counter = window as unknown as { cameraRequests: number };
    counter.cameraRequests = 0;
    const devices = navigator.mediaDevices;
    if (devices?.getUserMedia) {
      const original = devices.getUserMedia.bind(devices);
      devices.getUserMedia = (constraints) => {
        counter.cameraRequests += 1;
        return original(constraints);
      };
    }
  });
  const recognitions = collect<Recognition>(page, "/api/recognise");
  const readBacks = collect<ReadBack>(page, "/api/read-back");
  const cameraRequests = () => page.evaluate(() => (window as unknown as { cameraRequests: number }).cameraRequests);

  const started = Date.now();
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Signed Before You Go");
  const privacy = page.getByTestId("privacy-note");
  await expect(privacy).toContainText("only in this browser");
  await expect(privacy).toContainText("Clearing browser data deletes them");
  await page.getByRole("button", { name: /try the sample/i }).click();
  await page.getByLabel("Appointment date").fill(appointmentDate);

  await waitUntil(() => recognitions.length >= 3, 240_000, "three live sample recognitions");
  const results = recognitions.map(({ body }) => body);
  for (const result of results) {
    expect(result.ok, `live recognition for ${result.sampleId}: ${JSON.stringify(result)}`).toBe(true);
  }
  expect(results.map(({ sampleId }) => sampleId).sort()).toEqual([...samples].sort());
  const bySample = (sampleId: string) => {
    const found = results.find((result) => result.sampleId === sampleId);
    if (!found) throw new Error(`no result for ${sampleId}`);
    return found;
  };

  await test.step("AC2: every live draft shows the live label with model and job id", async () => {
    for (const result of results) {
      const entry = item(page, result.sampleId ?? "");
      await expect(entry.getByTestId("version")).toHaveText("Version 1");
      const comparison = result.comparison;
      if (!comparison) throw new Error(`no comparison for ${result.sampleId}`);
      if (comparison.held) {
        for (const model of ["glance", "gaze"] as const) {
          const reading = entry.getByTestId(`reading-${model}`);
          const expected = comparison.readings[model];
          await expect(reading.getByTestId("reading-text")).toHaveText(expected?.text ?? "missing");
          await expect(reading.getByTestId("chip-value")).toHaveText(expected?.chips.map(({ value }) => value) ?? []);
          await expectLiveSource(reading.getByTestId("source"), [result.models[model]]);
        }
      } else {
        const draft = entry.getByTestId("draft");
        const glance = comparison.readings.glance;
        await expect(draft.getByTestId("reading-text")).toHaveText(glance?.text ?? "missing");
        await expect(draft.getByTestId("chip-value")).toHaveText(glance?.chips.map(({ value }) => value) ?? []);
        await expectLiveSource(draft.getByTestId("source"), [result.models.glance, result.models.gaze]);
      }
    }
    await shot(page, "04-live-labels");
  });

  await test.step("AC4: the held item shows both readings with chips and its read-back starts by itself", async () => {
    const held = results.filter(({ comparison }) => comparison?.held);
    expect(held.length, "at least one sample is held (metformin-dose was held in the 2026-12-20 runs)").toBeGreaterThan(0);
    const expectedReadBacks = results.filter(({ comparison }) =>
      comparison?.held || (comparison?.readings.glance?.chips.length ?? 0) > 0);
    await waitUntil(() => expectedReadBacks.every((result) => readBacks.some(({ requestBody }) =>
      requestBody.requestedVersion === 1 && readBackMatches(String(requestBody.text), result))), 180_000,
    "automatic read-back for every held item or item with chips");

    for (const result of expectedReadBacks) {
      const seen = readBacks.find(({ requestBody }) => requestBody.requestedVersion === 1
        && readBackMatches(String(requestBody.text), result));
      const panel = item(page, result.sampleId ?? "").getByTestId("readback");
      await expectReadBackVideo(panel.locator("video"), seen?.body);
      const source = panel.getByTestId("source");
      await expect(source).toContainText(LIVE);
      await expect(source).toContainText(seen?.body.model ?? "missing");
      await expect(source).toContainText(seen?.body.generationId ?? "missing");
    }
    const quiet = results.filter((result) => !expectedReadBacks.includes(result));
    for (const result of quiet) {
      expect(readBacks.some(({ requestBody }) => String(requestBody.text).includes(shownText(result)))).toBe(false);
      await expect(item(page, result.sampleId ?? "").getByRole("button", { name: /sign it back to me/i })).toBeVisible();
    }
    await shot(item(page, held[0].sampleId ?? ""), "04-held-both-readings");
  });

  await test.step("AC1: resolve, check every item and open the card in under three minutes", async () => {
    for (const result of results) {
      const entry = item(page, result.sampleId ?? "");
      if (result.comparison?.held) {
        await entry.getByTestId("reading-gaze").getByRole("button", { name: /use this reading/i }).click();
        await expect(entry.getByTestId("version")).toHaveText("Version 2");
        await expect(entry.getByTestId("draft").getByTestId("reading-text")).toHaveText(shownText(result));
        await expect(entry.getByTestId("draft").getByTestId("source")).toContainText("chosen by me");
      }
      await expect(entry.getByTestId("card-badge")).toHaveText(/not on card/i);
      await entry.getByRole("button", { name: /looks right/i }).click();
      await expect(entry.getByTestId("card-badge")).toHaveText(/^on card/i);
    }
    const card = await openCard(page);
    const elapsedMs = Date.now() - started;
    testInfo.annotations.push({ type: "home-to-card-ms", description: String(elapsedMs) });
    expect(elapsedMs).toBeLessThan(180_000);
    expect(await cameraRequests()).toBe(0);
    await expect(card.getByTestId("card-item")).toHaveCount(3);
    for (const result of results) {
      const entry = card.getByTestId("card-item").filter({ hasText: shownText(result) });
      await expect(entry).toHaveCount(1);
      const receipts = result.comparison?.held ? [result.models.gaze] : [result.models.glance, result.models.gaze];
      await expectLiveSource(entry.getByTestId("source"), receipts);
    }
    writeEvidence("04-journey", {
      homeToCardMs: elapsedMs,
      recognitions: results.map(({ sampleId, models, comparison }) => ({ sampleId, models, held: comparison?.held, reason: comparison?.reason })),
    });
    await closeCard(page);
  });

  const appointment = item(page, "appointment-three-oclock");
  const appointmentText = shownText(bySample("appointment-three-oclock"));
  let editedVersion = 0;

  await test.step("AC5: editing a chip makes a new version, clears the check and drops the item from the card", async () => {
    const result = bySample("appointment-three-oclock");
    const reading = result.comparison?.held ? result.comparison.readings.gaze : result.comparison?.readings.glance;
    const chip = reading?.chips.find(({ kind }) => kind === "time") ?? reading?.chips[0];
    expect(chip, "the appointment draft has a key-value chip to edit").toBeTruthy();
    const before = Number((await appointment.getByTestId("version").textContent())?.replace(/\D/g, ""));
    editedVersion = before + 1;
    await appointment.getByTestId("draft").getByRole("button", { name: `Edit ${chip?.value}`, exact: true }).click();
    await appointment.getByLabel("New value").fill("3:00");
    await appointment.getByRole("button", { name: "Save" }).click();
    await expect(appointment.getByTestId("version")).toHaveText(`Version ${editedVersion}`);
    await expect(appointment.getByTestId("draft").getByTestId("reading-text")).toContainText("3:00");
    await expect(appointment.getByTestId("draft").getByTestId("chip-value")).toContainText(["3:00"]);
    await expect(appointment.getByTestId("draft").getByTestId("source")).toContainText("edited by me");
    await expect(appointment.getByTestId("card-badge")).toHaveText(/not on card/i);
    await expect(appointment.getByRole("button", { name: /looks right/i })).toBeVisible();

    const editedReadBack = ({ requestBody }: { requestBody: Record<string, unknown> }) =>
      requestBody.requestedVersion === editedVersion && String(requestBody.text).includes("3:00");
    await waitUntil(() => readBacks.some(editedReadBack), 120_000, "automatic read-back for the edited version");
    const seen = readBacks.find(editedReadBack);
    expect(seen?.body.ok).toBe(true);
    await expect(appointment.getByTestId("readback").getByTestId("source")).toContainText(seen?.body.generationId ?? "missing");
    await shot(appointment, "04-corrected-chip");

    const card = await openCard(page);
    await expect(card.getByTestId("card-item")).toHaveCount(2);
    await expect(card.getByTestId("card-item").filter({ hasText: "3:00" })).toHaveCount(0);
    await expect(card.getByTestId("card-item").filter({ hasText: appointmentText })).toHaveCount(0);
    await expect(card.getByTestId("card-item").filter({ hasText: shownText(bySample("metformin-dose")) })).toHaveCount(1);
    await closeCard(page);

    await appointment.getByRole("button", { name: /looks right/i }).click();
    await expect(appointment.getByTestId("card-badge")).toHaveText(/^on card/i);
    const again = await openCard(page);
    await expect(again.getByTestId("card-item")).toHaveCount(3);
    const corrected = again.getByTestId("card-item").filter({ hasText: "3:00" });
    await expect(corrected).toHaveCount(1);
    await expect(corrected.getByTestId("source")).toContainText("edited by me");
  });

  await test.step("AC8: the card reads well at 360 px with date, check time and disclaimer", async () => {
    await page.setViewportSize({ width: 360, height: 800 });
    const card = page.getByTestId("visit-card");
    await expect(card.getByRole("heading", { level: 1 })).toHaveText("I need an ASL interpreter");
    const date = card.getByTestId("card-date").locator("time");
    await expect(date).toHaveAttribute("datetime", appointmentDate);
    await expect(date).toHaveText("Monday, January 4, 2027");
    await expect(date).toBeVisible();
    await expect(card.getByTestId("card-checked").locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
    await expect(card.getByTestId("card-disclaimer")).toContainText("AI-drafted, checked by me");
    await expect(card.getByTestId("card-disclaimer")).toContainText("not a substitute for an interpreter");
    const sizes = await page.evaluate(() => {
      const size = (selector: string) => Number.parseFloat(getComputedStyle(document.querySelector(selector) as Element).fontSize);
      const card = document.querySelector("[data-testid=visit-card]") as HTMLElement;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        cardRight: card.getBoundingClientRect().right,
        cardOverflow: card.scrollWidth - card.clientWidth,
        heading: size("[data-testid=visit-card] h1"),
        item: size("[data-testid=card-item-text]"),
      };
    });
    expect(sizes.scrollWidth).toBeLessThanOrEqual(360);
    expect(sizes.cardRight).toBeLessThanOrEqual(360);
    expect(sizes.cardOverflow).toBeLessThanOrEqual(0);
    expect(sizes.heading).toBeGreaterThanOrEqual(32);
    expect(sizes.item).toBeGreaterThanOrEqual(22);
    await shot(page, "04-card-360");
    await page.setViewportSize({ width: 1280, height: 720 });
    await closeCard(page);
  });

  await test.step("AC7: reload keeps items and the card; clearing browser storage loses them", async () => {
    const appointmentDraft = await appointment.getByTestId("draft").getByTestId("reading-text").textContent();
    await page.reload();
    await expect(appointment.getByTestId("version")).toHaveText(`Version ${editedVersion}`);
    await expect(appointment.getByTestId("draft").getByTestId("reading-text")).toHaveText(appointmentDraft ?? "missing");
    for (const sampleId of samples) await expect(item(page, sampleId).getByTestId("card-badge")).toHaveText(/^on card/i);
    const card = await openCard(page);
    await expect(card.getByTestId("card-item")).toHaveCount(3);
    await closeCard(page);

    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("signed-before-you-go");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    }));
    await page.reload();
    await expect(page.getByRole("button", { name: /try the sample/i })).toBeVisible();
    await expect(page.locator("[data-testid^='item-']")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /show my card/i })).toHaveCount(0);
    await expect(page.getByTestId("privacy-note")).toContainText("Clearing browser data deletes them");
    expect(await cameraRequests()).toBe(0);
  });

  writeEvidence("04-journey-calls", {
    liveRecognitions: recognitions.length,
    readBacks: readBacks.map(({ requestBody, body }) => ({ version: requestBody.requestedVersion, ok: body.ok, generationId: body.generationId })),
  });
});

function readBackMatches(text: string, result: Recognition): boolean {
  const readings = result.comparison?.readings;
  if (result.comparison?.held) return [readings?.glance?.text, readings?.gaze?.text].every((reading) => reading && text.includes(reading));
  return text === readings?.glance?.text;
}

test("AC3 AC2: when live recognition is unavailable the replay is labelled and the reason stays visible (simulated 429)", async ({ page }) => {
  const quota = { code: "quota-exceeded", action: "try-sample", upstreamStatus: 429, upstreamCode: "quota_exceeded" };
  let intercepted = 0;
  // Simulated failure: the routes never reach the server, so no credit is spent.
  await page.route("**/api/recognise", async (route) => {
    intercepted += 1;
    const body = route.request().postDataJSON() as { sampleId: string; version: number };
    await route.fulfill({
      status: 429,
      json: {
        ok: false, source: "live", version: body.version, sampleId: body.sampleId,
        models: { glance: { model: "iris.5.glance", jobId: null }, gaze: { model: "iris.5.gaze", jobId: null } },
        drafts: {}, cleanup: { status: "not-attempted" }, comparison: null, error: quota,
      },
    });
  });
  await page.route("**/api/read-back", async (route) => {
    const body = route.request().postDataJSON() as { requestedVersion: number };
    await route.fulfill({
      status: 429,
      json: { ok: false, source: "live", version: body.requestedVersion, model: "slg.3.md", generationId: null, error: quota },
    });
  });

  await startSample(page);
  const replays: Record<string, Partial<Record<Model, { text: string; jobId: string }>>> = {
    "appointment-three-oclock": {
      glance: { text: "My doctor's appointment is at 2 o'clock, so I need an interpreter.", jobId: "slrtx_84eece32e23e481b8209f04955cea507" },
      gaze: { text: "My doctor's appointment is at 2 o'clock, so I need an interpreter.", jobId: "slrtx_6141f0f029974717be494f6cfc96ab66" },
    },
    "metformin-dose": {
      glance: { text: "I take metformin, 5 milligrams, twice a day.", jobId: "slrtx_9f692636a84c4f9db3e980674852ef9d" },
      gaze: { text: "I take metformin 500 milligrams twice a day.", jobId: "slrtx_af022888067946bcb07823499e1eac54" },
    },
    "penicillin-allergy": {
      glance: { text: "I'm allergic to penicillin.", jobId: "slrtx_391e02cd472e4ed980486fc43fab2833" },
      gaze: { text: "I'm allergic to penicillin.", jobId: "slrtx_87cf15d02d7c4b739756882318b33948" },
    },
  };

  for (const sampleId of samples) {
    const entry = item(page, sampleId);
    const failure = entry.getByTestId("failure");
    await expect(failure).toContainText("Live recognition unavailable");
    await expect(failure).toContainText("429");
    await expect(failure).toContainText("quota_exceeded");
    const saved = replays[sampleId];
    const reasons = entry.getByTestId("source");
    if (sampleId === "metformin-dose") {
      for (const model of ["glance", "gaze"] as const) {
        const reading = entry.getByTestId(`reading-${model}`);
        await expect(reading.getByTestId("reading-text")).toHaveText(saved[model]?.text ?? "missing");
        const source = reading.getByTestId("source");
        await expect(source).toContainText(REPLAY);
        await expect(source).toContainText(sampleId);
        await expect(source).toContainText("quota");
        await expect(source).toContainText(saved[model]?.jobId ?? "missing");
      }
    } else {
      const draft = entry.getByTestId("draft");
      await expect(draft.getByTestId("reading-text")).toHaveText(saved.glance?.text ?? "missing");
      const source = draft.getByTestId("source");
      await expect(source).toContainText(REPLAY);
      await expect(source).toContainText(sampleId);
      await expect(source).toContainText("quota");
      await expect(source).toContainText(saved.glance?.jobId ?? "missing");
      await expect(source).toContainText(saved.gaze?.jobId ?? "missing");
    }
    await expect(reasons.filter({ hasText: LIVE })).toHaveCount(0);
  }
  await expect(item(page, "metformin-dose").getByTestId("readback")).toContainText("unavailable");
  await expect(item(page, "metformin-dose").getByTestId("readback")).toContainText("429");
  await expect(page.getByTestId("source").filter({ hasText: LIVE })).toHaveCount(0);
  await expect(page.getByTestId("source").filter({ hasText: REPLAY })).not.toHaveCount(0);
  await shot(page, "04-replay-unavailable");

  const metformin = item(page, "metformin-dose");
  await metformin.getByTestId("reading-gaze").getByRole("button", { name: /use this reading/i }).click();
  await metformin.getByRole("button", { name: /looks right/i }).click();
  await item(page, "penicillin-allergy").getByRole("button", { name: /looks right/i }).click();
  const card = await openCard(page);
  await expect(card.getByTestId("card-item")).toHaveCount(2);
  for (const sampleId of ["metformin-dose", "penicillin-allergy"]) {
    const source = card.getByTestId("card-item").filter({ hasText: replays[sampleId].gaze?.text ?? "missing" }).getByTestId("source");
    await expect(source).toContainText(REPLAY);
    await expect(source).toContainText(sampleId);
  }
  expect(intercepted).toBe(3);
});

test("AC6: re-sending while recognition is in flight ignores the older result that lands last", async ({ page }) => {
  await page.route("**/api/read-back", (route) => route.abort());
  const subject = "penicillin-allergy";
  const held = holdRecognition(page, subject, 1);
  await held.ready;
  const recognitions = collect<Recognition>(page, "/api/recognise");

  await startSample(page);
  const entry = item(page, subject);
  await expect(entry.getByTestId("status")).toContainText(/reading/i);
  await waitUntil(() => held.fetched.length === 1, 30_000, "the first recognition reached the preview");
  await entry.getByRole("button", { name: /send again/i }).click();
  await expect(entry.getByTestId("version")).toHaveText("Version 2");

  await waitUntil(() => recognitions.some(({ body }) => body.version === 2), 240_000, "the newer recognition");
  const newer = recognitions.find(({ body }) => body.version === 2)?.body;
  expect(newer?.ok, JSON.stringify(newer)).toBe(true);
  if (!newer?.comparison) throw new Error("no comparison for the new recognition");
  const sources = newer.comparison.held
    ? (["glance", "gaze"] as const).map((model) => ({
      source: entry.getByTestId(`reading-${model}`).getByTestId("source"), receipts: [newer.models[model]],
    }))
    : [{ source: entry.getByTestId("draft").getByTestId("source"), receipts: [newer.models.glance, newer.models.gaze] }];
  for (const { source, receipts } of sources) await expectLiveSource(source, receipts);

  held.release();
  await waitUntil(() => recognitions.some(({ body }) => body.version === 1), 240_000, "the older recognition");
  const older = recognitions.find(({ body }) => body.version === 1)?.body;
  expect(older?.ok, JSON.stringify(older)).toBe(true);
  if (!older) throw new Error("no result for the old recognition");
  // No DOM change marks an ignored result, so give the page time to process it.
  await page.waitForTimeout(2_000);
  await expect(entry.getByTestId("version")).toHaveText("Version 2");
  for (const { source, receipts } of sources) {
    await expectLiveSource(source, receipts);
    for (const { jobId } of Object.values(older.models)) await expect(source).not.toContainText(jobId ?? "missing job id");
  }
  await shot(entry, "04-resend-newer-kept");

  await page.reload();
  await expect(entry.getByTestId("version")).toHaveText("Version 2");
  for (const { source, receipts } of sources) await expectLiveSource(source, receipts);
  writeEvidence("04-resend", { older: older?.models, newer: newer?.models });
});

test("AC6: leaving the sample while recognition is in flight keeps the cleared state", async ({ page }) => {
  await page.route("**/api/read-back", (route) => route.abort());
  const subject = "penicillin-allergy";
  const held = holdRecognition(page, subject, 1);
  await held.ready;
  const recognitions = collect<Recognition>(page, "/api/recognise");

  await startSample(page);
  await expect(item(page, subject).getByTestId("status")).toContainText(/reading/i);
  await waitUntil(() => held.fetched.length === 1, 30_000, "the recognition reached the preview");
  await page.getByRole("button", { name: /start over/i }).click();
  await page.getByRole("button", { name: /yes, delete everything/i }).click();
  await expect(page.getByRole("button", { name: /try the sample/i })).toBeVisible();
  await expect(page.locator("[data-testid^='item-']")).toHaveCount(0);

  held.release();
  await waitUntil(() => recognitions.some(({ body }) => body.sampleId === subject), 240_000, "the abandoned recognition");
  const late = recognitions.find(({ body }) => body.sampleId === subject)?.body;
  expect(late?.ok, JSON.stringify(late)).toBe(true);
  // No DOM change marks an ignored result, so give the page time to process it.
  await page.waitForTimeout(2_000);
  await expect(page.locator("[data-testid^='item-']")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /try the sample/i })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /try the sample/i })).toBeEnabled();
  await expect(page.locator("[data-testid^='item-']")).toHaveCount(0);
  await expect(page.getByTestId("visit-card")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /continue with my items/i })).toHaveCount(0);
  await shot(page, "04-leave-cleared");
  writeEvidence("04-leave", { late: late?.models });
});
