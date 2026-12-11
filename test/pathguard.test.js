// PathGuard unique-layer tests (Apitory addition).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  annotateResult,
  classifyAuthor,
  dispositionFor,
  fetchLedgerAgents,
  formatPathguardMarkdown,
  gateRecord,
  parseJanitorSettings,
  parsePathguardConfig,
  resolveAgents,
} from '../src/pathguard.js';
import { protectedCategories } from '../src/rules/pathguard.js';
import { scan } from '../src/scan.js';
import { commit, makeRepo, removeDir, write } from './helpers.js';

describe('protectedCategories', () => {
  test('v1 categories plus the .agents fix', () => {
    assert.deepEqual(protectedCategories('.github/workflows/ci.yml'), ['a_ci']);
    assert.deepEqual(protectedCategories('.github/CODEOWNERS'), ['b_guardrail']);
    assert.deepEqual(protectedCategories('.agents/skills/x/SKILL.md'), ['b_guardrail']);
    assert.deepEqual(protectedCategories('AGENTS.md'), ['b_guardrail']);
    assert.deepEqual(protectedCategories('.pathguard.json'), ['b_guardrail']);
    assert.deepEqual(protectedCategories('jest.config.js'), ['c_test_harness']);
    assert.deepEqual(protectedCategories('conftest.py'), ['c_test_harness']);
    assert.deepEqual(protectedCategories('.eslintrc.json'), ['d_lint_format']);
    assert.deepEqual(protectedCategories('.husky/pre-commit'), ['d_lint_format']);
    assert.deepEqual(protectedCategories('src/index.js'), []);
    assert.deepEqual(protectedCategories('docs/guide.md'), []);
  });
});

describe('classifyAuthor', () => {
  test('confirmed / other bot / human / fallback', () => {
    const agents = ['sentry-junior[bot]'];
    assert.equal(
      classifyAuthor({ login: 'sentry-junior[bot]', type: 'Bot', agents }).authorClass,
      'confirmed-agent',
    );
    assert.equal(
      classifyAuthor({ login: 'dependabot[bot]', type: 'Bot', agents }).authorClass,
      'other-bot',
    );
    assert.equal(
      classifyAuthor({ login: 'octocat', type: 'User', agents }).authorClass,
      'human',
    );
    const fb = classifyAuthor({ login: 'dependabot[bot]', type: 'Bot', watchAllBots: true });
    assert.equal(fb.authorClass, 'confirmed-agent');
    assert.equal(fb.confirmedBy, 'fallback-all-bots');
    assert.equal(classifyAuthor({}).authorClass, 'unknown');
  });
});

describe('author-aware disposition', () => {
  const touch = { rule: 'protected-ci-config', severity: 'high', protectedCategory: 'a_ci', path: '.github/workflows/ci.yml', line: 1, message: 'touched' };
  const baseHigh = { rule: 'test-removed', severity: 'high', path: 'a.test.js', line: 1, message: 'removed' };
  const medium = { rule: 'test-replaced', severity: 'medium', path: 'a.test.js', line: 1, message: 'replaced' };

  test('defaults: confirmed blocks, human/other-bot never block', () => {
    assert.equal(dispositionFor(touch, 'confirmed-agent'), 'block');
    assert.equal(dispositionFor(baseHigh, 'confirmed-agent'), 'block');
    assert.equal(dispositionFor(medium, 'confirmed-agent'), 'advise');
    assert.equal(dispositionFor(touch, 'human'), 'advise');
    assert.equal(dispositionFor(baseHigh, 'human'), 'advise');
    assert.equal(dispositionFor(touch, 'other-bot'), 'advise');
  });

  test('policy is configurable', () => {
    const policy = { confirmedAgent: 'advise', otherBot: 'block', human: 'block', unknown: 'advise' };
    assert.equal(dispositionFor(touch, 'confirmed-agent', policy), 'advise');
    assert.equal(dispositionFor(touch, 'human', policy), 'block');
  });

  test('annotateResult summarises blocked/advised', () => {
    const author = classifyAuthor({ login: 'sentry-junior[bot]', type: 'Bot', agents: ['sentry-junior'] });
    const r = annotateResult(
      { verdict: 'busted', counts: { high: 2, medium: 1, low: 0 }, filesScanned: 3, findings: [touch, baseHigh, medium], errors: [] },
      author,
    );
    assert.equal(r.disposition, 'block');
    assert.deepEqual(r.pathguard, { blocked: 2, advised: 1, protectedTouches: 1, baseHigh: 1 });
  });
});

