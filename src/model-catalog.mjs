import {
  ALL_MODELS, ARCHITECT_MODEL_ALIASES, normalizeModelId, resolveTargetEngine, runtimeModel,
} from "./models.mjs";
import { extractWorkspaceIdFromScene, listPascalScenes } from "./pascal-client.mjs";
import { sha256 } from "./protocol.mjs";

const KNOWN = new Map(ALL_MODELS.map(m => [m.id, m]));
const ARCHITECT_IDS = new Map(ALL_MODELS.filter(m => ARCHITECT_MODEL_ALIASES.has(m.id))
  .map(m => [ARCHITECT_MODEL_ALIASES.get(m.id), m.id]));

// Pascal lists the same Architect tier under several spellings. Keep the
// plugin's established picker IDs so saved model selections still work.
function buildCatalog(automations, responses) {
  const entries = new Map();
  const routes = new Map();
  function add(item, mode) {
    const raw = item?.id;
    if (typeof raw !== "string" || !raw.trim() || item.enabled === false) return;
    const clean = normalizeModelId(raw);
    const target = mode === "architect" ? ARCHITECT_MODEL_ALIASES.get(clean) || clean : clean;
    const id = mode === "architect" ? ARCHITECT_IDS.get(target) || target : clean;
    if (!id || entries.has(id)) return;
    const known = KNOWN.get(id);
    entries.set(id, known || {
      id, name: (item.name || raw) + " (Pascal)",
      context: item.contextWindow || 1000000, output: item.maxOutputTokens || 128000,
      reasoning: true, variants: mode === "architect" ? {} : KNOWN.get("claude-opus-5-6").variants,
    });
    routes.set(id, { mode, modelId: mode === "architect" ? target : raw });
  }
  for (const item of responses) add(item, "architect");
  for (const item of automations) add(item, "automation");
  // This existing convenience ID selects Sonnet with low effort.
  if (entries.has("claude-sonnet-5-6") && !entries.has("claude-haiku-5-5")) {
    entries.set("claude-haiku-5-5", KNOWN.get("claude-haiku-5-5"));
  }
  const models = ALL_MODELS.filter(m => entries.has(m.id));
  for (const [id, item] of entries) if (!KNOWN.has(id)) models.push(item);
  return { models, routes };
}

export function createModelCatalog(getSettings, upstreamFetch) {
  const accounts = new Map();
  const keyFor = (auth, settings) => JSON.stringify([
    settings.origin, sha256(auth.key.trim()), settings.workspaceId, settings.projectId,
  ]);

  async function discover(auth, settings, signal) {
    const { origin, projectId } = settings;
    const apiKey = auth.key.trim();
    const options = { method: "GET", signal, headers: { Authorization: `Bearer ${apiKey}` } };
    async function read(path, field) {
      const response = await upstreamFetch(origin + path, options);
      if (response.status === 403) return [];
      if (!response.ok) throw Object.assign(new Error(`Pascal model list HTTP ${response.status}`), {
        httpStatus: response.status,
      });
      const list = (await response.json())?.[field];
      if (!Array.isArray(list)) throw new Error("Invalid Pascal model list");
      return list;
    }
    async function automationModels() {
      let workspaceId = settings.workspaceId;
      if (!workspaceId) {
        const scenes = await listPascalScenes(origin, apiKey, signal, upstreamFetch);
        const scene = projectId && scenes.find(s => (s.id || s.projectId) === projectId);
        workspaceId = extractWorkspaceIdFromScene(scene || scenes[0]);
      }
      if (!workspaceId) throw new Error("No Pascal workspace available");
      return read("/api/workspace/automations?workspaceId=" + encodeURIComponent(workspaceId), "models");
    }
    const [automations, responses] = await Promise.all([
      automationModels(), read("/api/v1/models", "data"),
    ]);
    signal.throwIfAborted();
    return buildCatalog(automations, responses);
  }

  async function list(auth, signal) {
    const settings = getSettings(auth);
    let catalog, fallback = false;
    if (auth?.type === "api" && auth.key?.trim()) {
      const key = keyFor(auth, settings);
      try {
        catalog = await discover(auth, settings, signal || AbortSignal.timeout(12000));
        accounts.set(key, catalog);
      } catch (err) {
        signal?.throwIfAborted();
        if (err.httpStatus === 401) {
          accounts.delete(key);
          throw Object.assign(new Error("Pascal API key rejected (HTTP 401)"), { signIn: "expired", httpStatus: 401 });
        }
        catalog = accounts.get(key);
        fallback = true;
      }
    }
    const models = Object.fromEntries((catalog?.models || ALL_MODELS).map(m => [m.id, runtimeModel(m, settings.origin + "/v1")]));
    if (fallback) {
      models[Symbol.for("magpie.fellBack")] = true;
      models[Symbol.for("magpie.fellBackWhy")] = "Pascal model discovery failed. Showing the last available list.";
    }
    return models;
  }

  async function resolve(auth, body, effortHeader, signal) {
    if (!normalizeModelId(body.model)) return null;
    const key = keyFor(auth, getSettings(auth));
    // A newly started host can have Magpie's persisted list but no in-memory
    // routes. Verify unknown names with the vendor before starting a run.
    if (!accounts.has(key) && !resolveTargetEngine(body.model, body, effortHeader)) {
      await list(auth, signal);
    }
    const routes = accounts.get(key)?.routes;
    const target = resolveTargetEngine(body.model, body, effortHeader, routes);
    if (!target || !routes) return target;
    // Accept old aliases only when the underlying engine is available.
    return [...routes.values()].some(r => r.mode === target.mode && r.modelId === target.modelId) ? target : null;
  }
  return { list, resolve };
}
