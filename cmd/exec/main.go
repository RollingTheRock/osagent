package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kevinburke/ssh_config"
	"github.com/osagent/osagent/internal/config"
	"github.com/osagent/osagent/internal/protocol"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"
)

var (
	socketPath = flag.String("socket", "", "Path to Unix domain socket")
	version    = flag.Bool("version", false, "Print version and exit")
)

var Version = "dev"

const (
	connectionIdleTimeout = 15 * time.Minute
	maxConcurrentHosts    = 10
	workerChannelBuffer   = 4
	sshHandshakeTimeout   = 10 * time.Second
	keepAliveInterval     = 30 * time.Second
	connectionCooldown    = 30 * time.Second
	guiRPCDialTimeout     = 2 * time.Second
	defaultGUIRPCAttempts = 3
)

type Executor struct {
	mu               sync.Mutex
	conns            map[string]*ManagedConn
	sshCfg           *ssh_config.Config
	logger           *slog.Logger
	homeDir          string
	configDir        string
	guiSocket        string
	useGUI           bool
	allowSSHFallback bool
	guiRPCAttempts   int
}

type ManagedConn struct {
	alias      string
	client     *ssh.Client
	envProfile *protocol.EnvironmentProfile
	lastUsedAt time.Time
	workerCh   chan *ExecTask
	state      string
	deadUntil  time.Time
	mu         sync.Mutex
}

type ExecTask struct {
	command  protocol.HostCommand
	dryRun   bool
	resultCh chan protocol.HostResult
}

type guiRPCRequest struct {
	ID     int64                  `json:"id"`
	Method string                 `json:"method"`
	Params map[string]interface{} `json:"params"`
}

type guiRPCResponse struct {
	ID     int64           `json:"id"`
	Result *guiExecResult  `json:"result,omitempty"`
	Error  *guiRPCErrorObj `json:"error,omitempty"`
}

