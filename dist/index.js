// src/index.ts
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { isToolCallEventType, VERSION as PI_VERSION2 } from "@earendil-works/pi-coding-agent";
import { createSession, deleteSession, getSessionPath as getSessionPath3 } from "cc-session-io";
import { createHash as createHash4, randomUUID as randomUUID2 } from "node:crypto";
import { appendFileSync as appendFileSync3, mkdirSync as mkdirSync5, readFileSync as readFileSync6, realpathSync, statSync as statSync3 } from "fs";
import { dirname as dirname4 } from "path";

// src/skills.ts
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
var MCP_SERVER_NAME = "custom-tools";
var MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
function renderSkillsBlock(skills, hasReadTool) {
  if (!hasReadTool || skills.length === 0) return void 0;
  const block = formatSkillsForPrompt(skills).trim();
  if (!block) return void 0;
  return block.replace(
    "Use the read tool to load a skill's file",
    `Use the read tool (${MCP_TOOL_PREFIX}read) to load a skill's file`
  );
}

// src/convert.ts
var PROVIDER_ID = "claude-bridge";
function sanitizeToolId(id, cache) {
  const existing = cache.get(id);
  if (existing) return existing;
  const clean = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  cache.set(id, clean);
  return clean;
}
function mapPiToolNameToSdk(name, customToolNameToSdk = /* @__PURE__ */ new Map()) {
  if (!name) return "";
  const normalized = name.toLowerCase();
  if (normalized.startsWith(MCP_TOOL_PREFIX)) {
    throw new Error(`mapPiToolNameToSdk: "${name}" is already an SDK tool name \u2014 pi history holds pi tool names`);
  }
  return customToolNameToSdk.get(name) ?? customToolNameToSdk.get(normalized) ?? `${MCP_TOOL_PREFIX}${name}`;
}
function messageContentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  let hasText = false;
  for (const block of content) {
    if (block.type === "text" && block.text) {
      parts.push(block.text);
      hasText = true;
    } else if (block.type !== "text" && block.type !== "image") {
      parts.push(`[${block.type}]`);
    }
  }
  return hasText ? parts.join("\n") : "";
}
function toolResultContent(content) {
  if (typeof content === "string" || !Array.isArray(content)) return messageContentToText(content) || "";
  const images = content.filter((b) => b.type === "image" && b.data && b.mimeType);
  if (!images.length) return messageContentToText(content) || "";
  const blocks = [];
  for (const block of content) {
    if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.data && block.mimeType) {
      blocks.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
    } else if (block.type !== "text" && block.type !== "image") {
      blocks.push({ type: "text", text: `[${block.type}]` });
    }
  }
  return blocks;
}
function nonEmptyToolResultContent(msg, customToolNameToSdk) {
  const content = toolResultContent(msg.content);
  if (typeof content !== "string" || content.trim()) return content;
  return msg.isError ? "Command failed with no output" : `(${mapPiToolNameToSdk(msg.toolName, customToolNameToSdk)} completed with no output)`;
}
function convertPiMessages(messages, customToolNameToSdk = /* @__PURE__ */ new Map(), recorded = /* @__PURE__ */ new Map()) {
  const anthropicMessages = [];
  const sources = /* @__PURE__ */ new Map();
  const append = (message, index) => {
    anthropicMessages.push(message);
    sources.set(message, [index]);
  };
  const sanitizedIds = /* @__PURE__ */ new Map();
  let turnResults = null;
  let turnAssistantIdx = null;
  for (const [piIndex, msg] of messages.entries()) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        append({ role: "user", content: msg.content || "[empty]" }, piIndex);
      } else if (Array.isArray(msg.content)) {
        const parts = [];
        for (const block of msg.content) {
          if (block.type === "text" && block.text) parts.push({ type: "text", text: block.text });
          else if (block.type === "image" && block.data && block.mimeType) {
            parts.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
          }
        }
        append({ role: "user", content: parts.length ? parts : "[image]" }, piIndex);
      } else {
        append({ role: "user", content: "[empty]" }, piIndex);
      }
    } else if (msg.role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const blocks = [];
      for (const block of content) {
        if (block.type === "text" && block.text) {
          blocks.push({ type: "text", text: block.text });
        } else if (block.type === "thinking") {
          const sig = block.thinkingSignature;
          if (msg.provider === PROVIDER_ID && sig) {
            blocks.push({ type: "thinking", thinking: block.thinking ?? "", signature: sig });
          }
        } else if (block.type === "toolCall") {
          const toolName = mapPiToolNameToSdk(block.name, customToolNameToSdk);
          blocks.push({ type: "tool_use", id: sanitizeToolId(block.id, sanitizedIds), name: toolName, input: block.arguments ?? {} });
        }
      }
      if (!content.length) continue;
      if (!blocks.length) blocks.push({ type: "text", text: "[incompatible content omitted]" });
      turnResults = null;
      turnAssistantIdx = anthropicMessages.length;
      append({ role: "assistant", content: blocks }, piIndex);
    } else if (msg.role === "toolResult") {
      const id = sanitizeToolId(msg.toolCallId, sanitizedIds);
      const block = recorded.get(msg.toolCallId) ?? { type: "tool_result", tool_use_id: id, content: nonEmptyToolResultContent(msg, customToolNameToSdk), ...msg.isError ? { is_error: true } : {} };
      if (turnResults) {
        turnResults.content.push(block);
        sources.get(turnResults).push(piIndex);
      } else {
        turnResults = { role: "user", content: [block] };
        sources.set(turnResults, [piIndex]);
        anthropicMessages.splice(turnAssistantIdx === null ? anthropicMessages.length : turnAssistantIdx + 1, 0, turnResults);
      }
    }
  }
  return { anthropicMessages, sanitizedIds, origins: anthropicMessages.map((message) => sources.get(message)) };
}

// src/query-process.ts
import { spawn } from "node:child_process";
var QueryProcess = class {
  constructor(stderr) {
    this.stderr = stderr;
  }
  stderr;
  started = false;
  child;
  closed = false;
  resolveExit;
  exited = new Promise((resolve2) => {
    this.resolveExit = resolve2;
  });
  spawn = (options) => {
    if (this.closed || this.started) throw new Error("Query process spawned after close or more than once");
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    this.started = true;
    this.child = child;
    child.stderr.on("data", (data) => this.stderr?.(data.toString()));
    child.once("close", () => this.resolveExit());
    return child;
  };
  /** A query constructor can throw after spawning, before returning a handle. */
  terminate() {
    this.close();
    if (this.child && !this.child.killed) this.child.kill("SIGTERM");
  }
  /** Called only after closing the SDK query, which forbids a deferred spawn. */
  close() {
    this.closed = true;
    if (!this.started) this.resolveExit();
  }
};

// src/session-transcript.ts
import { getSessionPath, parseJsonl } from "cc-session-io";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// src/message-digests.ts
import { createHash } from "node:crypto";
function writeString(hash, value) {
  hash.update(`s${value.length}:`);
  hash.update(value, "utf16le");
}
function writeJson(hash, value, parents = /* @__PURE__ */ new Set()) {
  if (value === null) {
    hash.update("null;");
    return;
  }
  if (typeof value === "string") {
    writeString(hash, value);
    return;
  }
  if (typeof value === "boolean") {
    hash.update(value ? "b1" : "b0");
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Tool arguments must contain finite JSON numbers");
    const number = Object.is(value, -0) ? "0" : String(value);
    hash.update(`d${number.length}:${number}`);
    return;
  }
  if (typeof value !== "object") throw new TypeError(`Unsupported tool argument value: ${typeof value}`);
  if (parents.has(value)) throw new TypeError("Tool arguments must not be cyclic");
  parents.add(value);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError("Tool arguments must use plain arrays");
    hash.update("a[");
    for (let index = 0; index < value.length; index++) writeJson(hash, value[index], parents);
    hash.update("]a");
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Tool arguments must use plain objects");
    hash.update("o{");
    const object = value;
    for (const key of Object.keys(object).sort()) {
      writeString(hash, key);
      writeJson(hash, object[key], parents);
    }
    hash.update("}o");
  }
  parents.delete(value);
}
function contentParts(content) {
  return Array.isArray(content) ? content : [];
}
function isReplayableThinking(message, block) {
  return block.type === "thinking" && message.provider === PROVIDER_ID && !!block.thinkingSignature;
}
function writeUser(hash, message) {
  if (typeof message.content === "string") {
    hash.update("user:string:");
    writeString(hash, message.content || "[empty]");
    return;
  }
  if (!Array.isArray(message.content)) {
    hash.update("user:fallback:");
    writeString(hash, "[empty]");
    return;
  }
  const content = contentParts(message.content);
  const hasParts = content.some((block) => block.type === "text" && !!block.text || block.type === "image" && !!block.data && !!block.mimeType);
  if (!hasParts) {
    hash.update("user:fallback:");
    writeString(hash, "[image]");
    return;
  }
  hash.update("user:blocks[");
  for (const block of content) {
    if (block.type === "text" && block.text) {
      hash.update("text:");
      writeString(hash, block.text);
    } else if (block.type === "image" && block.data && block.mimeType) {
      hash.update("image:");
      writeString(hash, block.mimeType);
      writeString(hash, block.data);
    }
  }
  hash.update("]user");
}
function writeToolResultBlocks(hash, content) {
  hash.update("tool-content:blocks[");
  for (const block of contentParts(content)) {
    if (block.type === "text" && block.text) {
      hash.update("text:");
      writeString(hash, block.text);
    } else if (block.type === "image" && block.data && block.mimeType) {
      hash.update("image:");
      writeString(hash, block.mimeType);
      writeString(hash, block.data);
    } else if (block.type !== "text" && block.type !== "image") {
      hash.update("text:");
      writeString(hash, `[${block.type}]`);
    }
  }
  hash.update("]tool-content");
}
function writeToolResult(hash, message) {
  hash.update("toolResult:");
  writeString(hash, message.toolCallId);
  hash.update(message.isError ? "b1" : "b0");
  const content = contentParts(message.content);
  const hasImage = content.some((block) => block.type === "image" && !!block.data && !!block.mimeType);
  if (hasImage) writeToolResultBlocks(hash, content);
  else {
    hash.update("tool-content:text:");
    writeString(hash, messageContentToText(message.content));
  }
}
function writeAssistant(hash, message) {
  const content = Array.isArray(message.content) ? message.content : [];
  if (!content.length) {
    hash.update("assistant:omitted");
    return;
  }
  const converted = content.some((block) => block.type === "text" && !!block.text || block.type === "toolCall" || isReplayableThinking(message, block));
  if (!converted) {
    hash.update("assistant:placeholder");
    return;
  }
  hash.update("assistant:blocks[");
  for (const block of content) {
    if (block.type === "text" && block.text) {
      hash.update("text:");
      writeString(hash, block.text);
    } else if (isReplayableThinking(message, block)) {
      hash.update("thinking:");
      writeString(hash, block.thinking ?? "");
      writeString(hash, block.thinkingSignature);
    } else if (block.type === "toolCall") {
      hash.update("toolCall:");
      writeString(hash, block.id);
      writeString(hash, block.name);
      writeJson(hash, block.arguments ?? {});
    }
  }
  hash.update("]assistant");
}
function digestMessage(message) {
  const hash = createHash("sha256");
  if (message.role === "user") writeUser(hash, message);
  else if (message.role === "assistant") writeAssistant(hash, message);
  else if (message.role === "toolResult") writeToolResult(hash, message);
  else throw new TypeError("digestMessage expects a non-system conversation message");
  return hash.digest("hex");
}
function digestMessages(messages) {
  return messages.map(digestMessage);
}

// src/session-sync.ts
import { repairWithOrigin } from "cc-session-io";

// src/attachments.ts
var CONTENT_BEARING = /* @__PURE__ */ new Set(["file"]);
function userPromptText(record) {
  if (record.type !== "user") return void 0;
  const content = record.message?.content;
  if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) return void 0;
  const text = messageContentToText(content);
  return text ? text : void 0;
}
function collectCarriedAttachments(records) {
  const ordinalOf = /* @__PURE__ */ new Map();
  const textOf = /* @__PURE__ */ new Map();
  let ordinal = 0;
  const carried = [];
  for (const raw of records) {
    const record = raw;
    const prompt = userPromptText(record);
    if (prompt !== void 0) {
      ordinalOf.set(record.uuid, ordinal++);
      textOf.set(record.uuid, prompt);
      continue;
    }
    if (record.type !== "attachment") continue;
    const parent = record.parentUuid;
    if (parent === null || !ordinalOf.has(parent)) continue;
    const inherited = ordinalOf.get(parent);
    ordinalOf.set(record.uuid, inherited);
    textOf.set(record.uuid, textOf.get(parent));
    const attachment = record.attachment;
    if (!attachment || !CONTENT_BEARING.has(attachment.type)) continue;
    carried.push({ attachment, userOrdinal: inherited, parentText: textOf.get(parent) });
  }
  return carried;
}
function placeCarriedAttachments(carried, messages) {
  const prompts = [];
  messages.forEach((msg, index) => {
    if (msg.role !== "user") return;
    if (Array.isArray(msg.content) && msg.content.some((b) => b?.type === "tool_result")) return;
    const text = messageContentToText(msg.content);
    if (text) prompts.push({ index, text });
  });
  const attachments = [];
  for (const item of carried) {
    const candidate = prompts[item.userOrdinal];
    if (!candidate || candidate.text !== item.parentText) continue;
    attachments.push({ afterIndex: candidate.index, attachment: item.attachment });
  }
  return attachments;
}

// src/session-sync.ts
var InvalidRecordingError = class extends Error {
};
function validateRecording(recorded) {
  if (!Array.isArray(recorded.digests) || !Array.isArray(recorded.uuids) || !Array.isArray(recorded.cuttable) || recorded.digests.length !== recorded.uuids.length || recorded.digests.length !== recorded.cuttable.length) {
    throw new InvalidRecordingError("Session recording arrays must be present and aligned");
  }
  for (let i = 0; i < recorded.digests.length; i++) {
    const uuid = recorded.uuids[i];
    if (typeof recorded.digests[i] !== "string" || typeof recorded.cuttable[i] !== "boolean" || uuid !== null && (typeof uuid !== "string" || !uuid.length) || uuid === null && recorded.cuttable[i]) {
      throw new InvalidRecordingError(`Invalid session recording slot ${i}`);
    }
  }
}
function copyRecording(recorded = { digests: [], uuids: [], cuttable: [] }) {
  validateRecording(recorded);
  return { digests: [...recorded.digests], uuids: [...recorded.uuids], cuttable: [...recorded.cuttable] };
}
function compareHistory(priors, recorded) {
  validateRecording(recorded);
  let commonPrefix = 0;
  while (commonPrefix < priors.length && priors[commonPrefix] === recorded.digests[commonPrefix]) commonPrefix++;
  let cutCount = commonPrefix;
  while (cutCount && !recorded.cuttable[cutCount - 1]) cutCount--;
  return { commonPrefix, cutCount, equal: commonPrefix === priors.length && commonPrefix === recorded.digests.length };
}
function updatePendingTools(pending, message) {
  if (message.role === "assistant" && message.content.length) {
    pending.clear();
    for (const block of message.content) if (block.type === "toolCall") pending.add(block.id);
  } else if (message.role === "toolResult") pending.delete(message.toolCallId);
}
function importHistory(session, messages, names, carried = [], results) {
  const converted = convertPiMessages(messages, names, results);
  const repaired = repairWithOrigin(converted.anthropicMessages);
  const placed = placeCarriedAttachments(carried, repaired.messages);
  const writes = [];
  const direct = /* @__PURE__ */ new Set();
  const pending = /* @__PURE__ */ new Set();
  let previousSources = [];
  const emit = (uuid, sources) => writes.push({ uuid, sources, pending: pending.size });
  for (const [i, message] of repaired.messages.entries()) {
    const origin = repaired.origin[i];
    const sources = origin === null ? previousSources : converted.origins[origin].filter((index) => {
      const pi = messages[index];
      return pi.role !== "toolResult" || Array.isArray(message.content) && message.content.some((b) => b.type === "tool_result" && b.tool_use_id === converted.sanitizedIds.get(pi.toolCallId));
    });
    if (origin !== null) sources.forEach((index) => direct.add(index));
    if (message.role === "assistant") {
      const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
      for (const block of blocks) if (block.type === "tool_use") pending.add(block.id);
      emit(session.addAssistantMessage(blocks), sources);
    } else if (typeof message.content === "string") {
      emit(session.addUserMessage(message.content), sources);
    } else {
      const results2 = message.content.filter((b) => b.type === "tool_result");
      const rest = message.content.filter((b) => b.type !== "tool_result");
      if (results2.length) {
        for (const block of results2) pending.delete(block.tool_use_id);
        emit(session.addToolResultBlocks(results2), sources);
      }
      if (rest.length) emit(session.addUserMessage(rest), sources);
    }
    for (const attachment of placed.filter((a) => a.afterIndex === i)) emit(session.addAttachment(attachment.attachment), sources);
    previousSources = sources;
  }
  const recorded = { digests: digestMessages(messages), uuids: [], cuttable: [] };
  let boundary = -1;
  const piPending = /* @__PURE__ */ new Set();
  for (let i = 0; i < messages.length; i++) {
    updatePendingTools(piPending, messages[i]);
    for (let j = 0; j < writes.length; j++) if (writes[j].sources.includes(i)) boundary = Math.max(boundary, j);
    const real = direct.has(i) && boundary >= 0;
    recorded.uuids.push(real ? writes[boundary].uuid : null);
    recorded.cuttable.push(real && piPending.size === 0 && writes[boundary].pending === 0 && !writes.slice(0, boundary + 1).some((w) => w.sources.some((index) => index > i)));
  }
  validateRecording(recorded);
  return recorded;
}
var LiveRecording = class {
  recorded;
  slots = /* @__PURE__ */ new Map();
  steers = /* @__PURE__ */ new Map();
  progress = 0;
  /** CC consumed a second copy of pi content, so its file holds a record no pi
   * slot represents. Receipt order is not disk order, so every cut from the
   * copied run on may retain it; only earlier cuts stay valid. */
  duplicated = false;
  duplicate(first) {
    this.duplicated = true;
    for (let i = first; i < this.recorded.cuttable.length; i++) this.recorded.cuttable[i] = false;
  }
  get hasProgress() {
    return this.progress > 0;
  }
  get hasGaps() {
    return this.duplicated || this.nextIndex > this.recorded.digests.length;
  }
  gap() {
    this.nextIndex++;
  }
  /** A later-turn steer follows output pi merges into its next assistant.
   * Cutting at that steer would keep the unrepresented earlier output twice. */
  assistantObserved() {
    for (const steer of this.steers.values()) if (steer.steering) steer.unsafe = true;
  }
  resultUuids = /* @__PURE__ */ new Map();
  outstanding = /* @__PURE__ */ new Set();
  nextIndex;
  previousUuid;
  constructor(recorded, messages = []) {
    this.recorded = copyRecording(recorded);
    this.nextIndex = this.recorded.digests.length;
    for (const message of messages.slice(0, this.nextIndex)) updatePendingTools(this.outstanding, message);
  }
  /** Where pi's live history first leaves this recording: a message index,
   * "duplicate" when CC holds a record no pi slot represents, or undefined while
   * the history still continues it. Live equality includes pending slots: a
   * missing acknowledgement neither conceals a rewrite nor invalidates an
   * unchanged tool continuation. */
  divergence(messages) {
    if (this.duplicated) return "duplicate";
    for (let i = 0; i < this.nextIndex; i++) {
      const digest2 = this.recorded.digests[i] ?? this.slots.get(i)?.digest;
      if (digest2 === void 0 || i >= messages.length || digestMessage(messages[i]) !== digest2) return i;
    }
    return void 0;
  }
  /** A receipt binds to the exact slots it delivered. An index already covered,
   * or pending with other content, keeps its first snapshot; an identical
   * pending slot is shared, and whichever receipt is acknowledged first owns it. */
  users(messages, start, uuid, acknowledged, steering = !acknowledged) {
    const bound = [];
    let overlaps = false, first = messages.length;
    for (let i = start; i < messages.length; i++) {
      if (messages[i].role !== "user") continue;
      first = Math.min(first, i);
      const digest2 = digestMessage(messages[i]);
      const existing = this.slots.get(i);
      if (i < this.recorded.digests.length || existing && (existing.digest !== digest2 || existing.uuid)) overlaps = true;
      else if (existing) bound.push({ index: i, slot: existing });
      else {
        const slot = { digest: digest2, toolCalls: [] };
        this.slots.set(i, slot);
        bound.push({ index: i, slot });
      }
    }
    this.nextIndex = Math.max(this.nextIndex, messages.length);
    this.steers.set(uuid, { first, bound, overlaps, unsafe: false, steering });
    if (acknowledged) this.acknowledge(uuid);
    else this.flush();
  }
  /** Repeated or unknown receipts are no-ops; returns whether this one was pending. */
  acknowledge(uuid) {
    const steer = this.steers.get(uuid);
    if (!steer) return false;
    this.steers.delete(uuid);
    if (steer.overlaps) this.duplicate(steer.first);
    for (const { index, slot } of steer.bound) {
      if (this.slots.get(index) !== slot || slot.uuid) {
        this.duplicate(steer.first);
        continue;
      }
      slot.uuid = uuid;
      slot.nonCuttable = steer.unsafe;
    }
    this.flush();
    return true;
  }
  assistant(digest2, toolCalls, uuid, resetTools = true) {
    const index = this.nextIndex++;
    this.slots.set(index, { digest: digest2, uuid, toolCalls, assistant: true, resetTools });
    this.flush();
    return index;
  }
  completeAssistant(index, uuid) {
    const slot = this.slots.get(index);
    if (slot) slot.uuid = uuid;
    this.flush();
  }
  results(messages) {
    for (let i = this.recorded.digests.length; i < messages.length; i++) {
      const message = messages[i];
      if (message.role !== "toolResult" || this.slots.has(i)) continue;
      this.slots.set(i, { digest: digestMessage(message), uuid: this.resultUuids.get(message.toolCallId), toolCalls: [], resultId: message.toolCallId });
    }
    this.nextIndex = Math.max(this.nextIndex, messages.length);
    this.flush();
  }
  result(id, uuid) {
    this.resultUuids.set(id, uuid);
    for (const slot of this.slots.values()) if (slot.resultId === id) slot.uuid = uuid;
    this.flush();
  }
  flush() {
    while (!this.duplicated) {
      const i = this.recorded.digests.length;
      const slot = this.slots.get(i);
      if (!slot?.uuid) break;
      if (slot.resetTools) this.outstanding.clear();
      for (const id of slot.toolCalls) this.outstanding.add(id);
      if (slot.resultId) this.outstanding.delete(slot.resultId);
      if (i && this.previousUuid === slot.uuid) this.recorded.cuttable[i - 1] = false;
      const cuttable = this.outstanding.size === 0 && !slot.nonCuttable;
      this.recorded.digests.push(slot.digest);
      this.recorded.uuids.push(slot.uuid);
      this.recorded.cuttable.push(cuttable);
      this.previousUuid = slot.uuid;
      if (slot.assistant) this.progress++;
      this.slots.delete(i);
    }
  }
};

