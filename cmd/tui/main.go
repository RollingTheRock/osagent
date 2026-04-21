package main

import (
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
	"github.com/osagent/osagent/internal/config"
	"github.com/osagent/osagent/internal/protocol"
)

var (
	coreSocket = flag.String("core-socket", "/tmp/osagent-core.sock", "Path to core Unix domain socket")
	version    = flag.Bool("version", false, "Print version and exit")
)

var Version = "dev"

var (
	titleStyle = lipgloss.NewStyle().
			Bold(true).
			Foreground(lipgloss.Color("#FAFAFA")).
			Background(lipgloss.Color("#7D56F4")).
			PaddingLeft(2).
			PaddingRight(2)

	infoStyle = lipgloss.NewStyle().
			Foreground(lipgloss.Color("#A0A0A0"))

	errorStyle = lipgloss.NewStyle().
			Foreground(lipgloss.Color("#FF4444"))

	successStyle = lipgloss.NewStyle().
			Foreground(lipgloss.Color("#44FF44"))

	promptStyle = lipgloss.NewStyle().
			Foreground(lipgloss.Color("#7D56F4")).
			Bold(true)

	statusBarStyle = lipgloss.NewStyle().
			Background(lipgloss.Color("#333333")).
			Foreground(lipgloss.Color("#FFFFFF"))

	overlayStyle = lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).
			BorderForeground(lipgloss.Color("#7D56F4")).
			Padding(2).
			Background(lipgloss.Color("#1a1a1a"))
)

type Mode int

const (
	ModeFreeShell Mode = iota
	ModeAgent
)

type viewCache struct {
	output string
	gen    uint64
}

type Model struct {
	width         int
	height        int
	input         textinput.Model
	viewport      viewport.Model
	output        []OutputBlock
	connections   []Connection
	session       []string
	overlay       *Overlay
	coreClient    *protocol.UDSClient
	policyClient  *protocol.UDSClient
	execClient    *protocol.UDSClient
	dryRun        bool
	mode          Mode
	mainStyle     lipgloss.Style
	sideStyle     lipgloss.Style
	statusStyle   lipgloss.Style
	sidebarCache  string
	sidebarDirty  bool
	lastSideWidth int
	viewGen       uint64
	vc            *viewCache
	viewportDirty bool
	viewportCache string
}

type OutputBlock struct {
	Policy  string
	Lines   []string
	Summary string
	IsError bool
}

type Connection struct {
	Name   string
	Status string
	Tags   []string
}

type Overlay struct {
	Title    string
	Content  []string
	Options  []string
	Callback func(string)
}

type execResultMsg struct {
	result *protocol.ExecResponse
	err    error
}

type policyResultMsg struct {
	result *protocol.PolicyEvalResponse
	err    error
}

type intentResultMsg struct {
	result map[string]interface{}
	err    error
}

func NewModel() *Model {
	ti := textinput.New()
	ti.Placeholder = "Enter command..."
	ti.Focus()
	ti.CharLimit = 256
	ti.Width = 50

	vp := viewport.New(80, 20)

	return &Model{
		input:         ti,
		viewport:      vp,
		output:        make([]OutputBlock, 0),
		connections:   make([]Connection, 0),
		session:       make([]string, 0),
		coreClient:    protocol.NewUDSClient(*coreSocket),
		policyClient:  protocol.NewUDSClient("/tmp/osagent-policy.sock"),
		execClient:    protocol.NewUDSClient("/tmp/osagent-exec.sock"),
		dryRun:        false,
		mode:          ModeFreeShell,
		vc:            &viewCache{},
		viewportDirty: true,
	}
}

func (m *Model) Init() tea.Cmd {
	return textinput.Blink
}

