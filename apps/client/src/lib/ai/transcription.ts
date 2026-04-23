// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

import { api } from '../api';
import { useSettingsStore } from '../../store/settingsStore';
import { aiFetch, aiTranscribeAudio, aiTranscribeDashscopeRealtime } from './aiFetch';
import type { AiProvider, AiProviderType } from '../../types';

const OPENAI_TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
const OPENAI_COMPAT_TRANSCRIBE_MODEL = 'whisper-1';
const DASHSCOPE_ASR_MODEL = 'paraformer-realtime-8k-v2';
const DASHSCOPE_REALTIME_WS_PATH = '/api-ws/v1/inference';
const DASHSCOPE_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TRANSCRIPTION_TIMEOUT_MS = 60_000;

function supportsTranscription(providerType: AiProviderType): boolean {
  return providerType === 'openai'
    || providerType === 'openai_compatible'
    || providerType === 'ollama';
}

function isDashscopeProvider(provider: AiProvider): boolean {
  return /dashscope(?:-intl)?\.aliyuncs\.com/i.test(provider.baseUrl);
}

function resolveTranscriptionProvider(aiSettings: ReturnType<typeof useSettingsStore.getState>['settings']['ai']): AiProvider {
  const activeProvider = aiSettings.providers.find((provider) => provider.id === aiSettings.activeProviderId);
  if (activeProvider && activeProvider.enabled) {
    return activeProvider;
  }

  const fallbackProvider = aiSettings.providers.find((provider) => provider.enabled);
  if (!fallbackProvider) {
    throw new Error('未找到可用的 AI Provider');
  }

  return fallbackProvider;
}

function resolveModel(provider: AiProvider, activeModel: string | null): string {
  if (isDashscopeProvider(provider)) {
    const candidate = (activeModel || provider.defaultModel || '').trim();
    if (candidate && /(qwen.*asr|fun-asr|paraformer|asr|whisper|transcrib|stt)/i.test(candidate)) {
      return candidate;
    }
    return DASHSCOPE_ASR_MODEL;
  }

  if (provider.type === 'openai') {
    return OPENAI_TRANSCRIBE_MODEL;
  }

  const candidate = (activeModel || provider.defaultModel || '').trim();
  if (candidate && /(transcrib|whisper|stt)/i.test(candidate)) {
    return candidate;
  }

  return provider.type === 'ollama'
    ? (candidate || 'whisper')
    : OPENAI_COMPAT_TRANSCRIBE_MODEL;
}

function normalizeLanguage(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const normalized = language.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.startsWith('zh')) return 'zh';
  if (normalized.startsWith('en')) return 'en';
  if (normalized.startsWith('ja')) return 'ja';
  if (normalized.startsWith('ko')) return 'ko';
  if (normalized.startsWith('fr')) return 'fr';
  if (normalized.startsWith('de')) return 'de';
  if (normalized.startsWith('es')) return 'es';
  if (normalized.startsWith('pt')) return 'pt';
  return normalized.split('-')[0];
}

function estimateBase64Bytes(base64: string): number {
  const len = base64.length;
  if (!len) return 0;
  let padding = 0;
  if (base64.endsWith('==')) padding = 2;
  else if (base64.endsWith('=')) padding = 1;
  return Math.floor((len * 3) / 4) - padding;
}

function resolveDashscopeChatCompletionsUrl(baseUrl: string): string {
  const cleanBaseUrl = baseUrl.replace(/\/+$/, '');
  if (cleanBaseUrl.endsWith('/chat/completions')) {
    return cleanBaseUrl;
  }
  if (cleanBaseUrl.endsWith('/compatible-mode/v1')) {
    return `${cleanBaseUrl}/chat/completions`;
  }
  if (/^https?:\/\/dashscope(?:-intl)?\.aliyuncs\.com$/i.test(cleanBaseUrl)) {
    return `${cleanBaseUrl}/compatible-mode/v1/chat/completions`;
  }
  return `${cleanBaseUrl}/chat/completions`;
}

function isParaformerRealtimeModel(model: string): boolean {
  return /paraformer-realtime/i.test(model);
}

function resolveDashscopeRealtimeWsUrl(baseUrl: string): string {
  const cleanBaseUrl = baseUrl.replace(/\/+$/, '');
  try {
    const parsed = new URL(cleanBaseUrl);
    const protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${parsed.host}${DASHSCOPE_REALTIME_WS_PATH}`;
  } catch {
    return `wss://dashscope.aliyuncs.com${DASHSCOPE_REALTIME_WS_PATH}`;
  }
}

function resolveDashscopeSampleRate(model: string): number {
  if (/8k/i.test(model)) return 8000;
  if (/16k/i.test(model)) return 16000;
  return 16000;
}

function extractDashscopeTranscriptionText(body: string): string {
  try {
    const data = JSON.parse(body) as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
      output_text?: string;
      transcript?: string;
      text?: string;
      error?: { message?: string };
      message?: string;
    };

    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) {
      return content.trim();
    }
    if (Array.isArray(content)) {
      const text = content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim();
      if (text) return text;
    }
    if (typeof data.output_text === 'string' && data.output_text.trim()) {
      return data.output_text.trim();
    }
    if (typeof data.transcript === 'string' && data.transcript.trim()) {
      return data.transcript.trim();
    }
    if (typeof data.text === 'string' && data.text.trim()) {
      return data.text.trim();
    }
    if (typeof data.error?.message === 'string' && data.error.message.trim()) {
      return data.error.message.trim();
    }
    if (typeof data.message === 'string' && data.message.trim()) {
      return data.message.trim();
    }
  } catch {
    // no-op
  }
  return body.trim();
}

