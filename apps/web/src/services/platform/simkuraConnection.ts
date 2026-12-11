/**
 * "Connect to Simkura" — this deployment's installer connection. Platform admin only.
 * Server: controllers/platform/platformSimkuraConnection.js. The credential never reaches the browser.
 */

import api from '../api';

export interface SimkuraConnectionState {
  connected: boolean;
  installer: { id: string; name: string | null } | null;
  /** The Simkura instance this deployment talks to. */
  instance_url: string;
  /** Last four characters of the stored credential. */
  last4: string | null;
  connected_at: string | null;
  /**
   * How the admin who connected signs in to Simkura: the same email as their Loudin login, linked on Simkura's approval
   * page. status: self (they approved it), existing, invited (an email invitation was sent), not_added (declined).
   */
  login: { email: string; status: 'self' | 'existing' | 'invited' | 'not_added' | null; dashboard_url: string | null } | null;
  /** Present while waiting for someone to approve in Simkura. */
  pending: { connect_url: string; expires_at: string; interval: number; admin_email: string | null } | null;
  /** Something the user should read (expired link, Simkura unreachable). */
  message?: string;
  /** While connected: end-user companies not fully set up on Simkura yet, and the webhook URL in use (null = none). */
  provisioning?: { pending: number; webhook_url: string | null };
}

export interface ProvisionSummary {
  total: number;
  ok: number;
  failed: { company_id: number; error: string }[];
  warnings: { company_id: number; warning: string }[];
  state: SimkuraConnectionState;
}

export interface VerifyResult {
  ok: boolean;
  installer?: { id: string; name: string | null };
  status?: number | null;
  error?: string;
}

const BASE = '/api/platform/simkura-connection';

export const simkuraConnectionApi = {
  /** Current state. While an approval is pending this also checks with Simkura. */
  get: () => api.get<SimkuraConnectionState, SimkuraConnectionState>(BASE),
  start: () => api.post<SimkuraConnectionState, SimkuraConnectionState>(BASE, {}),
  cancel: () => api.delete<SimkuraConnectionState, SimkuraConnectionState>(`${BASE}/pending`),
  verify: () => api.post<VerifyResult, VerifyResult>(`${BASE}/verify`, {}),
  /** Set up every end-user company that is not yet on Simkura (account, API key, webhook). */
  provision: () => api.post<ProvisionSummary, ProvisionSummary>(`${BASE}/provision`, {}),
  disconnect: () => api.delete<SimkuraConnectionState, SimkuraConnectionState>(BASE),
};
