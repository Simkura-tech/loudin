/**
 * DeviceAccessSettings — Settings → Device access tab.
 *
 * This company's own Simkura API key (see SimkuraKeyPanel). Each customer
 * holds its own key, so its access is revocable on its own.
 */

import SimkuraKeyPanel from '../../../components/settings/SimkuraKeyPanel';
import { simkuraKeyApi } from '../../../services/tenancy/simkuraKey';

export default function DeviceAccessSettings() {
  return <SimkuraKeyPanel api={simkuraKeyApi} mode="self" />;
}
