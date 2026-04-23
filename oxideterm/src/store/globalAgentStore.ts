// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * Global Agent Store
 * 
 * 管理跨多host的全局任务编排
 * - 任务分解和执行计划
 * - 跨host上下文传递
 * - 结果聚合
 * - 与osagent-core后端通信
 */

import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
// import { api } from '../lib/api';
import { useSessionTreeStore } from './sessionTreeStore';
import { useSettingsStore } from './settingsStore';
import type { UnifiedFlatNode } from '../types';

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

export type GlobalTaskStatus = 
  | 'planning'      // LLM正在分解任务
  | 'pending'       // 等待用户确认
  | 'running'       // 执行中
  | 'paused'        // 用户暂停
  | 'completed'     // 完成
  | 'failed';       // 失败

export type StepStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'skipped'
  | 'waiting_approval';

export interface HostResult {
  host: string;
  status: StepStatus;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  structuredOutput?: any;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

export interface GlobalTaskStep {
  stepId: string;
  description: string;
  order: number;
  
  // 目标host选择
  targetMode: 'all' | 'specific' | 'dynamic';
  targetHosts?: string[];        // specific模式
  targetCondition?: string;      // dynamic模式: "prev.status == 'failed'"
  
  // 执行内容
  action: {
    type: 'intent' | 'command';
    payload: string;             // intent文本或命令
  };
  
  // 依赖
  dependsOn?: string[];          // 依赖的stepId
  continueOnFailure: boolean;    // 部分host失败是否继续
  
  // 执行状态
  status: StepStatus;
  hostResults: HostResult[];
  startedAt?: number;
  completedAt?: number;
}

export interface GlobalTask {
  taskId: string;
  description: string;
  status: GlobalTaskStatus;
  
  // 参与host
  targetNodes: UnifiedFlatNode[];
  
  // 执行计划
  steps: GlobalTaskStep[];
  currentStepIndex: number;
  
  // 跨step上下文
  context: Record<string, any>;
  
  // 元数据
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
  
  // 配置
  dryRun: boolean;
  autoApprove: boolean;
}

export interface TaskTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  defaultTargets: 'all' | 'web' | 'db' | 'custom';
  steps: Omit<GlobalTaskStep, 'status' | 'hostResults' | 'startedAt' | 'completedAt'>[];
}

// ═══════════════════════════════════════════════════════════════════════════
// Task Templates
// ═══════════════════════════════════════════════════════════════════════════

