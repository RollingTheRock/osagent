import { invoke } from '@tauri-apps/api/core';

export type OsagentHealth = {
  status: string;
  version?: string;
};

export type OsagentNodeResource = {
  resource_id: string;
  resource_type: string;
  status: string;
  capabilities?: string[];
  session_ids?: string[];
};

export type OsagentNode = {
  node_id: string;
  host: string;
  label?: string;
  env_tag?: string;
  dry_run?: boolean;
  readiness?: string;
  status?: string;
  capabilities?: Array<{
    capability: string;
    provider: string;
    risk_level: string;
    needs_approval: boolean;
    execution_mode: string;
    description: string;
  }>;
  resources?: OsagentNodeResource[];
  session_ids?: string[];
};

export type OsagentSession = {
  session_id: string;
  default_host?: string;
  target_hosts?: string[];
  node_ids?: string[];
  dry_run?: boolean;
  status?: string;
  pending_approval_id?: string | null;
  pending_question_id?: string | null;
  updated_at?: number;
};

export type OsagentMessagePart = {
  type?: string;
  text?: string;
  [key: string]: unknown;
};

export type OsagentMessage = {
  message_id?: string;
  role?: string;
  parts?: OsagentMessagePart[];
};

export type OsagentResourceSession = {
  resource_session_id: string;
  session_id: string;
  node_id: string;
  host: string;
  resource_id: string;
  resource_type: string;
  provider_names?: string[];
  status?: string;
  available_actions?: string[];
};

export type OsagentPreview = {
  status: string;
  request_id: string;
  session_id?: string;
  text?: string;
  capability?: string;
  confidence?: number;
  explanation?: string;
  risk_level?: string;
  tags?: string[];
  rendered_command?: string[];
  workflow_steps?: string[];
  target_hosts?: string[];
  dry_run?: boolean;
  policy_decision?: string;
  policy_execution_mode?: string;
  required_dry_run?: boolean;
  policy_version?: string;
  audit_tags?: string[];
  danger_tags?: string[];
  todo_items?: Array<Record<string, unknown>>;
  running_state?: Record<string, unknown> | null;
  stream_parts?: Array<Record<string, unknown>>;
  messages?: OsagentMessage[];
};

export type OsagentExecResult = {
  host: string;
  status: string;
  stdout?: string;
  stderr?: string;
  summary?: string;
  duration_ms?: number;
};

export type OsagentIntentResponse = {
  status: string;
  request_id: string;
  session_id?: string;
  message?: string;
  results?: OsagentExecResult[];
  total_duration_ms?: number;
  reasons?: string[];
  danger_reason?: string;
  danger_tags?: string[];
  audit_tags?: string[];
  running_state?: Record<string, unknown> | null;
  stream_parts?: Array<Record<string, unknown>>;
};

export type OsagentStreamPart = {
  part_type?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
};

export type OsagentGlobalTaskEvent = {
  event_id: string;
  type: string;
  message: string;
  data?: Record<string, unknown>;
  created_at?: number;
};

export type OsagentGlobalTask = {
  task_id: string;
  workflow: string;
  status: 'planned' | 'running' | 'awaiting_approval' | 'completed' | 'failed';
  input: {
    text?: string;
    service_name: string;
    target_hosts: string[];
    dry_run: boolean;
    env_tag: string;
    user: string;
  };
  host_assessment?: {
    running?: string[];
    stopped?: string[];
    unreachable?: string[];
    unknown?: string[];
  };
  pending_approval?: {
    approval_id: string;
    capability: string;
    parameters?: Record<string, unknown>;
    hosts: string[];
    reason?: string;
    required?: boolean;
    created_at?: number;
  } | null;
  step_results?: Record<string, unknown>;
  summary?: string;
  events?: OsagentGlobalTaskEvent[];
  created_at?: number;
  updated_at?: number;
};

export type OsagentGuardianEvent = {
  event_id: string;
  type: string;
  message: string;
  data?: Record<string, unknown>;
  created_at: number;
};

export type OsagentGuardianReport = {
  report_id: string;
  generated_at: number;
  host: string;
  diagnosis: string;
  impact: string;
  recommendations: string[];
  evidence?: Record<string, unknown>;
};

export type OsagentGuardianSubAgent = {
  agent_id: string;
  host: string;
  status: 'unknown' | 'healthy' | 'alert' | 'unreachable';
  consecutive_failures?: number;
  last_checked_at?: number | null;
  last_heartbeat_at?: number | null;
  last_transition_at?: number | null;
  last_result?: Record<string, unknown> | null;
};

