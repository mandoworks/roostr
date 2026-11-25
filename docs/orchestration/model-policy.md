# Worker model policy

The default worker model is `explabs/deepseek-v4.1-flash` through Experiential
Labs. The hourly free tier is not a production pool: a wave that exhausts it
fails halfway, which is worse than paying for the run.

| Work | Effort | Model |
|---|---|---|
| Docs, labels, mechanical edits | `low` | `explabs/deepseek-v4.1-flash` |
| Feature integration, review, tests that need judgement | `medium` | `explabs/deepseek-v4.1-flash` |
| A genuinely stuck integration after a medium attempt | `high` | `explabs/deepseek-v4.1-flash` |

A task may name a fallback, but the first model is the paid flash. Do not put
`:free` in a new task unless it is a throwaway probe. The runtime map lives in
`~/.roostr/config.json` under `models` and `taskKinds`; the checkout keeps this
policy so a new plan does not drift back.