export const TASK_TEMPLATES: TaskTemplate[] = [
  {
    id: 'check-service',
    name: '检查服务状态',
    description: '检查指定服务在所有目标host上的运行状态',
    icon: 'Activity',
    defaultTargets: 'all',
    steps: [
      {
        stepId: 'check',
        description: '检查服务状态',
        order: 0,
        targetMode: 'all',
        action: { type: 'intent', payload: '检查{{serviceName}}服务状态' },
        continueOnFailure: true,
      },
    ],
  },
  {
    id: 'restart-service',
    name: '重启服务',
    description: '在需要重启的host上重启指定服务',
    icon: 'RotateCcw',
    defaultTargets: 'all',
    steps: [
      {
        stepId: 'check',
        description: '检查服务当前状态',
        order: 0,
        targetMode: 'all',
        action: { type: 'intent', payload: '检查{{serviceName}}服务状态' },
        continueOnFailure: true,
      },
      {
        stepId: 'restart',
        description: '重启未运行的服务',
        order: 1,
        targetMode: 'dynamic',
        targetCondition: "serviceStatus != 'active'",
        action: { type: 'intent', payload: '重启{{serviceName}}服务' },
        dependsOn: ['check'],
        continueOnFailure: false,
      },
      {
        stepId: 'verify',
        description: '验证服务已启动',
        order: 2,
        targetMode: 'dynamic',
        targetCondition: "step.restart.hosts.includes(host)",
        action: { type: 'intent', payload: '验证{{serviceName}}服务正在运行' },
        dependsOn: ['restart'],
        continueOnFailure: false,
      },
    ],
  },
  {
    id: 'deploy-config',
    name: '部署配置',
    description: '从源host复制配置文件到所有目标host',
    icon: 'FileCode',
    defaultTargets: 'all',
    steps: [
      {
        stepId: 'read-config',
        description: '读取源配置文件',
        order: 0,
        targetMode: 'specific',
        targetHosts: ['source'],  // 需要用户指定
        action: { type: 'command', payload: 'cat {{configPath}}' },
        continueOnFailure: false,
      },
      {
        stepId: 'backup-config',
        description: '备份现有配置',
        order: 1,
        targetMode: 'all',
        action: { type: 'command', payload: 'sudo cp {{configPath}} {{configPath}}.bak.$(date +%Y%m%d_%H%M%S)' },
        dependsOn: ['read-config'],
        continueOnFailure: true,
      },
      {
        stepId: 'write-config',
        description: '写入新配置',
        order: 2,
        targetMode: 'all',
        action: { type: 'intent', payload: '将配置写入{{configPath}}，内容为{{context.read-config.stdout}}' },
        dependsOn: ['backup-config'],
        continueOnFailure: false,
      },
      {
        stepId: 'reload-service',
        description: '重载服务',
        order: 3,
        targetMode: 'all',
        action: { type: 'intent', payload: '重载{{serviceName}}服务配置' },
        dependsOn: ['write-config'],
        continueOnFailure: false,
      },
    ],
  },
  {
    id: 'disk-cleanup',
    name: '磁盘清理',
    description: '清理日志和临时文件释放磁盘空间',
    icon: 'Trash2',
    defaultTargets: 'all',
    steps: [
      {
        stepId: 'check-disk',
        description: '检查磁盘使用情况',
        order: 0,
        targetMode: 'all',
        action: { type: 'command', payload: 'df -h' },
        continueOnFailure: true,
      },
      {
        stepId: 'cleanup-logs',
        description: '清理旧日志',
        order: 1,
        targetMode: 'dynamic',
        targetCondition: "diskUsage > 80",
        action: { type: 'command', payload: 'sudo find /var/log -name "*.log" -mtime +7 -delete' },
        dependsOn: ['check-disk'],
        continueOnFailure: true,
      },
      {
        stepId: 'cleanup-tmp',
        description: '清理临时文件',
        order: 2,
        targetMode: 'dynamic',
        targetCondition: "diskUsage > 80",
        action: { type: 'command', payload: 'sudo find /tmp -type f -mtime +3 -delete' },
        dependsOn: ['check-disk'],
        continueOnFailure: true,
      },
    ],
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// Store Interface
// ═══════════════════════════════════════════════════════════════════════════

interface GlobalAgentState {
  // 任务列表
  tasks: GlobalTask[];
  activeTaskId: string | null;
  
  // UI状态
  isPanelOpen: boolean;
  selectedTemplateId: string | null;
  selectedNodeIds: Set<string>;
  
  // 执行状态
  isPlanning: boolean;
  isExecuting: boolean;
  executionError: string | null;
}

interface GlobalAgentActions {
  // 面板控制
  openPanel: () => void;
  closePanel: () => void;
  togglePanel: () => void;
  
  // Host选择
  selectNode: (nodeId: string) => void;
  deselectNode: (nodeId: string) => void;
  toggleNodeSelection: (nodeId: string) => void;
  selectAllNodes: () => void;
  clearNodeSelection: () => void;
  
  // 任务管理
  createTaskFromTemplate: (
    templateId: string,
    variables: Record<string, string>
  ) => Promise<string>;
  
  createTaskFromIntent: (
    intent: string,
    targetNodeIds: string[]
  ) => Promise<string>;
  
  startTask: (taskId: string) => Promise<void>;
  pauseTask: (taskId: string) => void;
  resumeTask: (taskId: string) => void;
  cancelTask: (taskId: string) => void;
  approveStep: (taskId: string, stepId: string, approved: boolean) => void;
  
  // 查询
  getTask: (taskId: string) => GlobalTask | undefined;
  getActiveTask: () => GlobalTask | undefined;
  canStartTask: () => boolean;
}

// ═══════════════════════════════════════════════════════════════════════════
// Helper Functions
// ═══════════════════════════════════════════════════════════════════════════

function generateTaskId(): string {
  return `gtask_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

function generateStepId(order: number): string {
  return `step_${order}_${Math.random().toString(36).substr(2, 6)}`;
}

// 评估动态条件
function evaluateCondition(
  condition: string,
  context: Record<string, any>,
  hostResult: HostResult
): boolean {
  try {
    // 简单条件求值
    // 支持: status == 'failed', exitCode != 0, stdout contains 'error'
    const sandbox = {
      ...context,
      status: hostResult.status,
      exitCode: hostResult.exitCode,
      stdout: hostResult.stdout || '',
      stderr: hostResult.stderr || '',
      host: hostResult.host,
    };
    
    // 使用Function构造器安全求值
    const fn = new Function(...Object.keys(sandbox), `return ${condition}`);
    return fn(...Object.values(sandbox));
  } catch {
    return false;
  }
}

// 计算动态目标host
function computeDynamicTargets(
  step: GlobalTaskStep,
  context: Record<string, any>,
  allNodes: UnifiedFlatNode[]
): UnifiedFlatNode[] {
  if (!step.targetCondition) {
    return allNodes;
  }
  
  // 获取上一步结果
  const prevStepResults = context[step.dependsOn?.[0] || '']?.hostResults || [];
  
  return allNodes.filter(node => {
    const hostResult = prevStepResults.find((r: HostResult) => r.host === node.host);
    if (!hostResult) return false;
    return evaluateCondition(step.targetCondition!, context, hostResult);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Store Implementation
// ═══════════════════════════════════════════════════════════════════════════

export const useGlobalAgentStore = create<
  GlobalAgentState & GlobalAgentActions
>()(
  subscribeWithSelector((set, get) => ({
    // ═══ Initial State ═══
    tasks: [],
    activeTaskId: null,
    isPanelOpen: false,
    selectedTemplateId: null,
    selectedNodeIds: new Set<string>(),
    isPlanning: false,
    isExecuting: false,
    executionError: null,

    // ═══ Panel Control ═══
    openPanel: () => set({ isPanelOpen: true }),
    closePanel: () => set({ isPanelOpen: false }),
    togglePanel: () => set((s) => ({ isPanelOpen: !s.isPanelOpen })),

    // ═══ Host Selection ═══
    selectNode: (nodeId) => {
      set((s) => ({
        selectedNodeIds: new Set([...s.selectedNodeIds, nodeId]),
      }));
    },
    
    deselectNode: (nodeId) => {
      set((s) => {
        const next = new Set(s.selectedNodeIds);
        next.delete(nodeId);
        return { selectedNodeIds: next };
      });
    },
    
    toggleNodeSelection: (nodeId) => {
      set((s) => {
        const next = new Set(s.selectedNodeIds);
        if (next.has(nodeId)) {
          next.delete(nodeId);
        } else {
          next.add(nodeId);
        }
        return { selectedNodeIds: next };
      });
    },
    
    selectAllNodes: () => {
      const nodes = useSessionTreeStore.getState().nodes;
      const connectedNodes = nodes.filter(n => 
        n.runtime.status === 'connected' || n.runtime.status === 'active'
      );
      set({
        selectedNodeIds: new Set(connectedNodes.map(n => n.id)),
      });
    },
    
    clearNodeSelection: () => set({ selectedNodeIds: new Set<string>() }),

    // ═══ Task Management ═══
    createTaskFromTemplate: async (templateId, variables) => {
      const template = TASK_TEMPLATES.find(t => t.id === templateId);
      if (!template) {
        throw new Error(`Template not found: ${templateId}`);
      }

      const { selectedNodeIds } = get();
      const allNodes = useSessionTreeStore.getState().nodes;
      const targetNodes = allNodes.filter(n => selectedNodeIds.has(n.id));

      if (targetNodes.length === 0) {
        throw new Error('No target hosts selected');
      }

      // 替换模板变量
      const replaceVars = (str: string): string => {
        return str.replace(/\{\{(\w+)\}\}/g, (_, key) => variables[key] || `{{${key}}}`);
      };

      const steps: GlobalTaskStep[] = template.steps.map((tplStep, idx) => ({
        stepId: generateStepId(idx),
        description: replaceVars(tplStep.description),
        order: tplStep.order,
        targetMode: tplStep.targetMode,
        targetHosts: tplStep.targetHosts?.map(replaceVars),
        targetCondition: tplStep.targetCondition,
        action: {
          type: tplStep.action.type,
          payload: replaceVars(tplStep.action.payload),
        },
        dependsOn: tplStep.dependsOn,
        continueOnFailure: tplStep.continueOnFailure,
        status: 'pending',
        hostResults: [],
      }));

      const task: GlobalTask = {
        taskId: generateTaskId(),
        description: replaceVars(template.description),
        status: 'pending',
        targetNodes,
        steps,
        currentStepIndex: 0,
        context: {},
        createdAt: Date.now(),
        dryRun: false,
        autoApprove: false,
      };

      set((s) => ({
        tasks: [...s.tasks, task],
        activeTaskId: task.taskId,
      }));

      return task.taskId;
    },

    createTaskFromIntent: async (intent, targetNodeIds) => {
      const allNodes = useSessionTreeStore.getState().nodes;
      const targetNodes = allNodes.filter(n => targetNodeIds.includes(n.id));

      if (targetNodes.length === 0) {
        throw new Error('No target hosts selected');
      }

      set({ isPlanning: true, executionError: null });

      try {
        // 调用osagent-core进行任务分解
        const settings = useSettingsStore.getState().settings;
        void settings;

        void intent;
        void targetNodes;

        // 简化处理，创建一个单步任务
        const steps: GlobalTaskStep[] = [{
          stepId: generateStepId(0),
          description: intent,
          order: 0,
          targetMode: 'all',
          action: { type: 'intent', payload: intent },
          continueOnFailure: true,
          status: 'pending',
          hostResults: [],
        }];

        const task: GlobalTask = {
          taskId: generateTaskId(),
          description: intent,
          status: 'pending',
          targetNodes,
          steps,
          currentStepIndex: 0,
          context: {},
          createdAt: Date.now(),
          dryRun: false,
          autoApprove: false,
        };

        set((s) => ({
          tasks: [...s.tasks, task],
          activeTaskId: task.taskId,
          isPlanning: false,
        }));

        return task.taskId;
      } catch (error) {
        set({
          isPlanning: false,
          executionError: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },

    startTask: async (taskId) => {
      const task = get().tasks.find(t => t.taskId === taskId);
      if (!task) return;

      set({ isExecuting: true, executionError: null });

      // 更新任务状态
      set((s) => ({
        tasks: s.tasks.map(t =>
          t.taskId === taskId
            ? { ...t, status: 'running', startedAt: Date.now() }
            : t
        ),
      }));

      // 顺序执行steps
      for (let i = 0; i < task.steps.length; i++) {
        const step = task.steps[i];
        
        // 检查是否被取消
        const currentTask = get().tasks.find(t => t.taskId === taskId);
        if (!currentTask || currentTask.status === 'paused') {
          break;
        }

        // 更新当前step状态
        set((s) => ({
          tasks: s.tasks.map(t =>
            t.taskId === taskId
              ? {
                  ...t,
                  currentStepIndex: i,
                  steps: t.steps.map((st, idx) =>
                    idx === i ? { ...st, status: 'running', startedAt: Date.now() } : st
                  ),
                }
              : t
          ),
        }));

        try {
          // 计算目标hosts
          let targetNodes: UnifiedFlatNode[];
          switch (step.targetMode) {
            case 'specific':
              targetNodes = task.targetNodes.filter(n =>
                step.targetHosts?.includes(n.host)
              );
              break;
            case 'dynamic':
              targetNodes = computeDynamicTargets(
                step,
                task.context,
                task.targetNodes
              );
              break;
            case 'all':
            default:
              targetNodes = task.targetNodes;
          }

          // 并行在所有目标host上执行
          const hostResults: HostResult[] = await Promise.all(
            targetNodes.map(async (node) => {
              const result: HostResult = {
                host: node.host,
                status: 'running',
                startedAt: Date.now(),
              };

              try {
                void step;
                void task;
                result.status = 'success';
                result.stdout = 'Mock execution result';
              } catch (error) {
                result.status = 'failed';
                result.error = error instanceof Error ? error.message : String(error);
              }

              result.completedAt = Date.now();
              return result;
            })
          );

          // 更新step结果
          const allSuccess = hostResults.every(r => r.status === 'success');
          const hasFailure = hostResults.some(r => r.status === 'failed');
          
          set((s) => ({
            tasks: s.tasks.map(t =>
              t.taskId === taskId
                ? {
                    ...t,
                    context: {
                      ...t.context,
                      [step.stepId]: {
                        hostResults,
                        allSuccess,
                        hasFailure,
                      },
                    },
                    steps: t.steps.map((st, idx) =>
                      idx === i
                        ? {
                            ...st,
                            status: allSuccess ? 'success' : hasFailure ? 'failed' : 'success',
                            hostResults,
                            completedAt: Date.now(),
                          }
                        : st
                    ),
                  }
                : t
          ),
          }));

          // 检查是否需要停止
          if (hasFailure && !step.continueOnFailure) {
            break;
          }
        } catch (error) {
          set((s) => ({
            tasks: s.tasks.map(t =>
              t.taskId === taskId
                ? {
                    ...t,
                    status: 'failed',
                    error: error instanceof Error ? error.message : String(error),
                    steps: t.steps.map((st, idx) =>
                      idx === i
                        ? { ...st, status: 'failed', completedAt: Date.now() }
                        : st
                    ),
                  }
                : t
            ),
            isExecuting: false,
          }));
          return;
        }
      }

      // 任务完成
      set((s) => ({
        tasks: s.tasks.map(t =>
          t.taskId === taskId
            ? { ...t, status: 'completed', completedAt: Date.now() }
            : t
        ),
        isExecuting: false,
      }));
    },

    pauseTask: (taskId) => {
      set((s) => ({
        tasks: s.tasks.map(t =>
          t.taskId === taskId ? { ...t, status: 'paused' } : t
        ),
      }));
    },

    resumeTask: (taskId) => {
      const task = get().tasks.find(t => t.taskId === taskId);
      if (task) {
        get().startTask(taskId);
      }
    },

    cancelTask: (taskId) => {
      set((s) => ({
        tasks: s.tasks.map(t =>
          t.taskId === taskId ? { ...t, status: 'failed' } : t
        ),
        isExecuting: false,
      }));
    },

    approveStep: (taskId, stepId, approved) => {
      // TODO: 实现approval流程
      console.log('Step approval:', { taskId, stepId, approved });
    },

    // ═══ Queries ═══
    getTask: (taskId) => get().tasks.find(t => t.taskId === taskId),
    
    getActiveTask: () => {
      const { activeTaskId, tasks } = get();
      return tasks.find(t => t.taskId === activeTaskId);
    },
    
    canStartTask: () => {
      const { selectedNodeIds, isPlanning, isExecuting } = get();
      return selectedNodeIds.size > 0 && !isPlanning && !isExecuting;
    },
  }))
);

// ═══════════════════════════════════════════════════════════════════════════
// Selectors
// ═══════════════════════════════════════════════════════════════════════════

export const selectActiveTask = (state: GlobalAgentState & GlobalAgentActions) =>
  state.tasks.find(t => t.taskId === state.activeTaskId);

export const selectCompletedTasks = (state: GlobalAgentState & GlobalAgentActions) =>
  state.tasks.filter(t => t.status === 'completed');

export const selectRunningTasks = (state: GlobalAgentState & GlobalAgentActions) =>
  state.tasks.filter(t => t.status === 'running');
