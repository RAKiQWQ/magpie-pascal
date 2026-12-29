import {
  buildToolMetaMap, cleanMessageText, extractTextFromContent,
  formatDialogueMessage, messageHasToolResult, sha256,
} from "./protocol.mjs";
import { makePascalHttpError } from "./pascal-client.mjs";

// Clean the client envelope before routing, fingerprinting, or formatting.
// Drop empty reminder-only messages so they cannot displace a tool result.
export function normalizeMessages(messages) {
  const result = [];
  for (const m of messages) {
    if (m?.role !== "user") {
      result.push(m);
      continue;
    }
    if (typeof m.content === "string") {
      const content = cleanMessageText(m.content);
      if (content) result.push({ ...m, content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    const content = m.content.map(b => b?.type === "text" ? { ...b, text: cleanMessageText(b.text) } : b)
      .filter(b => b && (b.type !== "text" || b.text));
    if (content.length) result.push({ ...m, content });
  }
  return result;
}

function mapImages(content, fn) {
  if (!Array.isArray(content)) return content;
  return content.map(b => {
    if (b.type === "image") return fn(b.source);
    if (b.type === "tool_result") return { ...b, content: mapImages(b.content, fn) };
    return b;
  });
}

// In hybrid mode only the vision route receives pixels. Flash sees its answer.
export function textHistory(messages) {
  return messages.map(m => ({
    ...m,
    content: mapImages(m.content, () => ({
      type: "text", text: "[Prior image omitted on this text turn. Use the prior description if relevant.]",
    })),
  }));
}

export function messageKey(msg) {
  const text = extractTextFromContent(mapImages(msg.content, source => ({
    type: "text", text: sha256(JSON.stringify(source)),
  })));
  return sha256(msg.role + ":" + text.trim());
}

// A client can split one turn into several tool results and a final text message.
export function turnStart(messages) {
  return messages.findLastIndex(m => m?.role === "assistant") + 1;
}

export function turnHasImages(messages) {
  return messages.slice(turnStart(messages)).some(hasImages);
}

export function hasImages(msg) {
  return msg && Array.isArray(msg.content) && msg.content.some(b =>
    b.type === "image" || (b.type === "tool_result" && hasImages(b)));
}

// Materialize images only after choosing the delta and the retained turns.
// A replay rebuilds them from the original blocks, never from a prior upload ID.
export function prepareInput(messages, start, hasTools, settings, hint) {
  const toolMetaMap = buildToolMetaMap(messages);
  const slice = messages.slice(start);
  const recent = new Set(slice.filter(messageHasToolResult).slice(-settings.fullRecentToolTurns));
  const current = turnStart(slice);
  const rows = [];
  let remaining = settings.responsesMaxChars - (hint ? hint.length + 2 : 0);
  let imagesLeft = settings.maxImagesPerRequest;
  let imageCount = 0;
  let inputChars = 0;
  for (let i = slice.length - 1; i >= 0; i--) {
    const m = slice[i];
    const digest = i < current && messageHasToolResult(m) && !recent.has(m);
    const images = [];
    const content = mapImages(m.content, source => {
      images.push(source);
      return { type: "text", text: "[image " + images.length + "]" };
    });
    const formatted = formatDialogueMessage({ ...m, content }, hasTools, {
      toolMetaMap, digestOnly: digest, compactOldAssistant: i < slice.length - 2,
    });
    if (!formatted.content) continue;
    const text = formatted.content;
    const keep = digest ? 0 : Math.min(imagesLeft, images.length);
    const skip = images.length - keep;
    const label = skip ? "\n[Earlier images 1–" + skip + " omitted.]" : "";
    if (text.length + label.length > remaining) {
      throw makePascalHttpError(413, "Architect input exceeds the text budget. Compact the conversation or narrow the tool output.");
    }
    remaining -= text.length + label.length;
    inputChars += text.length + label.length;
    const parts = [{ type: "input_text", text: text + label }];
    for (const src of images.slice(skip)) {
      if (src?.type !== "base64" || !/^image\/(png|jpeg|gif|webp)$/.test(src.media_type) ||
          typeof src.data !== "string" || !src.data.length) {
        throw makePascalHttpError(400, "Architect requires a base64 PNG, JPEG, GIF or WebP image.");
      }
      parts.push({ type: "input_image", image_url: "data:" + src.media_type + ";base64," + src.data });
    }
    imageCount += keep;
    imagesLeft -= keep;
    rows.push({ role: formatted.role, content: keep ? parts : text + label });
  }
  rows.reverse();
  if (hint) {
    const last = rows.at(-1);
    if (last?.role === "user" && typeof last.content === "string") last.content += "\n\n" + hint;
    else if (last?.role === "user") last.content.push({ type: "input_text", text: hint });
    else rows.push({ role: "user", content: hint });
    inputChars += hint.length;
  }
  if (!rows.length) throw makePascalHttpError(400, "No user content after removing client reminders.");
  const input = rows.length === 1 && rows[0].role === "user" && typeof rows[0].content === "string"
    ? rows[0].content : rows;
  return { input, imageCount, inputChars, sentMessages: rows.length };
}
