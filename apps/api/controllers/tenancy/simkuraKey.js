/**
 * Simkura API key per end-user account.
 *
 * Under Simkura's account tree, API keys belong only to end-user accounts —
 * installers and the platform hold none — so every customer needs its own.
 * Two entry points share one implementation:
 *
 *   Workspace (the signed-in end-user company; admins, and installers in a
 *   service session):
 *     GET | PUT | DELETE  /api/workspace/simkura-key
 *
 *   Accounts (platform admin, any end user):
 *     GET | PUT | DELETE  /api/companies/:id/simkura-key
 *
 *   PUT  { api_key, label? } — verified against Simkura, stored encrypted,
 *                              replaces any previous key
 *
 * The plaintext key is accepted on PUT and never returned; the audit log
 * records who set or revoked a key and its last four characters.
 */

const keys = require('../../services/tenancy/simkuraKeys');
const { config } = require('../../hardware/simkura');
const { recordAudit } = require('../../services/platform/audit');
const db = require('../../database/db');

const MAX_LABEL = 120;

function status(key) {
  const required = config.requireCompanyKeys;
  return {
    configured: !!key,
    key,
    // What happens to this company's doors with no key of its own.
    fallback: required ? 'none' : 'platform',
    required,
  };
}

/**
 * Handlers for a given way of finding the target company. `resolve(req)`
 * resolves { companyId } or { error: { status, message } }.
 */
function handlers(resolve) {
  async function target(req, res) {
    const r = await resolve(req);
    if (r.error) {
      res.status(r.error.status).json({
        error: r.error.status === 404 ? 'Not Found' : 'Bad Request',
        message: r.error.message,
      });
      return null;
    }
    return r.companyId;
  }

  async function get(req, res, next) {
    try {
      const companyId = await target(req, res);
      if (companyId == null) return;
      return res.json(status(await keys.getActive(companyId)));
    } catch (err) { return next(err); }
  }

  async function put(req, res, next) {
    try {
      const companyId = await target(req, res);
      if (companyId == null) return;

      const apiKey = req.body?.api_key;
      const label  = typeof req.body?.label === 'string' && req.body.label.trim()
        ? req.body.label.trim() : 'Primary';
      if (label.length > MAX_LABEL) {
        return res.status(400).json({ error: 'Bad Request', message: `label must be ${MAX_LABEL} characters or fewer` });
      }
      if (typeof apiKey !== 'string' || !keys._internal.KEY_PATTERN.test(apiKey.trim())) {
        return res.status(400).json({ error: 'Bad Request', message: 'That does not look like a Simkura API key.' });
      }

      // Prove the key works before replacing the one that does.
      const probe = await keys.verify(apiKey.trim());
      if (!probe.ok) {
        const rejected = probe.status === 401 || probe.status === 403;
        return res.status(400).json({
          error: 'Bad Request',
          message: rejected
            ? 'Simkura rejected this key. Check it was issued for this instance and has device read access.'
            : `Could not verify the key with Simkura (${probe.error || 'no response'}). Try again shortly.`,
        });
      }

      const saved = await keys.setKey(companyId, { label, apiKey, userId: req.user.user_id });
      recordAudit(req, 'simkura_key.set', {
        target_type: 'company',
        target_id:   companyId,
        metadata:    { label, last4: saved.last4 },
      });
      return res.json(status(saved));
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: 'Bad Request', message: err.message });
      return next(err);
    }
  }

  async function remove(req, res, next) {
    try {
      const companyId = await target(req, res);
      if (companyId == null) return;
      const existed = await keys.revoke(companyId);
      if (existed) {
        recordAudit(req, 'simkura_key.revoke', { target_type: 'company', target_id: companyId });
      }
      return res.json(status(null));
    } catch (err) { return next(err); }
  }

  return { get, put, remove };
}

const NOT_END_USER = { status: 400, message: 'Only end-user accounts hold a Simkura key.' };

// The signed-in company (workspace routes).
const workspace = handlers(async (req) => (
  req.user.company_type === 'end_user'
    ? { companyId: req.user.company_id }
    : { error: NOT_END_USER }
));

// Any end user, by id (platform-admin routes).
const admin = handlers(async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return { error: { status: 404, message: 'Company not found' } };
  const { rows } = await db.query(
    `SELECT company_type FROM companies WHERE id = $1 AND deleted_at IS NULL`, [id]
  );
  if (!rows[0]) return { error: { status: 404, message: 'Company not found' } };
  if (rows[0].company_type !== 'end_user') return { error: NOT_END_USER };
  return { companyId: id };
});

module.exports = { ...workspace, admin };
