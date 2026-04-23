import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createMutableSelectorStore } from '@/test/helpers/mockStore';

const apiMocks = vi.hoisted(() => ({
  getDataDirectory: vi.fn(),
  cliGetStatus: vi.fn(),
}));

const settingsStoreState = vi.hoisted(() => ({
  settings: {
    general: {
      language: 'en',
    },
    terminal: {
      fontFamily: 'jetbrains-mono',
      customFontFamily: '',
    },
    appearance: {},
    connectionDefaults: {},
    ai: {
      enabled: false,
      enabledConfirmed: false,
      providers: [],
      activeProviderId: null,
      modelContextWindows: {},
      userContextWindows: {},
      contextMaxChars: 4000,
      contextVisibleLines: 100,
      contextSources: { ide: true, sftp: true },
    },
    sftp: {},
    reconnect: {},
    connectionPool: {
      idleTimeoutSecs: 1800,
    },
  },
  updateTerminal: vi.fn(),
  updateAppearance: vi.fn(),
  updateConnectionDefaults: vi.fn(),
  updateAi: vi.fn(),
  updateSftp: vi.fn(),
  updateReconnect: vi.fn(),
  updateConnectionPool: vi.fn(),
  setLanguage: vi.fn(),
  addProvider: vi.fn(),
  removeProvider: vi.fn(),
  updateProvider: vi.fn(),
  setActiveProvider: vi.fn(),
  refreshProviderModels: vi.fn(),
  setUserContextWindow: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('@/lib/api', () => ({
  api: apiMocks,
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: createMutableSelectorStore(settingsStoreState),
}));

vi.mock('@/hooks/useTabBackground', () => ({
  useTabBgActive: () => false,
}));

vi.mock('@/components/settings/DocumentManager', () => ({
  DocumentManager: () => <div>DocumentManager</div>,
}));

vi.mock('@/components/settings/LocalTerminalSettings', () => ({
  LocalTerminalSettings: () => <div>LocalTerminalSettings</div>,
}));

vi.mock('@/components/settings/tabs/TerminalTab', () => ({
  TerminalTab: () => <div>TerminalTab</div>,
}));

vi.mock('@/components/settings/tabs/AppearanceTab', () => ({
  AppearanceTab: () => <div>AppearanceTab</div>,
}));

vi.mock('@/components/settings/tabs/ConnectionsTab', () => ({
  ConnectionsTab: () => <div>ConnectionsTab</div>,
}));

vi.mock('@/components/settings/tabs/SshTab', () => ({
  SshTab: () => <div>SshTab</div>,
}));

vi.mock('@/components/settings/tabs/ReconnectTab', () => ({
  ReconnectTab: () => <div>ReconnectTab</div>,
}));

vi.mock('@/components/settings/tabs/SftpTab', () => ({
  SftpTab: () => <div>SftpTab</div>,
}));

vi.mock('@/components/settings/tabs/AiTab', () => ({
  AiTab: () => <div>AiTab</div>,
}));

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children, className }: { children: React.ReactNode; className?: string }) => <div className={className}>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, type = 'button', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type={type} onClick={onClick} disabled={disabled} {...props}>{children}</button>
  ),
}));

vi.mock('@/components/ui/label', () => ({
  Label: ({ children, className }: React.LabelHTMLAttributes<HTMLLabelElement>) => <label className={className}>{children}</label>,
}));

vi.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

vi.mock('@/components/ui/separator', () => ({
  Separator: () => <hr />,
}));

vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children, className }: { children: React.ReactNode; className?: string }) => <button className={className} type="button">{children}</button>,
  SelectValue: () => <span>SelectValue</span>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => <div data-value={value}>{children}</div>,
}));

import { SettingsView } from '@/components/settings/SettingsView';

describe('SettingsView', () => {
  it('renders without crashing', () => {
    apiMocks.getDataDirectory.mockResolvedValue({
      path: '/tmp/oxide',
      is_custom: false,
      default_path: '/tmp/oxide',
      can_change: true,
    });
    apiMocks.cliGetStatus.mockResolvedValue({
      bundled: false,
      installed: false,
      install_path: null,
      bundle_path: null,
      app_version: '1.0.0',
      matches_bundled: null,
      needs_reinstall: false,
    });

    render(<SettingsView />);
    expect(screen.getByText('settings_view.title')).toBeInTheDocument();
  });
});
