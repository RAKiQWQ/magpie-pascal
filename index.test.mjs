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
  assert.equal(Object.keys(p.models).length, 10);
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

  // show_all_models off -> 10 models
  const modelsOff = await hooks.provider.models(p, { auth: { type: "api", key: "sk_live_test" } });
  assert.equal(Object.keys(modelsOff).length, 10);
  assert.equal(modelsOff["claude-opus-5-6"].api.npm, "@ai-sdk/anthropic");
  assert.equal(modelsOff["claude-opus-5-6"].capabilities.attachment, true);
  assert.equal(modelsOff["claude-opus-5-6"].capabilities.input.image, true);

  // show_all_models on -> entire catalog
  const hooksAll = await PascalAuthPlugin({
    magpie: makeMockMagpie({ show_all_models: true }),
  });
  const modelsOn = await hooksAll.provider.models(p, { auth: { type: "api", key: "sk_live_test" } });
  assert.equal(Object.keys(modelsOn).length, _internal.ALL_MODELS.length);
  assert.ok(modelsOn["gpt-6-3-astra"]);
  assert.ok(modelsOn["gemini-4-neon"]);
  assert.ok(modelsOn["architect-medium"]);

  // chat.headers propagates sessionID
  const hdrOut = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "pascal" }, sessionID: "sess-123" }, hdrOut);
  assert.equal(hdrOut.headers["x-pascal-session"], "sess-123");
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

  // Housekeeping cannot approve a local action.
  for (const system of ["Respond with <block>no</block> if allowed.", "Output <severity>N</severity>."]) {
    assert.deepEqual(_internal.detectInternalHousekeeping({
      system, messages: [{ role: "user", content: "<transcript>ls</transcript>" }],
    }), { kind: "permission_check", unsupported: true });
  }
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

