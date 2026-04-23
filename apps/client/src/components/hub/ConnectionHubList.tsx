// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Connection Hub List - Main content area displaying connection cards
 *
 * Inspired by xpipe's StoreEntryListComp.
 */

import React, { useMemo, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Server, RefreshCw, Monitor } from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { useSessionTreeStore } from '../../store/sessionTreeStore';
import { useLocalTerminalStore } from '../../store/localTerminalStore';
import { ConnectionHubCard } from './ConnectionHubCard';
import { LocalTerminalHubCard } from './LocalTerminalHubCard';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { useToast } from '../../hooks/useToast';

export const ConnectionHubList: React.FC = () => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { connections, refreshConnections, setConnectionKeepAlive, disconnectSsh } = useAppStore();
  const createTab = useAppStore((s) => s.createTab);
  const createTerminalForNode = useSessionTreeStore((s) => s.createTerminalForNode);
  const localTerminals = useLocalTerminalStore((s) => s.terminals);
  const localTerminalStore = useLocalTerminalStore();
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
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

  const handleRefresh = async () => {
    setLoading(true);
    try {
      await refreshConnections();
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

  const activeCount = connectionList.filter((c) => c.state === 'active').length;
  const localRunningCount = localTerminalList.filter((t) => t.running).length;
  const totalCount = connectionList.length + localTerminalList.length;

  if (totalCount === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-theme-text-muted gap-3">
        <Server className="h-12 w-12 opacity-20" />
        <p className="text-sm">{t('connections.panel.no_connections')}</p>
        <Button variant="outline" size="sm" onClick={handleRefresh} disabled={loading} className="gap-2">
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
          {t('connections.panel.refresh')}
        </Button>
      </div>
    );
  }

  const handleOpenLocalTerminal = (sessionId: string) => {
    createTab('local_terminal', sessionId);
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
            {activeCount + localRunningCount} {t('connections.panel.active')} / {totalCount} {t('connections.panel.total')}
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
        {/* Local terminals */}
        {localTerminalList.length > 0 && (
          <div className="mb-1">
            <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold text-theme-text-muted uppercase tracking-wider">
              <Monitor className="w-3 h-3" />
              <span>{t('sidebar.panels.local_terminal', 'Local')}</span>
            </div>
            {localTerminalList.map((term) => (
              <LocalTerminalHubCard
                key={term.id}
                terminal={term}
                onOpenTerminal={() => handleOpenLocalTerminal(term.id)}
                onOpenSftp={() => createTab('file_manager')}
                onOpenAgentTui={() => handleOpenAgentTui('localhost')}
                onClose={() => handleCloseLocalTerminal(term.id)}
              />
            ))}
          </div>
        )}

        {/* SSH connections */}
        {connectionList.length > 0 && (
          <div className="mt-1">
            {localTerminalList.length > 0 && (
              <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold text-theme-text-muted uppercase tracking-wider">
                <Server className="w-3 h-3" />
                <span>{t('sidebar.panels.connections', 'Remote')}</span>
              </div>
            )}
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
