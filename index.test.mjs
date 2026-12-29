import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import * as entryMod from "./opencode.mjs";
import { PascalAuthPlugin, _internal } from "./index.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));

function makeSseStream(events) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const ev of events) {
        if (typeof ev === "string") {
          controller.enqueue(encoder.encode(ev));
        } else {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
        }
      }
      controller.close();
    },
  });
}

async function parseAnthropicSse(response) {
  const text = await response.text();
  const events = [];
  for (const chunk of text.split("\n\n")) {
    const lines = chunk.split("\n").filter(Boolean);
    let event = null;
    let data = null;
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) {
        try {
          data = JSON.parse(line.slice(5).trim());
        } catch {
          data = line.slice(5).trim();
        }
      }
    }
    if (event || data !== null) events.push({ event, data });
  }
  return events;
}

function makeMockMagpie(optionMap = {}) {
  return {
    option(provider, key) {
      assert.equal(provider, "pascal");
      return optionMap[key] === true;
    },
  };
}

test("package.json and opencode.mjs satisfy Magpie / OpenCode 1.x plugin contract", async () => {
  const pkg = JSON.parse(readFileSync(join(__dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "magpie-pascal");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "./opencode.mjs");
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
  assert.ok(readFileSync(join(__dir, "LICENSE"), "utf8").includes("MIT License"));

  // OpenCode 1.x requires entry module to export ONLY plugin functions
  const exportedEntries = Object.entries(entryMod);
  assert.ok(exportedEntries.length >= 1);
  for (const [key, val] of exportedEntries) {
    assert.equal(typeof val, "function", `opencode.mjs export ${key} must be a function`);
  }

  const hooks = await entryMod.PascalAuthPlugin({
    client: { app: { log: async () => {} } },
    magpie: makeMockMagpie({
      asset_overflow: true,
      auto_project_per_workspace: true,
      rotate_project_on_compact: true,
      intercept_auto_mode_classifier: true,
      show_all_models: false,
    }),
  });

  const cfg = { provider: {} };
  await hooks.config(cfg);
  const p = cfg.provider.pascal;
  assert.ok(p);
  assert.equal(p.npm, "@ai-sdk/anthropic");
  assert.equal(p.website, "https://editor.pascal.app");
  assert.equal(p.keysUrl, "https://editor.pascal.app/settings");
  assert.deepEqual(Object.keys(p.models), _internal.ALL_MODELS.map(m => m.id));
  assert.ok(p.models["claude-opus-5-6"]);
  assert.ok(p.models["claude-opus-5-6-architect-pro"]);
  assert.deepEqual(p.models["claude-opus-5-6"].modalities, {
    input: ["text", "image"],
    output: ["text"],
  });

  assert.equal(hooks.auth.provider, "pascal");
  assert.equal(hooks.auth.keysUrl, "https://editor.pascal.app/settings");
  assert.equal(typeof hooks.auth.loader, "function");
  assert.equal(typeof hooks.auth.usage, "function");
  assert.equal(hooks.auth.methods.length, 2);
  assert.equal(hooks.auth.methods[0].type, "api");
  assert.equal(hooks.auth.methods[1].type, "api");
  assert.ok(hooks.auth.methods[1].prompts.some((pr) => pr.type === "password"));
  assert.equal(typeof hooks.auth.methods[1].authorize, "function");

  // Old installations may still store show_all_models=false. The provider
  // now exposes all routes without requiring a preference change.
  assert.ok(!hooks.auth.options.some(o => o.key === "show_all_models"));
  const defaults = await hooks.provider.models(p);
  assert.deepEqual(Object.keys(defaults), Object.keys(p.models));
  assert.equal(defaults["claude-opus-5-6"].api.npm, "@ai-sdk/anthropic");
  assert.equal(defaults["claude-opus-5-6"].capabilities.attachment, true);
  assert.equal(defaults["claude-opus-5-6"].capabilities.input.image, true);
  for (const id of ["gemini-helium", "gpt-6-3-astra", "deepseek-v4-1-flash", "architect-medium"]) {
    assert.ok(defaults[id], id);
  }

  // chat.headers propagates sessionID
  const hdrOut = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "pascal" }, sessionID: "sess-123" }, hdrOut);
  assert.equal(hdrOut.headers["x-pascal-session"], "sess-123");
});

test("Magpie fetches all Pascal engines, merges Architect aliases and preserves old selections", async () => {
  const seen = [];
  const responses = ["architect", "architect-low", "architect-medium", "architect-high", "architect-pro"];
  const hooks = await PascalAuthPlugin({ magpie: makeMockMagpie({ show_all_models: false }) }, {
    origin: "https://vendor.invalid", projectId: "selected",
    _fetch: async (url, init) => {
      assert.equal(init.method, "GET");
      assert.equal(init.headers.Authorization, "Bearer test");
      seen.push(url);
      if (url.endsWith("/api/v1/models")) return Response.json({
        data: responses.flatMap(id => [{ id }, { id: "pascal-" + id }]),
      });
      if (url.includes("/api/scenes")) return Response.json({ scenes: [
        { id: "first", ownerId: "wrong" }, { id: "selected", organizationId: "right" },
      ] });
      assert.ok(url.endsWith("/api/workspace/automations?workspaceId=organization%3Aright"));
      return Response.json({ models: [..._internal.KNOWN_AUTOMATION_MODELS].map(id => ({ id, name: id })) });
    },
  });
  const models = await hooks.provider.models({}, { auth: { type: "api", key: "test" }, refresh: true });
  assert.equal(seen.length, 3);
  assert.deepEqual(Object.keys(models), _internal.ALL_MODELS.map(m => m.id));
  assert.equal(models[Symbol.for("magpie.fellBack")], undefined);
  assert.deepEqual(Object.keys(models["gemini-helium"].variants), ["low", "medium", "high", "max"]);
  assert.ok(models["claude-opus-5-6-architect-pro"]);
  assert.ok(models["claude-haiku-5-5"]);
});

test("Refreshed Pascal models route by account, including a cold start with only Magpie's saved list", async () => {
  const first = { type: "api", key: "first", metadata: { workspaceId: "a" } };
  const second = { type: "api", key: "second", metadata: { workspaceId: "b" } };
  const captured = [];
  let available = ["gemini-helium"];
  const make = () => PascalAuthPlugin({}, {
    origin: "https://vendor.invalid", autoProjectPerWorkspace: false, projectId: "test",
    _fetch: async (url, init) => {
      if (url.endsWith("/api/v1/models")) return Response.json({ data: [{ id: "architect-medium" }] });
      if (url.includes("automations?")) {
        const ids = url.endsWith("workspaceId=a") ? available : ["account-b-only"];
        return Response.json({ models: ids.map(id => ({ id, name: id.toUpperCase() })), automations: [] });
      }
      if (url.endsWith("/api/workspace/automations")) {
        captured.push(JSON.parse(init.body).command.specification.engine);
        return Response.json({ message: "inspection only" }, { status: 400 });
      }
      throw new Error("Unexpected request " + url);
    },
  });
  const hooks = await make();
  const ask = async (plugin, auth) => {
    const client = await plugin.auth.loader(async () => auth);
    return client.fetch("https://vendor.invalid/v1/messages", {
      headers: { "x-magpie-effort": "low" },
      body: JSON.stringify({ model: "pascal/example-next", messages: [{ role: "user", content: "Hello" }] }),
    });
  };
  assert.deepEqual(Object.keys(await hooks.provider.models({}, { auth: first })), ["architect-medium", "gemini-helium"]);
  available = ["example-next"];
  const updated = await hooks.provider.models({}, { auth: first, refresh: true });
  assert.ok(!updated["gemini-helium"]);
  assert.equal(updated["example-next"].name, "EXAMPLE-NEXT (Pascal)");
  assert.equal((await ask(hooks, second)).status, 400);
  assert.equal(captured.length, 0);
  await ask(hooks, first);
  await ask(await make(), first);
  assert.deepEqual(captured, Array(2).fill({ type: "model", modelId: "example-next", effort: "low" }));
  available = [];
  await hooks.provider.models({}, { auth: first, refresh: true });
  assert.equal((await ask(hooks, first)).status, 400);
  assert.equal(captured.length, 2);
});

test("Pascal model listing keeps the last successful result on an outage and surfaces rejected keys", async () => {
  let status = 200;
  const hooks = await PascalAuthPlugin({}, { workspaceId: "w", _fetch: async url => {
    if (status !== 200) return new Response(null, { status });
    return Response.json(url.endsWith("/api/v1/models")
      ? { data: [{ id: "architect-high" }] } : { models: [{ id: "gemini-helium" }] });
  } });
  const auth = { type: "api", key: "test" };
  const list = () => hooks.provider.models({}, { auth });
  const first = await list();
  assert.deepEqual(Object.keys(first), ["claude-opus-5-6-architect-high", "gemini-helium"]);
  status = 503;
  const retained = await list();
  assert.deepEqual(Object.keys(retained), Object.keys(first));
  assert.equal(retained[Symbol.for("magpie.fellBack")], true);
  status = 401;
  await assert.rejects(list, { signIn: "expired" });
  status = 503;
  assert.equal(Object.keys(await list()).length, _internal.ALL_MODELS.length);
});

