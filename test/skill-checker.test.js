'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const checker = require('../scripts/skill-checker');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `roostr-${prefix}-`));
}

function writeSkill(root, dirName, { name, description, body = 'Body.\n' }) {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
    'utf8',
  );
  return dir;
}

function capture() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    toString() {
      return text;
    },
  };
}

test('parseDescription: reads folded and literal block scalars', () => {
  const folded = [
    '---',
    'name: folded-skill',
    'description: >-',
    '  Use when alpha, beta,',
    '  or gamma is requested.',
    '---',
    'Body.',
  ].join('\n');
  assert.equal(checker.parseDescription(folded), 'Use when alpha, beta, or gamma is requested.');

  const literal = [
    '---',
    'name: literal-skill',
    'description: |-',
    '  First line.',
    '  Second line.',
    '---',
    'Body.',
  ].join('\n');
  assert.equal(checker.parseDescription(literal), 'First line.\nSecond line.');
});

test('budgetFor: 300 chars is the boundary, 301 fails', () => {
  const atLimit = checker.budgetFor('a'.repeat(300), 100);
  assert.equal(atLimit.descriptionChars, 300);
  assert.equal(atLimit.descriptionOverBudget, false);
  assert.deepEqual(atLimit.warnings, []);

  const over = checker.budgetFor('a'.repeat(301), 100);
  assert.equal(over.descriptionChars, 301);
  assert.equal(over.descriptionOverBudget, true);
  assert.match(over.warnings[0], /301 chars > 300/);
});

test('budgetFor: SKILL.md over 10 KB warns and names references/', () => {
  const atLimit = checker.budgetFor('short', 10240);
  assert.equal(atLimit.sizeWarning, false);

  const over = checker.budgetFor('short', 10241);
  assert.equal(over.sizeWarning, true);
  assert.ok(over.warnings.some((w) => w.includes('references/')));
  assert.ok(over.warnings.some((w) => w.includes('10241 bytes > 10240')));
});

test('evaluateCandidateDir: per-item budget fields and root totals', () => {
  const root = tempDir('skill-budget-root');
  const stateDir = tempDir('skill-budget-state');
  try {
    const short = 'Use when exercising the description budget.';
    const long = 'b'.repeat(320);
    writeSkill(root, 'budget-short', { name: 'budget-short', description: short });
    writeSkill(root, 'budget-long', { name: 'budget-long', description: long });
    writeSkill(root, 'budget-large', {
      name: 'budget-large',
      description: 'Use when a body is too large.',
      body: 'x'.repeat(11000),
    });
    const foldedLine1 = 'e'.repeat(180);
    const foldedLine2 = 'f'.repeat(180);
    fs.mkdirSync(path.join(root, 'budget-folded'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'budget-folded', 'SKILL.md'),
      [
        '---',
        'name: budget-folded',
        'description: >-',
        `  ${foldedLine1}`,
        `  ${foldedLine2}`,
        '---',
        'Body.',
      ].join('\n'),
      'utf8',
    );

    const evaluation = checker.evaluateCandidateDir(root, { dir: stateDir });
    const byName = new Map(evaluation.items.map((item) => [item.name, item]));

    assert.equal(byName.get('budget-short').descriptionChars, short.length);
    assert.equal(byName.get('budget-short').descriptionOverBudget, false);
    assert.equal(byName.get('budget-short').sizeWarning, false);

    assert.equal(byName.get('budget-long').descriptionOverBudget, true);
    assert.equal(byName.get('budget-long').sizeWarning, false);
    assert.match(byName.get('budget-long').warnings.join('\n'), /description 320 chars > 300/);

    assert.equal(byName.get('budget-large').descriptionOverBudget, false);
    assert.equal(byName.get('budget-large').sizeWarning, true);
    assert.match(byName.get('budget-large').warnings.join('\n'), /references\//);

    // Folded YAML counts both wrapped lines, not just the `>-` indicator.
    const foldedChars = foldedLine1.length + 1 + foldedLine2.length;
    assert.equal(byName.get('budget-folded').descriptionChars, foldedChars);
    assert.equal(byName.get('budget-folded').descriptionOverBudget, true);

    const expectedChars = short.length + long.length + 'Use when a body is too large.'.length + foldedChars;
    assert.equal(evaluation.budget.skills, 4);
    assert.equal(evaluation.budget.descriptionChars, expectedChars);
    assert.equal(evaluation.budget.estimatedTokens, Math.ceil(expectedChars / 4));
    assert.equal(evaluation.budget.descriptionLimit, 300);
    assert.equal(evaluation.budget.overBudget, 2);
    assert.equal(evaluation.budget.oversized, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('evaluateCandidateDir: the 10 KB warning is scoped to SKILL.md', () => {
  const root = tempDir('skill-budget-workflow');
  const stateDir = tempDir('skill-budget-workflow-state');
  try {
    const dir = path.join(root, 'budget-workflow');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'WORKFLOW.md'),
      `---\nname: budget-workflow\ndescription: Use when a workflow body is large.\n---\n${'z'.repeat(11000)}`,
      'utf8',
    );

    const evaluation = checker.evaluateCandidateDir(root, { dir: stateDir });
    const item = evaluation.items.find((entry) => entry.name === 'budget-workflow');
    assert.ok(item.bytes > 10240);
    assert.equal(item.sizeWarning, false);
    assert.deepEqual(item.warnings, []);
    assert.equal(evaluation.budget.oversized, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('main --strict: fails only when a description is over budget', () => {
  const root = tempDir('skill-budget-strict');
  const stateDir = tempDir('skill-budget-strict-state');
  try {
    writeSkill(root, 'budget-long', { name: 'budget-long', description: 'c'.repeat(301) });

    const lenientOut = capture();
    const lenient = checker.main(['--evaluate', root, '--json'], {
      stdout: lenientOut,
      evaluateOptions: { dir: stateDir },
    });
    assert.equal(lenient, 0);
    assert.equal(JSON.parse(lenientOut.toString()).strictFailed, false);

    const strictOut = capture();
    const strict = checker.main(['--evaluate', root, '--json', '--strict'], {
      stdout: strictOut,
      evaluateOptions: { dir: stateDir },
    });
    assert.equal(strict, 1);
    const parsed = JSON.parse(strictOut.toString());
    assert.equal(parsed.strict, true);
    assert.equal(parsed.strictFailed, true);
    assert.equal(parsed.evaluation.budget.overBudget, 1);
    assert.equal(parsed.evaluation.items[0].descriptionChars, 301);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('main text output: lists warnings and root totals', () => {
  const root = tempDir('skill-budget-text');
  const stateDir = tempDir('skill-budget-text-state');
  try {
    writeSkill(root, 'budget-long', {
      name: 'budget-long',
      description: 'd'.repeat(305),
      body: 'y'.repeat(11000),
    });

    const out = capture();
    const code = checker.main(['--evaluate', root], {
      stdout: out,
      evaluateOptions: { dir: stateDir },
    });
    const text = out.toString();
    assert.equal(code, 0);
    assert.match(text, /\[keep\] budget-long \(skill, 11\d+B\) - /);
    assert.match(text, /warning: description 305 chars > 300/);
    assert.match(text, /warning: SKILL\.md 11\d+ bytes > 10240; move depth into references\//);
    assert.match(text, /descriptions: 305 chars total, ~77 tokens always loaded/);
    assert.match(text, /1 over 300 chars, 1 over 10240 bytes/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
