import type { SampleId } from "../domain/api";

export type Sample = {
  id: SampleId;
  title: string;
  signs: string;
  clip: string;
  durationSeconds: number;
};

// Avatar-generated clips (POST /sign/generations): no real person appears in them.
export const samples: readonly Sample[] = [
  {
    id: "appointment-three-oclock",
    title: "Appointment time",
    signs: "My doctor appointment is at three o'clock. I need an interpreter.",
    clip: "/samples/appointment-three-oclock.mp4",
    durationSeconds: 3.3,
  },
  {
    id: "metformin-dose",
    title: "Medicine dose",
    signs: "I take metformin 500 milligrams twice a day.",
    clip: "/samples/metformin-dose.mp4",
    durationSeconds: 4.85,
  },
  {
    id: "penicillin-allergy",
    title: "Allergy",
    signs: "I am allergic to penicillin.",
    clip: "/samples/penicillin-allergy.mp4",
    durationSeconds: 2.275,
  },
];

export function sampleById(id: SampleId): Sample {
  const sample = samples.find((entry) => entry.id === id);
  if (!sample) throw new Error(`unknown sample ${id}`);
  return sample;
}
