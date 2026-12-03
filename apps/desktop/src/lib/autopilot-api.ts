// Autopilot: Douyin creators (or world news found by search) whose stand-out posts are dubbed
// and planned on a Facebook Page (apps/api/app/autopilot_api.py). The creator / search pages are
// read by the desktop shell (src-tauri/src/douyin_reader.rs) because Douyin's API needs signed
// requests.
import { invoke } from "@tauri-apps/api/core";

import { API_BASE_URL } from "../api";

const BASE = "/api/autopilot";

export type ReadStatus = "" | "ok" | "verify" | "missing" | "empty" | "error";
export type SourceKind = "creator" | "world_news";
export type PickState = "dubbing" | "ready" | "review" | "scheduled" | "published" | "failed" | "skipped";

export type AutopilotSource = {
  id: string;
  name: string;
  platform: "douyin";
  kind: SourceKind;
  /** world_news: Douyin search queries */
  keywords: string[];
  url: string;
  creator_id: string;
  followers: number | null;
  enabled: boolean;
  preset_id: string | null;
  channel_id: string | null;
  channel_name: string | null;
  channel_problem: string | null;
  min_ratio: number;
  max_per_day: number;
  max_age_days: number;
  min_duration: number;
  max_duration: number;
  auto_publish: boolean;
  check_every_hours: number;
  last_status: ReadStatus;
  last_error: string;
  last_checked_at: string | null;
  last_found: number | null;
  next_check_at: string | null;
  picks_today: number;
  counts: Partial<Record<PickState, number>>;
};

export type SourceSettings = Partial<
  Pick<
    AutopilotSource,
    | "name"
    | "enabled"
    | "preset_id"
    | "channel_id"
    | "min_ratio"
    | "max_per_day"
    | "max_age_days"
    | "min_duration"
    | "max_duration"
    | "auto_publish"
    | "check_every_hours"
    | "keywords"
  >
> & { tz_offset_minutes?: number };

export type AutopilotPick = {
  id: string;
  source_id: string;
  external_id: string;
  url: string;
  title: string;
  thumbnail_url: string;
  ratio: number | null;
  score: number | null;
  /** world_news: the story in a few English words */
  topic: string;
  state: PickState;
  error: string;
  media_job_id: string | null;
  job_status: string | null;
  job_progress: number | null;
  post_id: string | null;
  post_title: string | null;
  scheduled_at: string | null;
  publish_state: string | null;
  published_url: string | null;
  created_at: string | null;
};

