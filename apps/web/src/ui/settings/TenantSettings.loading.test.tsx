import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TenantSettings } from './TenantSettings';
import type { useTenantSettings } from './hooks/useTenantSettings';

// TenantSettings pulls in the real i18n bootstrap via child tabs, so only
// `useTranslation` is stubbed (keys pass through).
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k }),
}));

type SettingsData = ReturnType<typeof useTenantSettings>;

function makeSettingsData(overrides: Partial<SettingsData>): SettingsData {
  return {
    tenant: null,
    members: [],
    guests: [],
    isEnterprise: false,
    loading: false,
    saving: false,
    error: null,
    success: null,
    setError: vi.fn(),
    setSuccess: vi.fn(),
    setSaving: vi.fn(),
    setMembers: vi.fn(),
    fetchData: vi.fn(),
    handleChangeRole: vi.fn(),
    handleRemoveMember: vi.fn(),
    handleInvite: vi.fn(),
    handleCreateGuest: vi.fn(),
    handleRevokeGuest: vi.fn(),
    handleResetPassword: vi.fn(),
    handleEditMember: vi.fn(),
    handleUpdateTenant: vi.fn(),
    ...overrides,
  };
}

describe('TenantSettings loading placeholder', () => {
  it('exposes a busy status region while loading', () => {
    const settingsData = makeSettingsData({ loading: true });
    render(<TenantSettings onClose={vi.fn()} apiBase="/api" settingsData={settingsData} />);

    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it('drops the busy status region once members are ready', () => {
    const settingsData = makeSettingsData({
      loading: false,
      members: [{ id: 'm1', email: 'alice@example.test', name: 'Alice', role: 'member' }],
    });
    const { container } = render(
      <TenantSettings onClose={vi.fn()} apiBase="/api" activeTab="members" settingsData={settingsData} />,
    );

    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });
});
