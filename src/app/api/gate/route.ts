// Temporary gate probe for ticket 01: proves the hosted function can upload once, run two
// recognition models on the same file and delete it within the platform limit. Removed by ticket 03.
export const maxDuration = 120;

const API = "https://api.sign-speak.com/v1";
const MODELS = ["iris.5.glance", "iris.5.gaze"] as const;

type Json = Record<string, unknown>;

async function call(key: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: Json = {};
  try {
    body = text ? (JSON.parse(text) as Json) : {};
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body };
}

async function poll(key: string, path: string, done: (s: string) => boolean): Promise<Json> {
  for (let i = 0; i < 60; i += 1) {
    const { body } = await call(key, path);
    if (done(String(body.status))) return body;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { status: "timeout" };
}

export async function POST(request: Request) {
  const token = process.env.GATE_TOKEN;
  const key = process.env.SIGN_SPEAK_KEY_JUDGE;
  if (!token || !key || request.headers.get("x-gate-token") !== token) {
    return new Response("Not found", { status: 404 });
  }
  const started = Date.now();
  const form = await request.formData();
  const clip = form.get("clip");
  if (!(clip instanceof Blob)) return Response.json({ error: "missing clip" }, { status: 400 });

  const upload = new FormData();
  upload.append("purpose", "input");
  upload.append("file", clip, "clip.mp4");
  const created = await call(key, "/files", { method: "POST", body: upload });
  const fileId = String(created.body.id ?? "");
  if (!fileId) return Response.json({ error: "upload failed", upstream: created }, { status: 502 });

  const results: Record<string, Json> = {};
  let deleteStatus = 0;
  let getAfterDelete = 0;
  try {
    const file = await poll(key, `/files/${fileId}`, (s) => s !== "processing");
    if (file.status === "ready") {
      const jobs = await Promise.all(
        MODELS.map((model) =>
          call(key, "/sign/translations", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
            body: JSON.stringify({ model, input: { file_id: fileId } }),
          }),
        ),
      );
      const finals: Json[] = await Promise.all(
        jobs.map((job): Promise<Json> =>
          job.body.id
            ? poll(key, `/sign/translations/${String(job.body.id)}`, (s) => ["completed", "failed", "canceled"].includes(s))
            : Promise.resolve({ status: "rejected", error: job.body.error, http: job.status }),
        ),
      );
      MODELS.forEach((model, i) => {
        const f = finals[i];
        results[model] = { id: f.id, status: f.status, text: f.text, confidence: f.confidence, error: f.error };
      });
    } else {
      results.file = { status: file.status, error: file.error };
    }
  } finally {
    deleteStatus = (await call(key, `/files/${fileId}`, { method: "DELETE" })).status;
    getAfterDelete = (await call(key, `/files/${fileId}`)).status;
  }
  return Response.json({ durationMs: Date.now() - started, fileId, results, deleteStatus, getAfterDelete });
}
