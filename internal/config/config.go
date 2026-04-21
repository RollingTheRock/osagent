package config

import (
	"os"
	"path/filepath"
)

// Config holds osagent configuration
type Config struct {
	// Socket paths for inter-process communication
	PolicySocket string `yaml:"policy_socket"`
	ExecSocket   string `yaml:"exec_socket"`
	CoreSocket   string `yaml:"core_socket"`

	// Tool registry
	ToolRegistryPath string `yaml:"tool_registry_path"`

	// Policy
	PolicyDir string `yaml:"policy_dir"`

	// Inventory
	InventoryPath string `yaml:"inventory_path"`

	// LLM
	LLM LLMConfig `yaml:"llm"`

	// Audit
	Audit AuditConfig `yaml:"audit"`

	// TUI
	TUI TUIConfig `yaml:"tui"`
}

// LLMConfig holds LLM API configuration
type LLMConfig struct {
	BaseURL    string `yaml:"base_url"`
	APIKey     string `yaml:"api_key"`
	Model      string `yaml:"model"`
	MaxRetries int    `yaml:"max_retries"`
}

// AuditConfig holds audit logging configuration
type AuditConfig struct {
	DBPath        string `yaml:"db_path"`
	JSONLPath     string `yaml:"jsonl_path"`
	RetentionDays int    `yaml:"retention_days"`
}

// TUIConfig holds TUI-specific configuration
type TUIConfig struct {
	DefaultHost string `yaml:"default_host"`
	Theme       string `yaml:"theme"`
}

// DefaultConfig returns the default configuration
func DefaultConfig() *Config {
	home, _ := os.UserHomeDir()
	configDir := filepath.Join(home, ".config", "osagent")

	return &Config{
		PolicySocket:     filepath.Join(configDir, "policy.sock"),
		ExecSocket:       filepath.Join(configDir, "exec.sock"),
		CoreSocket:       filepath.Join(configDir, "core.sock"),
		ToolRegistryPath: filepath.Join(home, "dev", "ttyd", "tools"),
		PolicyDir:        filepath.Join(home, "dev", "ttyd", "policies"),
		InventoryPath:    filepath.Join(home, "dev", "ttyd", "inventory", "hosts.yaml"),
		LLM: LLMConfig{
			BaseURL:    "https://api.moonshot.cn/v1",
			APIKey:     os.Getenv("KIMI_API_KEY"),
			Model:      "kimi-latest",
			MaxRetries: 3,
		},
		Audit: AuditConfig{
			DBPath:        filepath.Join(configDir, "audit.db"),
			JSONLPath:     filepath.Join(configDir, "audit.jsonl"),
			RetentionDays: 90,
		},
		TUI: TUIConfig{
			DefaultHost: "localhost",
			Theme:       "default",
		},
	}
}

// ConfigPath returns the default configuration directory
func ConfigPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "osagent")
}

// EnsureDirs creates necessary directories
func EnsureDirs() error {
	configDir := ConfigPath()
	dirs := []string{
		configDir,
		filepath.Join(configDir, "logs"),
		filepath.Join(configDir, "run"),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return err
		}
	}
	return nil
}
