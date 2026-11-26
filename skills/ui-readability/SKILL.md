---
name: ui-readability
description: Readability and accessibility pass for dashboards, tables and mobile layouts. Use when rows or columns are hard to scan, a table clips on a phone, tap targets feel unreliable, links are not obviously clickable, or a screen must be checked against contrast and focus rules. This distills the roostr ui-readability findings.
---

# UI Readability (compact)

A screen is readable when a tired operator can find the row, read the number
and take the action without guessing. Check structure, then touch, then text.

## Tables and data

- Wrap every table in a scroll container on desktop, but never rely on
  horizontal scroll on a phone.
- Under 720px, turn each row into a card: hide the `thead`, make each `td` a
  labelled row, and print the label from `data-label` in markup (not only CSS
  pseudo-content, which screen readers may repeat or skip).
- Numeric cells align right; identifiers align left; long model or task names
  wrap with `overflow-wrap: anywhere`.
- A provisional or missing value gets an explicit muted marker such as
  `unranked` or `n/a`. Never an empty cell that looks like a bug.
- Header text and card label text must use the same word for the same column.
- Keep the header count equal to the cell count; assert it in a test.

## Links and affordances

- If a cell navigates, it must be an anchor, not a styled `span`.
- A link must look like a link at rest, not only on hover.
- Every row that has a detail view links its identity and its date.
- No dead ends: an empty state names the command, form or page that fixes it.

## Touch and focus

- Targets at least 40px high on touch layouts.
- Visible `:focus-visible` ring, never removed without a replacement.
- A tap that changes a panel must move focus or scroll the changed region into
  view, otherwise it looks like nothing happened.
- Badges that explain themselves via `title` must also be focusable and carry
  an accessible name.

## Text and contrast

- Body text at 4.5:1, large text and UI boundaries at 3:1.
- Use one word for one concept. If keys are claimed, say claimed, not verified;
  if a share is signed, say signed.
- Do not rely on color alone for status: pair it with a word.
- Keep labels sentence case; avoid tracked capitals and decorative separators.

## Mobile checklist

- No horizontal scroll at 375px.
- Top bars collapse to one row or a select; do not pin several wrapped rows.
- Content starts above the fold; the primary action is reachable with a thumb.
- Detail panels open in view, not below a long list.
- The current view survives reload and Back, via the URL hash or a route.

## Verification

- Count `th` against cells in every generated table.
- Render at 375 and 1024 and check for clipping, duplicate labels and orphan
  action rows.
- Check that each interactive element is reachable by Tab and shows focus.
