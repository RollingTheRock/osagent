// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Local Terminal Hub Card - Horizontal entry card for local terminal sessions
 *
 * Same layout as ConnectionHubCard but for local terminals.
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Terminal,
  FolderOpen,
  Square,
  Play,
  MoreHorizontal,
  Bot,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { LocalTerminalInfo } from '../../types';
import { OsIcon } from '../ui/OsIcon';

export interface LocalTerminalHubCardProps {
  terminal: LocalTerminalInfo;
  onOpenTerminal?: () => void;
  onOpenSftp?: () => void;
  onOpenAgentTui?: () => void;
  onClose?: () => void;
  className?: string;
}

export const LocalTerminalHubCard: React.FC<LocalTerminalHubCardProps> = ({
  terminal,
  onOpenTerminal,
  onOpenSftp,
  onOpenAgentTui,
  onClose,
  className,
}) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);

  const remoteEnv = terminal.remoteEnv;
  const osName = remoteEnv?.osVersion || remoteEnv?.osType;
  const osType = remoteEnv?.osType;
  const shellLabel = terminal.shell.label;
  const isRunning = terminal.running;

  return (
    <div
      className={cn('group', className)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div
        className={cn(
          'flex items-center gap-3 px-3 py-2 rounded-md transition-colors cursor-pointer',
          'hover:bg-theme-bg-hover'
        )}
        style={{ minHeight: 57 }}
        onClick={onOpenTerminal}
      >
        {/* OS icon */}
        <div className="shrink-0 w-[46px] h-[40px] flex items-center justify-center">
          {osType ? (
            <OsIcon osName={osName} osType={osType} size={32} />
          ) : (
            <div className="w-8 h-8 rounded bg-theme-bg-sunken flex items-center justify-center">
              <Terminal className="w-4 h-4 text-theme-text-muted" />
            </div>
          )}
        </div>

        {/* Name + summary */}
        <div className="flex-1 min-w-0 flex flex-col justify-center">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-theme-text truncate">
              {t('local_shell.title', 'Local Terminal')}
            </span>
            <div className="flex items-center gap-1 shrink-0">
              <div className={cn('w-2 h-2 rounded-full', isRunning ? 'bg-emerald-500' : 'bg-theme-text-muted')} />
            </div>
          </div>
          <span className="text-xs text-theme-text-muted truncate">{shellLabel}</span>
        </div>

        {/* OS Info area */}
        <div className="hidden md:flex items-center gap-2 shrink-0 min-w-[140px]">
          {osName && (
            <div className="flex items-center gap-1.5">
              <OsIcon osName={osName} osType={osType} size={18} />
              <span className="text-xs text-theme-text-muted truncate max-w-[120px]">{osName}</span>
            </div>
          )}
          {!osName && (
            <span className="text-xs text-theme-text-muted">{isRunning ? 'Running' : 'Stopped'}</span>
          )}
        </div>

        {/* Action buttons */}
        <div
          className={cn(
            'flex items-center gap-0.5 shrink-0 transition-opacity duration-150',
            isHovered ? 'opacity-100' : 'opacity-[0.65]'
          )}
        >
          {isRunning && onOpenTerminal && (
            <ActionButton icon={<Play className="w-3.5 h-3.5" />} title={t('sessions.actions.open_terminal')} onClick={onOpenTerminal} />
          )}
          {isRunning && onOpenSftp && (
            <ActionButton icon={<FolderOpen className="w-3.5 h-3.5" />} title={t('sidebar.panels.files')} onClick={onOpenSftp} />
          )}
          {onOpenAgentTui && (
            <ActionButton icon={<Bot className="w-3.5 h-3.5" />} title={t('agent.tabTitle', 'Agent TUI')} onClick={onOpenAgentTui} />
          )}
          {onClose && (
            <ActionButton icon={<Square className="w-3.5 h-3.5" />} title={t('sessions.actions.close')} onClick={onClose} />
          )}
          <ActionButton icon={<MoreHorizontal className="w-3.5 h-3.5" />} title={t('common.more')} />
        </div>
      </div>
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