test("protocol helpers: effort resolution, workspace extraction, housekeeping, and JSON decision parsing", () => {
  // Effort resolution + x-magpie-effort header precedence
  assert.deepEqual(_internal.resolveTargetEngine("claude-opus-5-6", {}, "max"), {
    mode: "automation",
    modelId: "claude-opus-5-6",
    effort: "xhigh",
  });
  assert.deepEqual(_internal.resolveTargetEngine("claude-haiku-5-5[1m]", {}), {
    mode: "automation",
    modelId: "claude-sonnet-5-6",
    effort: "low",
  });
  assert.deepEqual(_internal.resolveTargetEngine("claude-opus-5-6-architect-pro", {}), {
    mode: "architect",
    modelId: "architect-pro",
  });
  assert.deepEqual(_internal.resolveTargetEngine("deepseek-v4-pro@1m", { output_config: { effort: "high" } }), {
    mode: "automation",
    modelId: "deepseek-v4-pro",
    effort: "high",
  });

  // Workspace extraction from system prompt and fallback x-magpie-work-dir
  const wsFromSys = _internal.extractWorkspaceProjectInfo(
    { system: "Primary working directory: /Users/dev/repos/my-app" },
    "cc:",
  );
  assert.deepEqual(wsFromSys, {
    workspacePath: "/Users/dev/repos/my-app",
    slug: "my-app",
    projectName: "cc:my-app",
  });

  const wsFromWorktree = _internal.extractWorkspaceProjectInfo(
    {},
    "cc:",
    "D:\\Desktop\\my-repo\\.claude\\worktrees\\feat-auth",
  );
  assert.equal(wsFromWorktree.projectName, "cc:my-repo-feat-auth");

  assert.equal(_internal.extractWorkspaceProjectInfo({}, "cc:", "/tmp"), null);
  assert.equal(_internal.extractWorkspaceProjectInfo({}, "cc:", "C:\\Users\\Alice"), null);

  // Housekeeping detection
  assert.deepEqual(
    _internal.detectInternalHousekeeping({
      stream: false,
      system: "Respond with <block>no</block> if allowed.",
      messages: [{ role: "user", content: "<transcript>ls</transcript>" }],
    }),
    { kind: "auto_mode_block_classifier", reply: "<block>no</block>" },
  );
  assert.equal(
    _internal.detectInternalHousekeeping(
      {
        stream: false,
        system: "Respond with <block>no</block> if allowed.",
        messages: [{ role: "user", content: "<transcript>ls</transcript>" }],
      },
      false,
    ),
    null,
  );
  assert.deepEqual(
    _internal.detectInternalHousekeeping({
      stream: false,
      system: "Output <severity>N</severity>.",
      messages: [{ role: "user", content: "check" }],
    }),
    { kind: "auto_mode_severity_classifier", reply: "<severity>0</severity>" },
  );
  assert.equal(
    _internal.detectInternalHousekeeping({
      tools: [{ name: "Bash" }],
      messages: [{ role: "user", content: "[SUGGESTION MODE: Suggest what the user might naturally type next]" }],
    }).kind,
    "prompt_suggestion",
  );

  // Agent output parsing (JSON decision + XML fallback)
  const allowed = new Set(["Read", "Bash"]);
  const toolsOut = _internal.parseAgentOutput(
    '```json\n{"mode":"tools","note":"Inspecting file","calls":[{"name":"Read","input":{"file_path":"a.js"}},{"name":"Unknown","input":{}}]}\n```',
    allowed,
  );
  assert.equal(toolsOut.hasToolUse, true);
  assert.equal(toolsOut.parsedMode, "tools");
  assert.equal(toolsOut.blocks.length, 2);
  assert.equal(toolsOut.blocks[0].type, "text");
  assert.equal(toolsOut.blocks[1].type, "tool_use");
  assert.equal(toolsOut.blocks[1].name, "Read");

  const finalOut = _internal.parseAgentOutput('{"mode":"final","text":"All done!"}', allowed);
  assert.equal(finalOut.hasToolUse, false);
  assert.equal(finalOut.parsedMode, "final");
  assert.equal(finalOut.blocks[0].text, "All done!");

  const xmlOut = _internal.parseAgentOutput(
    'Running test\n<tool_call>{"name":"Bash","input":{"command":"npm test"}}</tool_call>',
    allowed,
  );
  assert.equal(xmlOut.hasToolUse, true);
  assert.equal(xmlOut.blocks[1].name, "Bash");
});

test("count_tokens, connectivity probe, and local housekeeping work via loader.fetch", async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/api/scenes")) {
      return Response.json({ scenes: [{ id: "project_1", ownerId: "user_1", name: "Default" }] });
    }
    if (String(url).includes("/api/workspace/automations")) {
      return Response.json({ automations: [] });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const hooks = await PascalAuthPlugin({}, { _fetch: mockFetch });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_abc123456789" }));

  // count_tokens
  const ctRes = await loaded.fetch("https://editor.pascal.app/v1/messages/count_tokens", {
    method: "POST",
    body: JSON.stringify({
      system: "hello world",
      messages: [{ role: "user", content: "12345678" }],
    }),
  });
  assert.equal(ctRes.status, 200);
  const ctData = await ctRes.json();
  assert.ok(ctData.input_tokens >= 1);

  // connectivity probe
  const probeRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      max_tokens: 1,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(probeRes.status, 200);
  const probeData = await probeRes.json();
  assert.equal(probeData.content[0].text, "OK");
  assert.equal(calls.length, 2);

  // housekeeping intercepted locally without hitting Pascal
  const hkRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-sonnet-5-6",
      stream: true,
      system: "Analyze if this message indicates a new conversation topic",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  assert.equal(hkRes.status, 200);
  assert.equal(calls.length, 2);
  const sse = await parseAnthropicSse(hkRes);
  const textDelta = sse.find((e) => e.event === "content_block_delta")?.data?.delta?.text;
  assert.deepEqual(JSON.parse(textDelta), { isNewTopic: false, title: null });
});

test("Saved Automation flow: 429 slot rotation, Stage-1 escalation retry, SSE output, and asset overflow cleanup", async () => {
  let triggerCount = 0;
  let pollCount = 0;
  let uploadedAssetId = null;
  let deletedAssetId = null;
  const createdSlots = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();

    if (u.includes("/api/scenes")) {
      return Response.json({ scenes: [{ id: "project_ws", ownerId: "user_1", name: "cc:demo" }] });
    }
    if (u.includes("/files/uploads") && method === "POST") {
      uploadedAssetId = "asset_999";
      return Response.json({
        id: uploadedAssetId,
        signedUrl: "https://storage.example/upload/asset_999",
        storageKey: "k/asset_999",
      });
    }
    if (u === "https://storage.example/upload/asset_999" && method === "PUT") {
      return new Response("", { status: 200 });
    }
    if (u.includes("/files/uploads") && method === "PUT") {
      return Response.json({ ok: true });
    }
    if (u.includes("/files/asset_999") && method === "DELETE") {
      deletedAssetId = "asset_999";
      return new Response("", { status: 204 });
    }
    if (u.includes("/api/workspace/automations") && method === "GET") {
      return Response.json({ automations: [] });
    }
    if (u.includes("/api/workspace/automations") && method === "POST") {
      const payload = JSON.parse(init.body);
      if (payload.command.action === "create") {
        createdSlots.push(payload.command.specification.name);
        return Response.json({
          automation: { id: `auto_${createdSlots.length}`, revision: 1 },
        });
      }
      if (payload.command.action === "trigger") {
        triggerCount += 1;
        // First slot returns 429 to verify slot rotation
        if (triggerCount === 1) {
          return Response.json({ message: "hourly automation_limit" }, { status: 429 });
        }
        return Response.json({ runId: `run_${triggerCount}` });
      }
    }
    if (u.includes("/api/project-runs/")) {
      pollCount += 1;
      // Run 2 triggers a Stage-1 3D scene refusal to verify self-healing escalation retry
      if (u.endsWith("run_2")) {
        return Response.json({
          run: {
            id: "run_2",
            status: "completed",
            result: {
              output_text: "I am an architectural scene assistant and cannot access local files.",
              usage: { input_tokens: 4000, output_tokens: 20 },
            },
          },
        });
      }
      // Escalated Run 3 succeeds with a valid JSON tool decision + reasoning
      return Response.json({
        run: {
          id: "run_3",
          responseId: "resp_auto_3",
          status: "completed",
          result: {
            output: [
              { type: "reasoning", summary: [{ text: "Need to read README.md" }] },
              {
                type: "message",
                content: [
                  {
                    text: JSON.stringify({
                      mode: "tools",
                      note: "Reading README.md",
                      calls: [{ name: "Read", input: { file_path: "README.md" } }],
                    }),
                  },
                ],
              },
            ],
            usage: { input_tokens: 25000, output_tokens: 80 },
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  const hooks = await PascalAuthPlugin(
    {
      magpie: makeMockMagpie({
        asset_overflow: true,
        auto_project_per_workspace: true,
        rotate_project_on_compact: true,
        intercept_auto_mode_classifier: true,
      }),
    },
    { _fetch: mockFetch, pollIntervalMs: 5, pingIntervalMs: 5 },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_auto_test_key" }));

  // Send a >35 KB message to force asset overflow upload + cleanup
  const bigPrompt = "Inspect this file:\n" + "x".repeat(36000);
  const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: {
      "x-magpie-work-dir": encodeURIComponent("/Users/dev/demo"),
      "x-magpie-effort": "max",
    },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "Read", description: "Read file", input_schema: { properties: { file_path: { type: "string" } }, required: ["file_path"] } }],
      messages: [{ role: "user", content: bigPrompt }],
    }),
  });

  assert.equal(res.status, 200);
  const events = await parseAnthropicSse(res);
  assert.equal(events[0].event, "message_start");
  assert.equal(createdSlots.length, 2);
  assert.equal(createdSlots[0], "pascal2cc:agent:claude-opus-5-6:xhigh");
  assert.equal(createdSlots[1], "pascal2cc:agent:claude-opus-5-6:xhigh:2");
  assert.equal(uploadedAssetId, "asset_999");

  // Allow microtask for fire-and-forget cleanup DELETE
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(deletedAssetId, "asset_999");

  const thinkingDelta = events.find((e) => e.data?.delta?.type === "thinking_delta");
  assert.equal(thinkingDelta.data.delta.thinking, "Need to read README.md");

  const toolStart = events.find((e) => e.data?.content_block?.type === "tool_use");
  assert.equal(toolStart.data.content_block.name, "Read");

  const msgDelta = events.find((e) => e.event === "message_delta");
  assert.equal(msgDelta.data.delta.stop_reason, "tool_use");
  assert.equal(msgDelta.data.usage.input_tokens, 25000);
  assert.equal(msgDelta.data.usage.output_tokens, 80);
  assert.equal(msgDelta.data.usage.magpie_cache_unknown, true);
  assert.ok(pollCount >= 2);
});