func (m *Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmds []tea.Cmd

	switch msg := msg.(type) {
	case tea.KeyMsg:
		if m.overlay != nil {
			switch msg.String() {
			case "y", "Y":
				m.overlay.Callback("approve")
				m.overlay = nil
			case "n", "N", "q", "Q":
				m.overlay.Callback("cancel")
				m.overlay = nil
			case "ctrl+c":
				return m, tea.Quit
			}
			return m, nil
		}

		switch msg.Type {
		case tea.KeyCtrlC, tea.KeyCtrlD:
			return m, tea.Quit
		case tea.KeyEnter:
			input := m.input.Value()
			if input != "" {
				m.session = append(m.session, fmt.Sprintf("$ %s", input))
				if len(m.session) > maxSessionHistory {
					m.session = m.session[len(m.session)-maxSessionHistory:]
				}
				cmd := m.executeCommand(input)
				m.input.SetValue("")
				if cmd != nil {
					return m, cmd
				}
				return m, nil
			}
			return m, nil
		}

	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		m.viewport.Width = msg.Width
		m.viewport.Height = msg.Height - 3
		m.input.Width = msg.Width - 4

		mainWidth := int(float64(m.width) * 0.7)
		sideWidth := m.width - mainWidth - 1
		m.mainStyle = lipgloss.NewStyle().Width(mainWidth).Height(m.height - 3)
		m.sideStyle = lipgloss.NewStyle().Width(sideWidth).Height(m.height - 3)
		m.statusStyle = statusBarStyle.Width(m.width)
		m.sidebarDirty = true
		m.invalidateView()

	case execResultMsg:
		if msg.err != nil {
			m.addOutput(OutputBlock{
				Policy:  "error",
				Lines:   []string{msg.err.Error()},
				IsError: true,
			})
		} else {
			m.displayExecResult(msg.result)
		}
		m.updateViewport()

	case policyResultMsg:
		if msg.err != nil {
			m.addOutput(OutputBlock{
				Policy:  "error",
				Lines:   []string{msg.err.Error()},
				IsError: true,
			})
		} else if msg.result != nil {
			if msg.result.Decision == "deny" {
				m.addOutput(OutputBlock{
					Policy:  "policy:deny",
					Lines:   msg.result.DenyReasons,
					Summary: fmt.Sprintf("Denied by policy v%s", msg.result.PolicyVersion),
					IsError: true,
				})
			} else if msg.result.Decision == "needs_approval" {
				m.overlay = &Overlay{
					Title:   "Approval Required",
					Content: append([]string{"This command requires approval:"}, msg.result.AuditTags...),
					Options: []string{"[Y]es", "[N]o"},
					Callback: func(decision string) {
						if decision == "approve" {
							_ = decision
						}
					},
				}
			} else {
				m.displayPolicyResult(msg.result)
			}
		}
		m.updateViewport()

	case intentResultMsg:
		if msg.err != nil {
			m.addOutput(OutputBlock{
				Policy:  "error",
				Lines:   []string{msg.err.Error()},
				IsError: true,
			})
		} else {
			m.displayIntentResult(msg.result)
		}
		m.updateViewport()
	}

	var cmd tea.Cmd
	m.input, cmd = m.input.Update(msg)
	cmds = append(cmds, cmd)

	m.viewport, cmd = m.viewport.Update(msg)
	cmds = append(cmds, cmd)

	return m, tea.Batch(cmds...)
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
	case ":dry":
		if len(parts) > 1 && parts[1] == "on" {
			m.dryRun = true
			m.addOutput(OutputBlock{Policy: "info", Lines: []string{"Dry-run mode enabled"}})
		} else if len(parts) > 1 && parts[1] == "off" {
			m.dryRun = false
			m.addOutput(OutputBlock{Policy: "info", Lines: []string{"Dry-run mode disabled"}})
		} else {
			m.addOutput(OutputBlock{Policy: "info", Lines: []string{fmt.Sprintf("Dry-run: %v", m.dryRun)}})
		}
	case ":quit", ":q":
		os.Exit(0)
	case ":mode":
		if len(parts) > 1 && parts[1] == "agent" {
			m.mode = ModeAgent
			m.input.Placeholder = "Ask the agent..."
			m.addOutput(OutputBlock{Policy: "info", Lines: []string{"Switched to AGENT mode. Type natural language queries."}})
		} else if len(parts) > 1 && parts[1] == "free" {
			m.mode = ModeFreeShell
			m.input.Placeholder = "Enter command..."
			m.addOutput(OutputBlock{Policy: "info", Lines: []string{"Switched to FREE SHELL mode. Type commands directly."}})
		} else {
			modeStr := "free"
			if m.mode == ModeAgent {
				modeStr = "agent"
			}
			m.addOutput(OutputBlock{Policy: "info", Lines: []string{fmt.Sprintf("Current mode: %s. Use :mode agent or :mode free", modeStr)}})
		}
	case ":agent":
		m.mode = ModeAgent
		m.input.Placeholder = "Ask the agent..."
		m.addOutput(OutputBlock{Policy: "info", Lines: []string{"Switched to AGENT mode"}})
		m.invalidateView()
	case ":free":
		m.mode = ModeFreeShell
		m.input.Placeholder = "Enter command..."
		m.addOutput(OutputBlock{Policy: "info", Lines: []string{"Switched to FREE SHELL mode"}})
		m.invalidateView()
	default:
		if m.mode == ModeAgent {
			return m.handleIntent(input)
		} else {
			if strings.HasPrefix(input, "@") {
				return m.handleHostCommand(input)
			} else {
				return m.executeDirectCommand(input)
			}
		}
	}
	return nil
}

