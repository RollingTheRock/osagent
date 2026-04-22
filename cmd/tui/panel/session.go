package panel

import (
	"fmt"
	"strings"

	tea "github.com/charmbracelet/bubbletea"
)

type SessionPanel struct {
	BasePanel
	session    []string
	maxSession int
	viewDirty  bool
	cachedView string
	widthCache int
}

func NewSessionPanel() *SessionPanel {
	return &SessionPanel{
		BasePanel: BasePanel{
			Width:   30,
			Height:  20,
			Focused: false,
			Dirty:   true,
		},
		session:    make([]string, 0),
		maxSession: 100,
		viewDirty:  true,
	}
}

func (p *SessionPanel) Init() tea.Cmd {
	return nil
}

func (p *SessionPanel) Update(msg tea.Msg) (Panel, tea.Cmd) {
	return p, nil
}

func (p *SessionPanel) AddCommand(cmd string) {
	p.session = append(p.session, fmt.Sprintf("$ %s", cmd))
	if len(p.session) > p.maxSession {
		p.session = p.session[len(p.session)-p.maxSession:]
	}
	p.viewDirty = true
}

func (p *SessionPanel) View() string {
	if p.Width != p.widthCache {
		p.widthCache = p.Width
		p.viewDirty = true
	}
	if !p.viewDirty && p.cachedView != "" {
		return p.cachedView
	}

	var b strings.Builder
	b.WriteString(" Session \n\n")
	count := 0
	for i := len(p.session) - 1; i >= 0 && count < 5; i-- {
		b.WriteString(p.session[i])
		b.WriteString("\n")
		count++
	}

	p.cachedView = b.String()
	p.viewDirty = false
	return p.cachedView
}

func (p *SessionPanel) GetSession() []string {
	return p.session
}
