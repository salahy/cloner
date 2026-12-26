import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSessionState } from '@cloner/shared';
import { App } from '../App';
import { api, setClientAuthMode } from '../api/client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAuthSession(overrides?: Partial<AuthSessionState>): AuthSessionState {
  return {
    authenticated: true,
    authMode: 'enforced',
    encryptionAtRest: true,
    user: {
      id: 'usr_admin_1',
      email: 'admin@corp.internal',
      name: 'Nadia Khoury',
      role: 'admin',
      title: 'InfoSec Lead',
      department: 'Platform Security',
      active: true,
      mustChangePassword: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

function stubWorkspaceEndpoints(url: string): Response {
  if (url.endsWith('/api/admin/security')) {
    return jsonResponse({
      ssoProvider: 'entra_id',
      ssoTenantDomain: 'corp.internal',
      ssoEnforced: true,
      vaultProvider: 'hashicorp_vault',
      vaultAddress: 'https://vault.corp.internal',
      fourEyesEnforced: true,
      piiRedactionEnabled: true,
      sensitiveWindowBlocklist: ['1Password'],
      rawMediaRetentionDays: 7,
      auditRetentionYears: 7,
      siemExportTarget: 'splunk',
      siemEndpoint: '',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }
  if (url.endsWith('/api/settings')) {
    return jsonResponse({
      activeProvider: 'local',
      privacyMode: 'local_only',
      geminiModel: 'gemini-2.5-flash',
      openaiModel: 'gpt-4.1',
      anthropicModel: 'claude-3-7-sonnet',
      hasGeminiKey: false,
      hasOpenaiKey: false,
      hasAnthropicKey: false,
      captureKeyframeIntervalSec: 5,
      speechLanguage: 'en-US',
      smtpConfigured: false,
    });
  }
  return jsonResponse([]);
}

describe('Auth fail-closed bootstrap & session rotation (App.tsx)', () => {
  beforeEach(() => {
    setClientAuthMode('unknown');
    window.history.replaceState(null, '', '/workforce');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fails closed when /api/auth/me errors, never enters ready state, and recovers on Retry', async () => {
    const user = userEvent.setup();
    let probeCalls = 0;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) {
        probeCalls += 1;
        if (probeCalls === 1) {
          return jsonResponse({ error: 'Authentication backend unavailable' }, 503);
        }
        return jsonResponse(makeAuthSession());
      }
      return stubWorkspaceEndpoints(url);
    });

    render(<App />);

    // Must land on fail-closed error screen, never workspace shell
    expect(
      await screen.findByText('Unable to reach authentication service')
    ).toBeInTheDocument();
    expect(screen.getByText(/Fail-closed protection active/i)).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: /Echoform studio navigation/i })).not.toBeInTheDocument();

    // No workspace data endpoints were fetched while auth probe failed
    const calledUrls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(calledUrls).toEqual(['/api/auth/me']);

    // Clicking Retry re-probes /api/auth/me and unlocks the workspace
    await user.click(screen.getByRole('button', { name: /Retry Connection/i }));
    expect(
      await screen.findByRole('complementary', { name: /Echoform studio navigation/i })
    ).toBeInTheDocument();
    expect(probeCalls).toBe(2);
  });

  it('drops back to the Enterprise Sign-In gate when a mid-session request returns 401', async () => {
    let sessionsCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) {
        return jsonResponse(makeAuthSession());
      }
      if (url.endsWith('/api/sessions')) {
        sessionsCalls += 1;
        if (sessionsCalls > 1) {
          return jsonResponse({ error: 'Session revoked' }, 401);
        }
        return jsonResponse([]);
      }
      return stubWorkspaceEndpoints(url);
    });

    render(<App />);

    // Enters ready workspace first
    expect(
      await screen.findByRole('complementary', { name: /Echoform studio navigation/i })
    ).toBeInTheDocument();

    // Simulate a mid-session authenticated API call returning 401
    await expect(api.listSessions()).rejects.toThrow(/session has expired/i);

    // App must immediately drop back to the login_required screen
    expect(await screen.findByText('Sign in to Echoform')).toBeInTheDocument();
    expect(
      screen.getByText(/Your session has expired\. Please sign in again\./i)
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('complementary', { name: /Echoform studio navigation/i })
    ).not.toBeInTheDocument();
  });

  it('enters password_change_required gate when mustChangePassword is true and rotates via POST /api/auth/change-password', async () => {
    const user = userEvent.setup();
    let rotated = false;
    const changePasswordPayloads: Array<{ currentPassword: string; newPassword: string }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) {
        return jsonResponse(
          makeAuthSession({
            user: {
              ...makeAuthSession().user,
              mustChangePassword: !rotated,
            },
          })
        );
      }
      if (url.endsWith('/api/auth/change-password') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          currentPassword: string;
          newPassword: string;
        };
        changePasswordPayloads.push(body);
        rotated = true;
        return jsonResponse(
          makeAuthSession({
            user: {
              ...makeAuthSession().user,
              mustChangePassword: false,
            },
          })
        );
      }
      return stubWorkspaceEndpoints(url);
    });

    render(<App />);

    // Must be gated on password rotation screen, NOT workspace
    expect(await screen.findByText('Update your password')).toBeInTheDocument();
    expect(screen.getByText(/PASSWORD ROTATION REQUIRED/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('complementary', { name: /Echoform studio navigation/i })
    ).not.toBeInTheDocument();

    // Verify mismatch validation prevents submission
    await user.type(screen.getByLabelText(/^Current Password$/i), 'BootTemp!1234');
    await user.type(screen.getByLabelText(/^New Password$/i), 'NewStrong!Pass99');
    await user.type(screen.getByLabelText(/Confirm New Password/i), 'Different!Pass99');
    await user.click(screen.getByRole('button', { name: /Update Password & Continue/i }));

    expect(
      await screen.findByText(/New password and confirmation do not match/i)
    ).toBeInTheDocument();
    expect(changePasswordPayloads).toHaveLength(0);

    // Fix confirmation and submit rotation
    const confirmInput = screen.getByLabelText(/Confirm New Password/i);
    await user.clear(confirmInput);
    await user.type(confirmInput, 'NewStrong!Pass99');
    await user.click(screen.getByRole('button', { name: /Update Password & Continue/i }));

    await waitFor(() => {
      expect(changePasswordPayloads).toEqual([
        { currentPassword: 'BootTemp!1234', newPassword: 'NewStrong!Pass99' },
      ]);
    });

    // After rotation + /auth/me re-probe, workspace unlocks cleanly
    expect(
      await screen.findByRole('complementary', { name: /Echoform studio navigation/i })
    ).toBeInTheDocument();
  });
});