type guiRPCErrorObj struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type guiExecResult struct {
	Host       string `json:"host"`
	Status     string `json:"status"`
	ExitCode   int32  `json:"exit_code"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	DurationMs int64  `json:"duration_ms"`
	Summary    string `json:"summary"`
}

func NewExecutor(logger *slog.Logger) (*Executor, error) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return nil, fmt.Errorf("get home dir: %w", err)
	}

	configDir := filepath.Join(homeDir, ".config", "osagent")
	guiSocket := os.Getenv("OSAGENT_GUI_SOCKET")
	if guiSocket == "" {
		guiSocket = filepath.Join(homeDir, ".osagent", "oxt.sock")
	}
	disableGUIPool := strings.EqualFold(os.Getenv("OSAGENT_DISABLE_GUI_POOL"), "1") ||
		strings.EqualFold(os.Getenv("OSAGENT_DISABLE_GUI_POOL"), "true")
	allowSSHFallback := strings.EqualFold(os.Getenv("OSAGENT_ALLOW_SSH_FALLBACK"), "1") ||
		strings.EqualFold(os.Getenv("OSAGENT_ALLOW_SSH_FALLBACK"), "true")
	guiRPCAttempts := parsePositiveIntEnv("OSAGENT_GUI_RPC_ATTEMPTS", defaultGUIRPCAttempts)

	sshCfg, err := loadSSHConfig(homeDir)
	if err != nil {
		logger.Warn("Failed to load SSH config", "error", err)
		sshCfg, _ = ssh_config.Decode(strings.NewReader(""))
	}

	return &Executor{
		conns:            make(map[string]*ManagedConn),
		sshCfg:           sshCfg,
		logger:           logger,
		homeDir:          homeDir,
		configDir:        configDir,
		guiSocket:        guiSocket,
		useGUI:           !disableGUIPool,
		allowSSHFallback: allowSSHFallback,
		guiRPCAttempts:   guiRPCAttempts,
	}, nil
}

func parsePositiveIntEnv(key string, defaultValue int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return defaultValue
	}
	value := 0
	for _, r := range raw {
		if r < '0' || r > '9' {
			return defaultValue
		}
		value = value*10 + int(r-'0')
	}
	if value <= 0 {
		return defaultValue
	}
	return value
}

func loadSSHConfig(homeDir string) (*ssh_config.Config, error) {
	configPath := filepath.Join(homeDir, ".ssh", "config")
	f, err := os.Open(configPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	return ssh_config.Decode(f)
}

func (e *Executor) getHostKeyCallback() ssh.HostKeyCallback {
	knownHostsPath := filepath.Join(e.configDir, "known_hosts")

	info, err := os.Stat(knownHostsPath)
	if err != nil || info.Size() == 0 {
		e.logger.Warn("No known_hosts found, using insecure mode", "path", knownHostsPath)
		return ssh.InsecureIgnoreHostKey()
	}

	callback, err := knownhosts.New(knownHostsPath)
	if err != nil {
		e.logger.Warn("Failed to load known_hosts, using insecure mode", "error", err)
		return ssh.InsecureIgnoreHostKey()
	}

	return callback
}

func (e *Executor) getOrCreateConn(alias string) (*ManagedConn, error) {
	e.mu.Lock()
	defer e.mu.Unlock()

	if conn, ok := e.conns[alias]; ok {
		conn.mu.Lock()
		state := conn.state
		deadUntil := conn.deadUntil
		conn.mu.Unlock()

		if state == "dead" && time.Now().Before(deadUntil) {
			return nil, fmt.Errorf("connection in cooldown until %v", deadUntil)
		}

		if state == "dead" {
			conn.mu.Lock()
			conn.state = "connecting"
			conn.mu.Unlock()
			if err := e.reconnect(conn); err != nil {
				conn.mu.Lock()
				conn.state = "dead"
				conn.deadUntil = time.Now().Add(connectionCooldown)
				conn.mu.Unlock()
				return nil, err
			}
		}

		conn.lastUsedAt = time.Now()
		return conn, nil
	}

	conn := &ManagedConn{
		alias:      alias,
		workerCh:   make(chan *ExecTask, workerChannelBuffer),
		state:      "connecting",
		lastUsedAt: time.Now(),
	}
	e.conns[alias] = conn

	if alias == "localhost" {
		conn.state = "ready"
		conn.envProfile = e.probeLocalhost()
		go conn.runLocalWorker(e.logger)
		return conn, nil
	}

	if err := e.connectSSH(conn); err != nil {
		conn.state = "dead"
		conn.deadUntil = time.Now().Add(connectionCooldown)
		return nil, err
	}

	conn.state = "ready"
	go conn.runSSHWorker(e.logger)
	return conn, nil
}

func (e *Executor) connectSSH(conn *ManagedConn) error {
	host := conn.alias

	hostname, _ := e.sshCfg.Get(host, "HostName")
	if hostname == "" {
		hostname = host
	}

	user, _ := e.sshCfg.Get(host, "User")
	if user == "" {
		user = os.Getenv("USER")
		if user == "" {
			user = "root"
		}
	}

	port, _ := e.sshCfg.Get(host, "Port")
	if port == "" {
		port = "22"
	}

	identityFile, _ := e.sshCfg.Get(host, "IdentityFile")
	if identityFile == "" {
		identityFile = filepath.Join(e.homeDir, ".ssh", "id_rsa")
	}

	var authMethods []ssh.AuthMethod

	if _, err := os.Stat(identityFile); err == nil {
		key, err := os.ReadFile(identityFile)
		if err != nil {
			return fmt.Errorf("read key: %w", err)
		}

		signer, err := ssh.ParsePrivateKey(key)
		if err != nil {
			return fmt.Errorf("parse key: %w", err)
		}

		authMethods = append(authMethods, ssh.PublicKeys(signer))
	}

	if sshAuthSock := os.Getenv("SSH_AUTH_SOCK"); sshAuthSock != "" {
		if agentConn, err := net.Dial("unix", sshAuthSock); err == nil {
			defer agentConn.Close()
			e.logger.Info("ssh-agent available", "sock", sshAuthSock)
			agentClient := agent.NewClient(agentConn)
			authMethods = append(authMethods, ssh.PublicKeysCallback(agentClient.Signers))
		}
	}

	if len(authMethods) == 0 {
		return fmt.Errorf("no SSH auth methods available for host %s", host)
	}

	sshConfig := &ssh.ClientConfig{
		User:            user,
		Auth:            authMethods,
		HostKeyCallback: e.getHostKeyCallback(),
		Timeout:         sshHandshakeTimeout,
	}

	addr := fmt.Sprintf("%s:%s", hostname, port)
	client, err := ssh.Dial("tcp", addr, sshConfig)
	if err != nil {
		return fmt.Errorf("ssh dial %s: %w", addr, err)
	}

	conn.client = client
	conn.envProfile = e.probeRemoteHost(client)

	go e.keepAlive(conn)

	return nil
}

func (e *Executor) reconnect(conn *ManagedConn) error {
	if conn.client != nil {
		conn.client.Close()
		conn.client = nil
	}
	return e.connectSSH(conn)
}

func (e *Executor) keepAlive(conn *ManagedConn) {
	ticker := time.NewTicker(keepAliveInterval)
	defer ticker.Stop()

	failures := 0
	for range ticker.C {
		conn.mu.Lock()
		client := conn.client
		state := conn.state
		conn.mu.Unlock()

		if state != "ready" || client == nil {
			return
		}

		_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
		if err != nil {
			failures++
			e.logger.Warn("Keepalive failed", "host", conn.alias, "failures", failures)
			if failures >= 2 {
				conn.mu.Lock()
				conn.state = "dead"
				conn.mu.Unlock()
				return
			}
		} else {
			failures = 0
		}
	}
}

func (e *Executor) probeLocalhost() *protocol.EnvironmentProfile {
	return e.runProbe(nil)
}

func (e *Executor) probeRemoteHost(client *ssh.Client) *protocol.EnvironmentProfile {
	return e.runProbe(client)
}

func (e *Executor) runProbe(client *ssh.Client) *protocol.EnvironmentProfile {
	script := `cat /etc/os-release 2>/dev/null | head -20
echo '---OSAGENT-DIVIDER---'
uname -srm
echo '---OSAGENT-DIVIDER---'
for c in systemctl ss netstat dnf apt-get apk pacman zypper yum sudo su useradd adduser deluser userdel journalctl service; do
  if command -v "$c" >/dev/null 2>&1; then echo "$c=ok"; else echo "$c=missing"; fi
done`

	var output string
	if client == nil {
		cmd := exec.Command("sh", "-c", script)
		out, _ := cmd.CombinedOutput()
		output = string(out)
	} else {
		session, err := client.NewSession()
		if err != nil {
			return &protocol.EnvironmentProfile{ProbeError: err.Error()}
		}
		defer session.Close()

		out, err := session.Output(script)
		if err != nil {
			return &protocol.EnvironmentProfile{ProbeError: err.Error()}
		}
		output = string(out)
	}

	return parseEnvironmentProfile(output)
}

func parseEnvironmentProfile(output string) *protocol.EnvironmentProfile {
	profile := &protocol.EnvironmentProfile{
		Binaries: make(map[string]bool),
		ProbedAt: time.Now().Unix(),
	}

	parts := strings.Split(output, "---OSAGENT-DIVIDER---")
	if len(parts) >= 1 {
		lines := strings.Split(parts[0], "\n")
		for _, line := range lines {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "ID=") {
				profile.OSReleaseID = strings.Trim(strings.TrimPrefix(line, "ID="), `"`)
			}
			if strings.HasPrefix(line, "ID_LIKE=") {
				like := strings.Trim(strings.TrimPrefix(line, "ID_LIKE="), `"`)
				profile.OSReleaseIDLike = strings.Fields(like)
			}
			if strings.HasPrefix(line, "VERSION_ID=") {
				profile.OSReleaseVersion = strings.Trim(strings.TrimPrefix(line, "VERSION_ID="), `"`)
			}
		}
	}

	if len(parts) >= 2 {
		fields := strings.Fields(strings.TrimSpace(parts[1]))
		if len(fields) >= 3 {
			profile.UnameKernel = fields[0]
			profile.UnameArch = fields[2]
		}
	}

	if len(parts) >= 3 {
		lines := strings.Split(parts[2], "\n")
		for _, line := range lines {
			line = strings.TrimSpace(line)
			if strings.HasSuffix(line, "=ok") {
				cmd := strings.TrimSuffix(line, "=ok")
				profile.Binaries[cmd] = true
			}
		}
	}

	return profile
}

