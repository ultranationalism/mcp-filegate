# mcp-filegate

An MCP Server providing file-based signal synchronization for [OpenCode](https://opencode.ai) / [oh-my-opencode](https://github.com/openssh/oh-my-opencode) multi-agent workflows.

Background subagents have no native synchronization primitive. This server lets one subagent suspend and wait until another subagent signals completion.

## How it works

Signal files are stored in `/tmp/opencode-signals/` as `{signal_id}.signal`. A waiting agent polls and watches the directory; a sending agent atomically writes the file. The waiting agent reads, deletes, and returns the content (consume semantics).

## Installation

Requires [Bun](https://bun.sh) ≥ 1.0.

```bash
git clone <this-repo> mcp-filegate
cd mcp-filegate
bun install
bun link        # installs `mcp-filegate` command globally (~/.bun/bin/)
```

To verify:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | mcp-filegate
```

## MCP Configuration

Because `bun link` puts the binary on your `PATH`, no absolute path is needed:

```json
{
  "mcpServers": {
    "filegate": {
      "command": "mcp-filegate"
    }
  }
}
```

If you prefer to reference the source directly without installing:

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

## Tools

### `wait_signal`

Blocks until the named signal file appears, then reads, deletes, and returns its content.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `signal_id` | string | — | Unique signal identifier |
| `timeout_ms` | number | 300000 | Max wait time in milliseconds |

Returns the file contents as text, or an error message on timeout.

### `send_signal`

Atomically writes a signal file to notify a waiting subagent.

| Parameter | Type | Description |
|-----------|------|-------------|
| `signal_id` | string | Unique signal identifier |
| `data` | string | Content to deliver (recommend JSON string) |

### `list_signals`

Lists all unconsumed signal files with their creation timestamps. Useful for debugging stuck workflows.

### `cancel_signal`

Deletes an unconsumed signal file.

| Parameter | Type | Description |
|-----------|------|-------------|
| `signal_id` | string | Signal to cancel |

## Usage Pattern

**Agent A** (producer) finishes its work and notifies Agent B:

```
send_signal({ signal_id: "build-complete", data: JSON.stringify({ status: "ok", artifact: "dist/app.js" }) })
```

**Agent B** (consumer) suspends until the signal arrives:

```
wait_signal({ signal_id: "build-complete", timeout_ms: 120000 })
```

## Implementation Notes

- `wait_signal` uses `fs.watch` for low-latency notification plus a 2-second polling fallback to handle `fs.watch` event loss on some Linux filesystems.
- `send_signal` writes to a `.tmp` file first, then renames atomically, so a watcher never reads a partially written file.
