export const PROVIDER = "pascal";
export const DEFAULT_ORIGIN = "https://editor.pascal.app";
export const ANTHROPIC_NPM = "@ai-sdk/anthropic";

const STANDARD_EFFORT_VARIANTS = {
  low: {},
  medium: {},
  high: {},
  max: {},
};

const FAST_EFFORT_VARIANTS = {
  none: {},
  minimal: {},
  low: {},
  medium: {},
};

export const FLASH = "deepseek-v4-1-flash";
export const FLASH_VISION = "deepseek-v4-1-flash-vision";

export const PRIMARY_MODELS = [
  {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6 (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "1M · Auto",
  },
  {
    id: FLASH, name: "DeepSeek V4.1 Flash (Pascal Automation)", context: 1000000, output: 128000,
    reasoning: true, variants: FAST_EFFORT_VARIANTS, tag: "Auto",
  },
  {
    id: FLASH_VISION, name: "DeepSeek V4.1 Flash + Architect High for images", context: 1000000, output: 128000,
    reasoning: true, variants: FAST_EFFORT_VARIANTS, tag: "Hybrid",
  },
  ...["pro", "high"].map(tier => ({
    id: "architect-" + tier,
    name: "Pascal Architect " + (tier === "pro" ? "Pro" : "High"),
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: {},
    tag: "Responses",
  })),
  {
    id: "claude-opus-5-6-architect-pro",
    name: "Architect Pro (legacy Claude alias)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: {},
    tag: "1M · Pro",
  },
  {
    id: "claude-opus-5-6-architect-high",
    name: "Architect High (legacy Claude alias)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: {},
    tag: "1M · High",
  },
  {
    id: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6 (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "1M · Auto",
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2 (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "1M · Auto",
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Sonnet 5.6 Fast (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: FAST_EFFORT_VARIANTS,
    tag: "1M · Fast",
  },
];

export const EXTRA_MODELS = [
  {
    id: "architect-medium",
    name: "Architect Medium (Pascal Responses)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: {},
    tag: "Responses",
  },
  {
    id: "architect-low",
    name: "Architect Low (Pascal Responses)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: {},
    tag: "Responses",
  },
  {
    id: "gpt-6-3-astra",
    name: "GPT 6.3 Astra (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gpt-6-2-astra",
    name: "GPT 6.2 Astra (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gpt-6-2-sol",
    name: "GPT 6.2 Sol (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gpt-6-sol",
    name: "GPT 6 Sol (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gpt-6-1-terra",
    name: "GPT 6.1 Terra (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gpt-6-luna",
    name: "GPT 6 Luna (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "grok-4-7",
    name: "Grok 4.7 (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "amazon-ergo-1-0",
    name: "Amazon Ergo 1.0 (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "glm-5-4",
    name: "GLM 5.4 (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "kimi-k3-1-pro",
    name: "Kimi K3.1 Pro (Pascal)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro (Pascal Automation)",
    context: 1000000,
    output: 128000,
    reasoning: true,
    variants: STANDARD_EFFORT_VARIANTS,
    tag: "Auto",
  },
];

export const ALL_MODELS = [...PRIMARY_MODELS, ...EXTRA_MODELS];

export const ARCHITECT_MODEL_ALIASES = new Map([
  ["architect", "architect-medium"],
  ["architect-low", "architect-low"],
  ["architect-medium", "architect-medium"],
  ["architect-high", "architect-high"],
  ["architect-pro", "architect-pro"],
  ["pascal-architect", "architect-medium"],
  ["pascal-architect-low", "architect-low"],
  ["pascal-architect-medium", "architect-medium"],
  ["pascal-architect-high", "architect-high"],
  ["pascal-architect-pro", "architect-pro"],
  ["claude-opus-5-6-architect-low", "architect-low"],
  ["claude-opus-5-6-architect-medium", "architect-medium"],
  ["claude-opus-5-6-architect-high", "architect-high"],
  ["claude-opus-5-6-architect-pro", "architect-pro"],
]);

export const KNOWN_AUTOMATION_MODELS = new Set(
  ALL_MODELS.map(m => m.id).filter(id => !ARCHITECT_MODEL_ALIASES.has(id) && id !== FLASH_VISION && id !== "claude-haiku-5-5"),
);

export function configModel(m) {
  const variants = m.variants && Object.keys(m.variants).length > 0 ? m.variants : undefined;
  return {
    name: m.name,
    limit: { context: m.context, output: m.output },
    reasoning: Boolean(m.reasoning),
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    ...(variants ? { variants } : {}),
    ...(m.tag ? { tag: m.tag } : {}),
  };
}

export function runtimeModel(m, apiUrl) {
  const variants = m.variants && Object.keys(m.variants).length > 0 ? m.variants : {};
  return {
    id: m.id,
    providerID: PROVIDER,
    name: m.name,
    api: { id: m.id, url: apiUrl, npm: ANTHROPIC_NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context, output: m.output },
    capabilities: {
      temperature: true,
      reasoning: Boolean(m.reasoning),
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
    },
    variants,
    ...(m.tag ? { tag: m.tag } : {}),
  };
}

export function resolveEffort(body, defaultEffort, effortHeader = "") {
  const raw = String(
    effortHeader || body?.output_config?.effort || body?.reasoning?.effort || "",
  )
    .trim()
    .toLowerCase();
  if (raw === "max" || raw === "xhigh") return "xhigh";
  if (raw === "high") return "high";
  if (raw === "medium") return "medium";
  if (raw === "low") return "low";
  if (raw === "minimal") return "minimal";
  if (raw === "none") return "none";

  if (body?.thinking?.type === "disabled") return "low";
  if (body?.thinking?.type === "enabled") return "high";
  return defaultEffort;
}

// Only explicit catalog entries may start billable work. A fixed tier wins over
// the generic effort that Claude Code / Magpie may attach to every request.
export function resolveTargetEngine(requestedModel, body, effortHeader = "", currentImages = false) {
  if (typeof requestedModel !== "string") return null;
  const id = requestedModel.trim().toLowerCase()
    .replace(/^pascal\//, "")
    .replace(/(?:\[1m\]|@\d+[km])+$/, "").trim();
  if (id === FLASH_VISION) {
    return currentImages
      ? { mode: "architect", modelId: "architect-high", hybrid: true }
      : { mode: "automation", modelId: FLASH, effort: resolveEffort(body, "medium", effortHeader), hybrid: true };
  }
  if (id === "architect" || id === "pascal-architect") {
    const effort = String(effortHeader || body?.output_config?.effort || body?.reasoning?.effort || "medium")
      .trim().toLowerCase();
    const tier = new Map([
      ["none", "low"], ["minimal", "low"], ["low", "low"], ["medium", "medium"],
      ["high", "high"], ["max", "pro"], ["xhigh", "pro"], ["pro", "pro"],
    ]).get(effort);
    return tier ? { mode: "architect", modelId: "architect-" + tier } : null;
  }
  const modelId = ARCHITECT_MODEL_ALIASES.get(id);
  if (modelId) return { mode: "architect", modelId };
  if (id === "claude-haiku-5-5") {
    return { mode: "automation", modelId: "claude-sonnet-5-6", effort: resolveEffort(body, "low", effortHeader) };
  }
  return KNOWN_AUTOMATION_MODELS.has(id)
    ? { mode: "automation", modelId: id, effort: resolveEffort(body, "medium", effortHeader) }
    : null;
}
