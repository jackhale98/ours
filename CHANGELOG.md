# Changelog

## Unreleased: 1.0.0 release candidate

Everything in the build plan (phases 0–7):

- **Encryption and accounts:** XChaCha20-Poly1305 records with authenticated metadata, per-space and personal keys, a 12-word recovery phrase, magic-link and passkey sign-in, pairing by link with safety codes, device linking.
- **Sync:** encrypted outbox, three-way merge, honest sync status, offline support (PWA).
- **Planning:** plan view, natural-language quick add, proposals with yes / can't make it / ask again, notes on plans, private plans shown to the partner as "Busy", lists of every kind with assignees and private lists, date ideas with "pick one", countdowns, both-free evenings, weekly check-in.
- **Calendars:** import by file or subscription link (relayed, never stored), per-calendar owner and detail level, an opt-in busy-time feed with link rotation and partner consent, `.ics` export.
- **Notifications:** end-to-end encrypted Web Push for proposals, answers and notes; reminders sealed with your own key; quiet hours.
- **Your data:** readable and encrypted export, safe import with preview, account deletion, inactive-account policy.
- **Key rotation:** "Secure your space" after losing a device (ADR 0013).
- **Accessibility:** WCAG 2.2 AA target, shapes as well as colours, colour-blindness checks in CI, axe on every view in light and dark.
- **Design:** each person has an ink, and what you share is printed in both, so plans you have together stand out in every view. A new front page, and phones that start with today (ADR 0017).
- **Operations:** self-hosting guide, incident runbook, legal pages, release build hashes.

Fixed since the first candidate, among others:

- Reminders can be relied on (ADR 0018). They follow a plan your partner moves or deletes even while your app is closed, are set 60 days ahead instead of 8, reach every one of your devices, and are tried again until the plan starts. “Synced” now means your reminders are up to date too. If notifications stop on a device, the app turns them back on or tells you. “Add to my calendar” brings your reminders along.
- An all-day reminder keeps its time of day when the clocks change.
- Merging edits from two phones could put an old version back, and one oversized record could stop everything behind it from syncing.
- Signing out, setting up and joining now survive a lost connection halfway through.
- Repeats on the 29th to 31st keep to the last day of shorter months, and exported calendars end their repeats on the right day in every time zone.
- Notifications held for quiet hours are no longer dropped, and nobody's account is deleted as inactive unless the warning email was accepted.
- A notification for your partner that couldn't be sent waits, sealed, and goes out after a later sync. "New from …" goes by what reached this device instead of comparing clocks, and names plans your partner removed.
- Quick add reads many more ways of writing a date, and leaves ordinary words in the title.

Security reviews: [docs/reviews](docs/reviews).