async function transcribeWithDashscopeCompatibleApi(params: {
  baseUrl: string;
  model: string;
  apiKey: string;
  audioBase64: string;
  mimeType: string;
  language?: string;
  prompt?: string;
}): Promise<string> {
  if (!params.apiKey) {
    throw new Error('DashScope 语音转写需要有效的 API Key');
  }

  const audioBytes = estimateBase64Bytes(params.audioBase64);
  if (audioBytes > DASHSCOPE_MAX_AUDIO_BYTES) {
    throw new Error(`音频过大（${audioBytes} bytes），DashScope 当前限制为 10MB`);
  }

  const url = resolveDashscopeChatCompletionsUrl(params.baseUrl);
  const payload = {
    model: params.model,
    stream: false,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: {
              data: `data:${params.mimeType};base64,${params.audioBase64}`,
            },
          },
        ],
      },
    ],
    asr_options: {
      language: params.language ?? 'auto',
      enable_itn: false,
    },
    ...(params.prompt?.trim()
      ? {
          prompt: params.prompt.trim(),
        }
      : {}),
  };

  const resp = await aiFetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    timeoutMs: MAX_TRANSCRIPTION_TIMEOUT_MS,
  });

  const text = extractDashscopeTranscriptionText(resp.body);
  if (!resp.ok) {
    throw new Error(text || `DashScope 语音转写失败（${resp.status}）`);
  }
  if (!text) {
    throw new Error('DashScope 语音转写结果为空');
  }
  return text;
}

async function transcribeWithDashscopeRealtime(params: {
  baseUrl: string;
  model: string;
  apiKey: string;
  audioBase64: string;
  mimeType: string;
  language?: string;
}): Promise<string> {
  if (!params.apiKey) {
    throw new Error('DashScope 实时语音转写需要有效的 API Key');
  }

  const audioBytes = estimateBase64Bytes(params.audioBase64);
  if (audioBytes > DASHSCOPE_MAX_AUDIO_BYTES) {
    throw new Error(`音频过大（${audioBytes} bytes），DashScope 当前限制为 10MB`);
  }

  const wsUrl = resolveDashscopeRealtimeWsUrl(params.baseUrl);
  const sampleRate = resolveDashscopeSampleRate(params.model);
  const resp = await aiTranscribeDashscopeRealtime({
    wsUrl,
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
    },
    audioBase64: params.audioBase64,
    mimeType: params.mimeType,
    model: params.model,
    language: params.language,
    sampleRate,
    disfluencyRemovalEnabled: false,
    timeoutMs: Math.max(MAX_TRANSCRIPTION_TIMEOUT_MS, 75_000),
  });

  const text = resp.text.trim();
  if (!resp.ok) {
    throw new Error(text || `DashScope 实时语音转写失败（${resp.status}）`);
  }
  if (!text) {
    throw new Error('DashScope 实时语音转写结果为空');
  }
  return text;
}

export async function transcribeAudioWithActiveProvider(params: {
  audioBase64: string;
  mimeType: string;
  filename: string;
  language?: string;
  prompt?: string;
}): Promise<string> {
  const aiSettings = useSettingsStore.getState().settings.ai;
  const provider = resolveTranscriptionProvider(aiSettings);

  if (!supportsTranscription(provider.type)) {
    throw new Error('当前 Provider 不支持语音转写，请切换到 OpenAI / OpenAI Compatible / Ollama');
  }

  if (!provider.baseUrl?.trim()) {
    throw new Error('当前 Provider 缺少 Base URL');
  }

  let apiKey = '';
  if (provider.type !== 'ollama' && provider.type !== 'openai_compatible') {
    apiKey = (await api.getAiProviderApiKey(provider.id)) ?? '';
    if (!apiKey) {
      throw new Error('请先在设置中配置该 Provider 的 API Key');
    }
  } else {
    try {
      apiKey = (await api.getAiProviderApiKey(provider.id)) ?? '';
    } catch {
      apiKey = '';
    }
  }

  const cleanBaseUrl = provider.baseUrl.replace(/\/+$/, '');
  const model = resolveModel(provider, aiSettings.activeModel);
  const language = normalizeLanguage(params.language);

  if (isDashscopeProvider(provider)) {
    if (isParaformerRealtimeModel(model)) {
      return transcribeWithDashscopeRealtime({
        baseUrl: cleanBaseUrl,
        model,
        apiKey,
        audioBase64: params.audioBase64,
        mimeType: params.mimeType,
        language,
      });
    }

    return transcribeWithDashscopeCompatibleApi({
      baseUrl: cleanBaseUrl,
      model,
      apiKey,
      audioBase64: params.audioBase64,
      mimeType: params.mimeType,
      language,
      prompt: params.prompt,
    });
  }

  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const resp = await aiTranscribeAudio(`${cleanBaseUrl}/audio/transcriptions`, {
    headers,
    audioBase64: params.audioBase64,
    mimeType: params.mimeType,
    filename: params.filename,
    model,
    language,
    prompt: params.prompt,
    timeoutMs: MAX_TRANSCRIPTION_TIMEOUT_MS,
  });

  const text = resp.text.trim();
  if (!resp.ok) {
    throw new Error(text || `语音转写失败（${resp.status}）`);
  }
  if (!text) {
    throw new Error('语音转写结果为空');
  }
  return text;
}
