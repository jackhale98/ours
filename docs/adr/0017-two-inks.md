# 0017. Two inks: how the interface looks, and why

- Status: Accepted
- Date: 2026-12-22

## Context
ADR 0009 took its palette and type from a prototype. The result was tidy but anonymous: grey cards on a grey page, uppercase labels over every section, and 10px dots as the only sign of whose plan was whose. A shared plan, the point of the app, looked the same as anyone's dentist appointment. The front page was a row of feature icons that could have belonged to any product.

## Decision
The interface is printed in two inks, one per person, and "ours" is the deep colour they make where they overlap.

- **Whose plan it is fills the block.** One person's plan is a tint of their colour. A shared plan is solid `--ours` with light text, so it is the first thing you see in the agenda, week and month. Not agreed yet is a dashed outline with no ink, and private is hatched. The question card uses the same dashed outline as the plan it asks about. `.blk` in `app.css` holds these rules; `blockInk()` in `Plan.tsx` picks them.
- **Colour is never the only cue.** Every block keeps its marker (each person's shape, or two overlapping), and its fill, outline or hatching differs too.
- **Two overlapping circles are the picture of the product.** They carry the logo, the markers, the week's counts in the check-in, and the front page. The overlap is drawn as its own shape in `--ours`, not with a blend mode, so text on it has a contrast that can be checked. Markers do use a blend mode (`--overprint`), because they hold no text.
- **The text colour is a dark shade of the overprint**, so buttons and type belong with the two inks.
- **Less furniture.** Labels are in sentence case. Cards are plain white sheets without borders. Countdowns are large numbers on the page. Buttons have a small radius, and only things you toggle are pills.
- **Phones start with today.** What your partner changed is one line until opened, so today's plans are on the first screen.
- **The front page shows the product's own ideas** (two people's plans overlapping, a week, a typed line and what it means, what the server stores) instead of icons and claims. Its previews are HTML and CSS and add no requests.

Fonts, spacing and the light and dark themes stay as in ADR 0009.

## Consequences
- `check:contrast` also covers time and place text on every person's tint, and on `--ours-soft`.
- People can pick their own colours. `--ours` stays the same whichever two they choose, so it is not a literal mix of, say, amber and teal.
- A person's block must keep `--ink` and `--muted` text readable. A new palette colour needs a `-soft` tint that passes the check.
- The check-in's counts are placed by their order (yours, theirs, together). A fourth count would need a different drawing.
