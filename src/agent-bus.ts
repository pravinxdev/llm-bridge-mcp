import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { loadBridgeConfig } from "./config.js";
import { redactSecrets } from "./security.js";

export type AgentRole = "primary" | "subordinate" | "peer";
export type AgentStatus = "online" | "offline";
export type AgentMessageKind = "task" | "result" | "question" | "answer" | "status" | "broadcast";
export type AgentMessagePriority = "low" | "normal" | "high";

export interface AgentRecord {
  agentId: string;
  displayName: string;
  provider: string;
  role: AgentRole;
  capabilities: string[];
  status: AgentStatus;
  registeredAt: string;
  lastSeenAt: string;
}

export interface AgentMessage {
  messageId: string;
  fromAgentId: string;
  toAgentId: string;
  kind: AgentMessageKind;
  priority: AgentMessagePriority;
  subject: string;
  content: string;
  correlationId?: string;
  replyToMessageId?: string;
  createdAt: string;
  deliveredAt?: string;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
}

const AGENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_MESSAGE_CONTENT = 50_000;

function safeAgentId(agentId: string): string {
  const normalized = agentId.trim();
  if (!AGENT_ID_PATTERN.test(normalized)) {
    throw new Error("agentId must be 1-64 characters and contain only letters, numbers, '.', '_' or '-'.");
  }
  return normalized;
}

function safeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function agentPath(agentId: string): string {
  return path.join(loadBridgeConfig().agentsDir, `${safeFilePart(agentId)}.json`);
}

function messagePath(messageId: string): string {
  return path.join(loadBridgeConfig().messagesDir, `${safeFilePart(messageId)}.json`);
}

function readJson<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function requireAgent(agentId: string): AgentRecord {
  const agent = readJson<AgentRecord>(agentPath(agentId));
  if (!agent) throw new Error(`Agent is not registered: ${agentId}`);
  return agent;
}

export function registerAgent(input: {
  agentId: string;
  displayName: string;
  provider: string;
  role: AgentRole;
  capabilities?: string[];
}): AgentRecord {
  const agentId = safeAgentId(input.agentId);
  const now = new Date().toISOString();
  const existing = readJson<AgentRecord>(agentPath(agentId));
  const record: AgentRecord = {
    agentId,
    displayName: input.displayName.trim().slice(0, 120),
    provider: input.provider.trim().slice(0, 80),
    role: input.role,
    capabilities: [...new Set((input.capabilities ?? []).map((c) => c.trim()).filter(Boolean))].slice(0, 50),
    status: "online",
    registeredAt: existing?.registeredAt ?? now,
    lastSeenAt: now,
  };
  if (!record.displayName || !record.provider) throw new Error("displayName and provider are required.");
  writeJsonAtomic(agentPath(agentId), record);
  return record;
}

export function touchAgent(agentId: string): AgentRecord {
  const agent = requireAgent(agentId);
  agent.status = "online";
  agent.lastSeenAt = new Date().toISOString();
  writeJsonAtomic(agentPath(agentId), agent);
  return agent;
}

export function listAgents(): AgentRecord[] {
  const dir = loadBridgeConfig().agentsDir;
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson<AgentRecord>(path.join(dir, name)))
    .filter((agent): agent is AgentRecord => Boolean(agent?.agentId))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

export function sendAgentMessage(input: Omit<AgentMessage, "messageId" | "createdAt" | "deliveredAt" | "acknowledgedAt" | "acknowledgedBy">): AgentMessage {
  requireAgent(input.fromAgentId);
  if (input.toAgentId !== "*") requireAgent(input.toAgentId);
  const content = redactSecrets(input.content.trim());
  if (!content || content.length > MAX_MESSAGE_CONTENT) {
    throw new Error(`content must contain 1-${MAX_MESSAGE_CONTENT} characters.`);
  }
  const message: AgentMessage = {
    ...input,
    messageId: `msg-${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${crypto.randomBytes(4).toString("hex")}`,
    subject: redactSecrets(input.subject.trim()).slice(0, 240),
    content,
    createdAt: new Date().toISOString(),
  };
  if (!message.subject) throw new Error("subject is required.");
  writeJsonAtomic(messagePath(message.messageId), message);
  return message;
}

export function receiveAgentMessages(agentId: string, limit = 50): AgentMessage[] {
  touchAgent(agentId);
  const dir = loadBridgeConfig().messagesDir;
  const messages = fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson<AgentMessage>(path.join(dir, name)))
    .filter((message): message is AgentMessage => Boolean(message?.messageId))
    .filter((message) =>
      (message.toAgentId === agentId || message.toAgentId === "*") && !message.acknowledgedAt
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, Math.max(1, Math.min(100, limit)));
  const now = new Date().toISOString();
  for (const message of messages) {
    if (!message.deliveredAt) {
      message.deliveredAt = now;
      writeJsonAtomic(messagePath(message.messageId), message);
    }
  }
  return messages;
}

export function listAgentMessages(limit = 200): AgentMessage[] {
  const dir = loadBridgeConfig().messagesDir;
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJson<AgentMessage>(path.join(dir, name)))
    .filter((message): message is AgentMessage => Boolean(message?.messageId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, Math.max(1, Math.min(500, limit)))
    .map((message) => ({
      ...message,
      subject: redactSecrets(message.subject),
      content: redactSecrets(message.content).slice(0, 5000),
    }));
}

export function acknowledgeAgentMessage(agentId: string, messageId: string): AgentMessage {
  touchAgent(agentId);
  const filePath = messagePath(messageId);
  const message = readJson<AgentMessage>(filePath);
  if (!message) throw new Error(`Message not found: ${messageId}`);
  if (message.toAgentId !== agentId && message.toAgentId !== "*") {
    throw new Error("Only the message recipient can acknowledge this message.");
  }
  message.acknowledgedAt = new Date().toISOString();
  message.acknowledgedBy = agentId;
  writeJsonAtomic(filePath, message);
  return message;
}
