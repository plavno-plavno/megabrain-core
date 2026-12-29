import process from "node:process";
import console from "node:console";
import { setTimeout } from "node:timers";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync, existsSync } from "node:fs";
import { once } from "node:events";
const dir = process.cwd(),
  cwd = dir + "/sandbox",
  home = dir + "/test-home";
writeFileSync(cwd + "/sample.txt", "Sample record 123.\n");
const cases = process.argv.slice(2);
for (const scenario of cases) {
  let steps = 0;
  const marker = "tool-" + Date.now() + ".log";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    let obj = JSON.parse(body || "{}");
    if (
      !req.url.startsWith("/v1/messages") ||
      req.url.includes("count_tokens")
    ) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 64 }));
      return;
    }
    const n = ++steps;
    const last = obj.messages.at(-1);
    const compact =
      typeof last.content === "string"
        ? ["text"]
        : last.content.map((b) =>
            b.type === "tool_result"
              ? [
                  b.type,
                  b.is_error ?? false,
                  JSON.stringify(b.content).includes("Sample record 123"),
                ]
              : [b.type, /continu|limit|cut off/i.test(b.text || "")],
          );
    console.log(
      scenario,
      "request",
      n,
      "roles",
      obj.messages.map((m) => m.role[0]).join(""),
      "last",
      compact,
      "max",
      obj.max_tokens,
      "stream",
      obj.stream,
    );
    const text = (s) => ({ type: "text", text: s });
    const read = (file, id) => ({
      type: "tool_use",
      id: "toolu_" + n + "_" + id,
      name: "Read",
      input: { file_path: cwd + "/" + file },
    });
    let parts = [text("Done.")],
      stop = "end_turn";
    if (scenario === "length" && n === 1) {
      stop = "max_tokens";
      parts = [text("Partial report: line one...")];
    }
    if (
      (scenario === "stream" && n === 1) ||
      (scenario === "limit" && n <= 5) ||
      (scenario === "read" && n === 1)
    ) {
      stop = "tool_use";
      parts = [read("sample.txt", 1)];
    }
    if (scenario === "pair" && n === 1) {
      stop = "tool_use";
      parts = [read("sample.txt", 1), read("missing.txt", 2)];
    }
    if (scenario === "empty" && n === 1) parts = [];
    if (scenario === "repeatLength" && n <= 8) {
      parts = [text("Partial " + n)];
      stop = "max_tokens";
    }
    if (scenario === "repeatEmpty" && n <= 8) parts = [];
    if (scenario === "pause" && n === 1) {
      stop = "pause_turn";
      parts = [text("Working")];
    }
    if (scenario === "refusal" && n === 1) {
      stop = "refusal";
      parts = [text("Declined.")];
    }
    if (scenario === "hook" && n === 1) {
      parts = [text("No evidence yet.")];
    }
    if (scenario === "toolLimit" && n === 1) {
      parts = [read("sample.txt", 1)];
      stop = "max_tokens";
    }
    if (scenario === "oversize" && n === 1) {
      parts = [read("sample.txt", 1)];
      stop = "tool_use";
    }

    const usage = {
      input_tokens: scenario === "oversize" && n === 1 ? 190000 : 100,
      output_tokens: 10,
    };
    const msg = {
      type: "message",
      id: "msg_test" + n,
      role: "assistant",
      model: obj.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    };
    if (!obj.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...msg, content: parts, stop_reason: stop }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    const send = (type, data) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...data }) +
          "\n\n",
      );
    send("message_start", { message: msg });
    parts.forEach((p, index) => {
      const tool = p.type === "tool_use";
      send("content_block_start", {
        index,
        content_block: tool ? { ...p, input: {} } : text(""),
      });
      send("content_block_delta", {
        index,
        delta: tool
          ? { type: "input_json_delta", partial_json: JSON.stringify(p.input) }
          : { type: "text_delta", text: p.text },
      });
      send("content_block_stop", { index });
    });
    if (scenario === "stream" && n === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      console.log(
        "stream: PostToolUse observed before message_delta and message_stop",
        existsSync(cwd + "/" + marker),
      );
    }
    send("message_delta", {
      delta: { stop_reason: stop, stop_sequence: null },
      usage,
    });
    send("message_stop", {});
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cmd = spawn(
    dir + "/node_modules/.bin/claude",
    [
      "-p",
      ...(scenario === "stream"
        ? [
            "--settings",
            JSON.stringify({
              hooks: {
                PostToolUse: [
                  {
                    matcher: "Read",
                    hooks: [
                      {
                        type: "command",
                        command: 'echo read > "' + marker + '"',
                      },
                    ],
                  },
                ],
              },
            }),
          ]
        : []),
      ...(scenario === "hook"
        ? [
            "--settings",
            JSON.stringify({
              hooks: {
                Stop: [
                  {
                    hooks: [
                      {
                        type: "command",
                        command:
                          "echo check >> hook.log; if grep -q 'No evidence yet' ; then echo 'Check the result first' >&2;exit 2; fi",
                      },
                    ],
                  },
                ],
              },
            }),
          ]
        : []),
      "Read sample.txt and report.",
      ...(["hook", "stream"].includes(scenario) ? [] : ["--bare"]),
      "--no-session-persistence",
      "--model",
      "claude-sonnet-4-6",
      "--tools",
      "Read",
      "--allowedTools",
      "Read",
      "--output-format",
      "json",
      "--max-turns",
      scenario === "limit" ? "2" : "10",
    ],
    {
      cwd,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port,
        ANTHROPIC_API_KEY: "fake-local-only",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      },
      timeout: 20000,
    },
  );
  let out = "",
    errs = "";
  cmd.stdout.on("data", (c) => (out += c));
  cmd.stderr.on("data", (c) => (errs += c));
  cmd.stdin.end();
  const [exit] = await once(cmd, "close");
  server.close();
  if (scenario === "stream")
    console.log(
      "stream: PostToolUse observed at exit",
      existsSync(cwd + "/" + marker),
    );
  try {
    const result = JSON.parse(out);
    console.log(scenario, {
      exit,
      steps,
      status: result.subtype,
      turns: result.num_turns,
      stop: result.stop_reason,
      error: result.is_error,
      result: result.result?.slice(0, 130),
    });
  } catch {
    console.log(exit, out.slice(0, 120), errs.slice(0, 240));
  }
}
