// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Left Sidebar - xpipe-style category navigation panel
 *
 * Structure (top to bottom):
 * - Overview bar (title + sort buttons)
 * - Filter search bar
 * - Connection categories
 * - Saved categories
 * - Agent section (bottom)
 */

import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ChevronRight,
  Search,
  Settings2,
  Folder,
  Link2,
  LayoutList,
  Bot,
  Send,
  Plus,
} from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { useSessionTreeStore } from '../../store/sessionTreeStore';

import { cn } from '../../lib/utils';


// ─── Types ───

interface CategoryDef {
  id: string;
  label: string;
  count: number;
  icon?: React.ReactNode;
  children?: CategoryDef[];
}

// ─── Sort Buttons ───

const SortButton = ({
  active,
  onClick,
  children,
}: {
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) => (
  <button
    onClick={onClick}
    className={cn(
      'p-1 rounded hover:bg-theme-bg-hover transition-opacity',
      active ? 'opacity-100 text-theme-text' : 'opacity-40 text-theme-text-muted'
    )}
  >
    {children}
  </button>
);

// ─── Category Item ───

const CategoryItem: React.FC<{
  category: CategoryDef;
  depth?: number;
  selectedId: string | null;
  expandedIds: Set<string>;
  onSelect: (id: string) => void;
  onToggleExpand: (id: string) => void;
}> = ({ category, depth = 0, selectedId, expandedIds, onSelect, onToggleExpand }) => {
  const isExpanded = expandedIds.has(category.id);
  const isSelected = selectedId === category.id;
  const hasChildren = (category.children?.length ?? 0) > 0;

  return (
    <div>
      <button
        onClick={() => onSelect(category.id)}
        className={cn(
          'w-full flex items-center gap-1.5 px-2 py-1 rounded-md text-sm transition-colors group',
          'hover:bg-theme-bg-hover',
          isSelected && 'bg-theme-bg-hover font-medium'
        )}
        style={{ paddingLeft: `${8 + depth * 16}px` }}
      >
        {/* Expand toggle */}
        <span
          className={cn(
            'w-4 h-4 flex items-center justify-center shrink-0',
            !hasChildren && 'invisible'
          )}
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand(category.id);
          }}
        >
          {isExpanded ? (
            <ChevronDown className="w-3 h-3 text-theme-text-muted" />
          ) : (
            <ChevronRight className="w-3 h-3 text-theme-text-muted" />
          )}
        </span>

        {/* Icon */}
        <span className="shrink-0 text-theme-text-muted">
          {category.icon ?? <Folder className="w-3.5 h-3.5" />}
        </span>

        {/* Name */}
        <span className={cn('truncate flex-1 text-left', isSelected ? 'text-theme-text' : 'text-theme-text-muted')}>
          {category.label}
        </span>

        {/* Count */}
        <span className="text-xs text-theme-text-muted font-mono shrink-0">
          [{category.count}]
        </span>

        {/* Settings button (hover only) */}
        <span className="opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
          <Settings2 className="w-3 h-3 text-theme-text-muted hover:text-theme-text" />
        </span>
      </button>

      {/* Children */}
      {isExpanded &&
        category.children?.map((child) => (
          <CategoryItem
            key={child.id}
            category={child}
            depth={depth + 1}
            selectedId={selectedId}
            expandedIds={expandedIds}
            onSelect={onSelect}
            onToggleExpand={onToggleExpand}
          />
        ))}
    </div>
  );
};

// ─── Main Component ───