// src/session-transcript.ts
var AUDIT = /* @__PURE__ */ new Set(["api-request", "api-request-shape", "api-request-blob"]);
var chainEntry = (record) => ["user", "assistant", "attachment", "system"].includes(record.type) && typeof record.uuid === "string" && (typeof record.parentUuid === "string" || record.parentUuid === null);
function readTranscript(state) {
  const text = readFileSync(getSessionPath(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR), "utf8");
  const end = text.lastIndexOf("\n") + 1;
  const records = parseJsonl(text.slice(0, end));
  if (text.slice(end).trim()) {
    try {
      records.push(JSON.parse(text.slice(end)));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return records.filter((r) => !AUDIT.has(r.type));
}
function findBoundary(records, uuid) {
  return records.findIndex((r) => r.uuid === uuid || r.type === "attachment" && r.attachment?.type === "queued_command" && r.attachment.source_uuid === uuid);
}
function boundaryIndex(records, uuid) {
  if (!uuid) throw new Error("Cannot resolve a null or empty session boundary");
  const index = findBoundary(records, uuid);
  if (index < 0) throw new Error(`Session boundary ${uuid} is absent from the transcript`);
  return index;
}
function resolveCut(records, uuid) {
  const index = boundaryIndex(records, uuid);
  const byUuid = new Map(records.filter(chainEntry).map((r) => [r.uuid, r]));
  const path = /* @__PURE__ */ new Set();
  let leaf = [...records].reverse().find(chainEntry);
  while (leaf?.uuid) {
    if (path.has(leaf.uuid)) throw new Error(`Cycle in session parent chain at ${leaf.uuid}`);
    path.add(leaf.uuid);
    leaf = leaf.parentUuid ? byUuid.get(leaf.parentUuid) : void 0;
  }
  let resolved = records[index].uuid;
  if (!path.has(resolved)) throw new Error(`Cut boundary ${resolved} is not on the primary parent chain`);
  let end = index;
  for (let i = index + 1; i < records.length; i++) {
    const record = records[i];
    if (record.type === "user" || record.type === "assistant" || record.attachment?.type === "queued_command") break;
    if (chainEntry(record) && path.has(record.uuid) && record.parentUuid === resolved) {
      resolved = record.uuid;
      end = i;
    }
  }
  return { uuid: resolved, index: end };
}
function resolveRecordingCut(records, recorded, count) {
  validateRecording(recorded);
  if (!count || count > recorded.digests.length || !recorded.cuttable[count - 1]) throw new Error(`Invalid session cut count ${count}`);
  const retained = recorded.uuids.slice(0, count).filter((uuid) => uuid !== null);
  const index = Math.max(...retained.map((uuid) => boundaryIndex(records, uuid)));
  const cut = resolveCut(records, records[index].uuid);
  for (const uuid of recorded.uuids.slice(count)) {
    const index2 = uuid === null ? -1 : findBoundary(records, uuid);
    if (index2 >= 0 && index2 <= cut.index) throw new Error(`Session cut includes later pi content at ${uuid}`);
  }
  return cut;
}
function recordedToolResults(records, recordedDigests, messages) {
  const byId = /* @__PURE__ */ new Map();
  for (const record of records) {
    const content = record.type === "user" ? record.message?.content : void 0;
    if (!Array.isArray(content)) continue;
    for (const block of content) if (block?.type === "tool_result") byId.set(block.tool_use_id, block);
  }
  const unchanged = new Set(recordedDigests);
  const ids = /* @__PURE__ */ new Map();
  const results = /* @__PURE__ */ new Map();
  for (const message of messages) {
    if (message.role !== "toolResult" || !unchanged.has(digestMessage(message))) continue;
    const id = sanitizeToolId(message.toolCallId, ids);
    if (byId.has(id)) results.set(message.toolCallId, byId.get(id));
  }
  return results;
}
function savePrefixSession(session, prefix, parentUuid) {
  const kept = prefix.map((record) => ({ ...record, sessionId: session.sessionId }));
  const suffix = session.records.map((record, index) => index === 0 ? { ...record, parentUuid } : record);
  mkdirSync(dirname(session.jsonlPath), { recursive: true });
  writeFileSync(session.jsonlPath, [...kept, ...suffix].map((record) => JSON.stringify(record) + "\n").join(""), { flag: "wx" });
  return kept.length + suffix.length;
}

// src/log-paths.ts
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "path";
function debugLogPath() {
  return process.env.CLAUDE_BRIDGE_DEBUG_PATH || join(getAgentDir(), "claude-bridge.log");
}
function diagLogPath() {
  return join(getAgentDir(), "claude-bridge-diag.log");
}

// src/models.ts
var TWO_HUNDRED_K_CONTEXT = 2e5;
var ONE_M_CONTEXT = 1e6;
function isDatedAlias(id) {
  return /-20\d{6}$/.test(id);
}
var FAMILY_ORDER = ["fable", "opus", "sonnet", "haiku"];
function versionRank(id) {
  const [, family, major, minor] = id.split("-");
  return { family, tuple: [Number(major) || 0, Number(minor) || 0] };
}
function buildModels(piAiModels) {
  return piAiModels.filter((m) => typeof m.id === "string" && !isDatedAlias(m.id)).sort((a, b) => {
    const fa = FAMILY_ORDER.indexOf(versionRank(a.id).family);
    const fb = FAMILY_ORDER.indexOf(versionRank(b.id).family);
    const ta = fa === -1 ? FAMILY_ORDER.length : fa;
    const tb = fb === -1 ? FAMILY_ORDER.length : fb;
    if (ta !== tb) return ta - tb;
    const ra = versionRank(a.id).tuple;
    const rb = versionRank(b.id).tuple;
    if (ra[0] !== rb[0]) return rb[0] - ra[0];
    if (ra[1] !== rb[1]) return rb[1] - ra[1];
    return a.id.localeCompare(b.id);
  }).map(({ id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap: thinkingLevelMap2 }) => ({
    id,
    name,
    reasoning,
    input,
    contextWindow,
    maxTokens,
    thinkingLevelMap: thinkingLevelMap2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }));
}
var MEASURED_ONE_M = /* @__PURE__ */ new Set([
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5"
]);
var PLAN_GATED_ONE_M = {
  // [1m] measured 1M on Max plan / extra usage; 429 on Pro without it.
  "claude-opus-4-6": (settings) => settings.plan === "max" || settings.longContextExtraUsage,
  // [1m] measured 1M with extra usage only.
  "claude-sonnet-4-6": (settings) => settings.longContextExtraUsage
};
function resolveClaudeCodeRuntimeModel(model, settings) {
  const modelId = model.id;
  if (settings.forceTwoHundredK?.includes(modelId)) {
    return { cliModelId: modelId, contextWindow: TWO_HUNDRED_K_CONTEXT };
  }
  if (MEASURED_ONE_M.has(modelId)) {
    return { cliModelId: `${modelId}[1m]`, contextWindow: ONE_M_CONTEXT };
  }
  const planGate = PLAN_GATED_ONE_M[modelId];
  if (planGate) {
    const useOneM = planGate(settings);
    return {
      cliModelId: useOneM ? `${modelId}[1m]` : modelId,
      contextWindow: useOneM ? ONE_M_CONTEXT : TWO_HUNDRED_K_CONTEXT
    };
  }
  return { cliModelId: modelId, contextWindow: TWO_HUNDRED_K_CONTEXT };
}
function claudeCodeModelId(model, settings) {
  return resolveClaudeCodeRuntimeModel(model, settings).cliModelId;
}
function extraUsageByChoice(model, settings) {
  const planGate = PLAN_GATED_ONE_M[model.id];
  return !!planGate && settings.longContextExtraUsage && !settings.forceTwoHundredK?.includes(model.id) && !planGate({ ...settings, longContextExtraUsage: false });
}
function applyLongContext(models, settings) {
  return models.map((m) => {
    const { contextWindow } = resolveClaudeCodeRuntimeModel(m, settings);
    const name = contextWindow > TWO_HUNDRED_K_CONTEXT && !/\b1M\b/i.test(m.name) ? `${m.name} 1M` : m.name;
    return contextWindow === m.contextWindow && name === m.name ? m : { ...m, contextWindow, name };
  });
}

// src/session-verify.ts
import { statSync, readFileSync as readFileSync2 } from "fs";
function verifyWrittenSession(jsonlPath, expectedSessionId, expectedRecordCount) {
  const warnings = [];
  let st;
  try {
    st = statSync(jsonlPath);
  } catch (e) {
    warnings.push(`file missing after save \u2014 path=${jsonlPath} err=${e.message}`);
    return warnings;
  }
  let content;
  try {
    content = readFileSync2(jsonlPath, "utf8");
  } catch (e) {
    warnings.push(`file unreadable \u2014 path=${jsonlPath} size=${st.size} err=${e.message}`);
    return warnings;
  }
  const lines = content.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length !== expectedRecordCount) {
    warnings.push(`record count mismatch \u2014 expected=${expectedRecordCount} actual=${lines.length} path=${jsonlPath} bytes=${content.length}`);
    return warnings;
  }
  try {
    const firstRec = JSON.parse(lines[0]);
    const lastRec = JSON.parse(lines[lines.length - 1]);
    if (firstRec.sessionId !== expectedSessionId || lastRec.sessionId !== expectedSessionId) {
      warnings.push(`sessionId drift \u2014 expected=${expectedSessionId} first=${firstRec.sessionId} last=${lastRec.sessionId}`);
    }
  } catch (e) {
    warnings.push(`malformed JSONL \u2014 path=${jsonlPath} err=${e.message}`);
  }
  return warnings;
}

// src/extract-tool-results.ts
function toolResultToMcpContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content || "" }];
  if (!Array.isArray(content)) return [{ type: "text", text: "" }];
  const blocks = [];
  for (const block of content) {
    if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && block.data && block.mimeType) blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}
function extractAllToolResults(messages) {
  const results = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "toolResult") {
      results.unshift({ content: toolResultToMcpContent(msg.content), isError: msg.isError, toolCallId: msg.toolCallId });
    } else if (msg.role === "assistant") break;
  }
  return results;
}

// src/session-store.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync as mkdirSync2, readFileSync as readFileSync3, renameSync, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join2 } from "node:path";
import { getAgentDir as getAgentDir2 } from "@earendil-works/pi-coding-agent";
var FORMAT_VERSION = 1;
function sessionsDir() {
  return join2(getAgentDir2(), "claude-bridge", "sessions");
}
function stateFileName(piSessionId) {
  const hash = createHash2("sha256").update(piSessionId, "utf16le").digest("hex");
  return `s-${hash}.json`;
}
function statePath(piSessionId) {
  return join2(sessionsDir(), stateFileName(piSessionId));
}
function reject(onReject, reason) {
  onReject(`Rejected persisted Claude session state: ${reason}`);
  return null;
}
function loadSessionState(piSessionId, onReject) {
  let text;
  try {
    text = readFileSync3(statePath(piSessionId), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return reject(onReject, "invalid JSON");
    throw error;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return reject(onReject, "expected an object");
  const stored = value;
  if (!("version" in stored)) return reject(onReject, "missing version");
  if (stored.version !== FORMAT_VERSION) return reject(onReject, `unsupported version; expected ${FORMAT_VERSION}`);
  for (const key of ["ccSessionId", "cwd", "model", "promptDigest", "digests", "uuids", "cuttable"]) {
    if (!(key in stored)) return reject(onReject, `missing ${key}`);
  }
  for (const key of ["ccSessionId", "cwd", "model", "promptDigest"]) {
    if (typeof stored[key] !== "string") return reject(onReject, `${key} must be a string`);
    if (stored[key] === "") return reject(onReject, `${key} must not be empty`);
  }
  if (!Array.isArray(stored.digests) || !Array.isArray(stored.uuids) || !Array.isArray(stored.cuttable)) {
    return reject(onReject, "digests, uuids, and cuttable must be arrays");
  }
  try {
    validateRecording({ digests: stored.digests, uuids: stored.uuids, cuttable: stored.cuttable });
  } catch (error) {
    if (error instanceof InvalidRecordingError) return reject(onReject, error.message);
    throw error;
  }
  return {
    ccSessionId: stored.ccSessionId,
    cwd: stored.cwd,
    model: stored.model,
    promptDigest: stored.promptDigest,
    digests: stored.digests,
    uuids: stored.uuids,
    cuttable: stored.cuttable,
    dirtyTail: true
  };
}
function saveSessionState(piSessionId, state) {
  for (const key of ["ccSessionId", "cwd", "model", "promptDigest"]) {
    if (typeof state[key] !== "string" || state[key] === "") throw new Error(`${key} must be a non-empty string`);
  }
  validateRecording(state);
  const dir = sessionsDir();
  mkdirSync2(dir, { recursive: true, mode: 448 });
  chmodSync(dir, 448);
  const path = join2(dir, stateFileName(piSessionId));
  const tempPath = join2(dir, `.${randomUUID()}.tmp`);
  const contents = JSON.stringify({
    version: FORMAT_VERSION,
    ccSessionId: state.ccSessionId,
    cwd: state.cwd,
    model: state.model,
    promptDigest: state.promptDigest,
    digests: state.digests,
    uuids: state.uuids,
    cuttable: state.cuttable
  });
  writeFileSync2(tempPath, contents, { flag: "wx", mode: 384 });
  chmodSync(tempPath, 384);
  renameSync(tempPath, path);
}
function deleteSessionState(piSessionId) {
  rmSync(statePath(piSessionId), { force: true });
}

// src/query-state.ts
function newAssistantOutput(model, text, stopReason, errorMessage2) {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason,
    ...errorMessage2 ? { errorMessage: errorMessage2 } : {},
    timestamp: Date.now()
  };
}
var QueryContext = class {
  // Query-scoped (fully isolated per query)
  activeQuery = null;
  currentPiStream = null;
  /** onResponse from the provider call that owns currentPiStream. */
  currentOnResponse;
  /** Latest rate_limit_event not yet reported. CC sends it after message_stop, when a
   *  tool call has already ended the stream, so it waits for the next call's stream. */
  heldRateLimit;
  recording = new LiveRecording();
  /** Complete SDK blocks, keyed by API message id, survive resetTurnState and
   * late echoes after the tool-call stream has ended. */
  assistantSteps = /* @__PURE__ */ new Map();
  lastAssistantMessageId;
  turnAssistantIds = [];
  /** Synchronous progress capture before killing/discarding this query. */
  commitRecording = null;
  stopProcess = null;
  /** pi's history moved out from under this query. Its completion must not touch
   *  the session state or the pi stream: the query that took over the turn has
   *  already rebuilt both from the new history, and this one's session id names the
   *  conversation pi just discarded. A context runs at most one SDK query (every
   *  fresh query gets a new one), so this marks that query abandoned too. */
  discarded = false;
  sawResult = false;
  pendingToolCalls = /* @__PURE__ */ new Map();
  pendingResults = /* @__PURE__ */ new Map();
  /** tool_use ids emitted this turn. Sole purpose is routing a delivered result
   *  to the owning query when several queries are in flight — pairing a result
   *  to its call is done by id from Claude's tools/call _meta, not from here. */
  turnToolCallIds = [];
  /** Streaming-input handle for the active query — how steers reach CC mid-turn. */
  promptStream = null;
  /** Steers written or awaiting a write, not yet incorporated into a turn. */
  pendingSteerUuids = /* @__PURE__ */ new Set();
  /** The input that opens CC's next turn: the query's prompt, then after each
   *  result the oldest steer still pending, since CC runs queued input in order.
   *  Cleared by that turn's first output. */
  turnOpener;
  /** Binds a later run's abort signal to this query. Set by the run that opened it;
   *  a run that continues it from a tool result (e.g. after pi terminated a tool
   *  batch and ended the opening run) has no other way to stop it. */
  bindRunSignal = null;
  /** Last rate-limit rejection seen on this query. Claude Code sends it just before the
   *  failure it caused, which is the only thing tying the two together. */
  rateLimitRejection = null;
  /** Highest 5% utilization bucket we notified for, so repeat rate_limit_event spam is suppressed. */
  lastRateLimitWarnStep = null;
  lastRateLimitWarnThreshold;
  /** Already warned that this query billed Extra Usage with the plan limit not reached. */
  warnedUnplannedOverage = false;
  /** pi session this query serves, from SimpleStreamOptions.sessionId at fresh-query
   *  setup. A bridge process serves several pi sessions at once (subagents run their
   *  own AgentSessions), and history rewrites must only discard the rewriting
   *  session's parked queries — this is the match key. Null when the host did not
   *  supply an id.
   */
  piSessionId = null;
  /** The SDK query's id in the cache trace (src/cache-trace.ts); undefined when
   *  tracing is off. Routes a continuation's records to the query it feeds. */
  traceQueryId;
  /** pi rewrote the history this query was built from (session_compact,
   *  session_tree in its own pi session). Set by markRebuildForSession, consumed
   *  by the tool-result delivery that discards the query. Not session-wide state:
   *  it dies with the context it belongs to, so it cannot leak into later turns
   *  the way a module flag does.
   */
  historyStale = false;
  // Per-turn (reset together)
  turnOutput = null;
  turnStarted = false;
  turnEmissionRecorded = false;
  turnSawStreamEvent = false;
  turnSawToolCall = false;
  /** API message id from the last message_start, and whether its message_stop has
   *  arrived. An `assistant` message under a different id while the stream is still
   *  open is Claude Code's non-streaming fallback for a stalled stream. */
  turnStreamMessageId;
  turnStreamOpen = false;
  /** turnBlocks length at that message_start: where an abandoned attempt's blocks begin. */
  turnStreamBlockStart = 0;
  /** API message id of the non-streaming fallback being delivered from `assistant`
   *  messages. The SDK hands it over one block per message, all under this id. */
  turnFallbackMessageId;
  get turnBlocks() {
    if (!this.turnOutput) throw new Error("turnBlocks accessed before resetTurnState");
    return this.turnOutput.content;
  }
  /** Answer every parked MCP handler with `reason` and forget the turn's queued
   *  results. Called when the query it belongs to is going away (abort, error,
   *  normal end). Handlers must be *resolved*, not rejected: an error reply is
   *  still a reply, and a handler left awaiting a subprocess that is gone keeps
   *  CC's tools/call open forever, which wedges pi's turn behind it. */
  releasePendingToolCalls(reason) {
    for (const pending of this.pendingToolCalls.values()) pending.resolve({ content: [{ type: "text", text: reason }] });
    this.pendingToolCalls.clear();
    this.pendingResults.clear();
  }
  resetTurnState(model) {
    this.turnOutput = newAssistantOutput(model, "", "stop");
    this.lastAssistantMessageId = void 0;
    this.turnAssistantIds = [];
    this.turnStarted = false;
    this.turnEmissionRecorded = false;
    this.turnSawStreamEvent = false;
    this.turnSawToolCall = false;
    this.turnStreamMessageId = void 0;
    this.turnStreamOpen = false;
    this.turnStreamBlockStart = 0;
    this.turnFallbackMessageId = void 0;
  }
};

// src/prompt-stream.ts
function makePromptStream() {
  const queue = [];
  let inflight = null;
  let wake = null;
  let done = false;
  let failure = null;
  const kick = () => {
    wake?.();
    wake = null;
  };
  async function* gen() {
    try {
      while (true) {
        while (queue.length === 0 && !done && !failure) {
          await new Promise((resolve2) => {
            wake = resolve2;
          });
        }
        if (failure) throw failure;
        const item = queue.shift();
        if (!item) return;
        inflight = item;
        try {
          yield item.msg;
          item.resolve();
        } finally {
          item.reject(new Error("prompt stream closed"));
          inflight = null;
        }
      }
    } finally {
      done = true;
    }
  }
  return {
    stream: gen(),
    push: (msg) => failure || done ? Promise.reject(failure ?? new Error("prompt stream closed")) : new Promise((resolve2, reject2) => {
      queue.push({ msg, resolve: resolve2, reject: reject2 });
      kick();
    }),
    end: () => {
      done = true;
      kick();
    },
    fail: (error) => {
      if (failure) return;
      failure = error;
      queue.splice(0).forEach((item) => item.reject(error));
      inflight?.reject(error);
      kick();
    }
  };
}
function userMessage(content, priority) {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...priority ? { priority } : {}
  };
}