func (c *ManagedConn) runLocalWorker(logger *slog.Logger) {
	for task := range c.workerCh {
		result := c.executeLocal(task)
		c.lastUsedAt = time.Now()
		task.resultCh <- result
	}
}

func (c *ManagedConn) runSSHWorker(logger *slog.Logger) {
	for task := range c.workerCh {
		result := c.executeSSH(task)
		c.lastUsedAt = time.Now()
		task.resultCh <- result
	}
}

func (c *ManagedConn) executeLocal(task *ExecTask) protocol.HostResult {
	result := protocol.HostResult{
		Host:   c.alias,
		Status: "ok",
	}

	if task.dryRun {
		result.Summary = fmt.Sprintf("[dry-run] would execute: %v", task.command.Argv)
		return result
	}

	if len(task.command.Argv) == 0 {
		result.Status = "command_not_found"
		result.Stderr = "Empty command"
		return result
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(task.command.TimeoutMs)*time.Millisecond)
	defer cancel()

	cmd := exec.CommandContext(ctx, task.command.Argv[0], task.command.Argv[1:]...)
	if task.command.WorkingDir != "" {
		cmd.Dir = task.command.WorkingDir
	}

	for k, v := range task.command.Env {
		cmd.Env = append(cmd.Env, fmt.Sprintf("%s=%s", k, v))
	}

	start := time.Now()
	output, err := cmd.CombinedOutput()
	duration := time.Since(start)

	result.DurationMs = duration.Milliseconds()
	result.Stdout = string(output)

	if ctx.Err() == context.DeadlineExceeded {
		result.Status = "timeout"
		result.ExitCode = -1
	} else if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			result.ExitCode = int32(exitErr.ExitCode())
			if result.ExitCode == 127 {
				result.Status = "command_not_found"
			} else {
				result.Status = "non_zero_exit"
			}
		} else {
			result.Status = "connect_failed"
			result.Stderr = err.Error()
		}
	} else {
		result.ExitCode = 0
	}

	if result.Status == "ok" {
		result.Summary = fmt.Sprintf("completed in %dms", result.DurationMs)
	} else {
		result.Summary = fmt.Sprintf("failed: %s", result.Status)
	}

	return result
}

