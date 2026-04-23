// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Connection Hub Card - Horizontal entry card inspired by xpipe's StandardStoreEntryComp
 *
 * Layout: Icon(46x40) | Name+Summary | OS Info | Action Buttons
 * Height: 57px (standard) / 37px (compact)
 *
 * Action buttons default opacity-65, full opacity on card hover.
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Terminal,
  FolderOpen,
  GitFork,
  MoreHorizontal,
  ChevronDown,
  ChevronRight,
  Plug,
  Unplug,
  RefreshCw,
  Bot,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { SshConnectionInfo, SshConnectionState, RemoteEnvInfo } from '../../types';
import { OsIcon } from '../ui/OsIcon';

// ─── Props ───

export interface ConnectionHubCardProps {
  connection: SshConnectionInfo;
  remoteEnv?: RemoteEnvInfo;
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  onOpenTerminal?: () => void;
  onOpenSftp?: () => void;
  onOpenForwards?: () => void;
  onToggleKeepAlive?: () => void;
  onDisconnect?: () => void;
  onReconnect?: () => void;
  onOpenAgentTui?: () => void;
  className?: string;
}

// ─── State formatting ───

function formatState(state: SshConnectionState): {
  text: string;
  dotClass: string;
  textClass: string;
} {
  if (typeof state === 'object' && 'error' in state) {
    return { text: 'Error', dotClass: 'bg-red-500', textClass: 'text-red-400' };
  }
  switch (state) {
    case 'connecting':
      return { text: 'Connecting', dotClass: 'bg-blue-500 animate-pulse', textClass: 'text-blue-400' };
    case 'active':
      return { text: 'Active', dotClass: 'bg-emerald-500', textClass: 'text-emerald-400' };
    case 'idle':
      return { text: 'Idle', dotClass: 'bg-amber-500', textClass: 'text-amber-400' };
    case 'link_down':
      return { text: 'Link Down', dotClass: 'bg-orange-500 animate-pulse', textClass: 'text-orange-400' };
    case 'reconnecting':
      return { text: 'Reconnecting', dotClass: 'bg-blue-500 animate-pulse', textClass: 'text-blue-400' };
    case 'disconnecting':
      return { text: 'Disconnecting', dotClass: 'bg-orange-400', textClass: 'text-orange-400' };
    case 'disconnected':
      return { text: 'Disconnected', dotClass: 'bg-theme-text-muted', textClass: 'text-theme-text-muted' };
    default:
      return { text: String(state), dotClass: 'bg-theme-text-muted', textClass: 'text-theme-text-muted' };
  }
}

// ─── Component ───

export const ConnectionHubCard: React.FC<ConnectionHubCardProps> = ({
  connection,
  remoteEnv,
  isExpanded = false,
  onToggleExpand,
  onOpenTerminal,
  onOpenSftp,
  onOpenForwards,
  onToggleKeepAlive,
  onDisconnect,
  onReconnect,
  onOpenAgentTui,
  className,
}) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);

  const { text: stateText, dotClass, textClass } = formatState(connection.state);
  const isConnected = connection.state === 'active' || connection.state === 'idle';
  const isDisconnected = connection.state === 'disconnected' || (typeof connection.state === 'object' && 'error' in connection.state);

  const displayName = `${connection.username}@${connection.host}`;
  const summary = connection.port !== 22 ? `${displayName}:${connection.port}` : displayName;

  const osName = remoteEnv?.osVersion || remoteEnv?.osType;
  const osType = remoteEnv?.osType;

  return (
    <div
      className={cn('group', className)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      {/* Main card row */}
      <div
        className={cn(
          'flex items-center gap-3 px-3 py-2 rounded-md transition-colors cursor-pointer',
          'hover:bg-theme-bg-hover',
          isExpanded && 'bg-theme-bg-hover'
        )}
        style={{ minHeight: 57 }}
        onClick={onToggleExpand}
      >
        {/* Expand toggle (if has children/terminals) */}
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

        {/* OS / Connection type icon */}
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
              {connection.host}
            </span>
            {/* Status dot inline */}
            <div className="flex items-center gap-1 shrink-0">
              <div className={cn('w-2 h-2 rounded-full', dotClass)} />
            </div>
          </div>
          <span className="text-xs text-theme-text-muted truncate">{summary}</span>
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
            <span className={cn('text-xs', textClass)}>{stateText}</span>
          )}
        </div>

        {/* Action buttons */}
        <div
          className={cn(
            'flex items-center gap-0.5 shrink-0 transition-opacity duration-150',
            isHovered ? 'opacity-100' : 'opacity-[0.65]'
          )}
        >
          {isConnected && (
            <>
              <ActionButton icon={<Terminal className="w-3.5 h-3.5" />} title={t('sessions.actions.new_terminal')} onClick={onOpenTerminal} />
              <ActionButton icon={<FolderOpen className="w-3.5 h-3.5" />} title={t('sessions.actions.sftp_explorer')} onClick={onOpenSftp} />
              <ActionButton icon={<GitFork className="w-3.5 h-3.5" />} title={t('sessions.actions.port_forwarding')} onClick={onOpenForwards} />
              <ActionButton icon={<Bot className="w-3.5 h-3.5" />} title={t('agent.tabTitle', 'Agent TUI')} onClick={onOpenAgentTui} />
            </>
          )}
          {isDisconnected && onReconnect && (
            <ActionButton icon={<RefreshCw className="w-3.5 h-3.5" />} title={t('sessions.actions.reconnect')} onClick={onReconnect} />
          )}
          {isConnected && onDisconnect && (
            <ActionButton icon={<Unplug className="w-3.5 h-3.5" />} title={t('sessions.actions.disconnect')} onClick={onDisconnect} />
          )}
          {!isConnected && !isDisconnected && onToggleKeepAlive && (
            <ActionButton
              icon={<Plug className="w-3.5 h-3.5" />}
              title={t('sessions.actions.connect')}
              onClick={onToggleKeepAlive}
            />
          )}
          {/* More menu */}
          <ActionButton icon={<MoreHorizontal className="w-3.5 h-3.5" />} title={t('common.more')} />
        </div>
      </div>

      {/* Expanded content */}
      {isExpanded && (
        <div className="pl-[68px] pr-3 pb-2">
          <div className="border-l border-theme-border-subtle pl-3 space-y-1">
            {/* Terminals */}
            {connection.terminalIds.length > 0 && (
              <div className="space-y-0.5">
                {connection.terminalIds.map((tid, idx) => (
                  <div
                    key={tid}
                    className="flex items-center gap-2 px-2 py-1 rounded text-xs text-theme-text-muted hover:bg-theme-bg-hover hover:text-theme-text cursor-pointer transition-colors"
                  >
                    <Terminal className="w-3 h-3" />
                    <span>Terminal #{idx + 1}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Remote env details */}
            {remoteEnv && (
              <div className="px-2 py-1 text-xs text-theme-text-muted space-y-0.5">
                {remoteEnv.kernel && <div>Kernel: {remoteEnv.kernel}</div>}
                {remoteEnv.arch && <div>Arch: {remoteEnv.arch}</div>}
                {remoteEnv.shell && <div>Shell: {remoteEnv.shell}</div>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ─── Action Button sub-component ───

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
