# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
bun install          # install dependencies
bun src/index.ts     # run the MCP server (stdio transport)
bun --watch src/index.ts  # run with hot reload
bun --check src/index.ts  # typecheck without running
```

## Architecture

This is a single-file MCP server (`src/index.ts`) that provides file-based signal synchronization for OpenCode/oh-my-opencode multi-agent workflows.

**Transport:** MCP stdio — the process communicates exclusively via stdin/stdout JSON-RPC. There is no HTTP server.

**Signal directory:** `/tmp/opencode-signals/` — signal files are named `{signal_id}.signal` with UTF-8 string content (typically JSON).

### Tools

| Tool | Purpose |
|------|---------|
| `wait_signal` | Block until `{signal_id}.signal` appears; read, delete, return content |
| `send_signal` | Atomically write a signal file (tmp → rename to avoid partial reads) |
| `list_signals` | List all unconsumed `.signal` files with creation timestamps |
| `cancel_signal` | Delete a signal file without consuming it |

### `wait_signal` implementation pattern

Uses two concurrent mechanisms to avoid missed events:
1. **`fs.watch`** on the signals directory — fires on file creation
2. **Polling fallback** — `setInterval` every 2 seconds to handle `fs.watch` event loss

Both share a single `settle()` function that is idempotent (guarded by a `settled` flag), cleans up both the watcher and poll timer, and resolves the Promise. On timeout, returns `isError: true` content instead of throwing.

### Atomic write in `send_signal`

```
writeFileSync(signal_id + ".signal.tmp", data)
renameSync(signal_id + ".signal.tmp", signal_id + ".signal")
```

The rename is atomic on Linux (same filesystem, both in `/tmp/opencode-signals/`), so a watcher can never observe a partial write.

## MCP Configuration

To register this server in an MCP client (e.g., OpenCode):

```json
{
  "mcpServers": {
    "filegate": {
      "command": "bun",
      "args": ["/path/to/mcp-filegate/src/index.ts"]
    }
  }
}
```
