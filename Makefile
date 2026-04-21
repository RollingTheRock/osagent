# osagent Makefile
# Multi-binary Go project with Python service

.PHONY: build build-all install install-dev test test-v clean fmt lint proto dev-up dev-down

# Default target
all: build

# Binary names
BINARIES := tui exec policy
PYTHON_SERVICE := core

# Build directories
BIN_DIR := bin
GEN_DIR := gen

# Version from git
VERSION := $(shell git describe --tags --always --dirty 2>/dev/null || echo "dev")
LDFLAGS := -X main.Version=$(VERSION)

# Build all Go binaries
build:
	@mkdir -p $(BIN_DIR)
	@for binary in $(BINARIES); do \
		echo "Building osagent-$$binary..."; \
		go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/osagent-$$binary ./cmd/$$binary; \
	done
	@echo "Build complete. Binaries in $(BIN_DIR)/"

# Build specific binary (usage: make build-binary BINARY=tui)
build-binary:
	@mkdir -p $(BIN_DIR)
	go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/osagent-$(BINARY) ./cmd/$(BINARY)

# Cross-compilation
build-all:
	@mkdir -p $(BIN_DIR)
	GOOS=linux GOARCH=amd64 go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/osagent-tui-linux-amd64 ./cmd/tui
	GOOS=linux GOARCH=amd64 go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/osagent-exec-linux-amd64 ./cmd/exec
	GOOS=linux GOARCH=amd64 go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/osagent-policy-linux-amd64 ./cmd/policy

# Install to GOBIN
install:
	@for binary in $(BINARIES); do \
		go install -ldflags "$(LDFLAGS)" ./cmd/$$binary; \
	done

# Install with version info
install-dev:
	@echo "Installing osagent with Version=$(VERSION)"
	@for binary in $(BINARIES); do \
		go install -ldflags "$(LDFLAGS)" ./cmd/$$binary; \
	done

# Run tests
test:
	go test ./...

# Run tests with verbose output
test-v:
	go test -v ./...

# Clean build artifacts
clean:
	rm -rf $(BIN_DIR)/ $(GEN_DIR)/
	go clean

# Format code
fmt:
	go fmt ./...

# Run linter
lint:
	golangci-lint run ./...

# Generate protobuf code
proto:
	@echo "Generating protobuf code..."
	@mkdir -p $(GEN_DIR)/go $(GEN_DIR)/python
	@if command -v buf >/dev/null 2>&1; then \
		buf generate proto; \
	else \
		echo "Warning: buf not installed, skipping protobuf generation"; \
	fi

# Development: start all services
# Usage: make dev-up
# This starts all 4 processes in the background with proper logging
dev-up: build
	@echo "Starting osagent development environment..."
	@mkdir -p .dev/logs .dev/run
	@echo "Starting osagent-policy..."
	@./$(BIN_DIR)/osagent-policy --socket .dev/run/policy.sock > .dev/logs/policy.log 2>&1 &
	@echo $$! > .dev/run/policy.pid
	@sleep 1
	@echo "Starting osagent-exec..."
	@./$(BIN_DIR)/osagent-exec --socket .dev/run/exec.sock > .dev/logs/exec.log 2>&1 &
	@echo $$! > .dev/run/exec.pid
	@sleep 1
	@echo "Starting osagent-core (Python)..."
	@cd services/core && pip install -q -e . 2>/dev/null || true
	@cd services/core && python -m osagent.core --config ../../.dev/core.yaml > ../../.dev/logs/core.log 2>&1 &
	@echo $$! > .dev/run/core.pid
	@sleep 2
	@echo "Starting osagent-tui..."
	@./$(BIN_DIR)/osagent-tui --core-socket .dev/run/core.sock

# Development: stop all services
dev-down:
	@echo "Stopping osagent development environment..."
	@for pidfile in .dev/run/*.pid; do \
		if [ -f "$$pidfile" ]; then \
			pid=$$(cat "$$pidfile"); \
			kill $$pid 2>/dev/null || true; \
			rm -f "$$pidfile"; \
		fi \
	done
	@rm -f .dev/run/*.sock
	@echo "All services stopped"

# Development: view logs
dev-logs:
	@tail -f .dev/logs/*.log

# Show version
version:
	@echo $(VERSION)

# Check development environment
dev-check:
	@echo "Checking development environment..."
	@echo "Go version: $$(go version)"
	@echo "Python version: $$(python --version 2>&1)"
	@echo "Protobuf tools:"
	@which buf 2>/dev/null && echo "  - buf: $$(buf --version)" || echo "  - buf: not installed (optional)"
	@which protoc 2>/dev/null && echo "  - protoc: $$(protoc --version)" || echo "  - protoc: not installed (optional)"
	@echo "Linting tools:"
	@which golangci-lint 2>/dev/null && echo "  - golangci-lint: installed" || echo "  - golangci-lint: not installed (optional)"

# Help
help:
	@echo "osagent Makefile targets:"
	@echo ""
	@echo "  Build targets:"
	@echo "    make build         - Build all Go binaries"
	@echo "    make build-binary  - Build specific binary (BINARY=tui|exec|policy)"
	@echo "    make build-all     - Cross-compile for Linux AMD64"
	@echo "    make install       - Install to GOBIN"
	@echo ""
	@echo "  Development targets:"
	@echo "    make dev-up        - Start all services for development"
	@echo "    make dev-down      - Stop all services"
	@echo "    make dev-logs      - View combined logs"
	@echo "    make dev-check     - Check development environment"
	@echo ""
	@echo "  Code quality targets:"
	@echo "    make test          - Run Go tests"
	@echo "    make fmt           - Format Go code"
	@echo "    make lint          - Run linter"
	@echo "    make proto         - Generate protobuf code"
	@echo ""
	@echo "  Utility targets:"
	@echo "    make clean         - Clean build artifacts"
	@echo "    make version       - Show current version"
	@echo "    make help          - Show this help"
