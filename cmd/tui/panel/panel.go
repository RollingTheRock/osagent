package panel

import (
	tea "github.com/charmbracelet/bubbletea"
)

type Panel interface {
	Init() tea.Cmd
	Update(msg tea.Msg) (Panel, tea.Cmd)
	View() string
	SetSize(width, height int)
	Focus()
	Blur()
	IsFocused() bool
}

type BasePanel struct {
	Width   int
	Height  int
	Focused bool
	Dirty   bool
	Cache   string
}

func (b *BasePanel) SetSize(width, height int) {
	if b.Width != width || b.Height != height {
		b.Width = width
		b.Height = height
		b.Dirty = true
	}
}

func (b *BasePanel) Focus() {
	b.Focused = true
	b.Dirty = true
}

func (b *BasePanel) Blur() {
	b.Focused = false
	b.Dirty = true
}

func (b *BasePanel) IsFocused() bool {
	return b.Focused
}

func (b *BasePanel) Invalidate() {
	b.Dirty = true
}

func (b *BasePanel) GetCache() string {
	return b.Cache
}

func (b *BasePanel) SetCache(cache string) {
	b.Cache = cache
	b.Dirty = false
}
