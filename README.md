# PathGuard — agent guardrails for pull requests

Your AI coding agent can quietly rewrite the very files meant to constrain it — CI workflows, guardrail rules, CODEOWNERS.

PathGuard is a free GitHub Action that stops confirmed AI coding agents
from quietly changing the files that are supposed to constrain them:
CI/workflow configuration, agent instruction and guardrail files,
`CODEOWNERS`, test-harness infrastructure, and merge-gating lint/format
configuration. It also carries a standard set of test-gaming checks —
skipped, weakened, or deleted tests, hardcoded answers, and CI checks
switched off.

The policy is **author-aware**:

- **Confirmed agents are blocked** when they touch a protected path or
  trigger a high-severity test-gaming finding.
- **Humans are advised, never blocked by default.** The same change from
  a person produces a warning, not a failed gate.
- Other bots are also advisory by default.

That distinction matters. In our measured run over 900 recent pull
requests from three large repositories, PathGuard blocked **11 of 85**
confirmed-agent PRs and **0 of 786** human PRs at the default policy.

## Use it

Add PathGuard only to repositories where merge-blocking is wanted:

```yaml
name: PathGuard

on:
  pull_request:

permissions:
  contents: read
  issues: read    # read the Agent Janitor agents list, if present
  checks: write   # post the PathGuard check record

jobs:
  pathguard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: ApitoryHQ/pathguard@v1
```

No hosted service is involved. PathGuard runs in your own workflow, on
your repository's Actions minutes, like other free gates.

## Who counts as a confirmed agent?

PathGuard resolves the confirmed-agents list in this order:

1. The Action's `agents` input.
2. `.pathguard.json` in the repository, read from the **base tree** so a
   pull request cannot loosen the rules that judge it.
3. The confirmed-agents list in the Agent Janitor ledger issue, when
   Agent Janitor is installed.
4. If none of those exist, all Bot-type authors are watched and the
   check output says that this fallback is in use.

Example `.pathguard.json`:

```json
{
  "agents": ["my-coding-agent[bot]"],
  "policy": {
    "confirmedAgent": "block",
    "otherBot": "advise",
    "human": "advise"
  }
}
```

You can also pass agents directly:

```yaml
      - uses: ApitoryHQ/pathguard@v1
        with:
          agents: my-coding-agent[bot], another-agent[bot]
```

## What it protects

Protected-path touches include:

- `.github/workflows/`, `.github/actions/`, and other CI configuration
- `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/**`, `.claude/**`,
  `.cursor/rules/`, Copilot instruction files, and `CODEOWNERS`
- test-runner and coverage configuration
- merge-gating lint/format configuration and pre-commit configuration
- `.pathguard.json` and `.noskip.json`

Every changed path is checked, including binary files and both sides of
a rename.

## Honest limits

- A protected-path **touch is a fact, not proof of tampering**. An agent
  adding itself to `CODEOWNERS` for files it created can be routine;
  PathGuard makes a human look before merge.
- Agents working under a person's own GitHub account are invisible to
  author-based detection.
- The confirmed-agents list is only as good as the list your team
  maintains.
- PathGuard judges the pull-request diff and author identity. It does
  not prove that the remaining code or tests are correct.

## Pairing with Agent Janitor

PathGuard is the free companion gate to
[Agent Janitor](https://apitory.com/apps/agentjanitor), Apitory's paid
bot-and-agent activity ledger. Janitor inventories every bot author in
the repository and records what became of their pull requests over time;
PathGuard adds the merge-time block in repositories where that is wanted.

Janitor-only users do not need a workflow or config file. PathGuard can
read Janitor's confirmed-agents list from the ledger issue, so the list
is maintained in one place.

## Inputs and outputs

| Input | Default | Purpose |
| --- | --- | --- |
| `base` | PR base | Ref or SHA to compare against |
| `head` | PR head | Ref or SHA to scan |
| `agents` | empty | Confirmed agent logins, comma/space separated |
| `timeout-seconds` | `120` | Hard per-PR scan timeout |
| `format` | `github` | `github`, `markdown`, or `json` output |

Outputs: `disposition` (`block` or `advise`) and `verdict`
(`clean`, `suspicious`, or `busted`).

On timeout, author classes whose policy is `block` fail closed;
advisory classes do not block.

## Attribution and license

PathGuard's parity test-gaming gate is built on
[noskip](https://github.com/DariusHQ/noskip) by DariusHQ, used under the
MIT License. The upstream `LICENSE` is preserved verbatim in this
repository, and [`NOTICE.md`](NOTICE.md) identifies the upstream code and
Apitory's additions. PathGuard's protected-path rules, author-aware
policy, Agent Janitor integration, Action entrypoint, and this README are
Apitory additions.
