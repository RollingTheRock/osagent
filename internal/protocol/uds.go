package protocol

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"time"
)

type MessageType int

const (
	TypePolicyEvalRequest MessageType = iota + 1
	TypePolicyEvalResponse
	TypeExecRequest
	TypeExecResponse
	TypeExecProgress
	TypeStreamPart
	TypeTodoUpdate
	TypeRunningUpdate
	TypeIntentRequest
	TypeIntentResponse
	TypeHostListRequest
	TypeHostListResponse
	TypeHostProfileRequest
	TypeHostProfileResponse
	TypeAuditEvent
)

type Message struct {
	Type    MessageType     `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

type PolicyEvalRequest struct {
	RequestID          string                 `json:"request_id"`
	Capability         string                 `json:"capability"`
	RiskLevel          string                 `json:"risk_level"`
	Tags               []string               `json:"tags"`
	DryRun             bool                   `json:"dry_run"`
	Parameters         map[string]interface{} `json:"parameters"`
	TargetHosts        []string               `json:"target_hosts"`
	User               string                 `json:"user"`
	EnvironmentContext struct {
		EnvTag            string `json:"env_tag"`
		MaintenanceWindow bool   `json:"maintenance_window"`
	} `json:"environment_context"`
	PolicyHints map[string]interface{} `json:"policy_hints"`
}

type PolicyEvalResponse struct {
	RequestID          string   `json:"request_id"`
	Decision           string   `json:"decision"`
	DenyReasons        []string `json:"deny_reasons"`
	DangerTags         []string `json:"danger_tags"`
	EffectiveRiskLevel string   `json:"effective_risk_level"`
	ExecutionMode      string   `json:"execution_mode"`
	RequiredDryRun     bool     `json:"required_dry_run"`
	NeedsLLMReview     bool     `json:"needs_llm_review"`
	AuditTags          []string `json:"audit_tags"`
	PolicyVersion      string   `json:"policy_version"`
	EvaluatedAtMs      int64    `json:"evaluated_at_ms"`
}

type ExecRequest struct {
	RequestID     string        `json:"request_id"`
	Capability    string        `json:"capability"`
	ExecutionMode string        `json:"execution_mode"`
	DryRun        bool          `json:"dry_run"`
	Commands      []HostCommand `json:"commands"`
}

type HostCommand struct {
	Host       string            `json:"host"`
	Argv       []string          `json:"argv"`
	Sudo       bool              `json:"sudo"`
	TimeoutMs  int32             `json:"timeout_ms"`
	WorkingDir string            `json:"working_dir"`
	Env        map[string]string `json:"env"`
}

type ExecResponse struct {
	RequestID       string       `json:"request_id"`
	Results         []HostResult `json:"results"`
	TotalDurationMs int64        `json:"total_duration_ms"`
}

type HostResult struct {
	Host              string                 `json:"host"`
	Status            string                 `json:"status"`
	ExitCode          int32                  `json:"exit_code"`
	Stdout            string                 `json:"stdout"`
	Stderr            string                 `json:"stderr"`
	DurationMs        int64                  `json:"duration_ms"`
	EnvProfileVersion string                 `json:"env_profile_version"`
	StructuredOutput  map[string]interface{} `json:"structured_output"`
	Summary           string                 `json:"summary"`
}

type EnvironmentProfile struct {
	Host             string          `json:"host"`
	OSReleaseID      string          `json:"os_release_id"`
	OSReleaseIDLike  []string        `json:"os_release_id_like"`
	OSReleaseVersion string          `json:"os_release_version"`
	UnameKernel      string          `json:"uname_kernel"`
	UnameArch        string          `json:"uname_arch"`
	Binaries         map[string]bool `json:"binaries"`
	ProbedAt         int64           `json:"probed_at"`
	ProbeError       string          `json:"probe_error"`
}

type TodoState string

const (
	TodoPending    TodoState = "pending"
	TodoInProgress TodoState = "in_progress"
	TodoCompleted  TodoState = "completed"
	TodoBlocked    TodoState = "blocked"
)

type TodoItem struct {
	ID         string    `json:"id"`
	Label      string    `json:"label"`
	State      TodoState `json:"state"`
	Capability string    `json:"capability"`
	Hosts      []string  `json:"hosts"`
}

type RunningState struct {
	RequestID   string   `json:"request_id"`
	LLMStatus   string   `json:"llm_status"`
	Capability  string   `json:"capability"`
	Hosts       []string `json:"hosts"`
	DurationMs  int64    `json:"duration_ms"`
	Description string   `json:"description"`
}

type CapabilityBinding struct {
	Capability    string `json:"capability"`
	Provider      string `json:"provider"`
	RiskLevel     string `json:"risk_level"`
	NeedsApproval bool   `json:"needs_approval"`
	ExecutionMode string `json:"execution_mode"`
	Description   string `json:"description"`
}

type ResourceSnapshot struct {
	ResourceID   string   `json:"resource_id"`
	ResourceType string   `json:"resource_type"`
	NodeID       string   `json:"node_id"`
	ConnectionID string   `json:"connection_id,omitempty"`
	Status       string   `json:"status"`
	Capabilities []string `json:"capabilities"`
	SessionIDs   []string `json:"session_ids,omitempty"`
}

type NodeSnapshot struct {
	NodeID       string              `json:"node_id"`
	Host         string              `json:"host"`
	Label        string              `json:"label"`
	ConnectionID string              `json:"connection_id,omitempty"`
	EnvTag       string              `json:"env_tag"`
	DryRun       bool                `json:"dry_run"`
	Readiness    string              `json:"readiness"`
	Status       string              `json:"status"`
	Capabilities []CapabilityBinding `json:"capabilities"`
	Resources    []ResourceSnapshot  `json:"resources"`
	SessionIDs   []string            `json:"session_ids"`
	CreatedAt    float64             `json:"created_at"`
	UpdatedAt    float64             `json:"updated_at"`
}

type ProviderSnapshot struct {
	Provider                  string   `json:"provider"`
	ResourceTypes             []string `json:"resource_types"`
	Capabilities              []string `json:"capabilities"`
	NeedsApprovalCapabilities []string `json:"needs_approval_capabilities"`
}

type ResourceSessionSnapshot struct {
	ResourceSessionID string   `json:"resource_session_id"`
	SessionID         string   `json:"session_id"`
	NodeID            string   `json:"node_id"`
	Host              string   `json:"host"`
	ResourceID        string   `json:"resource_id"`
	ResourceType      string   `json:"resource_type"`
	ConnectionID      string   `json:"connection_id,omitempty"`
	ProviderNames     []string `json:"provider_names"`
	Status            string   `json:"status"`
	CreatedAt         float64  `json:"created_at"`
	UpdatedAt         float64  `json:"updated_at"`
}

type StreamPart struct {
	RequestID string                 `json:"request_id"`
	PartType  string                 `json:"part_type"`
	Payload   map[string]interface{} `json:"payload"`
}

func WriteMessage(conn net.Conn, msgType MessageType, payload interface{}) error {
	var data []byte
	var err error

	switch v := payload.(type) {
	case json.RawMessage:
		data = v
	case []byte:
		data = v
	default:
		data, err = json.Marshal(payload)
		if err != nil {
			return fmt.Errorf("marshal payload: %w", err)
		}
	}

	msg := Message{
		Type:    msgType,
		Payload: data,
	}

	msgData, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("marshal message: %w", err)
	}

	length := uint32(len(msgData))
	if err := binary.Write(conn, binary.BigEndian, length); err != nil {
		return fmt.Errorf("write length: %w", err)
	}

	if _, err := conn.Write(msgData); err != nil {
		return fmt.Errorf("write message: %w", err)
	}

	return nil
}

func ReadMessage(conn net.Conn) (*Message, error) {
	var length uint32
	if err := binary.Read(conn, binary.BigEndian, &length); err != nil {
		if err == io.EOF {
			return nil, err
		}
		return nil, fmt.Errorf("read length: %w", err)
	}

	if length > 50*1024*1024 {
		return nil, fmt.Errorf("message too large: %d bytes", length)
	}

	data := make([]byte, length)
	if _, err := io.ReadFull(conn, data); err != nil {
		return nil, fmt.Errorf("read message: %w", err)
	}

	var msg Message
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, fmt.Errorf("unmarshal message: %w", err)
	}

	return &msg, nil
}

func ReadMessageBuffered(reader *bufio.Reader) (*Message, error) {
	lengthBytes := make([]byte, 4)
	if _, err := io.ReadFull(reader, lengthBytes); err != nil {
		if err == io.EOF {
			return nil, err
		}
		return nil, fmt.Errorf("read length: %w", err)
	}
	length := binary.BigEndian.Uint32(lengthBytes)

	if length > 50*1024*1024 {
		return nil, fmt.Errorf("message too large: %d bytes", length)
	}

	data := make([]byte, length)
	if _, err := io.ReadFull(reader, data); err != nil {
		return nil, fmt.Errorf("read message: %w", err)
	}

	var msg Message
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, fmt.Errorf("unmarshal message: %w", err)
	}

	return &msg, nil
}

type UDSClient struct {
	socketPath string
}

func NewUDSClient(socketPath string) *UDSClient {
	return &UDSClient{socketPath: socketPath}
}

func (c *UDSClient) Connect() (net.Conn, error) {
	return net.DialTimeout("unix", c.socketPath, 5*time.Second)
}

func (c *UDSClient) Call(msgType MessageType, payload interface{}) (*Message, error) {
	conn, err := c.Connect()
	if err != nil {
		return nil, fmt.Errorf("connect: %w", err)
	}
	defer conn.Close()

	conn.SetDeadline(time.Now().Add(30 * time.Second))

	if err := WriteMessage(conn, msgType, payload); err != nil {
		return nil, fmt.Errorf("write request: %w", err)
	}

	return ReadMessage(conn)
}

type UDSServer struct {
	socketPath string
	listener   net.Listener
	handlers   map[MessageType]func(*Message) (*Message, error)
}

func NewUDSServer(socketPath string) *UDSServer {
	return &UDSServer{
		socketPath: socketPath,
		handlers:   make(map[MessageType]func(*Message) (*Message, error)),
	}
}

func (s *UDSServer) RegisterHandler(msgType MessageType, handler func(*Message) (*Message, error)) {
	s.handlers[msgType] = handler
}

func (s *UDSServer) Start() error {
	if err := os.Remove(s.socketPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove existing socket: %w", err)
	}

	listener, err := net.Listen("unix", s.socketPath)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	s.listener = listener

	go s.acceptLoop()
	return nil
}

func (s *UDSServer) Stop() error {
	if s.listener != nil {
		return s.listener.Close()
	}
	return nil
}

func (s *UDSServer) acceptLoop() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			if opErr, ok := err.(*net.OpError); ok && !opErr.Temporary() {
				return
			}
			continue
		}

		go s.handleConnection(conn)
	}
}

func (s *UDSServer) handleConnection(conn net.Conn) {
	defer conn.Close()

	reader := bufio.NewReader(conn)
	for {
		msg, err := ReadMessageBuffered(reader)
		if err != nil {
			return
		}

		handler, ok := s.handlers[msg.Type]
		if !ok {
			continue
		}

		response, err := handler(msg)
		if err != nil {
			continue
		}

		if response != nil {
			if err := WriteMessage(conn, response.Type, response.Payload); err != nil {
				return
			}
		}
	}
}