export type OsagentGuardianPlan = {
  plan_id: string;
  name: string;
  status: 'planned' | 'running' | 'stopped' | 'failed';
  input: {
    target_hosts: string[];
    env_tag: string;
    user: string;
    process_name: string;
    process_path: string;
    process_runtime_seconds: number;
    check_interval_seconds: number;
    dry_run?: boolean;
    bootstrap_demo_process?: boolean;
    auto_start?: boolean;
  };
  sub_agents: OsagentGuardianSubAgent[];
  coordinator?: {
    status?: string;
    healthy_hosts?: number;
    alert_hosts?: number;
    unreachable_hosts?: number;
    last_report?: OsagentGuardianReport | null;
  };
  incidents?: {
    open?: Record<string, unknown>;
    history?: Record<string, unknown>[];
  };
  events?: OsagentGuardianEvent[];
  cycle_count?: number;
  summary?: string;
  bootstrap_result?: Record<string, unknown> | null;
  created_at?: number;
  updated_at?: number;
  started_at?: number | null;
  stopped_at?: number | null;
};

type AiFetchResponse = {
  status: number;
  body: string;
};

const OSAGENT_BASE_URL = 'http://127.0.0.1:18080';
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const LONG_REQUEST_TIMEOUT_MS = 120000;

type RequestOptions = {
  timeoutMs?: number;
};

function hasTauriRuntime(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  const candidate = window as typeof window & {
    __TAURI_INTERNALS__?: {
      invoke?: unknown;
      transformCallback?: unknown;
    };
  };

  return typeof candidate.__TAURI_INTERNALS__?.invoke === 'function'
    || typeof candidate.__TAURI_INTERNALS__?.transformCallback === 'function';
}

async function request<T>(path: string, init?: RequestInit, options?: RequestOptions): Promise<T> {
  const url = `${OSAGENT_BASE_URL}${path}`;
  const method = init?.method ?? 'GET';
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (init?.headers) {
    const extraHeaders = new Headers(init.headers);
    extraHeaders.forEach((value, key) => {
      headers[key] = value;
    });
  }

  if (hasTauriRuntime()) {
    const response = await invoke<AiFetchResponse>('ai_fetch', {
      url,
      method,
      headers,
      body: init?.body ? String(init.body) : null,
      timeoutMs,
    });

    if (response.status >= 400) {
      let detail = '';
      try {
        const payload = JSON.parse(response.body) as { detail?: unknown; message?: unknown };
        detail = String(payload.detail ?? payload.message ?? '').trim();
      } catch {
        detail = response.body.slice(0, 240).trim();
      }
      throw new Error(detail ? `osagent request failed (${response.status}): ${detail}` : `osagent request failed (${response.status})`);
    }

    return JSON.parse(response.body) as T;
  }

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const response = await fetch(url, {
    ...init,
    headers,
    signal: controller.signal,
  }).finally(() => {
    globalThis.clearTimeout(timer);
  });

  if (!response.ok) {
    let detail = '';
    try {
      const payload = (await response.clone().json()) as { detail?: unknown; message?: unknown };
      detail = String(payload.detail ?? payload.message ?? '').trim();
    } catch {
      detail = (await response.text()).slice(0, 240).trim();
    }
    throw new Error(detail ? `osagent request failed (${response.status}): ${detail}` : `osagent request failed (${response.status})`);
  }

  return (await response.json()) as T;
}

