import { accessSync, constants, statSync } from "node:fs";
import { test as base, expect, type Locator, type Page, type Request, type Response, type Route } from "@playwright/test";

export { expect };

function previewOrigin(): string {
  const url = process.env.PREVIEW_URL;
  if (!url) throw new Error("PREVIEW_URL is not set");
  return new URL(url).origin;
}

export function judgePasscode(): string {
  const passcode = process.env.JUDGE_PASSCODE;
  if (!passcode) throw new Error("JUDGE_PASSCODE must be set");
  return passcode;
}

// Without the injected passcode the page's own x-judge-passcode header (or none) reaches the server.
// Leave VERCEL_BYPASS unset against production: it is public, and the run then proves no login is needed.
function secretHeaders(injectPasscode: boolean): Record<string, string> {
  const bypass = process.env.VERCEL_BYPASS;
  return {
    ...(bypass ? { "x-vercel-protection-bypass": bypass, "x-vercel-set-bypass-cookie": "true" } : {}),
    ...(injectPasscode ? { "x-judge-passcode": judgePasscode() } : {}),
  };
}

export function isPreview(url: string | URL): boolean {
  return new URL(url).origin === previewOrigin();
}

// Redirects are handed back to the browser instead of being followed here, so the
// secret headers can only ever reach the preview origin, never S3 or a login page.
export async function fetchWithSecrets(route: Route, injectPasscode = true) {
  const request = route.request();
  if (!isPreview(request.url())) throw new Error("refusing to attach secrets outside the preview origin");
  try {
    const headers = { ...request.headers(), ...secretHeaders(injectPasscode) };
    return await route.fetch({ headers, maxRedirects: 0, timeout: 280_000 });
  } catch {
    // Playwright's own message lists every request header, secrets included, and would land in the report.
    throw new Error(`preview request failed: ${request.method()} ${new URL(request.url()).pathname}`);
  }
}

export const test = base.extend<{ injectPasscode: boolean }>({
  injectPasscode: [true, { option: true }],
  context: async ({ context, injectPasscode }, provide) => {
    await context.route((url) => isPreview(url), async (route) => {
      try {
        await route.fulfill({ response: await fetchWithSecrets(route, injectPasscode) });
      } catch {
        // A request cut off by the page or by the end of a test is not a test failure.
        await route.abort().catch(() => undefined);
      }
    });
    await provide(context);
    // Media range requests can still be in flight when a test ends.
    await Promise.all(context.pages().map((page) => page.unrouteAll({ behavior: "ignoreErrors" })));
    await context.unrouteAll({ behavior: "ignoreErrors" });
  },
});

export type Recognition = {
  ok: boolean;
  pool?: "public" | "judge";
  version: number | null;
  sampleId: string | null;
  models: Record<"glance" | "gaze", { model: string; jobId: string | null }>;
  comparison: {
    held: boolean;
    reason: string | null;
    readings: Partial<Record<"glance" | "gaze", { text: string; chips: { kind: string; value: string }[] }>>;
  } | null;
};

export type ReadBack = {
  ok: boolean;
  pool?: "public" | "judge";
  version: number | null;
  model: string;
  generationId: string | null;
  url?: string;
};

export function requireFakeCamera() {
  const path = process.env.FAKE_CAMERA;
  try {
    if (path && statSync(path).isFile()) {
      accessSync(path, constants.R_OK);
      return;
    }
  } catch {
    // Do not report machine-specific paths in test artifacts.
  }
  throw new Error("Set FAKE_CAMERA to a readable synthetic camera file before running self-record tests.");
}

export async function expectReadBackVideo(video: Locator, result: ReadBack | undefined) {
  const id = result?.generationId ?? "none";
  expect(result?.ok ?? false, `read-back succeeded (generation ${id})`).toBe(true);
  const url = result?.url;
  await expect.poll(async () => Boolean(url) && await video.getAttribute("src") === url, {
    message: `video matches the asset for generation ${id}`,
  }).toBe(true);
}

export type Seen<T> = { request: Request; response: Response; body: T; requestBody: Record<string, unknown> };

// Recorded clips go up as multipart, which postDataJSON cannot read.
function jsonBody(request: Request): Record<string, unknown> {
  try {
    return request.postDataJSON() ?? {};
  } catch {
    return {};
  }
}

// Reads the text fields of a multipart upload; the clip bytes are skipped.
export function formFields(request: Request): Record<string, string> {
  const text = request.postDataBuffer()?.toString("latin1") ?? "";
  const fields: Record<string, string> = {};
  for (const match of text.matchAll(/name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:Content-Type: ([^\r]+)\r\n)?\r\n/g)) {
    const [whole, name, filename, type] = match;
    if (filename !== undefined) {
      fields[`${name}.filename`] = filename;
      fields[`${name}.type`] = type ?? "";
    } else {
      const start = (match.index ?? 0) + whole.length;
      fields[name] = text.slice(start, text.indexOf("\r\n", start));
    }
  }
  return fields;
}

export function collect<T>(page: Page, path: string): Seen<T>[] {
  const seen: Seen<T>[] = [];
  page.on("response", async (response) => {
    const request = response.request();
    if (request.method() !== "POST" || new URL(request.url()).pathname !== path) return;
    const body = await response.json().catch(() => null) as T | null;
    if (body) seen.push({ request, response, body, requestBody: jsonBody(request) });
  });
  return seen;
}

export async function waitUntil(check: () => boolean, timeout: number, message: string) {
  await expect.poll(check, { timeout, message, intervals: [500] }).toBe(true);
}
