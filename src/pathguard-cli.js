#!/usr/bin/env node
// PathGuard Action entrypoint (Apitory addition, not upstream noskip).
//
// The parent resolves author identity + the confirmed-agents list
// (explicit input → .pathguard.json from the base tree → Agent Janitor
// ledger settings via the workflow token → all-Bot fallback), then runs
// the scan in a child process under a hard per-PR timeout. A timeout
// fails closed for author classes whose policy is block, and stays
// advisory otherwise. The structured gate record is posted as a
// check run (checks:write) for Janitor reconstruction.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readBlobs, repoRoot } from './git.js';
import {
  annotateResult,
  classifyAuthor,
  fetchLedgerAgents,
  formatPathguardMarkdown,
  normalizePolicy,
  parseAgentsInput,
  parsePathguardConfig,
  postCheckRun,
  resolveAgents,
} from './pathguard.js';
import { resolveRange, scan } from './scan.js';

const TAKES_VALUE = new Set([
  '--base', '--head', '--author', '--author-type', '--agents',
  '--format', '--timeout-seconds',
]);

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--worker') opts.worker = true;
    else if (a === '--no-check-post') opts.noCheckPost = true;
    else if (TAKES_VALUE.has(a)) opts[a.slice(2)] = argv[++i];
    else if (a.startsWith('--') && a.includes('=')) {
      const [k, ...v] = a.split('=');
      if (!TAKES_VALUE.has(k)) throw new Error(`unknown option ${k}`);
      opts[k.slice(2)] = v.join('=');
    } else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

function eventPayload() {
  try {
    if (process.env.GITHUB_EVENT_PATH) {
      return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    }
  } catch { /* identity falls back to inputs/env */ }
  return {};
}

