// Posting assistant: accounts, the places each one posts to, today's content and the post
// schedule. Kept on this machine (one staff member, one machine). Each post runs in an app
// window per account (src-tauri/src/post_assistant.rs): scheduled posts in a hidden window that
// fills in the caption and video, presses Post and closes; previews in a visible one.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { API_BASE_URL } from "../api";

export type Platform = "facebook" | "tiktok" | "youtube" | "zalo";

export type Account = {
  id: string;
  name: string;
  platform: Platform;
  /** when the sign-in window reported the account signed in (ms) */
  connectedAt?: number;
};
export type Target = { id: string; accountId: string; name: string; url: string };
export type TaskStatus = "pending" | "open" | "filled" | "scheduled" | "done" | "skipped" | "error";
/** studio: handed to TikTok / YouTube Studio's own scheduler; app: VietDub posts at the time */
export type TaskMode = "app" | "studio";
export type Task = {
  id: string;
  targetId: string;
  status: TaskStatus;
  /** when to post (ms) */
  scheduledAt: number;
  mode?: TaskMode;
  /** what to post, fixed when scheduled */
  caption: string;
  videoPath: string;
  detail?: string;
  /** last status change (ms) */
  at?: number;
};

export type PostState = {
  accounts: Account[];
  targets: Target[];
  caption: string;
  videoPath: string;
  /** targetId -> its own wording of the caption (AI rewrite, editable) */
  variants: Record<string, string>;
  selected: string[];
  tasks: Task[];
};

export const PLATFORM_META: Record<Platform, { label: string; auto: boolean; studio: string }> = {
  facebook: { label: "Facebook", auto: true, studio: "" },
  tiktok: { label: "TikTok", auto: true, studio: "https://www.tiktok.com/tiktokstudio/content" },
  youtube: { label: "YouTube", auto: true, studio: "https://studio.youtube.com/" },
  zalo: { label: "Zalo", auto: false, studio: "" },
};

/** Platforms that need a video to post. */
export const NEEDS_VIDEO: Platform[] = ["tiktok", "youtube"];

const KEY = "vd.postAssistant.v2";
const OLD_KEY = "vd.postAssistant.v1";

export const emptyState = (): PostState => ({
  accounts: [],
  targets: [],
  caption: "",
  videoPath: "",
  variants: {},
  selected: [],
  tasks: [],
});

function readStored(): PostState {
  try {
    const raw = localStorage.getItem(KEY) ?? localStorage.getItem(OLD_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PostState>;
      // v1 queue items had no schedule: drop them, keep accounts / places / content.
      const tasks = (parsed.tasks ?? []).filter((t) => typeof (t as Task).scheduledAt === "number");
      return { ...emptyState(), ...parsed, tasks };
    }
  } catch {
    /* fresh start */
  }
  return emptyState();
}

// ---- store (shared by the screen and the background scheduler) ----------------------------------

let current: PostState = readStored();
const subscribers = new Set<(state: PostState) => void>();

export const getPostState = () => current;

export function updatePostState(change: (state: PostState) => PostState) {
  current = change(current);
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* storage full or blocked */
  }
  subscribers.forEach((listener) => listener(current));
}

