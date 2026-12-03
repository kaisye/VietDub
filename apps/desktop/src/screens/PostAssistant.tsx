import clsx from "clsx";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Ban,
  CalendarClock,
  Eye,
  FileVideo,
  FolderOpen,
  Loader2,
  LogIn,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Page, PageHeader } from "../components/layout/PageHeader";
import { Badge, Button, Card, Checkbox, EmptyState, Field, InlineNotice, Select, TextArea, TextField } from "../components/ui";
import type { BadgeTone } from "../components/ui";
import { isDesktopShell } from "../lib/autopilot-api";
import {
  NEEDS_VIDEO,
  PLATFORM_META,
  checkAccount,
  lastCheckedAt,
  getPostState,
  newId,
  onPostEvent,
  openPostWindow,
  parseTargetLines,
  planTimes,
  rewriteCaption,
  subscribePostState,
  updatePostState,
  type Account,
  type Platform,
  type PostState,
  type Target,
  type Task,
  type TaskStatus,
} from "../lib/post-assistant";

const VIDEO_EXTENSIONS = ["mp4", "mov", "m4v", "webm", "mkv"];

const PLATFORM_TONE: Record<Platform, BadgeTone> = { facebook: "primary", tiktok: "pink", youtube: "danger", zalo: "info" };

const STATUS_META: Record<TaskStatus, { tone: BadgeTone; label: string }> = {
  pending: { tone: "neutral", label: "Đã lên lịch" },
  open: { tone: "info", label: "Đang đăng" },
  filled: { tone: "info", label: "Đang đăng" },
  scheduled: { tone: "primary", label: "Đã hẹn giờ" },
  done: { tone: "success", label: "Đã đăng" },
  skipped: { tone: "neutral", label: "Đã huỷ" },
  error: { tone: "danger", label: "Lỗi" },
};

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

function dayStart(offset: number) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime();
}

function fmtWhen(ms: number) {
  const time = new Date(ms).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
  if (ms >= dayStart(0) && ms < dayStart(1)) return `${time} hôm nay`;
  if (ms >= dayStart(1) && ms < dayStart(2)) return `${time} ngày mai`;
  return `${time} ${new Date(ms).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" })}`;
}

/** "HH:MM" on the given day (ms). */
function atTime(day: number, hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(day);
  d.setHours(h || 0, m || 0, 0, 0);
  return d.getTime();
}

/** Places an account posts to by default: its own profile (Facebook) or the upload page. */
function defaultTargets(account: Account): Target[] {
  switch (account.platform) {
    case "facebook":
      return [{ id: newId(), accountId: account.id, name: "Trang cá nhân", url: "https://www.facebook.com/me" }];
    case "tiktok":
    case "youtube":
      return [{ id: newId(), accountId: account.id, name: "Tải video lên", url: "" }];
    default:
      return [];
  }
}

const update = updatePostState;

