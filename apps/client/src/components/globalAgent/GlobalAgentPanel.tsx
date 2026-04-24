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
import { useIsTabActive } from '../../hooks/useTabActive';
import { transcribeAudioWithActiveProvider } from '../../lib/ai/transcription';
import { useSettingsStore } from '../../store/settingsStore';
import { useSessionTreeStore } from '../../store/sessionTreeStore';
import { useAppStore } from '../../store/appStore';
import {
  osagentApi,
  type OsagentGuardianEvent,
  type OsagentGuardianPlan,
} from '../../osagent/api';

const MIN_RECORDING_MS = 300;
const MAX_RECORDING_MS = 60_000;
const DEMO_VOICE_MODE = true;
const DEMO_VOICE_TEXT = '检查所有主机的nginx服务，如果有停止的，直接重启。';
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
          <div className="flex flex-wrap gap-2 mt-2">
            {message.hostResults.map((result, idx) => (
              <HostResultBadge key={idx} result={result} />
            ))}
          </div>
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
      content: '你好！我是Global Agent，可以派发守护子 Agent 到多台服务器。\n\n你可以说：\n• "开始守护这两台主机"\n• "停止守护"\n• "查看守护状态"',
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
      setVoiceState('transcribing');
      if (demoFillTimerRef.current) {
        clearTimeout(demoFillTimerRef.current);
      }
      demoFillTimerRef.current = setTimeout(() => {
        setInputValue(DEMO_VOICE_TEXT);
        setVoiceState('idle');
        setVoiceError(null);
        inputRef.current?.focus();
      }, DEMO_TRANSCRIBE_DELAY_MS);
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

    const isStopCommand = /停止|stop|结束守护|pause/i.test(commandText);

    try {
      if (isStopCommand && activePlanId) {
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
        setIsLoading(false);
        return;
      }

      const selectedReadyNodes = nodes
        .filter((node) => selectedNodeIds.has(node.id))
        .filter((node) => node.status !== 'offline')
        .slice(0, 2);

      if (selectedReadyNodes.length === 0) {
        throw new Error('请选择至少一个在线节点');
      }

      const targetHosts = selectedReadyNodes.map((node) => node.targetHost);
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
            `两个子 Agent 正在守护：${scopedHosts}。\n` +
            '演示进程会在约 45 秒后自然退出，届时会自动触发告警与诊断建议。',
          timestamp: Date.now(),
          hostResults: selectedReadyNodes.map((node) => ({
            host: node.host,
            status: 'running',
            output: 'Guardian sub-agent monitoring',
          })),
        },
      ]);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      setMessages((prev) => [
        ...prev,
        {
          id: `assistant-error-${Date.now()}`,
          role: 'assistant',
          content: `守护计划启动失败：${errorMessage}`,
          timestamp: Date.now(),
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  }, [activePlanId, inputValue, isLoading, nodes, selectedNodeIds]);
  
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

  const voiceHint = voiceState === 'recording'
    ? (DEMO_VOICE_MODE
      ? '演示录音中，松开 Space 自动填入指令…'
      : '录音中，松开 Space 或麦克风按钮结束…')
    : voiceState === 'transcribing'
      ? (DEMO_VOICE_MODE ? '正在生成演示语音转写…' : '正在转写语音…')
      : voiceState === 'error'
        ? (voiceError || '语音输入失败')
        : (DEMO_VOICE_MODE
          ? '演示模式：按住 Space 显示语音条，松开自动填入示例指令。'
          : '按住 Space 说话，松开转文字；也可以按住麦克风按钮。');
  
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
                ? "输入守护指令，例如：开始守护这两台主机..." 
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
              title="按住说话（Space）"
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
              <div className="text-[11px] text-emerald-300">语音输入中（演示）</div>
              <div className="mt-2 flex h-7 items-end gap-[3px]">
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
            {['开始守护这两台主机', '查看守护状态', '停止守护'].map((action) => (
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

          <div className={cn(
            'mt-2 text-[11px]',
            voiceState === 'error' ? 'text-rose-400' : 'text-[#6f6f79]'
          )}>
            {voiceHint}
          </div>
        </div>
      </main>
    </div>
  );
}

export default GlobalAgentPanel;