func (c *ManagedConn) executeSSH(task *ExecTask) protocol.HostResult {
	result := protocol.HostResult{
		Host:   c.alias,
		Status: "ok",
	}

	if c.client == nil {
		result.Status = "connect_failed"
		result.Stderr = "SSH client not connected"
		return result
	}

	if task.dryRun {
		result.Summary = fmt.Sprintf("[dry-run] would execute: %v", task.command.Argv)
		return result
	}

	session, err := c.client.NewSession()
	if err != nil {
		result.Status = "connect_failed"
		result.Stderr = err.Error()
		return result
	}
	defer session.Close()

	cmd := strings.Join(task.command.Argv, " ")
	start := time.Now()
	output, err := session.Output(cmd)
	duration := time.Since(start)

	result.DurationMs = duration.Milliseconds()
	result.Stdout = string(output)

	if err != nil {
		if exitErr, ok := err.(*ssh.ExitError); ok {
			result.ExitCode = int32(exitErr.ExitStatus())
			if result.ExitCode == 127 {
				result.Status = "command_not_found"
			} else {
				result.Status = "non_zero_exit"
			}
		} else {
			result.Status = "connect_failed"
			result.Stderr = err.Error()
		}
	} else {
		result.ExitCode = 0
	}

	if result.Status == "ok" {
		result.Summary = fmt.Sprintf("completed in %dms", result.DurationMs)
	} else {
		result.Summary = fmt.Sprintf("failed: %s", result.Status)
	}

	return result
}

func (e *Executor) shouldTryGUIPool(host string) bool {
	return e.useGUI && host != "" && host != "localhost"
}

