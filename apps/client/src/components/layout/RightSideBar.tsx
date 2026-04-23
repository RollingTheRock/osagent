// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Right Side Bar - Global navigation bar migrated from left Sidebar Activity Bar
 *
 * Layout: Vertical icon strip on the right edge of the window.
 * Inspired by xpipe's SideMenuBarComp.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Terminal,
  FolderOpen,
  Settings,
  Link2,
  LayoutList,
  Activity,
  Network,
  Bot,
  Square,
  Monitor,
  Bell,
} from 'lucide-react';
import { platform } from '../../lib/platform';
import { useAppStore } from '../../store/appStore';
import { useSettingsStore } from '../../store/settingsStore';
import { useLocalTerminalStore } from '../../store/localTerminalStore';
import { useNotificationCenterStore } from '../../store/notificationCenterStore';
import { useEventLogStore } from '../../store/eventLogStore';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/tooltip';
import { useToast } from '../../hooks/useToast';
import { BackgroundSessionsPopover } from '../terminal/BackgroundSessionsPopover';

type SideBarButtonKind = 'section' | 'tab' | 'toggle' | 'action';

type SideBarButtonDef = {
  kind: SideBarButtonKind;
  key: string;
  icon: React.ComponentType<{ className?: string }>;
  titleKey: string;
  badge?: number;
  badgeColor?: string;
  separator?: 'before' | 'after';
};

