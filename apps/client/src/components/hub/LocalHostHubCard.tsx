// Copyright (C) 2026 RollingTheRock
// SPDX-License-Identifier: GPL-3.0-only

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Terminal,
  FolderOpen,
  MoreHorizontal,
  ChevronDown,
  ChevronRight,
  Bot,
  Square,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { LocalTerminalInfo, RemoteEnvInfo } from '../../types';
import { OsIcon } from '../ui/OsIcon';

export interface LocalHostHubCardProps {
  hostName?: string;
  remoteEnv?: RemoteEnvInfo | null;
  localTerminals: LocalTerminalInfo[];
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  onOpenTerminal?: () => void;
  onOpenFileManager?: () => void;
  onOpenAgentTui?: () => void;
  onOpenTerminalSession?: (sessionId: string) => void;
  onCloseTerminalSession?: (sessionId: string) => void;
  className?: string;
}

export const LocalHostHubCard: React.FC<LocalHostHubCardProps> = ({
  hostName = 'localhost',
  remoteEnv,
  localTerminals,
  isExpanded = false,
  onToggleExpand,
  onOpenTerminal,
  onOpenFileManager,
  onOpenAgentTui,
  onOpenTerminalSession,
  onCloseTerminalSession,
  className,
}) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);

  const osName = remoteEnv?.osVersion || remoteEnv?.osType;
  const osType = remoteEnv?.osType;
  const runningTerminals = localTerminals.filter((term) => term.running);
  const stateText =
    remoteEnv === undefined
      ? t('common.loading', 'Detecting...')
      : remoteEnv === null
        ? t('common.unknown', 'Unknown')
        : t('connections.panel.active', 'Active');

  const summary = `${runningTerminals.length} ${t('common.running', 'running')} / ${localTerminals.length} ${t('connections.panel.total', 'total')}`;

  return (
    <div
      className={cn('group', className)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div
        className={cn(
          'flex items-center gap-3 px-3 py-2 rounded-md transition-colors cursor-pointer',
          'hover:bg-theme-bg-hover',
          isExpanded && 'bg-theme-bg-hover'
        )}
        style={{ minHeight: 57 }}
        onClick={onToggleExpand}
      >
        <button
          className={cn(
            'shrink-0 w-4 h-4 flex items-center justify-center',
            !onToggleExpand && 'invisible'
          )}
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand?.();
          }}
        >
          {isExpanded ? (
            <ChevronDown className="w-3 h-3 text-theme-text-muted" />
          ) : (
            <ChevronRight className="w-3 h-3 text-theme-text-muted" />
          )}
        </button>

        <div className="shrink-0 w-[46px] h-[40px] flex items-center justify-center">
          {osType ? (
            <OsIcon osName={osName} osType={osType} size={32} />
          ) : (
            <div className="w-8 h-8 rounded bg-theme-bg-sunken flex items-center justify-center">
              <Terminal className="w-4 h-4 text-theme-text-muted" />
            </div>
          )}
        </div>

        <div className="flex-1 min-w-0 flex flex-col justify-center">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-theme-text truncate">
              {hostName}
            </span>
            <div className="flex items-center gap-1 shrink-0">
              <div className="w-2 h-2 rounded-full bg-emerald-500" />
            </div>
          </div>
          <span className="text-xs text-theme-text-muted truncate">{summary}</span>
        </div>

        <div className="hidden md:flex items-center gap-2 shrink-0 min-w-[140px]">
          {osName && (
            <div className="flex items-center gap-1.5">
              <OsIcon osName={osName} osType={osType} size={18} />
              <span className="text-xs text-theme-text-muted truncate max-w-[120px]">{osName}</span>
            </div>
          )}
          {!osName && (
            <span className="text-xs text-theme-text-muted">{stateText}</span>
          )}
        </div>

        <div
          className={cn(
            'flex items-center gap-0.5 shrink-0 transition-opacity duration-150',
            isHovered ? 'opacity-100' : 'opacity-[0.65]'
          )}
        >
          <ActionButton icon={<Terminal className="w-3.5 h-3.5" />} title={t('sessions.actions.new_terminal')} onClick={onOpenTerminal} />
          <ActionButton icon={<FolderOpen className="w-3.5 h-3.5" />} title={t('sidebar.panels.files')} onClick={onOpenFileManager} />
          <ActionButton icon={<Bot className="w-3.5 h-3.5" />} title={t('agent.tabTitle', 'Agent TUI')} onClick={onOpenAgentTui} />
          <ActionButton icon={<MoreHorizontal className="w-3.5 h-3.5" />} title={t('common.more')} />
        </div>
      </div>

      {isExpanded && (
        <div className="pl-[68px] pr-3 pb-2">
          <div className="border-l border-theme-border-subtle pl-3 space-y-1">
            {localTerminals.length > 0 && (
              <div className="space-y-0.5">
                {localTerminals.map((terminal, index) => (
                  <div
                    key={terminal.id}
                    className="flex items-center justify-between gap-2 px-2 py-1 rounded text-xs text-theme-text-muted hover:bg-theme-bg-hover hover:text-theme-text transition-colors"
                  >
                    <button
                      className="flex items-center gap-2 min-w-0 flex-1 text-left"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenTerminalSession?.(terminal.id);
                      }}
                    >
                      <Terminal className="w-3 h-3 shrink-0" />
                      <span className="truncate">{terminal.shell.label} #{index + 1}</span>
                      <span className={cn('w-1.5 h-1.5 rounded-full shrink-0', terminal.running ? 'bg-emerald-500' : 'bg-theme-text-muted')} />
                    </button>
                    {onCloseTerminalSession && (
                      <button
                        className="p-1 rounded hover:bg-theme-bg-elevated text-theme-text-muted hover:text-theme-text transition-colors"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseTerminalSession(terminal.id);
                        }}
                        title={t('sessions.actions.close')}
                      >
                        <Square className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {remoteEnv && (
              <div className="px-2 py-1 text-xs text-theme-text-muted space-y-0.5">
                {remoteEnv.kernel && <div>Kernel: {remoteEnv.kernel}</div>}
                {remoteEnv.arch && <div>Arch: {remoteEnv.arch}</div>}
                {remoteEnv.shell && <div>Shell: {remoteEnv.shell}</div>}
              </div>
            )}

            {remoteEnv === undefined && (
              <div className="px-2 py-1 text-xs text-theme-text-muted">
                {t('common.loading', 'Detecting...')}
              </div>
            )}

            {remoteEnv === null && (
              <div className="px-2 py-1 text-xs text-theme-text-muted">
                {t('common.unknown', 'Unknown environment')}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

const ActionButton: React.FC<{
  icon: React.ReactNode;
  title?: string;
  onClick?: (e: React.MouseEvent) => void;
}> = ({ icon, title, onClick }) => (
  <button
    onClick={(e) => {
      e.stopPropagation();
      onClick?.(e);
    }}
    title={title}
    className="p-1.5 rounded hover:bg-theme-bg-elevated text-theme-text-muted hover:text-theme-text transition-colors"
  >
    {icon}
  </button>
);
