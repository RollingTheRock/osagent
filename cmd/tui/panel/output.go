package panel

import (
	"strings"
	"sync/atomic"
	"time"

	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
)

const outputRefreshInterval = 100 * time.Millisecond

type OutputBlock struct {
	Policy  string
	Lines   []string
	Summary string
	IsError bool
}

type OutputPanel struct {
	BasePanel
	viewport      viewport.Model
	blocks        []OutputBlock
	maxBlocks     int
	viewDirty     bool
	cachedView    string
	dirty         atomic.Bool
	refreshTicker tea.Cmd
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
		viewport:  vp,
		blocks:    make([]OutputBlock, 0),
		maxBlocks: 100,
		viewDirty: true,
	}
}

func (p *OutputPanel) Init() tea.Cmd {
	return p.refreshCmd()
}

func (p *OutputPanel) refreshCmd() tea.Cmd {
	return tea.Tick(outputRefreshInterval, func(t time.Time) tea.Msg {
		return outputRefreshMsg{}
	})
}

type outputRefreshMsg struct{}

func (p *OutputPanel) Update(msg tea.Msg) (Panel, tea.Cmd) {
	switch msg.(type) {
	case outputRefreshMsg:
		if p.dirty.CompareAndSwap(true, false) {
			p.viewDirty = true
		}
		return p, p.refreshCmd()
	}
	return p, nil
}

func (p *OutputPanel) AddBlock(block OutputBlock) {
	p.blocks = append(p.blocks, block)
	if len(p.blocks) > p.maxBlocks {
		p.blocks = p.blocks[len(p.blocks)-p.maxBlocks:]
	}
	p.dirty.Store(true)
}

func (p *OutputPanel) View() string {
	if !p.viewDirty && p.cachedView != "" {
		return p.cachedView
	}

	var content strings.Builder

	viewportHeight := p.Height
	if viewportHeight <= 0 {
		viewportHeight = 24
	}
	maxLines := viewportHeight * 10

	startBlock := 0
	lineCount := 0
	for i := len(p.blocks) - 1; i >= 0; i-- {
		blockLines := len(p.blocks[i].Lines) + 3
		if lineCount+blockLines > maxLines {
			startBlock = i + 1
			break
		}
		lineCount += blockLines
	}

	for i := startBlock; i < len(p.blocks); i++ {
		block := p.blocks[i]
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

	p.cachedView = content.String()
	p.viewDirty = false
	return p.cachedView
}

func (p *OutputPanel) SetSize(width, height int) {
	p.BasePanel.SetSize(width, height)
	p.viewport.Width = width
	p.viewport.Height = height
	p.viewDirty = true
}

func (p *OutputPanel) GetBlocks() []OutputBlock {
	return p.blocks
}

func (p *OutputPanel) SetBlocks(blocks []OutputBlock) {
	p.blocks = blocks
	p.viewDirty = true
	p.dirty.Store(true)
}
