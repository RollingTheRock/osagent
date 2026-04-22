package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/open-policy-agent/opa/rego"
	"github.com/osagent/osagent/internal/config"
	"github.com/osagent/osagent/internal/protocol"
)

var (
	socketPath = flag.String("socket", "", "Path to Unix domain socket")
	policyDir  = flag.String("policy-dir", "", "Path to policy directory")
	version    = flag.Bool("version", false, "Print version and exit")
)

var Version = "dev"

type PolicyEngine struct {
	mu            sync.RWMutex
	policyDir     string
	policyVersion string
	preparedQuery rego.PreparedEvalQuery
	logger        *slog.Logger
}

func NewPolicyEngine(policyDir string, logger *slog.Logger) (*PolicyEngine, error) {
	engine := &PolicyEngine{
		policyDir: policyDir,
		logger:    logger,
	}

	if err := engine.loadPolicies(); err != nil {
		return nil, fmt.Errorf("load policies: %w", err)
	}

	return engine, nil
}

func (e *PolicyEngine) loadPolicies() error {
	files, err := filepath.Glob(filepath.Join(e.policyDir, "*.rego"))
	if err != nil {
		return fmt.Errorf("glob rego files: %w", err)
	}

	sort.Strings(files)

	var opts []func(*rego.Rego)
	var contents []string

	opts = append(opts, rego.Query(`{
		"decision": data.osagent.risk.decision,
		"deny_reasons": data.osagent.risk.deny_reasons,
		"effective_risk_level": data.osagent.risk.effective_risk_level,
		"execution_mode": data.osagent.risk.execution_mode,
		"required_dry_run": data.osagent.risk.required_dry_run,
		"audit_tags": data.osagent.risk.audit_tags
	}`))

	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			return fmt.Errorf("read %s: %w", file, err)
		}

		moduleName := filepath.Base(file)
		opts = append(opts, rego.Module(moduleName, string(data)))
		contents = append(contents, string(data))
	}

	hash := sha256.Sum256([]byte(strings.Join(contents, "\n")))
	newVersion := fmt.Sprintf("%x", hash)[:12]

	r := rego.New(opts...)

	query, err := r.PrepareForEval(context.Background())
	if err != nil {
		return fmt.Errorf("prepare query: %w", err)
	}

	e.mu.Lock()
	defer e.mu.Unlock()
	e.preparedQuery = query
	e.policyVersion = newVersion

	e.logger.Info("Policies loaded",
		"version", newVersion,
		"files", len(files),
	)

	return nil
}

func (e *PolicyEngine) watchPolicies() {
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		e.logger.Error("Failed to create watcher", "error", err)
		return
	}
	defer watcher.Close()

	if err := watcher.Add(e.policyDir); err != nil {
		e.logger.Error("Failed to watch policy dir", "error", err)
		return
	}

	debounce := time.NewTimer(0)
	<-debounce.C

	for {
		select {
		case event, ok := <-watcher.Events:
			if !ok {
				return
			}
			if strings.HasSuffix(event.Name, ".rego") {
				debounce.Reset(500 * time.Millisecond)
			}
		case <-debounce.C:
			if err := e.loadPolicies(); err != nil {
				e.logger.Error("Failed to reload policies", "error", err)
			}
		case err, ok := <-watcher.Errors:
			if !ok {
				return
			}
			e.logger.Error("Watcher error", "error", err)
		}
	}
}

