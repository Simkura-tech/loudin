/**
 * Workspace Simkura API key — this company's own key for its doors.
 *
 * Admin-only on the backend. The key is sent once on save and never
 * returned: the server keeps it encrypted and exposes only the last four
 * characters.
 */

import api from '../api';

export interface SimkuraKeyInfo {
  id: number;
  label: string;
  last4: string;
  created_by: number | null;
  created_at: string;
  last_used_at: string | null;
}

export interface SimkuraKeyStatus {
  configured: boolean;
  key: SimkuraKeyInfo | null;
  /** What this company's doors use when it has no key of its own. */
  fallback: 'platform' | 'none';
  /** True when the platform refuses commands for companies without a key. */
  required: boolean;
}

/** The three calls a key panel needs — satisfied by the workspace and admin clients. */
export interface SimkuraKeyApi {
  get: () => Promise<SimkuraKeyStatus>;
  save: (payload: { api_key: string; label?: string }) => Promise<SimkuraKeyStatus>;
  revoke: () => Promise<SimkuraKeyStatus>;
}

/** The signed-in company's own key. */
export const simkuraKeyApi: SimkuraKeyApi = {
  get: () =>
    api.get<SimkuraKeyStatus, SimkuraKeyStatus>('/api/workspace/simkura-key'),
  save: (payload: { api_key: string; label?: string }) =>
    api.put<SimkuraKeyStatus, SimkuraKeyStatus>('/api/workspace/simkura-key', payload),
  revoke: () =>
    api.delete<SimkuraKeyStatus, SimkuraKeyStatus>('/api/workspace/simkura-key'),
};

/** Platform admin: any end-user account's key (GET/PUT/DELETE /api/companies/:id/simkura-key). */
export const accountSimkuraKeyApi = (companyId: number): SimkuraKeyApi => ({
  get: () =>
    api.get<SimkuraKeyStatus, SimkuraKeyStatus>(`/api/companies/${companyId}/simkura-key`),
  save: (payload) =>
    api.put<SimkuraKeyStatus, SimkuraKeyStatus>(`/api/companies/${companyId}/simkura-key`, payload),
  revoke: () =>
    api.delete<SimkuraKeyStatus, SimkuraKeyStatus>(`/api/companies/${companyId}/simkura-key`),
});
