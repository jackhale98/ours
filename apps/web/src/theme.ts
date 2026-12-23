// SPDX-License-Identifier: AGPL-3.0-or-later
/** Manual light/dark override (a per-browser convenience, kept in localStorage). */
import { signal } from '@preact/signals';

export type ThemePref = 'system' | 'light' | 'dark';
const KEY = 'ours-theme';

function read(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export const theme = signal<ThemePref>(read());

/** The browser bar's colours, as index.html gives them: one per colour scheme. */
let bars: { meta: HTMLMetaElement; color: string; dark: boolean }[] | undefined;
function paintBar(pref: ThemePref): void {
  bars ??= [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(
    (meta) => ({ meta, color: meta.content, dark: /dark/.test(meta.media) }),
  );
  for (const bar of bars) {
    const use = pref === 'system' ? bar : bars.find((b) => b.dark === (pref === 'dark'));
    if (use) bar.meta.content = use.color;
  }
}

export function applyTheme(pref: ThemePref = theme.value): void {
  const root = document.documentElement;
  if (pref === 'system') delete root.dataset.theme;
  else root.dataset.theme = pref;
  paintBar(pref);
}

export function setTheme(pref: ThemePref): void {
  theme.value = pref;
  try {
    if (pref === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, pref);
  } catch {
    // Storage blocked: the choice lasts for this visit.
  }
  applyTheme(pref);
}