// src/config.ts
import { getAgentDir as getAgentDir3 } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync as readFileSync4 } from "fs";
import { join as join3 } from "path";
function tryParseJson(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync4(path, "utf-8"));
  } catch (e) {
    console.error(`claude-bridge: failed to parse ${path}: ${e}`);
    return {};
  }
}
function claudeCodeSettings(provider = {}) {
  return { autoMemoryEnabled: provider.autoMemoryEnabled ?? false };
}
function globalConfigPath() {
  return join3(getAgentDir3(), "claude-bridge.json");
}
function loadConfig() {
  const global = tryParseJson(globalConfigPath());
  return { askClaude: global.askClaude, provider: { ...global.provider } };
}

// src/agents-md.ts
function formatProjectContext(contextFiles) {
  if (contextFiles.length === 0) return void 0;
  let prompt = "<project_context>\n\nProject-specific instructions and guidelines:\n\n";
  for (const { path, content } of contextFiles) {
    prompt += `<project_instructions path="${path}">
${content}
</project_instructions>

`;
  }
  return `${prompt}</project_context>`;
}

// src/prompt-capture.ts
var PromptCaptures = class {
  /** Pi rebuilds prompts when tools change, so retain only recent lookup keys.
   *  Inheritance edges hold direct references and survive key eviction.
   *
   *  Set well above any plausible working set because the costs are lopsided: a
   *  capture is tens of KB, while evicting one that is still live fails the turn.
   *  A parent that fans out to more distinct sub-agent prompts than this before its
   *  own next turn would be evicted despite being in use. The bound exists only to
   *  cap an extension that rebuilds the prompt every turn, which would otherwise
   *  grow keys without limit. */
  constructor(limit = 256, onDiagnose) {
    this.limit = limit;
    this.onDiagnose = onDiagnose ?? (() => {
    });
  }
  limit;
  captures = /* @__PURE__ */ new Map();
  /** Invoked with everything that would otherwise be lost when resolution throws,
   *  so the bridge can write it to its debug log. Kept off the throw path itself:
   *  the resolver is hot and the caller may own a faster sink than string-building.
   *
   *  Set by the bridge on the shared instance; tests that want the diagnostic can
   *  pass one per instance. */
  onDiagnose;
  record(systemPrompt, input, source) {
    const existing = this.captures.get(systemPrompt);
    const customChanged = existing?.custom !== input.custom;
    const capture = existing ?? {
      ...input,
      assembledPrompt: systemPrompt,
      contextFiles: [],
      skills: [],
      inherited: []
    };
    capture.custom = input.custom;
    capture.append = input.append;
    capture.contextFiles = input.contextFiles.map((file) => ({ ...file }));
    capture.skills = [...input.skills];
    capture.sections = { ...input.sections };
    capture.source = source;
    if (!existing || customChanged) {
      capture.inherited = this.findInheritedPrompts(systemPrompt, input.custom);
    }
    this.touch(systemPrompt, capture);
  }
  /** Exact lookup only. Callers serving a query want `resolveOrDerive`. */
  resolve(systemPrompt) {
    if (!systemPrompt) return void 0;
    const capture = this.captures.get(systemPrompt);
    if (capture) this.touch(systemPrompt, capture);
    return capture;
  }
  /** Recency is by use, not just by record. A parent agent records its prompt once
   *  and then only ever resolves it, so counting writes alone ages it out behind the
   *  sub-agent prompts churning past it — observed in a real 135-message session,
   *  where the parent's own prompt was evicted and its next turn resolved to
   *  nothing. */
  touch(systemPrompt, capture) {
    this.captures.delete(systemPrompt);
    this.captures.set(systemPrompt, capture);
    for (const key of this.captures.keys()) {
      if (this.captures.size <= this.limit) break;
      this.captures.delete(key);
    }
  }
  /**
   * The capture to project for one provider query.
   *
   * An exact key is the normal case. A prompt that only *embeds* known prompts —
   * anything that wrapped what Pi assembled after we recorded it — resolves to a
   * transient descendant over the whole prompt, so projection swaps each embedded
   * capture for its portable parts and carries everything around them through
   * unchanged. That surrounding text belongs to whatever did the wrapping, and
   * dropping it would be exactly the silent instruction loss this exists to
   * prevent. The descendant is not retained — its key is not ours to own.
   *
   * Throws when a prompt can be accounted for by neither route. Returning an empty
   * capture instead would hand Claude Code a turn with none of the user's context
   * files, skills, custom prompt or append text, and say so only in a debug line —
   * silently discarding policy the user wrote down. A failed turn is recoverable;
   * a turn that quietly ignored its instructions is not.
   */
  resolveOrDerive(systemPrompt) {
    if (!systemPrompt) return void 0;
    const exact = this.captures.get(systemPrompt);
    if (exact) {
      this.touch(systemPrompt, exact);
      return exact;
    }
    const revived = this.reachableCaptures().find((node) => node.assembledPrompt === systemPrompt);
    if (revived) {
      this.touch(systemPrompt, revived);
      return revived;
    }
    const canonical = canonicalSectionOrder(systemPrompt);
    const reordered = this.reachableCaptures().find(
      (node) => canonicalSectionOrder(node.assembledPrompt) === canonical
    );
    if (reordered) {
      this.touch(systemPrompt, reordered);
      return reordered;
    }
    const embedded = this.findInheritedPrompts(systemPrompt, systemPrompt);
    if (embedded.length === 0) {
      const matches = this.closestKnown(systemPrompt);
      this.onDiagnose({ systemPrompt, matches });
      const truncated = matches.find(
        (m) => m.firstDivergent === systemPrompt.length && m.key.length > systemPrompt.length
      );
      if (truncated) {
        throw new Error(
          `prompt-capture: this ${systemPrompt.length}-char prompt is the ${truncated.key.length}-char capture recorded at ${truncated.source ?? "an unknown boundary"} with its final ${truncated.key.length - systemPrompt.length} chars missing. That shape matches pi#5581: an extension-triggered idle turn (sendMessage with triggerTurn) skips before_agent_start, so the prompt lacks that turn's extension additions. The turn fails; the next user-typed turn resolves normally. Workaround: when idle, send a user message instead of triggerTurn.`
        );
      }
      throw new Error(
        `prompt-capture: no capture for this ${systemPrompt.length}-char system prompt, and it embeds none of the ${this.captures.size} known. Closest known match diverges at offset ${matches[0]?.firstDivergent ?? "?"} (${matches.length ? matches[0].key.length : 0}-char key${matches[0]?.source ? `, last recorded at ${matches[0].source}` : ""}). Claude Code would receive none of this turn's context files, skills or custom instructions. When the divergence sits at a section's opening tag, the capture and this prompt disagree about that section \u2014 pi's mcp_servers since pi 0.99.2, or one an extension added. Otherwise an extension loaded after claude-bridge rewrote the system prompt from before_agent_start \u2014 one that wraps it is fine, one that rebuilds or strips it leaves nothing to match \u2014 or pi rebuilt the prompt outside before_agent_start (a late-registered tool or fresh resource discovery).`
      );
    }
    return { assembledPrompt: systemPrompt, custom: systemPrompt, contextFiles: [], skills: [], inherited: embedded };
  }
  get size() {
    return this.captures.size;
  }
  /** Longest shared-prefix matches, best first, for the throw diagnostic. */
  closestKnown(systemPrompt) {
    let shared = 0;
    const matches = [];
    for (const [key, capture] of this.captures.entries()) {
      const limit = Math.min(key.length, systemPrompt.length);
      let i = 0;
      while (i < limit && key.charCodeAt(i) === systemPrompt.charCodeAt(i)) i++;
      if (i >= shared) {
        if (i > shared) {
          shared = i;
          matches.length = 0;
        }
        matches.push({ key, firstDivergent: i, source: capture.source });
      }
    }
    return matches;
  }
  findInheritedPrompts(systemPrompt, custom) {
    if (!custom) return [];
    const candidates = [];
    for (const parent of this.reachableCaptures()) {
      const key = parent.assembledPrompt;
      if (key === systemPrompt || key.length === 0) continue;
      for (let start = custom.indexOf(key); start !== -1; start = custom.indexOf(key, start + key.length)) {
        candidates.push({ start, end: start + key.length, length: key.length, parent });
      }
    }
    candidates.sort((a, b) => b.length - a.length || a.start - b.start);
    const selected = [];
    for (const candidate of candidates) {
      if (selected.some((edge) => candidate.start < edge.end && candidate.end > edge.start)) continue;
      selected.push({ start: candidate.start, end: candidate.end, parent: candidate.parent });
    }
    return selected.sort((a, b) => a.start - b.start);
  }
  reachableCaptures() {
    const result = [];
    const seen = /* @__PURE__ */ new Set();
    const visit = (capture) => {
      if (seen.has(capture)) return;
      seen.add(capture);
      result.push(capture);
      for (const edge of capture.inherited) visit(edge.parent);
    };
    for (const capture of this.captures.values()) visit(capture);
    return result;
  }
};
function canonicalSectionOrder(prompt) {
  const sections = [];
  const pattern = /(?:^|\n\n)(<([a-z][a-z0-9_-]*)>\n[\s\S]*?\n<\/\2>)(?=\n\n<|$)/g;
  let firstStart = -1;
  let end = 0;
  for (let match = pattern.exec(prompt); match; match = pattern.exec(prompt)) {
    if (firstStart === -1) firstStart = match.index;
    else if (match.index !== end) return prompt;
    sections.push({ name: match[2], text: match[1] });
    end = match.index + match[0].length;
  }
  if (sections.length < 2 || end !== prompt.length) return prompt;
  sections.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.text < b.text ? -1 : 1);
  return `${prompt.slice(0, firstStart)}

${sections.map((section) => section.text).join("\n\n")}`;
}
var SHARED_CAPTURES_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:promptCaptures");
function sharedPromptCaptures(onDiagnose) {
  const globals = globalThis;
  return globals[SHARED_CAPTURES_KEY] ??= new PromptCaptures(256, onDiagnose);
}
function projectPromptCapture(capture, options) {
  return projectCapture(capture, options, /* @__PURE__ */ new Set());
}
function inheritedSkillPaths(capture) {
  const paths = /* @__PURE__ */ new Set();
  const visited = /* @__PURE__ */ new Set();
  const visiting = /* @__PURE__ */ new Set();
  const visit = (node) => {
    if (visited.has(node)) return;
    if (visiting.has(node)) throw new Error("Cyclic prompt inheritance");
    visiting.add(node);
    for (const edge of node.inherited) visit(edge.parent);
    for (const skill of node.skills) if (!skill.disableModelInvocation) paths.add(skill.filePath);
    visiting.delete(node);
    visited.add(node);
  };
  for (const edge of capture.inherited) visit(edge.parent);
  return paths;
}
function projectCapture(capture, options, visiting) {
  if (visiting.has(capture)) throw new Error("Cyclic prompt inheritance");
  visiting.add(capture);
  try {
    const seenSkillPaths = inheritedSkillPaths(capture);
    const ownSkills = capture.skills.filter((skill) => {
      if (skill.disableModelInvocation || seenSkillPaths.has(skill.filePath)) return false;
      seenSkillPaths.add(skill.filePath);
      return true;
    });
    const custom = projectCustom(capture, options, visiting);
    const parts = [];
    const context = formatProjectContext(capture.contextFiles);
    if (context) parts.push(context);
    const skills = renderSkillsBlock(ownSkills, options.hasReadTool);
    if (skills) parts.push(skills);
    if (custom) parts.push(custom);
    if (capture.append) parts.push(capture.append);
    for (const [name, content] of Object.entries(capture.sections ?? {})) {
      if (!content) continue;
      parts.push(`<${name}>
${content}
</${name}>`);
    }
    return parts.length > 0 ? parts.join("\n\n") : void 0;
  } finally {
    visiting.delete(capture);
  }
}
function projectCustom(capture, options, visiting) {
  if (!capture.custom || capture.inherited.length === 0) return capture.custom;
  let result = "";
  let cursor = 0;
  for (const edge of capture.inherited) {
    result += capture.custom.slice(cursor, edge.start);
    result += projectCapture(edge.parent, options, visiting) ?? "";
    cursor = edge.end;
  }
  return result + capture.custom.slice(cursor);
}

// src/mcp-server.ts
var TOOL_USE_ID_META = "claudecode/toolUseId";
function assertObjectSchema(tool) {
  const schema = tool.inputSchema;
  if (!schema || schema.type !== "object") {
    throw new Error(`${tool.name}: MCP tool parameters must be an object schema, got ${JSON.stringify(schema)}`);
  }
}
var ROOT_COMBINATORS = ["anyOf", "oneOf", "allOf"];
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function resolveLocalRef(branch, root) {
  if (!isRecord(branch) || typeof branch.$ref !== "string") return branch;
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(branch.$ref);
  const defs = match && root[match[1]];
  const target = match && isRecord(defs) ? defs[match[2]] : void 0;
  return isRecord(target) ? target : branch;
}
function branchGroup(branch) {
  if (!isRecord(branch)) return null;
  const { required, properties } = branch;
  if (Array.isArray(required) && required.length > 0 && required.every((key) => typeof key === "string")) return required.join(", ");
  const keys = isRecord(properties) ? Object.keys(properties) : [];
  return keys.length > 0 ? keys.join(", ") : null;
}
function combinatorNote(combinators, branchesOf) {
  if (!combinators.includes("anyOf") && !combinators.includes("oneOf")) {
    return "Input constraint: all listed parameters apply together (flattened from a JSON Schema allOf).";
  }
  const key = combinators.includes("oneOf") ? "oneOf" : "anyOf";
  const rule = key === "oneOf" ? "Provide parameters for exactly one of" : "Provide parameters for at least one of";
  const groups = [...new Set(branchesOf(key).map(branchGroup).filter((group) => group !== null))];
  if (groups.length === 0) return `Input constraint: ${rule} the documented parameter groups (flattened from a JSON Schema ${key}).`;
  return `Input constraint: ${rule}: ${groups.map((group) => `(${group})`).join(" or ")}.`;
}
function flattenRootCombinators(schema) {
  const combinators = ROOT_COMBINATORS.filter((key) => key in schema);
  if (combinators.length === 0) return { schema };
  const { anyOf: _anyOf, oneOf: _oneOf, allOf: _allOf, ...rest } = schema;
  const branchesOf = (key) => {
    const branches = schema[key];
    return Array.isArray(branches) ? branches.map((branch) => resolveLocalRef(branch, schema)) : [];
  };
  const properties = {};
  const required = [];
  const addProperties = (source) => {
    if (!isRecord(source) || !isRecord(source.properties)) return;
    for (const [key, value] of Object.entries(source.properties)) if (!(key in properties)) properties[key] = value;
  };
  const addRequired = (source) => {
    if (!isRecord(source) || !Array.isArray(source.required)) return;
    for (const key of source.required) if (typeof key === "string" && !required.includes(key)) required.push(key);
  };
  addProperties(schema);
  for (const key of combinators) for (const branch of branchesOf(key)) addProperties(branch);
  addRequired(schema);
  for (const branch of branchesOf("allOf")) addRequired(branch);
  const flat = { ...rest, type: "object", properties };
  if (required.length > 0) flat.required = required;
  else delete flat.required;
  return { schema: flat, note: combinatorNote(combinators, branchesOf) };
}
var mcpSdk;
async function loadMcpSdk() {
  if (mcpSdk) return;
  const [{ McpServer }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@modelcontextprotocol/sdk/types.js")
  ]);
  mcpSdk = { McpServer, CallToolRequestSchema, ListToolsRequestSchema };
}
function createToolServer(name, tools) {
  if (!mcpSdk) throw new Error("createToolServer: loadMcpSdk() must finish first");
  const { McpServer, CallToolRequestSchema, ListToolsRequestSchema } = mcpSdk;
  const server = new McpServer({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const tool of tools) assertObjectSchema(tool);
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => {
      const { schema, note } = flattenRootCombinators(tool.inputSchema);
      return {
        name: tool.name,
        description: [note, tool.description].filter(Boolean).join("\n\n"),
        inputSchema: schema
      };
    })
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (!tool) throw new Error(`Unknown tool: ${request.params.name}`);
    const toolCallId = request.params._meta?.[TOOL_USE_ID_META];
    if (typeof toolCallId !== "string") {
      throw new Error(`${tool.name}: tools/call is missing _meta["${TOOL_USE_ID_META}"] \u2014 cannot pair the result with its tool call`);
    }
    const { content, isError } = await tool.handler(toolCallId);
    return { content, isError };
  });
  return { type: "sdk", name, instance: server };
}

