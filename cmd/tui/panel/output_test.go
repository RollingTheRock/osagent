package panel

import (
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
)

func TestOutputPanelAppendCapsBlockLines(t *testing.T) {
	p := NewOutputPanel()
	p.SetSize(80, 20)
	p.AddBlock(OutputBlock{Policy: "stream", Lines: []string{"start"}})

	lines := make([]string, 0, maxLinesPerBlock+25)
	for i := 0; i < maxLinesPerBlock+25; i++ {
		lines = append(lines, "line")
	}
	p.AppendToLastBlock(lines, "")

	blocks := p.GetBlocks()
	if got := len(blocks[0].Lines); got != maxLinesPerBlock {
		t.Fatalf("expected capped lines %d, got %d", maxLinesPerBlock, got)
	}
}

func TestOutputPanelViewUsesCachedRenderedBlocks(t *testing.T) {
	p := NewOutputPanel()
	p.SetSize(80, 20)
	p.AddBlock(OutputBlock{Policy: "assistant", Lines: []string{"hello"}, Summary: "done"})

	first := p.View()
	if !strings.Contains(first, "hello") {
		t.Fatalf("expected rendered output to contain line content")
	}
	if len(p.renderedBlocks) != 1 || p.renderedBlocks[0] == "" {
		t.Fatalf("expected rendered block cache to be populated")
	}

	second := p.View()
	if first != second {
		t.Fatalf("expected cached view to remain stable across repeated renders")
	}
}

func TestOutputPanelAppendInvalidatesOnlyLastRenderedBlock(t *testing.T) {
	p := NewOutputPanel()
	p.SetSize(80, 20)
	p.AddBlock(OutputBlock{Policy: "assistant", Lines: []string{"first"}, Summary: "one"})
	p.AddBlock(OutputBlock{Policy: "assistant", Lines: []string{"second"}, Summary: "two"})
	_ = p.View()

	firstCache := p.renderedBlocks[0]
	secondCache := p.renderedBlocks[1]
	p.AppendToLastBlock([]string{"tail"}, "two")
	if p.renderedBlocks[0] != firstCache {
		t.Fatalf("expected first block cache to stay intact")
	}
	if p.renderedBlocks[1] != "" {
		t.Fatalf("expected only last block cache to be invalidated")
	}
	_ = secondCache
	view := p.View()
	if !strings.Contains(view, "tail") {
		t.Fatalf("expected appended line to be visible")
	}
	if p.renderedBlocks[0] != firstCache {
		t.Fatalf("expected first block cache to remain reused after render")
	}
}

func TestOutputPanelScrollKeysUpdateViewport(t *testing.T) {
	p := NewOutputPanel()
	p.SetSize(40, 5)
	p.AddBlock(OutputBlock{Policy: "assistant", Lines: []string{"a", "b", "c", "d", "e", "f", "g"}, Summary: "done"})
	_ = p.View()

	before := p.viewport.YOffset
	_, _ = p.Update(tea.KeyMsg{Type: tea.KeyPgUp})
	afterUp := p.viewport.YOffset
	_, _ = p.Update(tea.KeyMsg{Type: tea.KeyPgDown})
	afterDown := p.viewport.YOffset

	if afterUp == before && afterDown == before {
		t.Fatalf("expected viewport offset to react to paging keys")
	}
}

func BenchmarkOutputPanelLargeStream(b *testing.B) {
	p := NewOutputPanel()
	p.SetSize(100, 30)
	p.AddBlock(OutputBlock{Policy: "assistant", Lines: []string{"start"}, Summary: "streaming"})
	chunk := make([]string, 50)
	for i := range chunk {
		chunk[i] = "abcdefghijklmnopqrstuvwxyz0123456789"
	}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		p.AppendToLastBlock(chunk, "streaming")
		_ = p.View()
	}
}
