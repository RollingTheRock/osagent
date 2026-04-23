package panel

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
)

const maxLinesPerBlock = 200

// OutputBlock is the unified container for all output types.
// It follows OxideTerm's turn model: text, thinking, tool, guardrail, warning.
type OutputBlock struct {
	Kind    string
	Policy  string
	Lines   []string
	Summary string
	IsError bool

	// Thinking block fields (OxideTerm ThinkingBlock)
	ThinkingContent string
	IsStreaming     bool
	IsExpanded      bool

	// Tool call block fields (OxideTerm ToolCallBlock)
	ToolName   string
	ToolStatus string // pending, running, completed, error, rejected
	ToolParams map[string]interface{}
	ToolResult *ToolResult

	// Guardrail/Warning fields (OxideTerm GuardrailBlock/WarningBlock)
	GuardrailCode string
	RawText       string
}

type ToolResult struct {
	Success    bool
	Output     string
	Error      string
	DurationMs int
}

type OutputPanel struct {
	BasePanel
	viewport       viewport.Model
	blocks         []OutputBlock
	renderedBlocks []string
	maxBlocks      int
	widthCache     int
	contentDirty   bool
	followBottom   bool
	filterStage    string
}

func NewOutputPanel() *OutputPanel {
	vp := viewport.New(80, 20)
	return &OutputPanel{
		BasePanel: BasePanel{
			Width:   80,
			Height:  20,
			Focused: true,
			Dirty:   true,
		},
		viewport:       vp,
		blocks:         make([]OutputBlock, 0),
		renderedBlocks: make([]string, 0),
		maxBlocks:      100,
		contentDirty:   true,
		followBottom:   true,
		filterStage:    "",
	}
}

func (p *OutputPanel) Init() tea.Cmd {
	return nil
}

func (p *OutputPanel) Update(msg tea.Msg) (Panel, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.KeyMsg:
		switch msg.Type {
		case tea.KeyPgUp, tea.KeyPgDown, tea.KeyCtrlU, tea.KeyCtrlD:
			vp, cmd := p.viewport.Update(msg)
			p.viewport = vp
			p.followBottom = p.viewport.AtBottom()
			return p, cmd
		}
	}
	return p, nil
}

func (p *OutputPanel) AddBlock(block OutputBlock) {
	if len(block.Lines) > maxLinesPerBlock {
		block.Lines = block.Lines[len(block.Lines)-maxLinesPerBlock:]
	}
	p.blocks = append(p.blocks, block)
	p.renderedBlocks = append(p.renderedBlocks, "")
	if len(p.blocks) > p.maxBlocks {
		p.blocks = p.blocks[len(p.blocks)-p.maxBlocks:]
		p.renderedBlocks = p.renderedBlocks[len(p.renderedBlocks)-p.maxBlocks:]
	}
	p.contentDirty = true
}

func (p *OutputPanel) AppendToLastBlock(lines []string, summary string) {
	if len(p.blocks) == 0 {
		p.AddBlock(OutputBlock{Kind: "execution", Policy: "stream", Lines: lines, Summary: summary})
		return
	}

	last := &p.blocks[len(p.blocks)-1]
	last.Lines = append(last.Lines, lines...)
	if len(last.Lines) > maxLinesPerBlock {
		last.Lines = last.Lines[len(last.Lines)-maxLinesPerBlock:]
	}
	if summary != "" {
		last.Summary = summary
	}
	p.renderedBlocks[len(p.renderedBlocks)-1] = ""
	p.contentDirty = true
}