func (e *PolicyEngine) Evaluate(req *protocol.PolicyEvalRequest) *protocol.PolicyEvalResponse {
	e.mu.RLock()
	query := e.preparedQuery
	version := e.policyVersion
	e.mu.RUnlock()

	resp := &protocol.PolicyEvalResponse{
		RequestID:          req.RequestID,
		Decision:           "allow",
		DenyReasons:        []string{},
		DangerTags:         detectDangerTags(req),
		EffectiveRiskLevel: req.RiskLevel,
		ExecutionMode:      defaultExecutionMode(req),
		AuditTags:          []string{},
		PolicyVersion:      version,
		EvaluatedAtMs:      time.Now().UnixMilli(),
	}

	input := map[string]interface{}{
		"capability":          req.Capability,
		"risk_level":          req.RiskLevel,
		"needs_approval":      req.RiskLevel == "L2",
		"tags":                req.Tags,
		"dry_run":             req.DryRun,
		"parameters":          req.Parameters,
		"target_hosts":        req.TargetHosts,
		"user":                req.User,
		"environment_context": req.EnvironmentContext,
		"policy_hints":        req.PolicyHints,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	rs, err := query.Eval(ctx, rego.EvalInput(input))
	if err != nil {
		resp.Decision = "deny"
		resp.DenyReasons = append(resp.DenyReasons, fmt.Sprintf("策略评估错误: %v", err))
		return resp
	}

	if len(rs) == 0 {
		resp.Decision = "allow"
		return resp
	}

	var result map[string]interface{}
	if len(rs[0].Expressions) > 0 {
		if value, ok := rs[0].Expressions[0].Value.(map[string]interface{}); ok {
			result = value
		}
	}
	if result == nil {
		result = rs[0].Bindings
	}

	if v, ok := result["decision"]; ok {
		if s, ok := v.(string); ok {
			resp.Decision = s
		}
	}

	if v, ok := result["deny_reasons"]; ok {
		if arr, ok := v.([]interface{}); ok {
			for _, r := range arr {
				if s, ok := r.(string); ok {
					resp.DenyReasons = append(resp.DenyReasons, s)
				}
			}
		}
	}

	if v, ok := result["effective_risk_level"]; ok {
		if s, ok := v.(string); ok {
			resp.EffectiveRiskLevel = s
		}
	}

	if v, ok := result["execution_mode"]; ok {
		if s, ok := v.(string); ok {
			resp.ExecutionMode = s
		}
	}

	if v, ok := result["required_dry_run"]; ok {
		if b, ok := v.(bool); ok {
			resp.RequiredDryRun = b
		}
	}

	if v, ok := result["audit_tags"]; ok {
		if arr, ok := v.([]interface{}); ok {
			for _, t := range arr {
				if s, ok := t.(string); ok {
					resp.AuditTags = append(resp.AuditTags, s)
				}
			}
		}
	}

	if v, ok := result["danger_tags"]; ok {
		if arr, ok := v.([]interface{}); ok {
			for _, t := range arr {
				if s, ok := t.(string); ok && !containsString(resp.DangerTags, s) {
					resp.DangerTags = append(resp.DangerTags, s)
				}
			}
		}
	}

	applySafetyFallbacks(resp, req)

	return resp
}

func applySafetyFallbacks(resp *protocol.PolicyEvalResponse, req *protocol.PolicyEvalRequest) {
	if resp.EffectiveRiskLevel == "" {
		resp.EffectiveRiskLevel = req.RiskLevel
	}

	if resp.ExecutionMode == "" {
		resp.ExecutionMode = defaultExecutionMode(req)
	}

	if req.RiskLevel == "L2" && resp.Decision == "allow" {
		resp.Decision = "needs_approval"
		if !containsString(resp.AuditTags, "policy:approval.l2_auto") {
			resp.AuditTags = append(resp.AuditTags, "policy:approval.l2_auto")
		}
	}

	if len(resp.DangerTags) > 0 && !containsString(resp.AuditTags, "policy:danger.manual_gate") {
		resp.AuditTags = append(resp.AuditTags, "policy:danger.manual_gate")
	}
}

func defaultExecutionMode(req *protocol.PolicyEvalRequest) string {
	if req.RiskLevel == "L2" {
		return "sequential"
	}
	for _, tag := range req.Tags {
		lower := strings.ToLower(tag)
		if strings.Contains(lower, "destructive") || strings.Contains(lower, "write") {
			return "sequential"
		}
	}
	return "concurrent"
}

func detectDangerTags(req *protocol.PolicyEvalRequest) []string {
	tags := make([]string, 0)
	for _, tag := range req.Tags {
		lower := strings.ToLower(tag)
		if strings.Contains(lower, "destructive") || strings.Contains(lower, "irreversible") || strings.Contains(lower, "service-impact") || strings.Contains(lower, "filesystem-mutate") || strings.Contains(lower, "write") {
			if !containsString(tags, lower) {
				tags = append(tags, lower)
			}
		}
	}

	argv := extractArgv(req.Parameters)
	joined := strings.ToLower(strings.Join(argv, " "))
	patterns := []struct {
		tag   string
		match string
	}{
		{tag: "destructive-delete", match: "rm -rf"},
		{tag: "destructive-delete", match: "-delete"},
		{tag: "service-impact", match: "systemctl restart"},
		{tag: "package-mutate", match: "apt remove"},
		{tag: "package-mutate", match: "dnf remove"},
		{tag: "package-mutate", match: "yum erase"},
		{tag: "network-mutate", match: "iptables"},
		{tag: "network-mutate", match: "firewall-cmd"},
		{tag: "network-mutate", match: "ufw"},
		{tag: "storage-mutate", match: "mkfs"},
		{tag: "storage-mutate", match: "lvremove"},
	}

	for _, pattern := range patterns {
		if strings.Contains(joined, pattern.match) && !containsString(tags, pattern.tag) {
			tags = append(tags, pattern.tag)
		}
	}

	return tags
}

func extractArgv(parameters map[string]interface{}) []string {
	value, ok := parameters["argv"]
	if !ok {
		return nil
	}
	switch arr := value.(type) {
	case []string:
		return arr
	case []interface{}:
		out := make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

func (e *PolicyEngine) GetVersion() string {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.policyVersion
}

func setupLogger() *slog.Logger {
	logFile, err := os.OpenFile("/tmp/osagent-policy.log", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	return slog.New(slog.NewTextHandler(logFile, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))
}

func main() {
	flag.Parse()

	if *version {
		fmt.Printf("osagent-policy version %s\n", Version)
		os.Exit(0)
	}

	logger := setupLogger()

	cfg := config.DefaultConfig()
	if *policyDir != "" {
		cfg.PolicyDir = *policyDir
	}
	if *socketPath == "" {
		*socketPath = cfg.PolicySocket
	}

	engine, err := NewPolicyEngine(cfg.PolicyDir, logger)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to create policy engine: %v\n", err)
		os.Exit(1)
	}

	go engine.watchPolicies()

	server := protocol.NewUDSServer(*socketPath)

	server.RegisterHandler(protocol.TypePolicyEvalRequest, func(msg *protocol.Message) (*protocol.Message, error) {
		var req protocol.PolicyEvalRequest
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return nil, err
		}

		resp := engine.Evaluate(&req)
		respData, err := json.Marshal(resp)
		if err != nil {
			return nil, err
		}

		return &protocol.Message{
			Type:    protocol.TypePolicyEvalResponse,
			Payload: respData,
		}, nil
	})

	if err := server.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start server: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("osagent-policy started on %s\n", *socketPath)
	fmt.Printf("Policy version: %s\n", engine.GetVersion())
	fmt.Printf("Policy directory: %s\n", cfg.PolicyDir)

	select {}
}
