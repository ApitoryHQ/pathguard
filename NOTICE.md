# Attribution

PathGuard's parity gate is built on **noskip** by DariusHQ
(https://github.com/DariusHQ/noskip), used under the MIT License.
The upstream `LICENSE` file is preserved verbatim in this directory,
including its copyright notice, as the license requires.

Upstream code: `src/` (except the PathGuard additions below) and `test/`
(except `test/pathguard.test.js`). The upstream README and buyer-facing
CLI/install branding are not shipped as PathGuard surfaces; the retained
upstream modules are the attributed parity-base implementation and its
tests.

Apitory additions (the unique layer): `src/rules/pathguard.js`,
`src/pathguard.js`, `src/pathguard-cli.js`, `test/pathguard.test.js`,
`action.yml`, this notice, and `README.md`. Small integration edits in
`src/scan.js` and `src/rules/index.js` wire author identity and the
protected-path rules into the upstream scan.
