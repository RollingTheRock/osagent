// Copyright (C) 2026 AnalyseDeCircuit
// SPDX-License-Identifier: GPL-3.0-only

/**
 * AI HTTP Proxy — CORS-free fetch via Tauri backend
 *
 * Routes AI provider HTTP calls through the Rust backend (reqwest) to bypass
 * browser CORS restrictions. Essential for local providers like LM Studio,
 * Ollama, and any OpenAI-compatible server.
 */

import { invoke, Channel } from '@tauri-apps/api/core';

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

type AiFetchResponse = {
  status: number;
  body: string;
};

type AiTranscriptionResponse = {
  status: number;
  text: string;
};

type AiStreamChunk =
  | { type: 'status'; code: number }
  | { type: 'data'; data: string }
  | { type: 'error'; message: string };

// ═══════════════════════════════════════════════════════════════════════════
// Non-streaming fetch
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Non-streaming HTTP fetch through Tauri backend (bypasses CORS).
 * Used for model listing, model details, and other simple API calls.
 */
export async function aiFetch(
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }
): Promise<{ ok: boolean; status: number; body: string }> {
  const resp = await invoke<AiFetchResponse>('ai_fetch', {
    url,
    method: init?.method ?? 'GET',
    headers: init?.headers ?? {},
    body: init?.body ?? null,
    timeoutMs: init?.timeoutMs ?? null,
  });
  return {
    ok: resp.status >= 200 && resp.status < 300,
    status: resp.status,
    body: resp.body,
  };
}

export async function aiTranscribeAudio(
  url: string,
  init: {
    headers?: Record<string, string>;
    audioBase64: string;
    mimeType: string;
    filename: string;
    model: string;
    language?: string;
    prompt?: string;
    timeoutMs?: number;
  },
): Promise<{ ok: boolean; status: number; text: string }> {
  const resp = await invoke<AiTranscriptionResponse>('ai_transcribe_audio', {
    url,
    headers: init.headers ?? {},
    audio_base64: init.audioBase64,
    mime_type: init.mimeType,
    filename: init.filename,
    model: init.model,
    language: init.language ?? null,
    prompt: init.prompt ?? null,
    timeout_ms: init.timeoutMs ?? null,
  });
  return {
    ok: resp.status >= 200 && resp.status < 300,
    status: resp.status,
    text: resp.text,
  };
}

export async function aiTranscribeDashscopeRealtime(
  init: {
    wsUrl: string;
    headers?: Record<string, string>;
    audioBase64: string;
    mimeType: string;
    model: string;
    language?: string;
    sampleRate?: number;
    disfluencyRemovalEnabled?: boolean;
    timeoutMs?: number;
  },
): Promise<{ ok: boolean; status: number; text: string }> {
  const resp = await invoke<AiTranscriptionResponse>('ai_transcribe_dashscope_realtime', {
    ws_url: init.wsUrl,
    headers: init.headers ?? {},
    audio_base64: init.audioBase64,
    mime_type: init.mimeType,
    model: init.model,
    language: init.language ?? null,
    sample_rate: init.sampleRate ?? null,
    disfluency_removal_enabled: init.disfluencyRemovalEnabled ?? null,
    timeout_ms: init.timeoutMs ?? null,
  });
  return {
    ok: resp.status >= 200 && resp.status < 300,
    status: resp.status,
    text: resp.text,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Streaming fetch
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Streaming HTTP fetch through Tauri backend (bypasses CORS).
 * Returns a Response-like object with a readable body stream.
 *
 * The backend sends chunks via a Tauri Channel which are reassembled into
 * a ReadableStream that existing SSE parsing code can consume unchanged.
 */
export function aiFetchStreaming(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
): {
  /** Promise that resolves with { ok, status } once the HTTP status is known */
  response: Promise<{ ok: boolean; status: number }>;
  /** ReadableStream of UTF-8 encoded response body chunks */
  body: ReadableStream<Uint8Array>;
} {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array>;

  // Status is delivered as the first channel event
  let statusResolve: (val: { ok: boolean; status: number }) => void;
  let statusReject: (err: Error) => void;
  const response = new Promise<{ ok: boolean; status: number }>((resolve, reject) => {
    statusResolve = resolve;
    statusReject = reject;
    // Safety timeout: reject if backend never sends Status event (e.g. crash)
    setTimeout(() => reject(new Error('AI proxy: backend did not respond')), 30000);
  });

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });

  // Unique ID for this request — used to cancel the Rust HTTP stream
  const requestId = crypto.randomUUID();

  // When the abort signal fires, close the stream so the reader stops
  // and tell the Rust backend to cancel the HTTP request.
  if (init.signal) {
    const onAbort = () => {
      try { controller.close(); } catch { /* already closed */ }
      invoke('ai_fetch_stream_cancel', { requestId }).catch(() => {});
    };
    if (init.signal.aborted) {
      // Already aborted before we started
      onAbort();
    } else {
      init.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const channel = new Channel<AiStreamChunk>();
  channel.onmessage = (msg) => {
    switch (msg.type) {
      case 'status':
        statusResolve({ ok: msg.code >= 200 && msg.code < 300, status: msg.code });
        break;
      case 'data':
        try {
          controller.enqueue(encoder.encode(msg.data));
        } catch {
          // Stream already closed
        }
        break;
      case 'error':
        try {
          controller.error(new Error(msg.message));
        } catch {
          // Stream already errored/closed
        }
        break;
    }
  };

  // Start the streaming request (runs in background, resolves when stream ends)
  invoke('ai_fetch_stream', {
    requestId,
    url,
    method: init.method,
    headers: init.headers,
    body: init.body,
    onChunk: channel,
  })
    .then(() => {
      try {
        controller.close();
      } catch {
        // Already closed
      }
    })
    .catch((err) => {
      // If status hasn't been resolved yet, reject it
      statusReject(new Error(String(err)));
      try {
        controller.error(new Error(String(err)));
      } catch {
        // Already errored
      }
    });

  return { response, body };
}