export const RightSideBar = () => {
  const { t } = useTranslation();
  const { toast } = useToast();

  const createTab = useAppStore((s) => s.createTab);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const connections = useAppStore((s) => s.connections);

  const aiSidebarCollapsed = useSettingsStore((s) => s.settings.sidebarUI.aiSidebarCollapsed);
  const { toggleAiSidebar } = useSettingsStore();

  const createLocalTerminal = useLocalTerminalStore((s) => s.createTerminal);
  const localTerminals = useLocalTerminalStore((s) => s.terminals);
  const backgroundSessions = useLocalTerminalStore((s) => s.backgroundSessions);

  const notificationDndEnabled = useNotificationCenterStore((s) => s.dndEnabled);
  const notificationUnreadCount = useNotificationCenterStore((s) => s.unreadCount);
  const notificationUnreadCriticalCount = useNotificationCenterStore((s) => s.unreadCriticalCount);

  const eventLogDndEnabled = useEventLogStore((s) => s.dndEnabled);
  const eventLogUnreadCount = useEventLogStore((s) => s.unreadCount);
  const eventLogUnreadErrors = useEventLogStore((s) => s.unreadErrors);

  const displayedNotificationUnreadCount = notificationDndEnabled ? 0 : notificationUnreadCount;
  const displayedNotificationUnreadCriticalCount = notificationDndEnabled ? 0 : notificationUnreadCriticalCount;
  const displayedEventLogUnreadCount = eventLogDndEnabled ? 0 : eventLogUnreadCount;
  const displayedEventLogUnreadErrors = eventLogDndEnabled ? 0 : eventLogUnreadErrors;

  const [bgPopoverOpen, setBgPopoverOpen] = React.useState(false);

  // ─── Button Definitions ───

  const topButtons: SideBarButtonDef[] = [
    { kind: 'tab', key: 'hub', icon: Link2, titleKey: 'sidebar.panels.sessions' },
    { kind: 'tab', key: 'session_manager', icon: LayoutList, titleKey: 'sidebar.panels.session_manager' },
    { kind: 'tab', key: 'connection_pool', icon: Terminal, titleKey: 'sidebar.panels.connection_pool', badge: connections.size > 0 ? connections.size : undefined, badgeColor: 'bg-emerald-500' },
    { kind: 'tab', key: 'connection_monitor', icon: Activity, titleKey: 'sidebar.panels.connection_monitor' },
    { kind: 'tab', key: 'topology', icon: Network, titleKey: 'sidebar.panels.connection_matrix' },
  ];

  const midButtons: SideBarButtonDef[] = [
    { kind: 'tab', key: 'ai_agent', icon: Bot, titleKey: 'agent.tabTitle', separator: 'before' },
  ];

  const bottomButtons: SideBarButtonDef[] = [
    { kind: 'action', key: 'local_terminal', icon: Square, titleKey: 'sidebar.actions.new_local_terminal', badge: (localTerminals.size + backgroundSessions.size) > 0 ? (localTerminals.size + backgroundSessions.size) : undefined, badgeColor: backgroundSessions.size > 0 ? 'bg-amber-500' : 'bg-blue-500' },
    { kind: 'tab', key: 'file_manager', icon: FolderOpen, titleKey: 'sidebar.panels.files' },
    ...(platform.isWindows ? [{ kind: 'tab' as const, key: 'graphics' as const, icon: Monitor, titleKey: 'graphics.tab_title' }] : []),
    {
      kind: 'tab',
      key: 'activity',
      icon: Bell,
      titleKey: 'sidebar.panels.activity',
      badge: (displayedNotificationUnreadCount + displayedEventLogUnreadCount) > 0 ? (displayedNotificationUnreadCount + displayedEventLogUnreadCount) : undefined,
      badgeColor: displayedNotificationUnreadCriticalCount > 0 || displayedEventLogUnreadErrors > 0 ? 'bg-red-500' : 'bg-blue-500',
    },
    { kind: 'tab', key: 'settings', icon: Settings, titleKey: 'sidebar.tooltips.settings' },
  ];

  // ─── Handlers ───

  const handleNewLocalTerminal = async () => {
    try {
      const info = await createLocalTerminal();
      createTab('local_terminal', info.id);
    } catch (err) {
      console.error('Failed to create local terminal:', err);
    }
  };

  const handleAttachBackground = async (sessionId: string) => {
    try {
      const { attachTerminal } = useLocalTerminalStore.getState();
      await attachTerminal(sessionId);
      createTab('local_terminal', sessionId);
      setBgPopoverOpen(false);
    } catch (err) {
      console.error('Failed to attach background session:', err);
    }
  };

  const getButtonVariant = (def: SideBarButtonDef): 'secondary' | 'ghost' => {
    if (def.kind === 'tab') {
      return tabs.find(tab => tab.id === activeTabId)?.type === def.key ? 'secondary' : 'ghost';
    }
    if (def.kind === 'toggle' && def.key === 'ai') {
      return !aiSidebarCollapsed ? 'secondary' : 'ghost';
    }
    return 'ghost';
  };

  const handleButtonClick = (def: SideBarButtonDef) => {
    if (def.kind === 'tab') {
      if (def.key === 'hub') {
        // Hub is the default view - close any hub-like tab or just show hub
        const hubTab = tabs.find(t => t.type === 'hub');
        if (hubTab) {
          useAppStore.getState().setActiveTab(hubTab.id);
        } else {
          createTab('hub');
        }
      } else {
        createTab(def.key as Parameters<typeof createTab>[0]);
      }
    } else if (def.kind === 'toggle' && def.key === 'ai') {
      if (!toggleAiSidebar()) {
        toast({
          title: t('ai:ai.chat.title'),
          description: t('ai:ai.sidebar.not_enabled_hint'),
          variant: 'warning',
        });
      }
    } else if (def.kind === 'action' && def.key === 'local_terminal') {
      if (backgroundSessions.size > 0) {
        setBgPopoverOpen(!bgPopoverOpen);
      } else {
        handleNewLocalTerminal();
      }
    }
  };

  const renderButton = (def: SideBarButtonDef) => {
    const Icon = def.icon;
    const isActive = getButtonVariant(def) === 'secondary';

    const btn = (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant={getButtonVariant(def)}
            size="icon"
            onClick={() => handleButtonClick(def)}
            className={cn(
              'rounded-md h-9 w-9 relative',
              !isActive && 'opacity-70 hover:opacity-100',
              isActive && 'before:absolute before:right-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:rounded-full before:bg-theme-accent'
            )}
          >
            <Icon className="h-5 w-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="left">{t(def.titleKey)}</TooltipContent>
      </Tooltip>
    );

    const content = (
      <React.Fragment key={def.key}>
        {def.separator === 'before' && <div className="w-6 h-px bg-theme-border my-1" />}
        <div className="relative">
          {btn}
          {def.badge !== undefined && (
            <span className={cn(
              'absolute -top-1 -left-1 text-[10px] text-white rounded-full min-w-[14px] h-[14px] flex items-center justify-center px-0.5 pointer-events-none',
              def.badgeColor ?? 'bg-emerald-500'
            )}>
              {def.badge}
            </span>
          )}
        </div>
        {def.separator === 'after' && <div className="w-6 h-px bg-theme-border my-1" />}
      </React.Fragment>
    );

    return content;
  };

  return (
    <div className="flex flex-col items-center py-2 gap-2 w-12 bg-theme-bg-panel border-l border-theme-border shrink-0 h-full relative">
      {/* Top: Core features */}
      <div className="flex flex-col items-center gap-2">
        {topButtons.map(renderButton)}
      </div>

      {/* Middle: AI */}
      <div className="flex flex-col items-center gap-2">
        {midButtons.map(renderButton)}
      </div>

      {/* Bottom: Tools */}
      <div className="flex-1 flex flex-col items-center justify-end gap-2 min-h-0">
        {bottomButtons.map(renderButton)}
      </div>

      {/* Background sessions popover */}
      {bgPopoverOpen && backgroundSessions.size > 0 && (
        <div className="absolute bottom-4 right-12 z-50">
          <BackgroundSessionsPopover
            onAttach={handleAttachBackground}
            onClose={() => setBgPopoverOpen(false)}
          />
        </div>
      )}
    </div>
  );
};
