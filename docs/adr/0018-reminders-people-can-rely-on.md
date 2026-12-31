# 0018. Reminders people can rely on

- Status: Accepted
- Date: 2026-12-31
- Changes: ADR 0010 (reminder upload, delivery and repair)

## Context
People use a calendar's reminders without checking on them. An audit found that ours could go wrong without anyone noticing:

- Only a phone with notifications on uploaded reminders, and only its own. A plan the partner moved or deleted still reminded at the old time until that phone opened the app. A plan added on a laptop had no reminder until the phone was opened.
- Reminders covered 8 days, at most 64 of them.
- Delivery stopped at the first device that took a message, gave up after three tries about six minutes apart, and dropped anything an hour late. One slow push service held up everyone.
- iPhones lose push subscriptions now and then without telling the page. The switch went to "off" and nothing said so.
- Nothing noticed if the scheduled job stopped.

## Decision
**Either person's devices keep both people's reminders right.** A person's reminders are two lists: `private` (from their own private records; only their devices write it) and `shared` (from records both can read; either person's devices write it). After each sync a device plans the lists from the records, 60 days ahead and at most 300 each, and compares them with the server's.

- *Same list everywhere.* The plan depends only on the records, the UTC day, and the recipient's clock: time zone and 12 or 24 hours. A person's device leaves that clock on the server sealed with the space key, so the partner's device words a reminder as theirs would.
- *Compared by tags.* Each reminder has a tag: HMAC-SHA256 under a key derived from the space key (shared list) or personal key (private list), over its record, times and text. The server keeps the ones it has, adds new ones and deletes the rest, so an upload never resets one that's being delivered. A digest of the tags says whether there's anything to upload.
- *Never from an old copy.* An upload names the last change the device has seen. If the server has a newer one in that scope it answers `409 behind`, checked in the same transaction, and the device syncs and plans again.
- *Keys.* A person's own devices seal both lists with the personal key (review 0003, H1). The partner's device seals the shared list with the space key, which only covers plans both can already read. The partner can't write or replace the private list.
- *Versions.* The partner's devices leave someone's list alone until that person's own app has uploaded a `private` list. The upload format of older versions is still accepted.

**"Synced" means the reminders are there too.** The status waits for them, and putting the app away with something unsent sends it at once.

**Delivery is per device and lasts until the plan starts.** Each due reminder records which devices have it (`sent_to`). The others are tried again after 1, 1, 2, 3, 5, 10, 15 and 30 minutes, then hourly, until `expires_at`: the start of the plan or the end of the day, at least an hour and at most a week after the reminder. With no subscription left it waits for the phone to come back. Requests time out after 10 seconds and six go at once. Notifications to the partner use the same queue. A sent reminder keeps its tag for a day, without its text, so a late upload can't repeat it. One shown more than 90 seconds late leaves out "In 15 minutes" and says only when the plan is.

**Subscriptions repair themselves, or say so.** The app remembers that a person wants notifications on a device. If the browser lost the subscription, the server dropped it or the server's key changed, the app makes a new one. If it can't, a banner on every screen says reminders won't show there, with a button. The service worker also handles `pushsubscriptionchange`, where browsers send it.

**Someone notices when sending stops.** The cron job records each finished run. `GET /health/reminders` answers 503 when the last one is over 5 minutes old or a due reminder hasn't been tried for 10. A scheduled workflow asks hourly, and GitHub emails the owner when it fails. The app shows a banner too.

**A second alarm.** "Add to my calendar" puts the plan's reminders in the file (`VALARM`), so the phone's own calendar can alert without us. Android's new-event screen can't take them; the downloaded file can.

## Consequences
- The server holds reminder times further ahead (60 days instead of 8) and more of them. It also sees which of the two people last updated a list, and whether a reminder comes from a private or a shared record. It still can't read any text.
- A server that replays a reminder shows the same text in the same place, at most until it expires.
- If neither person opens the app, reminders run out after 60 days. One a week before that asks them to open it.
- When someone leaves the space, the reminders their device last uploaded go with them, so nobody can leave messages behind for an ex. The other person's own device puts theirs back the next time it is opened; until then some may be missing.
- Two devices with different versions of the app may word a reminder differently, and replace each other's. The last one wins. `VERSION` in `remindersync.ts` is raised when the wording changes.
- What we can't fix: a push service may accept a message and never show it, a phone may be off or in Focus, and an iPhone may be unable to read the keys in the background, in which case it says "You have a reminder" without the details. Web apps can't set alarms on the phone itself. For something that mustn't be missed, use the calendar copy as well.
