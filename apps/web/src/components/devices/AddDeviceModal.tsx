/**
 * AddDeviceModal — claim flow for the end-user Devices page.
 *
 *   1. Find — pick the hardware provider (only when more than one is on
 *      offer) and enter the device's ID. A full ID is looked up
 *      (GET /api/devices/lookup) and previewed; a 3–6 character suffix
 *      searches the account's devices (GET /api/devices/unclaimed).
 *   2. Preview + name — what the device is and what it can do, whether the
 *      provider could verify it, and a required name. Adding it hits
 *      POST /api/devices/claim.
 *
 * Not every provider can look a device up before it is added. When it can't
 * the user may still add it by ID, with a warning that it wasn't verified.
 *
 * Debounced (260ms) so each keystroke doesn't hammer the API.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import styled from '@emotion/styled';
import {
  IconArrowLeft,
  IconAlertTriangle,
  IconCheck,
  IconDeviceUnknown,
  IconSearch,
  IconX,
} from '@tabler/icons-react';
import {
  devicesApi,
  type DeviceLookup,
  type HardwareProvider,
  type UnclaimedDevice,
} from '../../services/access/devices';
import { summarizeFeatures } from '../../utils/deviceFeatures';

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
  padding: 16px;
`;

const Dialog = styled.div`
  width: 100%;
  max-width: 480px;
  background: ${({ theme }) => theme.colors.background.primary};
  border-radius: 12px;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.18);
  display: flex;
  flex-direction: column;
  max-height: min(80vh, 600px);
`;

const Header = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid ${({ theme }) => theme.colors.border.light};
  h2 { font-size: 15px; font-weight: 600; margin: 0; display: inline-flex; align-items: center; gap: 8px; }
`;

const Body = styled.div`
  padding: 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
`;

const Footer = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid ${({ theme }) => theme.colors.border.light};
`;

const SearchWrap = styled.div`
  position: relative;

  .icon {
    position: absolute;
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    color: ${({ theme }) => theme.colors.text.tertiary};
  }
  input {
    width: 100%;
    height: 36px;
    padding: 0 10px 0 32px;
    border-radius: 8px;
    border: 1px solid ${({ theme }) => theme.colors.border.light};
    background: ${({ theme }) => theme.colors.background.primary};
    color: ${({ theme }) => theme.colors.text.primary};
    font-size: 14px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.05em;

    &:focus {
      outline: none;
      border-color: ${({ theme }) => theme.colors.brand.primary};
      box-shadow: 0 0 0 3px ${({ theme }) => theme.colors.brand.primary}26;
    }
  }
`;

const Hint = styled.div`
  font-size: 12px;
  color: ${({ theme }) => theme.colors.text.tertiary};
`;

const Results = styled.ul`
  list-style: none;
  padding: 0;
  margin: 0;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  border-radius: 8px;
  overflow: hidden;
  max-height: 280px;
  overflow-y: auto;
`;

const ResultItem = styled.li`
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  cursor: pointer;
  border-bottom: 1px solid ${({ theme }) => theme.colors.border.light};

  &:last-child { border-bottom: none; }
  &:hover { background: ${({ theme }) => theme.colors.background.secondary}; }

  .serial {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 13px;
    color: ${({ theme }) => theme.colors.text.primary};
  }
  .meta {
    font-size: 11px;
    color: ${({ theme }) => theme.colors.text.tertiary};
  }
`;

const EmptyState = styled.div`
  padding: 24px 12px;
  text-align: center;
  color: ${({ theme }) => theme.colors.text.tertiary};
  font-size: 13px;

  .crest {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: ${({ theme }) => theme.colors.background.secondary};
    color: ${({ theme }) => theme.colors.text.tertiary};
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 8px;
  }
`;

const Field = styled.label`
  display: flex;
  flex-direction: column;
  gap: 5px;
`;

const FieldLabel = styled.span`
  font-size: 12px;
  font-weight: 500;
  color: ${({ theme }) => theme.colors.text.secondary};
`;

const Input = styled.input`
  height: 36px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  font-size: 14px;
  font-family: inherit;

  &:focus {
    outline: none;
    border-color: ${({ theme }) => theme.colors.brand.primary};
    box-shadow: 0 0 0 3px ${({ theme }) => theme.colors.brand.primary}26;
  }
`;

const Select = styled.select`
  height: 36px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  font-size: 14px;
  font-family: inherit;
`;

const Notice = styled.div<{ $tone: 'ok' | 'warn' | 'bad' }>`
  display: flex;
  gap: 8px;
  align-items: flex-start;
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
  background: ${({ $tone }) => ($tone === 'ok' ? '#f0fdf4' : $tone === 'warn' ? '#fffbeb' : '#fef2f2')};
  border: 1px solid ${({ $tone }) => ($tone === 'ok' ? '#bbf7d0' : $tone === 'warn' ? '#fde68a' : '#fecaca')};
  color: ${({ $tone }) => ($tone === 'ok' ? '#166534' : $tone === 'warn' ? '#92400e' : '#991b1b')};
  svg { flex: none; margin-top: 1px; }
`;

const Preview = styled.div`
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  border-radius: 10px;
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  .model { font-size: 14px; font-weight: 600; }
  .sub { font-size: 12px; color: ${({ theme }) => theme.colors.text.tertiary}; }
`;

const Chips = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
`;

const Chip = styled.span`
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: ${({ theme }) => theme.colors.background.secondary};
  color: ${({ theme }) => theme.colors.text.secondary};
  .detail { font-weight: 400; color: ${({ theme }) => theme.colors.text.tertiary}; }
`;

const SerialBox = styled.div`
  padding: 10px 12px;
  border-radius: 8px;
  background: ${({ theme }) => theme.colors.background.secondary};
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: ${({ theme }) => theme.colors.text.primary};
  word-break: break-all;
`;

const PrimaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  border: none;
  background: ${({ theme }) => theme.colors.brand.primary};
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;

  &:hover { background: ${({ theme }) => theme.colors.brand.primaryHover ?? theme.colors.brand.primary}; }
  &:disabled { opacity: 0.6; cursor: not-allowed; }
`;

const SecondaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  color: ${({ theme }) => theme.colors.text.primary};
  font-size: 13px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;

  &:hover { background: ${({ theme }) => theme.colors.background.secondary}; }
  &:disabled { opacity: 0.6; cursor: not-allowed; }
`;

const IconButton = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  border: 1px solid ${({ theme }) => theme.colors.border.light};
  background: ${({ theme }) => theme.colors.background.primary};
  color: ${({ theme }) => theme.colors.text.secondary};
  cursor: pointer;
  &:hover {
    background: ${({ theme }) => theme.colors.background.secondary};
    color: ${({ theme }) => theme.colors.text.primary};
  }
`;

const ErrorAlert = styled.div`
  padding: 8px 10px;
  border-radius: 7px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #991b1b;
  font-size: 12px;
`;

interface Props {
  onClose: () => void;
  onClaimed?: () => void;
}

/** A full hardware id is looked up; anything up to this length is a suffix search. */
const MAX_SUFFIX = 6;

