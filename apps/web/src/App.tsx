/**
 * Root application component.
 *
 * Wraps the app in Emotion's ThemeProvider so styled components and primitives
 * can read tokens via `theme`. Adds GlobalStyles for the CSS reset + base
 * typography. AuthProvider hydrates the current session from /api/auth/me on
 * mount so children can read `useAuth()`.
 */

import { useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { ThemeProvider } from '@emotion/react';
import { branding } from './branding';
import { lightTheme, GlobalStyles } from './theme';
import { AuthProvider } from './contexts/AuthContext';
import { FeaturesProvider } from './contexts/FeaturesContext';
import ProtectedRoute from './components/auth/ProtectedRoute';
import NotFoundPage from './pages/marketing/NotFoundPage';
import LoginPage from './pages/auth/LoginPage';
import SignupPage from './pages/auth/SignupPage';
import ForgotPasswordPage from './pages/auth/ForgotPasswordPage';
import AcceptInvitePage from './pages/auth/AcceptInvitePage';
import AppLayout from './layouts/AppLayout';
import OverviewPage from './pages/app/OverviewPage';
import AccountsPage from './pages/app/platform/AccountsPage';
import CompanyDetailPage from './pages/app/CompanyDetailPage';
import PeoplePage from './pages/app/PeoplePage';
import UsersPage from './pages/app/UsersPage';
import CustomersPage from './pages/app/installer/CustomersPage';
import PersonDetailPage from './pages/app/PersonDetailPage';
import DevicesPage from './pages/app/DevicesPage';
import DeviceDetailPage from './pages/app/DeviceDetailPage';
import SettingsLayout from './pages/app/settings/SettingsLayout';
import WorkspaceSettings from './pages/app/settings/WorkspaceSettings';
import ProfileSettings from './pages/app/settings/ProfileSettings';
import SecuritySettings from './pages/app/settings/SecuritySettings';
import DeviceAccessSettings from './pages/app/settings/DeviceAccessSettings';
import IntegrationsPage from './pages/app/platform/IntegrationsPage';
import IntegrationDetailPage from './pages/app/platform/IntegrationDetailPage';
import FeaturesPage from './pages/app/platform/FeaturesPage';
import TermsPage from './pages/legal/TermsPage';
import PrivacyPage from './pages/legal/PrivacyPage';
import { extensions } from './extensions';
import { renderRoutes } from './extensions/renderRoutes';
import './styles/index.css';

function App() {
  // Branded browser-tab title. index.html ships a neutral fallback (it can't
  // import TS), so the real title is set here from src/branding.ts as soon as
  // the app mounts; MarketingLayout then overrides it per page.
  useEffect(() => {
    document.title = `${branding.productName} — ${branding.tagline}`;
  }, []);

  return (
    <ThemeProvider theme={lightTheme}>
      <GlobalStyles />
      <Router>
        <AuthProvider>
          <FeaturesProvider>
          <Routes>
            <Route path="/" element={extensions.home ?? <Navigate to="/login" replace />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/signup" element={<SignupPage />} />
            {/* Workspace invite link — sent from the Users page (components/people/InviteUserDialog). */}
            <Route path="/invite/:token" element={<AcceptInvitePage />} />

            <Route path="/terms"   element={<TermsPage />} />
            <Route path="/privacy" element={<PrivacyPage />} />

            {/* Fork-supplied pages — src/extensions/index.ts (empty upstream). */}
            {renderRoutes(extensions.publicRoutes)}

            <Route
              path="/app"
              element={
                <ProtectedRoute>
                  <AppLayout />
                </ProtectedRoute>
              }
            >
              <Route index element={<OverviewPage />} />
              <Route path="companies"     element={<AccountsPage />} />
              <Route path="companies/:id" element={<CompanyDetailPage />} />
              <Route path="people" element={<PeoplePage />} />
              {/* Login users — declared before people/:id so "users" isn't read as an id. */}
              <Route path="people/users" element={<UsersPage />} />
              {/* Installer home — the customers that granted this company access. */}
              <Route path="customers" element={<CustomersPage />} />
              <Route path="people/:id" element={<PersonDetailPage />} />
              <Route path="devices" element={<DevicesPage />} />
              <Route path="devices/:id" element={<DeviceDetailPage />} />
              {/* API access page is hidden until it's properly designed; PlatformApiKeysPage is kept for later. */}
              <Route path="platform/api-keys" element={<Navigate to="/app/platform/integrations" replace />} />
              <Route path="platform/integrations" element={<IntegrationsPage />} />
              <Route path="platform/integrations/:name" element={<IntegrationDetailPage />} />
              <Route path="platform/features" element={<FeaturesPage />} />
              <Route path="settings" element={<SettingsLayout />}>
                <Route index element={<Navigate to="workspace" replace />} />
                <Route path="workspace" element={<WorkspaceSettings />} />
                <Route path="profile"   element={<ProfileSettings />} />
                <Route path="security"  element={<SecuritySettings />} />
                <Route path="device-access" element={<DeviceAccessSettings />} />
                {extensions.settingsTabs.map((tab) => (
                  <Route key={tab.path} path={tab.path} element={tab.element} />
                ))}
              </Route>
              {renderRoutes(extensions.appRoutes)}
            </Route>

            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </FeaturesProvider>
        </AuthProvider>
      </Router>
    </ThemeProvider>
  );
}

export default App;
