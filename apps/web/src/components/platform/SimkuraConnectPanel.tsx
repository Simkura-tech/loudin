/**
 * SimkuraConnectPanel — the "Connect to Simkura" button on the Simkura integration page.
 *
 * Starts the handshake, opens Simkura's approval page in a new tab, and polls this deployment's own API until the
 * approval lands (the server collects the credential; it never reaches the browser). Once connected it shows which
 * installer account this deployment is, and offers Verify and Disconnect.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import styled from '@emotion/styled';
import { IconAlertTriangle, IconCheck, IconExternalLink, IconPlugConnected } from '@tabler/icons-react';
import { simkuraConnectionApi, type ProvisionSummary, type SimkuraConnectionState } from '../../services/platform/simkuraConnection';

const Card = styled.div`
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  border-radius: 10px; background: ${({ theme }) => theme.colors.background.primary};
  padding: 18px 18px 20px; margin-bottom: 14px; max-width: 820px;
  h2 { font-size: 12px; font-weight: 600; letter-spacing: 0.03em; text-transform: uppercase;
       color: ${({ theme }) => theme.colors.text.tertiary}; margin: 0 0 8px; }
  p  { font-size: 13px; line-height: 1.55; margin: 0 0 12px; color: ${({ theme }) => theme.colors.text.secondary}; }
  code { font-size: 12px; }
`;
const Row = styled.div`display: flex; align-items: center; gap: 10px; flex-wrap: wrap;`;
const PrimaryButton = styled.button`
  display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px;
  border-radius: 8px; border: none; background: ${({ theme }) => theme.colors.brand.primary};
  color: #fff; font-size: 13px; font-weight: 600; font-family: inherit; cursor: pointer;
  &:disabled { opacity: 0.6; cursor: not-allowed; }
`;
const SecondaryButton = styled.button`
  display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 10px;
  border-radius: 7px; border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  color: ${({ theme }) => theme.colors.text.primary};
  font-size: 12px; font-weight: 500; font-family: inherit; cursor: pointer;
  &:hover { background: ${({ theme }) => theme.colors.background.secondary}; }
  &:disabled { opacity: 0.6; cursor: not-allowed; }
`;
const Banner = styled.div<{ $tone: 'ok' | 'warn' | 'info' }>`
  display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; margin: 0 0 12px;
  border-radius: 8px; font-size: 13px; line-height: 1.45;
  background: ${({ $tone }) => ($tone === 'ok' ? '#ecfdf5' : $tone === 'warn' ? '#fffbeb' : '#f1f5f9')};
  border: 1px solid ${({ $tone }) => ($tone === 'ok' ? '#a7f3d0' : $tone === 'warn' ? '#fde68a' : '#e2e8f0')};
  color: ${({ $tone }) => ($tone === 'ok' ? '#065f46' : $tone === 'warn' ? '#92400e' : '#334155')};
  svg { flex-shrink: 0; margin-top: 2px; }
`;
const Facts = styled.dl`
  display: grid; grid-template-columns: 130px 1fr; gap: 4px 12px; margin: 0 0 14px; font-size: 13px;
  dt { color: ${({ theme }) => theme.colors.text.tertiary}; }
  dd { margin: 0; color: ${({ theme }) => theme.colors.text.primary}; word-break: break-all; }
`;

const LOGIN_STATUS: Record<string, string> = {
  self: 'same email as your Loudin login',
  existing: 'already an admin of this installer account',
  invited: 'invitation emailed: set a password to sign in',
  not_added: 'not added to Simkura, so this email cannot sign in there yet',
};

function messageOf(e: unknown, fallback: string): string {
  const data = (e as { response?: { data?: { message?: string } } })?.response?.data;
  return data?.message || (e instanceof Error ? e.message : fallback);
}

export default function SimkuraConnectPanel() {
  const [state, setState] = useState<SimkuraConnectionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verifyText, setVerifyText] = useState<{ ok: boolean; text: string } | null>(null);
  const [provisioned, setProvisioned] = useState<ProvisionSummary | null>(null);
  const timer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      setState(await simkuraConnectionApi.get());
    } catch (e) {
      setError(messageOf(e, 'Could not load the Simkura connection'));
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // While an approval is pending, ask the server to check with Simkura every few seconds.
  const pending = state?.pending ?? null;
  useEffect(() => {
    if (!pending) return undefined;
    timer.current = window.setInterval(() => { void refresh(); }, Math.max(2, pending.interval) * 1000);
    return () => { if (timer.current) window.clearInterval(timer.current); };
  }, [pending, refresh]);

  const connect = async () => {
    setError(null); setVerifyText(null); setBusy(true);
    // Open the tab inside the click so the browser doesn't block it; point it at Simkura once we have the link.
    const tab = window.open('', '_blank');
    try {
      const next = await simkuraConnectionApi.start();
      setState(next);
      if (next.pending) {
        if (tab) tab.location.href = next.pending.connect_url;
      } else {
        tab?.close();
      }
    } catch (e) {
      tab?.close();
      setError(messageOf(e, 'Could not start the connection'));
    } finally { setBusy(false); }
  };

  const cancel = async () => {
    setError(null);
    try { setState(await simkuraConnectionApi.cancel()); } catch (e) { setError(messageOf(e, 'Could not cancel')); }
  };

  const verify = async () => {
    setError(null); setVerifyText(null); setBusy(true);
    try {
      const r = await simkuraConnectionApi.verify();
      setVerifyText({
        ok: r.ok,
        text: r.ok ? `Simkura accepts this connection (installer: ${r.installer?.name ?? r.installer?.id}).` : (r.error || 'Verification failed'),
      });
    } catch (e) {
      setError(messageOf(e, 'Could not verify'));
    } finally { setBusy(false); }
  };

  const provision = async () => {
    setError(null); setProvisioned(null); setBusy(true);
    try {
      const r = await simkuraConnectionApi.provision();
      setProvisioned(r);
      setState(r.state);
    } catch (e) {
      setError(messageOf(e, 'Could not set up end users on Simkura'));
    } finally { setBusy(false); }
  };

  const disconnect = async () => {
    if (!window.confirm('Disconnect this deployment from Simkura? Its installer credential is revoked.')) return;
    setError(null); setVerifyText(null); setBusy(true);
    try { setState(await simkuraConnectionApi.disconnect()); } catch (e) { setError(messageOf(e, 'Could not disconnect')); }
    finally { setBusy(false); }
  };

  if (!state) {
    return <Card><h2>Connect to Simkura</h2>{error ? <Banner $tone="warn"><IconAlertTriangle size={15} /><span>{error}</span></Banner> : <p>Loading…</p>}</Card>;
  }

  return (
    <Card>
      <h2>Connect to Simkura</h2>
      {error && <Banner $tone="warn" role="alert"><IconAlertTriangle size={15} /><span>{error}</span></Banner>}
      {state.message && <Banner $tone="warn" role="status"><IconAlertTriangle size={15} /><span>{state.message}</span></Banner>}

      {state.connected ? (
        <>
          <Banner $tone="ok" role="status">
            <IconCheck size={15} />
            <span>Connected to Simkura as the installer <strong>{state.installer?.name ?? state.installer?.id}</strong>.</span>
          </Banner>
          <Facts>
            <dt>Instance</dt><dd>{state.instance_url}</dd>
            <dt>Credential</dt><dd>…{state.last4}</dd>
            <dt>Connected</dt><dd>{state.connected_at ? new Date(state.connected_at).toLocaleString() : '—'}</dd>
            {state.login && (
              <>
                <dt>Simkura sign-in</dt>
                <dd>
                  {state.login.email}{state.login.status ? ` (${LOGIN_STATUS[state.login.status] ?? state.login.status})` : ''}
                  {state.login.dashboard_url && state.login.status !== 'not_added' && (
                    <>{' '}<a href={state.login.dashboard_url} target="_blank" rel="noreferrer">Open Simkura <IconExternalLink size={11} /></a></>
                  )}
                </dd>
              </>
            )}
          </Facts>
          {verifyText && (
            <Banner $tone={verifyText.ok ? 'ok' : 'warn'} role="status">
              {verifyText.ok ? <IconCheck size={15} /> : <IconAlertTriangle size={15} />}<span>{verifyText.text}</span>
            </Banner>
          )}
          <p>
            New end-user companies are set up on Simkura automatically: an account under this installer, its own API key
            {state.provisioning?.webhook_url ? ', and a webhook to ' : ''}
            {state.provisioning?.webhook_url ? <code>{state.provisioning.webhook_url}</code> : ' (no webhook: set a Webhook public URL below to add one)'}.
          </p>
          {(state.provisioning?.pending ?? 0) > 0 && (
            <Banner $tone="info" role="status">
              <IconPlugConnected size={15} />
              <span>
                {state.provisioning!.pending} end-user {state.provisioning!.pending === 1 ? 'company is' : 'companies are'} not
                fully set up on Simkura yet.{' '}
                <SecondaryButton type="button" onClick={provision} disabled={busy}>Set up now</SecondaryButton>
              </span>
            </Banner>
          )}
          {provisioned && (
            <Banner $tone={provisioned.failed.length ? 'warn' : 'ok'} role="status">
              {provisioned.failed.length ? <IconAlertTriangle size={15} /> : <IconCheck size={15} />}
              <span>
                Set up {provisioned.ok} of {provisioned.total}.
                {provisioned.failed.map((f) => <div key={f.company_id}>Company {f.company_id}: {f.error}</div>)}
                {provisioned.warnings.map((w) => <div key={w.company_id}>Company {w.company_id}: {w.warning}</div>)}
              </span>
            </Banner>
          )}
          <Row>
            <SecondaryButton type="button" onClick={verify} disabled={busy}><IconPlugConnected size={14} /> Verify</SecondaryButton>
            <SecondaryButton type="button" onClick={disconnect} disabled={busy}>Disconnect</SecondaryButton>
          </Row>
        </>
      ) : pending ? (
        <>
          <Banner $tone="info" role="status">
            <IconPlugConnected size={15} />
            <span>
              Waiting for approval in Simkura. Sign in to your installer account (or create one) in the tab that opened
              and click Approve. This page finishes on its own.
              {pending.admin_email && <> Use <strong>{pending.admin_email}</strong> there and it's the same login in both.</>}
            </span>
          </Banner>
          <Row>
            <SecondaryButton type="button" onClick={() => window.open(pending.connect_url, '_blank')}>
              <IconExternalLink size={13} /> Open approval page again
            </SecondaryButton>
            <SecondaryButton type="button" onClick={cancel}>Cancel</SecondaryButton>
          </Row>
        </>
      ) : (
        <>
          <p>
            Make this deployment an installer account on <code>{state.instance_url}</code>. You approve it once in
            Simkura; Loudin then holds a credential it can use to create end-user accounts and their API keys there.
            Nothing is shared with Simkura until you approve. You will be asked to add a payment card there (entered on
            Simkura's own page, not here); the devices you set up are billed to that account.
          </p>
          <PrimaryButton type="button" onClick={connect} disabled={busy}>
            <IconPlugConnected size={15} /> {busy ? 'Starting…' : 'Connect to Simkura'}
          </PrimaryButton>
        </>
      )}
    </Card>
  );
}
