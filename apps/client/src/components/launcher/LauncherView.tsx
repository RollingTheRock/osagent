// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, FolderTree, Search, Server, Shield, TerminalSquare, UserRound, Wrench } from 'lucide-react';
import { Input } from '../ui/input';
import { Button } from '../ui/button';
import { cn } from '../../lib/utils';
import { useTabBgActive } from '../../hooks/useTabBackground';
import { useAppStore } from '../../store/appStore';
import { useToast } from '../../hooks/useToast';
import type { ConnectionInfo } from '../../types';
import { connectToSaved } from '../../lib/connectToSaved';

type TreeKey = 'connections' | 'identities' | 'scripts';

type LauncherCard = {
  id: string;
  name: string;
  endpoint: string;
  group: string;
  tags: string[];
  source: 'real' | 'mock';
  connection?: ConnectionInfo;
};

const MOCK_CARDS: LauncherCard[] = [
  {
    id: 'mock-1',
    name: 'prod-gateway',
    endpoint: 'ops@10.10.1.20:22',
    group: 'Production',
    tags: ['Shell Environments', 'Bastion'],
    source: 'mock',
  },
  {
    id: 'mock-2',
    name: 'staging-api-01',
    endpoint: 'deploy@10.20.8.11:22',
    group: 'Staging',
    tags: ['Shell Environments', 'API'],
    source: 'mock',
  },
  {
    id: 'mock-3',
    name: 'analytics-jump',
    endpoint: 'data@10.30.0.7:22',
    group: 'Data',
    tags: ['Shell Environments', 'Tunnel'],
    source: 'mock',
  },
];