test("Saved Automation flow: 429 slot rotation, scene refusal recovery, SSE output, and asset overflow cleanup", async () => {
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
      // Run 2 explicitly refuses the local action.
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
  assert.deepEqual(responseCalls[2].body.input.map(m => m.content), ["Hi", "Hello world!", "Next question"]);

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

test("Image input: uploads image blocks as Pascal project assets, injects read_project_asset markers, caches, and retries an explicit image refusal", async () => {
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
      // First attempt explicitly reports that it cannot see the image.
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
            usage: { input_tokens: 25000, output_tokens: 20 },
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

  // Only an explicit refusal should cause the second trigger.
  assert.equal(triggers.length, 2);
  for (const event of triggers) {
    assert.deepEqual(event.data.imageAssets, ["asset_img_1"]);
    assert.match(event.data.task, /^First open every event\.data\.imageAssets id with read_project_asset\./);
    const newest = event.data.dialogue[event.data.dialogue.length - 1];
    assert.match(newest.content, /\[image asset_img_1 \(image\/png, \d+ KB\): open with read_project_asset\]/);
  }
  assert.equal(createdInstructions.length, 1);
  assert.match(createdInstructions[0], /data\.imageAssets.*read_project_asset in batches of at most two/);
  assert.match(createdInstructions[0], /at most two images per step/);
  assert.match(createdInstructions[0], /Read large source files in a separate step/);
  assert.match(createdInstructions[0], /data\.contextAsset.*read_project_asset/);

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
    _fetch: mockFetch, workspaceId: "test_ws", projectId: "test_proj", nativeImages: false, ...options,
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
  assert.ok(requests[0].input.at(-1).content.endsWith('[["asset_1","asset_2"],["asset_3","asset_4"],["asset_5"]]'));
  messages.push({ role: "assistant", content: "Five pictures" }, { role: "user", content: [picture(6)] });
  assert.equal((await (await send(messages, opts)).json()).content[0].text, "Another picture");
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.doesNotMatch(requests[1].input, /asset_1/);
  assert.equal(requests[2].previous_response_id, undefined);
  assert.match(JSON.stringify(requests[2].input), /asset_1/);
  for (const r of requests.slice(1)) assert.ok((typeof r.input === "string" ? r.input : r.input.at(-1).content).endsWith('[["asset_6"]]'));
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

test("Architect corrects a missing-dialogue response with the current image IDs", async () => {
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

// Exercise the provider boundary so a fallback to Saved Automations fails the test.
async function responsesHarness(replies = [], options = {}) {
  const requests = [];
  const logs = [];
  const hooks = await PascalAuthPlugin({ client: { app: { log: ({ body }) => logs.push(body.message) } } }, {
    workspaceId: "test_ws", projectId: "test_proj", autoProjectPerWorkspace: false,
    ...options,
    _fetch: async (url, init) => {
      assert.ok(url.endsWith("/api/v1/responses"), url);
      const payload = JSON.parse(init.body);
      requests.push(payload);
      const reply = replies.shift() ?? {};
      if (reply instanceof Response) return reply;
      const response = {
        model: payload.model, id: "resp_" + requests.length, status: "completed",
        output_text: "OK", usage: { input_tokens: 527844, output_tokens: 7 }, ...reply,
      };
      return new Response(makeSseStream([{ type: "response.completed", response }]));
    },
  });
  const { fetch } = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  const send = (messages, overrides = {}) => fetch("https://editor.pascal.app/v1/messages", {
    method: "POST", headers: { "x-magpie-session": "a", "x-magpie-effort": "medium" },
    body: JSON.stringify({ model: "pascal/claude-opus-5-6-architect-pro", messages, ...overrides }),
  });
  return { requests, send, logs };
}

test("qualified and legacy tiers pin the API model and effort despite a medium client default", async () => {
  const { requests, send } = await responsesHarness();
  const messages = [{ role: "user", content: "render" }];
  for (const tier of ["low", "medium", "high", "pro"]) {
    for (const prefix of ["pascal/", "pascal/claude-opus-5-6-", "pascal-", ""]) {
      const model = prefix + "architect-" + tier + "[1m]";
      assert.equal((await send(messages, { model })).status, 200);
      assert.equal(requests.at(-1).model, "architect-" + tier);
      assert.equal(requests.at(-1).reasoning.effort, tier);
    }
  }
  assert.equal(_internal.resolveTargetEngine("pascal/architect", {}, "max").modelId, "architect-pro");
  assert.equal(_internal.resolveTargetEngine("pascal/gpt-6-3-astra@1m", {}).modelId, "gpt-6-3-astra");
  for (const model of ["pascal/claude-opus-5-6-architect-typo", "vendor/opus", "unknown", null]) {
    assert.equal((await send(messages, { model })).status, 400);
  }
  assert.equal(requests.length, 16);
});

test("real client envelope: Git reminders vanish, attachments stay native, continuations only send new input", async () => {
  const { send, requests, logs } = await responsesHarness();
  const reminder = text => ({ type: "text", text: "<system-reminder># gitStatus\nCurrent branch: " + text + "</system-reminder>" });
  const messages = [
    { role: "user", content: [reminder("private-branch")] },
    { role: "user", content: [picture(1), { type: "text", text: "Polish the model" }, picture(2)] },
  ];
  const first = await (await send(messages)).json();
  assert.equal(first.usage.input_tokens, 527844);
  assert.equal(first.usage.magpie_cache_unknown, true);
  assert.equal(requests[0].input[0].content.filter(b => b.type === "input_image").length, 2);
  assert.match(requests[0].input[0].content[0].text, /Polish the model/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /gitStatus|private-branch|USER TURN|read_project_asset/);
  messages[0].content = [reminder("changed")];
  messages.push({ role: "assistant", content: first.content }, {
    role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [picture(3)] }],
  });
  assert.equal((await send(messages)).status, 200);
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.equal(requests[1].input[0].content[1].image_url, "data:image/png;base64,Aw==");
  assert.doesNotMatch(JSON.stringify(requests[1]), /Polish the model|AQ==|Ag==/);
  assert.ok(logs.some(l => l.includes('"deltaMode":true') && l.includes('"imageCount":1')));
  assert.doesNotMatch(logs.join(" "), /data:image|Polish the model|private-branch/);
});

test("inactive conversation replays once with roles preserved, edited assistant history invalidates the delta", async () => {
  const stale = Response.json({ error: { code: "previous_response_not_active" } }, { status: 409 });
  const { requests, send } = await responsesHarness([{}, stale, {}]);
  const messages = [{ role: "user", content: "start" }];
  await send(messages);
  messages.push({ role: "assistant", content: "OK" }, { role: "user", content: "next" });
  assert.equal((await send(messages)).status, 200);
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.equal(requests[2].previous_response_id, undefined);
  assert.deepEqual(requests[2].input, messages);
  messages.push({ role: "assistant", content: "edited" }, { role: "user", content: "continue" });
  await send(messages);
  assert.deepEqual(requests[3].input, messages);
  assert.equal(requests[3].previous_response_id, undefined);
});

test("tier mismatch, interrupted stream and ambiguous POST failure do not create another paid turn", async () => {
  for (const [reply, expected] of [
    [{ model: "architect-medium" }, /model_mismatch/],
    [new Response(makeSseStream([{ type: "response.created", response: { id: "partial" } }])), /without a completed/],
    [new Response("bad gateway", { status: 502 }), /bad gateway/],
  ]) {
    const { requests, send } = await responsesHarness([reply]);
    const res = await send([{ role: "user", content: "go" }]);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error.message, expected);
    assert.equal(requests.length, 1);
  }
});

test("replay respects one full tool turn, the native image cap and explicit input limits", async () => {
  const { requests, send } = await responsesHarness([], { maxImagesPerRequest: 1, maxContextChars: 32000 });
  const result = content => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] });
  const messages = [result("x".repeat(2000) + "old-tail"), { role: "assistant", content: "OK" },
    result([{ type: "text", text: "y".repeat(2000) + "current-tail" }, picture(1), picture(2)])];
  await send(messages);
  const input = JSON.stringify(requests[0].input);
  assert.doesNotMatch(input, /old-tail|AQ==/);
  assert.match(input, /current-tail/);
  assert.match(input, /Ag==/);
  assert.equal((await send([result("z".repeat(33000))])).status, 413);
  assert.equal(requests.length, 1);
});