func (m *Model) handleHostCommand(input string) tea.Cmd {
	parts := strings.Fields(input)
	if len(parts) < 2 {
		m.addOutput(OutputBlock{Policy: "error", Lines: []string{"Usage: @host command"}, IsError: true})
		return nil
	}

	host := strings.TrimPrefix(parts[0], "@")
	cmd := parts[1:]

	return m.evaluateAndExecute(host, cmd)
}

func (m *Model) evaluateAndExecute(host string, argv []string) tea.Cmd {
	return func() tea.Msg {
		policyReq := protocol.PolicyEvalRequest{
			RequestID:   fmt.Sprintf("req-%d", len(m.session)),
			Capability:  "custom_command",
			RiskLevel:   "L1",
			Tags:        []string{},
			DryRun:      m.dryRun,
			Parameters:  map[string]interface{}{"argv": argv},
			TargetHosts: []string{host},
			User:        os.Getenv("USER"),
			EnvironmentContext: struct {
				EnvTag            string `json:"env_tag"`
				MaintenanceWindow bool   `json:"maintenance_window"`
			}{EnvTag: "dev", MaintenanceWindow: false},
		}

		resp, err := m.policyClient.Call(protocol.TypePolicyEvalRequest, policyReq)
		if err != nil {
			return policyResultMsg{err: err}
		}

		var policyResp protocol.PolicyEvalResponse
		if err := json.Unmarshal(resp.Payload, &policyResp); err != nil {
			return policyResultMsg{err: err}
		}

		if policyResp.Decision == "deny" {
			return policyResultMsg{result: &policyResp}
		}

		if policyResp.Decision == "needs_approval" {
			return policyResultMsg{result: &policyResp}
		}

		return m.executeOnHost(host, argv, policyResp.RequiredDryRun)()
	}
}

func (m *Model) executeOnHost(host string, argv []string, dryRun bool) tea.Cmd {
	return func() tea.Msg {
		execReq := protocol.ExecRequest{
			RequestID:     fmt.Sprintf("req-%d", len(m.session)),
			Capability:    "custom_command",
			ExecutionMode: "concurrent",
			DryRun:        dryRun || m.dryRun,
			Commands: []protocol.HostCommand{
				{
					Host:      host,
					Argv:      argv,
					TimeoutMs: 30000,
				},
			},
		}

		resp, err := m.execClient.Call(protocol.TypeExecRequest, execReq)
		if err != nil {
			return execResultMsg{err: err}
		}

		var execResp protocol.ExecResponse
		if err := json.Unmarshal(resp.Payload, &execResp); err != nil {
			return execResultMsg{err: err}
		}

		return execResultMsg{result: &execResp}
	}
}