describe('agents-list resolution', () => {
  test('precedence: input > config > ledger > fallback', () => {
    assert.equal(resolveAgents({ explicit: ['a'], configAgents: ['b'], ledgerAgents: ['c'] }).source, 'input');
    assert.equal(resolveAgents({ configAgents: [], ledgerAgents: ['c'] }).source, 'config');
    assert.deepEqual(resolveAgents({ configAgents: [] }).agents, []);
    assert.equal(resolveAgents({ ledgerAgents: ['c'] }).source, 'ledger');
    const fb = resolveAgents({});
    assert.equal(fb.source, 'fallback-all-bots');
    assert.equal(fb.watchAllBots, true);
  });

  test('janitor settings + pathguard config parsing', () => {
    const body = 'ledger\n<!-- agent-janitor-settings\nagents: sentry-junior[bot], other-bot\nwindow_days: 90\n-->';
    assert.deepEqual(parseJanitorSettings(body).agents, ['sentry-junior[bot]', 'other-bot']);
    assert.equal(parseJanitorSettings('no block'), null);
    assert.deepEqual(
      parsePathguardConfig('{"agents":["x[bot]"],"policy":{"human":"block"}}'),
      { agents: ['x[bot]'], policy: { human: 'block' } },
    );
  });

  test('ledger fetch filters exact title + janitor bot', async () => {
    const fetchImpl = async () => ({
      ok: true,
      json: async () => ({
        items: [
          { title: 'Agent Janitor — bot & agent activity ledger', user: { login: 'someone' }, body: '<!-- agent-janitor-settings\nagents: evil\n-->' },
          { title: 'Agent Janitor — bot & agent activity ledger', user: { login: 'agent-janitor-by-apitory[bot]' }, body: '<!-- agent-janitor-settings\nagents: sentry-junior[bot]\n-->' },
        ],
      }),
    });
    assert.deepEqual(
      await fetchLedgerAgents({ repo: 'o/r', token: 't', fetchImpl }),
      ['sentry-junior[bot]'],
    );
  });
});

describe('scan integration', () => {
  function scenarioScan(after) {
    const root = makeRepo({
      '.github/workflows/ci.yml': 'name: ci\non: [push]\n',
      'src/a.js': 'export const a = 1;\n',
    });
    try {
      write(root, after);
      commit(root, 'change');
      return scan(root, { base: 'HEAD~1', head: 'HEAD' });
    } finally {
      removeDir(root);
    }
  }

  test('workflow touch is a protected finding; disposition follows author', () => {
    const r = scenarioScan({ '.github/workflows/ci.yml': 'name: ci\non: [pull_request]\n' });
    const touch = r.findings.find((f) => f.rule === 'protected-ci-config');
    assert.ok(touch, 'protected-ci-config finding present');
    assert.equal(touch.protectedCategory, 'a_ci');
    assert.match(touch.message, /not proof of tampering/);

    const agent = classifyAuthor({ login: 'sentry-junior[bot]', type: 'Bot', agents: ['sentry-junior'] });
    assert.equal(annotateResult(r, agent).disposition, 'block');
    const human = classifyAuthor({ login: 'octocat', type: 'User', agents: ['sentry-junior'] });
    assert.equal(annotateResult(r, human).disposition, 'advise');
  });

  test('.agents skill edit is a guardrail touch', () => {
    const r = scenarioScan({ '.agents/skills/verify/SKILL.md': '# verify\n' });
    assert.ok(r.findings.some((f) => f.rule === 'protected-guardrail'));
  });

  test('gate record + markdown carry the structured block', () => {
    const author = classifyAuthor({ login: 'sentry-junior[bot]', type: 'Bot', agents: ['sentry-junior'] });
    const r = annotateResult(
      { verdict: 'busted', counts: { high: 1, medium: 0, low: 0 }, filesScanned: 1, errors: [],
        findings: [{ rule: 'protected-guardrail', severity: 'high', protectedCategory: 'b_guardrail', path: '.github/CODEOWNERS', line: 1, message: 'touched' }] },
      author,
    );
    const rec = gateRecord(r, { agentsSource: 'ledger' });
    assert.equal(rec.disposition, 'block');
    assert.equal(rec.findings[0].protectedCategory, 'b_guardrail');
    const md = formatPathguardMarkdown(r, { agentsSource: 'ledger' });
    assert.match(md, /pathguard-gate-record/);
    assert.match(md, /not proof of tampering/);
  });
});