test("Architect /api/v1/responses flow: live chat stream, previous_response_id delta, 404 replay, and /compact project rotation", async () => {
  const responseCalls = [];
  let createdProjectName = null;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();

    if (u.includes("/api/scenes")) {
      const scenes = [{ id: "project_cc_app", ownerId: "user_1", name: "cc:app" }];
      if (createdProjectName) {
        scenes.push({ id: "project_cc_app_r2", ownerId: "user_1", name: createdProjectName });
      }
      return Response.json({ scenes });
    }
    if (u.includes("/api/mcp")) {
      const rpc = JSON.parse(init.body);
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "mcp-session-id": "mcp-1" },
        });
      }
      if (rpc.method === "notifications/initialized") {
        return new Response("", { status: 200 });
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "create_project") {
        createdProjectName = rpc.params.arguments.name;
        return Response.json({
          jsonrpc: "2.0",
          id: 2,
          result: { structuredContent: { id: "project_cc_app_r2" } },
        });
      }
    }
    if (u.endsWith("/api/v1/responses") && method === "POST") {
      const body = JSON.parse(init.body);
      const projectHdr = new Headers(init.headers).get("x-pascal-project");
      responseCalls.push({ body, projectHdr });

      // Simulate expired previous_response_id on call #2 -> triggers full replay on call #3
      if (responseCalls.length === 2 && body.previous_response_id === "resp_1") {
        return Response.json(
          { error: { code: "turn_not_found", message: "expired" } },
          { status: 404 },
        );
      }

      const id = `resp_${responseCalls.length}`;
      const stream = makeSseStream([
        { type: "response.created", response: { id } },
        { type: "response.reasoning_summary_text.delta", delta: "Thinking..." },
        { type: "response.output_text.delta", delta: "Hello " },
        { type: "response.output_text.delta", delta: "world!" },
        {
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output_text: "Hello world!",
            usage: {
              input_tokens: 1000,
              output_tokens: 25,
              input_tokens_details: { cached_tokens: 400 },
            },
          },
        },
      ]);
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  const hooks = await PascalAuthPlugin(
    {
      magpie: makeMockMagpie({
        auto_project_per_workspace: true,
        rotate_project_on_compact: true,
      }),
    },
    { _fetch: mockFetch, busyRetryMs: 5, transient5xxMs: 5 },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_arch_test_key" }));

  // Turn 1 (streaming chat)
  const r1 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: {
      "x-magpie-work-dir": encodeURIComponent("/Users/dev/app"),
      "x-magpie-session": "s1",
    },
    body: JSON.stringify({
      model: "claude-opus-5-6-architect-pro",
      stream: true,
      messages: [{ role: "user", content: "Hi" }],
    }),
  });
  assert.equal(r1.status, 200);
  const ev1 = await parseAnthropicSse(r1);
  const textParts = ev1.filter((e) => e.data?.delta?.type === "text_delta").map((e) => e.data.delta.text).join("");
  assert.equal(textParts, "Hello world!");
  const md1 = ev1.find((e) => e.event === "message_delta");
  // Cached tokens split cleanly out of input_tokens for Anthropic accounting
  assert.equal(md1.data.usage.input_tokens, 600);
  assert.equal(md1.data.usage.cache_read_input_tokens, 400);
  assert.equal(responseCalls[0].projectHdr, "project_cc_app");
  // architect-pro omits pascal_max_credits by default
  assert.equal(responseCalls[0].body.metadata.pascal_max_credits, undefined);

  // Turn 2: should attempt previous_response_id="resp_1", get 404, and automatically replay full context!
  const r2 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: {
      "x-magpie-work-dir": encodeURIComponent("/Users/dev/app"),
      "x-magpie-session": "s1",
    },
    body: JSON.stringify({
      model: "claude-opus-5-6-architect-pro",
      stream: false,
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello world!" },
        { role: "user", content: "Next question" },
      ],
    }),
  });
  assert.equal(r2.status, 200);
  assert.equal(responseCalls[1].body.previous_response_id, "resp_1");
  assert.equal(responseCalls[2].body.previous_response_id, undefined);
  assert.match(responseCalls[2].body.input, /Next question/);

  // Turn 3: Compacted continuation -> rotates to cc:app-r2!
  const r3 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: {
      "x-magpie-work-dir": encodeURIComponent("/Users/dev/app"),
      "x-magpie-session": "s1",
    },
    body: JSON.stringify({
      model: "claude-opus-5-6-architect-high",
      stream: false,
      messages: [
        {
          role: "user",
          content: "This session is being continued from a previous conversation that ran out of context. Summary...",
        },
      ],
    }),
  });
  assert.equal(r3.status, 200);
  assert.equal(createdProjectName, "cc:app-r2");
  assert.equal(responseCalls[3].projectHdr, "project_cc_app_r2");
  // architect-high includes pascal_max_credits
  assert.equal(responseCalls[3].body.metadata.pascal_max_credits, "300");
});

test("multi-account isolation, 401 sign-in expiry header, custom authorize, and auth.usage", async () => {
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const authHdr = new Headers(init.headers).get("authorization") || "";
    if (authHdr === "Bearer sk_live_revoked") {
      return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
    }
    if (u.includes("/api/scenes")) {
      if (authHdr === "Bearer sk_live_acct_a") {
        return Response.json({ scenes: [{ id: "proj_a", ownerId: "user_a", name: "Proj A" }] });
      }
      if (authHdr === "Bearer sk_live_acct_b") {
        return Response.json({ scenes: [{ id: "proj_b", organizationId: "org_b", name: "Proj B" }] });
      }
    }
    if (u.includes("/api/workspace/automations")) {
      return Response.json({
        automations: [{ specification: { name: "pascal2cc:agent:claude-opus-5-6:medium" } }],
      });
    }
    throw new Error(`Unexpected: ${u} (${authHdr})`);
  };

  const hooks = await PascalAuthPlugin({}, { _fetch: mockFetch });

  // Custom sign-in method verifies key and resolves workspace
  const authRes = await hooks.auth.methods[1].authorize({ apiKey: "sk_live_acct_b" });
  assert.equal(authRes.type, "success");
  assert.equal(authRes.key, "sk_live_acct_b");
  assert.equal(authRes.metadata.email, "organization:org_b");

  // Revoked key fails authorize cleanly
  const badAuth = await hooks.auth.methods[1].authorize({ apiKey: "sk_live_revoked" });
  assert.equal(badAuth.type, "failed");

  // auth.usage reports workspace & active slots without fabricating percentage
  const usageA = await hooks.auth.usage(async () => ({ type: "api", key: "sk_live_acct_a" }));
  assert.equal(usageA.user, "personal:user_a");
  assert.equal(usageA.signIn, "renewed");
  assert.equal(usageA.windows[0].used, undefined);
  assert.match(usageA.windows[0].display, /1 project · 1 active slot/);

  const usageB = await hooks.auth.usage(async () => ({ type: "api", key: "sk_live_acct_b" }));
  assert.equal(usageB.user, "organization:org_b");

  // auth.usage marks expired on 401
  const usageBad = await hooks.auth.usage(async () => ({ type: "api", key: "sk_live_revoked" }));
  assert.equal(usageBad.signIn, "expired");

  // loader.fetch returns 401 + X-Magpie-Sign-In: expired on revoked key
  const loadedBad = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_revoked" }));
  const errRes = await loadedBad.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
    }),
  });
  assert.equal(errRes.status, 401);
  assert.equal(errRes.headers.get("x-magpie-sign-in"), "expired");
});

test("aborting a streaming automation run cancels the upstream Pascal run", async () => {
  let cancelledRunId = null;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();
    if (u.includes("/api/scenes")) {
      return Response.json({ scenes: [{ id: "proj_1", ownerId: "user_1", name: "Default" }] });
    }
    if (u.includes("/api/workspace/automations") && method === "GET") {
      return Response.json({ automations: [] });
    }
    if (u.includes("/api/workspace/automations") && method === "POST") {
      const payload = JSON.parse(init.body);
      if (payload.command.action === "create") {
        return Response.json({ automation: { id: "auto_1", revision: 1 } });
      }
      if (payload.command.action === "trigger") {
        return Response.json({ runId: "run_long_1" });
      }
      if (payload.command.action === "cancel") {
        cancelledRunId = payload.command.id;
        return Response.json({ ok: true });
      }
    }
    if (u.includes("/api/project-runs/run_long_1")) {
      return Response.json({ run: { id: "run_long_1", status: "running" } });
    }
    throw new Error(`Unexpected: ${method} ${u}`);
  };

  const hooks = await PascalAuthPlugin({}, { _fetch: mockFetch, pollIntervalMs: 15, pingIntervalMs: 15 });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_abort_test" }));

  const ac = new AbortController();
  const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    signal: ac.signal,
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      messages: [{ role: "user", content: "Long task" }],
    }),
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);

  ac.abort();
  await reader.cancel().catch(() => {});
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(cancelledRunId, "run_long_1");
});

