import {
  ASSET_CHUNK_CHARS, MAX_EVENT_BYTES, automationTask, buildAssetOverflowEvent,
  extractLatestUserGoal, jsonByteLength, sha256,
} from "./protocol.mjs";
import { deletePascalContextAsset, makePascalHttpError, uploadPascalContextAsset } from "./pascal-client.mjs";

const RECENT_BYTES = 8192;
const IDLE_MS = 5 * 60 * 1000;
const MAX_PAGES = 32;
const MAX_CACHED_FILES = 96;

// Files are immutable. A cancelled request can release its reference without
// interrupting a second run that is uploading or reading the same page.
function leasePage(cache, range, upload, remove, leases) {
  const key = range.prefix + ":" + range.start;
  let page = cache.get(key);
  if (!page) {
    const controller = new AbortController();
    page = { ...range, users: 0, ready: upload(controller.signal) };
    page.expire = () => {
      if (page.users || cache.get(key) !== page) return;
      clearTimeout(page.timer);
      cache.delete(key);
      controller.abort();
      void page.ready.then(remove, () => {});
    };
  }
  clearTimeout(page.timer);
  cache.delete(key);
  cache.set(key, page);
  page.users++;
  leases.push(success => {
    if (success) page.keep = true;
    if (--page.users) return;
    if (!page.keep) return page.expire();
    page.timer = setTimeout(page.expire, IDLE_MS);
    page.timer.unref?.();
    for (const candidate of cache.values()) {
      if (cache.size <= MAX_CACHED_FILES) break;
      candidate.expire();
    }
  });
  return page.ready;
}