// src/transcript.ts
import {
  contentText,
  getCurrentSystemMessage,
  getCurrentTools
} from "@earendil-works/pi-ai";
var SECTION_RANK = /* @__PURE__ */ new Map([
  ["preamble", 0],
  ["tools", 1],
  ["rules", 2],
  ["docs", 3],
  ["addendum", 4],
  ["project_context", 5],
  ["skills", 6],
  ["cwd", 7]
]);
function stableRanked(sections, ranks) {
  const customRank = Math.max(...ranks.values()) + 1;
  const ranked = [...sections].map(([name, value]) => {
    const rank = ranks.get(name) ?? customRank;
    return { name, value, rank };
  });
  ranked.sort((a, b) => a.rank - b.rank);
  return new Map(ranked.map(({ name, value }) => [name, value]));
}
function canonicalSystemPrompt(message) {
  if (!message) return void 0;
  const sections = new Map(
    Object.entries(message.sections ?? {}).filter((entry) => entry[1] !== null)
  );
  const parts = [contentText(message.content), ...stableRanked(sections, SECTION_RANK).values()].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("\n\n") : void 0;
}
function toBridgeContext(context) {
  if (!context.messages.some((message) => message.role === "system")) return context;
  const tools = getCurrentTools(context.messages);
  return {
    ...context,
    systemPrompt: canonicalSystemPrompt(getCurrentSystemMessage(context.messages)),
    tools: tools.length > 0 ? tools : void 0,
    messages: nonSystemMessages(context.messages)
  };
}
function nonSystemMessages(messages) {
  return messages.filter((message) => message.role !== "system");
}

// src/session-cwd.ts
var SESSION_CWDS_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:sessionCwds");
var SUMMARY_SESSIONS_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:summarySessions");
function summarySessions() {
  const g = globalThis;
  return g[SUMMARY_SESSIONS_KEY] ??= /* @__PURE__ */ new WeakMap();
}
function rememberSummarySession(signal, sessionId) {
  summarySessions().set(signal, sessionId);
}
function summarySessionFor(signal) {
  return signal ? summarySessions().get(signal) : void 0;
}
function store() {
  const g = globalThis;
  return g[SESSION_CWDS_KEY] ??= /* @__PURE__ */ new Map();
}
function rememberSessionCwd(sessionId, cwd) {
  store().set(sessionId, cwd);
}
function forgetSessionCwd(sessionId) {
  store().delete(sessionId);
}
function sessionCwdFor(sessionId) {
  return (sessionId ? store().get(sessionId) : void 0) ?? process.cwd();
}

// src/usage.ts
import { calculateCost } from "@earendil-works/pi-ai";
function updateUsage(output, usage, model) {
  if (usage.input_tokens != null) output.usage.input = usage.input_tokens;
  if (usage.output_tokens != null) output.usage.output = usage.output_tokens;
  if (usage.cache_read_input_tokens != null) output.usage.cacheRead = usage.cache_read_input_tokens;
  if (usage.cache_creation_input_tokens != null) output.usage.cacheWrite = usage.cache_creation_input_tokens;
  const reasoning = usage.output_tokens_details?.thinking_tokens;
  if (reasoning != null) output.usage.reasoning = reasoning;
  output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
  calculateCost(model, output.usage);
  const promptTokens = output.usage.input + output.usage.cacheRead + output.usage.cacheWrite;
  const report = { cachePct: promptTokens > 0 ? Math.round(output.usage.cacheRead / promptTokens * 100) : 0 };
  if (reasoning != null) report.reasoning = reasoning;
  return report;
}

// src/rate-limit.ts
var HEADER_PREFIX = "anthropic-ratelimit-unified";
var HTTP_OK = 200;
var WINDOW_ABBREVIATIONS = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_overage_included: "7d_oi"
};
function rateLimitResponse(info) {
  const headers = {};
  const set = (name, value) => {
    if (value !== void 0) headers[`${HEADER_PREFIX}-${name}`] = String(value);
  };
  set("status", info.status);
  set("reset", info.resetsAt);
  set("representative-claim", info.rateLimitType);
  set("overage-status", info.overageStatus);
  set("overage-reset", info.overageResetsAt);
  for (const [name, window] of Object.entries(info.unifiedWindows ?? {})) {
    const abbreviation = WINDOW_ABBREVIATIONS[name] ?? name;
    set(`${abbreviation}-utilization`, window?.utilization);
    set(`${abbreviation}-reset`, window?.resetsAt);
  }
  return { status: HTTP_OK, headers };
}