export function AddDeviceModal({ onClose, onClaimed }: Props) {
  const [providers, setProviders] = useState<HardwareProvider[] | null>(null);
  const [provider, setProvider] = useState<string>('');
  const [query, setQuery] = useState('');

  const [results, setResults] = useState<UnclaimedDevice[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [lookup, setLookup] = useState<DeviceLookup | null>(null);
  const [looking, setLooking] = useState(false);

  // The device the user has chosen to add (from a result row or a lookup).
  const [chosen, setChosen] = useState<{ device_id: string; lookup: DeviceLookup | null } | null>(null);
  const [name, setName] = useState('');
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const debounceTimer = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    devicesApi.providers()
      .then((r) => {
        if (!alive) return;
        setProviders(r.providers);
        const usable = r.providers.find((p) => p.id === r.default && p.usable) ?? r.providers.find((p) => p.usable);
        setProvider((usable ?? r.providers[0])?.id ?? '');
      })
      .catch(() => { if (alive) { setProviders([]); setProvider(''); } });
    return () => { alive = false; };
  }, []);

  const current = providers?.find((p) => p.id === provider) ?? null;
  const blocked = current != null && !current.usable;

  const runFind = useCallback(async (q: string, prov: string) => {
    setSearchError(null);
    setLookup(null);
    setResults([]);
    if (q.length < 3) { setSearching(false); setLooking(false); return; }

    if (q.length <= MAX_SUFFIX) {
      setSearching(true);
      try {
        const r = await devicesApi.searchUnclaimed(q, prov || undefined);
        setResults(r.devices);
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : 'Search failed');
      } finally {
        setSearching(false);
      }
      return;
    }

    setLooking(true);
    try {
      setLookup(await devicesApi.lookup(q, prov || undefined));
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Lookup failed');
    } finally {
      setLooking(false);
    }
  }, []);

  useEffect(() => {
    if (chosen || !provider || blocked) return;
    if (debounceTimer.current != null) window.clearTimeout(debounceTimer.current);
    debounceTimer.current = window.setTimeout(() => runFind(query, provider), 260);
    return () => {
      if (debounceTimer.current != null) window.clearTimeout(debounceTimer.current);
    };
  }, [query, provider, chosen, blocked, runFind]);

  const choose = (device_id: string, lk: DeviceLookup | null) => {
    setChosen({ device_id, lookup: lk });
    setName(device_id.slice(-6));
    setClaimError(null);
  };

  const onBack = () => { setChosen(null); setClaimError(null); };

  const onClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chosen) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setClaimError('Please enter a name for this device.');
      return;
    }
    setClaiming(true);
    setClaimError(null);
    try {
      await devicesApi.claim({ device_id: chosen.device_id, device_name: trimmed, provider: provider || undefined });
      onClaimed?.();
      onClose();
    } catch (err) {
      setClaimError(err instanceof Error ? err.message : 'Claim failed');
    } finally {
      setClaiming(false);
    }
  };

  const lk = chosen?.lookup ?? null;
  const chips = lk?.device ? summarizeFeatures(lk.device) : [];
  const unverified = chosen != null && (lk == null || lk.status === 'unverified');

  return (
    <Backdrop onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <Dialog>
        <Header>
          <h2>
            {chosen
              ? <><IconCheck size={16} /> Name your device</>
              : <>Add device</>}
          </h2>
          <IconButton type="button" onClick={onClose}><IconX size={16} /></IconButton>
        </Header>

        {!chosen ? (
          <Body>
            {providers && providers.length > 1 && (
              <Field>
                <FieldLabel>Hardware</FieldLabel>
                <Select value={provider} onChange={(e) => { setProvider(e.target.value); setLookup(null); setResults([]); }}>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </Select>
              </Field>
            )}

            {blocked && current && (
              <Notice $tone="warn" role="alert">
                <IconAlertTriangle size={14} />
                <span>
                  Add your {current.label} {current.credential_label.toLowerCase()} under
                  Settings → Device access before adding {current.label} devices.
                </span>
              </Notice>
            )}

            <Hint>
              Enter the device&apos;s hardware ID. A few characters from the end
              ({MAX_SUFFIX} or fewer) will search your devices.
            </Hint>
            <SearchWrap>
              <IconSearch className="icon" size={16} />
              <input
                type="text"
                inputMode="text"
                autoComplete="off"
                autoFocus
                disabled={blocked}
                placeholder="Hardware ID, e.g. 00000000-0000-… or 15e6c8"
                value={query}
                onChange={(e) => setQuery(e.target.value.trim())}
              />
            </SearchWrap>
            {searchError && <ErrorAlert role="alert">{searchError}</ErrorAlert>}

            {query.length < 3 ? (
              <EmptyState>
                <div className="crest"><IconSearch size={18} /></div>
                <div>Type at least 3 characters to start.</div>
              </EmptyState>
            ) : query.length <= MAX_SUFFIX ? (
              searching ? <Hint>Searching…</Hint>
              : results.length === 0 ? (
                <EmptyState>
                  <div className="crest"><IconDeviceUnknown size={18} /></div>
                  <div>No devices end with &ldquo;{query}&rdquo;. Enter the full hardware ID to add one that isn&apos;t listed.</div>
                </EmptyState>
              ) : (
                <Results>
                  {results.map((d) => (
                    <ResultItem key={d.device_id} onClick={() => choose(d.device_id, null)}>
                      <span className="serial">{d.device_id}</span>
                      <span className="meta">
                        {d.device_type}
                        {d.firmware_version ? ` · fw ${d.firmware_version}` : ''}
                      </span>
                    </ResultItem>
                  ))}
                </Results>
              )
            ) : looking ? (
              <Hint>Looking up…</Hint>
            ) : lookup ? (
              <LookupCard lookup={lookup} onAdd={() => choose(lookup.device_id, lookup)} />
            ) : null}
          </Body>
        ) : (
          <Body as="form" onSubmit={onClaim}>
            <SerialBox>{chosen.device_id}</SerialBox>

            {lk?.device && (
              <Preview>
                <div>
                  <div className="model">
                    {lk.device.display_name ?? lk.device.device_type ?? 'Device'}
                  </div>
                  <div className="sub">
                    {[current?.label, lk.device.manufacturer, lk.device.firmware_version && `fw ${lk.device.firmware_version}`]
                      .filter(Boolean).join(' · ')}
                  </div>
                </div>
                {chips.length > 0 ? (
                  <Chips>
                    {chips.map((c) => (
                      <Chip key={c.key}>{c.label}{c.detail && <span className="detail">{c.detail}</span>}</Chip>
                    ))}
                  </Chips>
                ) : (
                  <div className="sub">This hardware didn&apos;t report what it supports.</div>
                )}
              </Preview>
            )}

            {unverified ? (
              <Notice $tone="warn" role="alert">
                <IconAlertTriangle size={14} />
                <span>
                  We couldn&apos;t verify this device before adding it
                  {current ? ` — ${current.label} only confirms it once it is added` : ''}. Check the ID is
                  right; if it isn&apos;t yours the add will fail and nothing is changed. What it supports
                  will show once it is added.
                </span>
              </Notice>
            ) : lk?.status === 'claimable' || lk?.status === 'available' ? (
              <Notice $tone="ok"><IconCheck size={14} /><span>
                {lk.status === 'claimable' ? 'Ready to add to your company.' : 'Already in your account — ready to add here.'}
              </span></Notice>
            ) : null}

            <Field>
              <FieldLabel>Device name</FieldLabel>
              <Input
                type="text"
                autoFocus
                required
                maxLength={255}
                placeholder="e.g. Front Door"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>

            {claimError && <ErrorAlert role="alert">{claimError}</ErrorAlert>}
          </Body>
        )}

        <Footer>
          {chosen ? (
            <>
              <SecondaryButton type="button" onClick={onBack} disabled={claiming}>
                <IconArrowLeft size={14} />
                Back
              </SecondaryButton>
              <PrimaryButton type="button" onClick={onClaim} disabled={claiming || !name.trim()}>
                {claiming ? 'Adding…' : unverified ? 'Add anyway' : 'Add device'}
              </PrimaryButton>
            </>
          ) : (
            <SecondaryButton type="button" onClick={onClose}>Cancel</SecondaryButton>
          )}
        </Footer>
      </Dialog>
    </Backdrop>
  );
}

