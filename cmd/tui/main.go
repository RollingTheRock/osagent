package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"github.com/osagent/osagent/cmd/tui/panel"
	"github.com/osagent/osagent/internal/config"
	"github.com/osagent/osagent/internal/protocol"
)

var (
	coreSocket      = flag.String("core-socket", "/tmp/osagent-core.sock", "Path to core Unix domain socket")
	version         = flag.Bool("version", false, "Print version and exit")
	defaultHostFlag = flag.String("default-host", "", "Initial default host context")
)

var Version = "dev"

type Mode int

const (
	ModeConsole Mode = iota
	ModeCopilot
)

type AutomationMode string

const (
	AutomationManual     AutomationMode = "manual"
	AutomationAssisted   AutomationMode = "assisted"
	AutomationGuidedAuto AutomationMode = "guided_auto"
)

type CopilotStatus string

const (
	CopilotReady           CopilotStatus = "ready"
	CopilotThinking        CopilotStatus = "thinking"
	CopilotStreaming       CopilotStatus = "streaming"
	CopilotWaitingApproval CopilotStatus = "waiting_approval"
	CopilotDegraded        CopilotStatus = "degraded"
)

type TodoState string

const (
	TodoPending    TodoState = "pending"
	TodoInProgress TodoState = "in_progress"
	TodoCompleted  TodoState = "completed"
	TodoBlocked    TodoState = "blocked"
)

type OverlayKind string

const (
	OverlayConfirm  OverlayKind = "confirm"
	OverlayApproval OverlayKind = "approval"
	OverlayDanger   OverlayKind = "danger"
)

const (
	mainPaneRatio      = 0.78
	collapsedRailWidth = 12
	minRailWidth       = 22
)

var (
	appBg        = lipgloss.Color("#09090B")
	panelBg      = lipgloss.Color("#18181B")
	cardBg       = lipgloss.Color("#1E1E22")
	hoverBg      = lipgloss.Color("#27272A")
	sunkenBg     = lipgloss.Color("#050506")
	textColor    = lipgloss.Color("#F4F4F5")
	mutedColor   = lipgloss.Color("#A1A1AA")
	borderColor  = lipgloss.Color("#2E2E33")
	strongBorder = lipgloss.Color("#3F3F46")
	activeBorder = lipgloss.Color("#EA580C")
	activeGlow   = lipgloss.Color("#C2410C")
	infoColor    = lipgloss.Color("#58A6FF")
	successColor = lipgloss.Color("#22C55E")
	warnColor    = lipgloss.Color("#EAB308")
	errorColor   = lipgloss.Color("#EF4444")

	semanticColors = map[string]lipgloss.Color{
		"bg":            appBg,
		"panel":         panelBg,
		"card":          cardBg,
		"hover":         hoverBg,
		"sunken":        sunkenBg,
		"text":          textColor,
		"muted":         mutedColor,
		"border":        borderColor,
		"strong-border": strongBorder,
		"accent":        activeBorder,
		"accent-glow":   activeGlow,
		"info":          infoColor,
		"success":       successColor,
		"warn":          warnColor,
		"error":         errorColor,
	}

	hostBarStyle = lipgloss.NewStyle().
			Background(cardBg).
			Foreground(textColor).
			Border(lipgloss.NormalBorder(), false, false, true, false).
			BorderForeground(borderColor).
			Padding(0, 1)

	footerStyle = lipgloss.NewStyle().
			Background(sunkenBg).
			Foreground(mutedColor).
			Border(lipgloss.NormalBorder(), true, false, false, false).
			BorderForeground(borderColor).
			Padding(0, 1)

	sectionTitleStyle = lipgloss.NewStyle().Foreground(activeBorder).Bold(true)
	overlayBaseStyle  = lipgloss.NewStyle().
				Border(lipgloss.RoundedBorder()).
				Padding(1, 2).
				Background(cardBg)
)

type Connection struct {
	Name   string
	Status string
	Tags   []string
}

type ProviderView struct {
	Name          string
	ResourceTypes []string
	Capabilities  int
	NeedsApproval int
}

type ResourceSessionView struct {
	Host      string
	Resource  string
	Status    string
	Providers []string
	SessionID string
}

type nodeSnapshotMsg struct {
	result map[string]interface{}
	err    error
}

type providerSnapshotMsg struct {
	result map[string]interface{}
	err    error
}

type resourceSessionSnapshotMsg struct {
	result map[string]interface{}
	err    error
}

type TodoItem struct {
	Label string
	State TodoState
}

type RunningState struct {
	LLMStatus  string
	Capability string
	Hosts      []string
	StartedAt  time.Time
}

type CopilotDraft struct {
	OriginalIntent string
	Capability     string
	Explanation    string
	RiskLevel      string
	Tags           []string
	Rendered       []string
	WorkflowSteps  []string
	Targets        []string
	Confidence     float64
	DryRun         bool
}

type TimelineEvent struct {
	At      time.Time
	Message string
}

type Overlay struct {
	Kind         OverlayKind
	Title        string
	Subtitle     string
	Content      []string
	Options      []string
	RequireInput string
	InputValue   string
}

type PendingAction struct {
	Kind        string
	Intent      string
	Host        string
	Argv        []string
	ForceDryRun bool
	DangerAck   bool
}

type execResultMsg struct {
	result *protocol.ExecResponse
	err    error
}

type policyResultMsg struct {
	result  *protocol.PolicyEvalResponse
	err     error
	pending *PendingAction
}

type intentResultMsg struct {
	result map[string]interface{}
	err    error
	intent string
}

type intentPreviewMsg struct {
	result map[string]interface{}
	err    error
	intent string
}

type streamChunkMsg struct {
	partType string
	payload  map[string]interface{}
	intent   string
	done     bool
}

type commandResultMsg struct {
	result map[string]interface{}
	err    error
	host   string
	argv   []string
}

type commandPreviewMsg struct {
	result map[string]interface{}
	err    error
	host   string
	argv   []string
}

type Model struct {
	width             int
	height            int
	sessionID         string
	input             textinput.Model
	outputPanel       *panel.OutputPanel
	railViewport      viewport.Model
	connections       []Connection
	providers         []ProviderView
	resourceSessions  []ResourceSessionView
	commandHistory    []string
	timeline          []TimelineEvent
	todo              []TodoItem
	running           *RunningState
	draft             *CopilotDraft
	overlay           *Overlay
	pendingAction     *PendingAction
	policyVersion     string
	defaultHost       string
	envTag            string
	dryRun            bool
	showThinking      bool
	mode              Mode
	automationMode    AutomationMode
	copilotStatus     CopilotStatus
	policyClient      *protocol.UDSClient
	execClient        *protocol.UDSClient
	railCollapsed     bool
	activeStageFilter string
	railDirty         bool
	railWidthCache    int
	mainStyle         lipgloss.Style
	sideStyle         lipgloss.Style
	hostBarStyle      lipgloss.Style
	actionFooterStyle lipgloss.Style
	streamChan        chan streamChunkMsg
	streamResult      map[string]interface{}
}

func NewModel() *Model {
	ti := textinput.New()
	ti.Placeholder = "Enter command or use > for copilot"
	ti.Focus()
	ti.CharLimit = 512
	ti.Width = 80
	ti.Prompt = ""

	return &Model{
		sessionID:         "",
		input:             ti,
		outputPanel:       panel.NewOutputPanel(),
		railViewport:      viewport.New(32, 20),
		connections:       []Connection{{Name: "localhost", Status: "ready", Tags: []string{"bootstrap"}}},
		providers:         make([]ProviderView, 0),
		resourceSessions:  make([]ResourceSessionView, 0),
		commandHistory:    make([]string, 0, 128),
		timeline:          make([]TimelineEvent, 0, 128),
		todo:              make([]TodoItem, 0, 8),
		defaultHost:       "localhost",
		envTag:            "dev",
		dryRun:            false,
		showThinking:      false,
		mode:              ModeConsole,
		automationMode:    AutomationManual,
		copilotStatus:     CopilotReady,
		policyClient:      protocol.NewUDSClient("/tmp/osagent-policy.sock"),
		execClient:        protocol.NewUDSClient("/tmp/osagent-exec.sock"),
		railCollapsed:     false,
		activeStageFilter: "",
		railDirty:         true,
		hostBarStyle:      hostBarStyle,
		actionFooterStyle: footerStyle,
	}
}

func (m *Model) Init() tea.Cmd {
	return tea.Batch(textinput.Blink, m.outputPanel.Init(), m.refreshNodes(), m.refreshProviders(), m.refreshResourceSessions())
}

func (m *Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmds []tea.Cmd

	switch msg := msg.(type) {
	case tea.KeyMsg:
		if m.overlay != nil {
			cmd := m.handleOverlayKey(msg)
			m.invalidateForRender()
			return m, cmd
		}

		switch msg.Type {
		case tea.KeyCtrlC, tea.KeyCtrlD:
			if msg.Type == tea.KeyCtrlD {
				_, cmd := m.outputPanel.Update(msg)
				m.invalidateForRender()
				return m, cmd
			}
			return m, tea.Quit
		case tea.KeyPgUp:
			_, cmd := m.outputPanel.Update(msg)
			m.invalidateForRender()
			return m, cmd
		case tea.KeyPgDown:
			_, cmd := m.outputPanel.Update(msg)
			m.invalidateForRender()
			return m, cmd
		case tea.KeyEnter:
			if m.overlay != nil {
				cmd := m.executePendingAction(false)
				m.invalidateForRender()
				return m, cmd
			}
			input := strings.TrimSpace(m.input.Value())
			if input == "" {
				return m, nil
			}
			m.recordCommand(input)
			m.input.SetValue("")
			cmd := m.executeCommand(input)
			m.invalidateForRender()
			return m, cmd
		default:
			switch msg.String() {
			case "ctrl+u":
				_, cmd := m.outputPanel.Update(msg)
				m.invalidateForRender()
				return m, cmd
			case "ctrl+r":
				m.railCollapsed = !m.railCollapsed
				m.railDirty = true
				m.invalidateForRender()
				return m, nil
			case "alt+up":
				m.railViewport.LineUp(1)
				m.invalidateForRender()
				return m, nil
			case "alt+down":
				m.railViewport.LineDown(1)
				m.invalidateForRender()
				return m, nil
			case "1", "2", "3", "a", "A", "0":
				if strings.TrimSpace(m.input.Value()) == "" {
					switch strings.ToUpper(msg.String()) {
					case "1":
						m.setStageFilter("P")
					case "2":
						m.setStageFilter("E")
					case "3":
						m.setStageFilter("R")
					case "A":
						m.setStageFilter("A")
					default:
						m.setStageFilter("")
					}
					m.invalidateForRender()
					return m, nil
				}
			}
			var inputCmd tea.Cmd
			m.input, inputCmd = m.input.Update(msg)
			cmds = append(cmds, inputCmd)
			m.invalidateForRender()
			return m, tea.Batch(cmds...)
		}

	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		mainWidth, sideWidth := m.layoutWidths()
		bodyHeight := m.bodyHeight()
		m.mainStyle = lipgloss.NewStyle().Width(mainWidth).Height(bodyHeight)
		m.sideStyle = lipgloss.NewStyle().Width(sideWidth).Height(bodyHeight)
		m.hostBarStyle = hostBarStyle.Width(m.width)
		m.actionFooterStyle = footerStyle.Width(m.width)
		m.outputPanel.SetSize(mainWidth-2, m.mainOutputHeight()-2)
		m.railViewport.Width = max(6, sideWidth-4)
		m.railViewport.Height = max(4, bodyHeight-2)
		m.input.Width = m.inputBoxInnerWidth(mainWidth)
		m.railDirty = true
		m.invalidateForRender()

	case streamChunkMsg:
		if msg.done {
			m.copilotStatus = CopilotReady
			m.running = nil
			m.todo = []TodoItem{
				{Label: "parse intent", State: TodoCompleted},
				{Label: "build draft", State: TodoCompleted},
				{Label: "await confirmation", State: TodoInProgress},
			}
			m.invalidateForRender()
			return m, tea.Batch(cmds...)
		}

		m.applyStreamPart(msg.partType, msg.payload)
		m.invalidateForRender()
		return m, tea.Batch(append(cmds, m.readStreamChunk())...)

	case intentPreviewMsg:
		m.running = nil
		if msg.err != nil {
			m.copilotStatus = CopilotDegraded
			m.addOutput(outputBlock("copilot:error", []string{msg.err.Error()}, "preview failed", true))
			m.addTimeline("copilot preview failed")
		} else {
			cmd := m.displayIntentPreviewResult(msg.intent, msg.result)
			if cmd != nil {
				cmds = append(cmds, cmd)
			}
			cmds = append(cmds, m.refreshNodes(), m.refreshProviders(), m.refreshResourceSessions())
		}
		m.invalidateForRender()

	case intentResultMsg:
		m.running = nil
		m.todo = nil
		if msg.err != nil {
			m.copilotStatus = CopilotDegraded
			m.addOutput(outputBlock("copilot:error", []string{msg.err.Error()}, "copilot request failed", true))
			m.addTimeline("copilot request failed")
		} else {
			m.displayIntentResult(msg.intent, msg.result)
			cmds = append(cmds, m.refreshNodes(), m.refreshProviders(), m.refreshResourceSessions())
		}
		m.invalidateForRender()

	case commandResultMsg:
		m.running = nil
		if msg.err != nil {
			m.copilotStatus = CopilotDegraded
			m.todo = []TodoItem{{Label: "command request failed", State: TodoBlocked}}
			m.addOutput(outputBlock("command:error", []string{msg.err.Error()}, "command failed", true))
			m.addTimeline("command execution request failed")
		} else {
			cmd := m.displayCommandResult(msg.result, msg.host, msg.argv)
			if cmd != nil {
				cmds = append(cmds, cmd)
			}
			cmds = append(cmds, m.refreshNodes(), m.refreshProviders(), m.refreshResourceSessions())
		}
		m.invalidateForRender()

	case commandPreviewMsg:
		m.running = nil
		if msg.err != nil {
			m.copilotStatus = CopilotDegraded
			m.todo = []TodoItem{{Label: "command preview failed", State: TodoBlocked}}
			m.addOutput(outputBlock("command:error", []string{msg.err.Error()}, "preview failed", true))
			m.addTimeline("command preview failed")
		} else {
			cmd := m.displayCommandPreviewResult(msg.result, msg.host, msg.argv)
			if cmd != nil {
				cmds = append(cmds, cmd)
			}
			cmds = append(cmds, m.refreshNodes(), m.refreshProviders(), m.refreshResourceSessions())
		}
		m.invalidateForRender()

	case nodeSnapshotMsg:
		if msg.err != nil {
			m.addTimeline("runtime node refresh failed")
		} else {
			m.applyNodeSnapshot(msg.result)
		}
		m.invalidateForRender()

	case providerSnapshotMsg:
		if msg.err != nil {
			m.addTimeline("provider refresh failed")
		} else {
			m.applyProviderSnapshot(msg.result)
		}
		m.invalidateForRender()

	case resourceSessionSnapshotMsg:
		if msg.err != nil {
			m.addTimeline("resource session refresh failed")
		} else {
			m.applyResourceSessionSnapshot(msg.result)
		}
		m.invalidateForRender()
	}

	_, cmd := m.outputPanel.Update(msg)
	if cmd != nil {
		cmds = append(cmds, cmd)
	}

	return m, tea.Batch(cmds...)
}