export function subscribePostState(listener: (state: PostState) => void) {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function patchTask(taskId: string, patch: Partial<Task>) {
  updatePostState((s) => ({
    ...s,
    tasks: s.tasks.map((t) => (t.id === taskId ? { ...t, detail: undefined, ...patch, at: Date.now() } : t)),
  }));
}

export const setTaskStatus = (taskId: string, status: TaskStatus, detail?: string) => patchTask(taskId, { status, detail });

export const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

/** "name | url" or just a url per line -> targets for the account. */
export function parseTargetLines(text: string, accountId: string): Target[] {
  const out: Target[] = [];
  for (const line of text.split(/\n+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [first, second] = trimmed.split("|").map((part) => part.trim());
    const url = second ?? first;
    if (!/^https:\/\//i.test(url)) continue;
    let name = second ? first : "";
    if (!name) {
      try {
        const parsed = new URL(url);
        name = parsed.pathname.replace(/\/+$/, "").split("/").pop() || parsed.hostname;
      } catch {
        continue;
      }
    }
    out.push({ id: newId(), accountId, name, url });
  }
  return out;
}

// ---- schedule ---------------------------------------------------------------------------------

/**
 * Spread each account's posts over [start, end): one slot per post, a random moment inside the
 * slot, places in random order. Different accounts are planned independently.
 */
export function planTimes(targets: Target[], start: number, end: number, random: () => number = Math.random): Map<string, number> {
  const out = new Map<string, number>();
  const byAccount = new Map<string, Target[]>();
  targets.forEach((t) => byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t]));
  for (const list of byAccount.values()) {
    const order = [...list];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const slot = Math.max(60_000, (end - start) / order.length);
    order.forEach((target, index) => out.set(target.id, Math.round(start + slot * index + random() * slot * 0.7)));
  }
  return out;
}

// ---- windows ----------------------------------------------------------------------------------

export type OpenArgs = {
  account: Account;
  target?: Target;
  caption?: string;
  videoPath?: string;
  taskId?: string;
  /** press Post too, in a hidden window (scheduled posting) */
  auto?: boolean;
  /** with auto, TikTok / YouTube: schedule in the Studio for this time instead of posting now */
  scheduleAt?: number;
  /** open the page only, with this note in the panel */
  note?: string;
};

export const openPostWindow = ({ account, target, caption, videoPath, taskId, auto, scheduleAt, note }: OpenArgs) =>
  invoke<void>("post_open", {
    task: {
      profileId: account.id,
      profileName: account.name,
      platform: account.platform,
      url: target?.url || null,
      caption: caption ?? null,
      videoPath: videoPath || null,
      taskId: taskId ?? null,
      targetName: target?.name ?? null,
      auto: Boolean(auto),
      hidden: Boolean(auto),
      scheduleAt: scheduleAt ?? null,
      note: note ?? null,
    },
  });

export const closePostWindow = (accountId: string, probe = false) => invoke<void>("post_close", { profileId: accountId, probe });

export type PostEvent = { profileId: string; taskId: string; kind: string; detail: string };

export const onPostEvent = (handler: (event: PostEvent) => void) =>
  listen<PostEvent>("post-assistant", (event) => handler(event.payload));

// ---- connection check ---------------------------------------------------------------------------

const PROBE_TIMEOUT_MS = 75 * 1000; // a hidden page can take a while to load; it answers 25 s after loading at most
const lastChecked = new Map<string, number>();

/** Is the account signed in? Opens its page in a hidden window of its own and waits for the answer. */
export async function checkAccount(account: Account): Promise<"connected" | "signed-out" | "unknown"> {
  lastChecked.set(account.id, Date.now());
  let settle: (result: "connected" | "signed-out" | "unknown") => void = () => undefined;
  const answer = new Promise<"connected" | "signed-out" | "unknown">((resolve) => (settle = resolve));
  const stop = await onPostEvent((event) => {
    if (event.profileId !== account.id || event.detail !== "probe") return;
    if (event.kind === "logged-in") settle("connected");
    else if (event.kind === "signed-out") settle("signed-out");
    else if (event.kind === "probe-unknown") settle("unknown");
  });
  const timer = window.setTimeout(() => settle("unknown"), PROBE_TIMEOUT_MS);
  try {
    await invoke<void>("post_open", {
      task: { profileId: account.id, profileName: account.name, platform: account.platform, probe: true },
    });
    const result = await answer;
    if (result !== "unknown") {
      updatePostState((s) => ({
        ...s,
        accounts: s.accounts.map((a) =>
          a.id === account.id ? { ...a, connectedAt: result === "connected" ? a.connectedAt ?? Date.now() : undefined } : a,
        ),
      }));
    }
    return result;
  } catch {
    return "unknown";
  } finally {
    window.clearTimeout(timer);
    stop();
    void closePostWindow(account.id, true).catch(() => undefined);
  }
}

/** When this account was last checked (ms), this session. */
export const lastCheckedAt = (accountId: string) => lastChecked.get(accountId) ?? 0;

// ---- background scheduler ----------------------------------------------------------------------

const TASK_TIMEOUT_MS = 20 * 60 * 1000;
/** at least this long between two posts (any account) */
const MIN_GAP_MS = 90 * 1000;
const TICK_MS = 15 * 1000;
/** hand a post to the Studio's scheduler only this far ahead (TikTok wants 15 min; uploading takes a while) */
const STUDIO_LEAD_MS = 25 * 60 * 1000;

const isDesktopShell = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Post the scheduled items whose time has come, one at a time, while the app is open. */
export function startPostScheduler(): () => void {
  if (!isDesktopShell()) return () => undefined;

  // Posts cut off by the app closing: we cannot tell whether they went out.
  if (current.tasks.some((t) => t.status === "open" || t.status === "filled")) {
    updatePostState((s) => ({
      ...s,
      tasks: s.tasks.map((t) =>
        t.status === "open" || t.status === "filled"
          ? { ...t, status: "error", detail: "Bị gián đoạn khi đang đăng — kiểm tra lại trên trang.", at: Date.now() }
          : t,
      ),
    }));
  }

  let active: { taskId: string; accountId: string; startedAt: number } | null = null;
  let lastEndedAt = 0;
  let stopped = false;

  const finish = (taskId: string, status: TaskStatus, detail?: string, patch: Partial<Task> = {}) => {
    patchTask(taskId, { status, detail, ...patch });
    if (active?.taskId === taskId) {
      active = null;
      lastEndedAt = Date.now();
    }
  };

  const unlistenPromise = onPostEvent((event) => {
    if (event.detail === "probe") return; // connection checks update the account themselves
    if (event.kind === "logged-in") {
      updatePostState((s) => ({
        ...s,
        accounts: s.accounts.map((a) => (a.id === event.profileId ? { ...a, connectedAt: Date.now() } : a)),
      }));
      return;
    }
    if (!active || event.taskId !== active.taskId) return;
    if (event.kind === "filled") setTaskStatus(event.taskId, "filled");
    else if (event.kind === "done") {
      const scheduled = /^scheduled:(\d+)/.exec(event.detail);
      if (scheduled) finish(event.taskId, "scheduled", undefined, { scheduledAt: Number(scheduled[1]) });
      else finish(event.taskId, "done");
    } else if (event.kind === "error") {
      if (event.detail.startsWith("studio-schedule")) {
        // The Studio would not take the time: VietDub posts it on time itself instead.
        const why = event.detail.replace(/^studio-schedule:\s*/, "");
        finish(event.taskId, "pending", `Studio không hẹn được giờ (${why}) — VietDub sẽ tự đăng đúng giờ.`, { mode: "app" });
      } else if (event.detail.startsWith("need-login")) {
        updatePostState((s) => ({
          ...s,
          accounts: s.accounts.map((a) => (a.id === event.profileId ? { ...a, connectedAt: undefined } : a)),
        }));
        finish(event.taskId, "error", "Tài khoản cần kết nối lại.");
      } else finish(event.taskId, "error", event.detail);
    }
  });

  const tick = async () => {
    if (stopped) return;
    const now = Date.now();
    if (active) {
      if (now - active.startedAt > TASK_TIMEOUT_MS) {
        const { taskId, accountId } = active;
        finish(taskId, "error", "Quá thời gian — kiểm tra lại trên trang.");
        void closePostWindow(accountId).catch(() => undefined);
      }
      return;
    }
    if (now - lastEndedAt < MIN_GAP_MS) return;
    // Studio posts are handed over as soon as possible; the platform posts them on time.
    const due = current.tasks
      .filter((t) => t.status === "pending" && (t.mode === "studio" || t.scheduledAt <= now))
      .sort((a, b) => a.scheduledAt - b.scheduledAt)[0];
    if (!due) return;
    const target = current.targets.find((t) => t.id === due.targetId);
    const account = target && current.accounts.find((a) => a.id === target.accountId);
    if (!target || !account) return finish(due.id, "error", "Nơi đăng hoặc tài khoản đã bị xoá.");
    if (!PLATFORM_META[account.platform].auto) return finish(due.id, "error", `${PLATFORM_META[account.platform].label} chưa đăng tự động được.`);

    let scheduleAt: number | undefined;
    if (due.mode === "studio") {
      if (due.scheduledAt - now >= STUDIO_LEAD_MS) scheduleAt = due.scheduledAt;
      else if (due.scheduledAt > now) {
        // Too close for the Studio: post it ourselves when the time comes.
        patchTask(due.id, { mode: "app" });
        return;
      }
    }

    active = { taskId: due.id, accountId: account.id, startedAt: now };
    setTaskStatus(due.id, "open");
    try {
      await openPostWindow({ account, target, caption: due.caption, videoPath: due.videoPath, taskId: due.id, auto: true, scheduleAt });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("busy")) {
        // The account's window is open (someone is signing in): try again shortly.
        setTaskStatus(due.id, "pending");
        active = null;
        lastEndedAt = Date.now();
      } else finish(due.id, "error", message);
    }
  };

  const first = window.setTimeout(() => void tick(), 5_000);
  const timer = window.setInterval(() => void tick(), TICK_MS);
  return () => {
    stopped = true;
    window.clearTimeout(first);
    window.clearInterval(timer);
    void unlistenPromise.then((stop) => stop());
  };
}

export async function rewriteCaption(caption: string, targets: string[]): Promise<string[]> {
  const response = await fetch(`${API_BASE_URL}/api/post-assistant/variants`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ caption, targets }),
  });
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      if (typeof body?.detail === "string") detail = body.detail;
    } catch {
      /* keep status */
    }
    throw new Error(detail);
  }
  return ((await response.json()) as { variants: string[] }).variants;
}
