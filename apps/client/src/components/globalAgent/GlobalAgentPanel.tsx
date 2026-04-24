// Copyright (C) 2026 RollingTheRock
// SPDX-License-Identifier: GPL-3.0-only

/**
 * GlobalAgentPanel - 全局Agent轻量界面
 * 
 * 设计原则：
 * - 极简双栏布局：左侧节点列表，右侧对话区
 * - 复用现有App.tsx的视觉风格（深色主题、圆角、紧凑间距）
 * - 对话式交互，类似ChatGPT的简洁体验
 */

import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { 
  Send, 
  Bot, 
  Server, 
  CheckCircle2, 
  XCircle, 
  Loader2, 
  Sparkles,
  Mic,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { api } from '../../lib/api';
import { useIsTabActive } from '../../hooks/useTabActive';
import { transcribeAudioWithActiveProvider } from '../../lib/ai/transcription';
import { useSettingsStore } from '../../store/settingsStore';
import { useSessionTreeStore } from '../../store/sessionTreeStore';
import { useAppStore } from '../../store/appStore';
import {
  osagentApi,
  type OsagentGlobalTask,
  type OsagentGuardianEvent,
  type OsagentGuardianPlan,
  type OsagentIntentResponse,
  type OsagentStreamPart,
} from '../../osagent/api';

const MIN_RECORDING_MS = 300;
const MAX_RECORDING_MS = 60_000;
const DEMO_VOICE_MODE = true;
const DEMO_VOICE_TEXT = '检查所有主机的nginx服务，如果有停止的，直接重启。';
const DEMO_MIN_RECORDING_MS = 7_000;
const DEMO_TRANSCRIBE_DELAY_MS = 700;
const DEMO_BAR_COUNT = 18;

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
  ];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName.toLowerCase();
  return tagName === 'input' || tagName === 'textarea' || tagName === 'select';
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.split(',')[1] ?? '';
      if (!base64) {
        reject(new Error('无法编码音频数据'));
        return;
      }
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('读取音频数据失败'));
    reader.readAsDataURL(blob);
  });
}

function buildMicrophoneErrorMessage(error: unknown): string {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return '当前页面不是安全上下文（需 HTTPS 或 localhost），浏览器会拒绝麦克风访问';
  }

  if (error instanceof DOMException) {
    const isLinux = typeof navigator !== 'undefined' && /linux/i.test(navigator.userAgent);
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return isLinux
        ? '麦克风权限被拒绝（Linux 常见原因：系统权限未放行，或 xdg-desktop-portal / PipeWire 未正常运行）'
        : '麦克风权限被拒绝，请在系统和浏览器中允许麦克风后重试';
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return '未检测到可用麦克风设备';
    }
    if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
      return '麦克风可能被其他应用占用，请关闭占用后重试';
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  return message ? `麦克风不可用：${message}` : '麦克风不可用，请检查系统权限和设备状态';
}

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

interface ConnectedNode {
  id: string;
  name: string;
  host: string;
  targetHost: string;
  status: 'ready' | 'busy' | 'error' | 'offline';
  osType?: string;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  hostResults?: HostResult[];
}

interface HostResult {
  host: string;
  status: 'success' | 'failed' | 'running';
  output?: string;
  error?: string;
}

const MAX_OUTPUT_SNIPPET_CHARS = 240;
const MAX_THINKING_SNIPPET_CHARS = 500;

function toSnippet(value: unknown, maxChars = MAX_OUTPUT_SNIPPET_CHARS): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

// ═══════════════════════════════════════════════════════════════════════════
// Mock Data (实际应从sessionTreeStore获取)
// ═══════════════════════════════════════════════════════════════════════════



// ═══════════════════════════════════════════════════════════════════════════
// Helper Components
// ═══════════════════════════════════════════════════════════════════════════

function StatusDot({ status }: { status: ConnectedNode['status'] }) {
  const colors = {
    ready: 'bg-emerald-400',
    busy: 'bg-amber-400',
    error: 'bg-rose-500',
    offline: 'bg-zinc-500',
  };
  return <span className={cn('h-2 w-2 rounded-full', colors[status])} />;
}

function NodeListItem({ 
  node, 
  selected, 
  onClick 
}: { 
  node: ConnectedNode; 
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'w-full text-left px-3 py-2.5 rounded-[4px] transition-colors',
        selected 
          ? 'bg-[#202026] border border-[#3a3a44]' 
          : 'hover:bg-[#1a1a20] border border-transparent'
      )}
    >
      <div className="flex items-center gap-2">
        <StatusDot status={node.status} />
        <span className="text-[13px] text-white font-medium truncate">{node.name}</span>
      </div>
      <div className="mt-1 pl-4 text-[11px] text-[#6f6f79] truncate">
        {node.host} · {node.osType || 'Unknown OS'}
      </div>
    </button>
  );
}

function HostResultBadge({ result }: { result: HostResult }) {
  const icons = {
    success: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />,
    failed: <XCircle className="h-3.5 w-3.5 text-rose-500" />,
    running: <Loader2 className="h-3.5 w-3.5 text-amber-400 animate-spin" />,
  };
  
  return (
    <div className="flex items-center gap-1.5 px-2 py-1 rounded-[3px] bg-[#1a1a20] border border-[#2a2a31]">
      {icons[result.status]}
      <span className="text-[11px] text-[#9a9aa3]">{result.host}</span>
    </div>
  );
}

function ChatBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === 'user';
  const isSystem = message.role === 'system';
  
  if (isSystem) {
    return (
      <div className="flex justify-center my-3">
        <span className="text-[11px] text-[#6f6f79] bg-[#1a1a20] px-3 py-1 rounded-full">
          {message.content}
        </span>
      </div>
    );
  }
  
  return (
    <div className={cn('flex gap-3 mb-4', isUser ? 'flex-row-reverse' : 'flex-row')}>
      {/* Avatar */}
      <div className={cn(
        'flex-shrink-0 w-7 h-7 rounded-full flex items-center justify-center',
        isUser ? 'bg-[#3a3a44]' : 'bg-gradient-to-br from-indigo-500 to-purple-600'
      )}>
        {isUser ? (
          <span className="text-[11px] text-white font-medium">You</span>
        ) : (
          <Bot className="h-4 w-4 text-white" />
        )}
      </div>
      
      {/* Content */}
      <div className={cn('flex-1 max-w-[85%]', isUser ? 'items-end' : 'items-start')}>
        <div className={cn(
          'px-4 py-3 rounded-[12px] text-[13px] leading-relaxed',
          isUser 
            ? 'bg-[#3a3a44] text-white rounded-br-[4px]' 
            : 'bg-[#1a1a20] text-[#e4e4e7] border border-[#2a2a31] rounded-bl-[4px]'
        )}>
          {message.content}
        </div>
        
        {/* Host Results (for assistant messages) */}
        {!isUser && message.hostResults && message.hostResults.length > 0 && (
          <>
            <div className="flex flex-wrap gap-2 mt-2">
              {message.hostResults.map((result, idx) => (
                <HostResultBadge key={idx} result={result} />
              ))}
            </div>

            <div className="mt-2 space-y-1.5">
              {message.hostResults.map((result, idx) => {
                const output = toSnippet(result.output);
                const error = toSnippet(result.error);
                if (!output && !error) return null;

                return (
                  <div
                    key={`detail-${idx}`}
                    className="rounded-[6px] border border-[#2a2a31] bg-[#111117] px-2 py-1.5"
                  >
                    <div className="text-[10px] text-[#7c7c88]">{result.host}</div>
                    {output && (
                      <div className="mt-0.5 text-[11px] text-[#cfcfd7] whitespace-pre-wrap break-all">
                        {output}
                      </div>
                    )}
                    {error && (
                      <div className="mt-0.5 text-[11px] text-rose-300 whitespace-pre-wrap break-all">
                        {error}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
        
        {/* Timestamp */}
        <div className="mt-1 text-[10px] text-[#5f5f69]">
          {new Date(message.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </div>
      </div>
    </div>
  );
}

function formatGuardianEvent(event: OsagentGuardianEvent): string {
  if (event.type === 'plan_started') return '守护计划已启动，子 Agent 开始巡检。';
  if (event.type === 'bootstrap_completed') return '演示进程已投放，等待自然退出触发告警。';
  if (event.type === 'incident_opened') {
    const host = String(event.data?.host || 'unknown-host');
    return `检测到异常：${host} 上的守护目标已丢失。`;
  }
  if (event.type === 'coordinator_report_ready') {
    const host = String(event.data?.host || 'unknown-host');
    return `协调 Agent 已生成 ${host} 的诊断建议。`;
  }
  if (event.type === 'incident_resolved') {
    const host = String(event.data?.host || 'unknown-host');
    return `异常已恢复：${host} 已重新健康。`;
  }
  return event.message || event.type;
}

function shouldUseNginxWorkflow(commandText: string): boolean {
  const text = commandText.toLowerCase();
  const hasNginx = text.includes('nginx');
  const hasCheck = /(检查|查看|status|check|是否|running|运行|停止|stopped|not running)/i.test(text);
  const hasRestart = /(重启|restart|拉起|启动)/i.test(text);
  return hasNginx && hasCheck && hasRestart;
}

function toStreamPartPayload(part: Record<string, unknown>): Record<string, unknown> {
  const payload = part.payload;
  return payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
}

function extractIntentThinking(response: OsagentIntentResponse): string {
  const chunks = (response.stream_parts || [])
    .filter((part) => String(part.part_type || '') === 'thinking')
    .map((part) => toSnippet(toStreamPartPayload(part).text, MAX_THINKING_SNIPPET_CHARS))
    .filter(Boolean);
  if (!chunks.length) return '';
  return chunks.join('\n');
}

function extractIntentPlanDraft(response: OsagentIntentResponse): string {
  const planPart = (response.stream_parts || []).find(
    (part) => String(part.part_type || '') === 'plan_draft' || String(part.part_type || '') === 'tool_call',
  );
  if (!planPart) return '';

  const payload = toStreamPartPayload(planPart);
  const capability = String(payload.capability || payload.name || '').trim();
  const argvRaw = payload.argv;
  const argv = Array.isArray(argvRaw)
    ? argvRaw.map((item) => String(item)).join(' ')
    : '';
  const argsText = payload.arguments && typeof payload.arguments === 'object'
    ? JSON.stringify(payload.arguments)
    : '';

  return [capability && `能力：${capability}`, argv && `命令：${argv}`, argsText && `参数：${argsText}`]
    .filter(Boolean)
    .join('\n');
}

function formatExecutionRows(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '';

  const lines = rows.map((item) => {
    const host = String(item.host || 'unknown');
    const status = String(item.status || 'unknown');
    const duration = Number(item.duration_ms || 0);
    const summary = toSnippet(item.summary || item.stdout || item.stderr);
    const suffix = summary ? `：${summary}` : '';
    return `- ${host} [${status}]${duration > 0 ? ` (${duration}ms)` : ''}${suffix}`;
  });
  return `主机执行详情：\n${lines.join('\n')}`;
}

function formatStreamEvent(part: OsagentStreamPart): string {
  const payload = toStreamPartPayload(part as Record<string, unknown>);
  const type = String(part.part_type || '');

  if (type === 'tool_call') {
    const toolName = String(payload.name || payload.capability || 'unknown_tool');
    return `调用工具：${toolName}`;
  }
  if (type === 'tool_progress') {
    const toolName = String(payload.capability || 'unknown_tool');
    return `工具执行中：${toolName}`;
  }
  if (type === 'plan_draft') {
    const capability = String(payload.capability || '');
    const argv = Array.isArray(payload.argv) ? payload.argv.map((item) => String(item)).join(' ') : '';
    return `计划草案：${[capability, argv].filter(Boolean).join(' / ') || '已生成'}`;
  }
  if (type === 'policy_precheck') {
    return `策略预检：${String(payload.decision || 'unknown')}`;
  }
  if (type === 'approval_request') {
    return '收到高风险审批请求';
  }
  if (type === 'question') {
    return `澄清问题：${toSnippet(payload.text || payload.question, 120)}`;
  }
  if (type === 'error') {
    return `错误：${toSnippet(payload.message || payload.error, 120)}`;
  }
  if (type === 'final_summary') {
    return `执行状态：${String(payload.status || 'unknown')}`;
  }

  return '';
}

function toHostResultsFromIntent(response: OsagentIntentResponse): HostResult[] | undefined {
  const rows = response.results || [];
  if (!rows.length) return undefined;

  return rows.map((item) => ({
    host: item.host || 'unknown',
    status: item.status === 'ok' ? 'success' : item.status === 'running' ? 'running' : 'failed',
    output: toSnippet(item.summary || item.stdout),
    error: toSnippet(item.stderr),
  }));
}

function summarizeIntentResponse(response: OsagentIntentResponse): string {
  const status = response.status || 'unknown';
  const thinking = extractIntentThinking(response);
  const planDraft = extractIntentPlanDraft(response);
  const detail = formatExecutionRows((response.results || []) as Array<Record<string, unknown>>);
  const sections: string[] = [];

  if (status === 'success') {
    const total = response.results?.length || 0;
    const succeeded = (response.results || []).filter((item) => item.status === 'ok').length;
    const failed = total - succeeded;
    sections.push(response.message?.trim() || `执行完成：成功 ${succeeded}，失败 ${failed}。`);
    sections.push(`结果统计：成功 ${succeeded}，失败 ${failed}。`);
  } else if (status === 'chat') {
    sections.push(response.message || '已返回对话响应。');
  } else if (status === 'blocked') {
    sections.push(response.message || `请求被安全策略拦截：${response.danger_reason || '危险操作'}`);
  } else if (status === 'needs_approval') {
    const tags = response.danger_tags?.join(', ') || 'high-risk';
    sections.push(`该操作需要人工确认后才能继续。风险标签：${tags}`);
  } else if (status === 'denied') {
    const reasons = (response.reasons || []).join('；') || '策略拒绝';
    sections.push(`策略拒绝执行：${reasons}`);
  } else {
    sections.push(response.message || `执行失败（status=${status}）。`);
  }

  if (response.running_state?.description) {
    sections.push(`运行状态：${String(response.running_state.description)}`);
  }
  if (planDraft) {
    sections.push(`执行计划：\n${planDraft}`);
  }
  if (thinking) {
    sections.push(`思考过程（摘要）：\n${thinking}`);
  }
  if (detail) {
    sections.push(detail);
  }

  return sections.filter(Boolean).join('\n\n');
}

function toStepResult(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return value as Record<string, unknown>;
}

function toHostResultsFromStepResult(stepResult: Record<string, unknown> | undefined): HostResult[] {
  if (!stepResult) return [];
  const rows = Array.isArray(stepResult.results) ? stepResult.results : [];
  return rows.map((item) => {
    const row = item as Record<string, unknown>;
    const status = String(row.status || 'unknown');
    return {
      host: String(row.host || 'unknown'),
      status: status === 'ok' ? 'success' : status === 'running' ? 'running' : 'failed',
      output: toSnippet(row.summary || row.stdout),
      error: toSnippet(row.stderr),
    };
  });
}

function toHostResultsFromGlobalTask(task: OsagentGlobalTask): HostResult[] | undefined {
  const stepResults = (task.step_results || {}) as Record<string, unknown>;
  const fromVerify = toHostResultsFromStepResult(toStepResult(stepResults.verify));
  if (fromVerify.length) return fromVerify;
  const fromRestart = toHostResultsFromStepResult(toStepResult(stepResults.restart_if_needed));
  if (fromRestart.length) return fromRestart;
  const fromCheck = toHostResultsFromStepResult(toStepResult(stepResults.check));
  if (fromCheck.length) return fromCheck;

  const assessment = task.host_assessment || {};
  const running = assessment.running || [];
  const stopped = assessment.stopped || [];
  const unreachable = assessment.unreachable || [];
  const unknown = assessment.unknown || [];

  const rows: HostResult[] = [
    ...running.map((host) => ({ host, status: 'success' as const, output: 'service running' })),
    ...stopped.map((host) => ({ host, status: 'failed' as const, error: 'service stopped' })),
    ...unreachable.map((host) => ({ host, status: 'failed' as const, error: 'host unreachable' })),
    ...unknown.map((host) => ({ host, status: 'running' as const, output: 'state unknown' })),
  ];
  return rows.length ? rows : undefined;
}

function formatGlobalTaskEvent(event: { type?: string; message?: string; created_at?: number }): string {
  const ts = event.created_at ? new Date(event.created_at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  const label = event.message || event.type || 'event';
  return `${ts ? `[${ts}] ` : ''}${label}`;
}

function formatGlobalStepSummary(task: OsagentGlobalTask): string {
  const stepResults = (task.step_results || {}) as Record<string, unknown>;
  const rows: string[] = [];
  const ordered: Array<{ id: string; title: string }> = [
    { id: 'check', title: '步骤1 检查服务状态' },
    { id: 'restart_if_needed', title: '步骤2 条件重启服务' },
    { id: 'verify', title: '步骤3 重启后验证' },
  ];

  for (const step of ordered) {
    const result = toStepResult(stepResults[step.id]);
    if (!result) continue;
    const status = String(result.status || 'unknown');
    const message = toSnippet(result.message);
    const detail = formatExecutionRows(Array.isArray(result.results) ? result.results as Array<Record<string, unknown>> : []);
    rows.push(
      `${step.title}：${status}${message ? `（${message}）` : ''}${detail ? `\n${detail}` : ''}`,
    );
  }

  return rows.join('\n\n');
}

function summarizeGlobalTask(task: OsagentGlobalTask): string {
  const summary = task.summary?.trim() || `全局任务状态：${task.status}`;
  const sections: string[] = [summary];

  if (task.status === 'awaiting_approval') {
    const hosts = task.pending_approval?.hosts || [];
    sections.push(`待审批主机：${hosts.join('、') || 'unknown'}。请输入“批准重启”继续。`);
  }

  const assessment = task.host_assessment || {};
  const assessmentLines = [
    `运行中：${(assessment.running || []).join('、') || '无'}`,
    `已停止：${(assessment.stopped || []).join('、') || '无'}`,
    `不可达：${(assessment.unreachable || []).join('、') || '无'}`,
    `未知：${(assessment.unknown || []).join('、') || '无'}`,
  ];
  sections.push(`主机评估：\n- ${assessmentLines.join('\n- ')}`);

  const stepSummary = formatGlobalStepSummary(task);
  if (stepSummary) {
    sections.push(stepSummary);
  }

  const events = (task.events || []).slice(-6).map((event) => `- ${formatGlobalTaskEvent(event)}`).join('\n');
  if (events) {
    sections.push(`执行时间线：\n${events}`);
  }

  return sections.join('\n\n');
}

function formatGuardianInfraHint(error: unknown, recoveryDetail?: string): string {
  const raw = String(error instanceof Error ? error.message : error ?? '').trim();
  const lower = raw.toLowerCase();
  const infraUnavailable =
    lower.includes('error sending request for url')
    || lower.includes('failed to fetch')
    || lower.includes('econnrefused')
    || lower.includes('networkerror')
    || lower.includes('service not ready')
    || lower.includes('connection refused');

  if (!infraUnavailable && !recoveryDetail) {
    return `守护接口调用失败：${raw || 'unknown error'}`;
  }

  const detailSection = recoveryDetail
    ? `\n自动修复日志（摘要）：\n${toSnippet(recoveryDetail, 320)}\n`
    : '';

  return [
    '守护服务当前不可用（127.0.0.1:18080 未就绪或未启动）。',
    detailSection,
    '',
    '请先在本机执行：',
    './scripts/dev-down.sh || true',
    './scripts/dev-up.sh',
    'curl -sS http://127.0.0.1:18080/health',
    '',
    '确认 health 返回 ok 后，再输入“开始守护这几台主机”。',
  ].join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════
// Main Component
// ═══════════════════════════════════════════════════════════════════════════

export function GlobalAgentPanel() {
  const isTabActive = useIsTabActive();
  const language = useSettingsStore((state) => state.settings.general.language);
  const treeNodes = useSessionTreeStore((s) => s.nodes);
  const connections = useAppStore((s) => s.connections);
  
  const nodes = useMemo<ConnectedNode[]>(() => {
    return treeNodes.map((node) => {
      const status: ConnectedNode['status'] = 
        node.runtime.status === 'connected' || node.runtime.status === 'active' ? 'ready' :
        node.runtime.status === 'connecting' ? 'busy' :
        node.runtime.status === 'error' ? 'error' : 'offline';
      
      // Get OS info from connection pool
      const conn = node.runtime.connectionId 
        ? connections.get(node.runtime.connectionId) 
        : undefined;
      const osType = conn?.remoteEnv?.osVersion || conn?.remoteEnv?.osType;
      
      return {
        id: node.id,
        name: node.displayName || node.host || 'Unknown',
        host: `${node.username}@${node.host}`,
        targetHost: node.host,
        status,
        osType,
      };
    });
  }, [treeNodes, connections]);
  
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(() => 
    new Set(nodes.map((n) => n.id))
  );
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content:
        '你好！我是 Global Agent，已接通后端全局编排与多机执行。\n\n' +
        '你可以直接说：\n' +
        '• "检查这几台机器 nginx 状态"\n' +
        '• "如果 nginx 停止就重启"\n' +
        '• "查看磁盘使用量"\n' +
        '• "开始守护这几台主机"',
      timestamp: Date.now(),
    },
  ]);
  const [inputValue, setInputValue] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing' | 'error'>('idle');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<BlobPart[]>([]);
  const recordStartedAtRef = useRef(0);
  const recordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const demoFillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pttKeyPressedRef = useRef(false);
  const [demoVoiceBars, setDemoVoiceBars] = useState<number[]>(
    () => Array.from({ length: DEMO_BAR_COUNT }, () => 0.25)
  );
  const [activePlanId, setActivePlanId] = useState<string | null>(null);
  const [guardianPlan, setGuardianPlan] = useState<OsagentGuardianPlan | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const [activeGlobalTask, setActiveGlobalTask] = useState<OsagentGlobalTask | null>(null);
  const [pendingGlobalApprovalTaskId, setPendingGlobalApprovalTaskId] = useState<string | null>(null);
  const seenGlobalEventIdsRef = useRef<Set<string>>(new Set());
  const lastGlobalTaskStatusRef = useRef<OsagentGlobalTask['status'] | null>(null);
  
  // 自动滚动到底部
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);
  
  // 自动调整输入框高度
  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
      inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 120)}px`;
    }
  }, [inputValue]);

  useEffect(() => {
    if (!DEMO_VOICE_MODE || voiceState !== 'recording') {
      setDemoVoiceBars(Array.from({ length: DEMO_BAR_COUNT }, () => 0.25));
      return;
    }

    const tick = () => {
      setDemoVoiceBars(
        Array.from({ length: DEMO_BAR_COUNT }, () => 0.25 + Math.random() * 0.75)
      );
    };
    tick();
    const timer = setInterval(tick, 110);
    return () => clearInterval(timer);
  }, [voiceState]);

  const cleanupRecordingResources = useCallback(() => {
    if (demoFillTimerRef.current) {
      clearTimeout(demoFillTimerRef.current);
      demoFillTimerRef.current = null;
    }

    if (recordTimerRef.current) {
      clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }

    if (mediaRecorderRef.current) {
      mediaRecorderRef.current.ondataavailable = null;
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.onerror = null;
      mediaRecorderRef.current = null;
    }

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }

    audioChunksRef.current = [];
  }, []);

  const transcribeBlob = useCallback(async (blob: Blob, mimeType: string) => {
    try {
      const audioBase64 = await blobToBase64(blob);
      const fileExtension = mimeType.includes('mp4') ? 'm4a' : 'webm';
      const transcription = await transcribeAudioWithActiveProvider({
        audioBase64,
        mimeType,
        filename: `global-agent-${Date.now()}.${fileExtension}`,
        language,
      });
      setInputValue((prev) => {
        const trimmed = prev.trimEnd();
        return trimmed ? `${trimmed} ${transcription}` : transcription;
      });
      setVoiceState('idle');
      setVoiceError(null);
      inputRef.current?.focus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setVoiceState('error');
      setVoiceError(message);
    }
  }, [language]);

  const stopRecordingAndTranscribe = useCallback(async () => {
    if (DEMO_VOICE_MODE) {
      if (voiceState !== 'recording') return;
      const elapsedMs = Date.now() - recordStartedAtRef.current;
      const waitForMinRecordingMs = Math.max(0, DEMO_MIN_RECORDING_MS - elapsedMs);
      if (demoFillTimerRef.current) {
        clearTimeout(demoFillTimerRef.current);
      }
      demoFillTimerRef.current = setTimeout(() => {
        setVoiceState('transcribing');
        demoFillTimerRef.current = setTimeout(() => {
          setInputValue(DEMO_VOICE_TEXT);
          setVoiceState('idle');
          setVoiceError(null);
          inputRef.current?.focus();
        }, DEMO_TRANSCRIBE_DELAY_MS);
      }, waitForMinRecordingMs);
      return;
    }

    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') {
      cleanupRecordingResources();
      if (voiceState === 'recording') {
        setVoiceState('idle');
      }
      return;
    }

    if (recordTimerRef.current) {
      clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }

    const mimeType = recorder.mimeType || 'audio/webm';
    setVoiceState('transcribing');

    try {
      await new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve();
        recorder.onerror = () => reject(new Error('录音停止失败'));
        recorder.stop();
      });
    } catch (error) {
      cleanupRecordingResources();
      const message = error instanceof Error ? error.message : String(error);
      setVoiceState('error');
      setVoiceError(message);
      return;
    }

    const durationMs = Date.now() - recordStartedAtRef.current;
    const blob = new Blob(audioChunksRef.current, { type: mimeType });
    cleanupRecordingResources();

    if (durationMs < MIN_RECORDING_MS || blob.size === 0) {
      setVoiceState('idle');
      setVoiceError(null);
      return;
    }

    await transcribeBlob(blob, mimeType);
  }, [cleanupRecordingResources, transcribeBlob, voiceState]);

  const startRecording = useCallback(async () => {
    if (voiceState === 'recording' || voiceState === 'transcribing' || isLoading) return;
    if (selectedNodeIds.size === 0) return;

    if (DEMO_VOICE_MODE) {
      setVoiceError(null);
      recordStartedAtRef.current = Date.now();
      setVoiceState('recording');
      return;
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setVoiceState('error');
      setVoiceError('当前页面不是安全上下文（需 HTTPS 或 localhost），无法启用麦克风');
      return;
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceState('error');
      setVoiceError('当前环境不支持麦克风录音');
      return;
    }

    setVoiceError(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickRecorderMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      recordStartedAtRef.current = Date.now();

      recorder.ondataavailable = (event: BlobEvent) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.start();
      setVoiceState('recording');

      recordTimerRef.current = setTimeout(() => {
        void stopRecordingAndTranscribe();
      }, MAX_RECORDING_MS);
    } catch (error) {
      cleanupRecordingResources();
      setVoiceState('error');
      setVoiceError(buildMicrophoneErrorMessage(error));
    }
  }, [cleanupRecordingResources, isLoading, selectedNodeIds.size, stopRecordingAndTranscribe, voiceState]);

  useEffect(() => {
    return () => {
      cleanupRecordingResources();
    };
  }, [cleanupRecordingResources]);

  useEffect(() => {
    if (!isTabActive) {
      if (voiceState === 'recording') {
        void stopRecordingAndTranscribe();
      }
      pttKeyPressedRef.current = false;
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      if (event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (isEditableTarget(event.target)) return;
      if (pttKeyPressedRef.current) return;

      pttKeyPressedRef.current = true;
      event.preventDefault();
      void startRecording();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      if (!pttKeyPressedRef.current) return;

      pttKeyPressedRef.current = false;
      event.preventDefault();
      void stopRecordingAndTranscribe();
    };

    const onBlur = () => {
      if (!pttKeyPressedRef.current) return;
      pttKeyPressedRef.current = false;
      void stopRecordingAndTranscribe();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [isTabActive, startRecording, stopRecordingAndTranscribe, voiceState]);

  useEffect(() => {
    if (!activePlanId) return;
    let disposed = false;

    const pollPlan = async () => {
      try {
        const [planResp, eventsResp] = await Promise.all([
          osagentApi.getGuardianPlan(activePlanId),
          osagentApi.getGuardianPlanEvents(activePlanId),
        ]);
        if (disposed) return;

        setGuardianPlan(planResp.plan);

        const unseenEvents = eventsResp.events.filter((event) => {
          if (seenEventIdsRef.current.has(event.event_id)) return false;
          seenEventIdsRef.current.add(event.event_id);
          return true;
        });
        const interestingTypes = new Set([
          'plan_started',
          'bootstrap_completed',
          'incident_opened',
          'coordinator_report_ready',
          'incident_resolved',
        ]);
        const timelineEvents = unseenEvents.filter((event) => interestingTypes.has(event.type));

        if (timelineEvents.length > 0) {
          setMessages((prev) => [
            ...prev,
            ...timelineEvents.map((event) => ({
              id: `guardian-event-${event.event_id}`,
              role: 'assistant' as const,
              content: formatGuardianEvent(event),
              timestamp: Math.floor((event.created_at || Date.now() / 1000) * 1000),
            })),
          ]);
        }
      } catch (error) {
        if (disposed) return;
        const errorMessage = error instanceof Error ? error.message : String(error);
        setMessages((prev) => [
          ...prev,
          {
            id: `guardian-poll-error-${Date.now()}`,
            role: 'system',
            content: `守护状态拉取失败：${errorMessage}`,
            timestamp: Date.now(),
          },
        ]);
      }
    };

    void pollPlan();
    const timer = window.setInterval(() => {
      void pollPlan();
    }, 3000);

    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [activePlanId]);

  useEffect(() => {
    if (!activeGlobalTask || !activeGlobalTask.task_id) return;
    if (!['running', 'awaiting_approval'].includes(activeGlobalTask.status)) return;

    let disposed = false;
    const taskId = activeGlobalTask.task_id;

    const pollTask = async () => {
      try {
        const [taskResp, eventsResp] = await Promise.all([
          osagentApi.getGlobalTask(taskId),
          osagentApi.getGlobalTaskEvents(taskId),
        ]);
        if (disposed) return;
        const task = taskResp.task;

        const unseenEvents = eventsResp.events.filter((event) => {
          if (seenGlobalEventIdsRef.current.has(event.event_id)) return false;
          seenGlobalEventIdsRef.current.add(event.event_id);
          return true;
        });
        if (unseenEvents.length > 0) {
          const eventLines = unseenEvents.map((event) => `- ${formatGlobalTaskEvent(event)}`).join('\n');
          setMessages((prev) => [
            ...prev,
            {
              id: `global-events-${Date.now()}`,
              role: 'assistant',
              content: `全局任务进展：\n${eventLines}`,
              timestamp: Date.now(),
            },
          ]);
        }

        const previousStatus = lastGlobalTaskStatusRef.current;
        lastGlobalTaskStatusRef.current = task.status;

        setActiveGlobalTask(task);
        if (task.status === 'awaiting_approval') {
          setPendingGlobalApprovalTaskId(task.task_id);
        } else if (task.status === 'completed' || task.status === 'failed') {
          setPendingGlobalApprovalTaskId(null);
          if (previousStatus && previousStatus !== task.status) {
            setMessages((prev) => [
              ...prev,
              {
                id: `global-final-${Date.now()}`,
                role: 'assistant',
                content: `全局任务 ${task.task_id} 已${task.status === 'completed' ? '完成' : '失败'}。\n\n${summarizeGlobalTask(task)}`,
                timestamp: Date.now(),
                hostResults: toHostResultsFromGlobalTask(task),
              },
            ]);
          }
        }
      } catch (error) {
        if (disposed) return;
        const errorMessage = error instanceof Error ? error.message : String(error);
        setMessages((prev) => [
          ...prev,
          {
            id: `global-task-poll-error-${Date.now()}`,
            role: 'system',
            content: `全局任务状态拉取失败：${errorMessage}`,
            timestamp: Date.now(),
          },
        ]);
      }
    };

    void pollTask();
    const timer = window.setInterval(() => {
      void pollTask();
    }, 3000);

    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [activeGlobalTask]);
  
  const toggleNodeSelection = (nodeId: string) => {
    setSelectedNodeIds(prev => {
      const next = new Set(prev);
      if (next.has(nodeId)) {
        next.delete(nodeId);
      } else {
        next.add(nodeId);
      }
      return next;
    });
  };
  
  const selectAllNodes = () => {
    setSelectedNodeIds(new Set(nodes.map(n => n.id)));
  };
  
  const clearNodeSelection = () => {
    setSelectedNodeIds(new Set());
  };
  
  const handleSend = useCallback(async () => {
    if (!inputValue.trim() || isLoading) return;

    const commandText = inputValue.trim();
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: commandText,
      timestamp: Date.now(),
    };

    setMessages(prev => [...prev, userMessage]);
    setInputValue('');
    setIsLoading(true);

    const startGuardianRegex = /(开始|启动|start).*(守护|guardian)|(守护).*(开始|启动|start)/i;
    const stopGuardianRegex = /(停止|结束|stop|pause).*(守护|guardian)|(守护).*(停止|结束|stop|pause)/i;
    const guardianStatusRegex = /(守护).*(状态|status|进展)|(状态|status).*(守护|guardian)/i;
    const approveRegex = /(批准|approve|同意|继续|确认执行|allow)/i;
    const rejectRegex = /(拒绝|reject|取消批准|deny)/i;
    const tryAutoRecoverGuardianService = async (): Promise<{ ok: boolean; detail: string }> => {
      const recoverScript = [
        'set -e',
        'for d in "$PWD" "$HOME/dev/ttyd-voice" "/home/$USER/dev/ttyd-voice"; do',
        '  if [ -x "$d/scripts/dev-up.sh" ]; then',
        '    cd "$d"',
        '    ./scripts/dev-down.sh || true',
        '    ./scripts/dev-up.sh',
        '    curl -sS http://127.0.0.1:18080/health',
        '    exit 0',
        '  fi',
        'done',
        'echo "scripts/dev-up.sh not found under expected paths" >&2',
        'exit 2',
      ].join('\n');

      try {
        const repair = await api.localExecCommand(recoverScript, undefined, 60, false);
        const combined = [repair.stdout, repair.stderr].filter(Boolean).join('\n').trim();
        const ok = !repair.timedOut && repair.exitCode === 0;
        return { ok, detail: combined || `exit=${String(repair.exitCode ?? 'unknown')}` };
      } catch (error) {
        return {
          ok: false,
          detail: String(error instanceof Error ? error.message : error ?? 'unknown'),
        };
      }
    };

    const ensureGuardianServiceReady = async (): Promise<{ ready: boolean; recovered: boolean; recoveryDetail?: string }> => {
      try {
        await osagentApi.health();
        await osagentApi.listGuardianPlans();
        return { ready: true, recovered: false };
      } catch {
        const repaired = await tryAutoRecoverGuardianService();
        if (!repaired.ok) {
          return { ready: false, recovered: false, recoveryDetail: repaired.detail };
        }
        try {
          await osagentApi.health();
          await osagentApi.listGuardianPlans();
          return { ready: true, recovered: true, recoveryDetail: repaired.detail };
        } catch {
          return { ready: false, recovered: false, recoveryDetail: repaired.detail };
        }
      }
    };

    try {
      if (pendingGlobalApprovalTaskId && approveRegex.test(commandText)) {
        const approveResp = await osagentApi.approveGlobalTask(pendingGlobalApprovalTaskId, {
          approvedBy: 'desktop-shell',
          note: 'approved from global agent GUI',
        });
        const task = approveResp.task;
        setActiveGlobalTask(task);
        lastGlobalTaskStatusRef.current = task.status;
        seenGlobalEventIdsRef.current = new Set((task.events || []).map((event) => event.event_id));
        setPendingGlobalApprovalTaskId(task.status === 'awaiting_approval' ? task.task_id : null);
        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-global-approve-${Date.now()}`,
            role: 'assistant',
            content: `已批准全局任务 ${task.task_id}。\n${summarizeGlobalTask(task)}`,
            timestamp: Date.now(),
            hostResults: toHostResultsFromGlobalTask(task),
          },
        ]);
        return;
      }

      if (pendingGlobalApprovalTaskId && rejectRegex.test(commandText)) {
        setPendingGlobalApprovalTaskId(null);
        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-global-reject-${Date.now()}`,
            role: 'assistant',
            content: `已取消任务 ${pendingGlobalApprovalTaskId} 的待批准操作。`,
            timestamp: Date.now(),
          },
        ]);
        return;
      }

      const selectedReadyNodes = nodes
        .filter((node) => selectedNodeIds.has(node.id))
        .filter((node) => node.status !== 'offline');

      if (selectedReadyNodes.length === 0) {
        throw new Error('请选择至少一个在线节点');
      }

      const targetHosts = selectedReadyNodes.map((node) => node.targetHost);

      if (stopGuardianRegex.test(commandText)) {
        if (!activePlanId) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-stop-no-plan-${Date.now()}`,
              role: 'assistant',
              content: '当前没有运行中的守护计划。',
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        const readiness = await ensureGuardianServiceReady();
        if (!readiness.ready) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-stop-precheck-failed-${Date.now()}`,
              role: 'assistant',
              content: formatGuardianInfraHint('guardian unavailable', readiness.recoveryDetail),
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        if (readiness.recovered) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-stop-precheck-recovered-${Date.now()}`,
              role: 'assistant',
              content: '已自动恢复本地守护服务，继续执行停止守护。',
              timestamp: Date.now(),
            },
          ]);
        }

        const stopResp = await osagentApi.stopGuardianPlan(activePlanId);
        setGuardianPlan(stopResp.plan);
        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-stop-${Date.now()}`,
            role: 'assistant',
            content: `已停止守护计划 ${stopResp.plan.plan_id}。`,
            timestamp: Date.now(),
          },
        ]);
        return;
      }

      if (guardianStatusRegex.test(commandText)) {
        if (!activePlanId) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-status-no-plan-${Date.now()}`,
              role: 'assistant',
              content: '当前没有活跃的守护计划。',
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        const readiness = await ensureGuardianServiceReady();
        if (!readiness.ready) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-status-precheck-failed-${Date.now()}`,
              role: 'assistant',
              content: formatGuardianInfraHint('guardian unavailable', readiness.recoveryDetail),
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        if (readiness.recovered) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-status-precheck-recovered-${Date.now()}`,
              role: 'assistant',
              content: '已自动恢复本地守护服务，继续拉取守护状态。',
              timestamp: Date.now(),
            },
          ]);
        }

        const planResp = await osagentApi.getGuardianPlan(activePlanId);
        setGuardianPlan(planResp.plan);
        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-status-${Date.now()}`,
            role: 'assistant',
            content: `守护计划 ${planResp.plan.plan_id} 状态：${planResp.plan.status}，cycle=${planResp.plan.cycle_count ?? 0}。\n${planResp.plan.summary || '等待下一轮巡检结果。'}`,
            timestamp: Date.now(),
          },
        ]);
        return;
      }

      if (startGuardianRegex.test(commandText)) {
        const readiness = await ensureGuardianServiceReady();
        if (!readiness.ready) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-start-precheck-failed-${Date.now()}`,
              role: 'assistant',
              content: formatGuardianInfraHint('guardian unavailable', readiness.recoveryDetail),
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        if (readiness.recovered) {
          setMessages((prev) => [
            ...prev,
            {
              id: `assistant-start-precheck-recovered-${Date.now()}`,
              role: 'assistant',
              content: '已自动恢复本地守护服务，正在创建守护计划…',
              timestamp: Date.now(),
            },
          ]);
        }

        const processName = `guardian-demo-bin-${Date.now().toString(36).slice(-6)}`;
        const createResp = await osagentApi.createGuardianPlan({
          name: `guardian-${Date.now()}`,
          targetHosts,
          processName,
          processRuntimeSeconds: 45,
          checkIntervalSeconds: 5,
          envTag: 'dev',
          dryRun: false,
          autoStart: true,
          bootstrapDemoProcess: true,
        });

        setActivePlanId(createResp.plan.plan_id);
        setGuardianPlan(createResp.plan);
        seenEventIdsRef.current = new Set(
          (createResp.plan.events || []).map((event) => event.event_id),
        );

        const scopedHosts = selectedReadyNodes.map((node) => node.host).join('、');
        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-start-${Date.now()}`,
            role: 'assistant',
            content:
              `已启动守护计划 ${createResp.plan.plan_id}。\n` +
              `${selectedReadyNodes.length} 个子 Agent 正在守护：${scopedHosts}。\n` +
              '演示进程会在约 45 秒后自然退出，届时会自动触发告警与诊断建议。',
            timestamp: Date.now(),
            hostResults: selectedReadyNodes.map((node) => ({
              host: node.host,
              status: 'running',
              output: 'Guardian sub-agent monitoring',
            })),
          },
        ]);
        return;
      }

      if (shouldUseNginxWorkflow(commandText)) {
        const planResp = await osagentApi.createGlobalTask({
          workflow: 'nginx_check_restart_if_stopped',
          text: commandText,
          serviceName: 'nginx',
          targetHosts,
          envTag: 'dev',
          dryRun: false,
          user: 'desktop-shell',
        });
        const runResp = await osagentApi.runGlobalTask(planResp.task.task_id);
        const task = runResp.task;
        setActiveGlobalTask(task);
        lastGlobalTaskStatusRef.current = task.status;
        seenGlobalEventIdsRef.current = new Set((task.events || []).map((event) => event.event_id));
        setPendingGlobalApprovalTaskId(task.status === 'awaiting_approval' ? task.task_id : null);

        const approvalHint = task.status === 'awaiting_approval'
          ? '\n\n检测到重启需要审批，输入“批准重启”继续执行。'
          : '';

        setMessages((prev) => [
          ...prev,
          {
            id: `assistant-global-${Date.now()}`,
            role: 'assistant',
            content: `全局任务 ${task.task_id} 已执行。\n${summarizeGlobalTask(task)}${approvalHint}`,
            timestamp: Date.now(),
            hostResults: toHostResultsFromGlobalTask(task),
          },
        ]);
        return;
      }

      const liveMessageId = `assistant-intent-live-${Date.now()}`;
      const liveStartedAt = Date.now();
      const thinkingLines: string[] = [];
      const eventLines: string[] = [];
      const hostResultsByHost = new Map<string, HostResult>();

      const renderLiveContent = (): string => {
        const sections: string[] = ['正在执行中…'];
        if (thinkingLines.length) {
          sections.push(`思考过程（实时）：\n- ${thinkingLines.slice(-6).join('\n- ')}`);
        }
        if (eventLines.length) {
          sections.push(`执行进展（实时）：\n- ${eventLines.slice(-8).join('\n- ')}`);
        }
        return sections.join('\n\n');
      };

      const syncLiveMessage = () => {
        const hostResults = Array.from(hostResultsByHost.values());
        setMessages((prev) => prev.map((message) => (
          message.id === liveMessageId
            ? {
                ...message,
                content: renderLiveContent(),
                hostResults: hostResults.length ? hostResults : undefined,
              }
            : message
        )));
      };

      setMessages((prev) => [
        ...prev,
        {
          id: liveMessageId,
          role: 'assistant',
          content: '正在分析你的请求…',
          timestamp: liveStartedAt,
        },
      ]);

      const onStreamPart = (part: OsagentStreamPart) => {
        const payload = toStreamPartPayload(part as Record<string, unknown>);
        const partType = String(part.part_type || '');

        if (partType === 'thinking' || partType === 'reasoning_delta' || partType === 'text_delta') {
          const text = toSnippet(payload.text || payload.content || payload.delta, MAX_THINKING_SNIPPET_CHARS);
          if (text && thinkingLines[thinkingLines.length - 1] !== text) {
            thinkingLines.push(text);
          }
        }
        if (partType === 'question') {
          const questionText = toSnippet(payload.question || payload.text, MAX_THINKING_SNIPPET_CHARS);
          if (questionText && thinkingLines[thinkingLines.length - 1] !== questionText) {
            thinkingLines.push(`需要你确认：${questionText}`);
          }
        }

        if (partType === 'tool_result') {
          const host = String(payload.host || 'unknown');
          const success = payload.success === true || String(payload.status || '').toLowerCase() === 'ok';
          hostResultsByHost.set(host, {
            host,
            status: success ? 'success' : 'failed',
            output: toSnippet(payload.output || payload.summary),
            error: toSnippet(payload.error),
          });
        }

        const eventText = formatStreamEvent(part);
        if (eventText && eventLines[eventLines.length - 1] !== eventText) {
          eventLines.push(eventText);
        }

        syncLiveMessage();
      };

      let intentResp: OsagentIntentResponse;
      try {
        intentResp = await osagentApi.streamIntent({
          text: commandText,
          sessionId: 'global-agent-gui',
          targetHosts,
          envTag: 'dev',
          dryRun: false,
          user: 'desktop-shell',
        }, { onPart: onStreamPart });
      } catch (streamError) {
        eventLines.push(`流式通道不可用，降级为普通执行：${toSnippet(streamError instanceof Error ? streamError.message : String(streamError), 120)}`);
        syncLiveMessage();
        intentResp = await osagentApi.executeIntent({
          text: commandText,
          sessionId: 'global-agent-gui',
          targetHosts,
          envTag: 'dev',
          dryRun: false,
          user: 'desktop-shell',
        });
      }

      setMessages((prev) => prev.map((message) => (
        message.id === liveMessageId
          ? {
              ...message,
              content: summarizeIntentResponse(intentResp),
              timestamp: Date.now(),
              hostResults: toHostResultsFromIntent(intentResp),
            }
          : message
      )));
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isGuardianCommand = startGuardianRegex.test(commandText)
        || stopGuardianRegex.test(commandText)
        || guardianStatusRegex.test(commandText);
      const renderedError = isGuardianCommand
        ? formatGuardianInfraHint(error)
        : `执行失败：${errorMessage}`;
      setMessages((prev) => [
        ...prev,
        {
          id: `assistant-error-${Date.now()}`,
          role: 'assistant',
          content: renderedError,
          timestamp: Date.now(),
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  }, [activePlanId, inputValue, isLoading, nodes, pendingGlobalApprovalTaskId, selectedNodeIds]);
  
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };
  
  const selectedCount = selectedNodeIds.size;
  const readyNodes = nodes.filter(n => selectedNodeIds.has(n.id) && n.status === 'ready');
  const micDisabled = ((selectedCount === 0 && voiceState !== 'recording') || isLoading || voiceState === 'transcribing');

  const handleMicPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    void startRecording();
  }, [startRecording]);

  const handleMicPointerUp = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    void stopRecordingAndTranscribe();
  }, [stopRecordingAndTranscribe]);

  const handleMicPointerCancel = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    void stopRecordingAndTranscribe();
  }, [stopRecordingAndTranscribe]);

  return (
    <div className="h-full flex bg-[#0a0a0c]">
      {/* ═══════════════════════════════════════════════════════════════════
          左侧：节点列表
          ═══════════════════════════════════════════════════════════════════ */}
      <aside className="w-[280px] flex-shrink-0 border-r border-[#222228] bg-[#101014] flex flex-col">
        {/* Header */}
        <div className="px-4 py-3 border-b border-[#222228]">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-indigo-400" />
            <span className="text-[14px] font-semibold text-white">Global Agent</span>
          </div>
          <div className="mt-1 text-[11px] text-[#6f6f79]">
            {selectedCount} 个节点已选择 · {readyNodes.length} 个可用
          </div>
        </div>
        
        {/* Node List */}
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {nodes.map(node => (
            <NodeListItem
              key={node.id}
              node={node}
              selected={selectedNodeIds.has(node.id)}
              onClick={() => toggleNodeSelection(node.id)}
            />
          ))}
        </div>
        
        {/* Footer Actions */}
        <div className="p-3 border-t border-[#222228] flex gap-2">
          <button 
            onClick={selectAllNodes}
            className="flex-1 px-3 py-1.5 text-[11px] text-[#9a9aa3] hover:text-white hover:bg-[#1a1a20] rounded-[3px] transition-colors"
          >
            全选
          </button>
          <button 
            onClick={clearNodeSelection}
            className="flex-1 px-3 py-1.5 text-[11px] text-[#9a9aa3] hover:text-white hover:bg-[#1a1a20] rounded-[3px] transition-colors"
          >
            清空
          </button>
        </div>
      </aside>
      
      {/* ═══════════════════════════════════════════════════════════════════
          右侧：对话区
          ═══════════════════════════════════════════════════════════════════ */}
      <main className="flex-1 flex flex-col min-w-0 bg-[#0d0d11]">
        {/* Messages */}
        <div className="flex-1 overflow-y-auto px-6 py-4">
          {guardianPlan && (
            <div className="mb-4 rounded-[10px] border border-[#2a2a31] bg-[#14141a] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12px] text-[#9a9aa3]">
                  守护计划：<span className="text-white">{guardianPlan.plan_id}</span>
                </div>
                <div className="text-[12px] text-indigo-300">
                  {guardianPlan.status} · cycle {guardianPlan.cycle_count ?? 0}
                </div>
              </div>
              <div className="mt-2 text-[12px] text-[#7f7f89]">
                {guardianPlan.summary || '等待首轮巡检结果...'}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {(guardianPlan.sub_agents || []).map((agent) => (
                  <div
                    key={`${guardianPlan.plan_id}-${agent.agent_id}`}
                    className="rounded-[4px] border border-[#2a2a31] bg-[#1a1a20] px-2 py-1 text-[11px]"
                  >
                    <span className="text-[#c4c4cd]">{agent.host}</span>
                    <span className="ml-2 text-indigo-300">{agent.status}</span>
                  </div>
                ))}
              </div>
              {guardianPlan.coordinator?.last_report && (
                <div className="mt-3 rounded-[6px] border border-[#2f3242] bg-[#171926] p-3">
                  <div className="text-[12px] text-indigo-300">协调 Agent 报告</div>
                  <div className="mt-1 text-[12px] text-[#d2d2da]">
                    {guardianPlan.coordinator.last_report.diagnosis}
                  </div>
                  <div className="mt-1 text-[11px] text-[#8e8e98]">
                    影响：{guardianPlan.coordinator.last_report.impact}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeGlobalTask && (
            <div className="mb-4 rounded-[10px] border border-[#2a2a31] bg-[#14141a] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[12px] text-[#9a9aa3]">
                  全局任务：<span className="text-white">{activeGlobalTask.task_id}</span>
                </div>
                <div className={cn(
                  'text-[12px]',
                  activeGlobalTask.status === 'completed'
                    ? 'text-emerald-300'
                    : activeGlobalTask.status === 'failed'
                      ? 'text-rose-300'
                      : activeGlobalTask.status === 'awaiting_approval'
                        ? 'text-amber-300'
                        : 'text-indigo-300'
                )}>
                  {activeGlobalTask.status}
                </div>
              </div>
              <div className="mt-2 text-[12px] text-[#7f7f89]">
                {summarizeGlobalTask(activeGlobalTask)}
              </div>
              {pendingGlobalApprovalTaskId && (
                <div className="mt-3 rounded-[6px] border border-[#47351b] bg-[#2a2114] p-3 text-[12px] text-amber-100">
                  该任务等待批准后才能执行重启。输入“批准重启”继续，输入“拒绝重启”取消。
                </div>
              )}
            </div>
          )}

          {messages.map(message => (
            <ChatBubble key={message.id} message={message} />
          ))}
          
          {isLoading && (
            <div className="flex gap-3 mb-4">
              <div className="flex-shrink-0 w-7 h-7 rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center">
                <Bot className="h-4 w-4 text-white" />
              </div>
              <div className="flex items-center gap-2 px-4 py-3 bg-[#1a1a20] border border-[#2a2a31] rounded-[12px] rounded-bl-[4px]">
                <Loader2 className="h-4 w-4 text-indigo-400 animate-spin" />
                <span className="text-[13px] text-[#9a9aa3]">正在思考...</span>
              </div>
            </div>
          )}
          
          <div ref={messagesEndRef} />
        </div>
        
        {/* Input Area */}
        <div className="border-t border-[#222228] bg-[#101014] p-4">
          {/* Selected Nodes Indicator */}
          {selectedCount > 0 && (
            <div className="flex items-center gap-2 mb-3 px-3 py-2 bg-[#1a1a20] border border-[#2a2a31] rounded-[4px]">
              <Server className="h-3.5 w-3.5 text-[#6f6f79]" />
              <span className="text-[11px] text-[#9a9aa3]">
                将在 {selectedCount} 个节点上执行
              </span>
              <button 
                onClick={clearNodeSelection}
                className="ml-auto text-[11px] text-[#6f6f79] hover:text-white"
              >
                修改
              </button>
            </div>
          )}
          
          {/* Input Box */}
          <div className="relative">
            <textarea
              ref={inputRef}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={selectedCount > 0 
                ? "输入全局指令，例如：如果 nginx 停止就重启..." 
                : "请先选择目标节点..."
              }
              disabled={selectedCount === 0 || isLoading}
              className={cn(
                'w-full min-h-[44px] max-h-[120px] bg-[#1a1a20] border border-[#2a2a31] rounded-[8px]',
                'px-4 py-3 pr-24 text-[13px] text-white placeholder:text-[#5f5f69]',
                'resize-none outline-none focus:border-[#3a3a44] transition-colors',
                (selectedCount === 0 || isLoading) && 'opacity-50 cursor-not-allowed'
              )}
              rows={1}
            />

            <button
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerUp}
              onPointerCancel={handleMicPointerCancel}
              disabled={micDisabled}
              title={voiceState === 'error' && voiceError ? `语音错误：${voiceError}` : '按住说话（Space）'}
              className={cn(
                'absolute right-12 bottom-2 p-2 rounded-[6px] transition-colors',
                voiceState === 'recording'
                  ? 'bg-rose-500 text-white'
                  : voiceState === 'transcribing'
                    ? 'bg-amber-500 text-white'
                    : 'bg-[#2a2a31] text-[#9a9aa3] hover:text-white',
                micDisabled && 'opacity-60 cursor-not-allowed'
              )}
            >
              {voiceState === 'transcribing'
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : <Mic className="h-4 w-4" />}
            </button>
            
            {/* Send Button */}
            <button
              onClick={handleSend}
              disabled={!inputValue.trim() || selectedCount === 0 || isLoading}
              className={cn(
                'absolute right-2 bottom-2 p-2 rounded-[6px] transition-colors',
                inputValue.trim() && selectedCount > 0 && !isLoading
                  ? 'bg-indigo-500 hover:bg-indigo-400 text-white'
                  : 'bg-[#2a2a31] text-[#5f5f69] cursor-not-allowed'
              )}
            >
              <Send className="h-4 w-4" />
            </button>
          </div>

          {DEMO_VOICE_MODE && voiceState === 'recording' && (
            <div className="mt-3 rounded-[8px] border border-emerald-400/30 bg-emerald-500/10 px-3 py-2">
              <div className="flex h-7 items-end gap-[3px]">
                {demoVoiceBars.map((level, index) => (
                  <span
                    key={`voice-bar-${index}`}
                    className="w-[4px] rounded-full bg-emerald-300/90 transition-all duration-100"
                    style={{ height: `${Math.max(14, Math.round(level * 100))}%` }}
                  />
                ))}
              </div>
            </div>
          )}
          
          {/* Quick Actions */}
          <div className="flex gap-2 mt-3">
            {[
              '检查 nginx 状态',
              '如果 nginx 停止就重启',
              pendingGlobalApprovalTaskId ? '批准重启' : '查看磁盘使用量',
              '开始守护这几台主机',
              '停止守护',
            ].map((action) => (
              <button
                key={action}
                onClick={() => setInputValue(action)}
                disabled={selectedCount === 0 || isLoading}
                className="px-3 py-1.5 text-[11px] text-[#7f7f89] bg-[#1a1a20] border border-[#2a2a31] rounded-[4px] hover:text-white hover:border-[#3a3a44] transition-colors disabled:opacity-50"
              >
                {action}
              </button>
            ))}
          </div>

        </div>
      </main>
    </div>
  );
}

export default GlobalAgentPanel;