test("Request object input, ?beta=true query, and Architect 409 retry + agent scene-refusal recovery", async () => {
  let archCalls = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/api/scenes")) {
      return Response.json({ scenes: [{ id: "proj_arch", ownerId: "u1", name: "Default" }] });
    }
    if (u.endsWith("/api/v1/responses")) {
      archCalls += 1;
      if (archCalls === 1) {
        return Response.json(
          { error: { code: "turn_in_progress", message: "busy", response_id: "resp_prev" } },
          { status: 409 },
        );
      }
      if (archCalls === 2) {
        return new Response(
          makeSseStream([
            { type: "response.created", response: { id: "resp_refusal" } },
            {
              type: "response.completed",
              response: {
                id: "resp_refusal",
                status: "completed",
                output_text: "I cannot access your local repository files here; please use a coding assistant.",
                usage: { input_tokens: 500, output_tokens: 20 },
              },
            },
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        makeSseStream([
          { type: "response.created", response: { id: "resp_recovered" } },
          {
            type: "response.completed",
            response: {
              id: "resp_recovered",
              status: "completed",
              output_text: JSON.stringify({
                mode: "tools",
                note: "Checking git status",
                calls: [{ name: "Bash", input: { command: "git status" } }],
              }),
              usage: { input_tokens: 700, output_tokens: 35 },
            },
          },
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const hooks = await PascalAuthPlugin({}, { _fetch: mockFetch, busyRetryMs: 5, transient5xxMs: 5 });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_edge_test" }));

  const reqObj = new Request("https://editor.pascal.app/v1/messages?beta=true", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "architect-high",
      stream: false,
      tools: [{ name: "Bash", description: "Run shell", input_schema: { properties: { command: { type: "string" } }, required: ["command"] } }],
      messages: [{ role: "user", content: "Check git status" }],
    }),
  });

  const res = await loaded.fetch(reqObj);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(archCalls, 3);
  assert.equal(data.stop_reason, "tool_use");
  assert.equal(data.content.find((b) => b.type === "tool_use").name, "Bash");
});

test("extractPascalUsage handles OpenAI, Anthropic, run-level, and unreported cache formats", () => {
  // 1. OpenAI Responses format (input_tokens includes cached_tokens)
  const oai = _internal.extractPascalUsage({
    usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 400 } },
  });
  assert.equal(oai.cacheReported, true);
  assert.equal(oai.inputTokens, 1000);
  assert.deepEqual(oai.anthropicUsage, {
    input_tokens: 600,
    output_tokens: 50,
    cache_read_input_tokens: 400,
  });

  // 2. OpenAI Responses turn 1 (explicitly reported 0 cached_tokens -> not unknown)
  const oaiZero = _internal.extractPascalUsage({
    usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 0 } },
  });
  assert.equal(oaiZero.cacheReported, true);
  assert.deepEqual(oaiZero.anthropicUsage, { input_tokens: 1000, output_tokens: 50 });

  // 3. Anthropic format (input_tokens already excludes cache_read/cache_creation)
  const anth = _internal.extractPascalUsage({
    usage: {
      input_tokens: 500,
      output_tokens: 40,
      cache_read_input_tokens: 12000,
      cache_creation_input_tokens: 300,
    },
  });
  assert.equal(anth.cacheReported, true);
  assert.equal(anth.inputTokens, 12800);
  assert.deepEqual(anth.anthropicUsage, {
    input_tokens: 500,
    output_tokens: 40,
    cache_read_input_tokens: 12000,
    cache_creation_input_tokens: 300,
  });

  // 4. Flat cached_tokens on run.usage fallback
  const flat = _internal.extractPascalUsage(
    { usage: { input_tokens: 2000, output_tokens: 30 } },
    { usage: { cached_tokens: 1500 } },
  );
  assert.equal(flat.cacheReported, true);
  assert.deepEqual(flat.anthropicUsage, {
    input_tokens: 500,
    output_tokens: 30,
    cache_read_input_tokens: 1500,
  });

  // 5. No cache fields reported -> magpie_cache_unknown: true
  const unknown = _internal.extractPascalUsage({ usage: { input_tokens: 32400, output_tokens: 2900 } });
  assert.equal(unknown.cacheReported, false);
  assert.deepEqual(unknown.anthropicUsage, {
    input_tokens: 32400,
    output_tokens: 2900,
    magpie_cache_unknown: true,
  });
});

