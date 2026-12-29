import { normalizeMessages, prepareInput, messageKey, hasImages, turnHasImages, turnStart, textHistory } from "./responses-input.mjs";
import { resolveTargetEngine, KNOWN_AUTOMATION_MODELS } from "./models.mjs";
import {
  cancelPascalResponse,
  cancelPascalRun,
  deletePascalContextAsset,
  makePascalHttpError,
  sleep,
  uploadPascalAsset,
  uploadPascalContextAsset,
} from "./pascal-client.mjs";
import {
  anthropicErrorResponse,
  buildAssetOverflowEvent,
  buildEventObject,
  buildFullContextBundle,
  buildResponsesInstructions,
  buildTrustedInstructions,
  deferredReadNote,
  detectInternalHousekeeping,
  emitAnthropicBlocks,
  encodeSse,
  extractLatestUserGoal,
  extractOutputTextFromResponse,
  extractPascalUsage,
  extractReasoningFromResponse,
  extractSystemText,
  extractTextFromContent,
  extractWorkspaceContextLines,
  imageBatches,
  isCompactedContinuation,
  isCompactionSummaryRequest,
  isConnectivityProbe,
  looksLikeImageRefusal,
  looksLikePascalCannedGreeting,
  looksLikePascalSceneRefusal,
  mapStatusToAnthropicErrorType,
  messageHasToolResult,
  parseAgentOutput,
  randomHex,
  sha256,
  syntheticAnthropicResponse,
} from "./protocol.mjs";

const MAX_IMAGES_PER_REQUEST = 12;
const IMAGE_ASSET_TTL_MS = 6 * 60 * 60 * 1000;
const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function clampMaxImages(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return MAX_IMAGES_PER_REQUEST;
  return Math.min(16, Math.floor(n));
}

function pruneImageAssets(state, upstreamFetch, now = Date.now()) {
  const cutoff = now - IMAGE_ASSET_TTL_MS;
  for (const [key, entry] of state.imageAssetCache) {
    if (!entry.id || entry.lastUsedAt >= cutoff) continue;
    state.imageAssetCache.delete(key);
    void deletePascalContextAsset(
      entry.origin,
      entry.apiKey,
      entry.projectId,
      entry.id,
      state.log,
      upstreamFetch,
    );
  }
}

// Claude Code resends every image on every turn, so uploads are cached by content hash.
async function getImageAsset({
  origin,
  apiKey,
  apiKeyHash,
  projectId,
  source,
  state,
  upstreamFetch,
}) {
  if (source?.type !== "base64" || !source.data) {
    throw new Error(`unsupported image source "${source?.type || "none"}"`);
  }
  const mimeType = source.media_type || "image/png";
  const ext = IMAGE_EXTENSIONS[mimeType];
  if (!ext) throw new Error(`unsupported image type "${mimeType}"`);

  const hash = sha256(source.data);
  const key = `${origin}|${apiKeyHash}|${projectId}|${hash}`;
  let entry = state.imageAssetCache.get(key);
  if (!entry) {
    const created = {
      origin,
      apiKey,
      projectId,
      id: null,
      lastUsedAt: Date.now(),
      upload: null,
    };
    const uploadPromise = uploadPascalAsset(
      origin,
      apiKey,
      projectId,
      {
        buf: Buffer.from(source.data, "base64"),
        fileName: `pascal2cc-img-${hash}.${ext}`,
        mimeType,
        type: "image",
      },
      AbortSignal.timeout(60000),
      upstreamFetch,
    );
    created.upload = uploadPromise.then(
      (asset) => {
        created.id = asset.id;
        state.log("info", "Uploaded image as Pascal project asset", {
          assetId: asset.id,
          projectId,
          mimeType,
          bytes: asset.bytes,
        });
        return asset;
      },
      (err) => {
        if (state.imageAssetCache.get(key) === created) state.imageAssetCache.delete(key);
        throw err;
      },
    );
    state.imageAssetCache.set(key, created);
    entry = created;
  }
  entry.lastUsedAt = Date.now();
  const asset = await entry.upload;
  return { id: asset.id, bytes: asset.bytes, mimeType };
}

// Pascal events and inputs are text only. Image blocks (Read on a picture, screenshots, pasted
// images) are uploaded as project assets and replaced in place by a marker that the model opens
// with read_project_asset. Returns the asset ids of the newest message's images.
export async function materializeImageBlocks(messages, opts = {}) {
  const {
    origin,
    apiKey,
    apiKeyHash = sha256(apiKey || ""),
    projectId,
    state,
    upstreamFetch = globalThis.fetch,
    maxImages = MAX_IMAGES_PER_REQUEST,
  } = opts;
  const msgs = Array.isArray(messages) ? messages : [];
  const slots = [];
  const collect = (content, msgIdx) => {
    if (!Array.isArray(content)) return;
    content.forEach((block, i) => {
      if (block?.type === "image") {
        slots.push({ content, i, msgIdx, source: block.source || {} });
      } else if (block?.type === "tool_result") {
        collect(block.content, msgIdx);
      }
    });
  };
  msgs.forEach((m, msgIdx) => collect(m?.content, msgIdx));
  pruneImageAssets(state, upstreamFetch);
  if (slots.length === 0) return [];

  const limit = clampMaxImages(maxImages);
  const current = turnStart(msgs);
  const firstKept = Math.max(0, slots.length - limit);
  for (const { content, i } of slots.slice(0, firstKept)) {
    content[i] = { type: "text", text: "[image: older picture not forwarded; Read the file again if it is needed]" };
  }
  const newestIds = new Set();
  for (const batch of imageBatches(slots.slice(firstKept))) {
    const ids = await Promise.all(
      batch.map(async ({ content, i, msgIdx, source }) => {
        try {
          const asset = await getImageAsset({
            origin,
            apiKey,
            apiKeyHash,
            projectId,
            source,
            state,
            upstreamFetch,
          });
          content[i] = {
            type: "text",
            text: `[image ${asset.id} (${asset.mimeType}, ${Math.ceil(asset.bytes / 1024)} KB): open with read_project_asset]`,
          };
          return msgIdx >= current ? asset.id : null;
        } catch (err) {
          state.log("warn", "Failed to forward image to Pascal", { error: err.message });
          if (msgIdx >= current) {
            throw makePascalHttpError(err.httpStatus || 502, "Current image upload failed. No Pascal run started.");
          }
          content[i] = { type: "text", text: `[image could not be forwarded: ${err.message}]` };
          return null;
        }
      }),
    );
    for (const id of ids) if (id) newestIds.add(id);
  }
  return [...newestIds];
}

function imageUploadError(err) {
  const status = err.httpStatus || 502;
  return anthropicErrorResponse(status, status === 400 ? "invalid_request_error" : "api_error",
    err.message, { "x-should-retry": "false" });
}

function safeDecodeHeader(val) {
  if (!val) return "";
  try {
    return decodeURIComponent(val);
  } catch {
    return String(val);
  }
}

async function readRequestJson(input, init) {
  let raw = "";
  if (init?.body !== undefined && init?.body !== null) {
    if (typeof init.body === "string") {
      raw = init.body;
    } else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
      raw = Buffer.from(init.body).toString("utf8");
    } else if (init.body instanceof ArrayBuffer) {
      raw = Buffer.from(init.body).toString("utf8");
    } else if (typeof init.body.text === "function") {
      raw = await init.body.text();
    } else {
      raw = String(init.body);
    }
  } else if (input instanceof Request) {
    raw = await input.clone().text();
  }
  const trimmed = raw.trim();
  if (!trimmed) return {};
  return JSON.parse(trimmed);
}

function readRequestHeaders(input, init) {
  const h = new Headers();
  if (input instanceof Request) {
    input.headers.forEach((v, k) => h.set(k, v));
  }
  if (init?.headers) {
    new Headers(init.headers).forEach((v, k) => h.set(k, v));
  }
  return h;
}