func (m *Model) handleIntent(intent string) tea.Cmd {
	return func() tea.Msg {
		reqBody := map[string]interface{}{
			"text":         intent,
			"target_hosts": []string{m.getCurrentHost()},
			"dry_run":      m.dryRun,
		}

		jsonData, err := json.Marshal(reqBody)
		if err != nil {
			return intentResultMsg{err: err}
		}

		client := &http.Client{Timeout: 30 * time.Second}
		resp, err := client.Post("http://127.0.0.1:18080/intent", "application/json", bytes.NewBuffer(jsonData))
		if err != nil {
			return intentResultMsg{err: err}
		}
		defer resp.Body.Close()

		var result map[string]interface{}
		if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
			return intentResultMsg{err: err}
		}

		return intentResultMsg{result: result}
	}
}

func (m *Model) executeDirectCommand(input string) tea.Cmd {
	argv := strings.Fields(input)
	if len(argv) == 0 {
		return nil
	}

	return m.evaluateAndExecute("localhost", argv)
}

func (m *Model) showHelp() {
	m.addOutput(OutputBlock{
		Policy: "help",
		Lines: []string{
			"Commands:",
			"  :help          Show this help",
			"  :hosts         List hosts",
			"  :dry on/off    Toggle dry-run mode",
			"  :mode agent    Switch to agent mode (natural language)",
			"  :mode free     Switch to free shell mode (direct commands)",
			"  :agent         Quick switch to agent mode",
			"  :free          Quick switch to free shell mode",
			"  :quit          Exit the application",
			"  @host cmd      Run command on specific host (free mode)",
			"  cmd            Run command on localhost (free mode)",
			"  intent         Ask agent in natural language (agent mode)",
		},
	})
}

func (m *Model) showHosts() {
	lines := []string{"Connected Hosts:"}
	for _, c := range m.connections {
		status := "● ready"
		if c.Status != "ready" {
			status = "○ " + c.Status
		}
		lines = append(lines, fmt.Sprintf("  %s %s %v", status, c.Name, c.Tags))
	}
	m.addOutput(OutputBlock{Policy: "info", Lines: lines})
}

const maxOutputHistory = 500
const maxSessionHistory = 1000

func (m *Model) invalidateView() {
	m.viewGen++
}

func (m *Model) addOutput(block OutputBlock) {
	m.output = append(m.output, block)
	if len(m.output) > maxOutputHistory {
		m.output = m.output[len(m.output)-maxOutputHistory:]
	}
	m.viewportDirty = true
	m.invalidateView()
}

func (m *Model) displayExecResult(resp *protocol.ExecResponse) {
	for _, r := range resp.Results {
		block := OutputBlock{
			Policy: fmt.Sprintf("exec@%s", r.Host),
			Lines:  []string{},
		}

		if r.Status == "ok" {
			lines := strings.Split(r.Stdout, "\n")
			block.Lines = append(block.Lines, lines...)
			block.Summary = fmt.Sprintf("✓ %dms", r.DurationMs)
		} else {
			if r.Stderr != "" {
				block.Lines = append(block.Lines, r.Stderr)
			}
			if r.Stdout != "" {
				block.Lines = append(block.Lines, r.Stdout)
			}
			block.Summary = fmt.Sprintf("✗ %s · %dms", r.Status, r.DurationMs)
			block.IsError = true
		}

		m.addOutput(block)
	}
}

func (m *Model) displayPolicyResult(resp *protocol.PolicyEvalResponse) {
	m.addOutput(OutputBlock{
		Policy:  fmt.Sprintf("policy:%s", resp.Decision),
		Lines:   resp.DenyReasons,
		Summary: fmt.Sprintf("Risk: %s · Mode: %s", resp.EffectiveRiskLevel, resp.ExecutionMode),
	})
}

