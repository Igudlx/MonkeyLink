import { rtdbConsume, rtdbDelete, rtdbGet, rtdbPatch, rtdbPost, rtdbPut } from "./rtdb";

export interface Project {
  id: string;
  name: string;
  apiKey: string;
  createdAt: number;
}

export interface EventPayload {
  name: string;
  time: string;
}

export interface PendingItems {
  event: EventPayload | null;
  text: string | null;
}

export interface LiveItem {
  id: string;
  kind: "event" | "text";
  name: string;
  time: string;
  message: string;
}

const MAX_PENDING_AGE_MS = 15_000;
const MAX_LIVE_ITEM_AGE_MS = 30_000;
const MAX_FEED_ITEMS = 40;
const LATEST_CACHE_MS = 200;
const API_KEY_CACHE_MS = 15_000;
const apiKeyCache = new Map<string, { key: string; expiresAt: number }>();
const latestCache = new Map<string, { promise: Promise<string | null>; at: number }>();

function toProject(id: string, value: unknown): Project | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.apiKey !== "string") return null;
  return {
    id,
    name: String(record.name ?? "Untitled"),
    apiKey: record.apiKey,
    createdAt: Number(record.createdAt ?? 0),
  };
}

export async function createProject(
  uid: string,
  id: string,
  name: string,
  apiKey: string
): Promise<Project> {
  const createdAt = Date.now();
  await rtdbPut(`projects/${id}`, { ownerUid: uid, name, apiKey, createdAt });
  await rtdbPut(`userProjects/${uid}/${id}`, true);
  return { id, name, apiKey, createdAt };
}

export async function getProjectApiKey(id: string): Promise<string | null> {
  const cached = apiKeyCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.key;

  const value = await rtdbGet(`projects/${id}/apiKey`);
  if (typeof value !== "string") {
    apiKeyCache.delete(id);
    return null;
  }
  apiKeyCache.set(id, { key: value, expiresAt: Date.now() + API_KEY_CACHE_MS });
  return value;
}

export async function listProjects(uid: string): Promise<Project[]> {
  const index = (await rtdbGet(`userProjects/${uid}`, "shallow=true")) as Record<string, unknown> | null;
  const ids = Object.keys(index ?? {});
  const values = await Promise.all(ids.map((id) => rtdbGet(`projects/${id}`)));
  const projects: Project[] = [];
  values.forEach((value, i) => {
    const project = toProject(ids[i], value);
    if (project) projects.push(project);
  });
  return projects.sort((a, b) => a.createdAt - b.createdAt);
}

export async function deleteProject(uid: string, id: string): Promise<boolean> {
  const owner = await rtdbGet(`projects/${id}/ownerUid`);
  if (owner !== uid) return false;
  await rtdbDelete(`userProjects/${uid}/${id}`);
  await rtdbDelete(`projects/${id}`);
  apiKeyCache.delete(id);
  return true;
}

export async function deleteAllUserData(uid: string): Promise<void> {
  const index = (await rtdbGet(`userProjects/${uid}`, "shallow=true")) as Record<string, unknown> | null;
  const ids = Object.keys(index ?? {});
  await Promise.all(ids.map((id) => rtdbDelete(`projects/${id}`)));
  ids.forEach((id) => apiKeyCache.delete(id));
  await rtdbDelete(`userProjects/${uid}`);
}

function isFresh(record: Record<string, unknown>): boolean {
  const createdAt = Number(record.createdAt);
  return Number.isFinite(createdAt) && Date.now() - createdAt <= MAX_PENDING_AGE_MS;
}

async function pruneFeed(projectId: string): Promise<void> {
  const index = (await rtdbGet(`projects/${projectId}/feed`, "shallow=true")) as Record<string, unknown> | null;
  const keys = Object.keys(index ?? {}).sort();
  if (keys.length <= MAX_FEED_ITEMS + 20) return;

  const updates: Record<string, null> = {};
  keys.slice(0, keys.length - MAX_FEED_ITEMS).forEach((key) => {
    updates[key] = null;
  });
  await rtdbPatch(`projects/${projectId}/feed`, updates);
}

