import { test as base, expect, type Page, type Request, type Response, type Route } from "@playwright/test";

export { expect };

function previewOrigin(): string {
  const url = process.env.PREVIEW_URL;
  if (!url) throw new Error("PREVIEW_URL is not set");
  return new URL(url).origin;
}

function secretHeaders(): Record<string, string> {
  const bypass = process.env.VERCEL_BYPASS;
  const passcode = process.env.JUDGE_PASSCODE;
  if (!bypass || !passcode) throw new Error("VERCEL_BYPASS and JUDGE_PASSCODE must be set");
  return {
    "x-vercel-protection-bypass": bypass,
    "x-vercel-set-bypass-cookie": "true",
    "x-judge-passcode": passcode,
  };
}

export function isPreview(url: string | URL): boolean {
  return new URL(url).origin === previewOrigin();
}

// Redirects are handed back to the browser instead of being followed here, so the
// secret headers can only ever reach the preview origin, never S3 or a login page.
export async function fetchWithSecrets(route: Route) {
  const request = route.request();
  if (!isPreview(request.url())) throw new Error("refusing to attach secrets outside the preview origin");
  try {
    return await route.fetch({ headers: { ...request.headers(), ...secretHeaders() }, maxRedirects: 0, timeout: 280_000 });
  } catch {
    // Playwright's own message lists every request header, secrets included, and would land in the report.
    throw new Error(`preview request failed: ${request.method()} ${new URL(request.url()).pathname}`);
  }
}

export const test = base.extend({
  context: async ({ context }, provide) => {
    await context.route((url) => isPreview(url), async (route) => {
      try {
        await route.fulfill({ response: await fetchWithSecrets(route) });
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
  version: number | null;
  model: string;
  generationId: string | null;
  url?: string;
};

export type Seen<T> = { request: Request; response: Response; body: T; requestBody: Record<string, unknown> };

export function collect<T>(page: Page, path: string): Seen<T>[] {
  const seen: Seen<T>[] = [];
  page.on("response", async (response) => {
    const request = response.request();
    if (request.method() !== "POST" || new URL(request.url()).pathname !== path) return;
    const body = await response.json().catch(() => null) as T | null;
    if (body) seen.push({ request, response, body, requestBody: request.postDataJSON() ?? {} });
  });
  return seen;
}

export async function waitUntil(check: () => boolean, timeout: number, message: string) {
  await expect.poll(check, { timeout, message, intervals: [500] }).toBe(true);
}