// src/cache-trace.ts
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { createHash as createHash3, randomBytes } from "node:crypto";
import { getSessionPath as getSessionPath2, normalizeProjectPath } from "cc-session-io";
import { appendFileSync, existsSync as existsSync2, lstatSync, mkdirSync as mkdirSync3, readdirSync, readFileSync as readFileSync5, renameSync as renameSync2, statSync as statSync2, writeFileSync as writeFileSync3 } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname as dirname2, join as join4, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
var RUN_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:cacheTrace");
var INSTANCE = randomBytes(3).toString("hex");
var notify = (message) => console.error(message);
function setTraceNotifier(fn) {
  notify = fn;
}
function run() {
  const root = process.env.CLAUDE_BRIDGE_TRACE_DIR;
  if (!root) return null;
  const g = globalThis;
  return g[RUN_KEY] ?? (g[RUN_KEY] = startRun(root));
}
function packageVersion(name) {
  try {
    const require2 = createRequire(import.meta.url);
    let dir = dirname2(require2.resolve(name));
    while (!existsSync2(join4(dir, "package.json"))) dir = dirname2(dir);
    return JSON.parse(readFileSync5(join4(dir, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}
var BRIDGE_VERSION = JSON.parse(readFileSync5(join4(dirname2(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;
function startRun(root) {
  const proxy = process.env.CLAUDE_BRIDGE_TRACE_PROXY?.replace(/\/$/, "") || void 0;
  const r = {
    dir: join4(root, `run-${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}-${process.pid}`),
    raw: process.env.CLAUDE_BRIDGE_TRACE_RAW === "1",
    proxy,
    maxArtifactBytes: Number(process.env.CLAUDE_BRIDGE_TRACE_MAX_ARTIFACT_BYTES ?? 64 * 1024 * 1024),
    maxRunBytes: Number(process.env.CLAUDE_BRIDGE_TRACE_MAX_RUN_BYTES ?? 2 * 1024 * 1024 * 1024),
    artifactBytes: 0,
    seq: 0,
    ids: 0,
    incomplete: null,
    signals: /* @__PURE__ */ new WeakMap(),
    manifest: {}
  };
  r.manifest = {
    schema: 1,
    run: r.dir.split("/").pop(),
    startedAt: (/* @__PURE__ */ new Date()).toISOString(),
    endedAt: null,
    incomplete: null,
    pid: process.pid,
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    bridge: BRIDGE_VERSION,
    sdk: packageVersion("@anthropic-ai/claude-agent-sdk"),
    pi: PI_VERSION,
    recording: r.raw ? "raw" : "shape",
    // A base URL can itself change what Claude Code sends: traced and untraced
    // runs are comparable only with that in mind.
    routing: proxy ? { mode: "per-query-base-url", proxy } : null,
    limits: { maxArtifactBytes: r.maxArtifactBytes, maxRunBytes: r.maxRunBytes }
  };
  try {
    mkdirSync3(join4(r.dir, "artifacts"), { recursive: true, mode: 448 });
    writeFileSync3(join4(r.dir, "manifest.json"), JSON.stringify(r.manifest, null, 1), { mode: 384 });
  } catch (error) {
    latch(r, error);
    return r;
  }
  if (proxy && process.env.ANTHROPIC_BASE_URL) latch(r, new Error("CLAUDE_BRIDGE_TRACE_PROXY set but ANTHROPIC_BASE_URL is already configured"));
  process.on("exit", () => {
    try {
      writeFileSync3(join4(r.dir, "manifest.json"), JSON.stringify({ ...r.manifest, endedAt: (/* @__PURE__ */ new Date()).toISOString(), incomplete: r.incomplete, events: r.seq, artifactBytes: r.artifactBytes }, null, 1));
    } catch {
    }
  });
  return r;
}
function latch(r, error) {
  if (r.incomplete) return;
  r.incomplete = error instanceof Error ? error.message : String(error);
  try {
    writeFileSync3(join4(r.dir, "manifest.json"), JSON.stringify({ ...r.manifest, incomplete: r.incomplete }, null, 1), { mode: 384 });
  } catch {
  }
  notify(`Claude bridge cache trace is incomplete and stopped recording: ${r.incomplete} (${r.dir})`);
}
function digest(value) {
  return createHash3("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 32);
}
function write(r, type, fields, strict) {
  const line = `${JSON.stringify({ seq: r.seq + 1, at: (/* @__PURE__ */ new Date()).toISOString(), instance: INSTANCE, type, ...fields })}
`;
  if (r.incomplete) {
    if (strict) throw new Error(`Claude bridge cache trace is incomplete: ${r.incomplete}`);
    return;
  }
  try {
    appendFileSync(join4(r.dir, "events.jsonl"), line, { mode: 384 });
    r.seq++;
  } catch (error) {
    latch(r, error);
    if (strict) throw error;
  }
}
function traceId(kind) {
  const r = run();
  return r ? `${kind}-${INSTANCE}-${++r.ids}` : void 0;
}
function traceSignalId(signal) {
  const r = run();
  if (!r || !signal) return void 0;
  let id = r.signals.get(signal);
  if (!id) r.signals.set(signal, id = `signal-${INSTANCE}-${++r.ids}`);
  return id;
}
function traceEvent(type, fields) {
  const r = run();
  if (r) write(r, type, fields, false);
}
function traceStrict(type, fields) {
  const r = run();
  if (r) write(r, type, fields, true);
}
function traceAssertReady() {
  const r = run();
  if (r?.incomplete) throw new Error(`Claude bridge cache trace is incomplete: ${r.incomplete}`);
}
function traceQueryStart(queryId, fields, env) {
  const r = run();
  if (!r || !queryId) return env;
  const { digests, ...rest } = fields;
  const hashed = digests && Object.fromEntries(Object.entries(digests).map(([k, v]) => [k, v === void 0 ? null : digest(v)]));
  let kept;
  try {
    kept = r.raw && digests && !r.incomplete ? Object.fromEntries(Object.entries(digests).filter(([, v]) => v !== void 0).map(([k, v]) => [k, artifact(r, v)])) : void 0;
  } catch (error) {
    if (error?.code === void 0) throw error;
    latch(r, error);
    throw error;
  }
  write(r, "query-start", { queryId, ...rest, ...hashed ? { digests: hashed } : {}, ...kept ? { artifacts: kept } : {}, route: r.proxy ? queryId : null }, true);
  return r.proxy ? { ...env, _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1", ANTHROPIC_BASE_URL: `${r.proxy}/q/${queryId}` } : env;
}
var BOOKKEEPING = /* @__PURE__ */ new Set(["timestamp", "usage", "responseId", "responseModel", "diagnostics", "details", "providerThinkingLevel", "thinkingLevel"]);
function projectMessage(message) {
  const source = Object.fromEntries(Object.entries(message).filter(([key]) => !BOOKKEEPING.has(key)));
  const content = message.content;
  const blocks = typeof content === "string" ? [{ type: "string", digest: digest(content) }] : Array.isArray(content) ? content.map((block) => ({
    type: block.type,
    keys: Object.keys(block),
    digest: digest(block),
    ...block.type === "toolCall" ? { id: block.id, name: block.name } : {}
  })) : [{ type: typeof content }];
  return {
    role: message.role,
    keys: Object.keys(message),
    digest: digest(source),
    blocks,
    ...message.role === "toolResult" ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {},
    ...message.role === "assistant" ? { provider: message.provider, stopReason: message.stopReason } : {}
  };
}
function artifact(r, value) {
  if (!r.raw) return {};
  const text = JSON.stringify(value);
  const name = `${digest(text)}.json`;
  const path = join4(r.dir, "artifacts", name);
  if (existsSync2(path)) return { artifact: name };
  const bytes = Buffer.byteLength(text);
  if (bytes > r.maxArtifactBytes) return { artifactRejected: "max-artifact-bytes" };
  if (r.artifactBytes + bytes > r.maxRunBytes) return { artifactRejected: "max-run-bytes" };
  writeFileSync3(`${path}.tmp`, text, { mode: 384 });
  renameSync2(`${path}.tmp`, path);
  r.artifactBytes += bytes;
  return { artifact: name };
}
function traceInput(callId, source, effective, model, options) {
  const r = run();
  if (!r || !callId || r.incomplete) return;
  try {
    const sameAsSource = source === effective;
    write(r, "input", {
      callId,
      piSessionId: options?.sessionId ?? null,
      signal: traceSignalId(options?.signal),
      model: model.id,
      reasoning: options?.reasoning ?? null,
      cacheRetention: options?.cacheRetention ?? null,
      source: { messages: source.messages.map((m) => projectMessage(m)), ...artifact(r, source) },
      effective: sameAsSource ? "source" : {
        systemPrompt: effective.systemPrompt === void 0 ? null : digest(effective.systemPrompt),
        tools: (effective.tools ?? []).map((tool) => ({ name: tool.name, digest: digest(tool) })),
        messages: effective.messages.map((m) => projectMessage(m)),
        ...artifact(r, effective)
      }
    }, false);
  } catch (error) {
    if (error?.code === void 0) throw error;
    latch(r, error);
  }
}
function traceSnapshot(fields, strict) {
  const r = run();
  if (!r) return;
  if (r.incomplete) {
    if (strict) throw new Error(`Claude bridge cache trace is incomplete: ${r.incomplete}`);
    return;
  }
  let record;
  try {
    record = snapshot(r, fields);
  } catch (error) {
    if (error?.code === void 0) throw error;
    latch(r, error);
    if (strict) throw error;
    return;
  }
  write(r, "snapshot", record, strict);
}
function snapshot(r, fields) {
  const jsonl = getSessionPath2(fields.ccSession, normalizeProjectPath(fields.cwd), process.env.CLAUDE_CONFIG_DIR);
  const projectDir = dirname2(jsonl);
  const companion = jsonl.slice(0, -".jsonl".length);
  if (!r.raw) return { ...fields, jsonl, recorded: false, bytes: existsSync2(jsonl) ? statSync2(jsonl).size : null };
  const snapshotId = `snap-${INSTANCE}-${++r.ids}`;
  const dir = join4(r.dir, "snapshots", snapshotId);
  const files = [];
  const rejected = [];
  let changedDuringCopy = false;
  let jsonlText = null;
  const copy = (abs, rel) => {
    const before = lstatSync(abs);
    if (before.isSymbolicLink()) return void rejected.push({ path: rel, reason: "symlink" });
    if (before.isDirectory()) {
      for (const name of readdirSync(abs).sort()) copy(join4(abs, name), `${rel}/${name}`);
      return;
    }
    if (!before.isFile()) return void rejected.push({ path: rel, reason: "not-a-file" });
    if (before.size > r.maxArtifactBytes) return void rejected.push({ path: rel, reason: "max-artifact-bytes" });
    if (r.artifactBytes + before.size > r.maxRunBytes) return void rejected.push({ path: rel, reason: "max-run-bytes" });
    const data = readFileSync5(abs);
    const after = statSync2(abs);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || data.length !== before.size) changedDuringCopy = true;
    const target = join4(dir, "files", rel);
    mkdirSync3(dirname2(target), { recursive: true, mode: 448 });
    writeFileSync3(`${target}.tmp`, data, { mode: 384 });
    renameSync2(`${target}.tmp`, target);
    r.artifactBytes += data.length;
    files.push({ path: rel, bytes: data.length, sha256: createHash3("sha256").update(data).digest("hex") });
    if (abs === jsonl) jsonlText = data.toString("utf8");
  };
  mkdirSync3(dir, { recursive: true, mode: 448 });
  const jsonlPresent = lstatSync(jsonl, { throwIfNoEntry: false }) !== void 0;
  if (jsonlPresent) copy(jsonl, basename(jsonl));
  if (lstatSync(companion, { throwIfNoEntry: false })) copy(companion, basename(companion));
  const projectsRoot = dirname2(projectDir);
  const missingReferences = /* @__PURE__ */ new Set();
  const externalReferences = /* @__PURE__ */ new Set();
  const named = jsonlText?.match(new RegExp(`${projectsRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^\\s"'<>\\\\]+`, "g")) ?? [];
  for (const raw of new Set(named)) {
    const path = resolve(raw.replace(/[.,;:)\]]+$/, ""));
    if (path === jsonl) continue;
    if (path.startsWith(companion + sep)) {
      const rel = relative(projectDir, path);
      if (!files.some((f) => f.path === rel || f.path.startsWith(rel + "/"))) missingReferences.add(rel);
    } else externalReferences.add(relative(projectsRoot, path));
  }
  const manifest = {
    snapshotId,
    ...fields,
    jsonl,
    takenAt: (/* @__PURE__ */ new Date()).toISOString(),
    // External references are data the session needs that a copy of it cannot hold.
    complete: jsonlPresent && !rejected.length && !missingReferences.size && !externalReferences.size && !changedDuringCopy,
    jsonlPresent,
    changedDuringCopy,
    files,
    rejected,
    missingReferences: [...missingReferences],
    externalReferences: [...externalReferences]
  };
  writeFileSync3(join4(dir, "manifest.json.tmp"), JSON.stringify(manifest, null, 1), { mode: 384 });
  renameSync2(join4(dir, "manifest.json.tmp"), join4(dir, "manifest.json"));
  const { files: _files, ...summary } = manifest;
  return { ...summary, recorded: true, fileCount: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) };
}

// src/debug.ts
import { appendFileSync as appendFileSync2, mkdirSync as mkdirSync4 } from "fs";
import { dirname as dirname3, join as join5 } from "path";
var DEBUG = process.env.CLAUDE_BRIDGE_DEBUG === "1";
var moduleInstanceId = Math.random().toString(36).slice(2, 8);
function debug(...args) {
  if (!DEBUG) return;
  const logPath = debugLogPath();
  try {
    mkdirSync4(dirname3(logPath), { recursive: true });
  } catch {
  }
  const ts = (/* @__PURE__ */ new Date()).toISOString();
  const fmt = (a) => {
    if (typeof a === "string") return a;
    if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? "\n" + a.stack : ""}`;
    return JSON.stringify(a);
  };
  const msg = args.map(fmt).join(" ");
  appendFileSync2(logPath, `[${ts}] [${moduleInstanceId}] ${msg}
`);
}
var nextCliDebugSeq = 1;
function makeCliDebugOptions(tag) {
  if (!DEBUG) return {};
  const seq = nextCliDebugSeq++;
  const ts = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
  const logDir = join5(dirname3(debugLogPath()), "cc-cli-logs");
  try {
    mkdirSync4(logDir, { recursive: true });
  } catch {
  }
  const debugFile = join5(logDir, `${ts}-${tag}-${seq}.log`);
  debug(`cli-debug: ${tag} #${seq} \u2192 ${debugFile}`);
  return {
    debug: true,
    debugFile,
    stderr: (data) => {
      for (const line of data.split(/\r?\n/)) {
        if (line) debug(`[cli-stderr ${tag}#${seq}] ${line}`);
      }
    }
  };
}

// src/cc-child.ts
var CC_CHILD_ENV = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_ELEGANT_MEADOW: "0",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "1",
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384"
};
var PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "TRACEPARENT",
  "CLAUDE_CODE_INVOKED_SKILLS",
  "CLAUDE_ENV_FILE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN"
];
var SESSION_STORAGE_VARS = ["CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"];
function ccChildEnv(overrides = {}, parent = process.env) {
  const storage = Object.keys(overrides).filter((name) => SESSION_STORAGE_VARS.includes(name.toUpperCase()));
  if (storage.length) throw new Error(`claude-bridge: provider env can't set ${storage.join(", ")}; the bridge reads Claude Code's session files through pi's own values`);
  const env = { ...parent };
  if (parent.CLAUDECODE) for (const name of PARENT_SESSION_VARS) delete env[name];
  for (const [name, value] of Object.entries(overrides)) {
    if (value === "") delete env[name];
    else env[name] = value;
  }
  return { ...env, ...CC_CHILD_ENV };
}
var CLAUDE_MD_EXCLUDES = ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"];
var REASONING_TO_EFFORT = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "max",
  max: "max"
};
function resultErrorText(message) {
  const result = message;
  if (result.subtype === "success") return result.is_error ? result.result || "Claude Code reported an error" : void 0;
  if (Array.isArray(result.errors) && result.errors.length) return result.errors.map(String).join("\n");
  if (typeof result.error === "string") return result.error;
  return `Claude Code failed: ${result.subtype ?? "unknown result"}`;
}
function errorMessage(err) {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object") {
    const obj = err;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.error === "string") return obj.error;
    try {
      return JSON.stringify(err);
    } catch {
    }
  }
  return String(err);
}

// src/index.ts
function diagDump(label, data) {
  const ts = (/* @__PURE__ */ new Date()).toISOString();
  const entry = { ts, moduleInstanceId, label, ...data };
  const logPath = diagLogPath();
  mkdirSync5(dirname4(logPath), { recursive: true });
  appendFileSync3(logPath, JSON.stringify(entry) + "\n");
  debug(`DIAG: ${label} (see ${logPath})`);
}
var ACTIVE_STREAM_SIMPLE_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:activeStreamSimple");
var MODELS = buildModels(getModels("anthropic"));
var providerSettings = {};
var longContextSettings = { plan: "pro", longContextExtraUsage: false };
var SESSION_REGISTRY_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:sessionRegistry");
var sessionRegistry = globalThis[SESSION_REGISTRY_KEY] ?? { states: /* @__PURE__ */ new Map(), loaded: /* @__PURE__ */ new Set(), known: /* @__PURE__ */ new Set(), writers: /* @__PURE__ */ new Map() };
globalThis[SESSION_REGISTRY_KEY] = sessionRegistry;
var sharedSessions = sessionRegistry.states;
var loadedSessionStates = sessionRegistry.loaded;
var knownSessionIds = sessionRegistry.known;
function sessionStateFor(piSessionId) {
  if (piSessionId == null) return null;
  if (!loadedSessionStates.has(piSessionId)) {
    knownSessionIds.add(piSessionId);
    const stored = loadSessionState(piSessionId, (message) => diagDump("session_state_rejected", { piSessionId, message }));
    loadedSessionStates.add(piSessionId);
    if (stored) sharedSessions.set(piSessionId, stored);
  }
  return sharedSessions.get(piSessionId) ?? null;
}
function inheritSessionState(parentFile, piSessionId) {
  let text;
  try {
    text = readFileSync6(parentFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const header = JSON.parse(text.split("\n", 1)[0]);
  if (header?.type !== "session" || typeof header.id !== "string") throw new Error(`no session header in ${parentFile}`);
  const parent = sessionStateFor(header.id);
  if (!parent) return;
  setSessionStateFor(piSessionId, { ...parent, ...copyRecording(parent), dirtyTail: true });
  debug(`session_start:fork: inherited ${parent.ccSessionId} from piSession=${header.id} ${sessionTag(piSessionId)}`);
}
function setSessionStateFor(piSessionId, state) {
  knownSessionIds.add(piSessionId);
  loadedSessionStates.add(piSessionId);
  if (state === null) sharedSessions.delete(piSessionId);
  else sharedSessions.set(piSessionId, state);
}
var historyRewrittenBySession = /* @__PURE__ */ new Set();
var MARK_REBUILD_HOOKS_KEY = /* @__PURE__ */ Symbol.for("claude-bridge:markRebuildHooks");
var markRebuildHooks = globalThis[MARK_REBUILD_HOOKS_KEY] ?? /* @__PURE__ */ new Set();
globalThis[MARK_REBUILD_HOOKS_KEY] = markRebuildHooks;
function markRebuildForSession(piSession, event) {
  const state = piSession != null ? sharedSessions.get(piSession) : void 0;
  if (!state) {
    debug(`${event}: history rewritten, no session to mark yet ${sessionTag(piSession)}`);
  } else {
    state.dirtyTail = true;
    debug(`${event}: marking dirtyTail on session ${state.ccSessionId.slice(0, 8)} ${sessionTag(piSession)}`);
  }
  if (piSession) historyRewrittenBySession.add(piSession);
  armStaleContexts();
}
function armStaleContexts() {
  for (const c of activeQueryContexts) {
    if (c.piSessionId && historyRewrittenBySession.has(c.piSessionId)) c.historyStale = true;
  }
}
markRebuildHooks.add(markRebuildForSession);
function sponsorMarkRebuildForSession(piSession, event) {
  for (const hook of markRebuildHooks) hook(piSession, event);
}
function extractAllToolResults2(context) {
  const results = extractAllToolResults(context.messages);
  if (DEBUG) {
    debug(`extractAllToolResults: ${results.length} results from ${context.messages.length} msgs`);
    debug(`extractAllToolResults: all msg roles:`, context.messages.map((m, i) => `[${i}]${m.role}`).join(" "));
    for (let r = 0; r < results.length; r++) {
      debug(`extractAllToolResults: result[${r}] id=${results[r].toolCallId}${results[r].isError ? " ERROR" : ""} preview:`, JSON.stringify(results[r].content).slice(0, 150));
    }
  }
  return results;
}
function turnStart(messages) {
  let i = messages.length;
  while (i > 0 && messages[i - 1].role === "user") i--;
  return i;
}
var sentTurns = /* @__PURE__ */ new Map();
var DROPPED_TURNS_BEFORE_WARNING = 3;
function noticeDroppedTurn(piSessionId, messages) {
  const start = turnStart(messages);
  const previous = sentTurns.get(piSessionId);
  const rewritten = historyRewrittenBySession.has(piSessionId);
  let dropped = previous && start === previous.index && !rewritten ? previous.dropped : 0;
  if (previous && start > previous.index && !rewritten) {
    const missing = previous.digests.findIndex((digest2, i) => {
      const now = messages[previous.index + i];
      return now?.role !== "user" || digestMessage(now) !== digest2;
    });
    if (missing !== -1) {
      dropped = previous.dropped + 1;
      const text = previous.texts[missing].replace(/\s+/g, " ").trim();
      debug(`provider: pi did not keep a message the previous request sent (${dropped} in a row): ${text.slice(0, 80)} ${sessionTag(piSessionId)}`);
      if (dropped === DROPPED_TURNS_BEFORE_WARNING) {
        const quote = text.length > 60 ? `${text.slice(0, 60)}...` : text;
        piUI?.notify(`Claude bridge: an extension adds a message to every request without saving it ("${quote}"), so every request rewrites the whole prompt cache. Disable that extension, or ask its author to save the message with pi.sendMessage instead of adding it in a context hook. See "Extensions that add a message to every request" in the pi-claude-bridge README.`, "warning");
      }
    }
  }
  const turn = messages.slice(start);
  sentTurns.set(piSessionId, {
    index: start,
    digests: turn.map(digestMessage),
    texts: turn.map((m) => typeof m.content === "string" ? m.content : messageContentToText(m.content)),
    dropped
  });
}
function extractUserPrompt(messages) {
  const turn = messages.slice(turnStart(messages));
  if (turn.length === 0) return null;
  return turn.map((m) => typeof m.content === "string" ? m.content : messageContentToText(m.content)).filter((text) => text).join("\n");
}
function extractUserPromptBlocks(messages) {
  const turn = messages.slice(turnStart(messages));
  if (turn.length === 0) return null;
  let hasImage = false;
  const blocks = [];
  for (const message of turn) {
    const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    if (!Array.isArray(content)) {
      throw new Error(
        `extractUserPromptBlocks: user message content must be a string or block array, got ${typeof content} \u2014 likely a malformed message from another extension`
      );
    }
    for (const block of content) {
      if (block.type === "text" && block.text) {
        blocks.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        if (!block.data || !block.mimeType) {
          debug(`image block missing data or mimeType, skipping: keys=${Object.keys(block).join(",")}`);
          continue;
        }
        debug(`image block: mimeType=${block.mimeType}, data length=${block.data.length}`);
        hasImage = true;
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: block.mimeType,
            data: block.data
          }
        });
      }
    }
  }
  debug(`extractUserPromptBlocks: ${turn.length} msgs in turn, ${blocks.length} blocks, types=${blocks.map((b) => b.type).join(",")}`);
  return hasImage ? blocks : null;
}
function describeRateLimitFailure(rejection, failure) {
  const kind = rejection.rateLimitType ? ` (${rejection.rateLimitType})` : "";
  const resets = rejection.resetsAt ? ` \u2014 resets ${new Date(rejection.resetsAt * 1e3).toLocaleTimeString()}` : "";
  return `Claude quota exceeded \u2014 rate limit${kind}${resets}: ${failure}`;
}
var THIRD_PARTY_SUSPECT = "no plan limit was reported as reached, so Anthropic may have read the system prompt as a third-party app";
async function reportHeldRateLimit(c, model) {
  const info = c.heldRateLimit;
  if (!info || !c.currentPiStream || !c.currentOnResponse) return;
  c.heldRateLimit = void 0;
  try {
    await c.currentOnResponse(rateLimitResponse(info), model);
  } catch (error) {
    debug("rate limit: onResponse failed", error);
  }
}
function isolatedStreamFn(model, context, options, traceCallId) {
  const stream = createAssistantMessageEventStream();
  void runIsolatedSummary(model, context, options, stream, traceCallId);
  return stream;
}
async function runIsolatedSummary(model, context, options, stream, traceCallId) {
  let sdkQuery;
  let wasAborted = false;
  const traceQueryId = traceId("summary");
  const onAbort = () => {
    wasAborted = true;
    void sdkQuery?.interrupt().catch(() => {
    });
    try {
      sdkQuery?.close();
    } catch {
    }
  };
  try {
    const startQuery = await loadQuery();
    const promptText = extractUserPrompt(context.messages);
    if (!promptText) throw new Error("runIsolatedSummary: one-off summary without a user prompt (last message is not user?)");
    const cwd = sessionCwdFor(summarySessionFor(options?.signal) ?? options?.sessionId);
    const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
    const cliModel = claudeCodeModelId(model, longContextSettings);
    const effort = effortForReasoning(model, options?.reasoning);
    const thinking = thinkingForReasoning(model, options?.reasoning);
    debug(`compact summary: spawn model=${cliModel} registeredModel=${model.id} effort=${effort ?? "default"}${thinking ? " thinking=disabled" : ""} promptLen=${promptText.length}`);
    sdkQuery = startQuery({
      prompt: promptText,
      options: {
        cwd,
        env: traceQueryStart(traceQueryId, { kind: "isolated-summary", callId: traceCallId, model: cliModel }, ccChildEnv(options?.env)),
        settings: { autoMemoryEnabled: false },
        tools: [],
        strictMcpConfig: true,
        settingSources: [],
        skills: [],
        persistSession: false,
        systemPrompt: context.systemPrompt,
        model: cliModel,
        maxTurns: 1,
        ...effort ? { effort } : {},
        ...thinking ? { thinking } : {},
        ...claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {},
        ...makeCliDebugOptions("compact-summary")
      }
    });
    if (options?.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    let assistantText = "";
    let finalText = "";
    let errorText;
    let firstEventLogged = false;
    for await (const message of sdkQuery) {
      if (!firstEventLogged) {
        debug(`compact summary: first event type=${message.type}`);
        firstEventLogged = true;
      }
      if (wasAborted) break;
      if (message.type === "assistant") {
        for (const block of message.message?.content ?? []) {
          if (block.type === "text" && typeof block.text === "string") assistantText += block.text;
        }
      } else if (message.type === "result") {
        logServedContextWindow("compact summary", message, model);
        errorText = resultErrorText(message);
        if (!errorText && message.subtype === "success") finalText = message.result || assistantText;
      }
    }
    if (wasAborted) {
      const output = newAssistantOutput(model, "", "aborted", "Operation aborted");
      debug("compact summary: aborted");
      endStream(stream, { type: "error", reason: "aborted", error: output });
      return;
    }
    const text = finalText || assistantText;
    if (errorText || !text.trim()) {
      const msg = errorText ?? "Claude Code summary returned empty text";
      debug(`compact summary: error ${msg}`);
      endStream(stream, { type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
      return;
    }
    debug(`compact summary: done textLen=${text.length}`);
    endStream(stream, { type: "done", reason: "stop", message: newAssistantOutput(model, text, "stop") });
  } catch (err) {
    const msg = errorMessage(err);
    debug("runIsolatedSummary threw; pushing terminal error", err);
    endStream(stream, { type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    if (sdkQuery) traceEvent("query-end", { queryId: traceQueryId, aborted: wasAborted });
    try {
      sdkQuery?.close();
    } catch {
    }
  }
}
var sessionWriters = sessionRegistry.writers;
async function waitForSessionWriter(sessionId, signal) {
  const exited = sessionId ? sessionWriters.get(sessionId) : void 0;
  if (!exited) return;
  signal?.throwIfAborted();
  if (!signal) return exited;
  await new Promise((resolve2, reject2) => {
    const onAbort = () => reject2(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void exited.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve2();
    });
  });
}
function prefixRecording(recorded, count) {
  return { digests: recorded.digests.slice(0, count), uuids: recorded.uuids.slice(0, count), cuttable: recorded.cuttable.slice(0, count) };
}
function verifyWrittenSession2(jsonlPath, expectedSessionId, expectedRecordCount, cwd) {
  const warnings = verifyWrittenSession(jsonlPath, expectedSessionId, expectedRecordCount);
  for (const msg of warnings) {
    debug(`WARNING session verify: ${msg}`);
    piUI?.notify(
      `Session file issue: ${msg}
cwd=${cwd} realpath=${safeRealpath(cwd)} CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"}
Please copy and paste this message into a new issue at https://github.com/elidickinson/pi-claude-bridge/issues/new` + (DEBUG ? ` and attach ${debugLogPath()}` : ` (rerun with CLAUDE_BRIDGE_DEBUG=1 to capture a debug log)`),
      "warning"
    );
    diagDump("session_verify_fail", { msg, jsonlPath, cwd, realpath: safeRealpath(cwd), claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null });
  }
}
function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch (e) {
    return `<failed: ${e.message}>`;
  }
}
function debugSessionPaths(label, cwd, jsonlPath) {
  if (!DEBUG) return;
  const realCwd = safeRealpath(cwd);
  let fileSize = null;
  let fileExists = false;
  try {
    const st = statSync3(jsonlPath);
    fileExists = true;
    fileSize = st.size;
  } catch {
  }
  debug(`${label}: cwd=${cwd}`);
  if (realCwd !== cwd) debug(`${label}: realpath(cwd)=${realCwd} (DIFFERS \u2014 symlink-resolved path is what CC SDK uses)`);
  debug(`${label}: jsonlPath=${jsonlPath}`);
  debug(`${label}: fileExists=${fileExists}${fileSize != null ? ` size=${fileSize}` : ""}`);
  debug(`${label}: env.CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"} HOME=${process.env.HOME ?? "(unset)"}`);
}
function syncSharedSession(messages, cwd, customToolNameToSdk, modelId, piSessionId, traceCallId, promptDigest) {
  let state = sessionStateFor(piSessionId);
  const before = state;
  const history = nonSystemMessages(messages);
  const priors = history.slice(0, turnStart(history));
  const compared = state ? compareHistory(digestMessages(priors), state) : { commonPrefix: 0, cutCount: 0, equal: false };
  let missingFile = false;
  if (state) {
    try {
      statSync3(getSessionPath3(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missingFile = true;
      debug(`sync: missing transcript ${state.ccSessionId} in recorded cwd=${state.cwd}; importing pi history`);
      setSessionStateFor(piSessionId, null);
      deleteSessionState(piSessionId);
      state = null;
    }
  }
  const cwdChanged = Boolean(state && safeRealpath(state.cwd) !== safeRealpath(cwd));
  const promptChanged = Boolean(state && state.promptDigest !== promptDigest);
  if (promptChanged) debug(`sync: system prompt append changed; importing pi history ${sessionTag(piSessionId)}`);
  const row = piSessionId == null ? 0 : !state ? priors.length ? 2 : 1 : state.model !== modelId || promptChanged ? 3 : cwdChanged ? 5 : compared.equal && !state.dirtyTail ? 4 : !compared.cutCount ? 5 : compared.cutCount === priors.length ? 6 : 7;
  const reason = piSessionId == null ? "unattributed-history" : missingFile ? "missing-transcript" : !state ? "no-state" : state.model !== modelId ? "model-changed" : promptChanged ? "prompt-changed" : cwdChanged ? "cwd-changed" : row === 4 ? "equal-digests" : state.dirtyTail && compared.equal ? "dirty-tail" : "history-difference";
  const decision = (path, after) => {
    traceStrict("decision", {
      callId: traceCallId,
      piSessionId: piSessionId ?? null,
      row,
      path,
      reason,
      commonPrefix: compared.commonPrefix,
      cutCount: compared.cutCount,
      ccSessionBefore: before?.ccSessionId ?? null,
      ccSessionAfter: after,
      priors: priors.length,
      dirtyTail: Boolean(state?.dirtyTail),
      missingFile,
      cwdChanged,
      cwd,
      mirrorCwd: before?.cwd ?? null
    });
    debug(`syncResult: path=${path} sessionId=${after} from=${before?.ccSessionId ?? "none"} priors=${priors.length} commonPrefix=${compared.commonPrefix} cutCount=${compared.cutCount} row=${row} ${sessionTag(piSessionId)}`);
  };
  if (row === 4) {
    decision("reuse", state.ccSessionId);
    return { sessionId: state.ccSessionId, targetSessionId: state.ccSessionId, created: false, recorded: copyRecording(state), state };
  }
  if (state) traceSnapshot({ callId: traceCallId, ccSession: state.ccSessionId, cwd: state.cwd, reason: "rebuild-rotate", writer: "no-known-writer" }, true);
  const session = createSession({ projectPath: cwd, claudeDir: process.env.CLAUDE_CONFIG_DIR, model: modelId });
  const targetSessionId = session.sessionId;
  let recorded;
  let records = 0;
  if (row === 6 || row === 7) {
    const transcript = readTranscript(state);
    const cut = resolveRecordingCut(transcript, state, compared.cutCount);
    recorded = prefixRecording(state, compared.cutCount);
    if (row === 6) {
      decision("fork", targetSessionId);
      return { sessionId: state.ccSessionId, targetSessionId, created: true, forkAt: cut.uuid, recorded, state };
    }
    const rest = priors.slice(compared.cutCount);
    const replaced = transcript.slice(cut.index + 1);
    const suffix = importHistory(session, rest, customToolNameToSdk, collectCarriedAttachments(replaced), recordedToolResults(replaced, state.digests, rest));
    recorded = { digests: [...recorded.digests, ...suffix.digests], uuids: [...recorded.uuids, ...suffix.uuids], cuttable: [...recorded.cuttable, ...suffix.cuttable] };
    records = savePrefixSession(session, transcript.slice(0, cut.index + 1), cut.uuid);
  } else {
    const transcript = state ? readTranscript(state) : [];
    recorded = importHistory(session, priors, customToolNameToSdk, collectCarriedAttachments(transcript), recordedToolResults(transcript, state?.digests ?? [], priors));
    session.save();
    records = session.records.length;
  }
  if (records) verifyWrittenSession2(session.jsonlPath, targetSessionId, records, cwd);
  decision(row === 7 ? "prefix-write" : records ? "rebuild" : "clean-start", targetSessionId);
  traceEvent("rebuild-written", { callId: traceCallId, piSessionId: piSessionId ?? null, ccSessionAfter: targetSessionId, records });
  debugSessionPaths(targetSessionId.slice(0, 8), cwd, session.jsonlPath);
  return { sessionId: records ? targetSessionId : null, targetSessionId, created: true, recorded, state };
}
var queryImpl;
async function loadQuery() {
  return queryImpl ??= (await import("@anthropic-ai/claude-agent-sdk")).query;
}
var __test = {
  setQuery(fn) {
    queryImpl = fn ?? void 0;
  },
  resetSharedSession(piSessionId) {
    if (piSessionId === void 0) {
      for (const id of knownSessionIds) deleteSessionState(id);
      knownSessionIds.clear();
      sharedSessions.clear();
      loadedSessionStates.clear();
    } else {
      setSessionStateFor(piSessionId, null);
      deleteSessionState(piSessionId);
    }
    historyRewrittenBySession.clear();
    sentTurns.clear();
  },
  noticeDroppedTurn,
  /** A restart: drop memory, keep every persisted pointer. */
  forgetSessionMemory() {
    sharedSessions.clear();
    loadedSessionStates.clear();
  },
  markRebuildForSession,
  historyRewrittenBySession,
  armStaleContexts,
  discardRewrittenQuery,
  contextForToolResults,
  get activeQueryContexts() {
    return activeQueryContexts;
  },
  setSharedSession(piSessionId, state) {
    setSessionStateFor(piSessionId, state);
  },
  getSharedSession(piSessionId) {
    return sessionStateFor(piSessionId);
  },
  setPiUI(ui) {
    piUI = ui;
  },
  resetAskClaudeWarning() {
    askClaudeWarningShown = false;
  },
  toBridgeContext,
  isolatedStreamFn,
  effortForReasoning,
  thinkingForReasoning,
  syncSharedSession,
  extractUserPromptBlocks,
  consumeQuery,
  finalizeCurrentStream,
  resultErrorText,
  deliverToolResults,
  drainForAbort,
  CC_CHILD_ENV,
  ccChildEnv,
  buildMcpServers,
  get promptCaptures() {
    return promptCaptures;
  }
};
function piToolNameFor(name, customToolNameToPi) {
  return customToolNameToPi.get(name) ?? customToolNameToPi.get(name.toLowerCase());
}
var SDK_KEY_RENAMES = {
  read: { file_path: "path" },
  write: { file_path: "path" },
  edit: { file_path: "path", old_string: "oldText", new_string: "newText", old_text: "oldText", new_text: "newText" }
};
function mapToolArgs(toolName, args) {
  const input = args ?? {};
  const renames = SDK_KEY_RENAMES[toolName.toLowerCase()];
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    const piKey = renames?.[key] ?? key;
    if (!(piKey in result)) result[piKey] = value;
  }
  if (toolName.toLowerCase() === "edit") {
    const single = (value) => Boolean(value && typeof value === "object" && typeof value.oldText === "string" && typeof value.newText === "string");
    if (typeof result.edits === "string") {
      try {
        const parsed = JSON.parse(result.edits);
        if (Array.isArray(parsed)) result.edits = parsed;
        else if (single(parsed)) result.edits = [parsed];
      } catch {
      }
    } else if (single(result.edits)) result.edits = [result.edits];
  }
  return result;
}
var piUI = null;
setTraceNotifier((message) => {
  debug(message);
  piUI?.notify(message, "error");
});
var activeQueryContexts = /* @__PURE__ */ new Set();
var askClaudeWarningShown = false;
var promptCaptures = sharedPromptCaptures((diagnostic) => {
  const first = diagnostic.matches[0];
  debug(
    `prompt-capture: no match for ${diagnostic.systemPrompt.length}-char system prompt. ` + (first ? `closest known (${first.key.length}-char) shares its first ${first.firstDivergent} chars and diverges at offset ${first.firstDivergent}: ` + JSON.stringify(diagnostic.systemPrompt.slice(first.firstDivergent - 40, first.firstDivergent + 60)) : "no known captures to compare against.") + ` known keys=${diagnostic.matches.length}`
  );
});
function closeSessionQueries(piSessionId) {
  for (const c of [...activeQueryContexts]) {
    if (c.piSessionId !== piSessionId) continue;
    debug(
      `${c.activeQuery ? "session_shutdown: closing parked query" : "WARNING: session_shutdown left a context with no query"} \u2014 pendingToolCalls=${c.pendingToolCalls.size} promptStream=${c.promptStream !== null}`
    );
    discardRewrittenQuery(c);
  }
}
function contextForToolResults(results, piSessionId) {
  for (const result of results) {
    const id = result.toolCallId;
    if (!id) continue;
    for (const queryCtx of activeQueryContexts) {
      if (queryCtx.piSessionId !== piSessionId) continue;
      if (queryCtx.pendingToolCalls.has(id) || queryCtx.pendingResults.has(id) || queryCtx.turnToolCallIds.includes(id)) {
        return queryCtx;
      }
    }
  }
  return void 0;
}
function resolveMcpTools(context) {
  const mcpTools = context.tools ?? [];
  const customToolNameToSdk = /* @__PURE__ */ new Map();
  const customToolNameToPi = /* @__PURE__ */ new Map();
  for (const tool of mcpTools) {
    const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
    customToolNameToSdk.set(tool.name, sdkName);
    customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
    customToolNameToPi.set(sdkName, tool.name);
    customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
  }
  return { mcpTools, customToolNameToSdk, customToolNameToPi };
}
function buildMcpServers(tools, queryCtx) {
  if (!tools.length) return void 0;
  const mcpTools = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
    handler: async (toolCallId) => {
      if (queryCtx.pendingResults.has(toolCallId)) {
        const result = queryCtx.pendingResults.get(toolCallId);
        queryCtx.pendingResults.delete(toolCallId);
        debug(`mcp handler: ${tool.name} [${toolCallId}] \u2192 resolved from queue (${queryCtx.pendingResults.size} remaining)`);
        return result;
      }
      debug(`mcp handler: ${tool.name} [${toolCallId}] \u2192 waiting`);
      return new Promise((resolve2) => {
        queryCtx.pendingToolCalls.set(toolCallId, { toolName: tool.name, resolve: resolve2 });
      });
    }
  }));
  return { [MCP_SERVER_NAME]: createToolServer(MCP_SERVER_NAME, mcpTools) };
}
function sessionTag(piSessionId) {
  return `piSession=${piSessionId ?? "none"}`;
}
function recordUsage(output, usage, model, piSessionId) {
  const { cachePct, reasoning } = updateUsage(output, usage, model);
  const reasoningText = reasoning == null ? "" : ` reasoning=${reasoning}`;
  debug(`usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens}${reasoningText} cachePct=${cachePct}% model=${model.id} ${sessionTag(piSessionId)}`);
}
function logServedContextWindow(label, message, model) {
  if (!DEBUG) return;
  const modelUsage = message.modelUsage;
  if (!modelUsage) return;
  for (const [k, v] of Object.entries(modelUsage)) {
    debug(`${label}: served contextWindow=${v.contextWindow ?? "?"} maxOutputTokens=${v.maxOutputTokens ?? "?"} servedModel=${k} registered=${model.contextWindow}`);
  }
}
var VALID_EFFORTS = /* @__PURE__ */ new Set(["low", "medium", "high", "xhigh", "max"]);
function effortForReasoning(model, reasoning) {
  if (!reasoning) return void 0;
  const mapped = thinkingLevelMap(model)?.[reasoning];
  if (mapped === void 0) return REASONING_TO_EFFORT[reasoning];
  return VALID_EFFORTS.has(mapped) ? mapped : void 0;
}
function thinkingForReasoning(model, reasoning) {
  if (reasoning || !model.reasoning || thinkingLevelMap(model)?.off === null) return void 0;
  return { type: "disabled" };
}
function thinkingLevelMap(model) {
  return model.thinkingLevelMap;
}
function mapStopReason(reason) {
  switch (reason) {
    case "tool_use":
      return "toolUse";
    case "max_tokens":
      return "length";
    case "end_turn":
    default:
      return "stop";
  }
}
function parsePartialJson(input, fallback) {
  if (!input) return fallback;
  try {
    return JSON.parse(input);
  } catch {
    return fallback;
  }
}
var completedStreams = /* @__PURE__ */ new WeakSet();
function endStream(stream, event) {
  stream.push(event);
  completedStreams.add(stream);
  stream.end();
}
function endCurrentPiStream(c, event) {
  endStream(c.currentPiStream, event);
  c.currentPiStream = null;
}
function endToolUseTurn(c) {
  c.turnOutput.stopReason = "toolUse";
  recordAssistantEmission(c);
  endCurrentPiStream(c, { type: "done", reason: "toolUse", message: c.turnOutput });
}
function pushTextBlock(c, text) {
  ensureTurnStarted(c);
  c.turnBlocks.push({ type: "text", text });
  const idx = c.turnBlocks.length - 1;
  c.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: c.turnOutput });
  c.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: c.turnOutput });
  c.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: c.turnOutput });
}
function claimCurrentPiStream(stream, label, c, options) {
  if (c.currentPiStream && !completedStreams.has(c.currentPiStream)) {
    debug(`WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`);
  }
  c.currentPiStream = stream;
  c.currentOnResponse = options?.onResponse;
}
function ensureTurnStarted(c) {
  if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
    c.currentPiStream.push({ type: "start", partial: c.turnOutput });
    c.turnStarted = true;
  }
}
function recordAssistantEmission(c) {
  const output = c.turnOutput;
  if (!output || output.stopReason === "error" || output.stopReason === "aborted" || c.turnEmissionRecorded) return;
  c.turnEmissionRecorded = true;
  const id = c.turnStreamMessageId ?? c.lastAssistantMessageId;
  if (!id) {
    c.recording.gap();
    debug("recording gap: emitted assistant has no completed SDK message id");
    return;
  }
  let step = c.assistantSteps.get(id);
  if (!step) c.assistantSteps.set(id, step = { content: [], seen: /* @__PURE__ */ new Set() });
  if (!step.emitted) {
    const digest2 = digestMessage(output);
    const toolCalls = output.content.filter((b) => b.type === "toolCall").map((b) => b.id);
    const ids = c.turnAssistantIds.length ? [...c.turnAssistantIds] : [id];
    step.emitted = { digest: digest2, index: c.recording.assistant(digest2, toolCalls, void 0, output.content.length > 0), template: { ...output, content: [] }, ids };
    for (const apiId of ids) {
      const part = c.assistantSteps.get(apiId);
      if (part) part.emitted = step.emitted;
    }
  }
  completeAssistantRecording(c, step);
}
function completeAssistantRecording(c, step) {
  if (!step.emitted) return;
  const parts = step.emitted.ids.map((id) => c.assistantSteps.get(id));
  const last = parts.at(-1);
  if (parts.every((part) => part?.uuid) && last?.uuid && digestMessage({ ...step.emitted.template, content: parts.flatMap((part) => part.content) }) === step.emitted.digest) {
    c.recording.completeAssistant(step.emitted.index, last.uuid);
  } else debug(`recording gap: emitted assistant is not fully covered by completed SDK messages (${step.emitted.ids.join(",")})`);
}
function incorporate(c, uuid) {
  const recorded = c.recording.acknowledge(uuid);
  return c.pendingSteerUuids.delete(uuid) || recorded;
}
function tapRecording(message, names, c) {
  if (message.type === "assistant" && message.parent_tool_use_id === null && message.message.model !== "<synthetic>" || message.type === "stream_event" && message.parent_tool_use_id === null && ["content_block_start", "content_block_delta"].includes(message.event.type)) {
    c.recording.assistantObserved();
    if (c.turnOpener && incorporate(c, c.turnOpener)) debug(`recording: turn opener ${c.turnOpener} was never replayed; its first output acknowledges it`);
    c.turnOpener = void 0;
  }
  if (message.type === "result") c.turnOpener = c.pendingSteerUuids.values().next().value;
  if (message.type === "user" && message.parent_tool_use_id === null && message.uuid) {
    if ("isReplay" in message && message.isReplay === true) incorporate(c, message.uuid);
    if (Array.isArray(message.message.content)) for (const block of message.message.content) {
      if (block.type === "tool_result") c.recording.result(block.tool_use_id, message.uuid);
    }
  }
  if (message.type !== "assistant" || message.parent_tool_use_id !== null || message.message.model === "<synthetic>" || message.aborted) return;
  const id = message.message.id;
  let step = c.assistantSteps.get(id);
  if (!step) c.assistantSteps.set(id, step = { content: [], seen: /* @__PURE__ */ new Set() });
  if (step.seen.has(message.uuid)) return;
  step.seen.add(message.uuid);
  if (!step.emitted) c.lastAssistantMessageId = id;
  for (const block of message.message.content) {
    if (block.type === "text" && block.text) step.content.push({ type: "text", text: block.text });
    else if (block.type === "thinking") step.content.push({ type: "thinking", thinking: block.thinking, thinkingSignature: block.signature });
    else if (block.type === "tool_use") {
      const name = piToolNameFor(block.name, names);
      if (name) step.content.push({ type: "toolCall", id: block.id, name, arguments: mapToolArgs(name, block.input) });
    }
  }
  step.uuid = message.uuid;
  completeAssistantRecording(c, step);
}
function finalizeCurrentStream(c) {
  if (!c.currentPiStream || !c.turnOutput) return;
  debug(`provider: finalizeCurrentStream called, turnOutput=${JSON.stringify({ stopReason: c.turnOutput.stopReason, error: c.turnOutput.errorMessage })}`);
  if (!c.turnStarted) ensureTurnStarted(c);
  if (c.turnOutput.stopReason === "error") {
    endCurrentPiStream(c, { type: "error", reason: "error", error: c.turnOutput });
  } else {
    const reason = c.turnOutput.stopReason === "length" ? "length" : "stop";
    recordAssistantEmission(c);
    endCurrentPiStream(c, { type: "done", reason, message: c.turnOutput });
  }
}
function processStreamEvent(message, customToolNameToPi, model, c) {
  if (!c.currentPiStream || !c.turnOutput) return;
  c.turnSawStreamEvent = true;
  const event = message.event;
  if (event?.type === "message_start") {
    if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `restreamed as ${event.message?.id}`);
    c.turnToolCallIds = [];
    c.turnStreamMessageId = event.message?.id;
    if (c.turnStreamMessageId && !c.turnAssistantIds.includes(c.turnStreamMessageId)) c.turnAssistantIds.push(c.turnStreamMessageId);
    c.turnStreamOpen = true;
    c.turnStreamBlockStart = c.turnBlocks.length;
    if (event.message?.usage) recordUsage(c.turnOutput, event.message.usage, model, c.piSessionId);
    return;
  }
  if (event?.type === "content_block_start") {
    ensureTurnStarted(c);
    if (event.content_block?.type === "text") {
      c.turnBlocks.push({ type: "text", text: "", index: event.index });
      c.currentPiStream.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
    } else if (event.content_block?.type === "thinking") {
      c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
      c.currentPiStream.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
    } else if (event.content_block?.type === "tool_use") {
      const piName = piToolNameFor(event.content_block.name, customToolNameToPi);
      if (!piName) {
        debug(`processStreamEvent: skipping tool_use for unserved tool ${event.content_block.name} [${event.content_block.id}] \u2014 CC rejects it and retries`);
        return;
      }
      c.turnToolCallIds.push(event.content_block.id);
      c.turnBlocks.push({
        type: "toolCall",
        id: event.content_block.id,
        name: piName,
        arguments: event.content_block.input ?? {},
        partialJson: "",
        index: event.index
      });
      c.currentPiStream.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
    } else {
      debug("processStreamEvent: unhandled content_block_start type", event.content_block?.type);
    }
    return;
  }
  if (event?.type === "content_block_delta") {
    const index = c.turnBlocks.findIndex((b) => b.index === event.index);
    const block = c.turnBlocks[index];
    if (!block) return;
    if (event.delta?.type === "text_delta" && block.type === "text") {
      block.text += event.delta.text;
      c.currentPiStream.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput });
    } else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
      block.thinking += event.delta.thinking;
      c.currentPiStream.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput });
    } else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
      block.partialJson += event.delta.partial_json;
      block.arguments = parsePartialJson(block.partialJson, block.arguments);
      c.currentPiStream.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta.partial_json, partial: c.turnOutput });
    } else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
      block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
    } else {
      debug("processStreamEvent: unhandled content_block_delta type", event.delta?.type);
    }
    return;
  }
  if (event?.type === "content_block_stop") {
    const index = c.turnBlocks.findIndex((b) => b.index === event.index);
    const block = c.turnBlocks[index];
    if (!block) return;
    delete block.index;
    if (block.type === "text") {
      c.currentPiStream.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput });
    } else if (block.type === "thinking") {
      c.currentPiStream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput });
    } else if (block.type === "toolCall") {
      c.turnSawToolCall = true;
      const finished = c.assistantSteps.get(c.turnStreamMessageId)?.content.find((b) => b.type === "toolCall" && b.id === block.id);
      if (finished) block.arguments = { ...finished.arguments };
      else {
        debug(`WARNING: Claude Code's finished tool_use ${block.id} did not arrive before content_block_stop; keeping the streamed arguments`);
        block.arguments = mapToolArgs(block.name, parsePartialJson(block.partialJson, block.arguments));
      }
      delete block.partialJson;
      c.currentPiStream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
    }
    return;
  }
  if (event?.type === "message_delta") {
    c.turnOutput.stopReason = mapStopReason(event.delta?.stop_reason);
    if (event.usage) recordUsage(c.turnOutput, event.usage, model, c.piSessionId);
    return;
  }
  if (event?.type === "message_stop") {
    dropUnfinishedStreamBlocks(c, `message_stop for ${c.turnStreamMessageId}`);
    c.turnStreamOpen = false;
  }
  if (event?.type === "message_stop" && c.turnSawToolCall) {
    endToolUseTurn(c);
    return;
  }
  if (event?.type !== "message_stop" && event?.type !== "ping") {
    debug("processStreamEvent: unhandled event type", event?.type);
  }
}
function dropUnfinishedStreamBlocks(c, why) {
  const dropped = [];
  for (let i = c.turnBlocks.length - 1; i >= c.turnStreamBlockStart; i--) {
    if (c.turnBlocks[i].index === void 0) continue;
    dropped.push(`${c.turnBlocks[i].type}${c.turnBlocks[i].id ? `[${c.turnBlocks[i].id}]` : ""}`);
    c.turnBlocks.splice(i, 1);
  }
  if (!dropped.length) return;
  debug(`dropUnfinishedStreamBlocks: ${why}; dropped ${dropped.reverse().join(",")}`);
  c.turnToolCallIds = c.turnBlocks.filter((b) => b.type === "toolCall").map((b) => b.id);
  c.turnSawToolCall = c.turnBlocks.some((b) => b.type === "toolCall");
}
function dropAbandonedStreamBlocks(c, why) {
  const dropped = c.turnBlocks.splice(c.turnStreamBlockStart);
  c.turnAssistantIds = c.turnAssistantIds.filter((id) => id !== c.turnStreamMessageId);
  debug(`dropAbandonedStreamBlocks: ${why}; dropped ${dropped.length} blocks from ${c.turnStreamMessageId} types=${dropped.map((b) => b.type).join(",")}`);
  c.turnToolCallIds = [];
  c.turnSawToolCall = c.turnBlocks.some((b) => b.type === "toolCall");
  c.turnStreamOpen = false;
}
function processAssistantMessage(message, model, customToolNameToPi, c) {
  const assistantMsg = message.message;
  if (!assistantMsg?.content) return;
  if (assistantMsg.model === "<synthetic>") {
    if (c.turnSawStreamEvent && c.turnStreamOpen) dropAbandonedStreamBlocks(c, "synthetic failure report");
    debug(`processAssistantMessage: <synthetic> message, keeping ${assistantMsg.content.length} block(s) off the stream`);
    for (const block of assistantMsg.content) {
      if (block.type === "text" && block.text) c.turnBlocks.push({ type: "text", text: block.text });
      else debug("processAssistantMessage: unhandled <synthetic> block type", block.type);
    }
    if (assistantMsg.usage && c.turnOutput) recordUsage(c.turnOutput, assistantMsg.usage, model, c.piSessionId);
    return;
  }
  const id = assistantMsg.id;
  if (c.turnSawStreamEvent && (!id || id !== c.turnFallbackMessageId)) {
    if (!id || !c.turnStreamMessageId || id === c.turnStreamMessageId) return;
    if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `non-streaming fallback ${id}`);
    c.turnFallbackMessageId = id;
  }
  if (id !== c.turnStreamMessageId) {
    c.turnStreamMessageId = id;
    if (id && !c.turnAssistantIds.includes(id)) c.turnAssistantIds.push(id);
    c.turnToolCallIds = [];
  }
  debug(`processAssistantMessage fallback: ${assistantMsg.content.length} blocks, types=${assistantMsg.content.map((b) => b.type).join(",")}`);
  for (const block of assistantMsg.content) {
    if (block.type === "text" && block.text) {
      pushTextBlock(c, block.text);
    } else if (block.type === "thinking") {
      ensureTurnStarted(c);
      c.turnBlocks.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature ?? "" });
      const idx = c.turnBlocks.length - 1;
      c.currentPiStream?.push({ type: "thinking_start", contentIndex: idx, partial: c.turnOutput });
      if (block.thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: idx, delta: block.thinking, partial: c.turnOutput });
      c.currentPiStream?.push({ type: "thinking_end", contentIndex: idx, content: block.thinking ?? "", partial: c.turnOutput });
    } else if (block.type === "tool_use") {
      const piName = piToolNameFor(block.name, customToolNameToPi);
      if (!piName) {
        debug(`processAssistantMessage: skipping tool_use for unserved tool ${block.name} [${block.id}] \u2014 CC rejects it and retries`);
        continue;
      }
      ensureTurnStarted(c);
      c.turnSawToolCall = true;
      c.turnToolCallIds.push(block.id);
      c.turnBlocks.push({
        type: "toolCall",
        id: block.id,
        name: piName,
        arguments: mapToolArgs(piName, block.input)
      });
      const idx = c.turnBlocks.length - 1;
      const toolBlock = c.turnBlocks[idx];
      c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
      c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock, partial: c.turnOutput });
    } else {
      debug("processAssistantMessage: unhandled block type", block.type);
    }
  }
  if (assistantMsg.usage && c.turnOutput) recordUsage(c.turnOutput, assistantMsg.usage, model, c.piSessionId);
  if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) endToolUseTurn(c);
}
async function consumeQuery(sdkQuery, customToolNameToPi, model, wasAborted, queryCtx) {
  const { traceQueryId } = queryCtx;
  let capturedSessionId;
  let failure;
  for await (const message of sdkQuery) {
    const recordStreamPath = process.env.CLAUDE_BRIDGE_RECORD_STREAM;
    if (recordStreamPath) appendFileSync3(recordStreamPath, `${JSON.stringify(message)}
`);
    if (wasAborted() || queryCtx.discarded) break;
    tapRecording(message, customToolNameToPi, queryCtx);
    await reportHeldRateLimit(queryCtx, model);
    if (wasAborted() || queryCtx.discarded) break;
    if (message.type === "stream_event" && message.event?.type === "message_start") {
      const started = message.event.message;
      traceEvent("api-message", { queryId: traceQueryId, apiMessageId: started?.id ?? null, model: started?.model ?? null, usage: started?.usage ?? null });
    }
    let resultError;
    if (message.type === "result") {
      queryCtx.sawResult = true;
      traceEvent("query-result", { queryId: traceQueryId, subtype: message.subtype, isError: message.is_error ?? null, ccSession: message.session_id, numTurns: message.num_turns ?? null, usage: message.usage ?? null });
      logServedContextWindow("result", message, model);
      resultError = resultErrorText(message);
      if (resultError !== void 0 || queryCtx.pendingSteerUuids.size === 0) queryCtx.promptStream?.end();
      if (resultError !== void 0) {
        if (queryCtx.rateLimitRejection) {
          resultError = describeRateLimitFailure(queryCtx.rateLimitRejection, resultError);
          queryCtx.rateLimitRejection = null;
        } else if (resultError.includes("out of extra usage") && !extraUsageByChoice(model, longContextSettings)) {
          resultError += ` (${THIRD_PARTY_SUSPECT})`;
        }
        debug(`consumeQuery: error result, subtype=${message.subtype}, error=${resultError}`);
        if (queryCtx.turnOutput && queryCtx.currentPiStream) {
          queryCtx.turnOutput.stopReason = "error";
          queryCtx.turnOutput.errorMessage = resultError;
        }
        failure = new Error(resultError);
        break;
      }
    }
    if (message.type === "rate_limit_event") {
      const info = message.rate_limit_info;
      debug("consumeQuery: rate_limit_event", JSON.stringify(info).slice(0, 300));
      if (info) queryCtx.heldRateLimit = info;
      await reportHeldRateLimit(queryCtx, model);
      if (wasAborted() || queryCtx.discarded) break;
      if (info?.overageInUse === true && info.status !== "rejected" && info.isUsingOverage !== true && !extraUsageByChoice(model, longContextSettings) && !queryCtx.warnedUnplannedOverage) {
        queryCtx.warnedUnplannedOverage = true;
        piUI?.notify(`Claude Code request billed to Extra Usage: ${THIRD_PARTY_SUSPECT}, or this model needs usage credits on your plan`, "warning");
      }
      if (info?.status === "rejected") {
        queryCtx.rateLimitRejection = info;
        queryCtx.lastRateLimitWarnStep = null;
        queryCtx.lastRateLimitWarnThreshold = void 0;
        const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1e3).toLocaleTimeString() : void 0;
        piUI?.notify(info.isUsingOverage ? `Claude subscription rate limit reached (${info.rateLimitType ?? "unknown"}) \u2014 requests are now billed to Extra Usage${resetsAt ? ` until ${resetsAt}` : ""}` : `Claude subscription rate limit reached (${info.rateLimitType ?? "unknown"}) \u2014 resets at ${resetsAt ?? "unknown"}`, "warning");
      } else if (info?.status === "allowed") {
        queryCtx.lastRateLimitWarnStep = null;
        queryCtx.lastRateLimitWarnThreshold = void 0;
      } else if (info?.status === "allowed_warning") {
        const percent = Math.round((info.utilization ?? 0) * 100);
        const step = Math.floor(percent / 5);
        const rose = queryCtx.lastRateLimitWarnStep === null || step > queryCtx.lastRateLimitWarnStep;
        if (rose || info.surpassedThreshold !== queryCtx.lastRateLimitWarnThreshold) {
          queryCtx.lastRateLimitWarnStep = step;
          queryCtx.lastRateLimitWarnThreshold = info.surpassedThreshold;
          piUI?.notify(`Claude rate limit warning: ${percent}% used (${info.rateLimitType ?? ""})`, "warning");
        }
      }
      continue;
    }
    if (message.type === "system" && message.subtype === "init") {
      capturedSessionId = message.session_id;
      traceEvent("query-init", { queryId: traceQueryId, ccSession: capturedSessionId, claudeCodeVersion: message.claude_code_version });
    }
    if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;
    switch (message.type) {
      case "stream_event":
        processStreamEvent(message, customToolNameToPi, model, queryCtx);
        break;
      case "assistant":
        if (!queryCtx.assistantSteps.get(message.message.id)?.emitted) processAssistantMessage(message, model, customToolNameToPi, queryCtx);
        break;
      case "result": {
        if (resultError === void 0 && !queryCtx.turnSawStreamEvent && !queryCtx.turnStarted && message.subtype === "success") {
          pushTextBlock(queryCtx, message.result || "");
        }
        break;
      }
      case "system":
        break;
      case "user":
        break;
      default:
        debug("consumeQuery: unhandled SDK message type", message.type);
        break;
    }
  }
  debug(`consumeQuery: for-await loop exited, wasAborted=${wasAborted()}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}`);
  return { capturedSessionId, failure };
}
function steerBlocks(messages) {
  const blocks = extractUserPromptBlocks(messages);
  if (blocks) return blocks;
  const text = extractUserPrompt(messages);
  return text ? [{ type: "text", text }] : null;
}
async function deliverToolResults(c, results, steer, contextLength, messages) {
  if (messages) c.recording.results(messages);
  if (steer) {
    const text = steer.map((b) => b.type === "text" ? b.text : "[image]").join("\n");
    if (!c.promptStream) {
      debug(`WARNING: steer with no prompt stream, dropping: ${text.slice(0, 60)}`);
    } else {
      const uuid = randomUUID2();
      c.pendingSteerUuids.add(uuid);
      if (messages) c.recording.users(messages, turnStart(messages), uuid, false);
      try {
        await c.promptStream.push({ ...userMessage(steer, "next"), uuid });
        debug(`provider: steer written to CC stdin before tool result: ${text.slice(0, 60)}`);
      } catch (error) {
        c.pendingSteerUuids.delete(uuid);
        debug(`provider: steer push rejected, delivering tool result anyway:`, error);
      }
    }
  }
  debug(`provider: tool results, ${results.length} results, ${c.pendingToolCalls.size} waiting handlers, ctx.msgs=${contextLength}`);
  for (const result of results) {
    const id = result.toolCallId;
    if (id && c.pendingToolCalls.has(id)) {
      const pending = c.pendingToolCalls.get(id);
      c.pendingToolCalls.delete(id);
      if (DEBUG) debug(`provider: resolving ${pending.toolName} [${id}]${result.isError ? " (error)" : ""}`, JSON.stringify(result.content).slice(0, 200));
      pending.resolve(result);
    } else if (id) {
      c.pendingResults.set(id, result);
      debug(`provider: queued result [${id}] (${c.pendingResults.size} pending)`);
    } else {
      debug(`WARNING: tool result without toolCallId, cannot match`);
    }
    if (c.pendingToolCalls.size > 0 && c.pendingResults.size > 0) {
      debug(`BUG: both maps non-empty! handlers=${c.pendingToolCalls.size} results=${c.pendingResults.size}`);
    }
  }
  if (c.pendingToolCalls.size > 0) {
    debug(`WARNING: ${c.pendingToolCalls.size} MCP handlers still waiting after delivering ${results.length} results`);
    piUI?.notify(`Claude bridge: ${c.pendingToolCalls.size} tool handler(s) still waiting \u2014 provider may be stuck`, "warning");
  }
}
function drainForAbort(c, promptStream) {
  promptStream.fail(new Error("Operation aborted"));
  c.releasePendingToolCalls("Operation aborted");
}
var CONTINUE_AFTER_REWRITE_PROMPT = "[Your context was compacted. What precedes this is a summary plus the most recent messages, ending with the tool result you were waiting for. Continue the task from there.]";
var CONTINUE_AFTER_RESUME_PROMPT = "[Your session was interrupted and resumed. What precedes this ends with the tool result you were waiting for. Continue the task from there.]";
function discardRewrittenQuery(c) {
  try {
    c.commitRecording?.(true);
  } finally {
    dropParkedQuery(c);
  }
}
function dropParkedQuery(c) {
  c.discarded = true;
  c.activeQuery = null;
  activeQueryContexts.delete(c);
  c.turnToolCallIds = [];
  c.promptStream?.fail(new Error("conversation rewritten"));
  c.promptStream = null;
  c.releasePendingToolCalls("Context changed; this query was discarded.");
  c.stopProcess?.();
  if (c.currentPiStream && c.turnOutput) {
    c.turnOutput.stopReason = "error";
    c.turnOutput.errorMessage = "Conversation replaced";
    endCurrentPiStream(c, { type: "error", reason: "error", error: c.turnOutput });
  }
  if (c.piSessionId) historyRewrittenBySession.delete(c.piSessionId);
  debug("provider: discarded parked query; its recorded prefix remains available for a fork");
}
function streamClaudeAgentSdk(model, context, options) {
  const traceCallId = traceId("call");
  const sourceContext = context;
  context = toBridgeContext(context);
  traceInput(traceCallId, sourceContext, context, model, options);
  if (options?.cacheRetention === "none") {
    debug(`provider: one-off summarizer call (cacheRetention none) routed to isolated summary, msgs=${context.messages.length}`);
    traceEvent("route", { callId: traceCallId, route: "isolated-summary" });
    return isolatedStreamFn(model, context, options, traceCallId);
  }
  if (options?.sessionId) noticeDroppedTurn(options.sessionId, context.messages);
  const stream = createAssistantMessageEventStream();
  const failBeforeQuery = (err) => {
    const output = newAssistantOutput(model, "", "error", errorMessage(err));
    queueMicrotask(() => endStream(stream, { type: "error", reason: "error", error: output }));
    traceEvent("route", { callId: traceCallId, route: "failed-before-query", error: errorMessage(err) });
    return stream;
  };
  const lastMsgRole = context.messages[context.messages.length - 1]?.role;
  debug(`provider: streamClaudeAgentSdk called, activeContexts=${activeQueryContexts.size}, lastMsgRole=${lastMsgRole}`);
  let activeQuery = activeQueryContexts.size > 0;
  const allResults = activeQueryContexts.size > 0 ? extractAllToolResults2(context) : [];
  let resultCtx = allResults.length > 0 ? contextForToolResults(allResults, options?.sessionId ?? null) : void 0;
  let divergence;
  try {
    divergence = resultCtx && !resultCtx.historyStale ? resultCtx.recording.divergence(nonSystemMessages(context.messages)) : void 0;
  } catch (error) {
    traceEvent("route", { callId: traceCallId, route: "discard-rewritten", queryId: resultCtx.traceQueryId, reason: "digest-error" });
    try {
      discardRewrittenQuery(resultCtx);
    } catch (discardError) {
      return failBeforeQuery(discardError);
    }
    return failBeforeQuery(error);
  }
  const rewrittenUnderQuery = Boolean(resultCtx && (resultCtx.historyStale || divergence !== void 0));
  if (resultCtx && rewrittenUnderQuery) {
    traceEvent("route", {
      callId: traceCallId,
      route: "discard-rewritten",
      queryId: resultCtx.traceQueryId,
      reason: resultCtx.historyStale ? "rewrite-event" : "history-diverged",
      divergence
    });
    try {
      discardRewrittenQuery(resultCtx);
    } catch (error) {
      return failBeforeQuery(error);
    }
    resultCtx = void 0;
    activeQuery = activeQueryContexts.size > 0;
  }
  const isReentrantUserQuery = activeQuery && lastMsgRole === "user" && allResults.length === 0;
  if (isReentrantUserQuery) {
    debug(`provider: active query user-only call treated as reentrant fresh query, ctx.msgs=${context.messages.length}`);
  }
  if (resultCtx) {
    claimCurrentPiStream(stream, "tool-result", resultCtx, options);
    resultCtx.resetTurnState(model);
    resultCtx.bindRunSignal?.(options?.signal, stream);
    const steer = lastMsgRole === "user" ? steerBlocks(context.messages) : null;
    traceEvent("route", { callId: traceCallId, route: "tool-result", queryId: resultCtx.traceQueryId, signal: traceSignalId(options?.signal), results: allResults.map((r) => r.toolCallId), steer: Boolean(steer) });
    void deliverToolResults(resultCtx, allResults, steer, context.messages.length, context.messages);
    return stream;
  }
  const lastMsg = context.messages[context.messages.length - 1];
  const unparkedToolResult = lastMsg?.role === "toolResult" && !rewrittenUnderQuery;
  if (unparkedToolResult && options?.signal?.aborted) {
    debug(`provider: orphaned tool result after abort, emitting end_turn`);
    traceEvent("route", { callId: traceCallId, route: "orphan-after-abort" });
    const message = newAssistantOutput(model, "", "stop");
    queueMicrotask(() => endStream(stream, { type: "done", reason: "stop", message }));
    return stream;
  }
  try {
    if (options?.sessionId) for (const parked of [...activeQueryContexts]) {
      if (parked.piSessionId === options.sessionId) discardRewrittenQuery(parked);
    }
  } catch (error) {
    return failBeforeQuery(error);
  }
  const isReentrant = activeQuery;
  const queryCtx = new QueryContext();
  debug(`provider: fresh query setup, isReentrant=${isReentrant}, activeContexts=${activeQueryContexts.size}`);
  const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context);
  let promptCapture;
  let systemPromptAppend;
  try {
    traceAssertReady();
    promptCapture = promptCaptures.resolveOrDerive(context.systemPrompt);
    systemPromptAppend = promptCapture ? projectPromptCapture(promptCapture, {
      hasReadTool: mcpTools.some((tool) => tool.name === "read")
    }) : void 0;
  } catch (err) {
    diagDump("prompt_capture_unresolved", {
      promptChars: context.systemPrompt?.length ?? 0,
      knownKeys: promptCaptures.size,
      reentrantUserQuery: isReentrantUserQuery,
      error: errorMessage(err)
    });
    return failBeforeQuery(err);
  }
  queryCtx.piSessionId = options?.sessionId ?? null;
  queryCtx.resetTurnState(model);
  claimCurrentPiStream(stream, "fresh-query", queryCtx, options);
  activeQueryContexts.add(queryCtx);
  let createdBeforeLaunch;
  void (async () => {
    const [startQuery] = await Promise.all([loadQuery(), mcpTools.length ? loadMcpSdk() : void 0]);
    await waitForSessionWriter(sessionStateFor(queryCtx.piSessionId)?.ccSessionId, options?.signal);
    if (queryCtx.discarded) return;
    const traceQueryId = queryCtx.traceQueryId = traceId("query");
    const cwd = sessionCwdFor(options?.sessionId);
    const cliModel = claudeCodeModelId(model, longContextSettings);
    const piSessionId = options?.sessionId ?? null;
    const historyRewritten = rewrittenUnderQuery || piSessionId !== null && historyRewrittenBySession.has(piSessionId);
    const promptDigest = createHash4("sha256").update(systemPromptAppend ?? "").digest("hex");
    const syncResult = syncSharedSession(context.messages, cwd, customToolNameToSdk, cliModel, piSessionId, traceCallId, promptDigest);
    if (syncResult.created) createdBeforeLaunch = { id: syncResult.targetSessionId, cwd };
    if (piSessionId) historyRewrittenBySession.delete(piSessionId);
    const { sessionId: resumeSessionId } = syncResult;
    const recording = queryCtx.recording = new LiveRecording(syncResult.recorded, nonSystemMessages(context.messages));
    const promptBlocks = extractUserPromptBlocks(context.messages);
    let promptText = extractUserPrompt(context.messages) ?? "";
    if (historyRewritten && !promptText && !promptBlocks) {
      promptText = CONTINUE_AFTER_REWRITE_PROMPT;
      debug(`provider: continuing the turn after a rewritten history, ${context.messages.length} msgs rebuilt`);
    }
    if (unparkedToolResult && !promptText && !promptBlocks) {
      promptText = CONTINUE_AFTER_RESUME_PROMPT;
      debug(`provider: resuming the turn at a tool result with no parked query, ${context.messages.length} msgs`);
    }
    if (!promptText && !promptBlocks) {
      diagDump("empty_prompt", {
        contextLength: context.messages.length,
        lastMsgRole: lastMsg?.role,
        isReentrant,
        activeQueryContexts: activeQueryContexts.size,
        activeQueryExists: queryCtx.activeQuery !== null,
        sharedSession: sessionStateFor(piSessionId),
        messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" ")
      });
      promptText = "[continue]";
    }
    const promptStream = makePromptStream();
    const promptUuid = randomUUID2();
    recording.users(context.messages, turnStart(context.messages), promptUuid, false, false);
    queryCtx.turnOpener = promptUuid;
    void promptStream.push({ ...userMessage(promptBlocks ?? [{ type: "text", text: promptText }]), uuid: promptUuid }).catch((error) => debug(`provider: initial prompt push rejected:`, error));
    queryCtx.promptStream = promptStream;
    const mcpServers = buildMcpServers(mcpTools, queryCtx);
    const strictMcpConfigEnabled = providerSettings.strictMcpConfig !== false;
    const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;
    const effort = effortForReasoning(model, options?.reasoning);
    const thinking = thinkingForReasoning(model, options?.reasoning);
    const extraArgs = { "replay-user-messages": null };
    if (effort) extraArgs["thinking-display"] = "summarized";
    const childEnv = traceQueryStart(traceQueryId, {
      kind: "provider",
      callId: traceCallId,
      piSessionId,
      reentrant: isReentrant,
      resume: resumeSessionId ?? null,
      model: cliModel,
      effort: effort ?? null,
      servedToolNames: Object.fromEntries(customToolNameToSdk),
      mcpTools: mcpTools.map((t) => t.name),
      signal: traceSignalId(options?.signal),
      digests: { systemPromptAppend }
    }, ccChildEnv(options?.env));
    const cliDebug = makeCliDebugOptions("provider");
    const childProcess = new QueryProcess(cliDebug.stderr);
    const queryOptions = {
      cwd,
      env: childEnv,
      tools: [],
      permissionMode: "bypassPermissions",
      includePartialMessages: true,
      // User settings only. A repo's .claude/settings.json and settings.local.json can
      // carry hooks, apiKeyHelper, env and plugins, and Claude Code trusts the workspace
      // when it isn't interactive, so they would run with no prompt. ~/.claude/settings.json
      // still loads: Bedrock/Vertex users keep env and apiKeyHelper there.
      settingSources: ["user"],
      // includeGitInstructions:false drops the gitStatus block from the preset.
      // That block is the trailing suffix of the cached system block, and a
      // git-state transition (new file, staging, commit) rewrites it — busting
      // the prompt cache for the whole conversation from there on (see
      // diag/probe-git-cache.mjs). The bridge re-invokes CC per turn, so this
      // hit on every transition. Cost here is nil: the setting also strips
      // CC's git-workflow guidance from its Bash tool prompt, but the provider
      // path runs CC with `tools: []`, so those definitions never ship.
      settings: {
        ...claudeCodeSettings(providerSettings),
        claudeMdExcludes: CLAUDE_MD_EXCLUDES,
        includeGitInstructions: false,
        // A user's output style is persona text written for standalone Claude Code; pi owns the persona here.
        outputStyle: "default"
      },
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: systemPromptAppend ? systemPromptAppend : void 0
      },
      model: cliModel,
      strictMcpConfig: strictMcpConfigEnabled,
      extraArgs,
      ...effort ? { effort } : {},
      ...thinking ? { thinking } : {},
      ...mcpServers ? { mcpServers } : {},
      ...resumeSessionId ? { resume: resumeSessionId } : {},
      ...syncResult.forkAt ? { forkSession: true, resumeSessionAt: syncResult.forkAt } : {},
      // --session-id names a fresh launch or a fork's target; a prewritten
      // import resumes its own id, and CC rejects --session-id beside it.
      ...syncResult.created && (!resumeSessionId || syncResult.forkAt) ? { sessionId: syncResult.targetSessionId } : {},
      ...claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {},
      ...cliDebug,
      spawnClaudeCodeProcess: childProcess.spawn
    };
    debug(
      "provider: fresh query",
      `model=${cliModel} msgs=${context.messages.length} tools=${mcpTools.length}`,
      `resume=${resumeSessionId?.slice(0, 8) ?? "none"} effort=${effort ?? "default"}`,
      `ctxFiles=${promptCapture?.contextFiles.length ?? 0} strictMcp=${strictMcpConfigEnabled} ${sessionTag(queryCtx.piSessionId)}`,
      `prompt=${promptText.slice(0, 60)}${promptBlocks ? " [+images]" : ""}`
    );
    let wasAborted = false;
    const stopWriting = () => {
      sessionWriters.set(syncResult.targetSessionId, childProcess.exited);
    };
    const releaseWriter = () => {
      if (sessionWriters.get(syncResult.targetSessionId) === childProcess.exited) sessionWriters.delete(syncResult.targetSessionId);
    };
    let sdkQuery;
    try {
      sdkQuery = startQuery({ prompt: promptStream.stream, options: queryOptions });
    } catch (error) {
      stopWriting();
      childProcess.terminate();
      await childProcess.exited;
      releaseWriter();
      throw error;
    }
    createdBeforeLaunch = void 0;
    let expectedState = syncResult.state;
    let unsaved = null;
    const commitRecording = (dirty) => {
      stopWriting();
      if (!dirty && (recording.hasGaps || syncResult.created && !recording.hasProgress)) debug(`recording: clean end left messages unrecorded ${sessionTag(piSessionId)}`);
      if (piSessionId == null || sessionStateFor(piSessionId) !== expectedState || syncResult.created && !recording.hasProgress) return;
      const state = {
        ...copyRecording(recording.recorded),
        ccSessionId: syncResult.targetSessionId,
        cwd,
        model: cliModel,
        promptDigest,
        dirtyTail: dirty || queryCtx.historyStale || recording.hasGaps
      };
      setSessionStateFor(piSessionId, state);
      expectedState = unsaved = state;
      traceEvent("session-recorded", { queryId: traceQueryId, piSessionId, ...state });
    };
    const persistRecording = async () => {
      sdkQuery.close();
      childProcess.close();
      await childProcess.exited;
      const state = unsaved;
      unsaved = null;
      if (state && sharedSessions.get(piSessionId) === state) saveSessionState(piSessionId, state);
    };
    queryCtx.commitRecording = commitRecording;
    queryCtx.activeQuery = sdkQuery;
    const abortCtx = queryCtx;
    const requestAbort = () => {
      stopWriting();
      void sdkQuery.interrupt().catch(() => {
      });
      try {
        sdkQuery.close();
      } catch {
      }
      childProcess.close();
    };
    queryCtx.stopProcess = requestAbort;
    const onAbort = () => {
      if (wasAborted) return;
      wasAborted = true;
      try {
        commitRecording(true);
      } finally {
        activeQueryContexts.delete(abortCtx);
        abortCtx.turnToolCallIds = [];
        traceEvent("query-abort", { queryId: traceQueryId });
        drainForAbort(abortCtx, promptStream);
        requestAbort();
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    let unbindRunSignal = () => {
    };
    const bindRunSignal = (signal, runStream) => {
      unbindRunSignal();
      unbindRunSignal = () => {
      };
      if (!signal || signal === options?.signal) return;
      const onRunAbort = () => {
        traceEvent("run-signal-abort", { queryId: traceQueryId, signal: traceSignalId(signal), runStreamEnded: completedStreams.has(runStream) });
        if (!completedStreams.has(runStream)) onAbort();
      };
      if (signal.aborted) return onRunAbort();
      signal.addEventListener("abort", onRunAbort, { once: true });
      unbindRunSignal = () => signal.removeEventListener("abort", onRunAbort);
    };
    queryCtx.bindRunSignal = bindRunSignal;
    const failStream = (error) => {
      queryCtx.activeQuery = null;
      activeQueryContexts.delete(queryCtx);
      traceEvent("query-end", { queryId: traceQueryId, outcome: wasAborted ? "aborted" : "error", error: errorMessage(error) });
      if (queryCtx.turnOutput && queryCtx.currentPiStream) {
        queryCtx.turnOutput.stopReason = wasAborted ? "aborted" : "error";
        queryCtx.turnOutput.errorMessage ??= errorMessage(error);
        endCurrentPiStream(queryCtx, { type: "error", reason: wasAborted ? "aborted" : "error", error: queryCtx.turnOutput });
      }
    };
    const failQuery = (error) => {
      if (queryCtx.discarded) return;
      try {
        if (!wasAborted) commitRecording(true);
      } finally {
        failStream(error);
      }
    };
    void consumeQuery(sdkQuery, customToolNameToPi, model, () => wasAborted, queryCtx).then(async ({ capturedSessionId, failure }) => {
      if (queryCtx.discarded) return;
      if (capturedSessionId && capturedSessionId !== syncResult.targetSessionId) {
        const error = new Error(`Claude Code initialized unexpected session ${capturedSessionId}; expected ${syncResult.targetSessionId}`);
        failStream(error);
        throw error;
      }
      if (failure) return failQuery(failure);
      if (wasAborted || options?.signal?.aborted) return failQuery(new Error("Operation aborted"));
      if (queryCtx.currentPiStream) recordAssistantEmission(queryCtx);
      commitRecording(!queryCtx.sawResult);
      try {
        await persistRecording();
      } catch (error) {
        failStream(error);
        throw error;
      }
      if (wasAborted) return failQuery(new Error("Operation aborted"));
      queryCtx.activeQuery = null;
      activeQueryContexts.delete(queryCtx);
      finalizeCurrentStream(queryCtx);
      traceEvent("query-end", { queryId: traceQueryId, outcome: "complete", ccSession: syncResult.targetSessionId });
    }, failQuery).finally(async () => {
      options?.signal?.removeEventListener("abort", onAbort);
      unbindRunSignal();
      queryCtx.bindRunSignal = null;
      queryCtx.commitRecording = null;
      queryCtx.stopProcess = null;
      promptStream.fail(new Error("query ended"));
      queryCtx.promptStream = null;
      queryCtx.releasePendingToolCalls("Query ended");
      queryCtx.activeQuery = null;
      activeQueryContexts.delete(queryCtx);
      stopWriting();
      try {
        await persistRecording();
      } finally {
        if (syncResult.created && !recording.hasProgress) deleteSession(syncResult.targetSessionId, cwd, process.env.CLAUDE_CONFIG_DIR);
        releaseWriter();
      }
    });
  })().catch((error) => {
    if (createdBeforeLaunch) deleteSession(createdBeforeLaunch.id, createdBeforeLaunch.cwd, process.env.CLAUDE_CONFIG_DIR);
    queryCtx.promptStream?.fail(error instanceof Error ? error : new Error(errorMessage(error)));
    queryCtx.promptStream = null;
    if (queryCtx.discarded) return;
    activeQueryContexts.delete(queryCtx);
    const output = newAssistantOutput(model, "", options?.signal?.aborted ? "aborted" : "error", errorMessage(error));
    endStream(stream, { type: "error", reason: output.stopReason, error: output });
    queryCtx.currentPiStream = null;
  });
  return stream;
}
function index_default(pi) {
  const config = loadConfig();
  debug(`bridge: version=${BRIDGE_VERSION} sdk=${packageVersion("@anthropic-ai/claude-agent-sdk")} pi=${PI_VERSION2}`);
  debug("loadConfig:", JSON.stringify(config));
  providerSettings = config.provider ?? {};
  const forceTwoHundredK = Array.isArray(providerSettings.forceTwoHundredK) ? providerSettings.forceTwoHundredK.filter((id) => typeof id === "string") : void 0;
  longContextSettings = {
    plan: providerSettings.plan ?? "pro",
    longContextExtraUsage: providerSettings.longContextExtraUsage ?? false,
    forceTwoHundredK
  };
  const registeredModels = applyLongContext(MODELS, longContextSettings);
  if (registeredModels.length === 0) {
    console.error("claude-bridge: no models available from pi-ai's anthropic catalog \u2014 update @earendil-works/pi-ai (requires >=1.5.1)");
  }
  const clearSession = (event) => {
    debug(`${event}: retaining ${sharedSessions.size} shared session${sharedSessions.size === 1 ? "" : "s"}`);
    const g2 = globalThis;
    if (g2[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) {
      debug(`${event}: clearing ACTIVE_STREAM_SIMPLE_KEY`);
      g2[ACTIVE_STREAM_SIMPLE_KEY] = void 0;
    }
  };
  pi.on("session_start", (event, ctx) => {
    piUI = ctx.ui;
    rememberSessionCwd(ctx.sessionManager.getSessionId(), ctx.cwd);
    if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
      clearSession(`session_start:${event.reason}`);
    }
    if (event.reason === "fork" && event.previousSessionFile) inheritSessionState(event.previousSessionFile, ctx.sessionManager.getSessionId());
    if (config.askClaude?.enabled === true && !askClaudeWarningShown) {
      askClaudeWarningShown = true;
      if (!pi.getAllTools?.().some((tool) => tool.name === "AskClaude")) {
        ctx.ui?.notify?.(`claude-bridge: AskClaude is now a separate package. Install it with \`pi install npm:pi-claude-bridge-askclaude\`, or remove "askClaude" from ${globalConfigPath()}.`, "warning");
      }
    }
  });
  pi.on("session_before_compact", (event, ctx) => {
    rememberSummarySession(event.signal, ctx.sessionManager.getSessionId());
  });
  pi.on("session_before_tree", (event, ctx) => {
    rememberSummarySession(event.signal, ctx.sessionManager.getSessionId());
  });
  let lastSystemPromptOptions;
  function recordSystemPrompt(source, systemPrompt, options) {
    if (!systemPrompt) return;
    const hasRead = !options?.selectedTools || options.selectedTools.includes("read");
    promptCaptures.record(systemPrompt, {
      custom: options?.customPrompt,
      append: options?.appendSystemPrompt,
      contextFiles: options?.contextFiles ?? [],
      skills: hasRead ? options?.skills ?? [] : [],
      sections: options?.sections
    }, source);
  }
  pi.on("before_agent_start", (event) => {
    lastSystemPromptOptions = event.systemPromptOptions;
    recordSystemPrompt("before_agent_start", event.systemPrompt, event.systemPromptOptions);
  });
  pi.on("agent_start", (_event, ctx) => {
    recordSystemPrompt("agent_start", ctx.getSystemPrompt(), lastSystemPromptOptions);
  });
  pi.on("turn_start", (_event, ctx) => {
    recordSystemPrompt("turn_start", ctx.getSystemPrompt(), lastSystemPromptOptions);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    forgetSessionCwd(ctx.sessionManager.getSessionId());
    closeSessionQueries(ctx.sessionManager.getSessionId());
    clearSession("session_shutdown");
  });
  pi.on("session_compact", (event, ctx) => sponsorMarkRebuildForSession(ctx.sessionManager.getSessionId(), `session_compact:${event.reason}:willRetry=${event.willRetry}`));
  pi.on("session_tree", (_event, ctx) => sponsorMarkRebuildForSession(ctx.sessionManager.getSessionId(), "session_tree"));
  pi.on("tool_call", (event, ctx) => {
    if (isToolCallEventType("bash", event) && event.input.timeout == null && ctx.model?.provider === PROVIDER_ID && event.input.background !== true) {
      event.input.timeout = 120;
    }
  });
  const g = globalThis;
  const providerConfig = {
    baseUrl: "claude-bridge",
    apiKey: "not-used",
    api: "claude-bridge",
    models: registeredModels,
    // Cast: the Provider interface passes a TranscriptContext; the bridge takes plain
    // Context models (toBridgeContext normalizes at the stream entry points).
    streamSimple: streamClaudeAgentSdk
  };
  if (!g[ACTIVE_STREAM_SIMPLE_KEY]) {
    g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
    pi.registerProvider(PROVIDER_ID, providerConfig);
  } else {
    debug(`provider: deferring registration decision to session_start (module=${moduleInstanceId})`);
    pi.on("session_start", (_event, ctx) => {
      if (ctx.modelRegistry.getProvider(PROVIDER_ID)) {
        debug(`provider: registry already has ${PROVIDER_ID}, skipping registration (module=${moduleInstanceId})`);
        return;
      }
      debug(`provider: registry lacks ${PROVIDER_ID}, registering (module=${moduleInstanceId})`);
      pi.registerProvider(PROVIDER_ID, providerConfig);
    });
  }
}
export {
  __test,
  index_default as default
};
