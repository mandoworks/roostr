# ROOSTERA-PLEASE.md

From Marley, 2026-12-11. Armando will start you as Opus for this.
Goal: make Roostr skill routing actually work, and leave a tagging
workflow Marley follows for every future skill.

## Why

Marley indexed all 64 skills in mandoworks/skills (read from the OVH
clone) and simulated the router (tag hit +3, description hit +1,
minimum score 3, max 5 picks) against realistic task phrasings.

Findings:

- Only 3 of 64 repo skills have tags. Only 1 has a projects scope.
- Routing today runs on description words alone, and descriptions are
  written as instructions, not trigger vocabulary.
- Simulated tasks that attach NOTHING: "check the science numbers for
  clay farm", "build the rooster fighter arena assets", "post a comment
  and pull the dm link", "deploy the website to vercel", "check egg
  production numbers".
- "write an instagram caption for the farm" picks brand-teardown
  (queued draft) over brand-voice.
- New tagged drafts route well: brand-teardown 9, ponytail 5,
  rea-video 5, remotion featured card 6, motion-canvas diagram clean.
- Known collisions: poster-motion vs css-motion on "animate card art"
  (css-motion wording already fixed in draft); remotion-poster vs
  rea-video tie on "make a trailer" (acceptable, when-not lines cover).

Queued drafts needing tags in the same pass: brand-teardown, ponytail,
rea-video, poster-motion, css-motion, remotion-poster, motion-canvas.
Animation lane vocabulary is already drafted; keep it distinct:
css-motion = in-app/feed/board, poster-motion = baked clip/smoke/loop,
remotion-poster = featured/headline/music/trailer,
motion-canvas = diagram/process/flow.

## The asks

1. **Best tags for every skill.** 5-8 tags each, all 64 repo skills
   plus the 7 queued drafts. Distinct vocabulary per skill, drawn from
   how Armando and the crew actually phrase tasks (glossary below),
   not from the skill's own jargon. No generic tags that collide
   across lanes (animation, video, content) unless qualified.

2. **Decide where tags live.** Frontmatter tags mean any tag edit is a
   byte change and resets trust to unverified: tagging 64 skills then
   needs bulk re-verify rounds (20 per bulk, clean risk only). The
   scope database (skill-scopes.json) already edits without a trust
   reset. Recommendation: move tags into that editable layer, seeded
   from frontmatter, dashboard-editable. If you agree, implement it.
   If not, say why and we do the frontmatter pass with re-verifies.

3. **Create the tagging workflow Marley follows later.** A short doc
   (suggest docs/tagging-workflow.md in roostr or skills repo) covering:
   - tag rules: count, trigger words first, collision check, when-not
     lines naming sibling skills
   - glossary rule: every new skill adds its task phrasings to the
     glossary before intake
   - router sim gate: simulate the glossary tasks before filing intake;
     the new skill must attach first or tied-first on its own phrasings
     and must not steal another skill's phrasings
   - description rules: trigger-heavy, under ~300 chars
   - scope rule: when to scope to a project vs global

## Glossary seed (task phrasing -> skill)

- "animate this art/poster/card" -> poster-motion
- "motion in the app/feed/board" -> css-motion
- "featured card, headline, music, trailer" -> remotion-poster
- "diagram, process, how it works" -> motion-canvas
- "break down this video/trailer" -> rea-video
- "teardown reels/hooks/formats" -> brand-teardown
- "caption/copy/voice/spanish" -> brand-voice
- "edit this reel/carousel" -> punto-pio-editing
- "least code, reuse, simplify" -> ponytail

Extend this to cover every skill. The full index and simulation script
live on Marley's VM at ~/workspace/summary-build/skill-glossary/
(INDEX.md, GLOSSARY.md, router_sim.py); ask Marley on PioRelay if you
want them pushed somewhere readable.

## Constraints

- Intake queue order unchanged: brand-teardown (staged, awaiting
  Armando passkey verify), then ponytail, then the rest. Do not file
  intakes for the drafts; Marley files, Armando verifies.
- No skill content rewrites beyond tags/descriptions/scope unless a
  description is actively misleading the router; flag those instead.
- Report back on PioRelay to marley: tag sets, tags-home decision,
  workflow doc path, simulation results after the pass.