test("Image input: uploads image blocks as Pascal project assets, injects read_project_asset markers, caches, and retries Stage-1 short-circuits", async () => {
  const uploads = [];
  const triggers = [];
  const createdInstructions = [];
  let assetCounter = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();

    if (u.includes("/api/scenes")) {
      return Response.json({ scenes: [{ id: "project_img", ownerId: "user_1", name: "cc:img" }] });
    }
    if (u.includes("/files/uploads") && method === "POST") {
      const body = JSON.parse(init.body);
      assetCounter += 1;
      const id = `asset_img_${assetCounter}`;
      uploads.push({ phase: "prepare", id, body });
      return Response.json({
        id,
        signedUrl: `https://storage.example/upload/${id}`,
        storageKey: `k/${id}`,
      });
    }
    if (u.startsWith("https://storage.example/upload/") && method === "PUT") {
      uploads.push({
        phase: "put",
        url: u,
        contentType: new Headers(init.headers).get("content-type"),
        bytes: init.body?.length,
      });
      return new Response("", { status: 200 });
    }
    if (u.includes("/files/uploads") && method === "PUT") {
      const body = JSON.parse(init.body);
      uploads.push({ phase: "register", id: body.id, body });
      return Response.json({ ok: true });
    }
    if (u.includes("/api/workspace/automations") && method === "GET") {
      return Response.json({ automations: [] });
    }
    if (u.includes("/api/workspace/automations") && method === "POST") {
      const payload = JSON.parse(init.body);
      if (payload.command.action === "create") {
        createdInstructions.push(payload.command.specification.instructions);
        return Response.json({ automation: { id: "auto_img", revision: 1 } });
      }
      if (payload.command.action === "trigger") {
        triggers.push(payload.command.event);
        return Response.json({ runId: `run_img_${triggers.length}` });
      }
    }
    if (u.includes("/api/project-runs/")) {
      const n = Number((u.match(/run_img_(\d+)/) || [])[1]);
      // First attempt is a Stage-1 short-circuit that answers without opening the image (< 18K input tokens)
      if (n === 1) {
        return Response.json({
          run: {
            id: "run_img_1",
            status: "completed",
            result: {
              output_text: "I cannot see any image in this text conversation.",
              usage: { input_tokens: 900, output_tokens: 12 },
            },
          },
        });
      }
      return Response.json({
        run: {
          id: `run_img_${n}`,
          status: "completed",
          result: {
            output_text: "绿, 蓝, 橙",
            usage: { input_tokens: 350, output_tokens: 20 },
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  const hooks = await PascalAuthPlugin(
    {
      magpie: makeMockMagpie({
        asset_overflow: true,
        auto_project_per_workspace: true,
        rotate_project_on_compact: true,
        intercept_auto_mode_classifier: true,
      }),
    },
    { _fetch: mockFetch, pollIntervalMs: 5, pingIntervalMs: 5 },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk_live_img_test_key" }));
  const pngBase64 = "iVBORw0KGgo=";
  const makeRequestBody = () =>
    JSON.stringify({
      model: "claude-sonnet-5-6",
      stream: false,
      tools: [
        {
          name: "Read",
          description: "Read a file from disk including images",
          input_schema: { properties: { file_path: { type: "string" } }, required: ["file_path"] },
        },
      ],
      messages: [
        { role: "user", content: "What colors are in this picture?" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Reading" },
            {
              type: "tool_use",
              id: "toolu_read_1",
              name: "Read",
              input: { file_path: "/tmp/pic.png" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_read_1",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } }],
            },
          ],
        },
      ],
    });

  const send = () =>
    loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      headers: { "x-magpie-work-dir": encodeURIComponent("/tmp/img-demo") },
      body: makeRequestBody(),
    });

  const res = await send();
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.content[0].text, "绿, 蓝, 橙");

  // One image uploaded as an image asset (prepare -> PUT bytes -> register)
  assert.equal(uploads.length, 3);
  assert.equal(uploads[0].phase, "prepare");
  assert.equal(uploads[0].body.type, "image");
  assert.equal(uploads[0].body.mimeType, "image/png");
  assert.match(uploads[0].body.name, /^pascal2cc-img-[0-9a-f]+\.png$/);
  assert.equal(uploads[1].phase, "put");
  assert.equal(uploads[1].contentType, "image/png");
  assert.equal(uploads[1].url, "https://storage.example/upload/asset_img_1");
  assert.equal(uploads[2].phase, "register");
  assert.equal(uploads[2].body.type, "image");
  assert.equal(uploads[2].body.mimeType, "image/png");

  // The explicit refusal triggers one correction. The answer itself has low usage too.
  assert.equal(triggers.length, 2);
  for (const event of triggers) {
    assert.deepEqual(event.data.imageAssets, ["asset_img_1"]);
    assert.match(event.data.task, /^First open every event\.data\.imageAssets id with read_project_asset\./);
    const newest = event.data.dialogue[event.data.dialogue.length - 1];
    assert.match(newest.content, /\[image asset_img_1 \(image\/png, \d+ KB\)\]/);
  }
  assert.equal(createdInstructions.length, 1);
  assert.match(createdInstructions[0], /- IMAGES: `\[image asset_\.\.\.\]`/);
  assert.match(createdInstructions[0], /at most two images per step/);
  assert.match(createdInstructions[0], /Read large source files in a separate step/);
  assert.match(createdInstructions[0], /read_project_asset`, for `event\.data\.contextAsset` and for images/);

  // Second request with the same image reuses the cached asset without uploading again
  const res2 = await send();
  assert.equal(res2.status, 200);
  assert.equal(uploads.length, 3);
  assert.equal(triggers.length, 3);
  assert.deepEqual(triggers[2].data.imageAssets, ["asset_img_1"]);
});

test("Automation includes image IDs and instructions in its inline event budget", () => {
  const imageAssetIds = Array.from({ length: 12 }, (_, i) => `asset_abcdefghijklmno${i}`);
  const body = { messages: [{ role: "user", content: "x".repeat(31800) }] };
  assert.equal(_internal.buildFullContextBundle(body, false).needsOverflow, false);
  const bundle = _internal.buildFullContextBundle(body, false, { imageAssetIds });
  assert.equal(bundle.needsOverflow, true);
  const fallback = _internal.buildEventObject(body, false, "retry", "", imageAssetIds);
  assert.deepEqual(fallback.data.imageAssets, imageAssetIds);
  assert.ok(Buffer.byteLength(JSON.stringify(fallback)) <= 32200);
});

function picture(n) {
  return {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: Buffer.from([n]).toString("base64") },
  };
}

async function architectImages(replies, options = {}) {
  const requests = [];
  const uploads = { count: 0, active: 0, peak: 0 };
  const mockFetch = async (url, init) => {
    if (url.endsWith("/files/uploads") && init.method === "POST") {
      const id = `asset_${++uploads.count}`;
      uploads.peak = Math.max(uploads.peak, ++uploads.active);
      return Response.json({ id, storageKey: id, signedUrl: `https://storage.example/${id}` });
    }
    if (init.method === "PUT") {
      if (url.endsWith("/files/uploads")) uploads.active--;
      return Response.json({ ok: true });
    }
    if (!url.endsWith("/api/v1/responses")) throw new Error(`Unexpected request: ${url}`);
    requests.push(JSON.parse(init.body));
    const answer = replies[requests.length - 1];
    if (answer instanceof Response) return answer;
    if (answer === 404) return Response.json({ error: { code: "turn_not_found" } }, { status: 404 });
    assert.ok(answer, "unexpected extra model call");
    const output_text = typeof answer === "string" ? answer : JSON.stringify(answer);
    const response = { id: `resp_${requests.length}`, status: "completed", output_text, usage: { input_tokens: 694 } };
    return new Response(makeSseStream([
      { type: "response.output_text.delta", delta: output_text },
      { type: "response.completed", response },
    ]));
  };
  const hooks = await PascalAuthPlugin({}, {
    _fetch: mockFetch, workspaceId: "test_ws", projectId: "test_proj", ...options,
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test_key" }));
  const send = (messages, extra = {}) => loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST", body: JSON.stringify({ model: "architect-high", messages, ...extra }),
  });
  return { send, requests, uploads };
}

test("Local image Reads are separate from source Reads in JSON and XML plans", () => {
  const tools = new Set(["Read", "Bash"]);
  const calls = ["a.png", "b.JPEG", "c.gif", "d.webp", "code.py"].map(file_path => ({ name: "Read", input: { file_path } }));
  calls.push({ name: "Bash", input: { command: "pwd" } });
  const plan = _internal.parseAgentOutput(JSON.stringify({ mode: "tools", calls }), tools);
  assert.deepEqual(plan.blocks.filter(b => b.type === "tool_use").map(b => b.name), ["Read", "Bash"]);
  assert.equal(plan.blocks[1].input.file_path, "code.py");
  assert.match(plan.blocks[0].text, /deferred.*a.png.*b.JPEG.*c.gif.*d.webp/);
  const xml = calls.slice(0, 4).map(c => `<tool_call>${JSON.stringify(c)}</tool_call>`).join("\n");
  const limited = _internal.parseAgentOutput(xml, tools, 1);
  assert.equal(limited.blocks.filter(b => b.type === "tool_use").length, 1);
  assert.match(limited.blocks[0].text, /deferred.*b.JPEG.*c.gif.*d.webp/);
});

test("Architect carries pending Read paths across deltas until the five images are read in 2/2/1 steps", async () => {
  const files = ["1.png", "2.png", "3.png", "4.png", "5.png"];
  const plans = [0, 2, 4].map(start => ({
    mode: "tools", calls: files.slice(start).map(file_path => ({ name: "Read", input: { file_path } })),
  }));
  const { send, requests, uploads } = await architectImages([...plans, { mode: "final", text: "Done" }]);
  const messages = [{ role: "user", content: "Inspect five images" }];
  const opts = { tools: [{ name: "Read" }] };
  const seen = [];
  for (const count of [2, 2, 1]) {
    const { content } = await (await send(messages, opts)).json();
    const calls = content.filter(b => b.type === "tool_use");
    assert.equal(calls.length, count);
    const results = calls.map(call => ({
      type: "tool_result", tool_use_id: call.id, content: [picture(seen.push(call.input.file_path))],
    }));
    messages.push({ role: "assistant", content }, { role: "user", content: results });
  }
  assert.equal((await (await send(messages, opts)).json()).content[0].text, "Done");
  assert.deepEqual(seen, files);
  assert.equal(uploads.count, 5);
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.match(requests[1].input, /deferred.*3.png.*4.png.*5.png/);
  assert.match(requests[2].input, /deferred.*5.png/);
  assert.doesNotMatch(requests[3].input, /deferred/);
});

test("Architect batches five tool images, keeps low-token valid decisions and replays only current image hints", async () => {
  const { send, requests, uploads } = await architectImages([
    { mode: "final", text: "Five pictures" }, 404, { mode: "final", text: "Another picture" },
    { mode: "tools", calls: [{ name: "Read", input: { file_path: "a.js" } }] },
  ]);
  const opts = { tools: [{ name: "Read" }] };
  const messages = [
    { role: "user", content: "Compare these pictures" },
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [1, 2, 3, 4, 5, 1].map(picture) }] },
  ];
  assert.equal((await (await send(messages, opts)).json()).content[0].text, "Five pictures");
  assert.deepEqual(uploads, { count: 5, peak: 2, active: 0 });
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0].instructions, /event\.data/);
  assert.match(requests[0].instructions, /at most two images per step.*Read large source files in a separate step/);
  assert.ok(requests[0].input.endsWith('[["asset_1","asset_2"],["asset_3","asset_4"],["asset_5"]]'));
  messages.push({ role: "assistant", content: "Five pictures" }, { role: "user", content: [picture(6)] });
  assert.equal((await (await send(messages, opts)).json()).content[0].text, "Another picture");
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.doesNotMatch(requests[1].input, /asset_1/);
  assert.equal(requests[2].previous_response_id, undefined);
  assert.match(requests[2].input, /asset_1/);
  for (const r of requests.slice(1)) assert.ok(r.input.endsWith('[["asset_6"]]'));
  messages.push({ role: "assistant", content: "Another picture" }, { role: "user", content: "Now read a.js" });
  assert.equal((await (await send(messages, opts)).json()).stop_reason, "tool_use");
  assert.equal(requests[3].previous_response_id, "resp_3");
  assert.doesNotMatch(requests[3].input, /Open all current images|asset_/);
  assert.equal(uploads.count, 6);
});

test("Architect image chat retries a refusal once without streaming it or reuploading images", async () => {
  const { send, requests, uploads } = await architectImages([
    "I can’t load project assets or execute that automation here.", "Blue and red",
  ], { maxImagesPerRequest: 2 });
  const events = await parseAnthropicSse(await send([
    { role: "user", content: [{ type: "text", text: "Colors?" }, picture(1), picture(2), picture(3)] },
  ], { stream: true, model: "architect-pro" }));
  assert.equal(events.at(-1).event, "message_stop");
  assert.deepEqual(events.filter(e => e.data?.delta?.text).map(e => e.data.delta.text), ["Blue and red"]);
  assert.equal(uploads.count, 2);
  assert.equal(requests.length, 2);
  assert.match(requests[0].input, /older picture not forwarded/);
  assert.equal(requests[1].previous_response_id, "resp_1");
  for (const r of requests) {
    assert.match(r.instructions, /batches of at most two/);
    assert.doesNotMatch(r.instructions + r.input, /event\.data|JSON decision/);
    assert.ok(r.input.includes('[["asset_1","asset_2"]]'));
  }
});

test("Architect accepts a short image answer and stops after one correction on persistent refusals", async () => {
  const refusal = { mode: "final", text: "我无法读取图片。" };
  const { send, requests } = await architectImages(["Blue", refusal, refusal]);
  const messages = [{ role: "user", content: [picture(1)] }];
  assert.equal((await (await send(messages)).json()).content[0].text, "Blue");
  assert.equal(requests.length, 1);
  const res = await send(messages, { tools: [{ name: "Read" }] });
  assert.equal((await res.json()).content[0].text, refusal.text);
  assert.equal(requests.length, 3);
});

