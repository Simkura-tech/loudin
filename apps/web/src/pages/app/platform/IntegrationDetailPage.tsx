/**
 * IntegrationDetailPage — add / update one integration's credentials.
 *
 * Loads a single integration (GET /api/platform/integrations/:name) and
 * renders its descriptor-defined fields for editing. Fully generic — the
 * label, description, fields, help text, and connection test all come from
 * the server descriptor; the one exception is the Simkura "Connect" panel above the fields.
 *
 * Values saved here are platform_config overrides; the API server's env vars
 * remain the fallback, and clearing a field reverts to them. Secrets are
 * write-only — the API returns a masked hint, never the stored value.
 *
 * Platform-admin only. Reached from IntegrationsPage.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import styled from '@emotion/styled';
import {
  IconAlertTriangle, IconArrowLeft, IconCheck, IconEraser, IconExternalLink,
  IconPlugConnected, IconRefresh,
} from '@tabler/icons-react';
import {
  integrationsApi,
  type IntegrationField,
  type IntegrationInfo,
  type ProbeResult,
  type TestResponse,
} from '../../../services/platform/integrations';
import SimkuraConnectPanel from '../../../components/platform/SimkuraConnectPanel';

// ── styles ───────────────────────────────────────────────────────────────────
const Page = styled.div`padding: 4px 0 32px; max-width: 820px;`;
const BackLink = styled(Link)`
  display: inline-flex; align-items: center; gap: 5px; font-size: 13px;
  color: ${({ theme }) => theme.colors.text.tertiary}; text-decoration: none; margin-bottom: 12px;
  &:hover { color: ${({ theme }) => theme.colors.text.primary}; }
`;
const HeaderRow = styled.div`
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  margin-bottom: 8px;
  .title-wrap { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  h1 { font-size: 20px; font-weight: 650; margin: 0; color: ${({ theme }) => theme.colors.text.primary}; }
`;
const Pill = styled.span<{ $s: 'ok' | 'off' }>`
  padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
  background: ${({ $s }) => ($s === 'ok' ? '#dcfce7' : '#f1f5f9')};
  color:      ${({ $s }) => ($s === 'ok' ? '#166534' : '#475569')};
`;
const Note = styled.p`
  font-size: 13px; color: ${({ theme }) => theme.colors.text.tertiary};
  line-height: 1.5; margin: 4px 0 20px; max-width: 640px;
`;
const DocsLink = styled.a`
  display: inline-flex; align-items: center; gap: 3px;
  color: ${({ theme }) => theme.colors.brand.primary}; text-decoration: none; font-weight: 500;
  &:hover { text-decoration: underline; }
`;
const PrimaryButton = styled.button`
  display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px;
  border-radius: 8px; border: none; background: ${({ theme }) => theme.colors.brand.primary};
  color: #fff; font-size: 13px; font-weight: 600; font-family: inherit; cursor: pointer;
  &:hover { background: ${({ theme }) => theme.colors.brand.primaryHover ?? theme.colors.brand.primary}; }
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
const Card = styled.div`
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  border-radius: 10px; background: ${({ theme }) => theme.colors.background.primary};
  padding: 18px 18px 20px;
`;
const FieldGrid = styled.div`
  display: grid; grid-template-columns: 240px 1fr auto; gap: 12px 14px; align-items: start;
  @media (max-width: 720px) { grid-template-columns: 1fr; }
`;
const FieldMeta = styled.div`
  display: flex; flex-direction: column; gap: 3px; padding-top: 7px;
  .label { font-size: 13px; font-weight: 500; color: ${({ theme }) => theme.colors.text.primary}; }
  .help { font-size: 11px; color: ${({ theme }) => theme.colors.text.tertiary}; line-height: 1.4; }
  .current {
    font-size: 11px; color: ${({ theme }) => theme.colors.text.tertiary};
    display: inline-flex; align-items: center; gap: 6px; margin-top: 1px;
  }
`;
const SourceTag = styled.span<{ $source: 'db' | 'env' | null }>`
  display: inline-block; padding: 1px 6px; border-radius: 5px; font-size: 10px; font-weight: 600;
  text-transform: uppercase; letter-spacing: 0.04em;
  background: ${({ theme, $source }) =>
    $source === 'db' ? `${theme.colors.brand.primary}14` : theme.colors.background.secondary};
  color: ${({ theme, $source }) =>
    $source === 'db' ? theme.colors.brand.primary : theme.colors.text.tertiary};
`;
const Input = styled.input`
  height: 34px; padding: 0 10px; border-radius: 8px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  color: ${({ theme }) => theme.colors.text.primary};
  font-size: 13px; font-family: inherit; width: 100%;
  &:focus { outline: none; border-color: ${({ theme }) => theme.colors.brand.primary}; }
`;
const Select = styled.select`
  height: 34px; padding: 0 10px; border-radius: 8px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  color: ${({ theme }) => theme.colors.text.primary};
  font-size: 13px; font-family: inherit; width: 100%;
  &:focus { outline: none; border-color: ${({ theme }) => theme.colors.brand.primary}; }
`;
const NoteBanner = styled.div<{ $tone: 'ok' | 'warn' }>`
  display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; margin-bottom: 10px;
  border-radius: 8px; font-size: 13px; line-height: 1.45; max-width: 760px;
  background: ${({ $tone }) => ($tone === 'ok' ? '#ecfdf5' : '#fffbeb')};
  border: 1px solid ${({ $tone }) => ($tone === 'ok' ? '#a7f3d0' : '#fde68a')};
  color: ${({ $tone }) => ($tone === 'ok' ? '#065f46' : '#92400e')};
  svg { flex-shrink: 0; margin-top: 2px; }
`;
const Explainer = styled.div`
  margin-top: 18px; max-width: 760px;
  display: grid; gap: 12px;
  h2 { font-size: 12px; font-weight: 600; letter-spacing: 0.03em; text-transform: uppercase;
       color: ${({ theme }) => theme.colors.text.tertiary}; margin: 0 0 6px; }
  p  { font-size: 13px; line-height: 1.55; margin: 0; color: ${({ theme }) => theme.colors.text.secondary}; }
  ul { margin: 8px 0 0; padding-left: 18px; font-size: 13px; line-height: 1.55;
       color: ${({ theme }) => theme.colors.text.secondary}; }
  li { margin-bottom: 3px; }
`;
const AdvancedBox = styled.details`
  margin-top: 14px; max-width: 820px;
  summary {
    cursor: pointer; font-size: 13px; font-weight: 500; padding: 6px 0;
    color: ${({ theme }) => theme.colors.text.secondary};
  }
  summary:hover { color: ${({ theme }) => theme.colors.text.primary}; }
  .body { margin-top: 8px; }
`;
/** Simkura keeps its manual settings out of the way; other integrations show them directly. */
function AdvancedWrap({ on, test, notes, children }: {
  on: boolean; test: ReactNode; notes: ReactNode; children: ReactNode;
}) {
  if (!on) return <>{children}</>;
  return (
    <AdvancedBox>
      <summary>Advanced settings</summary>
      <div className="body">
        <div style={{ marginBottom: 10 }}>{test}</div>
        {notes}
        {children}
      </div>
    </AdvancedBox>
  );
}
const FooterRow = styled.div`display: flex; align-items: center; gap: 10px; margin-top: 18px;`;
const SavedFlash = styled.span`
  display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: #166534; font-weight: 500;
`;
const ResultBanner = styled.div<{ $ok: boolean }>`
  display: flex; align-items: center; gap: 6px; padding: 10px 12px; margin-bottom: 14px;
  border-radius: 8px; font-size: 13px;
  background: ${({ $ok }) => ($ok ? '#ecfdf5' : '#fef2f2')};
  border: 1px solid ${({ $ok }) => ($ok ? '#a7f3d0' : '#fecaca')};
  color: ${({ $ok }) => ($ok ? '#065f46' : '#991b1b')};
`;
const ErrorBanner = styled.div`
  display: flex; align-items: center; gap: 8px; font-size: 13px; color: #991b1b;
  background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 10px 12px; margin-bottom: 14px;
`;