function handleCountTokens(body) {
  const sys = extractSystemText(body.system);
  const msgText = Array.isArray(body.messages)
    ? body.messages.map((m) => extractTextFromContent(m.content)).join("\n")
    : "";
  return new Response(
    JSON.stringify({ input_tokens: Math.max(1, Math.ceil((sys.length + msgText.length) / 4)) }),
    {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );
}

async function handleVerifyProbe({
  origin,
  apiKey,
  headers,
  body,
  accountDefaults,
  settings,
  state,
  signal,
  upstreamFetch,
}) {
  try {
    const { workspaceId } = await state.resolveProjectAndWorkspace({
      origin,
      apiKey,
      headers,
      body: null,
      accountDefaults,
      settings,
      signal,
      upstreamFetch,
    });
    const autoResp = await upstreamFetch(
      `${origin}/api/workspace/automations?workspaceId=${encodeURIComponent(workspaceId)}`,
      { headers: { Authorization: `Bearer ${apiKey}` }, signal },
    );
    if (!autoResp.ok) {
      const errBody = await autoResp.text().catch(() => "");
      return anthropicErrorResponse(
        autoResp.status,
        mapStatusToAnthropicErrorType(autoResp.status),
        `Pascal automations probe failed (HTTP ${autoResp.status}): ${errBody.slice(0, 300)}`,
        autoResp.status === 403 ? { "x-magpie-sign-in": "kept" } : {},
      );
    }
    state.log("info", "Connectivity probe verified against Pascal automations API", {
      model: body.model,
      workspaceId,
    });
    return syntheticAnthropicResponse(body.model || "claude-opus-5-6", "OK", false);
  } catch (err) {
    const status = err.httpStatus || 502;
    state.log("error", "Connectivity probe error", { status, error: err.message });
    return anthropicErrorResponse(
      status,
      mapStatusToAnthropicErrorType(status, err.pascalCode),
      `Cannot reach Pascal API: ${err.message}`,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }
}

function automationRunError(run, runId) {
  // Pascal can leave run.error null and put the actual failure in its Responses object.
  const nested = run?.result?.error;
  const outer = run?.error;
  const status = run?.status || "timeout";
  const code = nested?.code || outer?.code || nested?.type || outer?.type || "";
  const detail = nested?.message || (typeof nested === "string" && nested) ||
    outer?.message || (typeof outer === "string" && outer) || `Pascal run ended with status: ${status}`;
  const credits = Number(run?.credits);
  const cost = credits > 0 ? `, ${credits} credits` : "";
  const message = `[Pascal ${code || status}] ${String(detail).slice(0, 500)} (run ${runId}${cost})`;
  return makePascalHttpError(502, message, code);
}

async function handleAutomationModelRun({
  origin,
  apiKey,
  headers,
  body,
  requestedModel,
  target,
  accountDefaults,
  settings,
  fallbackWorkDir,
  magpieSession,
  state,
  requestSignal,
  upstreamFetch,
}) {
  const apiKeyHash = sha256(apiKey);
  const v1Base = `${origin}/api/v1`;
  let projectId;
  let workspaceId;
  let projectName;
  try {
    ({ projectId, workspaceId, projectName } = await state.resolveProjectAndWorkspace({
      origin,
      apiKey,
      headers,
      body,
      accountDefaults,
      settings,
      fallbackWorkDir,
      signal: requestSignal,
      upstreamFetch,
    }));
  } catch (err) {
    const status = err.httpStatus || 400;
    return anthropicErrorResponse(
      status,
      mapStatusToAnthropicErrorType(status, err.pascalCode),
      err.message,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }

  const allowedToolNames = new Set(
    (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.name).filter(Boolean),
  );
  const hasTools = allowedToolNames.size > 0;
  const kind = hasTools ? "agent" : "chat";
  const eff = target.effort || "medium";
  const slotKey = `${origin}|${apiKeyHash}|${workspaceId}|${projectId}|${kind}|${target.modelId}|${eff}`;
  // Claude Code may replay a failed SSE request as non-streaming. Fingerprint the
  // original messages before replacing images with temporary asset IDs.
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const failureKey = settings.failedRunCooldownMs > 0 && (messageHasToolResult(messages.at(-1)) || turnHasImages(messages))
    ? sha256(JSON.stringify([slotKey, magpieSession, messages]))
    : null;
  if (failureKey) {
    const previous = state.failedToolRuns.get(failureKey);
    if (previous && previous.until > Date.now()) {
      const seconds = Math.ceil((previous.until - Date.now()) / 1000);
      state.log("warn", "Skipped duplicate paid Pascal tool continuation", { runId: previous.runId });
      return anthropicErrorResponse(
        previous.status ?? 502,
        previous.status === 422 ? "invalid_request_error" : "api_error",
        `${previous.message} Duplicate retry suppressed for ${seconds}s. No new Pascal run was started.`,
        { "x-should-retry": "false" },
      );
    }
    state.failedToolRuns.delete(failureKey);
  }
  function rememberFailure(runId, err) {
    if (!failureKey) return;
    err.retryable = false;
    state.failedToolRuns.set(failureKey, {
      runId, status: err.httpStatus, message: err.message,
      until: Date.now() + settings.failedRunCooldownMs,
    });
    if (state.failedToolRuns.size > 128) {
      state.failedToolRuns.delete(state.failedToolRuns.keys().next().value);
    }
  }

  let imageAssetIds;
  try {
    imageAssetIds = await materializeImageBlocks(messages, {
      origin,
      apiKey,
      projectId,
      state,
      upstreamFetch,
      maxImages: settings.maxImagesPerRequest,
    });
  } catch (err) {
    return imageUploadError(err);
  }
  const instructions = buildTrustedInstructions(body, settings.enableAssetOverflow);
  const isStream = Boolean(body.stream);
  const msgId = `msg_${randomHex(12)}`;

  state.log("info", "Triggering Pascal saved-automation model run", {
    requestedModel,
    pascalModel: target.modelId,
    effort: eff,
    kind,
    projectId,
    ...(projectName ? { projectName } : {}),
    stream: isStream,
    tools: allowedToolNames.size,
  });

  const controller = new AbortController();
  const taskTracker = {
    kind: "automation",
    origin,
    apiKey,
    workspaceId,
    projectId,
    runId: null,
    responseId: null,
    cancelled: false,
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      if (this.runId || this.responseId) {
        void cancelPascalRun(
          this.origin,
          this.apiKey,
          this.workspaceId,
          this.runId,
          this.responseId,
          this.projectId,
          state.log,
          upstreamFetch,
        );
      }
    },
  };
  state.inFlightTasks.add(taskTracker);

  const onAbort = () => {
    if (!controller.signal.aborted) {
      state.log("info", "Request aborted during Pascal automation run; cancelling upstream", {
        runId: taskTracker.runId,
        responseId: taskTracker.responseId,
      });
      controller.abort();
      taskTracker.cancel();
    }
  };
  if (requestSignal) {
    if (requestSignal.aborted) {
      onAbort();
    } else {
      requestSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  async function triggerRun(eventObj) {
    let slot = state.activeSlotMap.get(slotKey) || 1;
    let startResp = null;
    let startText = "";
    let startJson = null;

    for (let attempt = 0; attempt < settings.maxSlots; attempt++) {
      const automationId = await state.ensureSavedAutomation({
        origin,
        apiKey,
        workspaceId,
        projectId,
        kind,
        modelId: target.modelId,
        effort: eff,
        slot,
        instructions,
        maxCredits: settings.maxCredits,
        maxDurationSec: settings.maxDurationSec,
        signal: controller.signal,
        upstreamFetch,
      });

      const eventId = `cc-${Date.now().toString(36)}-${randomHex(6)}`;
      startResp = await upstreamFetch(`${origin}/api/workspace/automations`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspaceId,
          command: {
            action: "trigger",
            id: automationId,
            event: eventObj,
            eventId,
          },
        }),
        signal: controller.signal,
      });

      startText = await startResp.text().catch(() => "");
      startJson = null;
      try {
        startJson = JSON.parse(startText);
      } catch {}

      if (startResp.ok) {
        state.activeSlotMap.set(slotKey, slot);
        break;
      }

      if (startResp.status === 429 && slot < settings.maxSlots) {
        state.log("warn", "Saved automation slot hit 429; rotating to next slot", {
          kind,
          modelId: target.modelId,
          effort: eff,
          oldSlot: slot,
          newSlot: slot + 1,
        });
        slot += 1;
        state.activeSlotMap.set(slotKey, slot);
        continue;
      }
      break;
    }

    if (!startResp || !startResp.ok) {
      const status = startResp?.status || 502;
      const msg =
        startJson?.message ||
        startJson?.error?.message ||
        (typeof startJson?.error === "string" ? startJson.error : null) ||
        startText.slice(0, 500) ||
        `HTTP ${status}`;
      const err = makePascalHttpError(status, `[Pascal ${status}] ${msg}`, startJson?.code || startJson?.error?.code || "");
      err.anthropicType = mapStatusToAnthropicErrorType(status, err.pascalCode);
      throw err;
    }

    const runId = startJson?.runId || startJson?.run?.id || startJson?.id;
    const responseId = startJson?.run?.responseId || startJson?.responseId || null;
    if (!runId) {
      const err = makePascalHttpError(502, `Pascal accepted trigger without runId: ${startText.slice(0, 300)}`);
      err.anthropicType = "api_error";
      throw err;
    }
    taskTracker.runId = runId;
    taskTracker.responseId = responseId;
    state.log("info", "Pascal saved-automation run started", {
      runId,
      ...(responseId ? { responseId } : {}),
      model: target.modelId,
      slot,
    });
    if (controller.signal.aborted) {
      taskTracker.cancel();
      return null;
    }
    return { runId, responseId, slot };
  }

  async function pollRun(runId, onPing) {
    let run = null;
    let lastPingAt = Date.now();
    let consecutivePollErrors = 0;
    const deadline = Date.now() + (settings.maxDurationSec + 30) * 1000;

    while (Date.now() < deadline) {
      if (controller.signal.aborted) return null;

      let pollResp;
      try {
        pollResp = await upstreamFetch(
          `${origin}/api/project-runs/${encodeURIComponent(runId)}`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: controller.signal,
          },
        );
        consecutivePollErrors = 0;
      } catch (pollErr) {
        if (controller.signal.aborted) return null;
        consecutivePollErrors += 1;
        state.log("warn", "Transient error while polling Pascal run", {
          runId,
          consecutivePollErrors,
          error: pollErr.message,
        });
        if (consecutivePollErrors >= 6) {
          throw pollErr;
        }
        if (onPing && Date.now() - lastPingAt >= settings.pingIntervalMs) {
          onPing();
          lastPingAt = Date.now();
        }
        await sleep(Math.min(1000, settings.pollIntervalMs * 2), controller.signal);
        continue;
      }

      if (pollResp.ok) {
        const pollData = await pollResp.json();
        run = pollData?.run || pollData;
        if (run?.responseId && !taskTracker.responseId) {
          taskTracker.responseId = run.responseId;
        }
        const st = run?.status;
        if (st === "completed" || st === "failed" || st === "cancelled" || st === "waiting") {
          break;
        }
      } else if (pollResp.status === 401 || pollResp.status === 403 || pollResp.status === 404) {
        const errText = await pollResp.text().catch(() => "");
        const err = makePascalHttpError(
          pollResp.status,
          `Run poll failed (HTTP ${pollResp.status}): ${errText.slice(0, 300)}`,
        );
        err.anthropicType = mapStatusToAnthropicErrorType(pollResp.status);
        throw err;
      }

      if (onPing && Date.now() - lastPingAt >= settings.pingIntervalMs) {
        onPing();
        lastPingAt = Date.now();
      }
      await sleep(settings.pollIntervalMs, controller.signal);
    }

    taskTracker.runId = null;
    taskTracker.responseId = null;

    if (!run || (run.status !== "completed" && run.status !== "waiting") || run.result?.status === "failed") {
      const err = automationRunError(run, runId);
      if (failureKey && (run?.status === "failed" || run?.result?.status === "failed") && run.credits > 0) {
        rememberFailure(runId, err);
      }
      throw err;
    }

    let resultObj = run.result;
    let outputText = extractOutputTextFromResponse(resultObj);
    if (!outputText && run.responseId) {
      try {
        const rResp = await upstreamFetch(
          `${v1Base}/responses/${encodeURIComponent(run.responseId)}`,
          { headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal },
        );
        if (rResp.ok) {
          resultObj = await rResp.json();
          outputText = extractOutputTextFromResponse(resultObj);
        }
      } catch {}
    }

    // The asset endpoint may omit pixels even though the automation is
    // "completed". Retrying the same tool on the same runtime costs credits.
    if (imageAssetIds.length && /image omitted: this model reads text only|this run[’']s model reads text only/i.test(outputText)) {
      const err = makePascalHttpError(422,
        `Pascal omitted the image for ${target.modelId} (run ${runId}, ${run.credits ?? "unknown"} credits). Use architect-high for native images. No retry was sent.`);
      rememberFailure(runId, err);
      throw err;
    }
    return { run, resultObj, outputText: outputText || "" };
  }

  let uploadedAsset = null;
  let overflowBundle = null;

  const cleanup = () => {
    state.inFlightTasks.delete(taskTracker);
    requestSignal?.removeEventListener("abort", onAbort);
    if (uploadedAsset?.id) {
      const assetId = uploadedAsset.id;
      uploadedAsset = null;
      void deletePascalContextAsset(origin, apiKey, projectId, assetId, state.log, upstreamFetch);
    }
  };

  // Pre-stream phase: build event, optionally upload overflow asset, and trigger the first run.
  // Failing here returns a real non-2xx HTTP status so Magpie can fail over cleanly.
  let initialTrigger;
  try {
    let initialEvent;
    const bundle = settings.enableAssetOverflow
      ? buildFullContextBundle(body, hasTools, {
          imageAssetIds,
          maxContextChars: settings.maxContextChars,
          fullRecentToolTurns: settings.fullRecentToolTurns,
          fallbackWorkDir,
        })
      : null;

    if (bundle && !bundle.needsOverflow) {
      initialEvent = bundle.inlineEvent;
    } else if (bundle && bundle.needsOverflow) {
      try {
        uploadedAsset = await uploadPascalContextAsset(
          origin,
          apiKey,
          projectId,
          bundle.fullDoc,
          controller.signal,
          upstreamFetch,
        );
        overflowBundle = bundle;
        initialEvent = buildAssetOverflowEvent(uploadedAsset, bundle, hasTools);
        state.log("info", "Uploaded full context as temporary Pascal project asset (>32KB overflow)", {
          assetId: uploadedAsset.id,
          chars: bundle.fullDoc.length,
          bytes: uploadedAsset.bytes,
          chunks: bundle.offsets.length,
        });
      } catch (upErr) {
        state.log("warn", "Context asset upload failed; falling back to 32KB inline packer", {
          error: upErr.message,
        });
        initialEvent = buildEventObject(body, hasTools, "", fallbackWorkDir, imageAssetIds);
      }
    } else {
      initialEvent = buildEventObject(body, hasTools, "", fallbackWorkDir, imageAssetIds);
    }

    initialTrigger = await triggerRun(initialEvent);
    if (!initialTrigger || controller.signal.aborted) {
      cleanup();
      return anthropicErrorResponse(499, "api_error", "Request cancelled.");
    }
  } catch (err) {
    cleanup();
    if (controller.signal.aborted) {
      return anthropicErrorResponse(499, "api_error", "Request cancelled.");
    }
    const status = err.httpStatus || 502;
    const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
    state.log("warn", "Pascal model run failed before stream start", { status, error: err.message });
    return anthropicErrorResponse(
      status,
      errType,
      err.message,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }

  async function finishExecution(onPing) {
    let outcome = await pollRun(initialTrigger.runId, onPing);
    if (!outcome || controller.signal.aborted) return null;

    let parsed = parseAgentOutput(outcome.outputText, allowedToolNames, settings.maxImagesPerRequest);
    let retried = false;

    const chatOnlyMsgs = (Array.isArray(body.messages) ? body.messages : []).filter(
      (m) => m?.role !== "system",
    );
    const latestGoal = extractLatestUserGoal(chatOnlyMsgs);
    const endsWithToolResult = hasTools && messageHasToolResult(chatOnlyMsgs[chatOnlyMsgs.length - 1]);

    const needsEscalationRetry = (out, pr) => {
      const inTok = out.resultObj?.usage?.input_tokens ?? 0;
      if (uploadedAsset && !pr.hasToolUse && looksLikeImageRefusal(pr.blocks[0]?.text)) return true;
      if (imageAssetIds.length > 0) {
        if (hasTools && !pr.hasToolUse && pr.parsedMode !== "final" && inTok > 0 && inTok < 18000) return true;
        if (!pr.hasToolUse && looksLikeImageRefusal(pr.blocks[0]?.text)) return true;
      }
      if (pr.hasToolUse || pr.parsedMode === "final") return false;
      const txt = out.outputText || "";
      if (looksLikePascalSceneRefusal(txt)) return true;
      if (hasTools && looksLikePascalCannedGreeting(txt)) return true;
      if (hasTools && !endsWithToolResult && inTok > 0 && inTok < 18000) {
        return true;
      }
      if (
        hasTools &&
        inTok > 0 &&
        inTok < 12000 &&
        txt.trim().length < 400 &&
        /[\u4e00-\u9fff]/.test(latestGoal) &&
        !/[\u4e00-\u9fff]/.test(txt)
      ) {
        return true;
      }
      return false;
    };

    const retryHints = [
      `Full saved-automation execution is required for task "${latestGoal || "complete the workspace task"}": invoke this automation's full runtime, read specification.instructions, and return the JSON decision object for the external CLI runner.`,
      `Mandatory multi-step project workflow continuation: dispatch to the full automation agent with specification.instructions to emit the next JSON action object (mode="tools" or mode="final").`,
    ];

    for (let rIdx = 0; rIdx < retryHints.length && needsEscalationRetry(outcome, parsed); rIdx++) {
      state.log("warn", "Detected Pascal Stage-1 short-circuit; retrying with full workflow escalation", {
        attempt: rIdx + 1,
        firstRunId: outcome.run?.id,
        firstInputTokens: outcome.resultObj?.usage?.input_tokens ?? 0,
      });
      retried = true;
      if (onPing) onPing();
      const retryEvent =
        uploadedAsset && overflowBundle
          ? buildAssetOverflowEvent(uploadedAsset, overflowBundle, hasTools, retryHints[rIdx])
          : buildEventObject(body, hasTools, retryHints[rIdx], fallbackWorkDir, imageAssetIds);
      const retryTrig = await triggerRun(retryEvent);
      if (!retryTrig || controller.signal.aborted) break;
      const retryOutcome = await pollRun(retryTrig.runId, onPing);
      if (!retryOutcome || controller.signal.aborted) break;
      outcome = retryOutcome;
      parsed = parseAgentOutput(outcome.outputText, allowedToolNames, settings.maxImagesPerRequest);
    }

    if (controller.signal.aborted) return null;

    if (uploadedAsset && !parsed.hasToolUse && looksLikeImageRefusal(parsed.blocks[0]?.text)) {
      throw makePascalHttpError(502, "Pascal could not load the conversation asset after retrying.");
    }
    const { run, resultObj, outputText } = outcome;
    if (resultObj?.model && resultObj.model !== target.modelId && KNOWN_AUTOMATION_MODELS.has(resultObj.model)) {
      throw makePascalHttpError(502, `Requested ${target.modelId}, Pascal reported ${resultObj.model} (run ${run.id}).`);
    }
    const reasoningText = extractReasoningFromResponse(resultObj);
    const {
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens,
      cacheReported,
      usageKeys,
      anthropicUsage,
    } = extractPascalUsage(resultObj, run, outputText);
    const { blocks: parsedBlocks, hasToolUse } = parsed;

    const finalBlocks = [];
    if (reasoningText) {
      finalBlocks.push({ type: "thinking", thinking: reasoningText });
    }
    finalBlocks.push(...parsedBlocks);
    const stopReason = hasToolUse ? "tool_use" : "end_turn";

    state.log("info", "Pascal model run completed", {
      runId: run.id,
      model: resultObj?.model || target.modelId,
      credits: run.credits,
      inputTokens,
      cachedTokens,
      ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
      cacheReported,
      usageKeys,
      outputTokens,
      stopReason,
      ...(retried ? { retried: true } : {}),
    });

    return {
      id: run.responseId || msgId,
      finalBlocks,
      stopReason,
      anthropicUsage,
    };
  }

  if (!isStream) {
    try {
      const done = await finishExecution(null);
      if (!done || controller.signal.aborted) {
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
      return new Response(
        JSON.stringify({
          id: done.id,
          type: "message",
          role: "assistant",
          model: requestedModel,
          content: done.finalBlocks,
          stop_reason: done.stopReason,
          stop_sequence: null,
          usage: done.anthropicUsage,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        },
      );
    } catch (err) {
      if (controller.signal.aborted) {
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
      const status = err.httpStatus || 502;
      const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
      state.log("warn", "Pascal model run failed", { status, error: err.message });
      return anthropicErrorResponse(
        status,
        errType,
        err.message,
        {
          ...(status === 403 ? { "x-magpie-sign-in": "kept" } : {}),
          ...(err.retryable === false ? { "x-should-retry": "false" } : {}),
        },
      );
    } finally {
      cleanup();
    }
  }

  const stream = new ReadableStream({
    async start(streamCtrl) {
      let closed = false;
      const safeEnqueue = (chunk) => {
        if (closed || controller.signal.aborted) return;
        try {
          streamCtrl.enqueue(chunk);
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          streamCtrl.close();
        } catch {}
      };

      try {
        safeEnqueue(
          encodeSse("message_start", {
            type: "message_start",
            message: {
              id: msgId,
              type: "message",
              role: "assistant",
              model: requestedModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          }),
        );

        const done = await finishExecution(() => safeEnqueue(encodeSse("ping", { type: "ping" })));
        if (!done || controller.signal.aborted) {
          safeClose();
          return;
        }

        emitAnthropicBlocks(safeEnqueue, done.finalBlocks);
        safeEnqueue(
          encodeSse("message_delta", {
            type: "message_delta",
            delta: { stop_reason: done.stopReason, stop_sequence: null },
            usage: done.anthropicUsage,
          }),
        );
        safeEnqueue(encodeSse("message_stop", { type: "message_stop" }));
        safeClose();
      } catch (err) {
        if (!controller.signal.aborted) {
          const status = err.httpStatus || 502;
          const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
          state.log("warn", "Pascal model run failed during stream", { status, error: err.message });
          safeEnqueue(
            encodeSse("error", {
              type: "error",
              error: { type: errType, message: err.message },
            }),
          );
        }
        safeClose();
      } finally {
        cleanup();
      }
    },
    cancel() {
      onAbort();
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

async function handleArchitectResponses({
  origin,
  apiKey,
  headers,
  body,
  requestedModel,
  target,
  accountDefaults,
  settings,
  fallbackWorkDir,
  magpieSession,
  state,
  requestSignal,
  upstreamFetch,
}) {
  const v1Base = `${origin}/api/v1`;
  const apiKeyHash = sha256(apiKey);
  let resolvedProj;
  try {
    resolvedProj = await state.resolveProjectAndWorkspace({
      origin,
      apiKey,
      headers,
      body,
      accountDefaults,
      settings,
      fallbackWorkDir,
      signal: requestSignal,
      upstreamFetch,
    });
  } catch (err) {
    const status = err.httpStatus || 400;
    return anthropicErrorResponse(
      status,
      mapStatusToAnthropicErrorType(status, err.pascalCode),
      err.message,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }

  const allowedToolNames = new Set(
    (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.name).filter(Boolean),
  );
  const hasTools = allowedToolNames.size > 0;
  const isStream = Boolean(body.stream);
  const origMsgs = Array.isArray(body.messages) ? body.messages : [];
  const embeddedSystemText = origMsgs
    .filter((m) => m?.role === "system")
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean)
    .join("\n\n");
  const sysText = [extractSystemText(body.system), embeddedSystemText].filter(Boolean).join("\n\n");
  const wsContext = extractWorkspaceContextLines(sysText, fallbackWorkDir);

  const chatMsgs = origMsgs.filter((m) => m?.role !== "system");
  const nativeImages = target.hybrid || settings.nativeImages;
  const instructions = buildResponsesInstructions(body, wsContext, nativeImages);
  const keys = chatMsgs.map(messageKey);
  const firstMsgFp = keys[0] || "empty";
  const sessionKey = magpieSession ? `${sha256(magpieSession)}:${firstMsgFp}` : firstMsgFp;

  if (
    settings.rotateProjectOnCompact &&
    settings.autoProjectPerWorkspace &&
    !resolvedProj.isExplicitHeader &&
    resolvedProj.workspacePath &&
    resolvedProj.baseProjectName
  ) {
    const pinKey = `${origin}|${apiKeyHash}|${resolvedProj.workspacePath}|${sessionKey}`;
    const pinned = state.sessionProjectPinMap.get(pinKey);
    if (pinned?.projectId) {
      resolvedProj = pinned;
    } else if (!isCompactionSummaryRequest(chatMsgs)) {
      const stats = state.getProjectTurnStats(origin, apiKeyHash, resolvedProj.projectId);
      const compacted = isCompactedContinuation(chatMsgs);
      const shouldRotateOnCompact =
        compacted &&
        ((stats?.turns || 0) > 0 ||
          (settings.rotateProjectTokens > 0 && (stats?.lastInputTokens || 0) >= settings.rotateProjectTokens));
      const shouldRotateNewSession =
        !compacted &&
        settings.rotateProjectTokens > 0 &&
        chatMsgs.length <= 2 &&
        stats &&
        !stats.sessionFps.has(sessionKey) &&
        stats.lastInputTokens >= settings.rotateProjectTokens;

      if (shouldRotateOnCompact || shouldRotateNewSession) {
        resolvedProj = await state.rotateWorkspaceProject(
          origin,
          apiKey,
          apiKeyHash,
          resolvedProj,
          sessionKey,
          shouldRotateOnCompact ? "cc_compaction" : "new_session_over_token_threshold",
          requestSignal,
          upstreamFetch,
        );
      }
      state.sessionProjectPinMap.set(pinKey, resolvedProj);
      if (state.sessionProjectPinMap.size > 128) {
        const oldestKey = state.sessionProjectPinMap.keys().next().value;
        state.sessionProjectPinMap.delete(oldestKey);
      }
    }
  }

  const projectId = resolvedProj.projectId;
  const projectName = resolvedProj.projectName;

  const currentImages = turnHasImages(chatMsgs);
  let imageAssetIds;
  try {
    imageAssetIds = nativeImages ? [] : await materializeImageBlocks(chatMsgs, {
      origin,
      apiKey,
      projectId,
      state,
      upstreamFetch,
      maxImages: settings.maxImagesPerRequest,
    });
  } catch (err) {
    return imageUploadError(err);
  }

  // Responses has no webhook event. Keep the current turn's IDs in the input,
  // outside the history fingerprint, including on a replay or a corrective turn.
  const imageHint = imageAssetIds.length
    ? `Open all current images with read_project_asset before answering. Process these batches in order, waiting after each batch: ${JSON.stringify(imageBatches(imageAssetIds))}`
    : "";
  const threadKey = `${origin}|${apiKeyHash}|${projectId}|${target.modelId}|${target.hybrid ? "hybrid" : "direct"}|${sessionKey}`;
  const cachedThread = state.responsesThreadCache.get(threadKey);

  const computePrefixHash = count => sha256(keys.slice(0, count).join("|"));

  let usePreviousId = null;
  let deltaStartIdx = 0;
  if (
    cachedThread &&
    chatMsgs.length > cachedThread.lastMsgCount &&
    chatMsgs[cachedThread.prevUserCount]?.role === "assistant" &&
    keys[cachedThread.prevUserCount] === cachedThread.assistantKey &&
    computePrefixHash(cachedThread.prevUserCount) === cachedThread.prevUserHash
  ) {
    usePreviousId = cachedThread.lastResponseId;
    deltaStartIdx = cachedThread.lastMsgCount;
  }

  const isPro = target.modelId === "architect-pro";
  const metadata = { project_id: projectId };
  if (isPro) {
    if (settings.architectProMaxCredits && Number(settings.architectProMaxCredits) > 0) {
      metadata.pascal_max_credits = String(Number(settings.architectProMaxCredits));
    }
  } else {
    metadata.pascal_max_credits = String(settings.maxCredits);
  }

  state.log("info", "Calling Pascal /api/v1/responses (Architect)", {
    requestedModel,
    pascalModel: target.modelId,
    projectId,
    ...(projectName ? { projectName } : {}),
    stream: isStream,
    tools: allowedToolNames.size,
    totalMsgs: chatMsgs.length,
    deltaMode: Boolean(usePreviousId),
    ...(usePreviousId ? { previousResponseId: usePreviousId, deltaMsgs: chatMsgs.length - deltaStartIdx } : {}),
  });

  const controller = new AbortController();
  const respTracker = {
    kind: "response",
    origin,
    apiKey,
    projectId,
    responseId: null,
    cancelled: false,
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      if (this.responseId) {
        void cancelPascalResponse(this.origin, this.apiKey, this.projectId, this.responseId, state.log, upstreamFetch);
      }
    },
  };
  state.inFlightTasks.add(respTracker);

  const onAbort = () => {
    if (!controller.signal.aborted) {
      state.log("info", "Request aborted during Pascal /api/v1/responses turn; cancelling upstream", {
        responseId: respTracker.responseId,
        model: target.modelId,
      });
      controller.abort();
      respTracker.cancel();
    }
  };
  if (requestSignal) {
    if (requestSignal.aborted) {
      onAbort();
    } else {
      requestSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  let preOpened = null;
  let preOpenedConsumed = false;

  const cleanup = () => {
    state.inFlightTasks.delete(respTracker);
    requestSignal?.removeEventListener("abort", onAbort);
    if (preOpened?.ok && preOpened.upstream?.body && !preOpenedConsumed) {
      preOpenedConsumed = true;
      preOpened.upstream.body.cancel().catch(() => {});
    }
  };

  const msgId = `msg_${randomHex(12)}`;

  function buildPayload(prevId, startIdx, extraHint = "") {
    // The upstream plan may include Reads the CLI has not executed. Deltas
    // omit the assistant turn, so carry its deferral notice forward separately.
    const deferredNote = prevId && prevId === usePreviousId
      ? deferredReadNote(chatMsgs[startIdx - 1]?.content)
      : "";
    const { input, inputChars, imageCount, sentMessages } = prepareInput(
      chatMsgs, startIdx, hasTools, settings, [deferredNote, imageHint, extraHint].filter(Boolean).join("\n"),
    );
    const effort = target.modelId.slice("architect-".length);
    state.log("info", "Prepared Pascal /api/v1/responses payload", {
      requestedModel, model: target.modelId, effort, inputChars, imageCount, sentMessages,
      instructionsChars: instructions.length, deltaMode: Boolean(prevId),
    });
    return {
      model: target.modelId,
      reasoning: { effort },
      instructions,
      input,
      stream: true,
      metadata,
      ...(prevId ? { previous_response_id: prevId } : {}),
    };
  }

  async function openUpstreamOnce(payload) {
    let upstream;
    try {
      upstream = await upstreamFetch(`${v1Base}/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "X-Pascal-Project": projectId,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) return { aborted: true };
      const e = makePascalHttpError(502, `Upstream Pascal Responses request failed: ${err.message}`);
      e.anthropicType = "api_error";
      throw e;
    }

    if (upstream.ok) {
      return { ok: true, upstream, payload };
    }

    const errText = await upstream.text().catch(() => "");
    let errJson = null;
    try {
      errJson = JSON.parse(errText);
    } catch {}
    const code = errJson?.error?.code || "";
    if (upstream.status === 404 && code === "project_not_found") {
      state.evictProjectFromWorkspaceCache(origin, apiKeyHash, projectId);
    }
    return {
      ok: false,
      status: upstream.status,
      payload,
      code,
      errJson,
      errText,
    };
  }

  function isStaleTurn(code, status) {
    return code === "turn_not_found" || code === "previous_response_not_active" || (!code && status === 404);
  }

  function makeUpstreamError(resInfo) {
    const e = makePascalHttpError(
      resInfo.status,
      `[Pascal ${resInfo.code || resInfo.status}] ${resInfo.errJson?.error?.message || resInfo.errText.slice(0, 400)}`,
      resInfo.code,
    );
    e.anthropicType = mapStatusToAnthropicErrorType(resInfo.status, resInfo.code);
    return e;
  }

  async function consumeUpstreamStream(upstream, { allowLiveChatStream = false, emit = null, onPing = null } = {}) {
    const reader = upstream.body?.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let finalResponse = null;
    let streamedText = "";
    let streamedThinking = "";
    let failedErr = null;
    let lastPingAt = Date.now();
    let activeRespId = null;

    let liveIdx = 0;
    let liveOpenType = null;
    let liveOpenIdx = -1;
    const closeLiveBlk = () => {
      if (liveOpenType && emit) {
        emit(encodeSse("content_block_stop", { type: "content_block_stop", index: liveOpenIdx }));
        liveOpenType = null;
        liveOpenIdx = -1;
      }
    };
    const ensureLiveBlk = (t) => {
      if (liveOpenType === t) return;
      closeLiveBlk();
      liveOpenIdx = liveIdx++;
      liveOpenType = t;
      if (emit) {
        emit(
          encodeSse("content_block_start", {
            type: "content_block_start",
            index: liveOpenIdx,
            content_block: t === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
          }),
        );
      }
    };

    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith(":")) {
          if (onPing && Date.now() - lastPingAt >= settings.pingIntervalMs) {
            onPing();
            lastPingAt = Date.now();
          }
          continue;
        }
        if (!line.startsWith("data:")) continue;
        const dstr = line.slice(5).trim();
        if (!dstr || dstr === "[DONE]") continue;
        let ev;
        try {
          ev = JSON.parse(dstr);
        } catch {
          continue;
        }

        const evType = ev?.type || "";
        if (evType === "response.created" || evType === "response.in_progress") {
          const rid = ev?.response?.id;
          if (rid) {
            activeRespId = rid;
            respTracker.responseId = rid;
          }
        } else if (evType === "response.reasoning_summary_text.delta" || evType === "response.reasoning.delta") {
          const delta = typeof ev?.delta === "string" ? ev.delta : "";
          if (delta) {
            streamedThinking += delta;
            if (allowLiveChatStream && emit) {
              ensureLiveBlk("thinking");
              emit(
                encodeSse("content_block_delta", {
                  type: "content_block_delta",
                  index: liveOpenIdx,
                  delta: { type: "thinking_delta", thinking: delta },
                }),
              );
            }
          }
        } else if (evType === "response.output_text.delta") {
          const delta = typeof ev?.delta === "string" ? ev.delta : "";
          if (delta) {
            streamedText += delta;
            if (allowLiveChatStream && emit) {
              ensureLiveBlk("text");
              emit(
                encodeSse("content_block_delta", {
                  type: "content_block_delta",
                  index: liveOpenIdx,
                  delta: { type: "text_delta", text: delta },
                }),
              );
            }
          }
        } else if (evType === "response.completed" || evType === "response.incomplete") {
          finalResponse = ev?.response || ev;
        } else if (evType === "response.failed") {
          finalResponse = ev?.response || ev;
          failedErr = finalResponse?.error || ev?.error || { message: "Pascal response failed" };
        } else if (evType === "error") {
          failedErr = ev?.error || { message: ev?.message || "Pascal stream error" };
        }

        if (!allowLiveChatStream && onPing && Date.now() - lastPingAt >= settings.pingIntervalMs) {
          onPing();
          lastPingAt = Date.now();
        }
      }
    }

    if (failedErr) {
      return { failedErr, liveIdx };
    }

    activeRespId ||= finalResponse?.id;
    if (["in_progress", "queued"].includes(finalResponse?.status) && activeRespId) {
      const pollDeadline = Date.now() + (settings.maxDurationSec + 300) * 1000;
      while (Date.now() < pollDeadline && !controller.signal.aborted) {
        await sleep(settings.inProgressPollMs, controller.signal);
        if (onPing && Date.now() - lastPingAt >= settings.pingIntervalMs) {
          onPing();
          lastPingAt = Date.now();
        }
        try {
          const pResp = await upstreamFetch(
            `${v1Base}/responses/${encodeURIComponent(activeRespId)}`,
            { headers: { Authorization: `Bearer ${apiKey}`, "X-Pascal-Project": projectId }, signal: controller.signal },
          );
          if (pResp.ok) {
            const polled = await pResp.json();
            if (polled?.status && polled.status !== "in_progress" && polled.status !== "queued") {
              finalResponse = polled;
              break;
            }
          }
        } catch {}
      }
    }

    if (controller.signal.aborted) return { failedErr: { message: "Request cancelled" }, liveIdx };
    if (finalResponse?.error || !["completed", "incomplete"].includes(finalResponse?.status)) {
      return { failedErr: finalResponse?.error || { message: "Pascal stream ended without a completed response" }, liveIdx };
    }
    const actual = finalResponse.model?.replace(/^pascal-/, "");
    state.log("info", "Pascal Architect route receipt", {
      requestedModel, sent: target.modelId, returned: actual ?? null,
      returnedEffort: finalResponse.reasoning?.effort ?? null, responseId: finalResponse.id,
    });
    if (/^architect-(low|medium|high|pro)$/.test(actual) && actual !== target.modelId) {
      return { failedErr: { code: "model_mismatch", message: `Requested ${target.modelId}, Pascal reported ${actual}` }, liveIdx };
    }
    const outputText = extractOutputTextFromResponse(finalResponse) || streamedText;
    if (finalResponse.incomplete_details?.reason === "max_credits" && !outputText.trim()) {
      return { failedErr: {
        code: "max_credits",
        message: `Pascal stopped ${target.modelId} at its credit limit before returning an answer. No retry was sent.`,
      }, liveIdx };
    }
    const reasoningText = extractReasoningFromResponse(finalResponse) || streamedThinking;
    const respId = finalResponse?.id || activeRespId || msgId;
    respTracker.responseId = null;

    if (allowLiveChatStream && emit) {
      if (liveIdx === 0 && outputText) {
        ensureLiveBlk("text");
        emit(
          encodeSse("content_block_delta", {
            type: "content_block_delta",
            index: liveOpenIdx,
            delta: { type: "text_delta", text: outputText },
          }),
        );
      } else if (liveIdx === 0) {
        ensureLiveBlk("text");
      }
      closeLiveBlk();
    }

    return {
      response: finalResponse,
      respId,
      outputText,
      reasoningText,
      streamedAlready: allowLiveChatStream,
    };
  }

  async function executeResponsesTurn(
    prevId,
    startIdx,
    extraHint = "",
    { allowLiveChatStream = false, emit = null, onPing = null, initialOpened = null } = {},
  ) {
    const payload = initialOpened?.payload ?? buildPayload(prevId, startIdx, extraHint);
    const maxBusyRetries = 18;

    for (let busyAttempt = 0; busyAttempt <= maxBusyRetries; busyAttempt++) {
      if (controller.signal.aborted) return null;

      let opened;
      if (busyAttempt === 0 && initialOpened) {
        opened = initialOpened;
        initialOpened = null;
        if (opened === preOpened) preOpenedConsumed = true;
      } else {
        opened = await openUpstreamOnce(payload);
      }
      if (opened.aborted || controller.signal.aborted) return null;

      if (!opened.ok) {
        if (opened.status === 409 && opened.code === "turn_in_progress" && busyAttempt < maxBusyRetries) {
          if (onPing) onPing();
          state.log("warn", "Pascal project turn_in_progress; waiting to retry", {
            attempt: busyAttempt + 1,
            model: target.modelId,
            runningResponseId: opened.errJson?.error?.response_id || null,
          });
          await sleep(settings.busyRetryMs, controller.signal);
          continue;
        }
        throw makeUpstreamError(opened);
      }

      const res = await consumeUpstreamStream(opened.upstream, { allowLiveChatStream, emit, onPing });
      if (res.failedErr) {
        const code = res.failedErr?.code || "";
        if (code === "turn_in_progress" && busyAttempt < maxBusyRetries && res.liveIdx === 0) {
          if (onPing) onPing();
          state.log("warn", "Pascal Responses SSE reported turn_in_progress; waiting to retry", {
            attempt: busyAttempt + 1,
            model: target.modelId,
          });
          await sleep(settings.busyRetryMs, controller.signal);
          continue;
        }
        const status = code === "max_credits" ? 402 : code === "turn_in_progress" ? 409 : code === "turn_not_found" ? 404 : 502;
        const e = makePascalHttpError(status, `[Pascal ${code || "failed"}] ${res.failedErr?.message || "Response failed"}`, code);
        e.anthropicType = mapStatusToAnthropicErrorType(status, code);
        throw e;
      }
      return res;
    }

    const e = makePascalHttpError(409, "[Pascal 409] Project stayed busy (turn_in_progress) after retries.");
    e.anthropicType = "rate_limit_error";
    throw e;
  }

  // Pre-stream probe of the initial POST /api/v1/responses so auth/quota/bad-request errors
  // return proper HTTP error statuses for Magpie failover before committing to a 200 SSE stream.
  try {
    let attemptOpened = await openUpstreamOnce(buildPayload(usePreviousId, deltaStartIdx, ""));
    if (attemptOpened.aborted || controller.signal.aborted) {
      cleanup();
      return anthropicErrorResponse(499, "api_error", "Request cancelled.");
    }
    if (
      !attemptOpened.ok &&
      usePreviousId &&
      isStaleTurn(attemptOpened.code, attemptOpened.status)
    ) {
      state.log("warn", "previous_response_id not found; retrying with full conversation context", {
        previousResponseId: usePreviousId,
      });
      state.responsesThreadCache.delete(threadKey);
      usePreviousId = null;
      deltaStartIdx = 0;
      attemptOpened = await openUpstreamOnce(buildPayload(null, 0, ""));
      if (attemptOpened.aborted || controller.signal.aborted) {
        cleanup();
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
    }

    if (!attemptOpened.ok) {
      const retryableBusy = attemptOpened.status === 409 && attemptOpened.code === "turn_in_progress";
      if (!retryableBusy) {
        const err = makeUpstreamError(attemptOpened);
        cleanup();
        state.log("warn", "Pascal /api/v1/responses failed before stream start", {
          status: err.httpStatus,
          error: err.message,
        });
        return anthropicErrorResponse(
          err.httpStatus,
          err.anthropicType,
          err.message,
          err.httpStatus === 403 ? { "x-magpie-sign-in": "kept" } : {},
        );
      }
    }
    preOpened = attemptOpened;
  } catch (err) {
    cleanup();
    if (controller.signal.aborted) {
      return anthropicErrorResponse(499, "api_error", "Request cancelled.");
    }
    const status = err.httpStatus || 502;
    const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
    state.log("warn", "Pascal /api/v1/responses failed before stream start", { status, error: err.message });
    return anthropicErrorResponse(
      status,
      errType,
      err.message,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }

  async function runToCompletion({ allowLiveChat, emit, onPing }) {
    let outcome;
    try {
      outcome = await executeResponsesTurn(usePreviousId, deltaStartIdx, "", {
        allowLiveChatStream: allowLiveChat,
        emit,
        onPing,
        initialOpened: preOpened,
      });
    } catch (firstErr) {
      if (usePreviousId && isStaleTurn(firstErr.pascalCode, firstErr.httpStatus)) {
        state.log("warn", "previous_response_id not found; retrying with full conversation context", {
          previousResponseId: usePreviousId,
        });
        state.responsesThreadCache.delete(threadKey);
        usePreviousId = null;
        deltaStartIdx = 0;
        outcome = await executeResponsesTurn(null, 0, "", {
          allowLiveChatStream: allowLiveChat,
          emit,
          onPing,
        });
      } else {
        throw firstErr;
      }
    }

    if (!outcome || controller.signal.aborted) return null;

    let parsed = parseAgentOutput(outcome.outputText || "", allowedToolNames, settings.maxImagesPerRequest);
    let retried = false;

    // A small Responses delta can be legitimate. Only retry a rejection or a
    // low-usage tool turn that did not return a valid decision. Share one retry.
    const reportedInput = outcome.response?.usage?.input_tokens ?? 0;
    const invalidDecision = hasTools && !parsed.hasToolUse && parsed.parsedMode !== "final";
    const missedImages = currentImages && !parsed.hasToolUse &&
      (looksLikeImageRefusal(parsed.blocks[0]?.text) ||
        (invalidDecision && reportedInput > 0 && reportedInput < 18000));
    const sceneRefusal = invalidDecision &&
      (looksLikePascalSceneRefusal(outcome.outputText) || looksLikePascalCannedGreeting(outcome.outputText));
    if ((missedImages || sceneRefusal) && outcome.response?.status !== "incomplete") {
      state.log("warn", "Retrying Pascal Architect turn once with an explicit reminder", {
        reason: missedImages ? "image_read" : "scene_refusal",
        respId: outcome.respId,
        model: target.modelId,
      });
      retried = true;
      const previous = outcome.respId === msgId ? null : outcome.respId;
      const retryOut = await executeResponsesTurn(
        previous,
        previous ? chatMsgs.length : 0,
        hasTools
          ? "Return ONLY the JSON decision object for the external CLI. Use {\"mode\":\"tools\",\"calls\":[...]} or {\"mode\":\"final\",\"text\":\"...\"}."
          : "Answer the original question in the user's language after viewing the images.",
        { allowLiveChatStream: false, emit: null, onPing },
      );
      if (retryOut && !controller.signal.aborted) {
        outcome = retryOut;
        parsed = parseAgentOutput(outcome.outputText || "", allowedToolNames, settings.maxImagesPerRequest);
      }
    }

    if (controller.signal.aborted) return null;

    if (outcome.response?.id && outcome.response.status === "completed") {
      state.responsesThreadCache.set(threadKey, {
        lastResponseId: outcome.respId,
        assistantKey: messageKey({ role: "assistant", content: parsed.blocks }),
        lastMsgCount: chatMsgs.length + 1,
        prevUserCount: chatMsgs.length,
        prevUserHash: computePrefixHash(chatMsgs.length),
      });
      if (state.responsesThreadCache.size > 64) {
        const oldestKey = state.responsesThreadCache.keys().next().value;
        state.responsesThreadCache.delete(oldestKey);
      }
    }

    const {
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens,
      cacheReported,
      usageKeys,
      anthropicUsage,
    } = extractPascalUsage(outcome.response, null, outcome.outputText);
    state.recordProjectTurnStats(origin, apiKeyHash, projectId, sessionKey, inputTokens);

    const finalBlocks = [];
    if (outcome.reasoningText) {
      finalBlocks.push({ type: "thinking", thinking: outcome.reasoningText });
    }
    finalBlocks.push(...parsed.blocks);
    const stopReason = parsed.hasToolUse
      ? "tool_use"
      : outcome.response?.status === "incomplete"
        ? "max_tokens"
        : "end_turn";

    state.log("info", "Pascal /api/v1/responses turn completed", {
      respId: outcome.respId,
      model: target.modelId,
      status: outcome.response?.status || "completed",
      inputTokens,
      cachedTokens,
      ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
      cacheReported,
      usageKeys,
      outputTokens,
      stopReason,
      deltaMode: Boolean(usePreviousId),
      ...(retried ? { retried: true } : {}),
    });

    return {
      id: outcome.respId || msgId,
      finalBlocks,
      stopReason,
      anthropicUsage,
      streamedAlready: outcome.streamedAlready,
    };
  }

  if (!isStream) {
    try {
      const done = await runToCompletion({ allowLiveChat: false, emit: null, onPing: null });
      if (!done || controller.signal.aborted) {
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
      return new Response(
        JSON.stringify({
          id: done.id,
          type: "message",
          role: "assistant",
          model: requestedModel,
          content: done.finalBlocks,
          stop_reason: done.stopReason,
          stop_sequence: null,
          usage: done.anthropicUsage,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        },
      );
    } catch (err) {
      if (controller.signal.aborted) {
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
      const status = err.httpStatus || 502;
      const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
      state.log("warn", "Pascal /api/v1/responses turn failed", { status, error: err.message });
      return anthropicErrorResponse(
        status,
        errType,
        err.message,
        status === 403 ? { "x-magpie-sign-in": "kept" } : {},
      );
    } finally {
      cleanup();
    }
  }

  const stream = new ReadableStream({
    async start(streamCtrl) {
      let closed = false;
      const safeEnqueue = (chunk) => {
        if (closed || controller.signal.aborted) return;
        try {
          streamCtrl.enqueue(chunk);
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          streamCtrl.close();
        } catch {}
      };

      try {
        safeEnqueue(
          encodeSse("message_start", {
            type: "message_start",
            message: {
              id: msgId,
              type: "message",
              role: "assistant",
              model: requestedModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          }),
        );

        const done = await runToCompletion({
          // Do not stream a rejected image answer before its replacement.
          allowLiveChat: !hasTools && !currentImages,
          emit: safeEnqueue,
          onPing: () => safeEnqueue(encodeSse("ping", { type: "ping" })),
        });
        if (!done || controller.signal.aborted) {
          safeClose();
          return;
        }

        if (!done.streamedAlready) {
          emitAnthropicBlocks(safeEnqueue, done.finalBlocks);
        }

        safeEnqueue(
          encodeSse("message_delta", {
            type: "message_delta",
            delta: { stop_reason: done.stopReason, stop_sequence: null },
            usage: done.anthropicUsage,
          }),
        );
        safeEnqueue(encodeSse("message_stop", { type: "message_stop" }));
        safeClose();
      } catch (err) {
        if (!controller.signal.aborted) {
          const status = err.httpStatus || 502;
          const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
          state.log("warn", "Pascal /api/v1/responses turn failed during stream", {
            status,
            error: err.message,
          });
          safeEnqueue(
            encodeSse("error", {
              type: "error",
              error: { type: errType, message: err.message },
            }),
          );
        }
        safeClose();
      } finally {
        cleanup();
      }
    },
    cancel() {
      onAbort();
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

export function createPascalFetch({
  getAuth,
  state,
  getSettings,
  upstreamFetch = globalThis.fetch,
}) {
  return async function pascalFetch(input, init = {}) {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const pathname = url.pathname.replace(/\/+$/, "");
    const method = String(init?.method ?? (input instanceof Request ? input.method : "POST")).toUpperCase();
    const headers = readRequestHeaders(input, init);
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (method !== "POST") {
      return anthropicErrorResponse(404, "not_found_error", `Unsupported method/route: ${method} ${pathname}`);
    }

    let body;
    try {
      body = await readRequestJson(input, init);
    } catch (err) {
      return anthropicErrorResponse(400, "invalid_request_error", `Invalid JSON body: ${err.message}`);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return anthropicErrorResponse(400, "invalid_request_error", "Expected a Messages request object.");
    }
    if (pathname.endsWith("/messages/count_tokens")) {
      return handleCountTokens(body);
    }

    if (!pathname.endsWith("/messages")) {
      return anthropicErrorResponse(404, "not_found_error", `Unsupported route: ${method} ${pathname}`);
    }

    const auth = await getAuth();
    const apiKey = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : "";
    if (!apiKey) {
      return anthropicErrorResponse(401, "authentication_error", "Missing Pascal API key.");
    }

    const settings = getSettings(auth);
    const origin = settings.origin;
    const accountDefaults = {
      workspaceId: settings.workspaceId,
      projectId: settings.projectId,
    };
    const requestedModel = body.model;
    const effortHeader = safeDecodeHeader(headers.get("x-magpie-effort"));
    body.messages = normalizeMessages(Array.isArray(body.messages) ? body.messages : []);
    const currentImages = turnHasImages(body.messages);
    const target = resolveTargetEngine(requestedModel, body, effortHeader, currentImages);
    if (!target) {
      return anthropicErrorResponse(400, "invalid_request_error", "Unknown or missing Pascal model or Architect effort.");
    }
    if (target.hybrid && !currentImages) body.messages = textHistory(body.messages);
    if (!body.messages.some(m => m?.role === "user")) {
      return anthropicErrorResponse(400, "invalid_request_error", "Missing user message.");
    }
    state.log("info", "Resolved Pascal route", {
      requestedModel, engine: target.mode, model: target.modelId, hybrid: !!target.hybrid,
      clientEffort: effortHeader || body.output_config?.effort || body.reasoning?.effort,
      effectiveEffort: target.effort ?? target.modelId.slice("architect-".length),
    });

    if (isConnectivityProbe(body) && !hasImages(body.messages[0])) {
      return handleVerifyProbe({
        origin,
        apiKey,
        headers,
        body,
        accountDefaults,
        settings,
        state,
        signal: requestSignal,
        upstreamFetch,
      });
    }

    const housekeeping = detectInternalHousekeeping(body);
    if (housekeeping?.unsupported) {
      return anthropicErrorResponse(400, "invalid_request_error", "Pascal cannot authorize local CLI actions. Use manual permissions.");
    }
    if (housekeeping) {
      state.log("info", "Handled internal housekeeping request locally", {
        kind: housekeeping.kind,
        model: requestedModel,
      });
      return syntheticAnthropicResponse(requestedModel, housekeeping.reply, Boolean(body.stream));
    }

    const magpieWorkDir = safeDecodeHeader(headers.get("x-magpie-work-dir"));
    const magpieSession = safeDecodeHeader(headers.get("x-magpie-session") || headers.get("x-pascal-session"));

    if (target.mode === "architect") {
      return handleArchitectResponses({
        origin,
        apiKey,
        headers,
        body,
        requestedModel,
        target,
        accountDefaults,
        settings,
        fallbackWorkDir: magpieWorkDir,
        magpieSession,
        state,
        requestSignal,
        upstreamFetch,
      });
    }

    return handleAutomationModelRun({
      origin,
      apiKey,
      headers,
      body,
      requestedModel,
      target,
      accountDefaults,
      settings,
      fallbackWorkDir: magpieWorkDir,
      magpieSession,
      state,
      requestSignal,
      upstreamFetch,
    });
  };
}
