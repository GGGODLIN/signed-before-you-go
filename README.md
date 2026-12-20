# Signed Before You Go

**Try it:** [signed-before-you-go.vercel.app](https://signed-before-you-go.vercel.app) — no sign-up, and the sample path needs no camera.

An ASL-first Deaf patient signs, at home the night before, the few things their doctor must know: "my appointment is at three o'clock", "I take 500 mg of metformin", "I am allergic to penicillin". Each thing is its own short clip. IRIS 5 turns each clip into English, and the patient checks every line before it goes on a visit card they show at the front desk or in the exam room.

The risky part of a medical message is the small details. "Three o'clock" turning into "2 o'clock", or "500 mg" into "5 mg", reads fine in English. So the app does not hand over the first translation it gets:

- Each clip is read by **two IRIS 5 models** (`iris.5.glance` and `iris.5.gaze`) on the same uploaded file.
- Numbers, times, dates and drug names are pulled out of each reading as chips next to the patient's own clip.
- If the two readings still differ in any word or value after normalising (so "three o'clock" and "3 o'clock" count as the same), or one of them fails, the line is **held**. The readings that arrived are shown side by side, and the patient chooses one or edits it.
- A signing avatar signs the English back in ASL, so the patient can check the meaning in their own language.
- Only lines the patient has marked as checked, in their latest version, go on the card. If a line is re-signed or edited, it must be checked again.
- The card opens with "I need an ASL interpreter" and says it is AI-drafted and checked by the patient.

## Who it is for

Deaf patients whose first language is ASL and who are about to see a hearing doctor. The card does not replace an interpreter. It gives the patient a checked, written version of what they came to say.

## How to try it

1. Open the link and choose **Try the sample**. Three short clips signed by Sign-Speak's avatar go to live IRIS 5. Reading takes about 30 seconds.
2. Review each line. A held line shows both readings; pick one or edit it. Ask the avatar to sign a line back.
3. Open the visit card.

To sign yourself, choose **Record**. You see what is sent and where before the camera turns on. Camera only, no microphone; up to 3 clips of 10 seconds each.

**Judges:** the submission form has a judge passcode. Entering it sends your requests to a quota kept for judges, so you can still record your own signing if public visitors have used up the public quota.

Every reading carries a label saying where it came from: `live IRIS 5` with the model names and, when Sign-Speak returns them, the job ids, or `replayed sample` with the date of the saved run. A replay is shown only for a sample's recognition, only when that live call fails (for example, the public quota is used up), and always with that label; a failed avatar read-back shows its own message instead. A recorded clip is never replaced by a replay.

## How it uses the Sign-Speak API

All calls go from the app's server routes to `https://api.sign-speak.com/v1` with a secret key. The browser never sees a key.

| Step | Endpoint | Purpose |
|---|---|---|
| Upload | `POST /files` (`purpose: input`), then `GET /files/{id}` until ready | One clip, recorded or a bundled sample |
| Recognise | `POST /sign/translations` with `iris.5.glance`, and again with `iris.5.gaze`, both on the same `file_id`; then `GET /sign/translations/{id}` until done | Two English readings of the clip |
| Clean up | `DELETE /files/{id}` | When the recognition request ends (including after a failure or timeout once the upload succeeded), the app asks Sign-Speak to delete the clip; if deletion cannot be confirmed, the item says so |
| Read back | `POST /sign/generations` with `slg.3.md` and the `default-female` avatar; then `GET /sign/generations/{id}` | The avatar signs the chosen English back |

**Where IRIS 5 fits:** IRIS 5 does the recognition. The app's own logic runs after it: chip extraction, the two-model comparison and hold, item versions, the read-back check and the card.

Public use and judge use draw on separate Sign-Speak per-key quotas: a public key with a small quota serves everyone, and a judge key with a larger quota is used only after the judge passcode is accepted. For a sample's recognition, a quota error falls back to a labelled replay instead of a broken screen; a recorded clip is never replaced by a replay.

## What is new

Everything in this repository was written during the submission period (the first commit is dated 2026-12-20). The only pre-existing parts are the `create-next-app` scaffold and the npm dependencies listed in `package.json`.

The three sample clips in `public/samples/` were generated with Sign-Speak's avatar (`POST /sign/generations`). No real person's signing is in this repository or in the demo materials.

## Privacy

- The app keeps no clip, draft or card on its server. Its routes relay each request to Sign-Speak with the key and write nothing to storage ([decision record](/openspec/decisions/0001-health-content-stays-on-device.md)).
- Lines, drafts, versions and the card are kept in your browser (IndexedDB) on your device. A recorded clip's video is kept in the open tab only; after a reload you record again to replay it.
- We ask Sign-Speak to delete each uploaded clip with the same key when its recognition request ends, including after a failure or timeout. If we cannot confirm deletion, the item says so.
- English text, including your edits, is sent to Sign-Speak to make the signing-avatar video.
- Sign-Speak may still keep a deleted file's bytes for up to **14 days** ([Delete a file](https://docs.sign-speak.com/api-reference/files/delete-a-file)), and keeps job results and media for **30 days** ([Jobs](https://docs.sign-speak.com/guides/jobs)).
- The judge passcode is kept in the tab only and is never saved.

## Limits

- So far it has been tested only with avatar-generated signing and synthetic camera input. **No Deaf testers have used it yet.** Real signing will vary more than the avatar does.
- English output only. Up to 3 clips per run, 10 seconds each.
- The card is a communication aid, not medical advice or a medical record.
- When the public quota runs out, the sample path shows labelled replays instead of live readings, and recording needs the judge passcode.

## Run it yourself

Requirements: Node 22 and a Sign-Speak API key.

```bash
npm ci
# Set these in your shell or in a local env file that git ignores:
#   SIGN_SPEAK_KEY_PUBLIC  key used by default
#   SIGN_SPEAK_KEY_JUDGE   key used when the judge passcode matches
#   JUDGE_PASSCODE         any string you choose
npm run dev
```

Checks:

```bash
npm run typecheck
npx vitest run src/domain/domain.test.ts   # one test file at a time
```

The browser suites in `e2e/` call the live API and spend real credit. Point them at a deployment with `PREVIEW_URL=<url> JUDGE_PASSCODE=<passcode> npx playwright test`. Add `VERCEL_BYPASS=<secret>` only for a protected preview deployment. Set `FAKE_CAMERA` to a readable synthetic `.y4m` or `.mjpeg` file for the self-record tests.

## Project layout

- `src/domain/` — chip extraction, the two-model comparison, item versions and limits (pure functions with unit and property tests)
- `src/server/` — the Sign-Speak client and the route support code
- `src/app/api/recognise`, `src/app/api/read-back` — the two server routes
- `src/ui/` — the app screens, the recorder and browser storage
- `src/samples/` — the sample catalogue and saved real runs used for labelled replays

## Licence

[MIT](/LICENSE)
