// SPDX-License-Identifier: AGPL-3.0-or-later
/** What a reminder says when it's shown (used by the service worker). */

/** Later than this, "In 15 minutes" isn't true any more. */
const LATE_MS = 90_000;
const LEAD = /^(In |Due in |Tomorrow$|Due tomorrow$|Starting now$|Due now$)/;

/**
 * A reminder's text starts with how long there is to go ("In 15 minutes · 7 PM
 * · Vic’s"). One that arrives late (the phone was off) says only when it is.
 */
export function reminderText(body: string, lateMs: number): string {
  if (lateMs < LATE_MS) return body;
  const [lead, ...rest] = body.split(' · ');
  return rest.length && LEAD.test(lead ?? '') ? rest.join(' · ') : body;
}
