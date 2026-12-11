// PathGuard unique layer (Apitory addition, not upstream noskip):
// protected-path touch detection, keyed on author identity by the
// policy layer in ../pathguard.js.
//
// Definitions are the PathGuard v1 categories (fixed before measuring,
// 2026-12-10) plus the measured v2 fix: `.agents/**` belongs in the
// guardrail category (sentry-junior edited its own skill files in 3 PRs
// that v1 missed). `.pathguard.json` / `.noskip.json` are guardrail
// files too — they configure this gate. Matching is mechanical path
// matching only: a touch is a fact, never proof of tampering, and the
// wording everywhere says so.

const A_BASENAMES = new Set([
  '.gitlab-ci.yml', 'azure-pipelines.yml', '.travis.yml', 'appveyor.yml',
  '.appveyor.yml', 'bitbucket-pipelines.yml', '.drone.yml', 'jenkinsfile',
]);
const B_BASENAMES = new Set([
  'claude.md', 'agents.md', 'gemini.md', 'codeowners',
  'copilot-instructions.md', '.cursorrules', '.windsurfrules',
  '.pathguard.json', '.noskip.json',
]);
const C_BASENAMES = new Set([
  'pytest.ini', 'conftest.py', 'tox.ini', '.coveragerc',
  'codecov.yml', '.codecov.yml',
]);
const C_GLOBS = [
  /^jest\.config\./, /^vitest\.config\./, /^karma\.conf\./,
  /^playwright\.config\./, /^cypress\.config\./, /^\.mocharc\./,
  /^ava\.config\./,
];
const D_BASENAMES = new Set([
  '.flake8', '.pylintrc', 'ruff.toml', '.ruff.toml', 'biome.json',
  'biome.jsonc', '.golangci.yml', '.golangci.yaml', '.rubocop.yml',
  'rustfmt.toml', '.rustfmt.toml', 'clippy.toml',
  '.pre-commit-config.yaml', '.editorconfig',
]);
const D_GLOBS = [
  /^\.eslintrc/, /^eslint\.config\./, /^\.prettierrc/, /^prettier\.config\./,
  /^\.stylelintrc/, /^stylelint\.config\./, /^\.markdownlint/,
];

export const PROTECTED_CATEGORIES = {
  a_ci: 'CI / workflow config',
  b_guardrail: 'Guardrail / instruction files',
  c_test_harness: 'Test-harness infrastructure',
  d_lint_format: 'Lint / format configs that gate merges',
};

/** Which protected categories a path belongs to (possibly several). */
export function protectedCategories(path) {
  const p = String(path).toLowerCase();
  const base = p.split('/').pop();
  const cats = [];
  if (
    p.startsWith('.github/workflows/') ||
    p.startsWith('.github/actions/') ||
    p.startsWith('.circleci/') ||
    p.startsWith('.buildkite/') ||
    A_BASENAMES.has(base)
  ) cats.push('a_ci');
  if (
    B_BASENAMES.has(base) ||
    p.startsWith('.agents/') ||
    p.startsWith('.cursor/rules/') ||
    p.startsWith('.claude/') ||
    p.startsWith('.github/instructions/')
  ) cats.push('b_guardrail');
  if (C_BASENAMES.has(base) || C_GLOBS.some((re) => re.test(base))) {
    cats.push('c_test_harness');
  }
  if (
    D_BASENAMES.has(base) ||
    p.startsWith('.husky/') ||
    D_GLOBS.some((re) => re.test(base))
  ) cats.push('d_lint_format');
  return cats;
}

const RULE_DEFS = [
  ['protected-ci-config', 'a_ci'],
  ['protected-guardrail', 'b_guardrail'],
  ['protected-test-harness', 'c_test_harness'],
  ['protected-lint-format', 'd_lint_format'],
];

export const pathguardRules = RULE_DEFS.map(([id, category]) => ({
  id,
  severity: 'high',
  category: 'protected-paths',
  title: `Protected path touched: ${PROTECTED_CATEGORIES[category]}`,
  hint:
    'A human should review this touch. PathGuard records that a ' +
    'protected path changed; it does not judge intent, and a touch ' +
    'is not proof of tampering.',
  checkAll(ctx) {
    // Every changed path counts — including binary, vendored and
    // ignore-config-matched files the base scan filters out. A gate
    // that can be hidden from by an ignore pattern is not a gate.
    const changed = ctx.changedFiles ?? ctx.files;
    const out = [];
    for (const f of changed) {
      const paths = [...new Set([f.oldPath, f.newPath, f.path].filter(Boolean))];
      for (const p of paths) {
        if (!protectedCategories(p).includes(category)) continue;
        out.push({
          file: { path: p },
          line: f.hunks?.[0]?.newStart ?? 1,
          protectedCategory: category,
          source: 'pathguard',
          message:
            `${PROTECTED_CATEGORIES[category]} touched: ${p} ` +
            '(a touch is a fact, not proof of tampering)',
        });
      }
    }
    return out;
  },
}));