async function waitForUpload(promise, signal) {
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

// Prefer existing files, including a previous oversize current turn. A short
// inline gap before such a file must not cause that entire file to be uploaded again.
function planPages(cache, scope, prefix, startIdx, firstCurrent) {
  const candidates = [...cache.values()].filter(p =>
    p.scope === scope && p.start >= startIdx && p.end <= firstCurrent && p.prefix === prefix[p.end]
  ).sort((a, b) => a.start - b.start || b.end - a.end);
  const ranges = [];
  let start = startIdx;
  for (const page of candidates) {
    if (page.start < start) continue;
    if (page.start > start) ranges.push({ start, end: page.start });
    ranges.push(page);
    start = page.end;
  }
  // Keep the manifest bounded without rebuilding the whole transcript at the limit.
  while (ranges.length >= MAX_PAGES) {
    let at = 0;
    for (let i = 1; i + 3 < ranges.length; i++) {
      if (ranges[i + 3].end - ranges[i].start < ranges[at + 3].end - ranges[at].start) at = i;
    }
    ranges.splice(at, 4, { start: ranges[at].start, end: ranges[at + 3].end });
  }
  return ranges;
}

// Both forwarding and the local count_tokens estimate use the same packing
// rules. The estimator supplies file metadata only and cannot call Pascal.
export function estimateAutomationContext(bundle, hasTools) {
  const describe = getText => {
    const text = getText();
    return { id: "asset_0000000000000000", name: "pascal2cc-ctx-estimate.txt",
      bytes: Buffer.byteLength(text), chars: text.length };
  };
  return pack(bundle, { hasTools, cache: new Map(), file: describe });
}

export async function prepareAutomationContext(bundle, opts) {
  const { state, origin, apiKey, projectId, scope, signal, upstreamFetch, hasTools, leases, hasSession } = opts;
  const cache = state.historyAssets;
  const remove = asset => deletePascalContextAsset(origin, apiKey, projectId, asset.id, state.log, upstreamFetch);
  const file = async (getText, range) => {
    const upload = async uploadSignal => {
      const doc = getText();
      const asset = await uploadPascalContextAsset(origin, apiKey, projectId, doc, uploadSignal, upstreamFetch);
      return { ...asset, chars: doc.length };
    };
    if (range) return leasePage(cache, range, upload, remove, leases);
    const asset = await upload(signal);
    leases.push(() => { void remove(asset); });
    return asset;
  };
  const event = await pack(bundle, { hasTools, cache, scope, signal, hasSession, file, log: state.log });
  signal.throwIfAborted();
  return event;
}

async function pack(bundle, { hasTools, cache, scope, signal, hasSession, file, log }) {
  const wait = promise => signal ? waitForUpload(promise, signal) : promise;
  // Compaction explicitly requests the whole history. A one-off prompt
  // without a session also needs no reusable file.
  if (!bundle.history || (!hasSession && !bundle.history.firstCurrent)) {
    return buildAssetOverflowEvent(await file(() => bundle.fullDoc), bundle, hasTools);
  }

  const { rows, sources, firstCurrent, startIdx, sections, anchor, earliestUserGoal } = bundle.history;
  const prefix = [scope];
  for (let i = 0; scope && i < rows.length; i++) {
    // Hash original messages. The same tool output renders as a digest as it ages.
    prefix.push(sha256(prefix[i] + JSON.stringify([sources[i].role, sources[i].content])));
  }
  const segment = (start, end) => file(
    () => sections.slice(start - startIdx, end - startIdx).join(""),
    { start, end, prefix: prefix[end], scope },
  );
  const historyPage = async ({ start, end }) => {
    const asset = await segment(start, end);
    return {
      id: asset.id, from: start + 1, to: end, chunkChars: ASSET_CHUNK_CHARS,
      lastOffset: Math.floor((asset.chars - 1) / ASSET_CHUNK_CHARS) * ASSET_CHUNK_CHARS,
    };
  };
  const ranges = planPages(cache, scope, prefix, startIdx, firstCurrent);
  const pages = await wait(Promise.all(ranges.map(historyPage)));
  let start = ranges.at(-1)?.end ?? startIdx;
  const current = rows.slice(firstCurrent);
  const recent = rows.slice(start, firstCurrent);
  const data = {
    ...automationTask(bundle.task, bundle.imageAssetIds),
    ...(bundle.wsContext && { context: bundle.wsContext }),
    ...(bundle.cue && { instruction: bundle.cue.trim() }),
    // The original goal survives the configured history cutoff, even when
    // the remaining dialogue fits inline or the first available page changes.
    ...(anchor && { originalGoal: rows[0].content.slice(0, 4000) }),
    historyAssets: pages,
    dialogue: current,
  };
  let result = { type: "workflow.step", data };

  // Measure the current turn separately. A huge new tool result should not
  // force a tiny preceding exchange into an extra project file.
  const currentBytes = jsonByteLength(result);
  const recentBytes = jsonByteLength(recent);
  if (recent.length && (recentBytes > RECENT_BYTES ||
      (currentBytes <= MAX_EVENT_BYTES && currentBytes + recentBytes - 1 > MAX_EVENT_BYTES))) {
    pages.push(await wait(historyPage({ start, end: firstCurrent })));
    start = firstCurrent;
  }
  if (jsonByteLength(result) > MAX_EVENT_BYTES) {
    const asset = await wait(segment(firstCurrent, rows.length));
    result = buildAssetOverflowEvent(asset, bundle, hasTools);
    result.data.historyAssets = pages;
    if (data.originalGoal) result.data.originalGoal = data.originalGoal;
    result.data.dialogue = [];
  }
  const inline = rows.slice(start, firstCurrent);
  result.data.dialogue = [...inline, ...result.data.dialogue];
  let room = Math.min(RECENT_BYTES - jsonByteLength(inline), MAX_EVENT_BYTES - jsonByteLength(result));
  for (let i = start - 1; i >= startIdx; i--) {
    const cost = jsonByteLength(rows[i]) + 1;
    if (cost > room) {
      if (i === firstCurrent - 1 && room > 2400) {
        result.data.dialogue.unshift({ role: rows[i].role, content: "[Excerpt] " + rows[i].content.slice(-360) });
      }
      break;
    }
    room -= cost;
    result.data.dialogue.unshift(rows[i]);
  }
  // A short "continue" needs the preceding user request, even when a large
  // assistant reply or tool result separates it from the inline dialogue.
  if (pages.length) {
    const previous = extractLatestUserGoal(sources.slice(0, firstCurrent));
    const goal = previous || earliestUserGoal;
    if (goal && !result.data.originalGoal?.includes(goal) && !result.data.instruction?.includes(goal) &&
        !result.data.latestUserGoal?.includes(goal) &&
        !result.data.dialogue.some(row => row.content.includes(goal))) {
      result.data.previousUserGoal = goal;
      if (jsonByteLength(result) > MAX_EVENT_BYTES) delete result.data.previousUserGoal;
    }
  }
  if (jsonByteLength(result) > MAX_EVENT_BYTES) {
    throw makePascalHttpError(413, "Pascal context references exceed the event limit.");
  }
  log?.("info", "Packed Pascal Automation context", {
    messages: rows.length, historyPages: pages.length, reusedPages: ranges.filter(r => r.ready).length,
    inlineBytes: jsonByteLength(result), requiredFileChars: result.data.contextAsset?.totalChars || 0,
  });
  return result;
}