export type IngestResult = {
  status: ReadStatus;
  picked: AutopilotPick[];
  summary: {
    read?: number;
    median?: number;
    candidates?: number;
    budget?: number;
    too_old?: number;
    below?: number;
    length?: number;
    done?: number;
    /** world_news: left out as not world news / as a story already dubbed */
    domestic?: number;
    repeat?: number;
    error?: string;
  };
  source: AutopilotSource;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${BASE}${path}`, {
    cache: "no-store",
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      if (typeof body?.detail === "string") detail = body.detail;
      else if (Array.isArray(body?.detail)) detail = body.detail.map((d: { msg?: string }) => d?.msg ?? "").join("; ");
    } catch {
      /* keep status text */
    }
    throw new Error(detail);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

const tzOffset = () => -new Date().getTimezoneOffset();

export const listSources = () => request<AutopilotSource[]>("/sources");
export const createSource = (url: string, settings: SourceSettings) =>
  request<AutopilotSource>("/sources", {
    method: "POST",
    body: JSON.stringify({ url, ...settings, tz_offset_minutes: tzOffset() }),
  });
export const createWorldNewsSource = (settings: SourceSettings) =>
  request<AutopilotSource>("/sources", {
    method: "POST",
    body: JSON.stringify({ kind: "world_news", ...settings, tz_offset_minutes: tzOffset() }),
  });
export const updateSource = (id: string, settings: SourceSettings) =>
  request<AutopilotSource>(`/sources/${id}`, { method: "PATCH", body: JSON.stringify(settings) });
export const deleteSource = (id: string) => request<void>(`/sources/${id}`, { method: "DELETE" });
export const listPicks = (sourceId?: string) =>
  request<AutopilotPick[]>(`/picks${sourceId ? `?source_id=${encodeURIComponent(sourceId)}` : ""}`);
export const approvePick = (id: string) => request<AutopilotPick>(`/picks/${id}/approve`, { method: "POST" });
export const skipPick = (id: string) => request<AutopilotPick>(`/picks/${id}/skip`, { method: "POST" });

// --- Reading creator pages (desktop shell) ----------------------------------------------

export const isDesktopShell = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Show the Douyin window so the user can log in or pass the captcha (cookies are kept):
 * on a creator page (`url`) or a search page (`query`). */
export const openDouyinWindow = (url?: string, query?: string) =>
  invoke<void>("douyin_open_window", { url: url || null, query: query || null });

type ReadTarget = { id: string; url: string; kind?: SourceKind; keywords?: string[] };
type ReadBody = { status?: string; error?: string; items?: unknown[]; [key: string]: unknown };

async function readOne(command: string, args: Record<string, unknown>): Promise<ReadBody> {
  try {
    return JSON.parse(await invoke<string>(command, args)) as ReadBody;
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error), items: [] };
  }
}

/** World news: one search page per query, merged (any query read = ok; else the first problem). */
async function readSearches(keywords: string[]): Promise<ReadBody> {
  const items: unknown[] = [];
  const problems: ReadBody[] = [];
  for (const query of keywords) {
    const body = await readOne("douyin_read_search", { query, maxItems: 30 });
    if (body.status === "ok") items.push(...(body.items ?? []));
    else problems.push(body);
    if (body.status === "verify") break; // the next queries would hit the same captcha
  }
  if (items.length) return { status: "ok", items };
  const order = ["verify", "error", "missing", "empty"];
  problems.sort((a, b) => order.indexOf(String(a.status)) - order.indexOf(String(b.status)));
  return problems[0] ?? { status: "empty", items: [] };
}

type ReaderState = { busy: boolean; sourceId: string | null; lastRunAt: number | null };
let state: ReaderState = { busy: false, sourceId: null, lastRunAt: null };
const listeners = new Set<(state: ReaderState) => void>();
const resultListeners = new Set<(result: IngestResult) => void>();

function setState(next: Partial<ReaderState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener(state));
}

export function subscribeReader(listener: (state: ReaderState) => void, onResult?: (result: IngestResult) => void) {
  listeners.add(listener);
  if (onResult) resultListeners.add(onResult);
  listener(state);
  return () => {
    listeners.delete(listener);
    if (onResult) resultListeners.delete(onResult);
  };
}

/** Read one source (creator page, or the news searches) and hand it to the backend (one at a time). */
export async function readSource(source: ReadTarget): Promise<IngestResult | null> {
  if (!isDesktopShell() || state.busy) return null;
  setState({ busy: true, sourceId: source.id });
  try {
    const body =
      source.kind === "world_news"
        ? await readSearches(source.keywords ?? [])
        : await readOne("douyin_read_creator", { url: source.url, maxItems: 40 });
    const result = await request<IngestResult>(`/sources/${source.id}/ingest`, {
      method: "POST",
      body: JSON.stringify({ ...body, tz_offset_minutes: tzOffset() }),
    });
    resultListeners.forEach((listener) => listener(result));
    return result;
  } finally {
    setState({ busy: false, sourceId: null, lastRunAt: Date.now() });
  }
}

/** Every minute while the app is open: read the creators whose turn has come. */
export function startAutopilotRunner(): () => void {
  if (!isDesktopShell()) return () => undefined;
  let stopped = false;
  const tick = async () => {
    if (stopped || state.busy) return;
    try {
      const due = await request<ReadTarget[]>("/due");
      for (const source of due) {
        if (stopped) break;
        await readSource(source);
      }
    } catch {
      /* backend not up yet: next tick */
    }
  };
  const first = window.setTimeout(() => void tick(), 20_000);
  const timer = window.setInterval(() => void tick(), 60_000);
  return () => {
    stopped = true;
    window.clearTimeout(first);
    window.clearInterval(timer);
  };
}
