# pkg-share-optin

## Goal
Switch public leaderboard sharing to opt-in by default, remove task labels from default envelopes, replace unsalted task hashes with keyed HMAC-SHA256, rotate legacy keys on `roostr share enable`, enable automatic skill routing defaults, and add k-anonymity thresholding on leaderboard buckets.

## Owns
- `src/share.js`
- `src/config.js`
- `web/lib/leaderboard.js`
- `test/share.test.js`
- `test/config.test.js`
- `web/test/leaderboard.test.js`

## Requirements
1. **`src/config.js`**:
   - Change `defaultConfig().share` to `{ mode: 'off', url: 'https://roostr.mando.works', taskLabels: false }`.
   - Update `defaultConfig().skills` to `{ roots: defaultSkillRoots(), maxPerTask: 3, maxBytes: 16384, enabled: true, auto: true }`.
   - Normalize `skills.maxBytes` (valid positive integer, default `16384`) and `skills.maxPerTask` (`0..5`, allowing `0` to disable).
   - Update `test/config.test.js` to match the new opt-in share defaults and skills defaults.
2. **`src/share.js`**:
   - Default sharing to `off` (opt-in) when `config.share.mode` is unset.
   - Remove `taskLabel` from newly built contribution envelopes by default (never send raw task titles unless explicitly opted in).
   - Replace unsalted SHA-256 `hashTask` with keyed HMAC-SHA256 using the install's `key.secret` (`hmacTask(task, secret)`), falling back safely when no key is provided.
   - On `roostr share enable`: rotate legacy keys where `key.secret === key.id` to a fresh 32-byte hex secret, and print a sample anonymized envelope so the user sees exactly what leaves the machine.
   - Update `test/share.test.js` to verify opt-in default, no task labels by default, HMAC task hashing, and legacy key rotation on enable.
3. **`web/lib/leaderboard.js`**:
   - Add k-anonymity threshold (`minInstalls = 5`) when `install_count` is provided on raw buckets (keeping backward compatibility when `install_count` is omitted so existing tests pass).
   - Add unit tests in `web/test/leaderboard.test.js` verifying buckets with `< 5` installs are withheld from public ranking.
4. **Public hygiene**:
   - Zero em-dashes, zero external dependencies, zero machine-specific paths or private project names.

## Verification
Run:
```bash
node --test --import ./test/helpers/isolate.js test/share.test.js test/config.test.js
(cd web && npm test)
env -u HERDR_ENV ./verify.sh --public
```

## Report
Write your concise report to `docs/orchestration/reports/pkg-share-optin.md`.