async function pushFeed(
  projectId: string,
  item: { kind: "event" | "text"; name: string; time: string; message: string }
): Promise<void> {
  await rtdbPost(`projects/${projectId}/feed`, { ...item, createdAt: Date.now() });
  latestCache.delete(projectId);
  try {
    await pruneFeed(projectId);
  } catch {}
}

export async function setEvent(projectId: string, payload: EventPayload): Promise<void> {
  await pushFeed(projectId, { kind: "event", name: payload.name, time: payload.time, message: "" });
  try {
    await rtdbPut(`projects/${projectId}/pending/event`, {
      name: payload.name,
      time: payload.time,
      createdAt: Date.now(),
    });
  } catch {}
}

export async function setText(projectId: string, message: string): Promise<void> {
  await pushFeed(projectId, { kind: "text", name: "", time: "", message });
  try {
    await rtdbPut(`projects/${projectId}/pending/text`, { message, createdAt: Date.now() });
  } catch {}
}

export function latestFeedKey(projectId: string): Promise<string | null> {
  const cached = latestCache.get(projectId);
  if (cached && Date.now() - cached.at < LATEST_CACHE_MS) return cached.promise;

  const promise = rtdbGet(
    `projects/${projectId}/feed`,
    "orderBy=%22%24key%22&limitToLast=1"
  ).then((value) => {
    if (!value || typeof value !== "object") return null;
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return keys.length > 0 ? keys[keys.length - 1] : null;
  });

  latestCache.set(projectId, { promise, at: Date.now() });
  promise.catch(() => {
    latestCache.delete(projectId);
  });
  return promise;
}

export async function readFeedAfter(
  projectId: string,
  cursor: string
): Promise<{ items: LiveItem[]; cursor: string }> {
  const value = await rtdbGet(
    `projects/${projectId}/feed`,
    `orderBy=%22%24key%22&startAt=${encodeURIComponent(JSON.stringify(cursor))}`
  );
  if (!value || typeof value !== "object") return { items: [], cursor };

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key > cursor)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const now = Date.now();
  const items: LiveItem[] = [];
  let next = cursor;

  for (const [key, raw] of entries) {
    next = key;
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const createdAt = Number(record.createdAt);
    if (!Number.isFinite(createdAt) || now - createdAt > MAX_LIVE_ITEM_AGE_MS) continue;
    if (record.kind !== "event" && record.kind !== "text") continue;
    items.push({
      id: key,
      kind: record.kind,
      name: String(record.name ?? ""),
      time: String(record.time ?? ""),
      message: String(record.message ?? ""),
    });
  }

  return { items, cursor: next };
}

function readEvent(value: unknown): EventPayload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!isFresh(record)) return null;
  if (record.name === undefined || record.time === undefined) return null;
  return { name: String(record.name), time: String(record.time) };
}

function readText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!isFresh(record)) return null;
  const message = record.message;
  return typeof message === "string" && message.length > 0 ? message : null;
}

export async function consumePending(projectId: string): Promise<PendingItems> {
  const value = await rtdbConsume(`projects/${projectId}/pending`);
  if (!value || typeof value !== "object") return { event: null, text: null };
  const record = value as Record<string, unknown>;
  return { event: readEvent(record.event), text: readText(record.text) };
}

export async function consumeEvent(projectId: string): Promise<EventPayload | null> {
  return readEvent(await rtdbConsume(`projects/${projectId}/pending/event`));
}

export async function consumeText(projectId: string): Promise<string | null> {
  return readText(await rtdbConsume(`projects/${projectId}/pending/text`));
}

export async function clearAll(projectId: string): Promise<void> {
  await rtdbDelete(`projects/${projectId}/pending`);
  await rtdbDelete(`projects/${projectId}/feed`);
  latestCache.delete(projectId);
}