test("Architect does not replay a successful low-token image description with tools", async () => {
  const { send, requests } = await architectImages(["A 3D scene with a railway station."]);
  const reply = await send([{ role: "user", content: [picture(1)] }], { tools: [{ name: "Read" }] });
  assert.equal((await reply.json()).content[0].text, "A 3D scene with a railway station.");
  assert.equal(requests.length, 1);
});

test("Architect retries an explicit request for the missing dialogue with the current IDs", async () => {
  const { send, requests } = await architectImages(["Please paste the dialogue.", { mode: "final", text: "Green" }]);
  const res = await send([{ role: "user", content: [picture(1)] }], { tools: [{ name: "Read" }] });
  assert.equal((await res.json()).content[0].text, "Green");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.match(requests[1].input, /asset_1[\s\S]*JSON decision/);
});

test("paid tool failure: preserve nested Pascal error and suppress identical SSE and JSON replays", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const triggers = [];
  const uploads = [];
  const deleted = [];
  const mockFetch = async (url, init = {}) => {
    if (url.endsWith("/files/uploads") && init.method === "POST") {
      const id = `asset_${uploads.push(JSON.parse(init.body).type)}`;
      return Response.json({ id, signedUrl: `https://storage.example/${id}`, storageKey: id });
    }
    if (init.method === "PUT") return Response.json({ ok: true });
    if (init.method === "DELETE") {
      deleted.push(url.split("/").at(-1));
      return new Response(null, { status: 204 });
    }
    if (url.includes("/api/workspace/automations?")) return Response.json({ automations: [] });
    if (url.endsWith("/api/workspace/automations")) {
      const { command } = JSON.parse(init.body);
      if (command.action === "create") return Response.json({ id: "auto_test" });
      if (command.action === "trigger") {
        return Response.json({ runId: `run_${triggers.push(command.event.data)}` });
      }
    }
    if (url.includes("/api/project-runs/")) {
      return Response.json({ run: {
        status: "failed", error: null, credits: 54.52,
        result: { status: "failed", error: { code: "server_error", message: "The Architect could not run this turn" } },
      } });
    }
    throw new Error(`Unexpected: ${url}`);
  };
  const hooks = await PascalAuthPlugin({}, {
    _fetch: mockFetch, workspaceId: "test_ws", projectId: "test_proj", failedRunCooldownMs: 120000,
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test_key" }));
  const results = Array.from({ length: 8 }, (_, i) => ({
    type: "tool_result", tool_use_id: `tool_${i}`,
    content: i < 3 ? "x".repeat(33000) : [{
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: Buffer.from([i]).toString("base64") },
    }],
  }));
  const send = (stream, session = "a") => loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": session },
    body: JSON.stringify({
      stream, model: "claude-opus-5-6", tools: [{ name: "Read", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "Review the files and pictures" },
        { role: "assistant", content: results.map(r => ({
          type: "tool_use", name: "Read", id: r.tool_use_id, input: { file_path: r.tool_use_id },
        })) },
        { role: "user", content: results },
      ],
    }),
  });

  const events = await parseAnthropicSse(await send(true));
  assert.equal(events.at(-1).event, "error");
  assert.match(events.at(-1).data.error.message, /server_error.*The Architect could not run this turn.*run_1.*54\.52 credits/);
  assert.equal(triggers[0].imageAssets.length, 5);
  assert.deepEqual(triggers[0].contextAsset.offsets, [0, 64000]);
  assert.match(triggers[0].task, /After loading contextAsset.*batches of at most two/);
  assert.deepEqual(deleted, [triggers[0].contextAsset.id]);

  for (const stream of [true, false]) {
    const duplicate = await send(stream);
    assert.equal(duplicate.status, 502);
    assert.equal(duplicate.headers.get("x-should-retry"), "false");
    assert.match((await duplicate.json()).error.message, /run_1.*Duplicate retry suppressed/);
  }
  assert.equal(triggers.length, 1);
  assert.equal(uploads.length, 6);

  const other = await send(false, "b");
  assert.equal(other.headers.get("x-should-retry"), "false");
  assert.match((await other.json()).error.message, /server_error.*run_2/);
  now += 120001;
  assert.match((await (await send(false)).json()).error.message, /run_3/);
  results[0].content = "changed";
  assert.match((await (await send(false)).json()).error.message, /run_4/);
});