func (m *Model) displayIntentResult(result map[string]interface{}) {
	status, _ := result["status"].(string)
	requestID, _ := result["request_id"].(string)

	if status == "error" {
		msg, _ := result["message"].(string)
		m.addOutput(OutputBlock{
			Policy:  "agent:error",
			Lines:   []string{msg},
			Summary: requestID,
			IsError: true,
		})
		return
	}

	if status == "denied" {
		reasons, _ := result["reasons"].([]interface{})
		lines := make([]string, 0, len(reasons))
		for _, r := range reasons {
			if s, ok := r.(string); ok {
				lines = append(lines, s)
			}
		}
		m.addOutput(OutputBlock{
			Policy:  "agent:denied",
			Lines:   lines,
			Summary: requestID,
			IsError: true,
		})
		return
	}

	if status == "needs_approval" {
		tags, _ := result["audit_tags"].([]interface{})
		lines := make([]string, 0, len(tags))
		for _, t := range tags {
			if s, ok := t.(string); ok {
				lines = append(lines, s)
			}
		}
		m.addOutput(OutputBlock{
			Policy:  "agent:approval",
			Lines:   append([]string{"This operation requires approval:"}, lines...),
			Summary: requestID,
		})
		return
	}

	results, _ := result["results"].([]interface{})
	if len(results) > 0 {
		for _, r := range results {
			if resultMap, ok := r.(map[string]interface{}); ok {
				host, _ := resultMap["host"].(string)
				stdout, _ := resultMap["stdout"].(string)
				stderr, _ := resultMap["stderr"].(string)
				exitCode, _ := resultMap["exit_code"].(float64)
				durationMs, _ := resultMap["duration_ms"].(float64)

				block := OutputBlock{
					Policy: fmt.Sprintf("agent@%s", host),
					Lines:  []string{},
				}

				if stdout != "" {
					block.Lines = append(block.Lines, strings.Split(stdout, "\n")...)
				}
				if stderr != "" {
					block.Lines = append(block.Lines, strings.Split(stderr, "\n")...)
				}

				if exitCode == 0 {
					block.Summary = fmt.Sprintf("✓ %dms", int(durationMs))
				} else {
					block.Summary = fmt.Sprintf("✗ exit=%d · %dms", int(exitCode), int(durationMs))
					block.IsError = true
				}

				m.addOutput(block)
			}
		}
	} else {
		m.addOutput(OutputBlock{
			Policy:  "agent",
			Lines:   []string{"Operation completed"},
			Summary: requestID,
		})
	}
}

func (m *Model) updateViewport() {
	if !m.viewportDirty && m.viewportCache != "" {
		m.viewport.SetContent(m.viewportCache)
		return
	}

	var content strings.Builder

	viewportHeight := m.viewport.Height
	if viewportHeight <= 0 {
		viewportHeight = 24
	}
	maxLines := viewportHeight * 10

	startBlock := 0
	lineCount := 0
	for i := len(m.output) - 1; i >= 0; i-- {
		blockLines := len(m.output[i].Lines) + 3
		if lineCount+blockLines > maxLines {
			startBlock = i + 1
			break
		}
		lineCount += blockLines
	}

	for i := startBlock; i < len(m.output); i++ {
		block := m.output[i]
		content.WriteString("┌─ ")
		content.WriteString(block.Policy)
		content.WriteString("\n")
		for _, line := range block.Lines {
			content.WriteString("│ ")
			content.WriteString(line)
			content.WriteString("\n")
		}
		if block.Summary != "" {
			content.WriteString("└─ ")
			content.WriteString(block.Summary)
			content.WriteString("\n")
		}
		content.WriteString("\n")
	}

	m.viewportCache = content.String()
	m.viewportDirty = false
	m.viewport.SetContent(m.viewportCache)
	m.viewport.GotoBottom()
}

