# Global Agent 架构设计文档

## 1. 架构定位

### 1.1 当前架构回顾
```
┌─────────────────────────────────────────────────────────────┐
│                    Tauri GUI (OxideTerm)                     │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │
│  │ SessionTree │  │  Terminal   │  │    AI Chat Panel    │  │
│  │   (多host)   │  │  (单host)   │  │   (全局/单host)     │  │
│  └─────────────┘  └─────────────┘  └─────────────────────┘  │
│                                                              │
│  ┌─────────────────────────────────────────────────────────┐│
│  │              Global Agent (本设计新增)                   ││
│  │         跨host编排 · 任务分解 · 结果聚合                ││
│  └─────────────────────────────────────────────────────────┘│
└────────────────────────┬────────────────────────────────────┘
                         │ HTTP API
┌────────────────────────▼────────────────────────────────────┐
│                    osagent-core (Python)                     │
│              Session · Message · Part Runtime                │
└────────────────────────┬────────────────────────────────────┘
                         │ UDS / HTTP
    ┌────────────────────┼────────────────────┐
    ▼                    ▼                    ▼
┌─────────┐        ┌─────────┐        ┌─────────┐
│osagent- │        │osagent- │        │osagent- │
│policy   │        │exec     │        │tui      │
│(策略)   │        │(执行)   │        │(单host) │
└─────────┘        └─────────┘        └─────────┘
```

### 1.2 职责划分

| 组件 | 职责 | 形态 |
|------|------|------|
| **Tauri GUI** | 多host管理、Global Agent编排、结果展示 | GUI面板 |
| **osagent-tui** | 单host交互、本地agent辅助 | 独立终端 |
| **osagent-core** | Session runtime、消息路由、工具执行 | 后台服务 |
| **Global Agent** | 跨host任务分解、依赖管理、上下文传递 | Tauri组件 |

---

## 2. 核心概念

### 2.1 Global Task（全局任务）

跨多台服务器的复杂任务，支持：
- **顺序执行**：Step 1 → Step 2 → Step 3
- **条件分支**：根据Step 1结果决定Step 2在哪些host执行
- **并行执行**：同时在多台服务器执行
- **跨host数据传递**：A服务器获取配置，B服务器应用

### 2.2 Host Context（Host上下文）

每个host在执行时的环境：
```typescript
interface HostContext {
  nodeId: string;           // 节点ID
  host: string;             // 主机名/IP
  osType: string;           // Linux发行版/Windows/macOS
  capabilities: string[];   // 可用能力
  tuiSessionId?: string;    // 关联的TUI session（如果有）
}
```

### 2.3 Task Step（任务步骤）

```typescript
interface GlobalTaskStep {
  stepId: string;
  description: string;
  
  // 目标host选择策略
  targetHosts: {
    mode: 'all' | 'specific' | 'dynamic';
    hosts?: string[];           // specific模式
    condition?: string;         // dynamic模式: "prev.status == 'failed'"
  };
  
  // 执行内容
  action: {
    type: 'intent' | 'command' | 'copy';
    // intent: 自然语言意图
    // command: 具体命令
    // copy: 跨host文件复制
    payload: string;
  };
  
  // 依赖控制
  dependencies: {
    waitFor: string[];          // 等待哪些step完成
    condition?: string;         // 条件: "all.success" | "any.failed"
  };
  
  // 结果处理
  output: {
    key: string;                // 存储到context的key
    aggregation: 'per-host' | 'merge' | 'filter';
  };
}
```

---

## 3. 数据模型

### 3.1 GlobalTaskState

```typescript
interface GlobalTaskState {
  taskId: string;
  description: string;
  status: 'planning' | 'running' | 'paused' | 'completed' | 'failed';
  
  // 参与host
  targetHosts: HostContext[];
  
  // 执行计划
  steps: GlobalTaskStep[];
  currentStepIndex: number;
  
  // 执行上下文（跨step共享）
  context: Map<string, any>;
  
  // 结果收集
  results: {
    stepId: string;
    hostResults: Map<string, HostResult>;
    aggregated?: any;
  }[];
  
  // 元数据
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
}
```

### 3.2 HostResult

```typescript
interface HostResult {
  host: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  
  // 执行输出
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  
  // 结构化数据（如果action是intent）
  structuredOutput?: any;
  
  // 时间
  startedAt?: number;
  completedAt?: number;
  
  // 错误信息
  error?: string;
}
```

---

## 4. API设计

### 4.1 Global Agent Store API

