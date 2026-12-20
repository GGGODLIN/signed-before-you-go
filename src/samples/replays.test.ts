import { expect, test } from "vitest";
import { sampleIds } from "../domain/api";
import { compareDrafts } from "../domain/drafts";
import { replays } from "./replays";

test("every sample has a saved replay whose hold result is what the server rule returns", () => {
  expect(Object.keys(replays).sort()).toEqual([...sampleIds].sort());
  for (const sampleId of sampleIds) {
    const replay = replays[sampleId];
    expect(replay.sampleId).toBe(sampleId);
    expect(replay.source).toBe("replayed sample");
    for (const model of ["glance", "gaze"] as const) {
      expect(replay.models[model].model).toBe(`iris.5.${model}`);
      expect(replay.models[model].jobId).toMatch(/^slrtx_[0-9a-f]{32}$/);
      expect(replay.drafts[model].segments.map(({ text }) => text).join(" ")).toBe(replay.drafts[model].text);
    }
    expect(replay.comparison).toEqual(compareDrafts({
      glance: { status: "ready", text: replay.drafts.glance.text },
      gaze: { status: "ready", text: replay.drafts.gaze.text },
    }));
  }
});

test("the metformin replay keeps the two-model disagreement seen live", () => {
  expect(replays["metformin-dose"].comparison).toMatchObject({ held: true, reason: "draft-disagreement" });
  expect(replays["appointment-three-oclock"].comparison.held).toBe(false);
});