func (e *Executor) executeViaGUIPool(
	cmd protocol.HostCommand,
	dryRun bool,
) (protocol.HostResult, bool, string) {
	if !e.shouldTryGUIPool(cmd.Host) {
		return protocol.HostResult{}, false, ""
	}

	timeoutMs := cmd.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 30000
	}

	req := guiRPCRequest{
		ID:     time.Now().UnixNano(),
		Method: "run_remote_exec",
		Params: map[string]interface{}{
			"host":        cmd.Host,
			"argv":        cmd.Argv,
			"sudo":        cmd.Sudo,
			"timeout_ms":  timeoutMs,
			"working_dir": cmd.WorkingDir,
			"env":         cmd.Env,
			"dry_run":     dryRun,
		},
	}

	attempts := e.guiRPCAttempts
	if attempts <= 0 {
		attempts = defaultGUIRPCAttempts
	}

	var (
		resp    *guiRPCResponse
		err     error
		lastErr error
	)
	for attempt := 1; attempt <= attempts; attempt++ {
		resp, err = e.callGUIRPC(req, timeoutMs)
		if err == nil {
			break
		}
		lastErr = err
		e.logger.Warn(
			"GUI pool RPC attempt failed",
			"host",
			cmd.Host,
			"attempt",
			attempt,
			"max_attempts",
			attempts,
			"error",
			err,
		)
		if attempt < attempts {
			time.Sleep(time.Duration(attempt) * 150 * time.Millisecond)
		}
	}
	if err != nil {
		return protocol.HostResult{}, false, fmt.Sprintf(
			"gui-pool unavailable after %d attempt(s): %v",
			attempts,
			lastErr,
		)
	}

	if resp.Error != nil {
		if resp.Error.Code == -32601 || resp.Error.Code == 1001 {
			return protocol.HostResult{}, false, fmt.Sprintf(
				"gui-pool unavailable (code=%d): %s",
				resp.Error.Code,
				resp.Error.Message,
			)
		}
		return protocol.HostResult{
			Host:    cmd.Host,
			Status:  "connect_failed",
			Stderr:  resp.Error.Message,
			Summary: fmt.Sprintf("gui-pool rpc error: %s", resp.Error.Message),
		}, true, ""
	}

	if resp.Result == nil {
		return protocol.HostResult{
			Host:    cmd.Host,
			Status:  "connect_failed",
			Stderr:  "empty GUI RPC result",
			Summary: "failed: connect_failed",
		}, true, ""
	}

	result := protocol.HostResult{
		Host:       resp.Result.Host,
		Status:     resp.Result.Status,
		ExitCode:   resp.Result.ExitCode,
		Stdout:     resp.Result.Stdout,
		Stderr:     resp.Result.Stderr,
		DurationMs: resp.Result.DurationMs,
		Summary:    resp.Result.Summary,
	}
	if result.Host == "" {
		result.Host = cmd.Host
	}
	if result.Status == "" {
		result.Status = "connect_failed"
	}
	if result.Summary == "" {
		if result.Status == "ok" {
			result.Summary = fmt.Sprintf("completed in %dms", result.DurationMs)
		} else {
			result.Summary = fmt.Sprintf("failed: %s", result.Status)
		}
	}

	return result, true, ""
}

