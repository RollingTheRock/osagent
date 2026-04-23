// Copyright (C) 2026 RollingTheRock
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Connection Hub List - Main content area displaying connection cards
 *
 * Inspired by xpipe's StoreEntryListComp.
 */

import React, { useMemo, useState, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Server, RefreshCw, Monitor } from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { useSessionTreeStore } from '../../store/sessionTreeStore';
import { useLocalTerminalStore } from '../../store/localTerminalStore';
import { ConnectionHubCard } from './ConnectionHubCard';
import { LocalHostHubCard } from './LocalHostHubCard';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { useToast } from '../../hooks/useToast';
import { api } from '../../lib/api';
import { RemoteEnvInfo } from '../../types';

export const ConnectionHubList: React.FC = () => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { connections, refreshConnections, setConnectionKeepAlive, disconnectSsh } = useAppStore();
  const createTab = useAppStore((s) => s.createTab);
  const createTerminalForNode = useSessionTreeStore((s) => s.createTerminalForNode);
  const localTerminals = useLocalTerminalStore((s) => s.terminals);
  const localTerminalStore = useLocalTerminalStore();
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [localHostExpanded, setLocalHostExpanded] = useState(false);
  const [localEnv, setLocalEnv] = useState<RemoteEnvInfo | null | undefined>(undefined);
  const [loading, setLoading] = React.useState(false);

  const connectionList = useMemo(() => {
    return Array.from(connections.values()); //.filter((c) => c.state !== 'disconnected');
  }, [connections]);

  const localTerminalList = useMemo(() => {
    return Array.from(localTerminals.values());
  }, [localTerminals]);

  const toggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const loadLocalEnvironment = useCallback(async () => {
    setLocalEnv(undefined);
    try {
      const env = await api.localGetEnvironment();
      setLocalEnv(env);
    } catch (error) {
      console.warn('Failed to detect local environment:', error);
      setLocalEnv(null);
    }
  }, []);

  useEffect(() => {
    void loadLocalEnvironment();
  }, [loadLocalEnvironment]);

  const handleRefresh = async () => {
    setLoading(true);
    try {
      await Promise.allSettled([refreshConnections(), loadLocalEnvironment()]);
    } finally {
      setLoading(false);
    }
  };

  const handleOpenTerminal = async (connectionId: string) => {
    try {
      const conn = connections.get(connectionId);
      if (!conn) return;

      // Try to use existing terminal session
      if (conn.terminalIds.length > 0) {
        createTab('terminal', conn.terminalIds[0]);
        return;
      }

      // Need to find the associated node and create a terminal
      const nodes = useSessionTreeStore.getState().nodes;
      const node = nodes.find((n) => n.runtime?.connectionId === connectionId || n.sshConnectionId === connectionId);
      if (node) {
        const terminalId = await createTerminalForNode(node.id, 0, 0);
        createTab('terminal', terminalId);
      }
    } catch (err) {
      console.error('Failed to open terminal:', err);
      toast({
        title: t('connections.errors.open_terminal'),
        description: String(err),
        variant: 'error',
      });
    }
  };

  const handleOpenSftp = (connectionId: string) => {
    const conn = connections.get(connectionId);
    if (!conn || conn.terminalIds.length === 0) return;
    // Find nodeId from sessionTree
    const nodes = useSessionTreeStore.getState().nodes;
    const node = nodes.find((n) => n.runtime?.connectionId === connectionId || n.sshConnectionId === connectionId);
    createTab('sftp', conn.terminalIds[0], { nodeId: node?.id });
  };

  const handleOpenForwards = (connectionId: string) => {
    const conn = connections.get(connectionId);
    if (!conn || conn.terminalIds.length === 0) return;
    const nodes = useSessionTreeStore.getState().nodes;
    const node = nodes.find((n) => n.runtime?.connectionId === connectionId || n.sshConnectionId === connectionId);
    createTab('forwards', conn.terminalIds[0], { nodeId: node?.id });
  };

  const handleToggleKeepAlive = async (connectionId: string, current: boolean) => {
    try {
      await setConnectionKeepAlive(connectionId, !current);
    } catch (error) {
      console.error('Failed to set keep alive:', error);
    }
  };

  const handleDisconnect = async (connectionId: string) => {
    try {
      await disconnectSsh(connectionId);
    } catch (err) {
      console.error('Failed to disconnect:', err);
    }
  };

  const handleOpenAgentTui = (host: string) => {
    createTab('osagent_tui', undefined, { metadata: { defaultHost: host } });
  };

  const activeCount = connectionList.filter((c) => c.state === 'active').length + 1;
  const totalCount = connectionList.length + 1;

  const handleOpenLocalTerminal = async (sessionId?: string) => {
    if (sessionId) {
      createTab('local_terminal', sessionId);
      return;
    }

    const runningTerminal = localTerminalList.find((term) => term.running);
    if (runningTerminal) {
      createTab('local_terminal', runningTerminal.id);
      return;
    }

    try {
      const created = await localTerminalStore.createTerminal();
      createTab('local_terminal', created.id);
    } catch (error) {
      console.error('Failed to create local terminal:', error);
      toast({
        title: t('local_shell.toast.create_failed', 'Failed to create local terminal'),
        description: String(error),
        variant: 'error',
      });
    }
  };

  const handleCloseLocalTerminal = async (sessionId: string) => {
    try {
      await localTerminalStore.closeTerminal(sessionId);
    } catch (err) {
      console.error('Failed to close local terminal:', err);
    }
  };

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-theme-border-subtle">
        <div>
          <h2 className="text-base font-semibold text-theme-text">{t('connections.panel.title')}</h2>
          <p className="text-xs text-theme-text-muted mt-0.5">
            {activeCount} {t('connections.panel.active')} / {totalCount} {t('connections.panel.total')}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={handleRefresh}
          disabled={loading}
          className="gap-2 h-8"
        >
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          {t('connections.panel.refresh')}
        </Button>
      </div>

      {/* Card list */}
      <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
        {/* Local host */}
        <div className="mb-1">
          <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold text-theme-text-muted uppercase tracking-wider">
            <Monitor className="w-3 h-3" />
            <span>{t('connections.hub.local_host', 'Local Host')}</span>
          </div>
          <LocalHostHubCard
            hostName="localhost"
            remoteEnv={localEnv}
            localTerminals={localTerminalList}
            isExpanded={localHostExpanded}
            onToggleExpand={() => setLocalHostExpanded((prev) => !prev)}
            onOpenTerminal={() => void handleOpenLocalTerminal()}
            onOpenFileManager={() => createTab('file_manager')}
            onOpenAgentTui={() => handleOpenAgentTui('localhost')}
            onOpenTerminalSession={(sessionId) => void handleOpenLocalTerminal(sessionId)}
            onCloseTerminalSession={(sessionId) => void handleCloseLocalTerminal(sessionId)}
          />
        </div>

        {/* SSH connections */}
        {connectionList.length > 0 && (
          <div className="mt-1">
            <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold text-theme-text-muted uppercase tracking-wider">
              <Server className="w-3 h-3" />
              <span>{t('sidebar.panels.connections', 'Remote')}</span>
            </div>
            {connectionList.map((conn) => (
              <ConnectionHubCard
                key={conn.id}
                connection={conn}
                remoteEnv={conn.remoteEnv}
                isExpanded={expandedIds.has(conn.id)}
                onToggleExpand={() => toggleExpand(conn.id)}
                onOpenTerminal={() => handleOpenTerminal(conn.id)}
                onOpenSftp={() => handleOpenSftp(conn.id)}
                onOpenForwards={() => handleOpenForwards(conn.id)}
                onOpenAgentTui={() => handleOpenAgentTui(conn.host)}
                onToggleKeepAlive={() => handleToggleKeepAlive(conn.id, conn.keepAlive)}
                onDisconnect={() => handleDisconnect(conn.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
