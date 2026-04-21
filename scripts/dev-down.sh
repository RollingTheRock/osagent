#!/bin/bash

PID_DIR="/tmp/osagent-pids"
LOG_DIR="/tmp/osagent-logs"

echo "=========================================="
echo "osagent Development Environment Stopper"
echo "=========================================="
echo ""

for service in policy exec core; do
    pidfile="$PID_DIR/$service.pid"
    if [ -f "$pidfile" ]; then
        pid=$(cat "$pidfile")
        if kill -0 "$pid" 2>/dev/null; then
            echo "Stopping $service (PID: $pid)..."
            kill "$pid" 2>/dev/null || true
            sleep 1
            if kill -0 "$pid" 2>/dev/null; then
                echo "  Force killing..."
                kill -9 "$pid" 2>/dev/null || true
            fi
            echo "  Stopped."
        else
            echo "$service already stopped."
        fi
        rm -f "$pidfile"
    else
        echo "$service not running."
    fi
done

# Clean up sockets
rm -f /tmp/osagent-*.sock
echo ""
echo "Cleaned up sockets."
echo ""

# Show recent logs
if [ -d "$LOG_DIR" ]; then
    echo "Recent logs:"
    for log in "$LOG_DIR"/*.log; do
        if [ -f "$log" ]; then
            echo ""
            echo "--- $(basename $log) ---"
            tail -5 "$log"
        fi
    done
fi

echo ""
echo "=========================================="
echo "All services stopped."
echo "=========================================="
