#!/usr/bin/env bun
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import fs from "fs";
import path from "path";

const SIGNALS_DIR = "/tmp/opencode-signals";

function signalPath(signal_id: string): string {
  return path.join(SIGNALS_DIR, `${signal_id}.signal`);
}

function tmpPath(signal_id: string): string {
  return path.join(SIGNALS_DIR, `${signal_id}.signal.tmp`);
}

function ensureSignalsDir(): void {
  fs.mkdirSync(SIGNALS_DIR, { recursive: true });
}

// ─── Tool schemas ────────────────────────────────────────────────────────────

const WaitSignalSchema = z.object({
  signal_id: z.string().describe("Unique signal identifier"),
  timeout_ms: z
    .number()
    .optional()
    .default(300000)
    .describe("Max wait time in milliseconds (default: 300000)"),
});

const SendSignalSchema = z.object({
  signal_id: z.string().describe("Unique signal identifier"),
  data: z.string().describe("Content to deliver (recommend JSON string)"),
});

const CancelSignalSchema = z.object({
  signal_id: z.string().describe("Signal identifier to cancel/delete"),
});

// ─── Server ──────────────────────────────────────────────────────────────────

const server = new Server(
  { name: "mcp-filegate", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "wait_signal",
      description:
        "Wait for a signal file to appear, then read and consume (delete) it. " +
        "Uses fs.watch + polling fallback. Returns the file contents on success.",
      inputSchema: {
        type: "object",
        properties: {
          signal_id: { type: "string", description: "Unique signal identifier" },
          timeout_ms: {
            type: "number",
            description: "Max wait time in ms (default: 300000)",
          },
        },
        required: ["signal_id"],
      },
    },
    {
      name: "send_signal",
      description:
        "Atomically write a signal file to notify a waiting subagent. " +
        "Uses a tmp-file + rename to avoid partial reads.",
      inputSchema: {
        type: "object",
        properties: {
          signal_id: { type: "string", description: "Unique signal identifier" },
          data: {
            type: "string",
            description: "Content to deliver (recommend JSON string)",
          },
        },
        required: ["signal_id", "data"],
      },
    },
    {
      name: "list_signals",
      description:
        "List all unconsumed signal files in the signals directory (for debugging).",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "cancel_signal",
      description: "Delete an unconsumed signal file to cancel a pending wait.",
      inputSchema: {
        type: "object",
        properties: {
          signal_id: { type: "string", description: "Signal identifier to cancel" },
        },
        required: ["signal_id"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === "wait_signal") {
    const { signal_id, timeout_ms } = WaitSignalSchema.parse(args);
    ensureSignalsDir();

    const target = signalPath(signal_id);

    // ── Fast path: file already exists ──────────────────────────────────────
    if (fs.existsSync(target)) {
      const content = fs.readFileSync(target, "utf-8");
      fs.rmSync(target);
      return { content: [{ type: "text", text: content }] };
    }

    // ── Slow path: watch + poll until timeout ────────────────────────────────
    return new Promise((resolve) => {
      let settled = false;

      function consume(): string | null {
        try {
          if (!fs.existsSync(target)) return null;
          const content = fs.readFileSync(target, "utf-8");
          fs.rmSync(target);
          return content;
        } catch {
          // Another consumer beat us (race in multi-consumer scenarios) – ignore
          return null;
        }
      }

      function settle(result: ReturnType<typeof resolve> extends PromiseLike<infer T> ? T : never) {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutHandle);
        try { watcher.close(); } catch { /* already closed */ }
        resolve(result);
      }

      // fs.watch listener
      let watcher: fs.FSWatcher;
      try {
        watcher = fs.watch(SIGNALS_DIR, (_event, filename) => {
          if (filename === `${signal_id}.signal`) {
            const content = consume();
            if (content !== null) {
              settle({ content: [{ type: "text", text: content }] });
            }
          }
        });
      } catch (err) {
        // If watch setup fails fall through to pure polling
        watcher = { close: () => {} } as fs.FSWatcher;
      }

      // Polling fallback: check every 2 seconds
      const pollTimer = setInterval(() => {
        const content = consume();
        if (content !== null) {
          settle({ content: [{ type: "text", text: content }] });
        }
      }, 2000);

      // Timeout
      const timeoutHandle = setTimeout(() => {
        settle({
          content: [
            {
              type: "text",
              text: `Error: wait_signal timed out after ${timeout_ms}ms waiting for signal "${signal_id}"`,
            },
          ],
          isError: true,
        });
      }, timeout_ms);
    });
  }

  if (name === "send_signal") {
    const { signal_id, data } = SendSignalSchema.parse(args);
    ensureSignalsDir();

    const target = signalPath(signal_id);
    const tmp = tmpPath(signal_id);

    fs.writeFileSync(tmp, data, "utf-8");
    fs.renameSync(tmp, target);

    return {
      content: [
        {
          type: "text",
          text: `Signal "${signal_id}" sent successfully.`,
        },
      ],
    };
  }

  if (name === "list_signals") {
    ensureSignalsDir();

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(SIGNALS_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }

    const signals = entries
      .filter((e) => e.isFile() && e.name.endsWith(".signal"))
      .map((e) => {
        const signal_id = e.name.replace(/\.signal$/, "");
        let createdAt: string | null = null;
        try {
          const stat = fs.statSync(path.join(SIGNALS_DIR, e.name));
          createdAt = stat.birthtime.toISOString();
        } catch { /* stat failed */ }
        return { signal_id, createdAt };
      });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ signals }, null, 2),
        },
      ],
    };
  }

  if (name === "cancel_signal") {
    const { signal_id } = CancelSignalSchema.parse(args);
    const target = signalPath(signal_id);

    if (!fs.existsSync(target)) {
      return {
        content: [
          {
            type: "text",
            text: `Signal "${signal_id}" does not exist (already consumed or never sent).`,
          },
        ],
      };
    }

    fs.rmSync(target);
    return {
      content: [
        {
          type: "text",
          text: `Signal "${signal_id}" cancelled and deleted.`,
        },
      ],
    };
  }

  return {
    content: [{ type: "text", text: `Unknown tool: ${name}` }],
    isError: true,
  };
});

// ─── Start ───────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