func (p *OutputPanel) View() string {
	if p.Width != p.widthCache {
		p.widthCache = p.Width
		p.contentDirty = true
		for i := range p.renderedBlocks {
			p.renderedBlocks[i] = ""
		}
	}

	if p.contentDirty {
		shouldFollow := p.followBottom || p.viewport.AtBottom()
		var content strings.Builder
		for i, block := range p.blocks {
			if p.filterStage != "" && stageTagForBlock(block) != p.filterStage {
				continue
			}
			if p.renderedBlocks[i] == "" {
				p.renderedBlocks[i] = renderBlock(block)
			}
			content.WriteString(p.renderedBlocks[i])
		}
		if content.Len() == 0 {
			if p.filterStage == "" {
				content.WriteString("No output yet.\n")
			} else {
				content.WriteString(fmt.Sprintf("No events for filter [%s].\n", p.filterStage))
			}
		}
		p.viewport.SetContent(content.String())
		if shouldFollow {
			p.viewport.GotoBottom()
		}
		p.contentDirty = false
	}
	return p.viewport.View()
}

func (p *OutputPanel) SetSize(width, height int) {
	p.BasePanel.SetSize(width, height)
	p.viewport.Width = width
	p.viewport.Height = height
	p.contentDirty = true
}

func (p *OutputPanel) GetBlocks() []OutputBlock {
	return p.blocks
}

func (p *OutputPanel) SetBlocks(blocks []OutputBlock) {
	p.blocks = blocks
	p.renderedBlocks = make([]string, len(blocks))
	p.contentDirty = true
	p.followBottom = true
}

func (p *OutputPanel) SetStageFilter(stage string) {
	stage = strings.ToUpper(strings.TrimSpace(stage))
	if stage != "" && stage != "P" && stage != "E" && stage != "R" && stage != "A" {
		stage = ""
	}
	if p.filterStage == stage {
		return
	}
	p.filterStage = stage
	p.contentDirty = true
}

func renderBlock(block OutputBlock) string {
	switch block.Kind {
	case "thinking":
		return renderThinkingBlock(block)
	case "tool":
		return renderToolBlock(block)
	case "guardrail":
		return renderGuardrailBlock(block)
	case "warning", "error":
		return renderWarningBlock(block)
	default:
		return renderStandardBlock(block)
	}
}

func stageTagForBlock(block OutputBlock) string {
	lower := strings.ToLower(block.Kind + " " + block.Policy + " " + block.Summary + " " + strings.Join(block.Lines, " "))
	if strings.Contains(lower, "approval") || strings.Contains(lower, "needs_approval") {
		return "A"
	}
	switch {
	case block.Kind == "thinking" || block.Kind == "decision" || strings.Contains(lower, "plan") || strings.Contains(lower, "preview") || strings.Contains(lower, "question") || strings.Contains(lower, "draft"):
		return "P"
	case block.Kind == "tool" || strings.Contains(lower, "tool") || strings.Contains(lower, "exec@") || strings.Contains(lower, "command") || strings.Contains(lower, "execution"):
		return "E"
	case block.Kind == "guardrail" || block.Kind == "warning" || block.Kind == "error" || block.Kind == "attention" || strings.Contains(lower, "policy") || strings.Contains(lower, "guardrail") || strings.Contains(lower, "deny") || strings.Contains(lower, "error"):
		return "R"
	default:
		return "E"
	}
}

// renderThinkingBlock — OxideTerm ThinkingBlock equivalent
// Collapsible panel with brain icon, streaming indicator
func renderThinkingBlock(block OutputBlock) string {
	var content strings.Builder

	headerStyle := lipgloss.NewStyle().
		Bold(true).
		Foreground(lipgloss.Color("#A1A1AA")).
		Background(lipgloss.Color("#27272A")).
		Padding(0, 1)

	if block.IsStreaming {
		headerStyle = headerStyle.Foreground(lipgloss.Color("#EA580C"))
	}

	title := "THINKING"
	if block.IsStreaming {
		title = "THINKING..."
	}

	icon := "🧠"
	if block.IsExpanded {
		icon = "▼"
	} else {
		icon = "▶"
	}

	stageTag := stageTagForBlock(block)
	content.WriteString(headerStyle.Render("  [" + stageTag + "] " + icon + " " + title + "  "))
	content.WriteString("\n")

	if block.IsExpanded || block.IsStreaming {
		bodyStyle := lipgloss.NewStyle().
			Foreground(lipgloss.Color("#A1A1AA")).
			Background(lipgloss.Color("#1E1E22")).
			Padding(0, 1)
		if block.ThinkingContent != "" {
			content.WriteString(bodyStyle.Render("  " + block.ThinkingContent))
		} else if block.IsStreaming {
			content.WriteString(bodyStyle.Render("  ..."))
		}
		content.WriteString("\n")
	}

	content.WriteString("\n")
	return content.String()
}

