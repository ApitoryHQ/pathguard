// PathGuard unique layer (Apitory addition, not upstream noskip):
// author identity, agents-list resolution, author-aware blocking
// policy, and the structured gate record Agent Janitor reconstructs
// from check-run output.
//
// Defaults (measured necessity: the parity base at defaults would
// block 2.8–6.8% of human PRs): confirmed agents block on a
// protected-path touch or a high-severity base finding; other bots
// and humans are advised, never blocked. Policy is configurable.

export const LEDGER_ISSUE_TITLE = 'Agent Janitor — bot & agent activity ledger';
export const LEDGER_BOT_LOGIN = 'agent-janitor-by-apitory[bot]';
export const CHECK_NAME = 'PathGuard';

export const DEFAULT_POLICY = Object.freeze({
  confirmedAgent: 'block',
  otherBot: 'advise',
  human: 'advise',
  unknown: 'advise',
});

export function normalizeLogin(login) {
  const l = String(login ?? '').trim().toLowerCase();
  return l.endsWith('[bot]') ? l.slice(0, -5) : l;
}

export function isBotAuthor(login, type) {
  return type === 'Bot' || String(login ?? '').toLowerCase().endsWith('[bot]');
}

/**
 * Classify a PR author. `agents` is the confirmed-agents list (logins,
 * with or without [bot]). When no list exists anywhere, watchAllBots
 * degrades safely: every Bot author is treated as confirmed, and the
 * check output says so.
 */
export function classifyAuthor({ login, type, agents = [], watchAllBots = false } = {}) {
  const bot = isBotAuthor(login, type);
  const listed = agents.some((a) => normalizeLogin(a) === normalizeLogin(login) && login);
  let authorClass = 'human';
  if (!login) authorClass = 'unknown';
  else if (listed) authorClass = 'confirmed-agent';
  else if (bot && watchAllBots) authorClass = 'confirmed-agent';
  else if (bot) authorClass = 'other-bot';
  return {
    login: login ?? null,
    type: type ?? null,
    isBot: bot,
    authorClass,
    confirmedBy: listed ? 'list' : bot && watchAllBots ? 'fallback-all-bots' : null,
  };
}

export function normalizePolicy(raw) {
  const policy = { ...DEFAULT_POLICY };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULT_POLICY)) {
      if (raw[key] === 'block' || raw[key] === 'advise') policy[key] = raw[key];
    }
  }
  return policy;
}

const POLICY_KEY = {
  'confirmed-agent': 'confirmedAgent',
  'other-bot': 'otherBot',
  human: 'human',
  unknown: 'unknown',
};

/**
 * A finding blocks only if it is a protected-path touch or a
 * high-severity base finding AND the policy for this author class
 * says block. Everything else is advice. Medium/low never block.
 */
export function dispositionFor(finding, authorClass, policy = DEFAULT_POLICY) {
  const candidate = Boolean(finding.protectedCategory) || finding.severity === 'high';
  if (!candidate) return 'advise';
  return policy[POLICY_KEY[authorClass] ?? 'unknown'] === 'block' ? 'block' : 'advise';
}

export function annotateResult(result, author, policy = DEFAULT_POLICY) {
  const findings = result.findings.map((f) => ({
    ...f,
    source: f.source ?? 'base',
    disposition: dispositionFor(f, author.authorClass, policy),
  }));
  const blocked = findings.filter((f) => f.disposition === 'block');
  return {
    ...result,
    findings,
    author,
    policy,
    disposition: blocked.length ? 'block' : 'advise',
    pathguard: {
      blocked: blocked.length,
      advised: findings.length - blocked.length,
      protectedTouches: findings.filter((f) => f.protectedCategory).length,
      baseHigh: findings.filter((f) => !f.protectedCategory && f.severity === 'high').length,
    },
  };
}