func (m *Model) View() string {
	if m.width == 0 || m.height == 0 {
		return "Loading..."
	}

	if m.vc.gen == m.viewGen && m.vc.output != "" {
		return m.vc.output
	}

	mainWidth := int(float64(m.width) * 0.7)
	sideWidth := m.width - mainWidth - 1

	mainContent := m.renderMain(mainWidth)
	sideContent := m.renderSidebar(sideWidth)
	statusBar := m.renderStatusBar(m.width)

	var result string
	if m.overlay != nil {
		overlayContent := m.renderOverlay()
		result = lipgloss.JoinVertical(lipgloss.Left,
			lipgloss.Place(m.width, m.height-3, lipgloss.Center, lipgloss.Center, overlayContent),
			statusBar)
	} else {
		result = lipgloss.JoinVertical(lipgloss.Left,
			lipgloss.JoinHorizontal(lipgloss.Top,
				m.mainStyle.Render(mainContent),
				m.sideStyle.Render(sideContent)),
			statusBar)
	}

	m.vc.output = result
	m.vc.gen = m.viewGen
	return result
}

func (m *Model) renderMain(width int) string {
	var b strings.Builder
	b.WriteString(m.viewport.View())
	b.WriteString("\n\n")
	b.WriteString("[")
	b.WriteString(m.getCurrentHost())
	b.WriteString("] $ ")
	b.WriteString(m.input.View())
	return b.String()
}

func (m *Model) getCurrentHost() string {
	if len(m.connections) > 0 {
		return m.connections[0].Name
	}
	return "localhost"
}

func (m *Model) renderSidebar(width int) string {
	if !m.sidebarDirty && m.lastSideWidth == width {
		return m.sidebarCache
	}

	var b strings.Builder
	b.WriteString(" Connections \n\n")
	for _, c := range m.connections {
		if c.Status == "ready" {
			b.WriteString("● ")
		} else {
			b.WriteString("○ ")
		}
		b.WriteString(c.Name)
		b.WriteString("\n")
	}

	b.WriteString("\n Session \n\n")
	count := 0
	for i := len(m.session) - 1; i >= 0 && count < 5; i-- {
		b.WriteString(m.session[i])
		b.WriteString("\n")
		count++
	}

	b.WriteString("\n Status \n\n")
	if m.mode == ModeAgent {
		b.WriteString("Mode: AGENT\n")
	} else {
		b.WriteString("Mode: FREE\n")
	}
	b.WriteString(fmt.Sprintf("Dry-run: %v\n", m.dryRun))
	b.WriteString(fmt.Sprintf("Hosts: %d\n", len(m.connections)))

	m.sidebarCache = b.String()
	m.sidebarDirty = false
	m.lastSideWidth = width
	return m.sidebarCache
}

func (m *Model) renderStatusBar(width int) string {
	modeStr := "FREE"
	if m.mode == ModeAgent {
		modeStr = "AGENT"
	}
	status := fmt.Sprintf(" %s · %s · %d hosts · Ctrl+C quit · :help ",
		m.getCurrentHost(), modeStr, len(m.connections))
	return statusBarStyle.Width(width).Render(status)
}

func (m *Model) renderOverlay() string {
	if m.overlay == nil {
		return ""
	}

	var lines []string
	lines = append(lines, titleStyle.Render(fmt.Sprintf(" %s ", m.overlay.Title)))
	lines = append(lines, "")
	for _, line := range m.overlay.Content {
		lines = append(lines, line)
	}
	lines = append(lines, "")
	lines = append(lines, strings.Join(m.overlay.Options, "  "))

	return overlayStyle.Render(strings.Join(lines, "\n"))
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

	p := tea.NewProgram(model, tea.WithAltScreen())
	if _, err := p.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "Error running TUI: %v\n", err)
		os.Exit(1)
	}
}