/** The result of looking up a full hardware id. */
function LookupCard({ lookup, onAdd }: { lookup: DeviceLookup; onAdd: () => void }) {
  if (lookup.status === 'added' || lookup.status === 'unavailable') {
    return (
      <Notice $tone="bad" role="alert">
        <IconAlertTriangle size={14} />
        <span>{lookup.reason ?? 'This device cannot be added.'}</span>
      </Notice>
    );
  }
  const chips = lookup.device ? summarizeFeatures(lookup.device) : [];
  return (
    <>
      {lookup.device && (
        <Preview>
          <div>
            <div className="model">{lookup.device.display_name ?? lookup.device.device_type ?? 'Device'}</div>
            <div className="sub">{lookup.device_id}</div>
          </div>
          {chips.length > 0 && (
            <Chips>
              {chips.map((c) => (
                <Chip key={c.key}>{c.label}{c.detail && <span className="detail">{c.detail}</span>}</Chip>
              ))}
            </Chips>
          )}
        </Preview>
      )}
      {lookup.status === 'unverified' && (
        <Notice $tone="warn">
          <IconAlertTriangle size={14} />
          <span>{lookup.reason}</span>
        </Notice>
      )}
      <PrimaryButton type="button" onClick={onAdd}>
        {lookup.status === 'unverified' ? 'Continue anyway' : 'Continue'}
      </PrimaryButton>
    </>
  );
}

export default AddDeviceModal;
