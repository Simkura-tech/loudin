/**
 * App version + build identity, resolved once at startup.
 *
 *   version — from package.json. The API and web ship together and share the
 *     same number, so bump both on release (they're kept in sync by hand).
 *   gitSha  — the deployed commit, short form. The deploy scripts export
 *     GIT_SHA; failing that we ask git directly (the service runs inside the
 *     /opt/loudin checkout), and fall back to 'unknown' when neither is
 *     available (e.g. running from a tarball with no .git).
 */

const { execSync } = require('child_process');
const { version } = require('../package.json');

function resolveGitSha() {
  if (process.env.GIT_SHA) return process.env.GIT_SHA.trim();
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
  } catch {
    return 'unknown';
  }
}

const gitSha = resolveGitSha();

module.exports = { version, gitSha };