export const LauncherView: React.FC = () => {
  const { t } = useTranslation();
  const bgActive = useTabBgActive('launcher');
  const { toast } = useToast();
  const savedConnections = useAppStore((s) => s.savedConnections);
  const loadSavedConnections = useAppStore((s) => s.loadSavedConnections);
  const createTab = useAppStore((s) => s.createTab);
  const toggleModal = useAppStore((s) => s.toggleModal);
  const openConnectionEditor = useAppStore((s) => s.openConnectionEditor);

  const [query, setQuery] = useState('');
  const [activeTree, setActiveTree] = useState<TreeKey>('connections');
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (savedConnections.length === 0) {
      loadSavedConnections();
    }
  }, [loadSavedConnections, savedConnections.length]);

  const filteredConnections = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return savedConnections;
    return savedConnections.filter((conn) => {
      return conn.name.toLowerCase().includes(q)
        || conn.host.toLowerCase().includes(q)
        || conn.username.toLowerCase().includes(q)
        || (conn.group ?? '').toLowerCase().includes(q)
        || conn.tags.some((tag) => tag.toLowerCase().includes(q));
    });
  }, [query, savedConnections]);

  const cards = useMemo<LauncherCard[]>(() => {
    if (filteredConnections.length === 0) {
      return MOCK_CARDS;
    }
    return filteredConnections.map((conn) => ({
      id: conn.id,
      name: conn.name || `${conn.username}@${conn.host}`,
      endpoint: `${conn.username}@${conn.host}:${conn.port}`,
      group: conn.group ?? 'Ungrouped',
      tags: conn.tags.length > 0 ? conn.tags : ['Shell Environments'],
      source: 'real',
      connection: conn,
    }));
  }, [filteredConnections]);

  const treeItems = useMemo(() => {
    const identities = new Set(savedConnections.map((conn) => conn.username));
    return [
      { key: 'connections' as const, label: 'Connections', count: savedConnections.length, icon: FolderTree },
      { key: 'identities' as const, label: 'Identities', count: identities.size, icon: UserRound },
      { key: 'scripts' as const, label: 'Scripts', count: 3, icon: Wrench },
    ];
  }, [savedConnections]);

  const toggleCardExpand = useCallback((id: string) => {
    setExpandedCards((state) => ({ ...state, [id]: !state[id] }));
  }, []);

  const handleConnect = useCallback(async (connection: ConnectionInfo) => {
    await connectToSaved(connection.id, {
      createTab: (type, sessionId) => createTab(type, sessionId),
      toast,
      t,
      onError: openConnectionEditor,
    });
  }, [createTab, openConnectionEditor, t, toast]);

  return (
    <div className={`h-full p-4 ${bgActive ? '' : 'bg-theme-bg'}`} data-bg-active={bgActive || undefined}>
      <div className="h-full rounded-xl border border-theme-border bg-theme-bg-panel overflow-hidden">
        <div className="flex h-full min-h-0">
          <aside className="w-64 shrink-0 border-r border-theme-border bg-theme-bg px-3 py-4">
            <div className="text-xs uppercase tracking-[0.2em] text-theme-text-muted px-2 mb-4">Workspace</div>
            <div className="space-y-1">
              {treeItems.map((item) => {
                const Icon = item.icon;
                const selected = activeTree === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setActiveTree(item.key)}
                    className={cn(
                      'w-full flex items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors',
                      selected ? 'bg-theme-bg-hover text-theme-text' : 'text-theme-text-muted hover:bg-theme-bg-hover/60'
                    )}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="text-sm flex-1">{item.label}</span>
                    <span className="text-[11px] text-theme-text-muted tabular-nums">{item.count}</span>
                  </button>
                );
              })}
            </div>

            <div className="mt-6 border-t border-theme-border pt-4">
              <div className="text-[11px] uppercase tracking-wider text-theme-text-muted px-2 mb-2">
                Shell Environments
              </div>
              <div className="space-y-1">
                {['Default shell', 'Safe shell', 'Read-only shell'].map((label) => (
                  <div key={label} className="px-2 py-1.5 text-xs text-theme-text-muted rounded-md bg-theme-bg-hover/40">
                    {label}
                  </div>
                ))}
              </div>
            </div>
          </aside>

          <main className="flex-1 min-w-0 min-h-0 flex flex-col bg-theme-bg">
            <div className="px-5 py-4 border-b border-theme-border bg-theme-bg-panel/70">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-full max-w-md">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-theme-text-muted" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('launcher.search', 'Search hosts, identities, scripts...')}
                    className="pl-8 h-9"
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => toggleModal('newConnection', true)}
                >
                  {t('sidebar.tooltips.new_connection', 'New Connection')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => createTab('session_manager')}
                >
                  {t('tabs.session_manager', 'Session Manager')}
                </Button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto min-h-0 p-4 space-y-3">
              {cards.map((card) => {
                const expanded = expandedCards[card.id] ?? false;
                const hasRealSource = card.source === 'real' && !!card.connection;
                return (
                  <div
                    key={card.id}
                    className="rounded-lg border border-theme-border bg-theme-bg-panel/70 px-4 py-3"
                  >
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5 h-9 w-9 rounded-md bg-theme-bg-hover flex items-center justify-center shrink-0">
                        <Server className="h-4 w-4 text-theme-text-muted" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-theme-text truncate">{card.name}</div>
                        <div className="text-xs text-theme-text-muted mt-0.5 truncate">{card.endpoint}</div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          <span className="px-2 py-0.5 rounded bg-theme-bg text-[11px] text-theme-text-muted border border-theme-border">
                            {card.group}
                          </span>
                          {card.tags.slice(0, 2).map((tag) => (
                            <span key={`${card.id}-${tag}`} className="px-2 py-0.5 rounded bg-theme-bg text-[11px] text-theme-text-muted border border-theme-border">
                              {tag}
                            </span>
                          ))}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        onClick={() => {
                          if (card.connection) {
                            void handleConnect(card.connection);
                          }
                        }}
                        disabled={!hasRealSource}
                      >
                        {hasRealSource ? t('connections.connect', 'Connect') : t('common.preview', 'Preview')}
                      </Button>
                    </div>

                    <button
                      type="button"
                      onClick={() => toggleCardExpand(card.id)}
                      className="w-full mt-3 pt-2 border-t border-theme-border flex items-center gap-2 text-xs text-theme-text-muted hover:text-theme-text transition-colors"
                    >
                      {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      <span>Shell environments</span>
                      <Shield className="h-3.5 w-3.5 ml-auto" />
                    </button>

                    {expanded && (
                      <div className="mt-2 space-y-1">
                        <div className="rounded-md border border-theme-border bg-theme-bg px-2.5 py-1.5 text-xs text-theme-text-muted">
                          Default shell · interactive
                        </div>
                        <div className="rounded-md border border-theme-border bg-theme-bg px-2.5 py-1.5 text-xs text-theme-text-muted">
                          Terminal tools · elevated isolation
                        </div>
                        <div className="rounded-md border border-theme-border bg-theme-bg px-2.5 py-1.5 text-xs text-theme-text-muted">
                          Script runner · non-interactive
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {cards.length === 0 && (
                <div className="h-full flex items-center justify-center text-sm text-theme-text-muted">
                  <TerminalSquare className="h-4 w-4 mr-2" />
                  No hosts yet
                </div>
              )}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
};