export const osagentApi = {
  health(): Promise<OsagentHealth> {
    return request<OsagentHealth>('/health');
  },

  listNodes(): Promise<{ nodes: OsagentNode[] }> {
    return request<{ nodes: OsagentNode[] }>('/nodes');
  },

  startSession(targetHosts: string[], envTag: string, dryRun: boolean): Promise<{ session: OsagentSession }> {
    return request<{ session: OsagentSession }>('/session/start', {
      method: 'POST',
      body: JSON.stringify({
        text: 'desktop shell session bootstrap',
        target_hosts: targetHosts,
        env_tag: envTag,
        dry_run: dryRun,
        user: 'desktop-shell',
      }),
    });
  },

  getSession(sessionId: string): Promise<{ session: OsagentSession }> {
    return request<{ session: OsagentSession }>(`/session/${sessionId}`);
  },

  getMessages(sessionId: string): Promise<{ session_id: string; messages: OsagentMessage[] }> {
    return request<{ session_id: string; messages: OsagentMessage[] }>(`/session/${sessionId}/messages`);
  },

  getResourceSessions(sessionId?: string): Promise<{ resource_sessions: OsagentResourceSession[] }> {
    const search = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
    return request<{ resource_sessions: OsagentResourceSession[] }>(`/resource-sessions${search}`);
  },

  previewIntent(input: {
    text: string;
    sessionId?: string;
    targetHosts: string[];
    envTag: string;
    dryRun: boolean;
  }): Promise<OsagentPreview> {
    return request<OsagentPreview>('/intent/preview', {
      method: 'POST',
      body: JSON.stringify({
        text: input.text,
        session_id: input.sessionId,
        target_hosts: input.targetHosts,
        env_tag: input.envTag,
        dry_run: input.dryRun,
        user: 'desktop-shell',
      }),
    }, { timeoutMs: LONG_REQUEST_TIMEOUT_MS });
  },

  executeIntent(input: {
    text: string;
    sessionId?: string;
    targetHosts: string[];
    envTag: string;
    dryRun: boolean;
    user?: string;
    dangerAcknowledged?: boolean;
  }): Promise<OsagentIntentResponse> {
    return request<OsagentIntentResponse>('/intent', {
      method: 'POST',
      body: JSON.stringify({
        text: input.text,
        session_id: input.sessionId,
        target_hosts: input.targetHosts,
        env_tag: input.envTag,
        dry_run: input.dryRun,
        user: input.user ?? 'desktop-shell',
        danger_acknowledged: Boolean(input.dangerAcknowledged),
      }),
    }, { timeoutMs: LONG_REQUEST_TIMEOUT_MS });
  },

  async streamIntent(
    input: {
      text: string;
      sessionId?: string;
      targetHosts: string[];
      envTag: string;
      dryRun: boolean;
      user?: string;
      dangerAcknowledged?: boolean;
    },
    handlers?: {
      onPart?: (part: OsagentStreamPart) => void;
    },
  ): Promise<OsagentIntentResponse> {
    const response = await fetch(`${OSAGENT_BASE_URL}/intent/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: input.text,
        session_id: input.sessionId,
        target_hosts: input.targetHosts,
        env_tag: input.envTag,
        dry_run: input.dryRun,
        user: input.user ?? 'desktop-shell',
        danger_acknowledged: Boolean(input.dangerAcknowledged),
      }),
    });

    if (!response.ok) {
      let detail = '';
      try {
        const payload = (await response.clone().json()) as { detail?: unknown; message?: unknown };
        detail = String(payload.detail ?? payload.message ?? '').trim();
      } catch {
        detail = (await response.text()).slice(0, 240).trim();
      }
      throw new Error(detail ? `osagent stream request failed (${response.status}): ${detail}` : `osagent stream request failed (${response.status})`);
    }

    if (!response.body) {
      throw new Error('osagent stream response has no body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let doneByMarker = false;
    let finalResult: OsagentIntentResponse | null = null;

    while (!doneByMarker) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        const dataLines = rawEvent
          .split('\n')
          .map((line) => line.trimEnd())
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());

        const data = dataLines.join('\n').trim();
        if (!data) {
          boundary = buffer.indexOf('\n\n');
          continue;
        }

        if (data === '[DONE]') {
          doneByMarker = true;
          break;
        }

        let parsed: OsagentStreamPart | null = null;
        try {
          parsed = JSON.parse(data) as OsagentStreamPart;
        } catch {
          parsed = null;
        }

        if (parsed) {
          handlers?.onPart?.(parsed);
          if (parsed.part_type === 'final_result' && parsed.payload && typeof parsed.payload === 'object') {
            finalResult = parsed.payload as unknown as OsagentIntentResponse;
          }
        }

        boundary = buffer.indexOf('\n\n');
      }
    }

    if (!finalResult) {
      throw new Error('osagent stream finished without final_result payload');
    }
    return finalResult;
  },

  createGlobalTask(input: {
    workflow?: string;
    text?: string;
    serviceName?: string;
    targetHosts: string[];
    envTag: string;
    dryRun?: boolean;
    user?: string;
  }): Promise<{ task: OsagentGlobalTask }> {
    return request<{ task: OsagentGlobalTask }>('/global-agent/plan', {
      method: 'POST',
      body: JSON.stringify({
        workflow: input.workflow,
        text: input.text,
        service_name: input.serviceName,
        target_hosts: input.targetHosts,
        env_tag: input.envTag,
        dry_run: Boolean(input.dryRun),
        user: input.user ?? 'desktop-shell',
      }),
    }, { timeoutMs: LONG_REQUEST_TIMEOUT_MS });
  },

  runGlobalTask(taskId: string): Promise<{ task: OsagentGlobalTask }> {
    return request<{ task: OsagentGlobalTask }>(
      `/global-agent/tasks/${encodeURIComponent(taskId)}/run`,
      { method: 'POST' },
      { timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
  },

  approveGlobalTask(taskId: string, input?: {
    approvedBy?: string;
    targetHosts?: string[];
    note?: string;
    dryRun?: boolean;
  }): Promise<{ task: OsagentGlobalTask }> {
    return request<{ task: OsagentGlobalTask }>(
      `/global-agent/tasks/${encodeURIComponent(taskId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({
          approved_by: input?.approvedBy ?? 'desktop-shell',
          target_hosts: input?.targetHosts,
          note: input?.note,
          dry_run: input?.dryRun,
        }),
      },
      { timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
  },

  getGlobalTask(taskId: string): Promise<{ task: OsagentGlobalTask }> {
    return request<{ task: OsagentGlobalTask }>(
      `/global-agent/tasks/${encodeURIComponent(taskId)}`,
      undefined,
      { timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
  },

  getGlobalTaskEvents(taskId: string): Promise<{ task_id: string; events: OsagentGlobalTaskEvent[] }> {
    return request<{ task_id: string; events: OsagentGlobalTaskEvent[] }>(
      `/global-agent/tasks/${encodeURIComponent(taskId)}/events`,
      undefined,
      { timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
  },

  createGuardianPlan(input: {
    name?: string;
    targetHosts: string[];
    processName?: string;
    processRuntimeSeconds?: number;
    checkIntervalSeconds?: number;
    envTag: string;
    dryRun?: boolean;
    autoStart?: boolean;
    bootstrapDemoProcess?: boolean;
  }): Promise<{ plan: OsagentGuardianPlan }> {
    return request<{ plan: OsagentGuardianPlan }>('/guardian-agent/plans', {
      method: 'POST',
      body: JSON.stringify({
        name: input.name,
        target_hosts: input.targetHosts,
        process_name: input.processName,
        process_runtime_seconds: input.processRuntimeSeconds,
        check_interval_seconds: input.checkIntervalSeconds,
        env_tag: input.envTag,
        dry_run: Boolean(input.dryRun),
        auto_start: input.autoStart ?? true,
        bootstrap_demo_process: input.bootstrapDemoProcess ?? true,
        user: 'desktop-shell',
      }),
    });
  },

  listGuardianPlans(): Promise<{ plans: OsagentGuardianPlan[] }> {
    return request<{ plans: OsagentGuardianPlan[] }>('/guardian-agent/plans');
  },

  getGuardianPlan(planId: string): Promise<{ plan: OsagentGuardianPlan }> {
    return request<{ plan: OsagentGuardianPlan }>(`/guardian-agent/plans/${encodeURIComponent(planId)}`);
  },

  getGuardianPlanEvents(planId: string): Promise<{ plan_id: string; events: OsagentGuardianEvent[] }> {
    return request<{ plan_id: string; events: OsagentGuardianEvent[] }>(
      `/guardian-agent/plans/${encodeURIComponent(planId)}/events`,
    );
  },

  startGuardianPlan(planId: string, requestedBy = 'desktop-shell'): Promise<{ plan: OsagentGuardianPlan }> {
    return request<{ plan: OsagentGuardianPlan }>(
      `/guardian-agent/plans/${encodeURIComponent(planId)}/start`,
      {
        method: 'POST',
        body: JSON.stringify({
          requested_by: requestedBy,
        }),
      },
    );
  },

  stopGuardianPlan(planId: string, requestedBy = 'desktop-shell'): Promise<{ plan: OsagentGuardianPlan }> {
    return request<{ plan: OsagentGuardianPlan }>(
      `/guardian-agent/plans/${encodeURIComponent(planId)}/stop`,
      {
        method: 'POST',
        body: JSON.stringify({
          requested_by: requestedBy,
        }),
      },
    );
  },
};