function runWorker() {
  const resolved = JSON.parse(process.env.PATHGUARD_RESOLVED);
  let result;
  try {
    result = scan(resolved.root, {
      mergeBaseRef: resolved.base,
      head: resolved.head,
      author: resolved.author,
    });
  } catch {
    // Shallow/blobless checkouts may lack the history merge-base
    // needs; the base SHA itself is the old side then.
    result = scan(resolved.root, {
      base: resolved.base,
      head: resolved.head,
      author: resolved.author,
    });
  }
  const annotated = annotateResult(result, resolved.author, resolved.policy);
  process.stdout.write(JSON.stringify({
    verdict: annotated.verdict,
    counts: annotated.counts,
    filesScanned: annotated.filesScanned,
    findings: annotated.findings,
    errors: annotated.errors,
    author: annotated.author,
    policy: annotated.policy,
    disposition: annotated.disposition,
    pathguard: annotated.pathguard,
  }));
  return 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.worker) return runWorker();

  const event = eventPayload();
  const pr = event.pull_request ?? {};
  const root = repoRoot(process.cwd()) ?? process.cwd();
  const base = opts.base || process.env.PATHGUARD_BASE_SHA || pr.base?.sha ||
    (pr.base?.ref ? `origin/${pr.base.ref}` : 'HEAD~1');
  const head = opts.head || process.env.PATHGUARD_HEAD_SHA || pr.head?.sha || 'HEAD';
  const headSha = pr.head?.sha || process.env.PATHGUARD_HEAD_SHA || null;
  const login = opts.author || process.env.PATHGUARD_AUTHOR || pr.user?.login || null;
  const type = opts['author-type'] || process.env.PATHGUARD_AUTHOR_TYPE || pr.user?.type || null;
  const repo = process.env.GITHUB_REPOSITORY || null;
  const token = process.env.GITHUB_TOKEN || process.env.PATHGUARD_TOKEN || null;
  const timeoutSeconds = Number(opts['timeout-seconds'] || process.env.PATHGUARD_TIMEOUT_SECONDS || 120);

  // .pathguard.json comes from the base tree: a PR cannot loosen the
  // rules that judge it (same stance as the base .noskip.json).
  let config = {};
  try {
    let range;
    try {
      range = resolveRange(root, { mergeBaseRef: base, head });
    } catch {
      range = resolveRange(root, { base, head });
    }
    const text = readBlobs(root, [`${range.oldTree}:.pathguard.json`])
      .get(`${range.oldTree}:.pathguard.json`);
    config = parsePathguardConfig(text);
  } catch (err) {
    console.error(`pathguard: config not loaded (${err.message})`);
  }

  const explicit = parseAgentsInput(opts.agents || process.env.PATHGUARD_AGENTS || '');
  let ledgerAgents;
  if (!explicit.length && config.agents === undefined && repo) {
    try {
      ledgerAgents = await fetchLedgerAgents({ repo, token });
    } catch (err) {
      console.error(`pathguard: ledger settings not read (${err.message}); using fallback`);
      ledgerAgents = null;
    }
  }
  const resolvedAgents = resolveAgents({
    explicit,
    configAgents: config.agents,
    ledgerAgents,
  });
  const policy = normalizePolicy({
    ...(config.policy ?? {}),
    ...(process.env.PATHGUARD_POLICY_CONFIRMED_AGENT
      ? { confirmedAgent: process.env.PATHGUARD_POLICY_CONFIRMED_AGENT } : {}),
    ...(process.env.PATHGUARD_POLICY_OTHER_BOT
      ? { otherBot: process.env.PATHGUARD_POLICY_OTHER_BOT } : {}),
    ...(process.env.PATHGUARD_POLICY_HUMAN
      ? { human: process.env.PATHGUARD_POLICY_HUMAN } : {}),
  });
  const author = classifyAuthor({
    login,
    type,
    agents: resolvedAgents.agents,
    watchAllBots: resolvedAgents.watchAllBots,
  });

  const resolved = {
    root, base, head, author, policy,
    agents: resolvedAgents.agents,
    agentsSource: resolvedAgents.source,
  };

  const { result, timedOut, error } = await scanWithTimeout(resolved, timeoutSeconds);
  if (error) {
    console.error(`pathguard: scan failed: ${error}`);
    return 2;
  }

  const markdown = formatPathguardMarkdown(result, {
    agentsSource: resolvedAgents.source,
    timedOut,
  });
  const format = opts.format || process.env.PATHGUARD_FORMAT || 'github';
  if (format === 'json') {
    process.stdout.write(JSON.stringify({ ...result, agentsSource: resolvedAgents.source, timedOut }, null, 2) + '\n');
  } else {
    if (format === 'github') {
      for (const f of result.findings) {
        const level = f.disposition === 'block' ? 'error' : 'warning';
        console.log(`::${level} file=${f.path},line=${f.line},title=pathguard/${f.rule}::${f.message}`);
      }
    }
    process.stdout.write(markdown + '\n');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n'); } catch { /* best-effort */ }
  }
  if (process.env.GITHUB_OUTPUT) {
    try {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `disposition=${result.disposition}\nverdict=${result.verdict}\n`,
      );
    } catch { /* best-effort */ }
  }

  if (!opts.noCheckPost && repo && token && headSha) {
    try {
      await postCheckRun({
        repo,
        token,
        headSha,
        conclusion: result.disposition === 'block' ? 'failure' : 'success',
        title: result.disposition === 'block'
          ? 'PathGuard blocked this change'
          : result.findings.length
            ? 'PathGuard advisory findings'
            : 'PathGuard clean',
        summary: markdown,
      });
    } catch (err) {
      console.error(`pathguard: check record not posted (${err.message})`);
    }
  }

  return result.disposition === 'block' ? 1 : 0;
}

function scanWithTimeout(resolved, timeoutSeconds) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), '--worker'],
      {
        env: { ...process.env, PATHGUARD_RESOLVED: JSON.stringify(resolved) },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.max(1, timeoutSeconds) * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ error: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        const blocks = resolved.policy[
          { 'confirmed-agent': 'confirmedAgent', 'other-bot': 'otherBot', human: 'human', unknown: 'unknown' }[resolved.author.authorClass]
        ] === 'block';
        resolve({
          timedOut: true,
          result: {
            verdict: 'unknown',
            counts: { high: 0, medium: 0, low: 0 },
            filesScanned: 0,
            findings: [],
            errors: [{ rule: 'timeout', message: `scan exceeded ${timeoutSeconds}s` }],
            author: resolved.author,
            policy: resolved.policy,
            disposition: blocks ? 'block' : 'advise',
            pathguard: { blocked: 0, advised: 0, protectedTouches: 0, baseHigh: 0 },
          },
        });
        return;
      }
      if (code !== 0) {
        resolve({ error: err.trim().slice(-500) || `worker exit ${code}` });
        return;
      }
      try {
        resolve({ timedOut: false, result: JSON.parse(out) });
      } catch (e) {
        resolve({ error: `worker output unparseable: ${e.message}` });
      }
    });
  });
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    console.error(`pathguard: ${err.message}`);
    process.exitCode = 2;
  },
);