export function parseAgentsInput(text) {
  if (!text) return [];
  return String(text).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

/** Parse the agent-janitor-settings block from a ledger issue body. */
export function parseJanitorSettings(body) {
  const m = /<!--\s*agent-janitor-settings\s*(.*?)-->/s.exec(body ?? '');
  if (!m) return null;
  const raw = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) raw[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { agents: parseAgentsInput(raw.agents ?? '') };
}

/** Parse .pathguard.json (read from the base tree by the caller). */
export function parsePathguardConfig(text) {
  if (!text) return {};
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object') return {};
  return {
    agents: Array.isArray(raw.agents) ? raw.agents.filter((a) => typeof a === 'string') : undefined,
    policy: raw.policy && typeof raw.policy === 'object' ? raw.policy : undefined,
  };
}

/**
 * Agents-list precedence: explicit input → .pathguard.json (base tree)
 * → Janitor ledger settings → watch all Bot authors (degraded, safe).
 * An explicitly empty list in config means "no confirmed agents",
 * which is different from no list anywhere.
 */
export function resolveAgents({ explicit, configAgents, ledgerAgents } = {}) {
  if (explicit?.length) return { agents: explicit, source: 'input', watchAllBots: false };
  if (configAgents !== undefined) return { agents: configAgents, source: 'config', watchAllBots: false };
  if (ledgerAgents !== undefined && ledgerAgents !== null) {
    return { agents: ledgerAgents, source: 'ledger', watchAllBots: false };
  }
  return { agents: [], source: 'fallback-all-bots', watchAllBots: true };
}

async function githubJson(url, token, fetchImpl, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read the confirmed-agents list from the Agent Janitor ledger issue
 * with the workflow token (issues:read). Returns the agents array, or
 * null when no ledger issue exists (Janitor not installed yet, or the
 * first ledger has not been written).
 */
export async function fetchLedgerAgents({
  repo,
  token,
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
} = {}) {
  if (!repo) return null;
  const q = encodeURIComponent(`repo:${repo} is:issue in:title "${LEDGER_ISSUE_TITLE}"`);
  const data = await githubJson(`${apiBase}/search/issues?q=${q}&per_page=20`, token, fetchImpl);
  const issue = (data.items ?? []).find(
    (i) => i.title === LEDGER_ISSUE_TITLE && i.user?.login === LEDGER_BOT_LOGIN,
  );
  if (!issue) return null;
  const settings = parseJanitorSettings(issue.body);
  return settings ? settings.agents : [];
}

/** The structured record embedded in check output for Janitor. */
export function gateRecord(result, { agentsSource, timedOut = false } = {}) {
  return {
    version: 1,
    author: result.author?.login ?? null,
    authorClass: result.author?.authorClass ?? 'unknown',
    disposition: result.disposition,
    agentsSource: agentsSource ?? null,
    timedOut,
    findings: result.findings.map((f) => ({
      rule: f.rule,
      severity: f.severity,
      path: f.path,
      protectedCategory: f.protectedCategory ?? null,
      disposition: f.disposition,
    })),
  };
}

export function formatGateRecordBlock(record) {
  return `<!-- pathguard-gate-record\n${JSON.stringify(record)}\n-->`;
}

const CLASS_LABEL = {
  'confirmed-agent': 'confirmed agent',
  'other-bot': 'other bot',
  human: 'human',
  unknown: 'unknown author',
};

export function formatPathguardMarkdown(result, { agentsSource, timedOut = false } = {}) {
  const { author, pathguard } = result;
  const head =
    result.disposition === 'block'
      ? '### ⛔ PathGuard: blocked'
      : timedOut
        ? '### ⚠️ PathGuard: scan timed out (not blocking)'
        : result.findings.length
          ? '### ⚠️ PathGuard: advisory findings (not blocking)'
          : '### ✅ PathGuard: clean';
  const lines = [head, ''];
  lines.push(
    `Author: \`${author.login ?? 'unknown'}\` (${CLASS_LABEL[author.authorClass]}` +
      `${author.confirmedBy === 'fallback-all-bots' ? ', watched under the all-bots fallback — no agents list found' : ''})` +
      ` · agents list source: ${agentsSource ?? 'none'}` +
      ` · ${pathguard.blocked} blocking · ${pathguard.advised} advisory` +
      ` · ${pathguard.protectedTouches} protected-path touch(es)`,
    '',
  );
  if (timedOut) {
    lines.push(
      'The scan exceeded its time budget and was stopped. ' +
        (result.disposition === 'block'
          ? 'This author class blocks by policy, so the gate fails closed.'
          : 'This author class is advisory by policy, so the gate does not block.'),
      '',
    );
  }
  if (result.findings.length) {
    lines.push('| Disposition | Rule | Where | What |', '|---|---|---|---|');
    for (const f of result.findings.slice(0, 100)) {
      const what = String(f.message).replace(/\|/g, '\\|');
      lines.push(
        `| ${f.disposition === 'block' ? '⛔ block' : 'advise'} | \`${f.rule}\` | \`${f.path}:${f.line}\` | ${what} |`,
      );
    }
    if (result.findings.length > 100) {
      lines.push('', `…and ${result.findings.length - 100} more finding(s) in the structured record.`);
    }
    lines.push('');
  } else if (!timedOut) {
    lines.push('No protected-path touches and no test-gaming patterns in this change.', '');
  }
  lines.push(
    'A protected-path touch is a fact, not proof of tampering; PathGuard does not judge intent.',
    '',
    formatGateRecordBlock(gateRecord(result, { agentsSource, timedOut })),
    '',
  );
  return lines.join('\n');
}

/**
 * Post the PathGuard check run (checks:write) so the structured record
 * survives on the PR head commit for Janitor reconstruction.
 */
export async function postCheckRun({
  repo,
  token,
  headSha,
  conclusion,
  title,
  summary,
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
} = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetchImpl(`${apiBase}/repos/${repo}/check-runs`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        name: CHECK_NAME,
        head_sha: headSha,
        status: 'completed',
        conclusion,
        output: { title, summary: summary.slice(0, 65000) },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} posting check run`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}
