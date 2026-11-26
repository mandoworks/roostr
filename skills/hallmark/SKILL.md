---
name: hallmark
description: Design floor and craft gate for websites, dashboards and new pages that should look made rather than generated. Use when building or reviewing UI for tokens, focus states, motion, responsive behavior and visual craft. This is the roostr-importable distillation of the full hallmark skill.
---

# Hallmark (compact)

A hard floor against generated defaults, then craft. The floor binds every
output and is not waivable. Above the floor, design for the brief.

## The floor

1. Every color and font comes from a token declared at `:root`. No literal
   color or family outside the token block.
2. Never `transition: all`. Never animate `width`, `height`, `top` or `left`.
3. Never one italic word inside a roman heading.
4. `overflow-x: clip` on `html` and `body`. Never `hidden`, never `100vw`.
5. Image or content grid tracks use `minmax(0, 1fr)`; display headings carry
   `overflow-wrap: break-word; min-width: 0`.
6. Every interactive element has `:focus-visible`, shown instantly.
7. Every animation has a `prefers-reduced-motion: reduce` fallback, and content
   remains visible with scripting off.
8. Never an invented metric, quote, testimonial, logo wall or case count.
9. No eyebrow labels and no tracked all-caps labels. Labels, captions, table
   heads, tags and nav links use the body or label face, one step smaller,
   sentence case.
10. No middle-dot-joined meta strings, no arrow glued to link text, no
    decorative status dots.
11. No purple-to-blue gradient, no card inside a card, no emoji as an icon.
12. At 1280 x 800 the primary content and action are visible without scrolling.
13. About 80 words on any one screen. The hero is a headline, one sentence and
    its actions.
14. The container is capped and centred; at 1920 the gutters grow, the measure
    does not.
15. If the project has a linter or visual check, run it and fix every failure
    before handing back.

## Craft gates

Answer each, do not skip:

- Material: what real content does this screen show? What is absent?
- Job: what is the one action a visitor or operator takes here?
- Anatomy: what sections does this category of screen actually have? Build
  from that, not from a default run of cards.
- Hero: what is the first thing seen, and is it the most characteristic thing
  in this product's world?
- Mirror test: would the same prompt given to another agent produce this exact
  layout? If yes, change one decision and say which.
- Restraint: remove one accessory before shipping.

## App screens and dashboards

- A working screen is not a marketing page: lead with state, not a pitch.
- One idea per screen; tabs and panels beat a scrolling wall.
- Compact rows are fine, but each row needs a clear identity, a status and one
  next action.
- Tables collapse to labelled cards on phones; never clip a column.
- Errors are actionable; empty states name the next command or link.

## When this is used in roostr

The dashboard is internal and dense; the public leaderboard is read-only and
script-free. Do not introduce a client framework, external fonts that violate
CSP, or motion that fights an operator's work.
