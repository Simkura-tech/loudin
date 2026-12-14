/**
 * AccountsPage — platform-admin "Accounts": the end users and installers on
 * this instance.
 *
 * Wraps the CompaniesPage table with the Accounts page header. Mounted at
 * /app/companies (also where CompanyDetail backs to). Each end user holds its
 * own Simkura API key — shown here, assigned on the account's page.
 */

import styled from '@emotion/styled';
import CompaniesPage from '../CompaniesPage';

const PageHeader = styled.header`
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 14px;

  h1 { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; margin: 0; }
  .sub { color: ${({ theme }) => theme.colors.text.secondary}; font-size: 13px; }
`;

export function AccountsPage() {
  return (
    <>
      <PageHeader>
        <h1>Accounts</h1>
        <div className="sub">
          End users and installers on this instance. Each end user holds its own Simkura API key.
        </div>
      </PageHeader>

      <CompaniesPage embedded />
    </>
  );
}

export default AccountsPage;
