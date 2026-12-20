# Signed clips, drafts and cards stay on the user's device

People will record themselves describing health problems, and the recognition provider keeps uploaded files until they are deleted and keeps job results and media for 30 days. So our server holds no state: clips, English drafts and visit cards live only in the user's browser storage, the server only relays requests with its key, and each file uploaded for recognition is deleted with the same key as soon as its job finishes.

## Considered Options

- Store drafts and cards on the server to allow cross-device use and share links — rejected: it creates a store of health content and identifiable video that we would have to secure, disclose and delete.
- Keep server copies for 24 hours — rejected: same disclosure duty with little gain for a card prepared the night before.

## Consequences

- No cross-device sync; clearing browser data loses the card; sharing means showing the device or exporting the card.
- The provider may still keep deleted file bytes for up to 14 days and job results for 30 days; the privacy note must say so.
- Moving to server storage later needs fresh consent and a migration, so it is a new decision, not a setting.
