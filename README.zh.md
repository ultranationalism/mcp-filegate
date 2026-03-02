# mcp-filegate

为 [OpenCode](https://opencode.ai) / [oh-my-opencode](https://github.com/openssh/oh-my-opencode) 多 Agent 工作流提供基于文件的信号同步机制的 MCP Server。

Background subagent 之间没有原生的同步原语。本服务让一个 subagent 能够挂起等待，直到另一个 subagent 发出完成信号后再继续执行。

## 工作原理

信号文件存储在 `/tmp/opencode-signals/` 目录下，文件名格式为 `{signal_id}.signal`。等待方监听并轮询该目录；发送方原子写入文件。等待方读取文件内容后立即删除（消费语义），并将内容返回给调用者。

## 安装

需要 [Bun](https://bun.sh) ≥ 1.0。

```bash
git clone <this-repo> mcp-filegate
cd mcp-filegate
bun install
bun link        # 将 `mcp-filegate` 命令安装到用户级别 (~/.bun/bin/)
```

验证是否安装成功：

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | mcp-filegate
```

## MCP 配置

`bun link` 会将可执行文件加入 `PATH`，因此配置中无需写绝对路径：

```json
{
  "mcpServers": {
    "filegate": {
      "command": "mcp-filegate"
    }
  }
}
```

如果不想全局安装，也可以直接引用源文件：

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

## 工具说明

### `wait_signal`

阻塞等待指定信号文件出现，出现后读取内容、删除文件并返回内容。

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `signal_id` | string | — | 信号唯一标识符 |
| `timeout_ms` | number | 300000 | 最长等待时间（毫秒） |

成功时返回文件内容，超时时返回错误信息。

### `send_signal`

原子写入信号文件，通知正在等待的 subagent。

| 参数 | 类型 | 说明 |
|------|------|------|
| `signal_id` | string | 信号唯一标识符 |
| `data` | string | 要传递的内容（建议使用 JSON 字符串） |

### `list_signals`

列出当前所有未消费的信号文件及其创建时间，用于调试卡住的工作流。

### `cancel_signal`

删除一个未消费的信号文件。

| 参数 | 类型 | 说明 |
|------|------|------|
| `signal_id` | string | 要取消的信号标识符 |

## 使用示例

**Agent A**（生产者）完成工作后通知 Agent B：

```
send_signal({ signal_id: "build-complete", data: JSON.stringify({ status: "ok", artifact: "dist/app.js" }) })
```

**Agent B**（消费者）挂起等待信号到来：

```
wait_signal({ signal_id: "build-complete", timeout_ms: 120000 })
```

## 实现细节

- `wait_signal` 使用 `fs.watch` 实现低延迟通知，同时每 2 秒轮询一次作为 fallback，以应对部分 Linux 文件系统上 `fs.watch` 事件丢失的问题。
- `send_signal` 先写入 `.tmp` 临时文件，再原子 rename 为目标文件，确保 watcher 不会读到写了一半的内容。