export default function PostAssistantScreen() {
  const [state, setState] = useState<PostState>(getPostState);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rewriting, setRewriting] = useState(false);
  const [day, setDay] = useState<"0" | "1">("0");
  const [from, setFrom] = useState("08:00");
  const [to, setTo] = useState("21:00");
  const [now, setNow] = useState(Date.now());
  const [checking, setChecking] = useState<string | null>(null);

  // Check each account's connection once in a while (in the background, one at a time).
  useEffect(() => {
    if (!isDesktopShell()) return;
    let cancelled = false;
    void (async () => {
      for (const account of getPostState().accounts) {
        if (cancelled) break;
        if (Date.now() - lastCheckedAt(account.id) < 10 * 60 * 1000) continue;
        setChecking(account.id);
        await checkAccount(account);
      }
      if (!cancelled) setChecking(null);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => subscribePostState(setState), []);

  // The scheduler (App) marks the account connected; here we only say so.
  useEffect(() => {
    if (!isDesktopShell()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void onPostEvent((event) => {
      if (event.kind !== "logged-in" || event.detail === "probe") return;
      const account = getPostState().accounts.find((a) => a.id === event.profileId);
      if (account) setNotice(`Đã kết nối ${PLATFORM_META[account.platform].label} “${account.name}”.`);
    }).then((stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const accountOf = (target: Target | undefined) => (target ? state.accounts.find((a) => a.id === target.accountId) : undefined);
  const targetOf = (task: Task) => state.targets.find((t) => t.id === task.targetId);

  // ---- content --------------------------------------------------------------------------------

  const pickVideo = async () => {
    try {
      const chosen = await openDialog({ multiple: false, directory: false, filters: [{ name: "Video", extensions: VIDEO_EXTENSIONS }] });
      if (typeof chosen === "string" && chosen) update((s) => ({ ...s, videoPath: chosen }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const rewrite = async () => {
    setError("");
    const targets = state.targets.filter((t) => state.selected.includes(t.id));
    if (!state.caption.trim() || !targets.length) return setError("Cần nội dung gốc và ít nhất một nơi đăng.");
    setRewriting(true);
    try {
      const names = targets.map((t) => `${PLATFORM_META[accountOf(t)?.platform ?? "facebook"].label}: ${t.name}`);
      const texts = await rewriteCaption(state.caption, names);
      update((s) => {
        const variants = { ...s.variants };
        targets.forEach((t, i) => (variants[t.id] = texts[i] ?? s.caption));
        return { ...s, variants };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRewriting(false);
    }
  };

  // ---- schedule ---------------------------------------------------------------------------------

  const schedule = () => {
    setError("");
    setNotice("");
    const chosen = state.targets.filter((t) => state.selected.includes(t.id));
    if (!chosen.length) return setError("Chọn ít nhất một nơi đăng.");
    const manualOnly = chosen.filter((t) => !PLATFORM_META[accountOf(t)?.platform ?? "zalo"].auto);
    const usable = chosen.filter((t) => PLATFORM_META[accountOf(t)?.platform ?? "zalo"].auto);
    if (!usable.length) return setError("Zalo chưa đăng tự động được — chọn nơi đăng Facebook, TikTok hoặc YouTube.");
    if (usable.some((t) => NEEDS_VIDEO.includes(accountOf(t)!.platform)) && !state.videoPath) {
      return setError("TikTok / YouTube cần video: chọn video trước.");
    }
    if (!state.caption.trim() && !state.videoPath) return setError("Nhập nội dung hoặc chọn video.");

    const base = dayStart(Number(day));
    let start = atTime(base, from);
    const end = atTime(base, to);
    if (end <= start) return setError("Giờ kết thúc phải sau giờ bắt đầu.");
    const earliest = Date.now() + 60_000;
    if (end <= earliest) return setError("Khung giờ này đã qua — chọn ngày mai hoặc giờ muộn hơn.");
    start = Math.max(start, earliest);

    const times = planTimes(usable, start, end);
    const tasks: Task[] = usable.map((t) => ({
      id: newId(),
      targetId: t.id,
      status: "pending",
      scheduledAt: times.get(t.id) ?? start,
      caption: state.variants[t.id]?.trim() || state.caption,
      videoPath: state.videoPath,
      mode: PLATFORM_META[accountOf(t)!.platform].studio ? "studio" : "app",
    }));
    update((s) => ({ ...s, tasks: [...s.tasks, ...tasks] }));
    const studio = tasks.filter((t) => t.mode === "studio").length;
    const parts = [`Đã lên lịch ${tasks.length} bài, từ ${fmtWhen(start)} đến ${fmtWhen(end)}.`];
    if (studio) parts.push(`${studio} bài TikTok/YouTube đang được hẹn giờ thẳng trên nền tảng — xong là đến giờ tự lên, không cần mở máy.`);
    if (manualOnly.length) parts.push(`Bỏ qua ${manualOnly.length} nơi Zalo (chưa đăng tự động được).`);
    setNotice(parts.join(" "));
  };

  const postNow = (task: Task) =>
    update((s) => ({
      ...s,
      tasks: s.tasks.map((t) => (t.id === task.id ? { ...t, scheduledAt: Date.now(), status: "pending", mode: "app", detail: undefined } : t)),
    }));

  const retry = (task: Task) => {
    if (!window.confirm("Đăng lại bài này? Kiểm tra trên trang trước, phòng khi bài đã lên rồi.")) return;
    postNow(task);
  };

  const cancel = async (task: Task) => {
    if (task.status === "scheduled") {
      // Already in the platform's own schedule: it has to be deleted there.
      const target = targetOf(task);
      const account = accountOf(target);
      if (!target || !account) return;
      const label = PLATFORM_META[account.platform].label;
      if (!window.confirm(`Bài này đã hẹn giờ trên ${label}. Mở trang quản lý bài của ${label} để xoá bài hẹn?`)) return;
      try {
        await openPostWindow({
          account,
          target: { ...target, url: PLATFORM_META[account.platform].studio },
          note: `Xoá bài hẹn lúc ${fmtWhen(task.scheduledAt)} trong danh sách bài đã lên lịch, rồi đóng cửa sổ này.`,
        });
      } catch (err) {
        return setError(err instanceof Error ? err.message : String(err));
      }
      update((s) => ({
        ...s,
        tasks: s.tasks.map((t) => (t.id === task.id ? { ...t, status: "skipped", detail: `Đã huỷ — xoá bài hẹn trên ${label}`, at: Date.now() } : t)),
      }));
      return;
    }
    update((s) => ({ ...s, tasks: s.tasks.map((t) => (t.id === task.id ? { ...t, status: "skipped", at: Date.now() } : t)) }));
  };

  const cancelAll = () => {
    if (!window.confirm("Huỷ tất cả bài chưa đăng?")) return;
    update((s) => ({ ...s, tasks: s.tasks.map((t) => (t.status === "pending" ? { ...t, status: "skipped", at: Date.now() } : t)) }));
  };

  /** Keep what is still to come (incl. Studio-scheduled posts whose time has not come yet). */
  const clearFinished = () =>
    update((s) => ({
      ...s,
      tasks: s.tasks.filter(
        (t) => t.status === "pending" || t.status === "open" || t.status === "filled" || (t.status === "scheduled" && t.scheduledAt > Date.now()),
      ),
    }));

  const preview = async (task: Task) => {
    const target = targetOf(task);
    const account = accountOf(target);
    if (!target || !account) return setError("Nơi đăng hoặc tài khoản đã bị xoá.");
    try {
      await openPostWindow({ account, target, caption: task.caption, videoPath: task.videoPath });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const tasks = useMemo(() => [...state.tasks].sort((a, b) => a.scheduledAt - b.scheduledAt), [state.tasks]);
  const counts = useMemo(() => {
    const c: Partial<Record<TaskStatus, number>> = {};
    state.tasks.forEach((t) => (c[t.status] = (c[t.status] ?? 0) + 1));
    return c;
  }, [state.tasks]);
  const busy = Boolean(counts.open || counts.filled);

  if (!isDesktopShell()) {
    return (
      <Page>
        <PageHeader title="Trợ lý đăng bài" icon={<Send size={20} />} />
        <InlineNotice tone="warning">Trợ lý đăng bài chỉ chạy trong ứng dụng VietDub trên máy tính.</InlineNotice>
      </Page>
    );
  }

  const variantCount = state.targets.filter((t) => state.selected.includes(t.id) && state.variants[t.id]).length;
  const selectedAuto = state.targets.filter((t) => state.selected.includes(t.id) && PLATFORM_META[accountOf(t)?.platform ?? "zalo"].auto).length;

  return (
    <Page>
      <PageHeader
        title="Trợ lý đăng bài"
        icon={<Send size={20} />}
        description="Kết nối tài khoản một lần, soạn nội dung, chọn khung giờ — VietDub tự đăng lên từng nhóm, trang và kênh."
      />
      {notice ? (
        <InlineNotice
          tone="success"
          className="mb-4"
          action={<Button size="xs" variant="ghost" onClick={() => setNotice("")} leadingIcon={<X size={14} />} />}
        >
          {notice}
        </InlineNotice>
      ) : null}
      {error ? (
        <InlineNotice tone="danger" className="mb-4" action={<Button size="xs" variant="ghost" onClick={() => setError("")} leadingIcon={<X size={14} />} />}>
          {error}
        </InlineNotice>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <AccountsCard state={state} update={update} onError={setError} checking={checking} />

        <Card title="Nội dung" icon={<FileVideo size={18} />}>
          <div className="grid gap-4">
            <Field label="Video">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" leadingIcon={<FolderOpen size={15} />} onClick={pickVideo}>
                  {state.videoPath ? "Đổi video" : "Chọn video"}
                </Button>
                {state.videoPath ? (
                  <>
                    <span className="min-w-0 truncate text-[13px] text-[var(--text-secondary)]" title={state.videoPath}>
                      {fileName(state.videoPath)}
                    </span>
                    <Button size="xs" variant="ghost" leadingIcon={<X size={14} />} onClick={() => update((s) => ({ ...s, videoPath: "" }))} />
                  </>
                ) : (
                  <span className="text-[13px] text-[var(--text-tertiary)]">Không bắt buộc với Facebook</span>
                )}
              </div>
            </Field>
            <Field label="Nội dung gốc" help="Dòng đầu là tiêu đề YouTube.">
              <TextArea
                rows={6}
                value={state.caption}
                placeholder="Viết nội dung bài đăng…"
                onChange={(e) => update((s) => ({ ...s, caption: e.target.value }))}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" leadingIcon={<Sparkles size={15} />} loading={rewriting} onClick={rewrite}>
                AI viết lại cho từng nơi
              </Button>
              {variantCount ? (
                <>
                  <span className="text-[13px] text-[var(--text-secondary)]">{variantCount} bản khác nhau · sửa ở danh sách nơi đăng</span>
                  <Button size="xs" variant="ghost" onClick={() => update((s) => ({ ...s, variants: {} }))}>
                    Bỏ
                  </Button>
                </>
              ) : (
                <span className="text-[12.5px] text-[var(--text-tertiary)]">Mỗi nơi một cách viết, tránh bị coi là spam.</span>
              )}
            </div>
          </div>
        </Card>
      </div>

      <TargetsCard state={state} update={update} running={busy} />

      <Card
        className="mt-4"
        title="Lịch đăng"
        icon={<CalendarClock size={18} />}
        description={
          state.tasks.length
            ? [
                `${counts.done ?? 0} đã đăng`,
                counts.scheduled ? `${counts.scheduled} đã hẹn trên TikTok/YouTube` : "",
                `${counts.pending ?? 0} chờ`,
                busy ? "1 đang xử lý" : "",
                counts.error ? `${counts.error} lỗi` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            : "Chọn khung giờ, VietDub chia đều các bài trong khung đó."
        }
        actions={
          state.tasks.length ? (
            <div className="flex flex-wrap gap-1.5">
              {counts.pending ? (
                <Button size="xs" variant="ghost" leadingIcon={<Ban size={14} />} onClick={cancelAll}>
                  Huỷ hết bài chờ
                </Button>
              ) : null}
              {counts.done || counts.skipped || counts.error || counts.scheduled ? (
                <Button size="xs" variant="ghost" leadingIcon={<RotateCcw size={14} />} onClick={clearFinished}>
                  Dọn bài đã xong
                </Button>
              ) : null}
            </div>
          ) : null
        }
        padding="none"
      >
        <div className="flex flex-wrap items-end gap-3 border-b border-[var(--border)] px-4 py-3">
          <Field label="Ngày">
            <Select className="!w-32" value={day} onChange={(e) => setDay(e.target.value as "0" | "1")}>
              <option value="0">Hôm nay</option>
              <option value="1">Ngày mai</option>
            </Select>
          </Field>
          <Field label="Từ">
            <TextField type="time" className="!w-28" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="Đến">
            <TextField type="time" className="!w-28" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Button variant="primary" leadingIcon={<CalendarClock size={15} />} onClick={schedule} disabled={!selectedAuto}>
            Lên lịch {selectedAuto || ""} bài
          </Button>
          <span className="pb-2 text-[12px] text-[var(--text-tertiary)]">
            TikTok/YouTube hẹn giờ thẳng trên nền tảng. Bài Facebook cần VietDub đang mở vào giờ đăng (thu nhỏ cũng được).
          </span>
        </div>

        {tasks.length ? (
          <ul className="divide-y divide-[var(--border)]">
            {tasks.map((task) => {
              const target = targetOf(task);
              const account = accountOf(target);
              const studioStep = task.mode === "studio" && (task.status === "pending" || task.status === "open" || task.status === "filled");
              const meta = studioStep
                ? { tone: (task.status === "pending" ? "neutral" : "info") as BadgeTone, label: task.status === "pending" ? "Chờ hẹn giờ" : "Đang hẹn giờ" }
                : STATUS_META[task.status];
              const active = task.status === "open" || task.status === "filled";
              return (
                <li key={task.id} className={clsx("flex items-center gap-3 px-4 py-2.5", active && "bg-[var(--surface-muted)]")}>
                  <span className="w-28 shrink-0 text-[12.5px] tabular-nums text-[var(--text-secondary)]">{fmtWhen(task.scheduledAt)}</span>
                  {account ? (
                    <Badge tone={PLATFORM_TONE[account.platform]} size="sm">
                      {PLATFORM_META[account.platform].label}
                    </Badge>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-medium">{target?.name ?? "(đã xoá)"}</div>
                    <div className="truncate text-[12px] text-[var(--text-tertiary)]">
                      {account?.name}
                      {task.detail ? ` · ${task.detail}` : ""}
                    </div>
                  </div>
                  <Badge tone={meta.tone} size="sm">
                    {active ? <Loader2 size={11} className="mr-1 inline animate-spin" /> : null}
                    {meta.label}
                  </Badge>
                  <div className="flex shrink-0 gap-1">
                    {task.status === "pending" ? (
                      <Button size="xs" variant="ghost" leadingIcon={<Zap size={13} />} onClick={() => postNow(task)}>
                        Đăng ngay
                      </Button>
                    ) : null}
                    {task.status === "pending" || (task.status === "scheduled" && task.scheduledAt > now) ? (
                      <Button size="xs" variant="ghost" leadingIcon={<Ban size={13} />} title="Huỷ" onClick={() => void cancel(task)} />
                    ) : null}
                    {task.status === "error" ? (
                      <Button size="xs" variant="ghost" leadingIcon={<RotateCcw size={13} />} onClick={() => retry(task)}>
                        Thử lại
                      </Button>
                    ) : null}
                    {!active && task.status !== "done" && task.status !== "scheduled" ? (
                      <Button size="xs" variant="ghost" leadingIcon={<Eye size={13} />} onClick={() => void preview(task)} title="Xem trước" />
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            className="py-10"
            icon={<CalendarClock size={22} />}
            title="Chưa có bài nào trong lịch"
            description="Chọn nơi đăng, soạn nội dung, chọn khung giờ rồi bấm Lên lịch. Đến giờ VietDub tự đăng từng bài."
          />
        )}
      </Card>
    </Page>
  );
}

// ---- accounts ----------------------------------------------------------------------------------

function AccountsCard({
  state,
  update,
  onError,
  checking,
}: {
  state: PostState;
  update: (change: (s: PostState) => PostState) => void;
  onError: (message: string) => void;
  /** account whose connection is being checked */
  checking: string | null;
}) {
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState<Platform>("facebook");

  const add = () => {
    const trimmed = name.trim();
    if (!trimmed) return onError("Đặt tên cho tài khoản (ví dụ: FB Lan, TikTok kênh 1).");
    const account: Account = { id: newId(), name: trimmed, platform };
    const targets = defaultTargets(account);
    update((s) => ({
      ...s,
      accounts: [...s.accounts, account],
      targets: [...s.targets, ...targets],
      selected: [...s.selected, ...targets.map((t) => t.id)],
    }));
    setName("");
  };

  const remove = (account: Account) => {
    if (!window.confirm(`Xoá tài khoản “${account.name}”, các nơi đăng và bài chờ đăng của nó?`)) return;
    update((s) => {
      const gone = new Set(s.targets.filter((t) => t.accountId === account.id).map((t) => t.id));
      return {
        ...s,
        accounts: s.accounts.filter((a) => a.id !== account.id),
        targets: s.targets.filter((t) => !gone.has(t.id)),
        selected: s.selected.filter((id) => !gone.has(id)),
        tasks: s.tasks.filter((t) => !(gone.has(t.targetId) && t.status === "pending")),
      };
    });
  };

  const login = async (account: Account) => {
    try {
      await openPostWindow({ account });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Card title="Tài khoản" icon={<LogIn size={18} />} description="Kết nối mỗi tài khoản một lần, app ghi nhớ cho các lần sau.">
      <div className="grid gap-3">
        {state.accounts.length ? (
          <ul className="grid gap-1.5">
            {state.accounts.map((account) => (
              <li key={account.id} className="flex items-center gap-2 rounded-lg border border-[var(--border)] px-3 py-2">
                <Badge tone={PLATFORM_TONE[account.platform]} size="sm">
                  {PLATFORM_META[account.platform].label}
                </Badge>
                <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">{account.name}</span>
                {checking === account.id ? (
                  <Badge tone="neutral" size="sm">
                    <Loader2 size={11} className="mr-1 inline animate-spin" />
                    Đang kiểm tra
                  </Badge>
                ) : account.connectedAt ? (
                  <Badge tone="success" size="sm" dot>
                    Đã kết nối
                  </Badge>
                ) : (
                  <Badge tone="neutral" size="sm">
                    Chưa kết nối
                  </Badge>
                )}
                <Button size="xs" variant="ghost" leadingIcon={<LogIn size={14} />} onClick={() => void login(account)}>
                  {account.connectedAt ? "Kết nối lại" : "Kết nối"}
                </Button>
                <Button size="xs" variant="ghost" leadingIcon={<Trash2 size={14} />} onClick={() => remove(account)} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-[var(--text-secondary)]">Chưa có tài khoản. Thêm Facebook, TikTok, YouTube hoặc Zalo của bạn.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Select className="!w-36" value={platform} onChange={(e) => setPlatform(e.target.value as Platform)}>
            {(Object.keys(PLATFORM_META) as Platform[]).map((p) => (
              <option key={p} value={p}>
                {PLATFORM_META[p].label}
              </option>
            ))}
          </Select>
          <TextField
            className="min-w-0 flex-1"
            placeholder="Tên gợi nhớ, ví dụ: FB Lan"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && add()}
          />
          <Button leadingIcon={<Plus size={15} />} onClick={add}>
            Thêm
          </Button>
        </div>
      </div>
    </Card>
  );
}

// ---- targets ------------------------------------------------------------------------------------

function TargetsCard({
  state,
  update,
  running,
}: {
  state: PostState;
  update: (change: (s: PostState) => PostState) => void;
  running: boolean;
}) {
  const [adding, setAdding] = useState<string | null>(null);
  const [lines, setLines] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  if (!state.accounts.length) return null;

  const toggle = (id: string, on: boolean) =>
    update((s) => ({ ...s, selected: on ? [...s.selected, id] : s.selected.filter((x) => x !== id) }));

  const addLines = (account: Account) => {
    const targets = parseTargetLines(lines, account.id);
    if (!targets.length) return;
    update((s) => ({ ...s, targets: [...s.targets, ...targets], selected: [...s.selected, ...targets.map((t) => t.id)] }));
    setLines("");
    setAdding(null);
  };

  const removeTarget = (target: Target) =>
    update((s) => ({ ...s, targets: s.targets.filter((t) => t.id !== target.id), selected: s.selected.filter((x) => x !== target.id) }));

  return (
    <Card className="mt-4" title="Nơi đăng" description="Tick những nơi đăng hôm nay. Bấm vào một nơi để xem / sửa nội dung riêng của nó.">
      <div className="grid gap-4 lg:grid-cols-2">
        {state.accounts.map((account) => {
          const targets = state.targets.filter((t) => t.accountId === account.id);
          const allOn = targets.length > 0 && targets.every((t) => state.selected.includes(t.id));
          return (
            <div key={account.id} className="rounded-xl border border-[var(--border)]">
              <div className="flex items-center gap-2 border-b border-[var(--border)] px-3 py-2">
                <Badge tone={PLATFORM_TONE[account.platform]} size="sm">
                  {PLATFORM_META[account.platform].label}
                </Badge>
                <span className="flex-1 truncate text-[13.5px] font-semibold">{account.name}</span>
                {targets.length ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      update((s) => ({
                        ...s,
                        selected: allOn
                          ? s.selected.filter((id) => !targets.some((t) => t.id === id))
                          : [...new Set([...s.selected, ...targets.map((t) => t.id)])],
                      }))
                    }
                  >
                    {allOn ? "Bỏ chọn hết" : "Chọn hết"}
                  </Button>
                ) : null}
                {account.platform === "facebook" || account.platform === "zalo" ? (
                  <Button size="xs" variant="ghost" leadingIcon={<Plus size={14} />} disabled={running} onClick={() => setAdding(adding === account.id ? null : account.id)}>
                    {account.platform === "facebook" ? "Nhóm / Page" : "Nhóm"}
                  </Button>
                ) : null}
              </div>
              {adding === account.id ? (
                <div className="grid gap-2 border-b border-[var(--border)] p-3">
                  <TextArea
                    rows={4}
                    value={lines}
                    placeholder={"Mỗi dòng một link, có thể kèm tên:\nHội mua bán Q7 | https://www.facebook.com/groups/123\nhttps://www.facebook.com/groups/456"}
                    onChange={(e) => setLines(e.target.value)}
                  />
                  <div className="flex justify-end gap-2">
                    <Button size="xs" variant="ghost" onClick={() => setAdding(null)}>
                      Huỷ
                    </Button>
                    <Button size="xs" variant="primary" onClick={() => addLines(account)}>
                      Thêm {parseTargetLines(lines, account.id).length || ""} nơi
                    </Button>
                  </div>
                </div>
              ) : null}
              <ul className="divide-y divide-[var(--border)]">
                {targets.map((target) => (
                  <li key={target.id} className="px-3 py-1.5">
                    <div className="flex items-center gap-2">
                      <Checkbox checked={state.selected.includes(target.id)} onChange={(on) => toggle(target.id, on)} label="" />
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left text-[13px]"
                        title={target.url}
                        onClick={() => setExpanded(expanded === target.id ? null : target.id)}
                      >
                        {target.name}
                        {state.variants[target.id] ? <Sparkles size={12} className="ml-1.5 inline text-[var(--primary)]" /> : null}
                      </button>
                      <Button size="xs" variant="ghost" leadingIcon={<Trash2 size={13} />} disabled={running} onClick={() => removeTarget(target)} />
                    </div>
                    {expanded === target.id ? (
                      <TextArea
                        className="mt-1.5"
                        rows={4}
                        value={state.variants[target.id] ?? state.caption}
                        onChange={(e) => update((s) => ({ ...s, variants: { ...s.variants, [target.id]: e.target.value } }))}
                      />
                    ) : null}
                  </li>
                ))}
                {!targets.length ? <li className="px-3 py-2 text-[12.5px] text-[var(--text-tertiary)]">Chưa có nơi đăng.</li> : null}
              </ul>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