func (m *Model) handleOverlayKey(msg tea.KeyMsg) tea.Cmd {
	if m.overlay == nil {
		return nil
	}

	if m.overlay.Kind == OverlayDanger {
		switch msg.Type {
		case tea.KeyBackspace:
			if len(m.overlay.InputValue) > 0 {
				m.overlay.InputValue = m.overlay.InputValue[:len(m.overlay.InputValue)-1]
			}
			return nil
		case tea.KeyEnter:
			if m.overlay.RequireInput == "" || strings.EqualFold(strings.TrimSpace(m.overlay.InputValue), m.overlay.RequireInput) {
				if m.pendingAction != nil {
					m.pendingAction.DangerAck = true
				}
				return m.executePendingAction(false)
			}
			m.addTimeline("danger confirm phrase mismatch")
			return nil
		}
		switch msg.String() {
		case "d", "D":
			if m.pendingAction != nil {
				m.pendingAction.DangerAck = true
			}
			return m.executePendingAction(true)
		case "e", "E":
			m.injectPendingActionIntoInput()
			m.overlay = nil
			m.copilotStatus = CopilotReady
			return nil
		case "q", "Q", "n", "N", "esc":
			m.overlay = nil
			m.pendingAction = nil
			m.running = nil
			m.copilotStatus = CopilotReady
			m.addTimeline("overlay cancelled")
			return nil
		}
		if k := msg.String(); len(k) == 1 && k != " " {
			m.overlay.InputValue += k
			return nil
		}
	}

	switch msg.String() {
	case "enter", "y", "Y":
		return m.executePendingAction(false)
	case "d", "D":
		return m.executePendingAction(true)
	case "e", "E":
		m.injectPendingActionIntoInput()
		m.overlay = nil
		m.copilotStatus = CopilotReady
		return nil
	case "n", "N", "q", "Q", "esc":
		m.overlay = nil
		m.pendingAction = nil
		m.running = nil
		m.copilotStatus = CopilotReady
		m.addTimeline("overlay cancelled")
		return nil
	case "ctrl+c":
		return tea.Quit
	}

	return nil
}

func (m *Model) executeCommand(input string) tea.Cmd {
	parts := strings.Fields(input)
	if len(parts) == 0 {
		return nil
	}

	switch parts[0] {
	case ":help":
		m.showHelp()
	case ":hosts":
		m.showHosts()
	case ":connections":
		m.showConnections()
	case ":actions":
		m.showResourceActions(parts)
	case ":dry":
		m.handleDryCommand(parts)
	case ":mode":
		m.handleModeCommand(parts)
	case ":agent":
		m.mode = ModeCopilot
		m.addOutput(outputBlock("info", []string{"Copilot input mode enabled. You can also prefix a single request with >."}, "mode updated", false))
	case ":free":
		m.mode = ModeConsole
		m.addOutput(outputBlock("info", []string{"Console mode enabled. Use > to invoke copilot on demand."}, "mode updated", false))
	case ":auto":
		m.handleAutoCommand(parts)
	case ":thinking":
		m.showThinking = len(parts) > 1 && strings.EqualFold(parts[1], "on")
		m.addOutput(outputBlock("info", []string{fmt.Sprintf("Thinking visibility: %v", m.showThinking)}, "setting updated", false))
	case ":apikey":
		m.handleAPIKeyCommand(parts)
	case ":quit", ":q":
		os.Exit(0)
	default:
		trimmed := strings.TrimSpace(input)
		if strings.HasPrefix(trimmed, ">") {
			return m.previewIntent(strings.TrimSpace(strings.TrimPrefix(trimmed, ">")))
		}
		if m.mode == ModeCopilot {
			return m.previewIntent(trimmed)
		}
		if strings.HasPrefix(trimmed, "@") {
			return m.handleHostCommand(trimmed)
		}
		return m.prepareExecution(m.defaultHost, strings.Fields(trimmed))
	}

	return nil
}

func (m *Model) handleAPIKeyCommand(parts []string) {
	if len(parts) < 2 {
		m.addOutput(outputBlock("error", []string{"Usage: :apikey <your-api-key>"}, "missing API key", true))
		return
	}
	apiKey := parts[1]

	reqBody, _ := json.Marshal(map[string]string{"api_key": apiKey})
	resp, err := http.Post("http://127.0.0.1:18080/config/apikey", "application/json", bytes.NewBuffer(reqBody))
	if err != nil {
		m.addOutput(outputBlock("error", []string{fmt.Sprintf("Failed to set API key: %v", err)}, "config error", true))
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode == 200 {
		m.addOutput(outputBlock("info", []string{"API key configured successfully. LLM features enabled."}, "config updated", false))
	} else {
		m.addOutput(outputBlock("error", []string{fmt.Sprintf("Failed to set API key: HTTP %d", resp.StatusCode)}, "config error", true))
	}
}

func (m *Model) handleDryCommand(parts []string) {
	if len(parts) > 1 && parts[1] == "on" {
		m.dryRun = true
	} else if len(parts) > 1 && parts[1] == "off" {
		m.dryRun = false
	}
	m.addOutput(outputBlock("info", []string{fmt.Sprintf("Dry-run: %v", m.dryRun)}, "setting updated", false))
}

func (m *Model) handleModeCommand(parts []string) {
	if len(parts) > 1 {
		switch strings.ToLower(parts[1]) {
		case "agent", "copilot":
			m.mode = ModeCopilot
		case "free", "console":
			m.mode = ModeConsole
		}
	}
	modeLabel := "console"
	if m.mode == ModeCopilot {
		modeLabel = "copilot"
	}
	m.addOutput(outputBlock("info", []string{fmt.Sprintf("Input mode: %s", modeLabel)}, "mode updated", false))
}

func (m *Model) handleAutoCommand(parts []string) {
	if len(parts) > 1 {
		switch AutomationMode(strings.ToLower(parts[1])) {
		case AutomationManual, AutomationAssisted, AutomationGuidedAuto:
			m.automationMode = AutomationMode(strings.ToLower(parts[1]))
		}
	}
	m.addOutput(outputBlock("info", []string{fmt.Sprintf("Automation mode: %s", m.automationMode)}, "setting updated", false))
}

func (m *Model) handleHostCommand(input string) tea.Cmd {
	parts := strings.Fields(input)
	if len(parts) < 2 {
		m.addOutput(outputBlock("error", []string{"Usage: @host command"}, "input error", true))
		return nil
	}
	host := strings.TrimPrefix(parts[0], "@")
	return m.prepareExecution(host, parts[1:])
}

func (m *Model) prepareExecution(host string, argv []string) tea.Cmd {
	if len(argv) == 0 {
		return nil
	}
	m.draft = nil
	m.running = &RunningState{LLMStatus: "executing", Capability: argv[0], Hosts: []string{host}, StartedAt: time.Now()}
	m.todo = []TodoItem{{Label: fmt.Sprintf("run %s on %s", strings.Join(argv, " "), host), State: TodoInProgress}}
	m.copilotStatus = CopilotStreaming
	m.addTimeline(fmt.Sprintf("execute %s on %s", argv[0], host))
	return m.executeCommandRequest(host, argv, false, false)
}

func (m *Model) previewCommandRequest(host string, argv []string) tea.Cmd {
	return func() tea.Msg {
		reqBody := map[string]any{
			"session_id":   m.sessionID,
			"argv":         argv,
			"target_hosts": []string{host},
			"dry_run":      m.dryRun,
			"env_tag":      m.envTag,
			"user":         os.Getenv("USER"),
		}
		jsonData, err := json.Marshal(reqBody)
		if err != nil {
			return commandPreviewMsg{err: err, host: host, argv: argv}
		}
		client := &http.Client{Timeout: 30 * time.Second}
		resp, err := client.Post("http://127.0.0.1:18080/command/preview", "application/json", bytes.NewBuffer(jsonData))
		if err != nil {
			return commandPreviewMsg{err: err, host: host, argv: argv}
		}
		defer resp.Body.Close()
		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return commandPreviewMsg{err: err, host: host, argv: argv}
		}
		return commandPreviewMsg{result: result, host: host, argv: argv}
	}
}

func (m *Model) executeCommandRequest(host string, argv []string, forceDryRun bool, dangerAcknowledged bool) tea.Cmd {
	return func() tea.Msg {
		reqBody := map[string]any{
			"session_id":          m.sessionID,
			"argv":                argv,
			"target_hosts":        []string{host},
			"dry_run":             m.dryRun || forceDryRun,
			"env_tag":             m.envTag,
			"user":                os.Getenv("USER"),
			"danger_acknowledged": dangerAcknowledged,
		}
		jsonData, err := json.Marshal(reqBody)
		if err != nil {
			return commandResultMsg{err: err, host: host, argv: argv}
		}
		client := &http.Client{Timeout: 30 * time.Second}
		resp, err := client.Post("http://127.0.0.1:18080/command/execute", "application/json", bytes.NewBuffer(jsonData))
		if err != nil {
			return commandResultMsg{err: err, host: host, argv: argv}
		}
		defer resp.Body.Close()
		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return commandResultMsg{err: err, host: host, argv: argv}
		}
		return commandResultMsg{result: result, host: host, argv: argv}
	}
}

func (m *Model) previewIntent(intent string) tea.Cmd {
	if intent == "" {
		return nil
	}

	m.addOutput(typedOutputBlock("decision", "user", []string{intent}, "user request", false))

	m.copilotStatus = CopilotThinking
	m.draft = &CopilotDraft{OriginalIntent: intent, Targets: []string{m.getCurrentHost()}, DryRun: m.dryRun}
	m.running = &RunningState{LLMStatus: "thinking", Capability: "intent_preview", Hosts: []string{m.getCurrentHost()}, StartedAt: time.Now()}
	m.todo = []TodoItem{
		{Label: "parse intent", State: TodoCompleted},
		{Label: "build draft", State: TodoInProgress},
		{Label: "await confirmation", State: TodoPending},
	}
	m.addTimeline("copilot preview requested")

	return m.streamIntentPreview(intent)
}

