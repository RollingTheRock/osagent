// Copyright (C) 2026 AnalyseDeCircuit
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

const MIN_RECORDING_MS = 300;
const MAX_RECORDING_MS = 60_000;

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

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

interface ConnectedNode {
  id: string;
  name: string;
  host: string;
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
      content: '你好！我是Global Agent，可以同时管理多台服务器。\n\n已连接 4 个节点。你可以问我：\n• "检查所有节点的nginx状态"\n• "在web服务器上重启服务"\n• "查看磁盘使用情况"',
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
  const pttKeyPressedRef = useRef(false);
  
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

  const cleanupRecordingResources = useCallback(() => {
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
      const message = error instanceof Error ? error.message : String(error);
      setVoiceState('error');
      setVoiceError(`麦克风不可用：${message}`);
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
    
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: inputValue.trim(),
      timestamp: Date.now(),
    };
    
    setMessages(prev => [...prev, userMessage]);
    setInputValue('');
    setIsLoading(true);
    
    // 模拟API调用
    setTimeout(() => {
      const assistantMessage: ChatMessage = {
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        content: `正在 ${selectedNodeIds.size} 个节点上执行操作...\n\n✓ web-server-01: nginx 运行正常\n✓ web-server-02: nginx 运行正常\n✗ db-master: 连接超时\n✓ cache-01: nginx 未安装（跳过）`,
        timestamp: Date.now(),
        hostResults: [
          { host: 'web-server-01', status: 'success', output: 'active (running)' },
          { host: 'web-server-02', status: 'success', output: 'active (running)' },
          { host: 'db-master', status: 'failed', error: 'Connection timeout' },
          { host: 'cache-01', status: 'success', output: 'not installed' },
        ],
      };
      
      setMessages(prev => [...prev, assistantMessage]);
      setIsLoading(false);
    }, 1500);
  }, [inputValue, isLoading, selectedNodeIds.size]);
  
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
    ? '录音中，松开 Space 或麦克风按钮结束…'
    : voiceState === 'transcribing'
      ? '正在转写语音…'
      : voiceState === 'error'
        ? (voiceError || '语音输入失败')
        : '按住 Space 说话，松开转文字；也可以按住麦克风按钮。';
  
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
                ? "输入任务指令，例如：检查nginx状态..." 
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
          
          {/* Quick Actions */}
          <div className="flex gap-2 mt-3">
            {['检查nginx', '查看磁盘', '重启服务', '查看日志'].map((action) => (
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
