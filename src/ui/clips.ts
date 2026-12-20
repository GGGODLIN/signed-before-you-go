// Recorded video stays in this tab's memory only: it is uploaded once for reading and
// is gone after a reload, so no recording of a person is ever written to disk by this app.
const clips = new Map<string, { blob: Blob; url: string }>();

export function keepClip(id: string, blob: Blob): void {
  dropClip(id);
  clips.set(id, { blob, url: URL.createObjectURL(blob) });
}

export function clipBlob(id: string): Blob | null {
  return clips.get(id)?.blob ?? null;
}

export function clipUrl(id: string): string | null {
  return clips.get(id)?.url ?? null;
}

export function dropClip(id: string): void {
  const clip = clips.get(id);
  if (clip) URL.revokeObjectURL(clip.url);
  clips.delete(id);
}

export function dropAllClips(): void {
  for (const id of [...clips.keys()]) dropClip(id);
}
