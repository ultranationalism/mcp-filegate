/**
 * Integration tests for mcp-filegate.
 * Spawns the real MCP server process and communicates via stdio JSON-RPC.
 */

import { spawn } from "bun";

// ─── ANSI helpers ─────────────────────────────────────────────────────────────

const G = "\x1b[32m";
const R = "\x1b[31m";
const Y = "\x1b[33m";
const B = "\x1b[1m";
const X = "\x1b[0m";

let passed = 0;
let failed = 0;

function ok(name: string) {
  console.log(`  ${G}✓${X} ${name}`);
  passed++;
}

function fail(name: string, reason: string) {
  console.log(`  ${R}✗${X} ${name}`);
  console.log(`      ${Y}→ ${reason}${X}`);
  failed++;
}

function section(title: string) {
  console.log(`\n${B}${title}${X}`);
}

// ─── MCP stdio client ─────────────────────────────────────────────────────────

class McpClient {
  private proc: ReturnType<typeof spawn>;
  private pending = new Map<number, (result: unknown) => void>();
  private nextId = 1;
  private buf = "";

  constructor() {
    this.proc = spawn(["bun", "src/index.ts"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.readLoop();
  }

  private async readLoop() {
    const reader = this.proc.stdout.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      this.buf += dec.decode(value);
      const lines = this.buf.split("\n");
      this.buf = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as { id: number; result: unknown };
          this.pending.get(msg.id)?.(msg.result);
          this.pending.delete(msg.id);
        } catch {
          /* ignore malformed lines */
        }
      }
    }
  }

  /** Raw JSON-RPC call */
  rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.proc.stdin.write(line);
    });
  }

  /** Convenience: tools/call */
  async call(name: string, args: Record<string, unknown> = {}) {
    const result = (await this.rpc("tools/call", { name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    return result;
  }

  kill() {
    this.proc.kill();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ─── Test runner ──────────────────────────────────────────────────────────────

async function main() {
  console.log(`${B}mcp-filegate — integration tests${X}`);

  const client = new McpClient();
  await sleep(300); // wait for server startup

  // Clean up any leftover signals from a previous failed run
  await client.call("cancel_signal", { signal_id: "fast" });
  await client.call("cancel_signal", { signal_id: "slow" });
  await client.call("cancel_signal", { signal_id: "cancel-me" });
  await client.call("cancel_signal", { signal_id: "timeout-ghost" });

  // ── 1. tools/list ──────────────────────────────────────────────────────────
  section("tools/list");
  {
    const result = (await client.rpc("tools/list")) as { tools: { name: string }[] };
    const names = result.tools.map((t) => t.name);
    const expected = ["wait_signal", "send_signal", "list_signals", "cancel_signal"];
    for (const n of expected) {
      names.includes(n) ? ok(`exposes ${n}`) : fail(`exposes ${n}`, `missing from list`);
    }
  }

  // ── 2. send_signal ─────────────────────────────────────────────────────────
  section("send_signal");
  {
    const r = await client.call("send_signal", { signal_id: "fast", data: '{"value":42}' });
    r.content[0].text.includes("sent successfully")
      ? ok("returns success message")
      : fail("returns success message", r.content[0].text);
  }

  // ── 3. list_signals ────────────────────────────────────────────────────────
  section("list_signals");
  {
    const r = await client.call("list_signals");
    const data = JSON.parse(r.content[0].text) as { signals: { signal_id: string; createdAt: string }[] };

    const entry = data.signals.find((s) => s.signal_id === "fast");
    entry ? ok("pending signal appears in list") : fail("pending signal appears in list", JSON.stringify(data));

    entry?.createdAt
      ? ok("entry has createdAt timestamp")
      : fail("entry has createdAt timestamp", "createdAt is null or missing");
  }

  // ── 4. wait_signal — fast path (file already exists) ───────────────────────
  section("wait_signal — fast path");
  {
    const r = await client.call("wait_signal", { signal_id: "fast" });
    r.content[0].text === '{"value":42}'
      ? ok("returns correct payload")
      : fail("returns correct payload", `got: ${r.content[0].text}`);

    // Verify consumed
    const list = await client.call("list_signals");
    const data = JSON.parse(list.content[0].text) as { signals: { signal_id: string }[] };
    !data.signals.some((s) => s.signal_id === "fast")
      ? ok("signal removed after consumption")
      : fail("signal removed after consumption", "still present in list");
  }

  // ── 5. wait_signal — slow path (watcher triggered) ─────────────────────────
  section("wait_signal — slow path (concurrent send)");
  {
    // Start waiting BEFORE the signal exists
    const waitPromise = client.call("wait_signal", { signal_id: "slow", timeout_ms: 5000 });

    // Give the server time to set up fs.watch
    await sleep(200);

    // Now send the signal
    await client.call("send_signal", { signal_id: "slow", data: "watcher-works" });

    const r = await waitPromise;
    r.content[0].text === "watcher-works"
      ? ok("watcher unblocks on signal arrival")
      : fail("watcher unblocks on signal arrival", `got: ${r.content[0].text}`);

    r.isError
      ? fail("result is not an error", "isError is set")
      : ok("result is not marked as error");
  }

  // ── 6. cancel_signal ───────────────────────────────────────────────────────
  section("cancel_signal");
  {
    await client.call("send_signal", { signal_id: "cancel-me", data: "trash" });

    const r = await client.call("cancel_signal", { signal_id: "cancel-me" });
    r.content[0].text.includes("cancelled")
      ? ok("returns cancelled confirmation")
      : fail("returns cancelled confirmation", r.content[0].text);

    const list = await client.call("list_signals");
    const data = JSON.parse(list.content[0].text) as { signals: { signal_id: string }[] };
    !data.signals.some((s) => s.signal_id === "cancel-me")
      ? ok("signal removed from directory")
      : fail("signal removed from directory", "still present");

    // Cancelling a non-existent signal should not error
    const r2 = await client.call("cancel_signal", { signal_id: "cancel-me" });
    !r2.isError
      ? ok("cancelling non-existent signal is safe (no error)")
      : fail("cancelling non-existent signal is safe", r2.content[0].text);
  }

  // ── 7. wait_signal — timeout ───────────────────────────────────────────────
  section("wait_signal — timeout");
  {
    const start = Date.now();
    const r = await client.call("wait_signal", { signal_id: "timeout-ghost", timeout_ms: 600 });
    const elapsed = Date.now() - start;

    r.isError
      ? ok("returns isError: true on timeout")
      : fail("returns isError: true on timeout", `isError=${r.isError}`);

    r.content[0].text.includes("timed out")
      ? ok("error message mentions timeout")
      : fail("error message mentions timeout", r.content[0].text);

    elapsed >= 600 && elapsed < 1500
      ? ok(`elapsed time is reasonable (${elapsed}ms)`)
      : fail("elapsed time is reasonable", `${elapsed}ms`);
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log(`\n${"─".repeat(40)}`);
  console.log(`${B}${passed + failed} tests:  ${G}${passed} passed${X}${B}  ${failed > 0 ? R : ""}${failed} failed${X}`);

  client.kill();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
