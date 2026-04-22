package panel

import (
	"fmt"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
)

var (
	statusBarStyle = lipgloss.NewStyle().
		Background(lipgloss.Color("#333333")).
		Foreground(lipgloss.Color("#FFFFFF"))
)

type StatusPanel struct {
	BasePanel
	host       string
	mode       string
	hostCount  int
	dryRun     bool
	viewDirty  bool
	cachedView string
	widthCache int
}

func NewStatusPanel() *StatusPanel {
	return &StatusPanel{
		BasePanel: BasePanel{
			Width:   80,
			Height:  1,
			Focused: false,
			Dirty:   true,
		},
		host:      "localhost",
		mode:      "FREE",
		hostCount: 0,
		dryRun:    false,
		viewDirty: true,
	}
}

func (p *StatusPanel) Init() tea.Cmd {
	return nil
}

func (p *StatusPanel) Update(msg tea.Msg) (Panel, tea.Cmd) {
	return p, nil
}

func (p *StatusPanel) SetHost(host string) {
	if p.host != host {
		p.host = host
		p.viewDirty = true
	}
}

func (p *StatusPanel) SetMode(mode string) {
	if p.mode != mode {
		p.mode = mode
		p.viewDirty = true
	}
}

func (p *StatusPanel) SetHostCount(count int) {
	if p.hostCount != count {
		p.hostCount = count
		p.viewDirty = true
	}
}

func (p *StatusPanel) SetDryRun(dryRun bool) {
	if p.dryRun != dryRun {
		p.dryRun = dryRun
		p.viewDirty = true
	}
}

func (p *StatusPanel) View() string {
	if p.Width != p.widthCache {
		p.widthCache = p.Width
		p.viewDirty = true
	}
	if !p.viewDirty && p.cachedView != "" {
		return p.cachedView
	}

	status := fmt.Sprintf(" %s · %s · %d hosts · Ctrl+C quit · :help ",
		p.host, p.mode, p.hostCount)
	p.cachedView = statusBarStyle.Width(p.Width).Render(status)
	p.viewDirty = false
	return p.cachedView
}