test("live Pro max_credits response is a budget error, never an empty successful reply", async () => {
  const { send, requests } = await responsesHarness([{
    model: "architect-pro", reasoning: { effort: "xhigh" }, status: "incomplete",
    incomplete_details: { reason: "max_credits" }, output_text: "",
    usage: { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } },
  }], { architectProMaxCredits: 50 });
  const r = await send([{ role: "user", content: [picture(1)] }]);
  assert.equal(r.status, 402);
  assert.match((await r.json()).error.message, /max_credits/);
  assert.equal(requests[0].metadata.pascal_max_credits, "50");
  assert.equal(requests.length, 1);
});

test("The explicit hybrid route sends images to High and only text to Flash", async () => {
  const log = [];
  const hooks = await PascalAuthPlugin({}, {
    projectId: "p", workspaceId: "w", autoProjectPerWorkspace: false,
    _fetch: async (url, init) => {
      const body = init.body && JSON.parse(init.body);
      if (url.endsWith("/api/v1/responses")) {
        log.push(body.model);
        assert.equal(body.reasoning.effort, "high");
        assert.equal(body.input[0].content[1].type, "input_image");
        return new Response(makeSseStream([{ type: "response.completed", response: {
          model: "architect-high", id: "img_1", status: "completed", output_text: "Blue circle and red triangle",
        } }]));
      }
      if (url.includes("automations?")) return Response.json({ automations: [] });
      if (body?.command.action === "create") {
        log.push(body.command.specification.engine.modelId);
        return Response.json({ automation: { id: "flash" } });
      }
      if (body?.command.action === "trigger") {
        assert.equal(body.command.id, "flash");
        const raw = JSON.stringify(body.command.event);
        assert.doesNotMatch(raw, /base64|imageAssets|data:image/);
        assert.match(raw, /Blue circle and red triangle/);
        return Response.json({ runId: "run" });
      }
      if (url.endsWith("project-runs/run")) return Response.json({ run: {
        status: "completed", id: "run", result: { model: "deepseek-v4-1-flash", output_text: "Red triangle" },
      } });
      throw new Error("Unexpected request " + url);
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  const messages = [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [picture(1)] }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "done" }] },
    { role: "user", content: "Shapes?" },
  ];
  const send = model => loaded.fetch("https://editor.pascal.app/v1/messages", {
    body: JSON.stringify({ model: "pascal/" + model, messages }),
  });
  const model = "deepseek-v4-1-flash-vision";
  const first = await (await send(model)).json();
  messages.push({ role: "assistant", content: first.content }, { role: "user", content: "Which is on the right?" });
  assert.equal((await (await send(model)).json()).content[0].text, "Red triangle");
  assert.deepEqual(log, ["architect-high", "deepseek-v4-1-flash"]);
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

test("Gemini Low: one run per short answer with CLI tools and no repeated image instruction", async () => {
  const events = [];
  let uploads = 0;
  const hooks = await PascalAuthPlugin({}, {
    projectId: "p", workspaceId: "w", autoProjectPerWorkspace: false,
    _fetch: async (url, init = {}) => {
      if (url.endsWith("/files/uploads") && init.method === "POST") {
        uploads++;
        return Response.json({ id: "asset_check", storageKey: "k", signedUrl: "https://storage.example/image" });
      }
      if (init.method === "PUT") return Response.json({ ok: true });
      if (url.includes("automations?")) return Response.json({ automations: [] });
      if (url.endsWith("/api/workspace/automations")) {
        const { command } = JSON.parse(init.body);
        if (command.action === "create") {
          assert.deepEqual(command.specification.engine, { type: "model", modelId: "gemini-helium", effort: "low" });
          return Response.json({ id: "helium" });
        }
        assert.equal(command.action, "trigger");
        return Response.json({ runId: "r" + events.push(command.event.data) });
      }
      if (url.includes("/project-runs/")) {
        const first = url.endsWith("/r1");
        return Response.json({ run: {
          id: first ? "r1" : "r2", status: "completed", result: {
            model: "gemini-helium",
            output_text: first ? "Green diamond, purple square, orange circle." : "W7R3, purple square",
            usage: { input_tokens: first ? 39978 : 350, input_tokens_details: { cached_tokens: 0 }, output_tokens: 22 },
          },
        } });
      }
      throw new Error("Unexpected request " + url);
    },
  });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "test" }));
  const messages = [{ role: "user", content: [{ type: "text", text: "W7R3. 图片内容？" }, picture(1)] }];
  const send = async () => {
    const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      headers: { "x-magpie-effort": "low" },
      body: JSON.stringify({ model: "pascal/gemini-helium", messages, tools: [{ name: "Read" }] }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const first = await send();
  assert.equal(first.usage.input_tokens, 39978);
  messages.push({ role: "assistant", content: first.content }, { role: "user", content: "代号和中间的图形？" });
  const second = await send();
  assert.equal(second.usage.input_tokens, 350);
  assert.equal(second.content[0].text, "W7R3, purple square");
  assert.equal(uploads, 1);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].imageAssets, ["asset_check"]);
  assert.match(events[1].dialogue[0].content, /W7R3/);
  assert.match(events[1].dialogue[1].content, /purple square/);
  assert.doesNotMatch(JSON.stringify(events[1]), /imageAssets|read_project_asset|WORKFLOW_EXECUTION_CUE|contextAsset/);
});