func (m *Model) streamIntentPreview(intent string) tea.Cmd {
	m.streamChan = make(chan streamChunkMsg, 1000)
	m.streamResult = make(map[string]interface{})

	go func() {
		defer close(m.streamChan)

		reqBody := map[string]interface{}{
			"session_id":   m.sessionID,
			"text":         intent,
			"target_hosts": []string{m.getCurrentHost()},
			"dry_run":      m.dryRun,
			"env_tag":      m.envTag,
			"user":         os.Getenv("USER"),
		}
		jsonData, err := json.Marshal(reqBody)
		if err != nil {
			select {
			case m.streamChan <- streamChunkMsg{intent: intent, done: true}:
			default:
			}
			return
		}

		client := &http.Client{
			Timeout: 120 * time.Second,
			Transport: &http.Transport{
				DisableCompression: true,
			},
		}
		resp, err := client.Post("http://127.0.0.1:18080/intent/preview/stream", "application/json", bytes.NewBuffer(jsonData))
		if err != nil {
			select {
			case m.streamChan <- streamChunkMsg{intent: intent, done: true}:
			default:
			}
			return
		}
		defer resp.Body.Close()

		var allParts []map[string]interface{}
		var streamedText strings.Builder
		questionHeader := ""
		questionMessage := ""
		questionOptions := []string{}
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			data := strings.TrimPrefix(line, "data: ")
			if data == "[DONE]" {
				break
			}

			var part map[string]interface{}
			if err := json.Unmarshal([]byte(data), &part); err != nil {
				continue
			}

			allParts = append(allParts, part)

			partType := asString(part["part_type"])
			payload, _ := part["payload"].(map[string]interface{})
			if partType == "text_delta" {
				streamedText.WriteString(asString(payload["text"]))
			}
			if partType == "question" {
				questionHeader = asString(payload["header"])
				questionMessage = asString(payload["question"])
				questionOptions = asStringSlice(payload["options"])
			}
			select {
			case m.streamChan <- streamChunkMsg{
				partType: partType,
				payload:  payload,
				intent:   intent,
				done:     false,
			}:
			default:
			}
		}

		if err := scanner.Err(); err != nil {
			select {
			case m.streamChan <- streamChunkMsg{intent: intent, done: true}:
			default:
			}
			return
		}

		status := "success"
		for _, part := range allParts {
			if partType := asString(part["part_type"]); partType == "final_summary" {
				if payload, ok := part["payload"].(map[string]interface{}); ok {
					status = asString(payload["status"])
				}
				break
			}
		}

		streamedMessage := strings.TrimSpace(streamedText.String())
		m.streamResult = map[string]interface{}{
			"status":       status,
			"intent":       intent,
			"stream_parts": allParts,
		}
		if streamedMessage != "" {
			m.streamResult["message"] = streamedMessage
		}
		if status == "question" {
			m.streamResult["header"] = valueOr(questionHeader, "Need clarification")
			if questionMessage != "" {
				m.streamResult["message"] = questionMessage
			}
			if len(questionOptions) > 0 {
				m.streamResult["options"] = questionOptions
			}
		}
		select {
		case m.streamChan <- streamChunkMsg{intent: intent, done: true}:
		default:
		}
	}()

	return m.readStreamChunk()
}

func (m *Model) readStreamChunk() tea.Cmd {
	return func() tea.Msg {
		if m.streamChan == nil {
			return nil
		}
		chunk, ok := <-m.streamChan
		if !ok {
			if m.streamResult != nil {
				result := m.streamResult
				m.streamResult = nil
				m.streamChan = nil
				return intentPreviewMsg{result: result, intent: ""}
			}
			return nil
		}
		if chunk.done {
			if m.streamResult != nil {
				result := m.streamResult
				m.streamResult = nil
				m.streamChan = nil
				return intentPreviewMsg{result: result, intent: chunk.intent}
			}
			return nil
		}
		return chunk
	}
}

func (m *Model) executeIntent(intent string, forceDryRun bool, dangerAcknowledged bool) tea.Cmd {
	m.copilotStatus = CopilotStreaming
	m.running = &RunningState{LLMStatus: "streaming", Capability: "copilot", Hosts: []string{m.getCurrentHost()}, StartedAt: time.Now()}
	m.todo = []TodoItem{{Label: "execute copilot workflow", State: TodoInProgress}}
	m.addTimeline("copilot execution started")
	dryRun := m.dryRun || forceDryRun
	targetHost := m.getCurrentHost()
	return func() tea.Msg {
		reqBody := map[string]any{
			"session_id":          m.sessionID,
			"text":                intent,
			"target_hosts":        []string{targetHost},
			"dry_run":             dryRun,
			"env_tag":             m.envTag,
			"user":                os.Getenv("USER"),
			"danger_acknowledged": dangerAcknowledged,
		}
		jsonData, err := json.Marshal(reqBody)
		if err != nil {
			return intentResultMsg{err: err, intent: intent}
		}
		client := &http.Client{Timeout: 120 * time.Second}
		resp, err := client.Post("http://127.0.0.1:18080/intent", "application/json", bytes.NewBuffer(jsonData))
		if err != nil {
			return intentResultMsg{err: err, intent: intent}
		}
		defer resp.Body.Close()
		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return intentResultMsg{err: err, intent: intent}
		}
		return intentResultMsg{result: result, intent: intent}
	}
}

func (m *Model) displayIntentPreviewResult(intent string, result map[string]interface{}) tea.Cmd {
	m.updateSessionFromResult(result)
	m.applyMessagesFromResult(result)
	status, _ := result["status"].(string)

	if status == "chat" {
		msg := valueOr(asString(result["message"]), "")
		m.copilotStatus = CopilotReady
		m.todo = todoItemsFromResult(result, nil)
		m.running = runningStateFromResult(result, nil)
		if msg != "" && !resultHasStreamPart(result, "text_delta") {
			lines := []string{msg}
			m.addOutput(typedOutputBlock("decision", "assistant", lines, "copilot response", false))
		}
		return nil
	}
	if status == "question" {
		msg := valueOr(asString(result["message"]), "")
		m.copilotStatus = CopilotWaitingApproval
		m.todo = todoItemsFromResult(result, nil)
		m.running = runningStateFromResult(result, nil)
		m.overlay = &Overlay{
			Kind:     OverlayApproval,
			Title:    valueOr(asString(result["header"]), "Need clarification"),
			Subtitle: "copilot needs your answer before continuing",
			Content:  []string{msg},
			Options:  []string{"[e] answer in input", "[q] cancel"},
		}
		return nil
	}
	if status == "error" {
		msg, _ := result["message"].(string)
		m.addOutput(outputBlock("copilot:error", []string{msg}, "preview failed", true))
		m.copilotStatus = CopilotDegraded
		return nil
	}

	capability, _ := result["capability"].(string)
	explanation, _ := result["explanation"].(string)
	riskLevel, _ := result["risk_level"].(string)
	confidence, _ := result["confidence"].(float64)
	tags := asStringSlice(result["tags"])
	rendered := asStringSlice(result["rendered_command"])
	workflowSteps := asStringSlice(result["workflow_steps"])
	targets := asStringSlice(result["target_hosts"])
	policyDecision, _ := result["policy_decision"].(string)
	policyExecutionMode, _ := result["policy_execution_mode"].(string)
	requiredDryRun, _ := result["required_dry_run"].(bool)
	policyVersion, _ := result["policy_version"].(string)
	auditTags := asStringSlice(result["audit_tags"])
	dangerTags := asStringSlice(result["danger_tags"])

	m.draft = &CopilotDraft{
		OriginalIntent: intent,
		Capability:     capability,
		Explanation:    explanation,
		RiskLevel:      riskLevel,
		Tags:           tags,
		Rendered:       rendered,
		WorkflowSteps:  workflowSteps,
		Targets:        targets,
		Confidence:     confidence,
		DryRun:         m.dryRun || requiredDryRun,
	}
	m.todo = todoItemsFromResult(result, []TodoItem{
		{Label: "parse intent", State: TodoCompleted},
		{Label: "build copilot draft", State: TodoCompleted},
		{Label: "confirm execution", State: TodoInProgress},
	})
	m.running = runningStateFromResult(result, m.running)
	m.copilotStatus = CopilotReady
	m.addTimeline(fmt.Sprintf("copilot draft ready for %s", capability))

	lines := []string{
		fmt.Sprintf("capability: %s", capability),
		fmt.Sprintf("targets: %s", strings.Join(targets, ", ")),
		fmt.Sprintf("risk: %s · policy: %s · mode: %s", riskLevel, valueOr(policyDecision, "allow"), valueOr(policyExecutionMode, "concurrent")),
	}
	if len(rendered) > 0 {
		lines = append(lines, "run: "+strings.Join(rendered, " "))
	}
	if m.showThinking && explanation != "" {
		lines = append(lines, "why: "+wrapLine(strings.TrimSpace(explanation)))
	}
	m.addOutput(typedOutputBlock("decision", "assistant", lines, "draft ready", false))

	m.policyVersion = valueOr(policyVersion, m.policyVersion)
	m.pendingAction = &PendingAction{Kind: "intent", Intent: intent, ForceDryRun: requiredDryRun}
	isDanger := len(dangerTags) > 0
	if policyDecision == "deny" {
		m.todo = []TodoItem{{Label: "policy denied draft", State: TodoBlocked}}
		denyLines := append([]string{"draft denied"}, auditTags...)
		m.addOutput(typedOutputBlock("attention", "copilot:denied", denyLines, valueOr(policyVersion, "policy denied"), true))
		m.pendingAction = nil
		return nil
	}
	if shouldAutoExecute(m.automationMode, riskLevel, isDanger) {
		m.addTimeline("automation mode auto-executed low-risk copilot draft")
		return m.executePendingAction(false)
	}

	if isDanger {
		content := append([]string{"The draft maps to a destructive or high-impact command."}, dangerTags...)
		if len(rendered) > 0 {
			content = append(content, "command: "+strings.Join(rendered, " "))
		}
		m.overlay = &Overlay{
			Kind:         OverlayDanger,
			Title:        "Dangerous Copilot Draft",
			Subtitle:     fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
			Content:      content,
			Options:      []string{"type DELETE + Enter", "[d] dry-run", "[e] edit", "[q] cancel"},
			RequireInput: "DELETE",
		}
		m.copilotStatus = CopilotWaitingApproval
		return nil
	}

	if policyDecision == "needs_approval" {
		m.copilotStatus = CopilotWaitingApproval
		m.overlay = &Overlay{
			Kind:     OverlayApproval,
			Title:    "Copilot Draft Needs Approval",
			Subtitle: fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
			Content:  []string{fmt.Sprintf("The draft requires your approval before execution.")},
			Options:  []string{"[Enter] approve", "[d] dry-run", "[e] edit", "[q] cancel"},
		}
		return nil
	}
	m.overlay = &Overlay{
		Kind:     OverlayConfirm,
		Title:    "Copilot Draft Confirm",
		Subtitle: fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
		Content:  []string{fmt.Sprintf("Review the draft and choose an action.")},
		Options:  []string{"[Enter] execute", "[d] dry-run", "[e] edit", "[q] cancel"},
	}
	return nil
}

func (m *Model) executePendingAction(forceDryRun bool) tea.Cmd {
	if m.pendingAction == nil {
		m.overlay = nil
		return nil
	}
	action := *m.pendingAction
	m.overlay = nil
	m.pendingAction = nil
	switch action.Kind {
	case "intent":
		return m.executeIntent(action.Intent, forceDryRun || action.ForceDryRun, action.DangerAck)
	case "command":
		return m.executeCommandRequest(action.Host, action.Argv, forceDryRun || action.ForceDryRun, action.DangerAck)
	}
	return nil
}

func (m *Model) injectPendingActionIntoInput() {
	if m.pendingAction == nil {
		return
	}
	switch m.pendingAction.Kind {
	case "intent":
		m.input.SetValue("> " + m.pendingAction.Intent)
	case "command":
		prefix := ""
		if m.pendingAction.Host != "" && m.pendingAction.Host != m.defaultHost {
			prefix = "@" + m.pendingAction.Host + " "
		}
		m.input.SetValue(prefix + strings.Join(m.pendingAction.Argv, " "))
	}
}

func (m *Model) showHelp() {
	m.addOutput(outputBlock("help", []string{
		":help                Show help",
		":hosts               List host context",
		":dry on|off          Toggle dry-run",
		":mode console        Console-first input mode",
		":mode copilot        Copilot-first input mode",
		":auto manual         Always stop for confirmation",
		":auto assisted       Auto-run low-risk drafts",
		":auto guided_auto    Same as assisted for this slice, with stronger intent",
		":thinking on|off     Toggle reasoning visibility in rail",
		"> intent             Ask copilot and review draft first",
		"@host cmd            Run command on specific host",
		"cmd                  Run command on default host",
		"ctrl+r               Collapse/expand right role board",
		"1/2/3/A/0            Filter output by Planner/Executor/Reviewer/Approval/all",
	}, "Ctrl+C quit · Enter send", false))
}

func (m *Model) showHosts() {
	lines := []string{"Runtime nodes:"}
	for _, c := range m.connections {
		lines = append(lines, fmt.Sprintf("%s %s [%s]", renderConnectionGlyph(c.Status), c.Name, strings.Join(c.Tags, ", ")))
	}
	m.addOutput(outputBlock("info", lines, fmt.Sprintf("default host: %s", m.defaultHost), false))
}

func (m *Model) showResourceActions(parts []string) {
	if len(parts) < 2 {
		m.addOutput(outputBlock("info", []string{"Usage: :actions <resource_type> or :actions list"}, "show available actions for resource types", false))
		return
	}

	subcommand := strings.ToLower(parts[1])
	if subcommand == "list" {
		lines := []string{"Available resource action categories:"}
		lines = append(lines, "  terminal: attach, resize, send_input, disconnect")
		lines = append(lines, "  service: start, stop, restart, status, logs")
		lines = append(lines, "  logs: tail, download, clear, grep")
		lines = append(lines, "  files: read, write, delete, list, watch")
		lines = append(lines, "  network: ping, traceroute, port_scan, bandwidth")
		lines = append(lines, "  packages: install, remove, update, list")
		lines = append(lines, "  copilot_session: pause, resume, archive, status")
		m.addOutput(outputBlock("info", lines, "resource actions", false))
		return
	}

	actionMap := map[string][]string{
		"terminal":        {"attach", "resize", "send_input", "disconnect"},
		"service":         {"start", "stop", "restart", "status", "logs"},
		"logs":            {"tail", "download", "clear", "grep"},
		"files":           {"read", "write", "delete", "list", "watch"},
		"network":         {"ping", "traceroute", "port_scan", "bandwidth"},
		"packages":        {"install", "remove", "update", "list"},
		"copilot_session": {"pause", "resume", "archive", "status"},
	}

	actions, ok := actionMap[subcommand]
	if !ok {
		m.addOutput(outputBlock("error", []string{fmt.Sprintf("Unknown resource type: %s", subcommand)}, "invalid resource type", true))
		return
	}

	lines := []string{fmt.Sprintf("Actions for %s:", subcommand)}
	for _, action := range actions {
		lines = append(lines, fmt.Sprintf("  • %s", action))
	}
	m.addOutput(outputBlock("info", lines, fmt.Sprintf("%d actions", len(actions)), false))
}