// renderToolBlock — OxideTerm ToolCallBlock equivalent
// Shows tool name, status icon, parameters, result
func renderToolBlock(block OutputBlock) string {
	var content strings.Builder

	statusColor := "#A1A1AA"
	statusIcon := "●"
	switch block.ToolStatus {
	case "pending", "pending_user_approval":
		statusColor = "#EAB308"
		statusIcon = "◐"
	case "running", "approved":
		statusColor = "#3B82F6"
		statusIcon = "◑"
	case "completed":
		statusColor = "#22C55E"
		statusIcon = "✓"
	case "error", "rejected":
		statusColor = "#EF4444"
		statusIcon = "✗"
	}

	headerStyle := lipgloss.NewStyle().
		Bold(true).
		Foreground(lipgloss.Color(statusColor)).
		Background(lipgloss.Color("#1E1E22")).
		Padding(0, 1)

	toolName := block.ToolName
	if toolName == "" {
		toolName = "tool"
	}

	stageTag := stageTagForBlock(block)
	content.WriteString(headerStyle.Render("  [" + stageTag + "] " + statusIcon + " " + strings.ToUpper(toolName) + "  "))
	content.WriteString("\n")

	if len(block.ToolParams) > 0 {
		paramsStyle := lipgloss.NewStyle().
			Foreground(lipgloss.Color("#71717A")).
			Background(lipgloss.Color("#18181B")).
			Padding(0, 1)
		var params []string
		for k, v := range block.ToolParams {
			params = append(params, k+": "+formatValue(v))
		}
		if len(params) > 0 {
			content.WriteString(paramsStyle.Render("  " + strings.Join(params, " · ")))
			content.WriteString("\n")
		}
	}

	if block.ToolResult != nil {
		resultStyle := lipgloss.NewStyle().
			Foreground(lipgloss.Color("#A1A1AA")).
			Background(lipgloss.Color("#18181B")).
			Padding(0, 1)

		if block.ToolResult.Success {
			resultStyle = resultStyle.Foreground(lipgloss.Color("#86EFAC"))
			content.WriteString(resultStyle.Render("  ✓ " + truncate(block.ToolResult.Output, 120)))
		} else {
			resultStyle = resultStyle.Foreground(lipgloss.Color("#FCA5A5"))
			content.WriteString(resultStyle.Render("  ✗ " + truncate(block.ToolResult.Error, 120)))
		}
		content.WriteString("\n")
	}

	content.WriteString("\n")
	return content.String()
}

// renderGuardrailBlock — OxideTerm GuardrailBlock equivalent
// Amber-bordered warning with optional raw text expansion
func renderGuardrailBlock(block OutputBlock) string {
	var content strings.Builder

	baseStyle := lipgloss.NewStyle().
		Foreground(lipgloss.Color("#FDE68A")).
		Background(lipgloss.Color("#292524")).
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color("#D97706")).
		Padding(0, 1)

	headerStyle := lipgloss.NewStyle().
		Bold(true).
		Foreground(lipgloss.Color("#FCD34D")).
		Background(lipgloss.Color("#292524")).
		Padding(0, 1)

	stageTag := stageTagForBlock(block)
	content.WriteString(headerStyle.Render("  [" + stageTag + "] ⚠ GUARDRAIL  "))
	content.WriteString("\n")

	if len(block.Lines) > 0 {
		content.WriteString(baseStyle.Render("  " + strings.Join(block.Lines, "\n  ")))
		content.WriteString("\n")
	}

	if block.RawText != "" {
		rawStyle := lipgloss.NewStyle().
			Foreground(lipgloss.Color("#A8A29E")).
			Background(lipgloss.Color("#1C1917")).
			Padding(0, 1)
		content.WriteString(rawStyle.Render("  raw: " + truncate(block.RawText, 200)))
		content.WriteString("\n")
	}

	content.WriteString("\n")
	return content.String()
}

