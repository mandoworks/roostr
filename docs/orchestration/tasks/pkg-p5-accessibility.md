# Package Brief: `pkg-p5-accessibility`

## Objective
Make the public and personal pages keyboard and screen-reader usable: captions, headers, sort state, skip link, focus order, and no focus traps.

## Owned Files (`owns`)
- `web/lib/render.js`
- `web/lib/render-model.js`
- `web/lib/render-user.js`
- `web/public/style.css`
- `web/public/model.css`
- `web/public/user/board.css`
- `web/test/accessibility.test.js`
- `docs/orchestration/reports/pkg-p5-accessibility.md`

## Behaviour
1. Every table gets a `<caption>` (visible or `sr-only`) and `scope="col"` headers.
2. The sorted column carries `aria-sort="ascending|descending"`; others `none`.
3. A skip link to `#main` is the first focusable element; `main` has `id="main"`.
4. Focus-visible ring with 3:1 contrast; no `outline:none` without a replacement.
5. Card mode keeps reading order; no layout table.
6. Icon or colour meaning always has text (anomaly, provisional, signed).
7. Cells that link are one link, not a link inside a clickable row duplicated for screen readers.

## Tests
Caption and scope on every table, aria-sort on the active column only, skip link first, main id, text alternatives for badges, and no duplicate focus targets.

## Verification
- `node --test web/test/accessibility.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`