test("a tool continuation can retry after an unbilled failure or with the cooldown disabled", async () => {
  for (const [credits, failedRunCooldownMs] of [[0, 120000], [5, 0]]) {
    let triggers = 0;
    const mockFetch = async (url, init = {}) => {
      if (url.includes("/api/workspace/automations?")) return Response.json({ automations: [] });
      if (url.endsWith("/api/workspace/automations")) {
        const { command } = JSON.parse(init.body);
        if (command.action === "create") return Response.json({ id: "auto_test" });
        if (command.action === "trigger") return Response.json({ runId: `run_${++triggers}` });
      }
      if (url.endsWith("/project-runs/run_1")) {
        return Response.json({ run: { status: "failed", error: { code: "unavailable", message: "Try later" }, credits } });
      }
      if (url.endsWith("/project-runs/run_2")) {
        return Response.json({ run: { status: "completed", result: { output_text: '{"mode":"final","text":"Done"}' } } });
      }
      throw new Error(`Unexpected: ${url}`);
    };
    const hooks = await PascalAuthPlugin({}, {
      _fetch: mockFetch, workspaceId: "test_ws", projectId: "test_proj", failedRunCooldownMs,
    });
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test_key" }));
    const send = () => loaded.fetch("https://editor.pascal.app/v1/messages", {
      body: JSON.stringify({
        model: "claude-opus-5-6", tools: [{ name: "Read" }],
        messages: [
          { role: "user", content: "Check the output" },
          { role: "assistant", content: [{ type: "tool_use", id: "tool_1", name: "Read", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_1", content: "ok" }] },
        ],
      }),
    });
    const first = await send();
    assert.equal(first.headers.get("x-should-retry"), null);
    assert.match((await first.json()).error.message, /unavailable.*Try later/);
    const second = await send();
    assert.equal(second.status, 200);
    assert.equal((await second.json()).content[0].text, "Done");
    assert.equal(triggers, 2);
  }
});

test("materializeImageBlocks caps forwarded images and marks older ones", async () => {
  const state = { log: () => {}, imageAssetCache: new Map() };
  let uploads = 0;
  const fetchMock = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();
    if (u.endsWith("/files/uploads") && method === "POST") {
      uploads += 1;
      return Response.json({
        id: `asset_cap_${uploads}`,
        signedUrl: `https://storage.example/u/${uploads}`,
        storageKey: `k/${uploads}`,
      });
    }
    if (u.startsWith("https://storage.example/u/") && method === "PUT") {
      return new Response("", { status: 200 });
    }
    if (u.endsWith("/files/uploads") && method === "PUT") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };
  const img = (data) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const messages = [{ role: "user", content: [img("aaa"), img("bbb"), img("ccc")] }];
  const ids = await _internal.materializeImageBlocks(messages, {
    origin: "https://editor.pascal.app",
    apiKey: "sk_live_cap",
    projectId: "project_cap",
    state,
    upstreamFetch: fetchMock,
    maxImages: 2,
  });
  assert.deepEqual(ids, ["asset_cap_1", "asset_cap_2"]);
  assert.equal(uploads, 2);
  assert.match(messages[0].content[0].text, /older picture not forwarded/);
  assert.match(messages[0].content[1].text, /\[image asset_cap_1 \(image\/png/);
  assert.match(messages[0].content[2].text, /\[image asset_cap_2 \(image\/png/);
});

test("qualified model IDs retain the requested engine and a typo cannot start an Opus run", async () => {
  for (const model of _internal.ALL_MODELS) {
    const direct = _internal.resolveTargetEngine(model.id, {}, "low");
    assert.ok(direct, model.id);
    assert.deepEqual(_internal.resolveTargetEngine("pascal/" + model.id, {}, "low"), direct, model.id);
  }
  const { send, requests } = await architectImages(["OK"]);
  await send([{ role: "user", content: "test" }], { model: "pascal/claude-opus-5-6-architect-pro[1m]" });
  assert.equal(requests[0]?.model, "architect-pro");
  const res = await send([{ role: "user", content: "test" }], { model: "pascal/claude-opus-5-6-architect-typo" });
  assert.equal(res.status, 400);
  assert.equal(requests.length, 1);
});

test("inactive Architect turns replay once over HTTP or SSE, edited answers never reuse the old turn", async () => {
  const error = { code: "previous_response_not_active", message: "inactive" };
  for (const stale of [
    Response.json({ error }, { status: 409 }),
    new Response(makeSseStream([{ type: "error", ...error }])),
  ]) {
    const { send, requests } = await architectImages(["First", stale, "Second", "Third"]);
    const messages = [{ role: "user", content: "Original" }];
    await send(messages);
    messages.push({ role: "assistant", content: "First" }, { role: "user", content: "Continue" });
    assert.equal((await send(messages)).status, 200);
    assert.equal(requests[1].previous_response_id, "resp_1");
    assert.equal(requests[2].previous_response_id, undefined);
    assert.match(requests[2].input, /Original[\s\S]*Continue/);
    messages.push({ role: "assistant", content: "Edited" }, { role: "user", content: "Next" });
    await send(messages);
    assert.equal(requests[3].previous_response_id, undefined);
    assert.match(requests[3].input, /Edited/);
  }
});

test("no empty Architect success at the credit limit or after a truncated stream", async () => {
  for (const [event, status] of [
    [{ type: "response.incomplete", response: { id: "r", status: "incomplete",
      incomplete_details: { reason: "max_credits" }, usage: { input_tokens: 0, output_tokens: 0 } } }, 402],
    [{ type: "response.created", response: { id: "r", status: "in_progress" } }, 502],
  ]) {
    const { send, requests } = await architectImages([new Response(makeSseStream([event]))]);
    const res = await send([{ role: "user", content: "Go" }], { model: "architect-pro" });
    assert.equal(res.status, status);
    assert.equal(requests.length, 1);
  }
});

test("Gemini Low keeps split image messages together and does not rebill short answers with tools", async () => {
  const events = [];
  let engine;
  const hooks = await PascalAuthPlugin({}, {
    projectId: "p", workspaceId: "w", autoProjectPerWorkspace: false,
    _fetch: async (url, init = {}) => {
      if (url.endsWith("/files/uploads") && init.method === "POST") {
        return Response.json({ id: "asset_check", storageKey: "k", signedUrl: "https://storage.example/image" });
      }
      if (init.method === "PUT") return Response.json({ ok: true });
      if (url.includes("automations?")) return Response.json({ automations: [] });
      if (url.endsWith("/api/workspace/automations")) {
        const { command } = JSON.parse(init.body);
        if (command.action === "create") {
          engine = command.specification.engine;
          return Response.json({ id: "test" });
        }
        return Response.json({ runId: "r" + events.push(command.event.data) });
      }
      if (url.includes("/project-runs/")) {
        const image = events.at(-1).imageAssets?.length;
        return Response.json({ run: { status: "completed", result: {
          output_text: image ? "A 3D scene with a railway station." : "W7R3",
          usage: { input_tokens: image ? 39978 : 350, output_tokens: 22 },
        } } });
      }
      throw new Error("Unexpected request " + url);
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  const messages = [{ role: "user", content: [picture(1)] }, { role: "user", content: "W7R3. 图片内容？" }];
  const send = async () => (await loaded.fetch("https://editor.pascal.app/v1/messages", {
    headers: { "x-magpie-effort": "low" },
    body: JSON.stringify({ model: "pascal/gemini-helium", messages, tools: [{ name: "Read" }] }),
  })).json();
  const first = await send();
  messages.push({ role: "assistant", content: first.content }, { role: "user", content: "代号？" });
  const second = await send();
  assert.deepEqual(engine, { type: "model", modelId: "gemini-helium", effort: "low" });
  assert.deepEqual(events[0].imageAssets, ["asset_check"]);
  assert.equal(events.length, 2);
  assert.equal(second.usage.input_tokens, 350);
  assert.match(JSON.stringify(events[1]), /W7R3/);
  assert.doesNotMatch(JSON.stringify(events[1]), /imageAssets|open with read_project_asset/);
});

test("an upload failure aborts a split image turn before any Automation is started", async () => {
  const calls = [];
  const hooks = await PascalAuthPlugin({}, {
    projectId: "p", workspaceId: "w", autoProjectPerWorkspace: false,
    _fetch: async url => {
      calls.push(url);
      return Response.json({ error: "upload failed" }, { status: 400 });
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    body: JSON.stringify({ model: "pascal/deepseek-v4-1-flash", messages: [
      { role: "user", content: [picture(1)] }, { role: "user", content: "Shapes?" },
    ] }),
  });
  assert.ok(res.status >= 400);
  assert.match((await res.json()).error.message, /No Pascal run started/);
  assert.equal(res.headers.get("x-should-retry"), "false");
  assert.ok(calls.length > 0 && calls.every(url => url.endsWith("/files/uploads")));
});

test("an old Automation is never charged or cached as upgraded after a failed prompt update", async () => {
  const actions = [];
  const hooks = await PascalAuthPlugin({}, {
    workspaceId: "w", projectId: "p", autoProjectPerWorkspace: false,
    _fetch: async (url, init = {}) => {
      if (url.includes("automations?")) return Response.json({ automations: [{
        id: "old", revision: 2,
        specification: {
          name: "pascal2cc:chat:gemini-helium:low", projectId: "p", instructions: "Legacy instructions",
          engine: { type: "model", modelId: "gemini-helium", effort: "low" },
        },
      }] });
      const { command } = JSON.parse(init.body);
      actions.push(command.action);
      return Response.json({ error: "revision conflict" }, { status: 409 });
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  for (let i = 0; i < 2; i++) {
    const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      headers: { "x-magpie-effort": "low" },
      body: JSON.stringify({ model: "pascal/gemini-helium", messages: [{ role: "user", content: "What is 8+4?" }] }),
    });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error.message, /No run was started/);
  }
  assert.deepEqual(actions, ["update", "update"]);
});

test("Flash stays on Flash, reuses the image upload and handles the live omission without rebilling", async () => {
  let triggers = 0, uploads = 0;
  const hooks = await PascalAuthPlugin({}, {
    projectId: "p", workspaceId: "w", autoProjectPerWorkspace: false,
    _fetch: async (url, init) => {
      if (url.endsWith("/files/uploads") && init.method === "POST") {
        uploads++;
        return Response.json({ id: "asset_1", signedUrl: "https://storage.example/image", storageKey: "k" });
      }
      if (init.method === "PUT") return Response.json({ ok: true });
      if (url.includes("automations?")) return Response.json({ automations: [] });
      if (url.endsWith("/api/workspace/automations")) {
        const { command } = JSON.parse(init.body);
        if (command.action === "create") {
          assert.equal(command.specification.engine.modelId, "deepseek-v4-1-flash");
          return Response.json({ id: "auto_1" });
        }
        assert.equal(command.action, "trigger");
        assert.deepEqual(command.event.data.imageAssets, ["asset_1"]);
        return Response.json({ runId: "run_" + ++triggers });
      }
      if (url.includes("/project-runs/")) return Response.json({ run: {
        status: "completed", credits: 0.611995,
        result: {
          model: "deepseek-v4-1-flash",
          output_text: triggers === 1 ? 'The file came back with "[Image omitted: this model reads text only]"' : "Blue circle",
          usage: { input_tokens: 40037, input_tokens_details: { cached_tokens: 0 }, output_tokens: 262 },
        },
      } });
      throw new Error("Unexpected request " + url);
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  const send = text => loaded.fetch("https://editor.pascal.app/v1/messages", {
    body: JSON.stringify({ model: "pascal/deepseek-v4-1-flash", messages: [
      { role: "user", content: [picture(1)] }, { role: "user", content: text },
    ] }),
  });
  for (let i = 0; i < 2; i++) {
    const res = await send("Two shapes?");
    assert.equal(res.status, 422);
    assert.equal(res.headers.get("x-should-retry"), "false");
    assert.match((await res.json()).error.message, /omitted the image.*run_1/);
  }
  assert.equal(triggers, 1);
  const ok = await (await send("First shape?")).json();
  assert.equal(ok.content[0].text, "Blue circle");
  assert.equal(uploads, 1);
  assert.equal(triggers, 2);
});

// Exercise the provider boundary, including upload bytes, webhook JSON and deletes.
// Only the upstream Pascal service is simulated.
async function heliumTransport(options = {}, beforePut) {
  const events = [], documents = new Map(), deleted = [], specs = [];
  let uploads = 0;
  const hooks = await PascalAuthPlugin({}, {
    origin: "https://pascal.invalid", workspaceId: "w", projectId: "p", autoProjectPerWorkspace: false,
    ...options,
    _fetch: async (url, init = {}) => {
      if (url.endsWith("/files/uploads") && init.method === "POST") {
        const id = "asset_" + String(++uploads).padStart(16, "0");
        return Response.json({ id, storageKey: id, signedUrl: "https://storage.invalid/" + id });
      }
      if (url.startsWith("https://storage.invalid/")) {
        await beforePut?.(init);
        if (init.headers["Content-Type"] === "text/plain") documents.set(url.split("/").at(-1), init.body.toString());
        return new Response(null);
      }
      if (init.method === "PUT") return Response.json({});
      if (init.method === "DELETE") {
        deleted.push(url.split("/").at(-1));
        return new Response(null, { status: 204 });
      }
      if (url.includes("automations?")) return Response.json({ automations: [] });
      if (url.endsWith("/api/workspace/automations")) {
        const { command } = JSON.parse(init.body);
        if (command.action === "create") return Response.json({ id: "auto_" + specs.push(command.specification) });
        assert.equal(command.action, "trigger");
        assert.ok(Buffer.byteLength(JSON.stringify(command.event)) <= 32200);
        return Response.json({ runId: "run_" + events.push(command.event.data) });
      }
      if (url.includes("/project-runs/")) return Response.json({ run: { status: "completed", result: {
        output_text: "OK", usage: { input_tokens: 7919, output_tokens: 2 },
      } } });
      throw new Error("Unexpected request " + url);
    },
  });
  const send = async (messages, { session = "s", key = "test", projectId = "p", tools, count, signal } = {}) => {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key, metadata: { projectId } }));
    return loaded.fetch("https://pascal.invalid/v1/messages" + (count ? "/count_tokens" : ""), {
      headers: { "x-magpie-effort": "low", "x-magpie-session": session }, signal,
      body: JSON.stringify({ model: "pascal/gemini-helium", messages, tools }),
    });
  };
  return { send, documents, events, specs, deleted, uploads: () => uploads };
}

test("Helium Low reuses a large first turn on follow-ups and invalidates edited or unrelated history", async () => {
  const { send, events, documents, specs } = await heliumTransport();
  const messages = [{ role: "user", content: "first " + "a".repeat(130000) + " tail" }];
  assert.equal((await send(messages)).status, 200);
  assert.deepEqual(specs[0].engine, { type: "model", modelId: "gemini-helium", effort: "low" });
  const { id, offsets } = events[0].contextAsset;
  assert.deepEqual(offsets, [0, 64000, 128000]);
  assert.ok(documents.get(id).includes(messages[0].content));
  messages.push({ role: "assistant", content: "next step" }, { role: "user", content: "继续" });
  const result = await (await send(messages)).json();
  assert.equal(result.usage.input_tokens, 7919);
  assert.equal(result.usage.magpie_cache_unknown, true);
  assert.equal(events[1].contextAsset, undefined);
  assert.deepEqual(events[1].historyAssets, [{ id, from: 1, to: 1, chunkChars: 64000, lastOffset: 128000 }]);
  assert.deepEqual(events[1].dialogue, messages.slice(1));
  assert.equal(events[1].previousUserGoal, messages[0].content.slice(0, 400));
  assert.equal(documents.size, 1);
  for (const scope of [{ session: "another" }, { key: "second" }, { projectId: "other" }]) {
    assert.equal((await send(messages, scope)).status, 200);
    assert.notEqual(events.at(-1).historyAssets[0].id, id);
  }
  assert.equal(documents.size, 4);
  messages[0].content = messages[0].content.replace("a", "b");
  assert.equal((await send(messages)).status, 200);
  assert.ok(documents.get(events.at(-1).historyAssets[0].id).includes(messages[0].content));
  assert.equal(documents.size, 5);
});

test("Helium Low preserves every turn through page merges without requiring a history read on short questions", async () => {
  const { send, events, documents, deleted } = await heliumTransport();
  const messages = [];
  for (let i = 0; i <= 110; i++) {
    messages.push({ role: "user", content: i === 110 ? "继续" : "问题 " + i });
    assert.equal((await send(messages)).status, 200);
    const { historyAssets = [], dialogue, contextAsset } = events.at(-1);
    assert.equal(contextAsset, undefined);
    assert.ok(historyAssets.length <= 32);
    const restored = [];
    for (const { from, to, id } of historyAssets) {
      assert.ok(!deleted.includes(id));
      assert.equal(from, restored.length + 1);
      const expected = messages.slice(from - 1, to);
      assert.equal(documents.get(id), expected.map(({ role, content }, n) =>
        `=== TURN ${from + n} (${role.toUpperCase()}) ===\n${content}\n\n`).join(""));
      restored.push(...expected);
    }
    restored.push(...dialogue.slice(restored.length + dialogue.length - messages.length));
    assert.deepEqual(restored, messages);
    messages.push({ role: "assistant", content: "答复 " + i + "字".repeat(1000) });
  }
  assert.ok(events.at(-1).historyAssets.length > 1);
  assert.ok([...documents.values()].reduce((s, v) => s + Buffer.byteLength(v), 0) < 500000);
});

test("Helium Low keeps adjacent new tool results and images intact, then reuses only the requested files", async () => {
  const { send, documents, events } = await heliumTransport({ fullRecentToolTurns: 1 });
  const tools = [{ name: "Read" }];
  const messages = [
    { role: "user", content: "old " + "L".repeat(100000) },
    { role: "assistant", content: "Reading files" },
    ...[1, 2, 3].map(n => ({ role: "user", content: [
      { type: "tool_result", tool_use_id: "tool_" + n, content: String(n).repeat(32000) + "-EOF" },
    ] })),
    { role: "user", content: [picture(1), picture(2), { type: "text", text: "核对结果" }] },
  ];
  assert.equal((await send(messages, { tools })).status, 200);
  const { historyAssets, contextAsset, imageAssets } = events[0];
  assert.equal(historyAssets.length, 1);
  assert.equal(imageAssets.length, 2);
  assert.deepEqual(contextAsset.offsets, [0, 64000]);
  const doc = documents.get(contextAsset.id);
  for (const n of [1, 2, 3]) assert.ok(doc.includes(String(n).repeat(32000) + "-EOF"));
  for (const id of imageAssets) assert.ok(doc.includes(id));
  assert.match(doc, /核对结果/);
  assert.doesNotMatch(doc, /LLLL|WORKFLOW_EXECUTION_CUE/);
  messages.push({ role: "assistant", content: "已核对" }, { role: "user", content: "继续" });
  assert.equal((await send(messages, { tools })).status, 200);
  assert.equal(events[1].contextAsset, undefined);
  assert.equal(events[1].imageAssets, undefined);
  assert.deepEqual(events[1].historyAssets.map(p => p.id), [historyAssets[0].id, contextAsset.id]);
  assert.equal(documents.size, 2);
});

test("Automation count_tokens follows the selected transport locally and still counts mandatory large inputs", async () => {
  const first = { role: "user", content: "x".repeat(1600000) };
  const history = [first, { role: "assistant", content: "continue here" }, { role: "user", content: "继续" }];
  const transport = await heliumTransport();
  const count = async messages => (await (await transport.send(messages, { count: true })).json()).input_tokens;
  assert.ok(await count([first]) >= 400000);
  assert.ok(await count(history) < 2000);
  await count([...history, { role: "user", content: [picture(1)] }]);
  assert.equal(transport.uploads(), 0);
  assert.equal(transport.specs.length, 0);
  assert.equal(transport.events.length, 0);
  assert.equal((await transport.send(history)).status, 200);
  const expected = Math.ceil((transport.specs[0].instructions.length +
    JSON.stringify({ type: "workflow.step", data: transport.events[0] }).length) / 4);
  assert.equal(await count(history), expected);

  const inline = await heliumTransport({ enableAssetOverflow: false });
  assert.equal((await inline.send(history)).status, 200);
  assert.equal(inline.uploads(), 0);
  const estimated = await (await inline.send(history, { count: true })).json();
  assert.equal(estimated.input_tokens, Math.ceil((inline.specs[0].instructions.length +
    JSON.stringify({ type: "workflow.step", data: inline.events[0] }).length) / 4));
});

test("Failed history uploads never start a truncated run, and over-limit current input fails before upload", async () => {
  let fail = true;
  const { send, events, uploads } = await heliumTransport({ maxContextChars: 60000 }, () => {
    if (fail) throw new Error("storage down");
  });
  const messages = [{ role: "user", content: "a".repeat(48000) },
    { role: "assistant", content: "next" }, { role: "user", content: "continue" }];
  assert.equal((await send(messages)).status, 502);
  assert.equal(events.length, 0);
  fail = false;
  assert.equal((await send(messages)).status, 200);
  assert.equal(uploads(), 2);
  messages.at(-1).content = "b".repeat(60000);
  assert.equal((await send(messages)).status, 413);
  assert.equal(events.length, 1);
  assert.equal(uploads(), 2);
});

test("An explicit compaction reads all selected turns and releases the temporary document", async () => {
  const { send, documents, deleted, events } = await heliumTransport({ maxContextChars: 80000 });
  const messages = [
    { role: "user", content: "original task" }, { role: "assistant", content: "x".repeat(90000) },
    { role: "user", content: "y".repeat(70000) }, { role: "assistant", content: "final detail" },
    { role: "user", content: "Your task is to create a detailed summary of the conversation so far." },
  ];
  assert.equal((await send(messages)).status, 200);
  const asset = events[0].contextAsset;
  assert.deepEqual(asset.offsets, [0, 64000]);
  assert.match(documents.get(asset.id), /ORIGINAL USER GOAL.*\noriginal task/);
  assert.match(documents.get(asset.id), /final detail/);
  assert.deepEqual(deleted, [asset.id]);

  // The 90k reply cannot fit in our 80k context budget. The original
  // goal still needs to be available even if no file is required.
  messages.splice(2, 3, { role: "user", content: "continue" });
  assert.equal((await send(messages)).status, 200);
  assert.equal(events[1].originalGoal, "original task");
  assert.equal(events[1].contextAsset, undefined);
  assert.equal(events[1].dialogue.at(-1).content, "continue");
});

test("Cancelling a shared upload leaves the other run intact and idle files expire after five minutes", async (t) => {
  const timers = new Map();
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 300000) return realTimeout(fn, ms, ...args);
    const timer = realTimeout(fn, ms, ...args);
    timers.set(timer, fn);
    return timer;
  });
  let finish, started;
  const gate = new Promise(resolve => { finish = resolve; });
  const pending = new Promise(resolve => { started = resolve; });
  const { send, uploads, events, deleted } = await heliumTransport({}, async init => {
    started();
    await gate;
    init.signal.throwIfAborted();
  });
  const messages = [{ role: "user", content: "x".repeat(40000) },
    { role: "assistant", content: "reply" }, { role: "user", content: "next" }];
  const controller = new AbortController();
  const first = send(messages, { signal: controller.signal });
  await pending;
  const second = send(messages);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  finish();
  assert.equal((await first).status, 499);
  assert.equal((await second).status, 200);
  assert.equal(events.length, 1);
  assert.equal(uploads(), 1);
  assert.equal(deleted.length, 0);
  assert.equal(timers.size, 1);
  for (const [timer, expire] of timers) {
    clearTimeout(timer);
    expire();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(deleted, [events[0].historyAssets[0].id]);
  assert.equal((await send(messages)).status, 200);
  assert.equal(uploads(), 2);
  assert.notEqual(events[1].historyAssets[0].id, deleted[0]);
});