func (m *Model) showConnections() {
	lines := []string{"Connections:"}
	if len(m.connections) == 0 {
		lines = append(lines, "No active connections")
		m.addOutput(outputBlock("info", lines, "", false))
		return
	}
	for _, c := range m.connections {
		statusColor := ""
		switch c.Status {
		case "active":
			statusColor = "[green]"
		case "idle":
			statusColor = "[amber]"
		case "reconnecting":
			statusColor = "[yellow]"
		case "failed":
			statusColor = "[red]"
		case "closed":
			statusColor = "[gray]"
		}
		lines = append(lines, fmt.Sprintf("%s %s%s[/] · %s", renderConnectionGlyph(c.Status), statusColor, c.Name, strings.Join(c.Tags, ", ")))
	}
	lines = append(lines, "")
	lines = append(lines, "Commands: :reconnect <host> · :close <host>")
	m.addOutput(outputBlock("info", lines, fmt.Sprintf("%d connections", len(m.connections)), false))
}

func (m *Model) refreshNodes() tea.Cmd {
	return func() tea.Msg {
		client := &http.Client{Timeout: 10 * time.Second}
		resp, err := client.Get("http://127.0.0.1:18080/nodes")
		if err != nil {
			return nodeSnapshotMsg{err: err}
		}
		defer resp.Body.Close()
		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return nodeSnapshotMsg{err: err}
		}
		return nodeSnapshotMsg{result: result}
	}
}

func (m *Model) refreshProviders() tea.Cmd {
	return func() tea.Msg {
		client := &http.Client{Timeout: 10 * time.Second}
		resp, err := client.Get("http://127.0.0.1:18080/providers")
		if err != nil {
			return providerSnapshotMsg{err: err}
		}
		defer resp.Body.Close()
		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return providerSnapshotMsg{err: err}
		}
		return providerSnapshotMsg{result: result}
	}
}

func (m *Model) refreshResourceSessions() tea.Cmd {
	return func() tea.Msg {
		client := &http.Client{Timeout: 10 * time.Second}
		url := "http://127.0.0.1:18080/resource-sessions"
		if m.sessionID != "" {
			url += "?session_id=" + m.sessionID
		}
		resp, err := client.Get(url)
		if err != nil {
			return resourceSessionSnapshotMsg{err: err}
		}
		defer resp.Body.Close()
		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return resourceSessionSnapshotMsg{err: err}
		}
		return resourceSessionSnapshotMsg{result: result}
	}
}

func (m *Model) applyNodeSnapshot(result map[string]interface{}) {
	nodes, ok := result["nodes"].([]interface{})
	if !ok {
		return
	}
	connections := make([]Connection, 0, len(nodes))
	for _, raw := range nodes {
		node, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		host := valueOr(asString(node["host"]), "unknown")
		status := mapConnectionStatus(valueOr(asString(node["readiness"]), valueOr(asString(node["status"]), "idle")))
		capabilities := capabilityNames(node["capabilities"])
		if len(capabilities) > 3 {
			capabilities = append(capabilities[:3], fmt.Sprintf("+%d more", len(capabilities)-3))
		}
		connections = append(connections, Connection{Name: host, Status: status, Tags: capabilities})
	}
	if len(connections) == 0 {
		return
	}
	m.connections = connections
	if m.defaultHost == "" || !m.hasHost(m.defaultHost) {
		m.defaultHost = connections[0].Name
	}
	m.addTimeline(fmt.Sprintf("runtime nodes synced: %d", len(connections)))
}

func (m *Model) applyProviderSnapshot(result map[string]interface{}) {
	providers, ok := result["providers"].([]interface{})
	if !ok {
		return
	}
	out := make([]ProviderView, 0, len(providers))
	for _, raw := range providers {
		provider, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		out = append(out, ProviderView{
			Name:          asString(provider["provider"]),
			ResourceTypes: asStringSlice(provider["resource_types"]),
			Capabilities:  len(asStringSlice(provider["capabilities"])),
			NeedsApproval: len(asStringSlice(provider["needs_approval_capabilities"])),
		})
	}
	if len(out) == 0 {
		return
	}
	m.providers = out
	m.addTimeline(fmt.Sprintf("providers synced: %d", len(out)))
}

func (m *Model) applyResourceSessionSnapshot(result map[string]interface{}) {
	sessions, ok := result["resource_sessions"].([]interface{})
	if !ok {
		return
	}
	out := make([]ResourceSessionView, 0, len(sessions))
	for _, raw := range sessions {
		rs, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		out = append(out, ResourceSessionView{
			Host:      asString(rs["host"]),
			Resource:  asString(rs["resource_type"]),
			Status:    asString(rs["status"]),
			Providers: asStringSlice(rs["provider_names"]),
			SessionID: asString(rs["session_id"]),
		})
	}
	m.resourceSessions = out
	if len(out) > 0 {
		m.addTimeline(fmt.Sprintf("resource sessions synced: %d", len(out)))
	}
}

func (m *Model) hasHost(host string) bool {
	for _, c := range m.connections {
		if c.Name == host {
			return true
		}
	}
	return false
}

func (m *Model) displayExecResult(resp *protocol.ExecResponse) {
	for _, r := range resp.Results {
		block := outputBlock(fmt.Sprintf("exec@%s", r.Host), []string{}, "", false)
		if r.Status == "ok" {
			if r.Stdout != "" {
				block.Lines = append(block.Lines, compactLines(strings.Split(r.Stdout, "\n"))...)
			} else {
				block.Lines = append(block.Lines, "Command completed successfully")
			}
			block.Summary = fmt.Sprintf("✓ %dms", r.DurationMs)
		} else {
			block.IsError = true
			block.Lines = append(block.Lines, compactLines(strings.Split(strings.TrimSpace(r.Stderr+"\n"+r.Stdout), "\n"))...)
			block.Summary = fmt.Sprintf("✗ %s · %dms", r.Status, r.DurationMs)
		}
		m.addOutput(block)
	}
}

func (m *Model) displayPolicyResult(resp *protocol.PolicyEvalResponse) {
	lines := []string{fmt.Sprintf("risk: %s", resp.EffectiveRiskLevel), fmt.Sprintf("execution: %s", resp.ExecutionMode)}
	for _, tag := range resp.DangerTags {
		lines = append(lines, "danger: "+tag)
	}
	m.addOutput(outputBlock(
		fmt.Sprintf("policy:%s", resp.Decision),
		lines,
		fmt.Sprintf("policy %s", resp.PolicyVersion),
		resp.Decision == "deny",
	))
}

func (m *Model) displayIntentResult(intent string, result map[string]interface{}) {
	m.updateSessionFromResult(result)
	m.applyMessagesFromResult(result)
	status, _ := result["status"].(string)
	requestID, _ := result["request_id"].(string)
	m.addTimeline(fmt.Sprintf("copilot result: %s", status))

	switch status {
	case "error":
		msg, _ := result["message"].(string)
		m.copilotStatus = CopilotDegraded
		m.addOutput(outputBlock("copilot:error", []string{msg}, requestID, true))
	case "denied":
		m.copilotStatus = CopilotReady
		m.addOutput(outputBlock("copilot:denied", asStringSlice(result["reasons"]), requestID, true))
	case "needs_approval":
		m.copilotStatus = CopilotWaitingApproval
		lines := append([]string{fmt.Sprintf("intent: %s", intent)}, asStringSlice(result["audit_tags"])...)
		m.addOutput(outputBlock("copilot:approval", lines, requestID, false))
	case "chat":
		m.copilotStatus = CopilotReady
		m.todo = todoItemsFromResult(result, nil)
		m.running = runningStateFromResult(result, nil)
		msg := valueOr(asString(result["message"]), "")
		if msg != "" {
			m.addOutput(typedOutputBlock("decision", "assistant", []string{wrapLine(msg)}, requestID, false))
		}
		appendStreamParts(m, result)
	default:
		m.copilotStatus = CopilotReady
		if summary := asStringSlice(result["workflow_summary"]); len(summary) > 0 {
			m.addOutput(typedOutputBlock("outcome", "assistant", summary, "workflow completed", false))
		}
		m.todo = todoItemsFromResult(result, m.todo)
		m.running = runningStateFromResult(result, m.running)
		appendStreamParts(m, result)
		results, _ := result["results"].([]interface{})
		if len(results) == 0 {
			m.addOutput(typedOutputBlock("outcome", "copilot", []string{"operation completed"}, requestID, false))
			return
		}
		for _, item := range results {
			resultMap, ok := item.(map[string]interface{})
			if !ok {
				continue
			}
			host, _ := resultMap["host"].(string)
			stdout, _ := resultMap["stdout"].(string)
			stderr, _ := resultMap["stderr"].(string)
			itemCapability := valueOr(asString(resultMap["capability"]), valueOr(asString(result["resolved_capability"]), "copilot"))
			exitCode, _ := resultMap["exit_code"].(float64)
			durationMs, _ := resultMap["duration_ms"].(float64)
			block := typedOutputBlock("outcome", fmt.Sprintf("copilot@%s", host), boundedOutputLines(itemCapability, stdout, stderr), "", false)
			if exitCode == 0 {
				block.Summary = fmt.Sprintf("✓ %dms", int(durationMs))
			} else {
				block.Summary = fmt.Sprintf("✗ exit=%d · %dms", int(exitCode), int(durationMs))
				block.IsError = true
			}
			m.addOutput(block)
		}
	}
}

func (m *Model) displayCommandPreviewResult(result map[string]interface{}, host string, argv []string) tea.Cmd {
	status := asString(result["status"])
	if status == "" || status == "error" {
		msg := valueOr(asString(result["message"]), "command preview failed")
		m.copilotStatus = CopilotDegraded
		m.todo = []TodoItem{{Label: "command preview failed", State: TodoBlocked}}
		m.addOutput(outputBlock("command:error", []string{msg}, "preview failed", true))
		return nil
	}

	capability := valueOr(asString(result["resolved_capability"]), "custom_command")
	riskLevel := valueOr(asString(result["risk_level"]), "L1")
	policyDecision := valueOr(asString(result["policy_decision"]), "allow")
	policyExecutionMode := valueOr(asString(result["policy_execution_mode"]), "concurrent")
	requiredDryRun, _ := result["required_dry_run"].(bool)
	policyVersion := asString(result["policy_version"])
	auditTags := asStringSlice(result["audit_tags"])
	dangerTags := asStringSlice(result["danger_tags"])

	m.policyVersion = valueOr(policyVersion, m.policyVersion)
	m.pendingAction = &PendingAction{Kind: "command", Host: host, Argv: argv, ForceDryRun: requiredDryRun}
	m.todo = []TodoItem{
		{Label: "resolve command", State: TodoCompleted},
		{Label: "check policy", State: TodoCompleted},
		{Label: "confirm execution", State: TodoInProgress},
	}
	m.todo = todoItemsFromResult(result, m.todo)
	m.running = runningStateFromResult(result, m.running)
	m.copilotStatus = CopilotReady
	m.addTimeline(fmt.Sprintf("command preview ready for %s", capability))

	lines := []string{
		fmt.Sprintf("capability: %s", capability),
		fmt.Sprintf("command: %s", strings.Join(argv, " ")),
		fmt.Sprintf("risk: %s · policy: %s · mode: %s", riskLevel, policyDecision, policyExecutionMode),
	}
	if len(auditTags) > 0 {
		lines = append(lines, auditTags...)
	}
	m.addOutput(typedOutputBlock("decision", "assistant", lines, "command resolved", false))
	appendStreamParts(m, result)

	if policyDecision == "denied" || policyDecision == "deny" {
		m.todo = []TodoItem{{Label: "policy denied command", State: TodoBlocked}}
		m.pendingAction = nil
		m.addOutput(typedOutputBlock("attention", "command:denied", asStringSlice(result["reasons"]), valueOr(policyVersion, "policy denied"), true))
		return nil
	}

	if len(dangerTags) > 0 {
		content := append([]string{fmt.Sprintf("command: %s", strings.Join(argv, " "))}, dangerTags...)
		m.copilotStatus = CopilotWaitingApproval
		m.todo = []TodoItem{{Label: "danger review required", State: TodoBlocked}}
		m.overlay = &Overlay{
			Kind:         OverlayDanger,
			Title:        "Dangerous Command Detected",
			Subtitle:     fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
			Content:      content,
			Options:      []string{"type DELETE + Enter", "[d] dry-run", "[e] edit", "[q] cancel"},
			RequireInput: "DELETE",
		}
		return nil
	}

	if policyDecision == "needs_approval" {
		m.copilotStatus = CopilotWaitingApproval
		m.todo = []TodoItem{{Label: "waiting for approval", State: TodoBlocked}}
		m.overlay = &Overlay{
			Kind:     OverlayApproval,
			Title:    "Approval Required",
			Subtitle: fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
			Content:  append([]string{fmt.Sprintf("command: %s", strings.Join(argv, " "))}, auditTags...),
			Options:  []string{"[y] approve", "[d] dry-run", "[e] edit", "[n] cancel"},
		}
		return nil
	}

	m.addTimeline("direct command cleared by policy; executing immediately")
	return m.executeCommandRequest(host, argv, requiredDryRun, false)
}