// ── helpers ──────────────────────────────────────────────────────────────────
function currentDisplay(f: IntegrationField): string {
  if (!f.set) return 'not set';
  if (f.secret) return f.hint ?? 'set';
  return f.value ?? '';
}
function describeProbe(r: ProbeResult): string {
  if (r.ok) {
    const bits = ['Connected'];
    if (r.latency_ms != null) bits.push(`in ${r.latency_ms}ms`);
    return bits.join(' ');
  }
  return r.reason === 'not_configured' || r.error === 'not_configured' ? 'Not configured'
    : r.reason === 'bad_credentials' ? `Credentials rejected${r.status != null ? ` (HTTP ${r.status})` : ''}`
    : r.error || r.reason || 'Connection failed';
}
/** What a field is (or is about to be): the draft, else the saved value, else a select's first option. */
function effectiveValue(info: IntegrationInfo, draft: Record<string, string>, field: string): string {
  const f = info.fields[field];
  return draft[field] || f?.value || f?.options?.[0]?.value || '';
}
function statusExtras(status: IntegrationInfo['status']): string[] {
  return Object.entries(status)
    .filter(([k, v]) => k !== 'configured' && k !== 'error' && typeof v === 'string' && v !== '')
    .map(([, v]) => v as string);
}

// ── field ────────────────────────────────────────────────────────────────────
interface FieldRowProps {
  f: IntegrationField;
  draftValue: string;
  onChange: (v: string) => void;
  onClear: () => void;
  busy: boolean;
}
function FieldRow({ f, draftValue, onChange, onClear, busy }: FieldRowProps) {
  return (
    <>
      <FieldMeta>
        <span className="label">{f.label}</span>
        {f.help && <span className="help">{f.help}</span>}
        <span className="current">
          {currentDisplay(f)}
          {f.set && <SourceTag $source={f.source}>{f.source === 'db' ? 'override' : 'env'}</SourceTag>}
        </span>
      </FieldMeta>
      {f.options ? (
        <Select
          value={draftValue || f.value || f.options[0].value}
          onChange={(e) => onChange(e.target.value)}
        >
          {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      ) : (
        <Input
          type={f.secret ? 'password' : 'text'}
          autoComplete="off"
          placeholder={f.placeholder ?? (f.secret ? 'Enter new value to replace' : 'Enter new value to override')}
          value={draftValue}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      <div style={{ paddingTop: 2 }}>
        {f.source === 'db' && (
          <SecondaryButton
            type="button"
            title="Remove the override and fall back to the server environment variable"
            onClick={onClear}
            disabled={busy}
          >
            <IconEraser size={13} /> Clear override
          </SecondaryButton>
        )}
      </div>
    </>
  );
}

// ── page ─────────────────────────────────────────────────────────────────────
export default function IntegrationDetailPage() {
  const { name = '' } = useParams();
  const [info, setInfo] = useState<IntegrationInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestResponse | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const r = await integrationsApi.get(name);
      setInfo(r.integration);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load this integration');
    } finally {
      setLoading(false);
    }
  }, [name]);

  useEffect(() => { void load(); }, [load]);

  const dirty = Object.keys(draft).length > 0;
  const setField = (field: string, value: string) => setDraft((d) => ({ ...d, [field]: value }));

  const reload = async () => { await load(); };

  const clearOverride = async (field: string) => {
    setError(null); setSaving(true);
    try {
      await integrationsApi.update(name, { [field]: '' });
      setDraft((d) => { const n = { ...d }; delete n[field]; return n; });
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not clear the override');
    } finally { setSaving(false); }
  };

  const save = async () => {
    setError(null); setSaving(true);
    try {
      await integrationsApi.update(name, draft);
      setDraft({}); setSavedAt(Date.now()); setTestResult(null);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed');
    } finally { setSaving(false); }
  };

  const runTest = async () => {
    setError(null); setTesting(true); setTestResult(null);
    try {
      setTestResult(await integrationsApi.test(name));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Test failed');
    } finally { setTesting(false); }
  };

  const isSimkura = info?.name === 'simkura';
  const testButton = (
    <SecondaryButton type="button" onClick={runTest} disabled={testing || saving}>
      <IconPlugConnected size={14} /> {testing ? 'Testing…' : 'Test connection'}
    </SecondaryButton>
  );
  const notes = (info?.status.notes ?? []).map((n, i) => (
    <NoteBanner key={i} $tone={n.tone} role={n.tone === 'warn' ? 'alert' : 'status'}>
      {n.tone === 'ok' ? <IconCheck size={15} /> : <IconAlertTriangle size={15} />}
      <span>{n.text}</span>
    </NoteBanner>
  ));

  return (
    <Page>
      <BackLink to="/app/platform/integrations"><IconArrowLeft size={15} /> Integrations</BackLink>

      {loading && <Note>Loading…</Note>}

      {!loading && loadError && (
        <ErrorBanner role="alert">
          <IconAlertTriangle size={15} /> {loadError}
          <SecondaryButton type="button" onClick={() => { setLoading(true); void load(); }}>
            <IconRefresh size={13} /> Retry
          </SecondaryButton>
        </ErrorBanner>
      )}

      {!loading && info && (
        <>
          <HeaderRow>
            <div className="title-wrap">
              <h1>{info.label}</h1>
              {!isSimkura && (info.status.configured ? <Pill $s="ok">configured</Pill> : <Pill $s="off">not configured</Pill>)}
              {!isSimkura && statusExtras(info.status).map((x) => <Pill key={x} $s="ok">{x}</Pill>)}
            </div>
            {!isSimkura && testButton}
          </HeaderRow>

          {!isSimkura && notes}
          {(info.description || info.docs_url) && (
            <Note>
              {info.description}
              {info.docs_url && (
                <> {' '}
                  <DocsLink href={info.docs_url} target="_blank" rel="noreferrer">
                    Docs <IconExternalLink size={11} />
                  </DocsLink>
                </>
              )}
            </Note>
          )}

          {/* Integrations with a connect flow of their own (not just fields) render it above the fields. */}
          {isSimkura && <SimkuraConnectPanel />}

          <AdvancedWrap on={isSimkura} test={testButton} notes={notes}>
          <Card>
            {error && <ErrorBanner role="alert"><IconAlertTriangle size={14} /> {error}</ErrorBanner>}
            {testResult && (
              <ResultBanner $ok={testResult.api.ok}>
                {testResult.api.ok ? <IconCheck size={14} /> : <IconAlertTriangle size={14} />}
                {describeProbe(testResult.api)}
              </ResultBanner>
            )}
            {testResult?.api.feed && (
              <ResultBanner $ok={testResult.api.feed.ok}>
                {testResult.api.feed.ok ? <IconCheck size={14} /> : <IconAlertTriangle size={14} />}
                {testResult.api.feed.ok
                  ? 'Event feed reachable'
                  : `Event feed unavailable${testResult.api.feed.status != null ? ` (HTTP ${testResult.api.feed.status})` : ''}${testResult.api.feed.error ? ` — ${testResult.api.feed.error}` : ''}`}
              </ResultBanner>
            )}

            <FieldGrid>
              {Object.entries(info.fields)
                .filter(([, f]) => !f.visible_when
                  || effectiveValue(info, draft, f.visible_when.field) === f.visible_when.equals)
                .map(([field, f]) => (
                <FieldRow
                  key={field}
                  f={f}
                  draftValue={draft[field] ?? ''}
                  onChange={(v) => setField(field, v)}
                  onClear={() => clearOverride(field)}
                  busy={saving}
                />
              ))}
            </FieldGrid>

            <FooterRow>
              <PrimaryButton type="button" onClick={save} disabled={!dirty || saving}>
                {saving ? 'Saving…' : 'Save changes'}
              </PrimaryButton>
              {savedAt != null && !dirty && (
                <SavedFlash><IconCheck size={13} /> Saved — takes effect immediately</SavedFlash>
              )}
            </FooterRow>
          </Card>
          </AdvancedWrap>
          {!isSimkura && (info.sections?.length ?? 0) > 0 && (
            <Explainer>
              {info.sections!.map((sec) => (
                <Card key={sec.title}>
                  <h2>{sec.title}</h2>
                  <p>{sec.body}</p>
                  {sec.points && (
                    <ul>{sec.points.map((pt) => <li key={pt}>{pt}</li>)}</ul>
                  )}
                </Card>
              ))}
            </Explainer>
          )}
        </>
      )}
    </Page>
  );
}