test("long history remains retrievable without requiring a full read on a small follow-up", () => {
  const previous = "start-" + "文".repeat(195000) + "-end";
  const messages = [
    { role: "user", content: previous },
    { role: "assistant", content: "Code 17" },
    { role: "user", content: "Repeat the code" },
  ];
  const bundle = _internal.buildFullContextBundle({ messages }, false);
  assert.ok(bundle.fullDoc.includes(previous));
  assert.doesNotMatch(bundle.fullDoc, /Repeat the code/);
  const meta = { id: "asset_hist", name: "context.txt", bytes: Buffer.byteLength(bundle.fullDoc) };
  const event = _internal.buildAssetOverflowEvent(meta, bundle, false);
  assert.deepEqual(event.data.dialogue, messages.slice(1));
  assert.equal(event.data.historyAsset.id, meta.id);
  assert.equal(event.data.historyAsset.lastOffset, 192000);
  assert.ok(!event.data.contextAsset);
  assert.ok(Buffer.byteLength(JSON.stringify(event)) <= 32200);
  assert.throws(() => _internal.buildFullContextBundle({ messages }, false, { maxContextChars: 40000 }),
    err => err.httpStatus === 413);
});

test("large current results remain complete while earlier file chunks are optional", () => {
  const result = (id, content) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
  const messages = [
    { role: "user", content: "old".repeat(90000) },
    { role: "assistant", content: "ok" },
    { role: "user", content: "inspect both files" },
    { role: "assistant", content: ["a","b"].map(id => ({ type: "tool_use", name: "Read", id, input: { file_path: id } })) },
    result("a", "x".repeat(45000) + "tail-A"),
    result("b", "y".repeat(45000) + "tail-B"),
  ];
  const bundle = _internal.buildFullContextBundle({ messages }, true);
  const event = _internal.buildAssetOverflowEvent({ id: "asset_big" }, bundle, true);
  const { offsets } = event.data.contextAsset;
  assert.ok(offsets[0] > 0);
  const mandatory = offsets.map(i => bundle.fullDoc.slice(i, i + 64000)).join("");
  assert.match(mandatory, /inspect both files[\s\S]*tail-A[\s\S]*tail-B/);
  assert.ok(Buffer.byteLength(JSON.stringify(event)) <= 32200);
});

test("Architect with tools accepts a valid plain image description even at low usage", async () => {
  const { send, requests } = await architectImages(["A 3D scene with a railway station."]);
  const reply = await send([{ role: "user", content: [picture(1)] }], { tools: [{ name: "Read" }] });
  assert.equal((await reply.json()).content[0].text, "A 3D scene with a railway station.");
  assert.equal(requests.length, 1);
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