func (e *Executor) callGUIRPC(
	req guiRPCRequest,
	timeoutMs int32,
) (*guiRPCResponse, error) {
	conn, err := net.DialTimeout("unix", e.guiSocket, guiRPCDialTimeout)
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	deadline := time.Now().Add(time.Duration(timeoutMs)*time.Millisecond + 2*time.Second)
	_ = conn.SetDeadline(deadline)

	payload, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	if _, err := conn.Write(append(payload, '\n')); err != nil {
		return nil, err
	}

	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		return nil, err
	}

	var resp guiRPCResponse
	if err := json.Unmarshal(line, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (e *Executor) executeCommand(cmd protocol.HostCommand, dryRun bool) protocol.HostResult {
	if e.shouldTryGUIPool(cmd.Host) {
		guiResult, handled, unavailableReason := e.executeViaGUIPool(cmd, dryRun)
		if handled {
			return guiResult
		}
		if !e.allowSSHFallback {
			reason := unavailableReason
			if strings.TrimSpace(reason) == "" {
				reason = "GUI pool is required but unavailable"
			}
			return protocol.HostResult{
				Host:    cmd.Host,
				Status:  "connect_failed",
				Stderr:  reason,
				Summary: fmt.Sprintf("connect failed: %s", reason),
			}
		}
		e.logger.Warn(
			"GUI pool unavailable; falling back to direct SSH",
			"host",
			cmd.Host,
			"reason",
			unavailableReason,
		)
	}

	conn, err := e.getOrCreateConn(cmd.Host)
	if err != nil {
		return protocol.HostResult{
			Host:    cmd.Host,
			Status:  "connect_failed",
			Stderr:  err.Error(),
			Summary: fmt.Sprintf("connect failed: %v", err),
		}
	}

	task := &ExecTask{
		command:  cmd,
		dryRun:   dryRun,
		resultCh: make(chan protocol.HostResult, 1),
	}

	conn.workerCh <- task
	return <-task.resultCh
}

func (e *Executor) Execute(req *protocol.ExecRequest) *protocol.ExecResponse {
	resp := &protocol.ExecResponse{
		RequestID: req.RequestID,
		Results:   make([]protocol.HostResult, 0, len(req.Commands)),
	}

	if len(req.Commands) > maxConcurrentHosts {
		resp.Results = append(resp.Results, protocol.HostResult{
			Host:    "",
			Status:  "connect_failed",
			Stderr:  fmt.Sprintf("Too many hosts: %d > %d", len(req.Commands), maxConcurrentHosts),
			Summary: "too_many_hosts",
		})
		return resp
	}

	startTime := time.Now()

	if req.ExecutionMode == "sequential" {
		for _, cmd := range req.Commands {
			result := e.executeCommand(cmd, req.DryRun)
			resp.Results = append(resp.Results, result)
		}
	} else {
		var wg sync.WaitGroup
		resultCh := make(chan protocol.HostResult, len(req.Commands))

		for _, cmd := range req.Commands {
			wg.Add(1)
			go func(cmd protocol.HostCommand) {
				defer wg.Done()
				resultCh <- e.executeCommand(cmd, req.DryRun)
			}(cmd)
		}

		wg.Wait()
		close(resultCh)

		for result := range resultCh {
			resp.Results = append(resp.Results, result)
		}
	}

	resp.TotalDurationMs = time.Since(startTime).Milliseconds()
	return resp
}

func (e *Executor) cleanupIdleConnections() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()

	for range ticker.C {
		e.mu.Lock()
		for alias, conn := range e.conns {
			if time.Since(conn.lastUsedAt) > connectionIdleTimeout {
				close(conn.workerCh)
				if conn.client != nil {
					conn.client.Close()
				}
				delete(e.conns, alias)
				e.logger.Info("Closed idle connection", "host", alias)
			}
		}
		e.mu.Unlock()
	}
}

func setupLogger() *slog.Logger {
	logFile, err := os.OpenFile("/tmp/osagent-exec.log", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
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
		fmt.Printf("osagent-exec version %s\n", Version)
		os.Exit(0)
	}

	logger := setupLogger()
	executor, err := NewExecutor(logger)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to create executor: %v\n", err)
		os.Exit(1)
	}

	go executor.cleanupIdleConnections()

	cfg := config.DefaultConfig()
	if *socketPath == "" {
		*socketPath = cfg.ExecSocket
	}

	server := protocol.NewUDSServer(*socketPath)

	server.RegisterHandler(protocol.TypeExecRequest, func(msg *protocol.Message) (*protocol.Message, error) {
		var req protocol.ExecRequest
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return nil, err
		}

		resp := executor.Execute(&req)
		respData, err := json.Marshal(resp)
		if err != nil {
			return nil, err
		}

		return &protocol.Message{
			Type:    protocol.TypeExecResponse,
			Payload: respData,
		}, nil
	})

	if err := server.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start server: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("osagent-exec started on %s\n", *socketPath)

	select {}
}