export const LeftSidebar = () => {
  const { t } = useTranslation();

  const connections = useAppStore((s) => s.connections);
  const savedConnections = useAppStore((s) => s.savedConnections);
  const groups = useAppStore((s) => s.groups);

  const treeNodes = useSessionTreeStore((s) => s.nodes);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>('conn-all');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set(['conn', 'saved']));
  const [sortMode, setSortMode] = useState<'date' | 'alpha' | 'index'>('date');
  const [agentInput, setAgentInput] = useState('');

  // ─── Data computation ───

  const connectionList = useMemo(() => Array.from(connections.values()), [connections]);

  const activeCount = connectionList.filter((c) => c.state === 'active').length;
  const idleCount = connectionList.filter((c) => c.state === 'idle').length;
  const disconnectedCount = connectionList.filter((c) => c.state === 'disconnected').length;

  const connectionCategories: CategoryDef = useMemo(
    () => ({
      id: 'conn',
      label: t('sidebar.panels.connections', 'Connections'),
      count: connectionList.length,
      icon: <Link2 className="w-3.5 h-3.5" />,
      children: [
        { id: 'conn-all', label: t('connections.all', 'All Connections'), count: connectionList.length },
        { id: 'conn-active', label: t('connections.active', 'Active'), count: activeCount },
        { id: 'conn-idle', label: t('connections.idle', 'Idle'), count: idleCount },
        { id: 'conn-disconnected', label: t('connections.disconnected', 'Disconnected'), count: disconnectedCount },
      ],
    }),
    [connectionList.length, activeCount, idleCount, disconnectedCount, t]
  );

  const savedCategories: CategoryDef = useMemo(() => {
    const groupCounts = new Map<string, number>();
    for (const conn of savedConnections) {
      const g = conn.group || 'default';
      groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
    }

    const children: CategoryDef[] = [
      { id: 'saved-all', label: t('saved.all', 'All Saved'), count: savedConnections.length },
    ];

    for (const group of groups) {
      children.push({
        id: `saved-${group}`,
        label: group,
        count: groupCounts.get(group) || 0,
      });
    }

    // Add default group if not in groups list
    if ((groupCounts.get('default') || 0) > 0 && !groups.includes('default')) {
      children.push({
        id: 'saved-default',
        label: t('saved.default', 'Default'),
        count: groupCounts.get('default') || 0,
      });
    }

    return {
      id: 'saved',
      label: t('sidebar.panels.saved', 'Saved'),
      count: savedConnections.length,
      icon: <LayoutList className="w-3.5 h-3.5" />,
      children,
    };
  }, [savedConnections, groups, t]);

  const agentNodes = useMemo(
    () =>
      treeNodes.filter(
        (n) => n.runtime?.status === 'connected' || n.runtime?.status === 'active'
      ),
    [treeNodes]
  );

  // ─── Handlers ───

  const toggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const handleAgentSend = () => {
    if (!agentInput.trim()) return;
    // TODO: wire to actual agent store
    setAgentInput('');
  };

  // ─── Render ───

  return (
    <div className="flex flex-col h-full w-[240px] bg-theme-bg-panel border-r border-theme-border shrink-0">
      {/* Overview bar */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-theme-border-subtle">
        <span className="text-sm font-semibold text-theme-text">{t('sidebar.hub', 'Hub')}</span>
        <div className="flex items-center gap-0.5">
          <SortButton active={sortMode === 'date'} onClick={() => setSortMode('date')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 6h18M3 12h12M3 18h6"/></svg>
          </SortButton>
          <SortButton active={sortMode === 'alpha'} onClick={() => setSortMode('alpha')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 7h4M4 17h8m-8-5h12"/><path d="m15 15 3 3 3-3M15 9l3-3 3 3"/></svg>
          </SortButton>
          <SortButton active={sortMode === 'index'} onClick={() => setSortMode('index')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 6h2M4 12h4M4 18h6"/><path d="m16 15 3 3 3-3M16 9l3-3 3 3"/></svg>
          </SortButton>
        </div>
      </div>

      {/* New connection button */}
      <div className="px-3 py-2 border-b border-theme-border-subtle">
        <button
          onClick={() => useAppStore.getState().toggleModal('newConnection', true)}
          className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-theme-bg-sunken border border-theme-border-subtle hover:border-theme-border-muted hover:bg-theme-bg-hover transition-colors text-xs text-theme-text-muted hover:text-theme-text"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t('sidebar.new_connection', 'New Connection')}</span>
        </button>
      </div>

      {/* Filter bar */}
      <div className="px-3 py-2 border-b border-theme-border-subtle">
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-theme-text-muted" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('sidebar.search', 'Search connections...')}
            className="w-full bg-theme-bg-sunken border border-theme-border-subtle rounded-md pl-7 pr-2 py-1 text-xs text-theme-text placeholder:text-theme-text-muted focus:outline-none focus:border-theme-border-muted transition-colors"
          />
        </div>
      </div>

      {/* Categories scroll area */}
      <div className="flex-1 overflow-y-auto py-2 space-y-1">
        {/* Connection categories */}
        <CategoryItem
          category={connectionCategories}
          selectedId={selectedCategoryId}
          expandedIds={expandedIds}
          onSelect={setSelectedCategoryId}
          onToggleExpand={toggleExpand}
        />

        {/* Saved categories */}
        <CategoryItem
          category={savedCategories}
          selectedId={selectedCategoryId}
          expandedIds={expandedIds}
          onSelect={setSelectedCategoryId}
          onToggleExpand={toggleExpand}
        />
      </div>

      {/* Agent section */}
      <div className="border-t border-theme-border-subtle p-2 space-y-2">
        <div className="flex items-center gap-1.5 px-1">
          <Bot className="w-3.5 h-3.5 text-theme-accent" />
          <span className="text-xs font-semibold text-theme-text">Agent</span>
        </div>

        {/* Node list */}
        <div className="space-y-0.5">
          {agentNodes.slice(0, 4).map((node) => (
            <button
              key={node.id}
              className="w-full flex items-center gap-1.5 px-2 py-1 rounded text-xs text-theme-text-muted hover:bg-theme-bg-hover hover:text-theme-text transition-colors"
            >
              <span
                className={cn(
                  'w-1.5 h-1.5 rounded-full shrink-0',
                  node.runtime.status === 'active' ? 'bg-emerald-500' : 'bg-theme-text-muted'
                )}
              />
              <span className="truncate flex-1 text-left">{node.displayName || `${node.username}@${node.host}`}</span>
            </button>
          ))}
          {agentNodes.length === 0 && (
            <div className="px-2 py-1 text-xs text-theme-text-muted italic">No active nodes</div>
          )}
        </div>

        {/* Quick input */}
        <div className="relative">
          <input
            type="text"
            value={agentInput}
            onChange={(e) => setAgentInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleAgentSend();
            }}
            placeholder="Ask agent..."
            className="w-full bg-theme-bg-sunken border border-theme-border-subtle rounded-md pl-2 pr-7 py-1 text-xs text-theme-text placeholder:text-theme-text-muted focus:outline-none focus:border-theme-border-muted transition-colors"
          />
          <button
            onClick={handleAgentSend}
            disabled={!agentInput.trim()}
            className={cn(
              'absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded transition-colors',
              agentInput.trim() ? 'text-theme-accent hover:bg-theme-bg-hover' : 'text-theme-text-muted'
            )}
          >
            <Send className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  );
};