func (m *Model) displayCommandResult(result map[string]interface{}, host string, argv []string) tea.Cmd {
	status := asString(result["status"])
	requestID := asString(result["request_id"])
	capability := valueOr(asString(result["resolved_capability"]), "custom_command")
	riskLevel := valueOr(asString(result["risk_level"]), "L1")
	auditTags := asStringSlice(result["audit_tags"])
	dangerTags := asStringSlice(result["danger_tags"])
	m.policyVersion = valueOr(asString(result["policy_version"]), m.policyVersion)

	switch status {
	case "denied":
		m.copilotStatus = CopilotReady
		m.todo = []TodoItem{{Label: "policy denied command", State: TodoBlocked}}
		m.addOutput(outputBlock("command:denied", asStringSlice(result["reasons"]), valueOr(requestID, "denied"), true))
		m.addTimeline("direct command denied")
	case "needs_approval":
		m.copilotStatus = CopilotWaitingApproval
		m.pendingAction = &PendingAction{Kind: "command", Host: host, Argv: argv}
		if len(dangerTags) > 0 {
			content := append([]string{fmt.Sprintf("command: %s", strings.Join(argv, " "))}, dangerTags...)
			m.todo = []TodoItem{{Label: "danger review required", State: TodoBlocked}}
			m.overlay = &Overlay{
				Kind:         OverlayDanger,
				Title:        "Dangerous Command Detected",
				Subtitle:     fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
				Content:      content,
				Options:      []string{"type DELETE + Enter", "[d] dry-run", "[e] edit", "[q] cancel"},
				RequireInput: "DELETE",
			}
			m.addTimeline("danger overlay raised for direct command")
		} else {
			content := append([]string{fmt.Sprintf("command: %s", strings.Join(argv, " "))}, auditTags...)
			m.todo = []TodoItem{{Label: "waiting for approval", State: TodoBlocked}}
			m.overlay = &Overlay{
				Kind:     OverlayApproval,
				Title:    "Approval Required",
				Subtitle: fmt.Sprintf("capability %s · risk %s", capability, riskLevel),
				Content:  content,
				Options:  []string{"[y] approve", "[d] dry-run", "[e] edit", "[n] cancel"},
			}
			m.addTimeline("approval required for direct command")
		}
	case "success":
		m.copilotStatus = CopilotReady
		m.todo = todoItemsFromResult(result, nil)
		m.running = runningStateFromResult(result, nil)
		results, _ := result["results"].([]interface{})
		if len(results) == 0 {
			m.addOutput(typedOutputBlock("outcome", "command", []string{"command completed"}, valueOr(requestID, "done"), false))
			m.addTimeline("direct command completed")
			return nil
		}
		for _, item := range results {
			resultMap, ok := item.(map[string]interface{})
			if !ok {
				continue
			}
			hostName := asString(resultMap["host"])
			stdout := asString(resultMap["stdout"])
			stderr := asString(resultMap["stderr"])
			exitCode := asInt(resultMap["exit_code"])
			durationMs := asInt(resultMap["duration_ms"])
			block := typedOutputBlock("outcome", fmt.Sprintf("exec@%s", hostName), boundedOutputLines(capability, stdout, stderr), "", false)
			if exitCode == 0 {
				block.Summary = fmt.Sprintf("%s · ✓ %dms", capability, durationMs)
			} else {
				block.Summary = fmt.Sprintf("%s · ✗ exit=%d · %dms", capability, exitCode, durationMs)
				block.IsError = true
			}
			m.addOutput(block)
		}
		m.addTimeline("direct command completed")
		appendStreamParts(m, result)
	default:
		m.copilotStatus = CopilotDegraded
		m.todo = []TodoItem{{Label: "unexpected command status", State: TodoBlocked}}
		m.addOutput(typedOutputBlock("attention", "command:error", []string{fmt.Sprintf("unexpected status: %s", status)}, valueOr(requestID, "error"), true))
		m.addTimeline("unexpected command status")
	}
	return nil
}

func (m *Model) View() string {
	if m.width == 0 || m.height == 0 {
		return "Loading..."
	}

	mainWidth, sideWidth := m.layoutWidths()
	bodyHeight := m.bodyHeight()
	mainStyle := lipgloss.NewStyle().Width(mainWidth).Height(bodyHeight)
	sideStyle := lipgloss.NewStyle().Width(sideWidth).Height(bodyHeight)
	body := lipgloss.JoinHorizontal(lipgloss.Top,
		mainStyle.Render(m.renderMain(mainWidth)),
		sideStyle.Render(m.renderRail(sideWidth)),
	)
	parts := []string{m.renderHostBar(), body}
	if m.overlay != nil {
		parts = append(parts, m.renderApprovalDock())
	}
	parts = append(parts, m.renderFooter())
	return lipgloss.JoinVertical(lipgloss.Left, parts...)
}

func (m *Model) renderHostBar() string {
	ready := 0
	for _, c := range m.connections {
		if c.Status == "ready" {
			ready++
		}
	}
	modeLabel := "console"
	if m.mode == ModeCopilot {
		modeLabel = "copilot"
	}
	content := fmt.Sprintf(" osagent // env:%s · %d/%d ready · default=%s · policy=%s · mode=%s · auto=%s · agent=%s · dry-run %s ",
		m.envTag, ready, len(m.connections), m.defaultHost, valueOr(m.policyVersion, "unknown"), modeLabel, m.automationMode, m.copilotStatus, onOff(m.dryRun))
	return m.hostBarStyle.Render(content)
}

func (m *Model) renderMain(width int) string {
	var b strings.Builder
	outputHeight := m.mainOutputHeight()
	if outputHeight < 8 {
		outputHeight = 8
	}
	if m.outputPanel.Width != width-2 || m.outputPanel.Height != outputHeight-2 {
		m.outputPanel.SetSize(width-2, outputHeight-2)
	}
	outputContent := strings.TrimSpace(m.outputPanel.View())
	if outputContent == "" {
		outputContent = lipgloss.NewStyle().Foreground(mutedColor).Render("No output yet — use > to draft with copilot or run a direct command.")
	}
	b.WriteString(lipgloss.NewStyle().
		Background(panelBg).
		Border(lipgloss.NormalBorder()).
		BorderForeground(borderForStatus(m.copilotStatus)).
		Padding(0, 1).
		Width(width - 2).
		Height(outputHeight).
		Render(outputContent))
	b.WriteString("\n")
	prompt := lipgloss.NewStyle().Foreground(activeBorder).Bold(true).Render(fmt.Sprintf("[%s] $", m.getCurrentHost()))
	b.WriteString(lipgloss.NewStyle().
		Background(cardBg).
		Border(lipgloss.RoundedBorder()).
		BorderForeground(strongBorder).
		Padding(0, 1).
		Width(width - 2).
		Height(3).
		Render(prompt + " " + m.input.View()))
	return b.String()
}

func (m *Model) renderRail(width int) string {
	if m.railCollapsed {
		return m.renderCollapsedRail(width)
	}

	targetWidth := max(6, width-4)
	targetHeight := max(4, m.bodyHeight()-2)
	if m.railWidthCache != width {
		m.railWidthCache = width
		m.railDirty = true
	}
	if m.railViewport.Width != targetWidth || m.railViewport.Height != targetHeight {
		m.railViewport.Width = targetWidth
		m.railViewport.Height = targetHeight
		m.railDirty = true
	}
	if m.railDirty {
		sections := []string{
			renderSection("Planner", m.renderPlannerLines()),
			renderSection("Executor", m.renderExecutorLines()),
			renderSection("Host Matrix", m.renderHostMatrixLines()),
			renderSection("Reviewer", m.renderReviewerLines()),
		}
		m.railViewport.SetContent(strings.Join(sections, "\n\n"))
		m.railDirty = false
	}
	return lipgloss.NewStyle().
		Background(cardBg).
		Border(lipgloss.NormalBorder()).
		BorderForeground(strongBorder).
		Padding(0, 1).
		Width(width - 2).
		Height(m.bodyHeight()).
		Render(m.railViewport.View())
}

func (m *Model) renderFooter() string {
	content := " :help · > draft · @host fan-out · 1/2/3/A filter · 0 clear · Ctrl+R rail · approval y/d/e/n "
	return m.actionFooterStyle.Render(content)
}

func (m *Model) renderCollapsedRail(width int) string {
	lines := []string{
		lipgloss.NewStyle().Bold(true).Foreground(activeBorder).Render("RB"),
		fmt.Sprintf("P %s", roleStatusDot(m.hasPlannerActivity())),
		fmt.Sprintf("E %s", roleStatusDot(m.hasExecutorActivity())),
		fmt.Sprintf("R %s", roleStatusDot(m.hasReviewerActivity())),
	}
	if m.activeStageFilter != "" {
		lines = append(lines, "F "+m.activeStageFilter)
	}

	return lipgloss.NewStyle().
		Background(cardBg).
		Border(lipgloss.NormalBorder()).
		BorderForeground(strongBorder).
		Padding(0, 1).
		Width(width - 2).
		Height(m.bodyHeight()).
		Render(strings.Join(lines, "\n"))
}

func (m *Model) renderApprovalDock() string {
	if m.overlay == nil {
		return ""
	}
	border := activeBorder
	switch m.overlay.Kind {
	case OverlayApproval:
		border = warnColor
	case OverlayDanger:
		border = errorColor
	}
	return overlayBaseStyle.
		BorderForeground(border).
		Width(max(40, m.width-2)).
		Render(m.renderOverlayContent())
}

func (m *Model) renderOverlay() string {
	if m.overlay == nil {
		return ""
	}
	border := activeBorder
	switch m.overlay.Kind {
	case OverlayApproval:
		border = warnColor
	case OverlayDanger:
		border = errorColor
	}
	lines := []string{lipgloss.NewStyle().Bold(true).Foreground(textColor).Render(m.overlay.Title)}
	if m.overlay.Subtitle != "" {
		lines = append(lines, lipgloss.NewStyle().Foreground(mutedColor).Render(m.overlay.Subtitle))
	}
	lines = append(lines, "")
	for _, line := range m.overlay.Content {
		lines = append(lines, lipgloss.NewStyle().Foreground(textColor).Render(line))
	}
	if m.overlay.RequireInput != "" {
		lines = append(lines, "")
		lines = append(lines, lipgloss.NewStyle().Foreground(mutedColor).Render("Type "+m.overlay.RequireInput+" to continue:"))
		lines = append(lines, lipgloss.NewStyle().Foreground(textColor).Render("> "+m.overlay.InputValue))
	}
	lines = append(lines, "")
	lines = append(lines, lipgloss.NewStyle().Foreground(infoColor).Render(strings.Join(m.overlay.Options, "   ")))
	return overlayBaseStyle.BorderForeground(border).Width(min(92, m.width-4)).Render(strings.Join(lines, "\n"))
}

func (m *Model) renderInlineOverlay(width int) string {
	if m.overlay == nil {
		return ""
	}
	border := activeBorder
	switch m.overlay.Kind {
	case OverlayApproval:
		border = warnColor
	case OverlayDanger:
		border = errorColor
	}
	return overlayBaseStyle.
		BorderForeground(border).
		Width(width - 2).
		Render(m.renderOverlayContent())
}

func (m *Model) renderOverlayContent() string {
	if m.overlay == nil {
		return ""
	}

	var parts []string

	titleColor := activeBorder
	subtitleColor := mutedColor
	contentColor := textColor
	stripeColor := activeBorder
	switch m.overlay.Kind {
	case OverlayApproval:
		titleColor = warnColor
		stripeColor = warnColor
		subtitleColor = lipgloss.Color("#FDE047")
	case OverlayDanger:
		titleColor = errorColor
		stripeColor = errorColor
		contentColor = lipgloss.Color("#FEE2E2")
		subtitleColor = lipgloss.Color("#FCA5A5")
	case OverlayConfirm:
		titleColor = successColor
		stripeColor = successColor
	}

	titleStyle := lipgloss.NewStyle().Bold(true).Foreground(titleColor)
	subtitleStyle := lipgloss.NewStyle().Foreground(subtitleColor)
	contentStyle := lipgloss.NewStyle().Foreground(contentColor)
	mutedStyle := lipgloss.NewStyle().Foreground(mutedColor)

	titleBar := lipgloss.JoinHorizontal(lipgloss.Center,
		lipgloss.NewStyle().Background(stripeColor).Foreground(textColor).Bold(true).Padding(0, 1).Render(" "),
		titleStyle.Render(m.overlay.Title),
	)
	parts = append(parts, titleBar)

	if m.overlay.Subtitle != "" {
		parts = append(parts, subtitleStyle.Render(m.overlay.Subtitle))
	}
	parts = append(parts, "")

	for _, line := range m.overlay.Content {
		parts = append(parts, contentStyle.Render(line))
	}

	if m.overlay.RequireInput != "" {
		parts = append(parts, "")
		parts = append(parts, mutedStyle.Render("Type "+m.overlay.RequireInput+" to continue:"))
		parts = append(parts, lipgloss.NewStyle().Foreground(textColor).Bold(true).Render("> "+m.overlay.InputValue))
	}

	if len(m.overlay.Options) > 0 {
		parts = append(parts, "")
		chips := make([]string, 0, len(m.overlay.Options))
		for _, opt := range m.overlay.Options {
			chipStyle := lipgloss.NewStyle().
				Background(lipgloss.Color("#27272A")).
				Foreground(infoColor).
				Padding(0, 1).
				Border(lipgloss.RoundedBorder()).
				BorderForeground(lipgloss.Color("#3F3F46"))
			if strings.Contains(opt, "cancel") || strings.Contains(opt, "q") {
				chipStyle = chipStyle.Foreground(errorColor).BorderForeground(errorColor)
			} else if strings.Contains(opt, "approve") || strings.Contains(opt, "y") || strings.Contains(opt, "execute") {
				chipStyle = chipStyle.Foreground(successColor).BorderForeground(successColor)
			} else if strings.Contains(opt, "danger") || strings.Contains(opt, "DELETE") {
				chipStyle = chipStyle.Foreground(errorColor).Background(lipgloss.Color("#7F1D1D")).Bold(true)
			}
			chips = append(chips, chipStyle.Render(opt))
		}
		parts = append(parts, lipgloss.JoinHorizontal(lipgloss.Center, chips...))
	}

	return strings.Join(parts, "\n")
}

