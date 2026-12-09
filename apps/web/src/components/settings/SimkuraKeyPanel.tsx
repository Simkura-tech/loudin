/**
 * SimkuraKeyPanel — one end-user account's Simkura API key.
 *
 * Simkura keys belong to end-user accounts (installers and the platform hold
 * none), so each customer needs its own. Door commands for the account's
 * devices are sent with it, which makes its access revocable on its own and
 * keeps a leaked key from reaching anyone else's doors. The key is verified
 * against Simkura before it is saved, stored encrypted, and never shown
 * again — only its last four characters.
 *
 * Used twice, with a different `api` and `mode`:
 *   - Settings → Device access: the customer manages its own key ('self')
 *   - Accounts → an end user: a platform admin assigns it ('admin')
 */

import { useCallback, useEffect, useState } from 'react';
import styled from '@emotion/styled';
import { IconKey, IconShieldCheck, IconAlertTriangle } from '@tabler/icons-react';
import type { SimkuraKeyApi, SimkuraKeyStatus } from '../../services/tenancy/simkuraKey';

const Section = styled.section`
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  border-radius: 10px;
  background: ${({ theme }) => theme.colors.background.primary};
  margin-bottom: 16px;
  overflow: hidden;
`;

const SectionHeader = styled.div`
  padding: 12px 16px;
  border-bottom: 1px solid ${({ theme }) => theme.colors.border.light};
  h2 {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: ${({ theme }) => theme.colors.text.tertiary};
    margin: 0;
  }
`;

const SectionBody = styled.div`
  padding: 14px 16px;
  font-size: 13px;
  line-height: 1.5;
`;

const StatusLine = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 14px;
  margin-bottom: 6px;
`;

const Muted = styled.div`
  color: ${({ theme }) => theme.colors.text.secondary};
  font-size: 12px;
`;

const Field = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 12px;
`;

const Label = styled.label`
  font-size: 12px;
  font-weight: 500;
  color: ${({ theme }) => theme.colors.text.secondary};
`;

const Input = styled.input`
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  font-size: 13px;
  font-family: inherit;

  &:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.brand.primary};
    box-shadow: 0 0 0 3px ${({ theme }) => theme.colors.brand.primary}26;
  }
`;

const Row = styled.div`
  display: flex;
  gap: 8px;
  margin-top: 4px;
`;

const PrimaryButton = styled.button`
  height: 34px;
  padding: 0 14px;
  border-radius: 8px;
  border: none;
  background: ${({ theme }) => theme.colors.brand.primary};
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  &:disabled { opacity: 0.6; cursor: not-allowed; }
`;

const SecondaryButton = styled.button<{ $danger?: boolean }>`
  height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid ${({ theme, $danger }) => ($danger ? '#fecaca' : theme.colors.border.light)};
  background: ${({ theme }) => theme.colors.background.primary};
  color: ${({ theme, $danger }) => ($danger ? '#b91c1c' : theme.colors.text.primary)};
  font-size: 13px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  &:disabled { opacity: 0.6; cursor: not-allowed; }
`;

const Banner = styled.div<{ $tone: 'error' | 'success' }>`
  padding: 8px 10px;
  border-radius: 7px;
  font-size: 12px;
  margin-bottom: 10px;
  background: ${({ $tone }) => ($tone === 'error' ? '#fef2f2' : '#dcfce7')};
  border: 1px solid ${({ $tone }) => ($tone === 'error' ? '#fecaca' : '#bbf7d0')};
  color: ${({ $tone }) => ($tone === 'error' ? '#991b1b' : '#166534')};
`;

function formatWhen(iso: string | null): string {
  if (!iso) return 'never';
  return new Date(iso).toLocaleString();
}

interface Props {
  api: SimkuraKeyApi;
  mode: 'self' | 'admin';
  /** Called after a key is saved or removed (e.g. to refresh a list). */
  onChange?: () => void;
}

export default function SimkuraKeyPanel({ api, mode, onChange }: Props) {
  const [status, setStatus] = useState<SimkuraKeyStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await api.get());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.save({
        api_key: apiKey.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
      });
      setStatus(next);
      setApiKey('');
      setLabel('');
      setEditing(false);
      setNotice(mode === 'admin'
        ? 'Key verified and saved. Door commands for this account now use it.'
        : 'Key verified and saved. Door commands for this workspace now use it.');
      onChange?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const revoke = async () => {
    if (!window.confirm('Remove this key? Door commands for this account will fall back to the platform key, or stop working if your platform requires a key per account.')) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await api.revoke());
      setNotice('Key removed.');
      onChange?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Remove failed');
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div style={{ color: '#94a3b8' }}>Loading…</div>;

  const showForm = editing || !status?.configured;

  return (
    <Section>
      <SectionHeader><h2>{mode === 'admin' ? 'Simkura API key (this account)' : 'Simkura API key'}</h2></SectionHeader>
      <SectionBody>
        {error && <Banner $tone="error">{error}</Banner>}
        {notice && <Banner $tone="success">{notice}</Banner>}

        {status?.configured && status.key ? (
          <StatusLine>
            <IconShieldCheck size={18} color="#16a34a" />
            <span>
              <strong>{status.key.label}</strong> · ends in …{status.key.last4}
            </span>
          </StatusLine>
        ) : (
          <StatusLine>
            {status?.required
              ? <IconAlertTriangle size={18} color="#d97706" />
              : <IconKey size={18} />}
            <span>
              {status?.required
                ? 'No key yet — door commands for this account are blocked until one is added.'
                : mode === 'admin'
                  ? 'No key yet — using the platform key. Assign this account its own so it can be revoked independently.'
                  : 'Using the platform key. Add your own so this workspace can be revoked independently.'}
            </span>
          </StatusLine>
        )}

        {status?.configured && status.key && (
          <Muted>Added {formatWhen(status.key.created_at)} · last used {formatWhen(status.key.last_used_at)}</Muted>
        )}

        {showForm ? (
          <div style={{ marginTop: 14 }}>
            <Field>
              <Label htmlFor="simkura-key">API key</Label>
              <Input
                id="simkura-key"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="sk_live_…"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
              <Muted>
                {mode === 'admin'
                  ? "Generate it on this end user's page in the Simkura dashboard (Generate API Key). "
                  : 'Issued by your installer or on the Simkura dashboard. '}
                It is checked with Simkura, stored encrypted, and never shown again.
              </Muted>
            </Field>
            <Field>
              <Label htmlFor="simkura-key-label">Label (optional)</Label>
              <Input
                id="simkura-key-label"
                maxLength={120}
                placeholder="Primary"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <Row>
              <PrimaryButton onClick={save} disabled={saving || apiKey.trim().length < 16}>
                {saving ? 'Verifying…' : status?.configured ? 'Replace key' : 'Save key'}
              </PrimaryButton>
              {editing && (
                <SecondaryButton onClick={() => { setEditing(false); setApiKey(''); setError(null); }} disabled={saving}>
                  Cancel
                </SecondaryButton>
              )}
            </Row>
          </div>
        ) : (
          <Row style={{ marginTop: 14 }}>
            <SecondaryButton onClick={() => { setEditing(true); setNotice(null); }} disabled={saving}>Replace key</SecondaryButton>
            <SecondaryButton $danger onClick={revoke} disabled={saving}>Remove key</SecondaryButton>
          </Row>
        )}
      </SectionBody>
    </Section>
  );
}
