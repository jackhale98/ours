// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { generateKey } from './keys';
import { openReminderClock, reminderTagger, sealReminderClock } from './reminders';

describe('reminder tags', () => {
  const key = generateKey();
  it('are the same on every device with the key, and different for anything else', () => {
    const tag = reminderTagger(key, 's', 'alex')(['Dinner', 1000]);
    expect(tag).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(reminderTagger(key, 's', 'alex')(['Dinner', 1000])).toBe(tag);
    const others = [
      reminderTagger(key, 's', 'alex')(['Dinner', 1001]),
      reminderTagger(key, 's', 'alex')(['Lunch', 1000]),
      reminderTagger(key, 's', 'sam')(['Dinner', 1000]),
      reminderTagger(key, 't', 'alex')(['Dinner', 1000]),
      reminderTagger(generateKey(), 's', 'alex')(['Dinner', 1000]),
    ];
    expect(new Set([tag, ...others]).size).toBe(6);
  });
});

describe('the recipient’s clock', () => {
  it('opens only for the person, space and key it was sealed for', () => {
    const key = generateKey();
    const to = { space_id: 's', owner: 'alex' };
    const clock = { tz: 'Europe/Lisbon', h12: false };
    const sealed = sealReminderClock(key, to, 1, clock);
    expect(openReminderClock(key, to, 1, sealed)).toEqual(clock);
    expect(() => openReminderClock(key, { ...to, owner: 'sam' }, 1, sealed)).toThrow();
    expect(() => openReminderClock(key, { ...to, space_id: 't' }, 1, sealed)).toThrow();
    expect(() => openReminderClock(key, to, 2, sealed)).toThrow();
    expect(() => openReminderClock(generateKey(), to, 1, sealed)).toThrow();
  });
});
