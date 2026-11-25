# Package Brief: `pkg-p7-provenance`

## Objective
Make cost and token provenance visible instead of storing it and dropping it.
A reader must be able to tell a measured figure from an estimate.

## Owned Files (`owns`)
- `web/schema-v9.sql`
- `web/migrate.js`
- `web/lib/ingest.js`
- `web/lib/user-board.js`
- `web/lib/render-user.js`
- `src/share.js`
- `web/test/row-detail.test.js`
- `web/test/ingest.test.js`
- `test/share.test.js`
- `docs/orchestration/reports/pkg-p7-provenance.md`

## Work
1. Schema v9 adds `cost_source text` to `contributions` (nullable, no default).
   Bump `KNOWN_VERSION` to 9 in `web/migrate.js`; the migration is additive and
   idempotent.
2. Envelope accepts `costSource` (`measured`, `estimated`, `n/a`); store it on
   insert and return it from the user row queries. `roostr share` sets
   `measured` when tokscale reported a cost and `estimated` when it priced
   tokens locally.
3. The personal row/detail render a small source tag beside cost and a token
   provenance tag (`reported`, `estimated`, `unknown`). A missing value renders
   `unknown`, never blank.
4. Unknown or malformed `costSource` is dropped, never rejects a row.
5. Tests: ingest persists/drops correctly; row detail renders each tag; share
   envelope carries the source.

## Verification
- `node --test test/share.test.js web/test/ingest.test.js web/test/row-detail.test.js`
- `(cd web && npm test)`
- `env -u HERDR_ENV ./verify.sh`