func (m *Model) inlineOverlayHeight() int {
	if m.overlay == nil {
		return 0
	}
	baseLines := 5 + len(m.overlay.Content)
	if m.overlay.RequireInput != "" {
		baseLines += 2
	}
	return baseLines
}

func (m *Model) renderDraftLines() []string {
	if m.draft == nil {
		return []string{dimmed("No active draft")}
	}
	lines := []string{
		wrapLine(fmt.Sprintf("> %s", m.draft.OriginalIntent)),
		wrapLine(fmt.Sprintf("capability: %s", valueOr(m.draft.Capability, "pending"))),
		wrapLine(fmt.Sprintf("risk: %s · confidence: %.2f", valueOr(m.draft.RiskLevel, "unknown"), m.draft.Confidence)),
	}
	if len(m.draft.Rendered) > 0 {
		lines = append(lines, wrapLine("rendered: "+strings.Join(m.draft.Rendered, " ")))
	}
	if m.showThinking && m.draft.Explanation != "" {
		lines = append(lines, wrapLine("why: "+m.draft.Explanation))
	}
	return lines
}

func (m *Model) renderNowLines() []string {
	lines := []string{wrapLine(fmt.Sprintf("status: %s", m.copilotStatus))}
	if m.running != nil {
		lines = append(lines,
			wrapLine(fmt.Sprintf("doing: %s", valueOr(m.running.Capability, m.running.LLMStatus))),
			wrapLine(fmt.Sprintf("hosts: %s", strings.Join(m.running.Hosts, ", "))),
		)
	} else if m.draft != nil {
		lines = append(lines,
			wrapLine(fmt.Sprintf("draft: %s", valueOr(m.draft.Capability, "pending"))),
			wrapLine(fmt.Sprintf("risk: %s", valueOr(m.draft.RiskLevel, "unknown"))),
		)
	} else {
		lines = append(lines, dimmed("idle"))
	}
	lines = append(lines, wrapLine(fmt.Sprintf("default host: %s", m.defaultHost)))
	return lines
}

func (m *Model) renderAttentionLines() []string {
	if m.overlay != nil {
		lines := []string{wrapLine(fmt.Sprintf("gate: %s", m.overlay.Title))}
		if m.overlay.Subtitle != "" {
			lines = append(lines, wrapLine(m.overlay.Subtitle))
		}
		if len(m.overlay.Content) > 0 {
			lines = append(lines, wrapLine(m.overlay.Content[0]))
		}
		return lines
	}
	for _, item := range m.todo {
		if item.State == TodoBlocked || item.State == TodoInProgress {
			return []string{wrapLine(item.Label)}
		}
	}
	return []string{dimmed("No immediate intervention required")}
}

func (m *Model) renderNextActionLines() []string {
	if m.overlay != nil {
		return []string{wrapLine(strings.Join(m.overlay.Options, "  "))}
	}
	if m.draft != nil {
		if len(m.draft.Rendered) > 0 {
			lines := []string{wrapLine("run: " + strings.Join(m.draft.Rendered, " "))}
			if len(m.draft.WorkflowSteps) > 0 {
				lines = append(lines, wrapLine("then: "+m.draft.WorkflowSteps[0]))
			}
			return lines
		}
	}
	for _, item := range m.todo {
		if item.State == TodoPending || item.State == TodoInProgress {
			return []string{wrapLine(item.Label)}
		}
	}
	return []string{dimmed("No suggested next step")}
}

func (m *Model) renderPlannerLines() []string {
	lines := []string{wrapLine(fmt.Sprintf("status: %s", m.copilotStatus))}
	if m.draft != nil {
		lines = append(lines,
			wrapLine(fmt.Sprintf("intent: %s", m.draft.OriginalIntent)),
			wrapLine(fmt.Sprintf("capability: %s", valueOr(m.draft.Capability, "pending"))),
		)
		if len(m.draft.WorkflowSteps) > 0 {
			lines = append(lines, wrapLine("next: "+m.draft.WorkflowSteps[0]))
		}
		return lines
	}

	for _, item := range m.todo {
		label := strings.ToLower(item.Label)
		if strings.Contains(label, "parse") || strings.Contains(label, "build") || strings.Contains(label, "plan") || strings.Contains(label, "confirm") {
			lines = append(lines, wrapLine(fmt.Sprintf("%s %s", todoGlyph(item.State), item.Label)))
		}
	}
	if len(lines) == 1 {
		lines = append(lines, dimmed("No active planning step"))
	}
	return lines
}

func (m *Model) renderExecutorLines() []string {
	lines := make([]string, 0, 4)
	if m.running != nil {
		lines = append(lines,
			wrapLine(fmt.Sprintf("doing: %s", valueOr(m.running.Capability, m.running.LLMStatus))),
			wrapLine(fmt.Sprintf("hosts: %s", strings.Join(m.running.Hosts, ", "))),
		)
	}
	if last := m.latestStageSummary("E"); last != "" {
		lines = append(lines, wrapLine("last: "+last))
	}
	if len(lines) == 0 {
		return []string{dimmed("No active execution")}
	}
	return lines
}

func (m *Model) renderReviewerLines() []string {
	lines := []string{wrapLine("policy: " + valueOr(m.policyVersion, "unknown"))}
	if m.activeStageFilter != "" {
		lines = append(lines, wrapLine("view filter: "+m.activeStageFilter))
	}
	if m.overlay != nil {
		lines = append(lines, wrapLine("gate: "+m.overlay.Title))
		if m.overlay.Subtitle != "" {
			lines = append(lines, wrapLine(m.overlay.Subtitle))
		}
		if len(m.overlay.Options) > 0 {
			lines = append(lines, wrapLine("action: "+strings.Join(m.overlay.Options, " / ")))
		}
		return lines
	}
	if last := m.latestStageSummary("R", "A"); last != "" {
		lines = append(lines, wrapLine("last: "+last))
	} else {
		lines = append(lines, dimmed("No pending approvals"))
	}
	lines = append(lines, wrapLine("dry-run: "+onOff(m.dryRun)))
	return lines
}

func (m *Model) renderHostMatrixLines() []string {
	if len(m.connections) == 0 {
		return []string{dimmed("No hosts")}
	}

	plannerHosts := m.plannerHostSet()
	executorHosts := m.executorHostSet()
	reviewerHosts := m.reviewerHostSet()

	lines := []string{
		lipgloss.NewStyle().Foreground(mutedColor).Render("host       P E R"),
	}

	limit := min(8, len(m.connections))
	for i := 0; i < limit; i++ {
		conn := m.connections[i]
		lines = append(lines, fmt.Sprintf(
			"%s %-9s %s %s %s",
			renderConnectionGlyph(conn.Status),
			shortHostLabel(conn.Name, 9),
			stageMatrixDot(plannerHosts[conn.Name], activeBorder),
			stageMatrixDot(executorHosts[conn.Name], infoColor),
			stageMatrixDot(reviewerHosts[conn.Name], warnColor),
		))
	}
	if len(m.connections) > limit {
		lines = append(lines, dimmed(fmt.Sprintf("+%d more", len(m.connections)-limit)))
	}

	return lines
}

func (m *Model) plannerHostSet() map[string]bool {
	out := make(map[string]bool)
	if !m.hasPlannerActivity() {
		return out
	}
	for _, host := range m.plannerTargets() {
		out[host] = true
	}
	return out
}

func (m *Model) executorHostSet() map[string]bool {
	out := make(map[string]bool)
	for _, host := range m.executorTargets() {
		out[host] = true
	}
	return out
}

func (m *Model) reviewerHostSet() map[string]bool {
	out := make(map[string]bool)
	if m.overlay == nil {
		return out
	}
	if m.pendingAction != nil && m.pendingAction.Host != "" {
		out[m.pendingAction.Host] = true
		return out
	}
	for _, host := range m.executorTargets() {
		out[host] = true
	}
	if len(out) == 0 {
		for _, host := range m.plannerTargets() {
			out[host] = true
		}
	}
	if len(out) == 0 {
		out[m.defaultHost] = true
	}
	return out
}

func (m *Model) plannerTargets() []string {
	if m.draft != nil && len(m.draft.Targets) > 0 {
		return m.draft.Targets
	}
	if m.running != nil && len(m.running.Hosts) > 0 {
		return m.running.Hosts
	}
	return []string{m.defaultHost}
}

func (m *Model) executorTargets() []string {
	if m.running != nil && len(m.running.Hosts) > 0 {
		return m.running.Hosts
	}
	return nil
}

func (m *Model) latestStageSummary(stages ...string) string {
	want := make(map[string]struct{}, len(stages))
	for _, stage := range stages {
		want[stage] = struct{}{}
	}
	blocks := m.outputPanel.GetBlocks()
	for i := len(blocks) - 1; i >= 0; i-- {
		block := blocks[i]
		if _, ok := want[stageFromOutputBlock(block)]; !ok {
			continue
		}
		if block.Summary != "" {
			return block.Summary
		}
		if len(block.Lines) > 0 {
			return block.Lines[0]
		}
		if block.ToolName != "" {
			return block.ToolName
		}
	}
	return ""
}

func (m *Model) hasPlannerActivity() bool {
	if m.draft != nil {
		return true
	}
	for _, item := range m.todo {
		label := strings.ToLower(item.Label)
		if strings.Contains(label, "parse") || strings.Contains(label, "build") || strings.Contains(label, "plan") || strings.Contains(label, "confirm") {
			return true
		}
	}
	return false
}

func (m *Model) hasExecutorActivity() bool {
	if m.running != nil {
		return true
	}
	return m.latestStageSummary("E") != ""
}

func (m *Model) hasReviewerActivity() bool {
	if m.overlay != nil {
		return true
	}
	return m.latestStageSummary("R", "A") != ""
}

func (m *Model) renderOutcomeDigestLines() []string {
	blocks := m.outputPanel.GetBlocks()
	if len(blocks) == 0 {
		return []string{dimmed("No recent findings")}
	}
	lines := make([]string, 0, 3)
	for i := len(blocks) - 1; i >= 0 && len(lines) < 3; i-- {
		block := blocks[i]
		if block.Kind != "outcome" && block.Kind != "attention" {
			continue
		}
		lines = append(lines, wrapLine(valueOr(block.Summary, block.Policy)))
	}
	if len(lines) == 0 {
		return []string{dimmed("No recent findings")}
	}
	return lines
}

func (m *Model) renderDetailDigestLines() []string {
	lines := []string{wrapLine(fmt.Sprintf("providers: %d · resource sessions: %d", len(m.providers), len(m.resourceSessions)))}
	lines = append(lines, wrapLine(fmt.Sprintf("nodes: %d · ready: %d", len(m.connections), m.readyConnectionCount())))
	if len(m.timeline) > 0 {
		lines = append(lines, wrapLine("last: "+m.timeline[len(m.timeline)-1].Message))
	}
	lines = append(lines, dimmed(":hosts for node view · details intentionally collapsed"))
	return lines
}

func (m *Model) renderNextStepLines() []string {
	if m.draft == nil || len(m.draft.WorkflowSteps) == 0 {
		if m.running != nil {
			return []string{wrapLine(fmt.Sprintf("current: %s", m.running.Capability))}
		}
		return []string{dimmed("No plan loaded")}
	}
	lines := make([]string, 0, len(m.draft.WorkflowSteps))
	for i, step := range m.draft.WorkflowSteps {
		lines = append(lines, wrapLine(fmt.Sprintf("%d. %s", i+1, step)))
	}
	return lines
}

func (m *Model) renderTodoLines() []string {
	if len(m.todo) == 0 {
		return []string{dimmed("Nothing queued")}
	}
	lines := make([]string, 0, len(m.todo))
	for _, item := range m.todo {
		lines = append(lines, fmt.Sprintf("%s %s", todoGlyph(item.State), item.Label))
	}
	return lines
}

func (m *Model) renderRunningLines() []string {
	if m.running == nil {
		return []string{dimmed("Idle")}
	}
	elapsed := time.Since(m.running.StartedAt).Round(100 * time.Millisecond)
	return []string{
		wrapLine(fmt.Sprintf("LLM: %s · %s", m.running.LLMStatus, elapsed)),
		wrapLine(fmt.Sprintf("capability: %s", m.running.Capability)),
		wrapLine(fmt.Sprintf("hosts: %s", strings.Join(m.running.Hosts, ", "))),
	}
}

func (m *Model) renderHostContextLines() []string {
	lines := []string{wrapLine(fmt.Sprintf("default: %s", m.defaultHost))}
	for _, c := range m.connections {
		lines = append(lines, wrapLine(fmt.Sprintf("%s %s [%s]", renderConnectionGlyph(c.Status), c.Name, strings.Join(c.Tags, ", "))))
	}
	return lines
}

