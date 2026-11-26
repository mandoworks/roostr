# pkg-share-optin Report

## Changes
- **`src/config.js` & `test/config.test.js`**:
  - Switched `defaultConfig().share` to `{ mode: 'off', url: 'https://roostr.mando.works', taskLabels: false }`.
  - Updated `defaultConfig().skills` to `{ roots: defaultSkillRoots(), maxPerTask: 3, maxBytes: 16384, enabled: true, auto: true }`.
  - Normalized `skills.maxPerTask` (`0..5`) and `skills.maxBytes` (positive integer, default `16384`).
  - Updated `test/config.test.js` for the new defaults and normalization rules.
- **`src/share.js` & `test/share.test.js`**:
  - Defaulted sharing to `off` (opt-in) and omitted `taskLabel` from envelopes unless explicitly opted in (`labels: true`).
  - Replaced unsalted SHA-256 `hashTask` with keyed HMAC-SHA256 `hmacTask(task, secret)` (falling back to SHA-256 when no secret is provided).
  - Added `rotateLegacyKey()` on `roostr share enable` to rotate legacy keys where `key.secret === key.id` to a fresh 32-byte hex secret, and printed a sample anonymized envelope.
  - Updated `test/share.test.js` and added a test for legacy key rotation and sample envelope output.
- **`web/lib/leaderboard.js` & `web/test/leaderboard.test.js`**:
  - Added `DEFAULT_MIN_INSTALLS = 5` k-anonymity threshold in `rank()` when `install_count` is provided, preserving backward compatibility when omitted.
  - Added a unit test in `web/test/leaderboard.test.js` verifying buckets with `< 5` installs are withheld.

## Verification
- `node --test --import ./test/helpers/isolate.js test/share.test.js test/config.test.js`: 27 passed, 0 failed.
- `node --test web/test/leaderboard.test.js`: 26 passed, 0 failed.
- `env -u HERDR_ENV ./verify.sh --public`: syntax check, manifest, zero-dependency audit, and public repo hygiene all passed (pre-existing missing `@simplewebauthn/server` in `dashboard/src/auth.js` and standalone `bin/roostr --json` smoke failures noted).