// renderWarningBlock — OxideTerm WarningBlock equivalent
// Red-bordered for errors, yellow for warnings
func renderWarningBlock(block OutputBlock) string {
	var content strings.Builder

	borderColor := "#CA8A04"
	bgColor := "#292524"
	if block.Kind == "error" || block.IsError {
		borderColor = "#DC2626"
		bgColor = "#292524"
	}

	baseStyle := lipgloss.NewStyle().
		Foreground(lipgloss.Color("#FDE68A")).
		Background(lipgloss.Color(bgColor)).
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color(borderColor)).
		Padding(0, 1)

	icon := "⚠"
	if block.Kind == "error" || block.IsError {
		icon = "✗"
	}
	stageTag := stageTagForBlock(block)

	if len(block.Lines) > 0 {
		content.WriteString(baseStyle.Render("  [" + stageTag + "] " + icon + " " + strings.Join(block.Lines, "\n  ")))
		content.WriteString("\n")
	}

	content.WriteString("\n")
	return content.String()
}

// renderStandardBlock — fallback for decision/execution/outcome/attention/text
func renderStandardBlock(block OutputBlock) string {
	var content strings.Builder
	headerStyle, lineStyle, summaryStyle, stripeStyle := blockStyles(block)
	title := strings.ToUpper(block.Policy)
	if block.Kind != "" {
		title = strings.ToUpper(block.Kind) + " · " + title
	}
	title = "[" + stageTagForBlock(block) + "] " + title

	headerText := headerStyle.Render("  " + title + "  ")
	stripe := stripeStyle.Render(" ")
	content.WriteString(lipgloss.JoinHorizontal(lipgloss.Top, stripe, headerText))
	content.WriteString("\n")

	if len(block.Lines) > 0 {
		prefixed := make([]string, 0, len(block.Lines))
		for _, line := range block.Lines {
			prefix := "  "
			switch block.Kind {
			case "decision":
				prefix = "  → "
			case "attention":
				prefix = "  ! "
			case "outcome":
				prefix = "  ✓ "
			case "execution":
				prefix = "  • "
			}
			prefixed = append(prefixed, prefix+line)
		}
		bodyText := lineStyle.Render(strings.Join(prefixed, "\n"))
		bodyStripe := stripeStyle.Render(" ")
		content.WriteString(lipgloss.JoinHorizontal(lipgloss.Top, bodyStripe, bodyText))
		content.WriteString("\n")
	}
	if block.Summary != "" {
		summaryText := summaryStyle.Render("  " + block.Summary)
		summaryStripe := stripeStyle.Render(" ")
		content.WriteString(lipgloss.JoinHorizontal(lipgloss.Top, summaryStripe, summaryText))
		content.WriteString("\n")
	}
	content.WriteString("\n")
	return content.String()
}

