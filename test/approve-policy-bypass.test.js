'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { denylisted } = require('../src/approve-policy');

function held(command, label) {
  const hits = denylisted(command);
  assert.ok(hits.includes(label), `${JSON.stringify(command)} -> ${JSON.stringify(hits)}`);
}

test('attached -C and other global flags do not hide the git subcommand', () => {
  for (const command of [
    'git -C. push origin main',
    'git -C/some/dir push',
    'git --no-replace-objects push',
    'git -p --glob-pathspecs push',
    'git --attr-source HEAD push',
    'git -C. --no-advice -cuser.name=x push',
  ]) held(command, 'git push');
  held('git -C. reset --hard', 'git reset --hard');
});

test('a git command that cannot be parsed for sure is held', () => {
  for (const command of [
    'git --frobnicate status',
    'git --frobnicate value push',
    'git -C "my dir" push',
    'git -C $DIR push',
    'git -c alias.p=push p',
    'git -calias.p=push p',
    'git pu""sh',
    'git pu\\sh',
    ['git', '-C', 'my dir', 'push'],
  ]) held(command, 'git unparsed');
  // An empty value still fills its slot, so the real subcommand is found.
  held('git -C "" push', 'git push');
  held(['git', '-C', '', 'push'], 'git push');
});

test('shell options before -c or a script do not hide it', () => {
  for (const command of [
    'bash --noprofile -c "node evil.js"',
    'bash --noprofile --norc -c "node evil.js"',
    'sh -e -c "node evil.js"',
    'bash -o pipefail -c "node evil.js"',
    'bash -eo pipefail -c "node evil.js"',
    'bash +x -c "node evil.js"',
    ['bash', '--login', '-c', 'node evil.js'],
  ]) held(command, 'shell -c');
  for (const command of [
    'bash --noprofile evil.sh',
    'bash -e evil.sh',
    'bash -- evil.sh',
    'bash --rcfile evil.sh -i',
    'bash --unknown-flag',
    "fish -c'node evil.js'",
  ]) held(command, 'shell');
});

test('harmless commands are unchanged', () => {
  for (const command of [
    'git',
    'git status',
    'git --version',
    'git -C . status',
    'git -C. log --oneline',
    'git --no-pager diff --stat',
    'git -c color.ui=false status',
    'git --git-dir=.git log',
    'git commit -m "fix the thing"',
    'git -C . commit -m "do not push yet"',
    'bash --version',
    'bash --noprofile --norc',
    'npm test',
    ['git', 'commit', '-m', 'two words'],
  ]) assert.deepEqual(denylisted(command), [], JSON.stringify(command));
});
