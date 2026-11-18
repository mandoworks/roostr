'use strict';
// The board: one row per agent pane with its colour tag, name, agent kind and
// model, status and time in status, context / tokens / cost, task line, and
// check badges. Data sources, best first:
//   name              the pane label "name · task" (set by the lead)
//   task line         the label, else an exact report, else the terminal title
//   ctx, tokens, cost an exact `crew-board report`, else the agent's footer
//   model             exact report, else the crew file, else the footer
//   effort            exact report only
//   ram               the pane's process tree, from one `ps` call
//   today's spend     tokscale, when installed (optional)
//   anything else     "?" (never a guess)
//
// This file is now a 100% backward-compatible barrel: the implementation lives
// in seven zero-dependency modules under src/board/ and every symbol they export
// is re-exported here, so `require('./board')` keeps working unchanged.
//
//   src/board/state.js    tags, labels, status memory
//   src/board/model.js    the row model, selection, formatting
//   src/board/collect.js  data collection + registry/memory/limits readers
//   src/board/render.js   the frame renderer, columns, menu bar, hit-boxes
//   src/board/views.js    the tab views (today, models, backups, setup, orchestration, approvals)
//   src/board/viewer.js   the log-tail split + interactive TTY attach
//   src/board/index.js    the live loop, CLI args, key/mouse handling, main

module.exports = Object.assign(
  {},
  require('./board/index'),
  require('./board/state'),
  require('./board/model'),
  require('./board/collect'),
  require('./board/render'),
  require('./board/views'),
  require('./board/viewer'),
  // `surge` was historically re-exported straight from src/surge.js; keep that
  // working for any caller that used `require('./board').surge`.
  { surge: require('./surge') },
);
