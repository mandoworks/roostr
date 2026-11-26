---
name: frontend-design
description: Intentional visual design for web UI, dashboards and pages. Use when building or reshaping a screen, choosing palette, typography, layout or hierarchy, or when the result must not read as a templated default. This is the roostr-importable distillation of the full frontend-design skill.
---

# Frontend Design (compact)

Act as the design lead for this specific brief, not a generator of a generic
page. Every visual choice should be traceable to the subject, the audience or
the job of the screen.

## Ground the design

Name the subject, the audience and the one job of the screen before choosing a
palette or layout. A control dashboard for operators and a public leaderboard
read by strangers want different density, tone and proof. Reuse the project's
real content, real numbers and real vocabulary; never invent metrics.

## Plan, then build

Write a compact token plan first:

- Color: 4 to 6 named hex values with roles (surface, raised surface, border,
  text, muted, accent, good, warn, bad).
- Type: one family, or two clearly distinct families, with sizes and weights.
- Layout: a one-sentence concept plus a rough wireframe. State the alignment.
- Principles: what makes this screen belong to this product.

Review the plan against the brief. If a choice would fit any similar product,
revise it and say what changed. Then write CSS.

## Anti-default rules

Avoid the tells of generated design unless the brief explicitly asks:

- warm cream plus terracotta accent, or near-black plus one acid accent;
- identical rounded cards for every level with one shadow and one radius;
- tracked all-caps eyebrow labels and `A · B · C` meta strings;
- decorative numbered markers where the content is not a sequence;
- fade-and-slide entrances on every section and hover motion on every card;
- a `→` glued to link text, emoji as icons, gradient washes as decoration.

Spend boldness in one place. Keep the rest quiet, aligned and disciplined.

## UI hierarchy

- One primary action per screen; secondary actions are visibly secondary.
- Group by meaning, not by card count. A tree beats a flat list when the data
  has parents and children.
- Density is a feature on an operator dashboard: let rows be compact, but keep
  targets and focus states usable.
- Numbers align right; labels align left; headings never wrap awkwardly.

## Quality floor

- Responsive down to 375px; no horizontal scroll, no clipped controls.
- Visible `:focus-visible` on every interactive element.
- Respect `prefers-reduced-motion`.
- Text contrast at 4.5:1 for body, 3:1 for large text and UI borders.
- Empty, error and loading states are designed, not afterthoughts: say what
  happened and what to do next.
- Copy is a design material: sentence case, active voice, one job per label.

## When this is used in roostr

Apply it to `dashboard/public/control` and `web/` pages. Keep the existing
server-rendered, zero-client-framework constraint on public pages, and the
passkey gate untouched on the dashboard.