func (m *Model) renderProviderLines() []string {
	if len(m.providers) == 0 {
		return []string{dimmed("No providers synced")}
	}
	lines := make([]string, 0, len(m.providers))
	for _, provider := range m.providers {
		line := fmt.Sprintf("%s · %d caps · %d gated", provider.Name, provider.Capabilities, provider.NeedsApproval)
		if len(provider.ResourceTypes) > 0 {
			line += " · " + strings.Join(provider.ResourceTypes, ",")
		}
		lines = append(lines, wrapLine(line))
	}
	return lines
}

func (m *Model) renderResourceSessionLines() []string {
	if len(m.resourceSessions) == 0 {
		return []string{dimmed("No resource sessions")}
	}
	limit := min(8, len(m.resourceSessions))
	lines := make([]string, 0, limit)
	for i := 0; i < limit; i++ {
		rs := m.resourceSessions[i]
		providerText := strings.Join(rs.Providers, ",")
		if providerText == "" {
			providerText = "generic"
		}
		lines = append(lines, wrapLine(fmt.Sprintf("%s · %s · %s [%s]", rs.Host, rs.Resource, rs.Status, providerText)))
	}
	return lines
}

func (m *Model) renderTimelineLines() []string {
	if len(m.timeline) == 0 {
		return []string{dimmed("No recent events")}
	}
	lines := make([]string, 0, min(8, len(m.timeline)))
	for i := len(m.timeline) - 1; i >= 0 && len(lines) < 8; i-- {
		e := m.timeline[i]
		lines = append(lines, wrapLine(fmt.Sprintf("%s %s", e.At.Format("15:04:05"), e.Message)))
	}
	return lines
}

func (m *Model) readyConnectionCount() int {
	ready := 0
	for _, c := range m.connections {
		if c.Status == "ready" {
			ready++
		}
	}
	return ready
}

func (m *Model) mainOutputHeight() int {
	height := m.bodyHeight() - 4
	if height < 8 {
		return 8
	}
	return height
}

func (m *Model) bodyHeight() int {
	height := m.height - 4 - m.approvalDockHeight()
	if height < 10 {
		return 10
	}
	return height
}

func (m *Model) layoutWidths() (int, int) {
	if m.width <= 1 {
		return m.width, 0
	}

	if m.railCollapsed {
		sideWidth := collapsedRailWidth
		if sideWidth > m.width-12 {
			sideWidth = max(8, m.width/6)
		}
		mainWidth := m.width - sideWidth - 1
		return max(10, mainWidth), max(8, sideWidth)
	}

	sideWidth := int(float64(m.width) * (1 - mainPaneRatio))
	if sideWidth < minRailWidth {
		sideWidth = minRailWidth
	}
	if sideWidth > 42 {
		sideWidth = 42
	}
	mainWidth := m.width - sideWidth - 1
	if mainWidth < 40 {
		mainWidth = max(24, m.width-minRailWidth-1)
		sideWidth = m.width - mainWidth - 1
	}
	return max(10, mainWidth), max(8, sideWidth)
}

func (m *Model) approvalDockHeight() int {
	if m.overlay == nil {
		return 0
	}
	height := m.inlineOverlayHeight() + 2
	if height < 6 {
		height = 6
	}
	if height > 14 {
		height = 14
	}
	return height
}

func (m *Model) inputBoxInnerWidth(mainWidth int) int {
	promptWidth := len(m.getCurrentHost()) + 5
	width := mainWidth - promptWidth - 10
	if width < 20 {
		return 20
	}
	return width
}

func (m *Model) getCurrentHost() string {
	return m.defaultHost
}

func (m *Model) recordCommand(cmd string) {
	m.commandHistory = append(m.commandHistory, cmd)
	if len(m.commandHistory) > 200 {
		m.commandHistory = m.commandHistory[len(m.commandHistory)-200:]
	}
}

func (m *Model) addTimeline(message string) {
	m.timeline = append(m.timeline, TimelineEvent{At: time.Now(), Message: message})
	if len(m.timeline) > 200 {
		m.timeline = m.timeline[len(m.timeline)-200:]
	}
	m.railDirty = true
}

func (m *Model) addOutput(block OutputBlock) {
	m.outputPanel.AddBlock(panel.OutputBlock{Kind: block.Kind, Policy: block.Policy, Lines: block.Lines, Summary: block.Summary, IsError: block.IsError})
}

func (m *Model) setStageFilter(stage string) {
	m.activeStageFilter = strings.ToUpper(strings.TrimSpace(stage))
	m.outputPanel.SetStageFilter(m.activeStageFilter)
	m.railDirty = true
}

func (m *Model) invalidateForRender() {
	m.railDirty = true
}

type OutputBlock = panel.OutputBlock

func outputBlock(policy string, lines []string, summary string, isError bool) OutputBlock {
	return OutputBlock{Kind: inferOutputKind(policy, isError), Policy: policy, Lines: lines, Summary: summary, IsError: isError}
}

func typedOutputBlock(kind, policy string, lines []string, summary string, isError bool) OutputBlock {
	return OutputBlock{Kind: kind, Policy: policy, Lines: lines, Summary: summary, IsError: isError}
}

func renderSection(title string, lines []string) string {
	if len(lines) == 0 {
		lines = []string{dimmed("No data")}
	}
	header := lipgloss.NewStyle().
		Foreground(activeBorder).
		Background(hoverBg).
		Padding(0, 1).
		Bold(true).
		Render(title)
	return lipgloss.JoinVertical(lipgloss.Left,
		header,
		lipgloss.NewStyle().Foreground(textColor).Render(strings.Join(lines, "\n")),
	)
}

func dimmed(s string) string {
	return lipgloss.NewStyle().Foreground(mutedColor).Render(s)
}

func wrapLine(s string) string {
	const max = 68
	trimmed := strings.TrimSpace(strings.ReplaceAll(s, "\n", " "))
	if len(trimmed) <= max {
		return trimmed
	}
	return trimmed[:max-3] + "..."
}

func todoGlyph(state TodoState) string {
	switch state {
	case TodoCompleted:
		return lipgloss.NewStyle().Foreground(successColor).Render("[✓]")
	case TodoInProgress:
		return lipgloss.NewStyle().Foreground(warnColor).Render("[•]")
	case TodoBlocked:
		return lipgloss.NewStyle().Foreground(errorColor).Render("[!]")
	default:
		return lipgloss.NewStyle().Foreground(mutedColor).Render("[ ]")
	}
}

func renderConnectionGlyph(status string) string {
	switch status {
	case "ready", "active":
		return lipgloss.NewStyle().Foreground(successColor).Render("●")
	case "idle":
		return lipgloss.NewStyle().Foreground(lipgloss.Color("#F59E0B")).Render("◐")
	case "reconnecting":
		return lipgloss.NewStyle().Foreground(lipgloss.Color("#EAB308")).Render("◑")
	case "failed":
		return lipgloss.NewStyle().Foreground(errorColor).Render("✗")
	case "closed":
		return lipgloss.NewStyle().Foreground(mutedColor).Render("○")
	default:
		return lipgloss.NewStyle().Foreground(warnColor).Render("○")
	}
}

func mapConnectionStatus(status string) string {
	switch status {
	case "ready", "active":
		return "ready"
	case "idle":
		return "idle"
	case "reconnecting":
		return "reconnecting"
	case "failed":
		return "failed"
	case "closed":
		return "closed"
	default:
		return "waiting"
	}
}

func borderForStatus(status CopilotStatus) lipgloss.Color {
	switch status {
	case CopilotStreaming, CopilotThinking:
		return infoColor
	case CopilotWaitingApproval:
		return warnColor
	case CopilotDegraded:
		return errorColor
	default:
		return activeBorder
	}
}