func blockStyles(block OutputBlock) (lipgloss.Style, lipgloss.Style, lipgloss.Style, lipgloss.Style) {
	base := lipgloss.NewStyle().
		Foreground(lipgloss.Color("#F4F4F5")).
		Background(lipgloss.Color("#1E1E22")).
		Padding(0, 1)
	header := lipgloss.NewStyle().
		Bold(true).
		Foreground(lipgloss.Color("#F4F4F5")).
		Background(lipgloss.Color("#EA580C")).
		Padding(0, 1)
	summary := lipgloss.NewStyle().
		Foreground(lipgloss.Color("#A1A1AA")).
		Background(lipgloss.Color("#18181B")).
		Padding(0, 1)
	stripe := lipgloss.NewStyle().
		Background(lipgloss.Color("#EA580C")).
		Padding(0, 0)

	policy := strings.ToLower(block.Policy)
	kind := strings.ToLower(block.Kind)
	switch {
	case kind == "attention":
		header = header.Background(lipgloss.Color("#7F1D1D"))
		base = base.Foreground(lipgloss.Color("#FEE2E2")).Bold(true)
		summary = summary.Foreground(lipgloss.Color("#FCA5A5")).Bold(true)
		stripe = stripe.Background(lipgloss.Color("#DC2626"))
	case kind == "decision":
		header = header.Background(lipgloss.Color("#9A3412"))
		base = base.Foreground(lipgloss.Color("#FFEDD5")).Bold(true)
		summary = summary.Foreground(lipgloss.Color("#FDBA74")).Bold(true)
		stripe = stripe.Background(lipgloss.Color("#F97316"))
	case kind == "execution":
		header = header.Background(lipgloss.Color("#1D4ED8"))
		base = base.Foreground(lipgloss.Color("#DBEAFE"))
		summary = summary.Foreground(lipgloss.Color("#93C5FD"))
		stripe = stripe.Background(lipgloss.Color("#3B82F6"))
	case kind == "outcome":
		header = header.Background(lipgloss.Color("#14532D"))
		base = base.Foreground(lipgloss.Color("#DCFCE7")).Bold(true)
		summary = summary.Foreground(lipgloss.Color("#86EFAC")).Bold(true)
		stripe = stripe.Background(lipgloss.Color("#22C55E"))
	case block.IsError || strings.Contains(policy, "deny") || strings.Contains(policy, "error"):
		header = header.Background(lipgloss.Color("#7F1D1D"))
		base = base.Foreground(lipgloss.Color("#FEE2E2")).Bold(true)
		summary = summary.Foreground(lipgloss.Color("#FCA5A5")).Bold(true)
		stripe = stripe.Background(lipgloss.Color("#DC2626"))
	case strings.Contains(policy, "approval") || strings.Contains(policy, "warn"):
		header = header.Background(lipgloss.Color("#854D0E"))
		base = base.Foreground(lipgloss.Color("#FEF9C3")).Bold(true)
		summary = summary.Foreground(lipgloss.Color("#FDE047")).Bold(true)
		stripe = stripe.Background(lipgloss.Color("#EAB308"))
	case strings.Contains(policy, "policy:allow") || strings.Contains(policy, "done") || strings.Contains(policy, "exec@"):
		header = header.Background(lipgloss.Color("#14532D"))
		base = base.Foreground(lipgloss.Color("#DCFCE7")).Bold(true)
		summary = summary.Foreground(lipgloss.Color("#86EFAC")).Bold(true)
		stripe = stripe.Background(lipgloss.Color("#22C55E"))
	case strings.Contains(policy, "copilot") || strings.Contains(policy, "agent") || strings.Contains(policy, "stream"):
		header = header.Background(lipgloss.Color("#1D4ED8"))
		base = base.Foreground(lipgloss.Color("#DBEAFE"))
		summary = summary.Foreground(lipgloss.Color("#93C5FD"))
		stripe = stripe.Background(lipgloss.Color("#3B82F6"))
	}

	if block.IsError {
		base = base.Foreground(lipgloss.Color("#FEE2E2"))
	}

	return header, base, summary, stripe
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen-3] + "..."
}

func formatValue(v interface{}) string {
	switch val := v.(type) {
	case string:
		return val
	case int, int64, float64:
		return fmt.Sprintf("%v", val)
	case bool:
		return fmt.Sprintf("%v", val)
	default:
		return fmt.Sprintf("%v", val)
	}
}