```typescript
// 创建并启动全局任务
function createGlobalTask(
  description: string,
  targetNodeIds: string[],
  options?: {
    dryRun?: boolean;
    autoApprove?: boolean;
  }
): Promise<GlobalTaskState>;

// 暂停/恢复任务
function pauseGlobalTask(taskId: string): void;
function resumeGlobalTask(taskId: string): void;
function cancelGlobalTask(taskId: string): void;

// 获取任务状态
function getGlobalTask(taskId: string): GlobalTaskState;
function listGlobalTasks(): GlobalTaskState[];

// 手动触发下一步（用于approval模式）
function approveStep(taskId: string, stepId: string, approved: boolean): void;
```

### 4.2 与osagent-core交互API

```typescript
// 在指定host上执行intent
interface ExecuteIntentRequest {
  sessionId: string;
  text: string;
  targetHosts: string[];
  dryRun: boolean;
  envTag: string;
  user: string;
  dangerAcknowledged: boolean;
  // 新增：上下文传递
  context?: Map<string, any>;
}

// 执行结果
interface ExecuteIntentResponse {
  status: 'success' | 'failed' | 'needs_approval' | 'chat';
  results: HostResult[];
  contextUpdates?: Map<string, any>;  // 返回的上下文更新
}
```

---

## 5. 执行流程

### 5.1 典型场景：检查并恢复nginx服务

```
用户输入: "检查所有web服务器的nginx状态，如果停止则启动"

┌─────────────────────────────────────────────────────────────┐
│ Phase 1: 任务分解 (LLM/规则引擎)                             │
├─────────────────────────────────────────────────────────────┤
│ Step 1: 检查nginx状态 (所有web host)                         │
│   → 并行在所有web服务器执行: "systemctl status nginx"        │
│   → 收集结果到 context.nginxStatus                           │
│                                                              │
│ Step 2: 启动nginx (条件: status != active)                   │
│   → 动态选择: 只在status为inactive/failed的host执行          │
│   → 执行: "sudo systemctl start nginx"                       │
│   → 收集结果到 context.startResults                          │
│                                                              │
│ Step 3: 验证 (所有被启动的host)                              │
│   → 在Step 2执行过的host上再次检查状态                       │
│   → 生成最终报告                                             │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│ Phase 2: 执行编排                                            │
├─────────────────────────────────────────────────────────────┤
│ 1. 获取所有target host的session                              │
│ 2. 并行执行Step 1                                            │
│    ├─ web-01: ✓ active                                       │
│    ├─ web-02: ✗ inactive                                     │
│    └─ web-03: ✓ active                                       │
│ 3. 根据结果计算Step 2的targets: [web-02]                     │
│ 4. 执行Step 2                                                │
│    └─ web-02: ✓ started                                      │
│ 5. 执行Step 3                                                │
│    └─ web-02: ✓ active (verified)                            │
│ 6. 生成聚合报告                                              │
└─────────────────────────────────────────────────────────────┘
```

### 5.2 跨Host数据传递

```typescript
// 场景: 从A服务器获取配置，应用到B服务器

// Step 1: 在web-01读取配置
{
  stepId: 'read-config',
  targetHosts: { mode: 'specific', hosts: ['web-01'] },
  action: { type: 'command', payload: 'cat /etc/nginx/nginx.conf' },
  output: { key: 'nginxConfig', aggregation: 'per-host' }
}

// Step 2: 在web-02写入配置（使用Step 1的结果）
{
  stepId: 'write-config',
  targetHosts: { mode: 'specific', hosts: ['web-02'] },
  action: { 
    type: 'command', 
    payload: 'echo "{{context.nginxConfig.web-01}}" | sudo tee /etc/nginx/nginx.conf'
  },
  dependencies: { waitFor: ['read-config'] }
}
```

---

## 6. 通信机制

### 6.1 Tauri ↔ osagent-core

复用现有的HTTP API，通过`ai_fetch`调用：

```typescript
// oxideterm/src/lib/api.ts 扩展

export async function executeGlobalIntent(
  request: ExecuteIntentRequest
): Promise<ExecuteIntentResponse> {
  return invoke('ai_fetch', {
    url: 'http://127.0.0.1:18080/intent',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    timeoutMs: 120000,
  });
}

// 流式执行（用于长任务）
export async function* executeGlobalIntentStream(
  request: ExecuteIntentRequest
): AsyncGenerator<StreamPart> {
  const response = await fetch('http://127.0.0.1:18080/intent/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
  
  const reader = response.body?.getReader();
  // ... SSE解析
}
```

### 6.2 Host间上下文传递

通过osagent-core的内存存储：