func asStringSlice(v interface{}) []string {
	switch vv := v.(type) {
	case []string:
		return vv
	case []interface{}:
		out := make([]string, 0, len(vv))
		for _, item := range vv {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

func capabilityNames(v interface{}) []string {
	items, ok := v.([]interface{})
	if !ok {
		return nil
	}
	out := make([]string, 0, len(items))
	for _, raw := range items {
		m, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		if name := asString(m["capability"]); name != "" {
			out = append(out, name)
		}
	}
	return out
}

func asString(v interface{}) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func asInt(v interface{}) int {
	switch n := v.(type) {
	case int:
		return n
	case int32:
		return int(n)
	case int64:
		return int(n)
	case float64:
		return int(n)
	default:
		return 0
	}
}

func (m *Model) updateSessionFromResult(result map[string]interface{}) {
	if sid := asString(result["session_id"]); sid != "" {
		m.sessionID = sid
	}
}

func (m *Model) applyMessagesFromResult(result map[string]interface{}) {
	messages, ok := result["messages"].([]interface{})
	if !ok || len(messages) == 0 {
		return
	}
	blocks := transcriptBlocks(messages)
	if len(blocks) == 0 {
		return
	}
	panelBlocks := make([]panel.OutputBlock, 0, len(blocks))
	for _, block := range blocks {
		panelBlocks = append(panelBlocks, panel.OutputBlock{
			Kind:    block.Kind,
			Policy:  block.Policy,
			Lines:   block.Lines,
			Summary: block.Summary,
			IsError: block.IsError,
		})
	}
	m.outputPanel.SetBlocks(panelBlocks)
	for _, message := range messages {
		messageMap, ok := message.(map[string]interface{})
		if !ok {
			continue
		}
		if role := asString(messageMap["role"]); role == "user" {
			parts, _ := messageMap["parts"].([]interface{})
			if len(parts) > 0 {
				if part, ok := parts[0].(map[string]interface{}); ok {
					data, _ := part["data"].(map[string]interface{})
					if text := asString(data["text"]); text != "" {
						m.addTimeline("session turn: " + text)
					}
				}
			}
		}
	}
}

func transcriptBlocks(messages []interface{}) []OutputBlock {
	blocks := make([]OutputBlock, 0, len(messages))
	for _, raw := range messages {
		message, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		role := asString(message["role"])
		parts, _ := message["parts"].([]interface{})
		lines := make([]string, 0)
		summary := ""
		isError := false
		for _, rawPart := range parts {
			part, ok := rawPart.(map[string]interface{})
			if !ok {
				continue
			}
			partType := asString(part["type"])
			data, _ := part["data"].(map[string]interface{})
			switch partType {
			case "text":
				if text := asString(data["text"]); text != "" {
					lines = append(lines, compactLines(strings.Split(text, "\n"))...)
				}
			case "reasoning":
				if text := asString(data["text"]); text != "" {
					lines = append(lines, "[reasoning] "+text)
				}
			case "plan":
				for _, step := range asStringSlice(data["steps"]) {
					lines = append(lines, "plan: "+step)
				}
				if rendered := asStringSlice(data["rendered_command"]); len(rendered) > 0 {
					lines = append(lines, "command: "+strings.Join(rendered, " "))
				}
			case "todo":
				items, _ := data["items"].([]interface{})
				for _, item := range items {
					if m, ok := item.(map[string]interface{}); ok {
						lines = append(lines, fmt.Sprintf("todo[%s]: %s", asString(m["state"]), asString(m["label"])))
					}
				}
			case "running":
				if desc := asString(data["description"]); desc != "" {
					lines = append(lines, "running: "+desc)
				} else {
					status := asString(data["llm_status"])
					capability := asString(data["capability"])
					if status != "" || capability != "" {
						lines = append(lines, fmt.Sprintf("running: %s %s", status, capability))
					}
				}
			case "tool_call":
				toolName := asString(data["name"])
				if toolName == "" {
					toolName = asString(data["capability"])
				}
				toolStatus := asString(data["status"])
				arguments, _ := data["arguments"].(map[string]interface{})
				if len(arguments) == 0 {
					arguments, _ = data["parameters"].(map[string]interface{})
				}
				blocks = append(blocks, OutputBlock{
					Kind:       "tool",
					Policy:     "tool",
					ToolName:   toolName,
					ToolStatus: toolStatus,
					ToolParams: arguments,
				})
				continue
			case "tool_result":
				toolName := asString(data["tool_name"])
				if toolName == "" {
					toolName = asString(data["capability"])
				}
				success, _ := data["success"].(bool)
				output := asString(data["output"])
				errStr := asString(data["error"])
				durationMs := 0
				if d, ok := data["duration_ms"].(float64); ok {
					durationMs = int(d)
				}
				if resultData, ok := data["result"].(map[string]interface{}); ok {
					if toolName == "" {
						toolName = asString(resultData["capability"])
					}
					if out := asString(resultData["stdout"]); out != "" && output == "" {
						output = out
					}
					if errOut := asString(resultData["stderr"]); errOut != "" && errStr == "" {
						errStr = errOut
					}
					if ec := asInt(resultData["exit_code"]); ec != 0 {
						success = false
					} else if output != "" || errStr != "" {
						success = true
					}
					if durationMs == 0 {
						durationMs = asInt(resultData["duration_ms"])
					}
				}
				blocks = append(blocks, OutputBlock{
					Kind:     "tool",
					Policy:   "tool",
					ToolName: toolName,
					ToolResult: &panel.ToolResult{
						Success:    success,
						Output:     output,
						Error:      errStr,
						DurationMs: durationMs,
					},
				})
				continue
			case "approval":
				lines = append(lines, "approval: "+asString(data["title"]))
				lines = append(lines, asStringSlice(data["content"])...)
				if danger := asStringSlice(data["danger_tags"]); len(danger) > 0 {
					lines = append(lines, "danger_tags: "+strings.Join(danger, ", "))
				}
			case "finish":
				summary = asString(data["reason"])
			case "question":
				line := "question: " + asString(data["question"])
				options := asStringSlice(data["options"])
				if len(options) > 0 {
					line += " [options: " + strings.Join(options, ", ") + "]"
				}
				lines = append(lines, line)
			}
		}
		if len(lines) == 0 && summary == "" {
			continue
		}
		policy := role
		if role == "assistant" {
			policy = "assistant"
		}
		if role == "tool" {
			policy = "tool"
		}
		if role == "user" {
			policy = "user"
		}
		blocks = append(blocks, OutputBlock{Kind: inferOutputKind(policy, isError), Policy: policy, Lines: lines, Summary: summary, IsError: isError})
	}
	return blocks
}

func todoItemsFromResult(result map[string]interface{}, fallback []TodoItem) []TodoItem {
	items, ok := result["todo_items"].([]interface{})
	if !ok || len(items) == 0 {
		return fallback
	}
	out := make([]TodoItem, 0, len(items))
	for _, item := range items {
		m, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		out = append(out, TodoItem{
			Label: asString(m["label"]),
			State: TodoState(valueOr(asString(m["state"]), string(TodoPending))),
		})
	}
	if len(out) == 0 {
		return fallback
	}
	return out
}

func runningStateFromResult(result map[string]interface{}, fallback *RunningState) *RunningState {
	state, ok := result["running_state"].(map[string]interface{})
	if !ok || len(state) == 0 {
		return fallback
	}
	return &RunningState{
		LLMStatus:  valueOr(asString(state["llm_status"]), "ready"),
		Capability: asString(state["capability"]),
		Hosts:      asStringSlice(state["hosts"]),
		StartedAt:  time.Now().Add(-time.Duration(asInt(state["duration_ms"])) * time.Millisecond),
	}
}

func appendStreamParts(m *Model, result map[string]interface{}) {
	parts, ok := result["stream_parts"].([]interface{})
	if !ok {
		return
	}
	for _, item := range parts {
		part, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		partType := asString(part["part_type"])
		payload, _ := part["payload"].(map[string]interface{})
		m.applyStreamPart(partType, payload)
	}
}

func resultHasStreamPart(result map[string]interface{}, wantType string) bool {
	if wantType == "" {
		return false
	}
	switch parts := result["stream_parts"].(type) {
	case []interface{}:
		for _, item := range parts {
			part, ok := item.(map[string]interface{})
			if !ok {
				continue
			}
			if asString(part["part_type"]) == wantType {
				return true
			}
		}
	case []map[string]interface{}:
		for _, part := range parts {
			if asString(part["part_type"]) == wantType {
				return true
			}
		}
	}
	return false
}

func (m *Model) applyStreamPart(partType string, payload map[string]interface{}) {
	switch partType {
	case "thinking":
		thinkingText := asString(payload["text"])
		if thinkingText != "" {
			isStreaming, _ := payload["is_streaming"].(bool)
			m.outputPanel.AddBlock(panel.OutputBlock{
				Kind:            "thinking",
				Policy:          "agent",
				ThinkingContent: thinkingText,
				IsStreaming:     isStreaming,
				IsExpanded:      true,
			})
		}
	case "reasoning_delta":
		reasoningText := asString(payload["text"])
		if reasoningText != "" {
			m.outputPanel.AddBlock(panel.OutputBlock{
				Kind:            "thinking",
				Policy:          "reasoning",
				ThinkingContent: reasoningText,
				IsStreaming:     true,
				IsExpanded:      true,
			})
		}
	case "text_delta":
		m.appendAssistantDelta(asString(payload["text"]))
	case "plan_draft":
		lines := make([]string, 0, 6)
		if capability := asString(payload["capability"]); capability != "" {
			lines = append(lines, "capability: "+capability)
		}
		for _, step := range asStringSlice(payload["steps"]) {
			lines = append(lines, "plan: "+step)
		}
		rendered := asStringSlice(payload["rendered_command"])
		if len(rendered) == 0 {
			rendered = asStringSlice(payload["argv"])
		}
		if len(rendered) > 0 {
			lines = append(lines, "command: "+strings.Join(rendered, " "))
		}
		if len(lines) > 0 {
			m.outputPanel.AddBlock(typedOutputBlock("decision", "plan_draft", lines, "planner draft ready", false))
		}
	case "tool_call":
		toolName := asString(payload["name"])
		if toolName == "" {
			toolName = asString(payload["capability"])
		}
		toolStatus := asString(payload["status"])
		arguments, _ := payload["arguments"].(map[string]interface{})
		if len(arguments) == 0 {
			arguments, _ = payload["parameters"].(map[string]interface{})
		}
		if toolName != "" {
			m.outputPanel.AddBlock(panel.OutputBlock{
				Kind:       "tool",
				Policy:     "tool",
				ToolName:   toolName,
				ToolStatus: toolStatus,
				ToolParams: arguments,
			})
		}
	case "tool_progress":
		toolName := asString(payload["capability"])
		if toolName != "" {
			m.outputPanel.AddBlock(panel.OutputBlock{
				Kind:       "tool",
				Policy:     "tool_progress",
				ToolName:   toolName,
				ToolStatus: "running",
				ToolParams: payload,
			})
		}
	case "tool_result":
		toolName := asString(payload["tool_name"])
		if toolName == "" {
			toolName = asString(payload["capability"])
		}
		success, _ := payload["success"].(bool)
		output := asString(payload["output"])
		errStr := asString(payload["error"])
		durationMs := 0
		if d, ok := payload["duration_ms"].(float64); ok {
			durationMs = int(d)
		}
		if toolName != "" {
			m.outputPanel.AddBlock(panel.OutputBlock{
				Kind:     "tool",
				Policy:   "tool",
				ToolName: toolName,
				ToolResult: &panel.ToolResult{
					Success:    success,
					Output:     output,
					Error:      errStr,
					DurationMs: durationMs,
				},
			})
		}
	case "question":
		question := asString(payload["question"])
		if question != "" {
			lines := []string{"question: " + question}
			options := asStringSlice(payload["options"])
			if len(options) > 0 {
				lines = append(lines, "options: "+strings.Join(options, ", "))
			}
			m.outputPanel.AddBlock(typedOutputBlock("decision", "question", lines, valueOr(asString(payload["header"]), "need clarification"), false))
		}
	case "approval_request":
		lines := []string{"decision: " + valueOr(asString(payload["decision"]), "needs_approval")}
		if tags := asStringSlice(payload["danger_tags"]); len(tags) > 0 {
			lines = append(lines, "danger_tags: "+strings.Join(tags, ", "))
		}
		m.outputPanel.AddBlock(typedOutputBlock("attention", "approval_request", lines, "approval required", true))
	case "guardrail":
		code := asString(payload["code"])
		message := asString(payload["message"])
		rawText := asString(payload["raw_text"])
		if message != "" {
			m.outputPanel.AddBlock(panel.OutputBlock{
				Kind:          "guardrail",
				Policy:        "guardrail",
				Lines:         []string{message},
				GuardrailCode: code,
				RawText:       rawText,
			})
		}
	case "policy_precheck":
		decision := asString(payload["decision"])
		if decision != "" {
			m.outputPanel.AddBlock(typedOutputBlock("attention", "policy_precheck", []string{fmt.Sprintf("precheck: %s", decision)}, "", decision != "allow"))
		}
	case "error":
		errLine := valueOr(asString(payload["message"]), asString(payload["text"]))
		if errLine != "" {
			m.outputPanel.AddBlock(typedOutputBlock("attention", "stream:error", []string{errLine}, "stream error", true))
		}
	case "final_summary":
		status := asString(payload["status"])
		if status != "" {
			duration := asInt(payload["duration_ms"])
			lines := []string{}
			if duration > 0 {
				lines = append(lines, fmt.Sprintf("done: %s in %dms", status, duration))
			} else {
				lines = append(lines, fmt.Sprintf("done: %s", status))
			}
			m.outputPanel.AddBlock(typedOutputBlock("outcome", "final_summary", lines, status, status != "success" && status != "completed" && status != "chat" && status != "preview"))
		}
	}
}

func (m *Model) appendAssistantDelta(text string) {
	line := wrapLine(strings.TrimSpace(text))
	if line == "" {
		return
	}
	blocks := m.outputPanel.GetBlocks()
	if len(blocks) > 0 {
		last := blocks[len(blocks)-1]
		if last.Kind == "decision" && last.Policy == "assistant:stream" {
			m.outputPanel.AppendToLastBlock([]string{line}, "")
			return
		}
	}
	m.outputPanel.AddBlock(typedOutputBlock("decision", "assistant:stream", []string{line}, "", false))
}

func compactLines(lines []string) []string {
	result := make([]string, 0, len(lines))
	previousBlank := false
	for _, line := range lines {
		line = strings.TrimRight(line, " \t")
		if strings.TrimSpace(line) == "" {
			if !previousBlank && len(result) > 0 {
				result = append(result, "")
			}
			previousBlank = true
			continue
		}
		previousBlank = false
		result = append(result, line)
	}
	if len(result) == 0 {
		return []string{"(no output)"}
	}
	return result
}

func boundedOutputLines(capability, stdout, stderr string) []string {
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	lines := compactLines(strings.Split(combined, "\n"))
	maxLines := 32
	if capability == "query_ports" {
		maxLines = 24
	}
	if len(lines) <= maxLines {
		return lines
	}
	truncated := append([]string{}, lines[:maxLines]...)
	truncated = append(truncated, fmt.Sprintf("... truncated %d additional lines ...", len(lines)-maxLines))
	return truncated
}

func shouldAutoExecute(mode AutomationMode, riskLevel string, dangerous bool) bool {
	if dangerous {
		return false
	}
	if riskLevel != "L0" {
		return false
	}
	return mode == AutomationAssisted || mode == AutomationGuidedAuto
}

func valueOr[T comparable](value T, fallback T) T {
	var zero T
	if value == zero {
		return fallback
	}
	return value
}

func onOff(v bool) string {
	if v {
		return lipgloss.NewStyle().Foreground(warnColor).Render("ON")
	}
	return lipgloss.NewStyle().Foreground(successColor).Render("OFF")
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func roleStatusDot(active bool) string {
	if active {
		return lipgloss.NewStyle().Foreground(successColor).Render("●")
	}
	return lipgloss.NewStyle().Foreground(mutedColor).Render("○")
}

func stageMatrixDot(active bool, color lipgloss.Color) string {
	if active {
		return lipgloss.NewStyle().Foreground(color).Render("●")
	}
	return lipgloss.NewStyle().Foreground(mutedColor).Render("·")
}

func shortHostLabel(name string, maxLen int) string {
	if maxLen <= 1 {
		return name
	}
	runes := []rune(name)
	if len(runes) <= maxLen {
		return name
	}
	return string(runes[:maxLen-1]) + "…"
}

func stageFromOutputBlock(block panel.OutputBlock) string {
	lower := strings.ToLower(block.Kind + " " + block.Policy + " " + block.Summary + " " + strings.Join(block.Lines, " "))
	if strings.Contains(lower, "approval") || strings.Contains(lower, "needs_approval") {
		return "A"
	}
	switch {
	case block.Kind == "thinking" || block.Kind == "decision" || strings.Contains(lower, "plan") || strings.Contains(lower, "preview") || strings.Contains(lower, "question") || strings.Contains(lower, "draft"):
		return "P"
	case block.Kind == "tool" || strings.Contains(lower, "tool") || strings.Contains(lower, "exec@") || strings.Contains(lower, "command") || strings.Contains(lower, "execution"):
		return "E"
	case block.Kind == "guardrail" || block.Kind == "attention" || strings.Contains(lower, "policy") || strings.Contains(lower, "guardrail") || strings.Contains(lower, "denied") || strings.Contains(lower, "error"):
		return "R"
	default:
		return "E"
	}
}

func inferOutputKind(policy string, isError bool) string {
	if isError {
		return "attention"
	}
	lower := strings.ToLower(policy)
	switch {
	case strings.Contains(lower, "approval") || strings.Contains(lower, "denied") || strings.Contains(lower, "error"):
		return "attention"
	case strings.Contains(lower, "assistant") || strings.Contains(lower, "help"):
		return "decision"
	case strings.Contains(lower, "stream") || strings.Contains(lower, "running") || strings.Contains(lower, "copilot:"):
		return "execution"
	case strings.Contains(lower, "exec@") || strings.Contains(lower, "command") || strings.Contains(lower, "copilot@") || strings.Contains(lower, "info"):
		return "outcome"
	default:
		return "outcome"
	}
}

func main() {
	flag.Parse()

	if *version {
		fmt.Printf("osagent-tui version %s\n", Version)
		os.Exit(0)
	}

	cfg := config.DefaultConfig()
	_ = cfg

	model := NewModel()
	model.connections = []Connection{
		{Name: "localhost", Status: "ready", Tags: []string{"local"}},
		{Name: "prod-web-01", Status: "ready", Tags: []string{"prod", "web"}},
		{Name: "db-master", Status: "ready", Tags: []string{"prod", "db"}},
	}
	model.defaultHost = "localhost"
	if *defaultHostFlag != "" {
		model.defaultHost = *defaultHostFlag
	}

	p := tea.NewProgram(model, tea.WithAltScreen())
	if _, err := p.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "Error running TUI: %v\n", err)
		os.Exit(1)
	}
}