```python
# services/core/src/osagent_core/context_store.py

class ContextStore:
    """跨host上下文存储（内存，task生命周期）"""
    
    def set(self, task_id: str, key: str, value: any, scope: str = 'task'):
        """
        scope: 
        - 'task': 整个task共享
        - 'host:{hostname}': 特定host
        - 'step:{step_id}': 特定step
        """
        
    def get(self, task_id: str, key: str, host_context: Optional[str] = None):
        """读取上下文，支持host隔离"""
        
    def query_hosts(self, task_id: str, condition: str) -> List[str]:
        """
        基于条件查询host列表
        例: query_hosts(task_id, "nginxStatus != 'active'")
        """
```

---

## 7. UI设计

### 7.1 Global Agent面板（Tauri GUI内嵌）

```
┌─────────────────────────────────────────────────────────────┐
│  🌐 Global Agent                                    [⚙️]    │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  Target Hosts (3 selected):                                │
│  ┌─────────┐ ┌─────────┐ ┌─────────┐                      │
│  │ web-01  │ │ web-02  │ │ web-03  │  [+ Add]             │
│  │  ✓ ready│ │  ✓ ready│ │  ✓ ready│                      │
│  └─────────┘ └─────────┘ └─────────┘                      │
│                                                             │
│  ┌─────────────────────────────────────────────────────┐   │
│  │ > Check nginx status and restart if needed         │   │
│  └─────────────────────────────────────────────────────┘   │
│                                                             │
│  [Execute]  [Dry Run]  [Stop]                              │
│                                                             │
├─────────────────────────────────────────────────────────────┤
│  Execution Progress:                                       │
│                                                             │
│  Step 1/3: Check nginx status                              │
│  ├─ web-01 ✓ active (running)                              │
│  ├─ web-02 ✗ inactive (dead)                              │
│  └─ web-03 ✓ active (running)                              │
│                                                             │
│  Step 2/3: Restart nginx (conditional)                     │
│  ├─ web-01 ⏭ skipped (already running)                     │
│  ├─ web-02 ● restarting...                                │
│  └─ web-03 ⏭ skipped (already running)                     │
│                                                             │
│  Step 3/3: Verify restart                                  │
│  └─ web-02 ⏳ pending                                      │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### 7.2 与现有AI Chat的集成

Global Agent可以作为AI Chat的一个特殊participant：

```typescript
// 在aiChatStore中识别global intent
const PARTICIPANTS = {
  // ... 现有participants
  GLOBAL_AGENT: {
    id: 'global-agent',
    name: 'Global Agent',
    description: 'Execute tasks across multiple hosts',
    canHandle: (input: string, context: ChatContext) => {
      // 检测是否涉及多host操作
      return input.includes('all hosts') || 
             input.includes('所有服务器') ||
             context.selectedNodes.length > 1;
    },
    tools: [/* global编排工具 */],
  },
};
```

---

## 8. 实现路径

### Phase 1: 基础设施 (Week 1)
1. **Context Store**: osagent-core添加跨host上下文存储
2. **API扩展**: 支持context传递的intent API
3. **Type定义**: 完整的GlobalTask类型定义

### Phase 2: Core逻辑 (Week 2)
1. **Task Planner**: LLM-based任务分解
2. **Execution Engine**: 步骤编排和执行
3. **Result Aggregator**: 结果聚合和报告

### Phase 3: Tauri集成 (Week 3)
1. **GlobalAgentStore**: Zustand store实现
2. **UI组件**: Global Agent面板
3. **与AI Chat集成**: 作为特殊participant

### Phase 4: 高级功能 (Week 4)
1. **可视化**: 任务依赖图
2. **模板**: 常用任务模板（备份、部署、巡检）
3. **历史**: 任务历史和回放

---

## 9. 关键技术决策

### 9.1 为什么不在TUI中实现？

| 方案 | 优点 | 缺点 |
|------|------|------|
| **TUI Global Mode** | 统一界面 | TUI是单host设计，多host会打破模型 |
| **Tauri GUI** ✅ | 自然的多host管理、更好的可视化、与现有架构一致 | 需要切换窗口 |

### 9.2 上下文传递机制

选择**osagent-core内存存储**而非直接host间通信：
- 简单可靠，不需要新的网络协议
- 与现有架构一致（core作为中心协调者）
- 支持离线host（结果先存core，host上线后获取）

### 9.3 任务分解策略

**LLM + 规则混合**：
- 简单任务（广播命令）→ 规则直接生成
- 复杂任务（条件分支）→ LLM分解为steps
- 人工确认：高风险操作需要用户approve每一步

---

## 10. 代码示例

见 `implementation/` 目录：
- `globalAgentStore.ts`: Zustand store实现
- `taskPlanner.ts`: 任务分解逻辑
- `executionEngine.ts`: 执行引擎
- `GlobalAgentPanel.tsx`: UI组件
