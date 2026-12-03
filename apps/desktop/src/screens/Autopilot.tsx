import clsx from "clsx";
import {
  CalendarClock,
  Check,
  ExternalLink,
  Globe2,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  SkipForward,
  Trash2,
  Workflow,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { listProductionPresets, type ProductionPreset } from "../api";
import { Page, PageHeader } from "../components/layout/PageHeader";
import type { View } from "../components/layout/nav";
import { Badge, Button, Card, EmptyState, Field, InlineNotice, ProgressBar, Select, Switch, Tabs, TextArea, TextField } from "../components/ui";
import type { BadgeTone } from "../components/ui";
import { useT } from "../i18n";
import {
  approvePick,
  createSource,
  createWorldNewsSource,
  deleteSource,
  isDesktopShell,
  listPicks,
  listSources,
  openDouyinWindow,
  readSource,
  skipPick,
  subscribeReader,
  updateSource,
  type AutopilotPick,
  type AutopilotSource,
  type IngestResult,
  type PickState,
  type SourceSettings,
} from "../lib/autopilot-api";
import { listChannels, parseUtc, type Channel } from "../lib/channels-api";
import { openUrl } from "../lib/open-url";

type Lang = "vi" | "en";
type Filter = "review" | "working" | "planned" | "all";

const DEFAULT_SETUP_KEY = "vd.create.defaultSetup";

function readDefaultSetup(): string {
  try {
    return localStorage.getItem(DEFAULT_SETUP_KEY) ?? "";
  } catch {
    return "";
  }
}

function fmtCount(value: number | null | undefined, lang: Lang) {
  if (value == null) return "—";
  return new Intl.NumberFormat(lang === "vi" ? "vi-VN" : "en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function fmtTime(value: string | null | undefined, lang: Lang) {
  const date = parseUtc(value);
  if (!date) return "—";
  return date.toLocaleString(lang === "vi" ? "vi-VN" : "en-US", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const STATE_META: Record<PickState, { tone: BadgeTone; vi: string; en: string }> = {
  dubbing: { tone: "info", vi: "Đang lồng tiếng", en: "Dubbing" },
  ready: { tone: "success", vi: "Đã lồng tiếng", en: "Dubbed" },
  review: { tone: "warning", vi: "Chờ duyệt", en: "Needs approval" },
  scheduled: { tone: "primary", vi: "Đã lên lịch", en: "Scheduled" },
  published: { tone: "success", vi: "Đã đăng", en: "Published" },
  failed: { tone: "danger", vi: "Lỗi", en: "Failed" },
  skipped: { tone: "neutral", vi: "Đã bỏ qua", en: "Skipped" },
};

const FILTER_STATES: Record<Filter, PickState[] | null> = {
  review: ["review"],
  working: ["dubbing", "failed"],
  planned: ["scheduled", "published", "ready"],
  all: null,
};

export default function AutopilotScreen({ onOpenJob }: { onOpenJob: (jobId: string) => void; onNavigate?: (view: View) => void }) {
  const { lang } = useT();
  const L = (vi: string, en: string) => (lang === "vi" ? vi : en);
  const [sources, setSources] = useState<AutopilotSource[]>([]);
  const [picks, setPicks] = useState<AutopilotPick[]>([]);
  const [presets, setPresets] = useState<ProductionPreset[]>([]);
  const [pages, setPages] = useState<Channel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);
  const [reading, setReading] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<IngestResult | null>(null);
  const [filter, setFilter] = useState<Filter>("review");
  const desktop = isDesktopShell();

  const refresh = useCallback(async () => {
    try {
      const [nextSources, nextPicks] = await Promise.all([listSources(), listPicks()]);
      setSources(nextSources);
      setPicks(nextPicks);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await refresh();
      try {
        const [allPresets, fbPages] = await Promise.all([listProductionPresets(), listChannels("facebook")]);
        setPresets(allPresets);
        setPages(fbPages);
      } catch {
        /* selects stay empty; the error above covers the backend */
      }
      setLoading(false);
    })();
  }, [refresh]);

  useEffect(
    () =>
      subscribeReader(
        (state) => setReading(state.busy ? state.sourceId : null),
        (result) => {
          setLastResult(result);
          void refresh();
        },
      ),
    [refresh],
  );

  // Jobs move on their own: poll while something is being dubbed.
  const working = picks.some((pick) => pick.state === "dubbing");
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), working ? 8_000 : 30_000);
    return () => window.clearInterval(timer);
  }, [refresh, working]);

  const ownPresets = useMemo(() => presets.filter((preset) => preset.category !== "Built-in"), [presets]);

  const startingSettings = (): SourceSettings => {
    const defaultSetup = readDefaultSetup();
    const preset = ownPresets.find((item) => item.id === defaultSetup) ?? ownPresets[0] ?? presets[0];
    return { preset_id: preset?.id ?? null, channel_id: pages[0]?.id ?? null };
  };

  const add = async (kind: "creator" | "world_news" = "creator") => {
    const trimmed = url.trim();
    if (kind === "creator" && !trimmed) return;
    setAdding(true);
    try {
      const created = kind === "world_news" ? await createWorldNewsSource(startingSettings()) : await createSource(trimmed, startingSettings());
      if (kind === "creator") setUrl("");
      setSources((items) => [...items, created]);
      if (desktop) void readSource(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  };
  const hasWorldNews = sources.some((source) => source.kind === "world_news");

  const save = async (source: AutopilotSource, patch: SourceSettings) => {
    setSources((items) => items.map((item) => (item.id === source.id ? { ...item, ...patch } : item)));
    try {
      const updated = await updateSource(source.id, patch);
      setSources((items) => items.map((item) => (item.id === source.id ? updated : item)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    }
  };

  const remove = async (source: AutopilotSource) => {
    if (!window.confirm(L(`Bỏ theo dõi "${source.name || source.creator_id}"? Video đã lồng tiếng và bài đã lên lịch vẫn giữ nguyên.`, `Stop watching "${source.name || source.creator_id}"? Dubbed videos and planned posts are kept.`))) return;
    await deleteSource(source.id).catch((e) => setError(e instanceof Error ? e.message : String(e)));
    void refresh();
  };

  const act = async (pick: AutopilotPick, action: "approve" | "skip") => {
    try {
      const updated = action === "approve" ? await approvePick(pick.id) : await skipPick(pick.id);
      setPicks((items) => items.map((item) => (item.id === pick.id ? updated : item)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const sourceName = (id: string) => {
    const source = sources.find((item) => item.id === id);
    return source?.name || source?.creator_id || "Douyin";
  };
  const visible = picks.filter((pick) => {
    const states = FILTER_STATES[filter];
    return states ? states.includes(pick.state) : true;
  });
  const count = (f: Filter) => picks.filter((pick) => (FILTER_STATES[f] ? FILTER_STATES[f]!.includes(pick.state) : true)).length;

  return (
    <Page>
      <PageHeader
        icon={<Workflow size={20} />}
        title={L("Tự động từ Douyin", "Douyin autopilot")}
        description={L(
          "Theo dõi kênh Douyin hoặc Tin thế giới. App đọc định kỳ, chọn video có tương tác cao hơn hẳn mức thường, lồng tiếng bằng cấu hình đã lưu rồi lên lịch đăng lên Page Facebook.",
          "Watch Douyin creators or World news. The app reads them regularly, picks posts that beat the usual engagement, dubs them with a saved setup and plans them on your Facebook Page.",
        )}
        actions={
          <Button variant="secondary" size="sm" onClick={() => void refresh()}>
            <RefreshCw size={14} /> {L("Làm mới", "Refresh")}
          </Button>
        }
      />

      {!desktop ? (
        <InlineNotice tone="warning" className="mb-4" title={L("Chỉ chạy trong app desktop", "Desktop app only")}>
          {L("Việc đọc kênh Douyin cần cửa sổ trình duyệt của app VietDub Studio.", "Reading Douyin channels needs the VietDub Studio desktop window.")}
        </InlineNotice>
      ) : null}
      {error ? (
        <InlineNotice tone="danger" className="mb-4" action={<Button size="xs" variant="ghost" onClick={() => setError(null)}>OK</Button>}>
          {error}
        </InlineNotice>
      ) : null}
      {!loading && pages.length === 0 ? (
        <InlineNotice tone="info" className="mb-4" title={L("Chưa có Page Facebook", "No Facebook Page yet")}>
          {L(
            "Vẫn lồng tiếng tự động được, nhưng để lên lịch đăng hãy vào Kênh → Kết nối Facebook (cấp quyền pages_manage_posts).",
            "Dubbing still runs; to plan posts connect a Page in Channels (with pages_manage_posts).",
          )}
        </InlineNotice>
      ) : null}

      <Card className="mb-5" padding="md">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <div className="min-w-[280px] flex-1">
            <Field label={L("Link kênh Douyin", "Douyin creator link")}>
              <TextField placeholder="https://www.douyin.com/user/MS4wLjABAAAA..." value={url} onChange={(event) => setUrl(event.target.value)} />
            </Field>
          </div>
          <Button type="submit" variant="primary" disabled={adding || !url.trim()}>
            {adding ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />} {L("Thêm kênh", "Add channel")}
          </Button>
          {!hasWorldNews ? (
            <Button
              type="button"
              variant="secondary"
              disabled={adding}
              onClick={() => void add("world_news")}
              title={L(
                "Tìm video tin quốc tế đang lên nhanh trên Douyin; AI bỏ tin trong nước Trung Quốc và tin trùng.",
                "Finds fast-rising international news videos on Douyin; AI drops China-domestic news and repeats.",
              )}
            >
              <Globe2 size={15} /> {L("Thêm nguồn Tin thế giới", "Add World news")}
            </Button>
          ) : null}
        </form>
      </Card>

      {lastResult ? <ResultNotice result={lastResult} lang={lang} onClose={() => setLastResult(null)} /> : null}

      {sources.length === 0 && !loading ? (
        <EmptyState
          icon={<Workflow size={22} />}
          title={L("Chưa theo dõi nguồn nào", "Nothing watched yet")}
          description={L("Thêm một link kênh Douyin hoặc nguồn Tin thế giới ở trên để bắt đầu.", "Add a Douyin creator link or World news above to start.")}
        />
      ) : null}

      <div className="mb-8 grid gap-4">
        {sources.map((source) => (
          <SourceCard
            key={source.id}
            source={source}
            presets={presets}
            pages={pages}
            lang={lang}
            reading={reading === source.id}
            readerBusy={reading !== null}
            desktop={desktop}
            onSave={(patch) => void save(source, patch)}
            onRead={() => void readSource(source)}
            onRemove={() => void remove(source)}
          />
        ))}
      </div>

      {sources.length > 0 ? (
        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">{L("Video đã chọn", "Picked videos")}</h2>
            <Tabs
              variant="pills"
              value={filter}
              onChange={(value) => setFilter(value as Filter)}
              items={[
                { id: "review", label: L("Chờ duyệt", "To approve"), count: count("review") },
                { id: "working", label: L("Đang xử lý", "In progress"), count: count("working") },
                { id: "planned", label: L("Đã lên lịch", "Planned"), count: count("planned") },
                { id: "all", label: L("Tất cả", "All"), count: picks.length },
              ]}
            />
          </div>
          {visible.length === 0 ? (
            <p className="rounded-[var(--radius-panel-sm)] border border-dashed border-[var(--border)] p-6 text-center text-sm text-[var(--text-secondary)]">
              {L("Không có video nào ở mục này.", "Nothing here.")}
            </p>
          ) : (
            <div className="grid gap-2.5">
              {visible.map((pick) => (
                <PickRow
                  key={pick.id}
                  pick={pick}
                  lang={lang}
                  sourceName={sourceName(pick.source_id)}
                  onOpenJob={onOpenJob}
                  onApprove={() => void act(pick, "approve")}
                  onSkip={() => void act(pick, "skip")}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
    </Page>
  );
}

function ResultNotice({ result, lang, onClose }: { result: IngestResult; lang: Lang; onClose: () => void }) {
  const L = (vi: string, en: string) => (lang === "vi" ? vi : en);
  const name = result.source.name || result.source.creator_id;
  if (result.status !== "ok") return null;
  const s = result.summary;
  const picked = result.picked.length;
  const news = result.source.kind === "world_news";
  return (
    <InlineNotice
      tone={picked ? "success" : "info"}
      className="mb-4"
      action={<Button size="xs" variant="ghost" onClick={onClose}>OK</Button>}
      title={
        picked
          ? L(`${name}: chọn ${picked} video để lồng tiếng`, `${name}: picked ${picked} video(s) to dub`)
          : L(`${name}: chưa có video nào đạt ngưỡng`, `${name}: nothing above the bar yet`)
      }
    >
      {s.error
        ? s.error
        : news
          ? L(
              `Tìm được ${s.read ?? 0} video · tương tác/giờ trung vị ${fmtCount(s.median ?? 0, lang)} · tin thế giới đạt ngưỡng ${s.candidates ?? 0} · tin trong nước/không phải tin ${s.domestic ?? 0} · tin đã làm ${s.repeat ?? 0} · dưới ngưỡng ${s.below ?? 0} · quá cũ ${s.too_old ?? 0} · sai độ dài ${s.length ?? 0} · lượt còn lại hôm nay ${s.budget ?? 0}.`,
              `Found ${s.read ?? 0} · median engagement/hour ${fmtCount(s.median ?? 0, lang)} · world news above the bar ${s.candidates ?? 0} · domestic/not news ${s.domestic ?? 0} · story already done ${s.repeat ?? 0} · below the bar ${s.below ?? 0} · too old ${s.too_old ?? 0} · wrong length ${s.length ?? 0} · left today ${s.budget ?? 0}.`,
            )
          : L(
              `Đọc ${s.read ?? 0} video · tương tác trung vị ${fmtCount(s.median ?? 0, lang)} · đạt ngưỡng ${s.candidates ?? 0} · quá cũ ${s.too_old ?? 0} · sai độ dài ${s.length ?? 0} · đã làm ${s.done ?? 0} · lượt còn lại hôm nay ${s.budget ?? 0}.`,
              `Read ${s.read ?? 0} · median engagement ${fmtCount(s.median ?? 0, lang)} · above the bar ${s.candidates ?? 0} · too old ${s.too_old ?? 0} · wrong length ${s.length ?? 0} · already done ${s.done ?? 0} · left today ${s.budget ?? 0}.`,
            )}
    </InlineNotice>
  );
}

function NumberSetting({
  label,
  help,
  value,
  min,
  max,
  step = 1,
  onCommit,
}: {
  label: string;
  help?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return setText(String(value));
    const clamped = Math.min(max, Math.max(min, parsed));
    setText(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <Field label={label} help={help}>
      <TextField
        type="number"
        min={min}
        max={max}
        step={step}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        }}
      />
    </Field>
  );
}

function KeywordsSetting({ keywords, lang, onCommit }: { keywords: string[]; lang: Lang; onCommit: (keywords: string[]) => void }) {
  const L = (vi: string, en: string) => (lang === "vi" ? vi : en);
  const joined = keywords.join("\n");
  const [text, setText] = useState(joined);
  useEffect(() => setText(joined), [joined]);
  const commit = () => {
    const next = text.split(/[\n,，]+/).map((line) => line.trim()).filter(Boolean);
    if (!next.length) return setText(joined);
    if (next.join("\n") !== joined) onCommit(next);
  };
  return (
    <Field
      label={L("Từ khoá tìm tin (tiếng Trung, mỗi dòng một từ)", "Search queries (Chinese, one per line)")}
      help={L(
        "Mỗi lần chạy app tìm video theo từng từ khoá rồi để AI giữ lại tin thế giới. Ví dụ: 国际新闻, 俄乌冲突, 美国大选, 中东局势.",
        "Each run searches every query, then AI keeps world news only. E.g. 国际新闻, 俄乌冲突, 美国大选, 中东局势.",
      )}
    >
      <TextArea rows={3} value={text} onChange={(event) => setText(event.target.value)} onBlur={commit} />
    </Field>
  );
}

function SourceCard({
  source,
  presets,
  pages,
  lang,
  reading,
  readerBusy,
  desktop,
  onSave,
  onRead,
  onRemove,
}: {
  source: AutopilotSource;
  presets: ProductionPreset[];
  pages: Channel[];
  lang: Lang;
  reading: boolean;
  readerBusy: boolean;
  desktop: boolean;
  onSave: (patch: SourceSettings) => void;
  onRead: () => void;
  onRemove: () => void;
}) {
  const L = (vi: string, en: string) => (lang === "vi" ? vi : en);
  const [open, setOpen] = useState(!source.preset_id);
  const presetMissing = source.preset_id && !presets.some((preset) => preset.id === source.preset_id);
  const news = source.kind === "world_news";
  const statusLine = reading
    ? news
      ? L("Đang tìm tin…", "Searching the news…")
      : L("Đang đọc kênh…", "Reading the channel…")
    : source.last_checked_at
      ? L(
          `Đọc lần cuối ${fmtTime(source.last_checked_at, lang)} · ${source.last_found ?? 0} video · lần tới ${fmtTime(source.next_check_at, lang)}`,
          `Last read ${fmtTime(source.last_checked_at, lang)} · ${source.last_found ?? 0} videos · next ${fmtTime(source.next_check_at, lang)}`,
        )
      : L("Chưa đọc lần nào", "Not read yet");
  const counts = source.counts;

  return (
    <Card padding="md">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {news ? <Globe2 size={16} className="shrink-0 text-[var(--primary)]" /> : null}
            <h3 className="truncate text-[15.5px] font-semibold text-[var(--text-primary)]">{source.name || source.creator_id}</h3>
            {source.followers != null ? (
              <Badge size="sm">{L(`${fmtCount(source.followers, lang)} người theo dõi`, `${fmtCount(source.followers, lang)} followers`)}</Badge>
            ) : null}
            {!source.enabled ? <Badge size="sm" tone="neutral">{L("Đang tạm dừng", "Paused")}</Badge> : null}
            {source.auto_publish ? <Badge size="sm" tone="violet">{L("Tự đăng", "Auto-post")}</Badge> : <Badge size="sm" tone="warning">{L("Duyệt trước khi đăng", "Approve first")}</Badge>}
          </div>
          <p className="mt-1 flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            {reading ? <Loader2 size={12} className="animate-spin" /> : null}
            {statusLine}
          </p>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {L(
              `Hôm nay ${source.picks_today}/${source.max_per_day} · chờ duyệt ${counts.review ?? 0} · đang lồng tiếng ${counts.dubbing ?? 0} · đã lên lịch ${counts.scheduled ?? 0} · đã đăng ${counts.published ?? 0}`,
              `Today ${source.picks_today}/${source.max_per_day} · to approve ${counts.review ?? 0} · dubbing ${counts.dubbing ?? 0} · scheduled ${counts.scheduled ?? 0} · published ${counts.published ?? 0}`,
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {source.url ? (
            <Button size="sm" variant="ghost" onClick={() => void openUrl(source.url)} title={L("Mở kênh trên Douyin", "Open on Douyin")}>
              <ExternalLink size={14} />
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" disabled={!desktop || readerBusy} onClick={onRead}>
            {reading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} {L("Đọc ngay", "Read now")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setOpen((value) => !value)}>
            {open ? L("Ẩn quy tắc", "Hide rules") : L("Quy tắc", "Rules")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onRemove} title={L("Bỏ theo dõi", "Remove")}>
            <Trash2 size={14} />
          </Button>
        </div>
      </div>

      {source.last_status === "verify" && !reading ? (
        <InlineNotice
          tone="warning"
          className="mt-3"
          title={L("Douyin cần xác minh", "Douyin wants a check")}
          action={
            <div className="flex gap-2">
              <Button size="xs" variant="primary" disabled={!desktop} onClick={() => void openDouyinWindow(source.url, news ? source.keywords[0] : undefined)}>
                <ShieldAlert size={13} /> {L("Mở Douyin", "Open Douyin")}
              </Button>
              <Button size="xs" variant="secondary" disabled={!desktop || readerBusy} onClick={onRead}>
                {L("Đọc lại", "Read again")}
              </Button>
            </div>
          }
        >
          {news
            ? L(
                "Trang tìm kiếm của Douyin hay hỏi captcha. Bấm Mở Douyin, kéo captcha (đăng nhập giúp ít bị hỏi lại), thấy kết quả video thì đóng cửa sổ và bấm Đọc lại.",
                "Douyin search often asks for a captcha. Click Open Douyin, solve it (logging in helps), close the window once videos show, then Read again.",
              )
            : L(
            "Bấm Mở Douyin, kéo captcha (đăng nhập càng tốt), thấy danh sách video thì đóng cửa sổ và bấm Đọc lại. App giữ cookie nên thường chỉ phải làm một lần.",
            "Click Open Douyin, solve the captcha (logging in helps), close the window once the videos show, then Read again. Cookies are kept, so this is usually one-off.",
          )}
        </InlineNotice>
      ) : null}
      {source.last_status === "error" && source.last_error && !reading ? (
        <InlineNotice tone="danger" className="mt-3">{source.last_error}</InlineNotice>
      ) : null}
      {source.last_status === "ok" && source.last_error && !reading ? (
        <InlineNotice tone="warning" className="mt-3">{source.last_error}</InlineNotice>
      ) : null}
      {source.last_status === "missing" && !reading ? (
        <InlineNotice tone="danger" className="mt-3">{L("Kênh không tồn tại hoặc đã bị khoá.", "The channel does not exist or was banned.")}</InlineNotice>
      ) : null}
      {source.last_status === "empty" && !reading ? (
        <InlineNotice tone="info" className="mt-3">
          {L("Không đọc được video nào (kênh trống hoặc trang chưa tải xong). Thử Mở Douyin để kiểm tra.", "No videos were read (empty channel or the page did not load). Try Open Douyin to check.")}
        </InlineNotice>
      ) : null}
      {source.channel_problem ? <InlineNotice tone="warning" className="mt-3">{source.channel_problem}</InlineNotice> : null}
      {!source.preset_id || presetMissing ? (
        <InlineNotice tone="warning" className="mt-3">
          {L("Chọn cấu hình đã lưu để lồng tiếng (tạo ở Tạo video → Cấu hình đã lưu).", "Choose a saved setup for dubbing (create one in New video → Saved setup).")}
        </InlineNotice>
      ) : null}

      {open ? (
        <div className="mt-4 grid gap-4 border-t border-[var(--border)] pt-4">
          <div className="grid gap-4 md:grid-cols-2">
            <Field label={L("Cấu hình lồng tiếng", "Dubbing setup")} help={L("Giọng, dịch, phụ đề, âm thanh, xuất — lấy từ Cấu hình đã lưu.", "Voice, translation, subtitles, audio, output — from a saved setup.")}>
              <Select value={source.preset_id ?? ""} onChange={(event) => onSave({ preset_id: event.target.value || null })}>
                <option value="">{L("— Chọn cấu hình —", "— Choose a setup —")}</option>
                {presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                    {preset.category === "Built-in" ? L(" (mặc định của app)", " (built-in)") : ""}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={L("Đăng lên Page", "Post to Page")} help={L("Để trống nếu chỉ muốn lồng tiếng.", "Leave empty to only dub.")}>
              <Select value={source.channel_id ?? ""} onChange={(event) => onSave({ channel_id: event.target.value || null })}>
                <option value="">{L("— Không đăng —", "— Don't post —")}</option>
                {pages.map((page) => (
                  <option key={page.id} value={page.id}>
                    {page.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {news ? <KeywordsSetting keywords={source.keywords} lang={lang} onCommit={(keywords) => onSave({ keywords })} /> : null}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <NumberSetting
              label={news ? L("Ngưỡng (× trung vị tương tác/giờ)", "Bar (× median engagement/hour)") : L("Ngưỡng tương tác (× trung vị kênh)", "Engagement bar (× channel median)")}
              help={
                news
                  ? L("Tương tác mỗi giờ kể từ khi đăng, so với các video cùng đợt tìm.", "Engagement per hour since posting, vs. the other videos found.")
                  : L("2 = gấp đôi một video bình thường của kênh.", "2 = twice a typical post of the channel.")
              }
              value={source.min_ratio}
              min={1}
              max={50}
              step={0.5}
              onCommit={(value) => onSave({ min_ratio: value })}
            />
            <NumberSetting label={L("Tối đa video mỗi ngày", "Max videos per day")} value={source.max_per_day} min={1} max={20} onCommit={(value) => onSave({ max_per_day: value })} />
            <NumberSetting
              label={L("Chỉ lấy video đăng trong (ngày)", "Only posts from the last (days)")}
              value={source.max_age_days}
              min={1}
              max={365}
              onCommit={(value) => onSave({ max_age_days: value })}
            />
            <NumberSetting label={L("Độ dài tối thiểu (giây)", "Min length (s)")} value={source.min_duration} min={0} max={3600} onCommit={(value) => onSave({ min_duration: value })} />
            <NumberSetting label={L("Độ dài tối đa (giây)", "Max length (s)")} value={source.max_duration} min={5} max={7200} onCommit={(value) => onSave({ max_duration: value })} />
            <NumberSetting
              label={news ? L("Tìm lại mỗi (giờ)", "Search again every (hours)") : L("Đọc lại kênh mỗi (giờ)", "Read again every (hours)")}
              help={L("Chỉ chạy khi app đang mở.", "Runs while the app is open.")}
              value={source.check_every_hours}
              min={1}
              max={72}
              onCommit={(value) => onSave({ check_every_hours: value })}
            />
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <Switch
              checked={source.enabled}
              onChange={(value) => onSave({ enabled: value })}
              label={L("Đang chạy", "Running")}
              description={L("Tắt để tạm dừng đọc và chọn video.", "Turn off to pause reading and picking.")}
            />
            <Switch
              checked={source.auto_publish}
              onChange={(value) => onSave({ auto_publish: value })}
              label={L("Tự đăng không cần duyệt", "Post without approval")}
              description={L(
                "Tắt: video xong sẽ nằm ở Chờ duyệt với giờ đăng gợi ý. Bật: lên lịch và tự đăng luôn.",
                "Off: finished videos wait under To approve with a suggested time. On: scheduled and posted automatically.",
              )}
            />
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function PickRow({
  pick,
  lang,
  sourceName,
  onOpenJob,
  onApprove,
  onSkip,
}: {
  pick: AutopilotPick;
  lang: Lang;
  sourceName: string;
  onOpenJob: (jobId: string) => void;
  onApprove: () => void;
  onSkip: () => void;
}) {
  const L = (vi: string, en: string) => (lang === "vi" ? vi : en);
  const meta = STATE_META[pick.state];
  const waiting = pick.state === "dubbing" && (pick.job_status === "speaker_review" || pick.job_status === "audio_review");
  return (
    <div className="flex items-center gap-3 rounded-[var(--radius-panel-sm)] border border-[var(--border)] bg-[var(--surface)] p-2.5">
      <div className="h-[72px] w-[54px] shrink-0 overflow-hidden rounded-md bg-[var(--surface-muted)]">
        {pick.thumbnail_url ? <img src={pick.thumbnail_url} alt="" referrerPolicy="no-referrer" className="h-full w-full object-cover" loading="lazy" /> : null}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge size="sm" tone={meta.tone}>
            {lang === "vi" ? meta.vi : meta.en}
          </Badge>
          {pick.ratio ? (
            <Badge
              size="sm"
              tone="pink"
              title={pick.topic ? L("Tương tác/giờ so với trung vị đợt tìm", "Engagement/hour vs the search median") : L("Tương tác so với trung vị kênh", "Engagement vs channel median")}
            >
              ×{pick.ratio}
            </Badge>
          ) : null}
          <span className="truncate text-xs text-[var(--text-tertiary)]">{sourceName}</span>
        </div>
        <p className="mt-1 line-clamp-1 text-[13.5px] font-medium text-[var(--text-primary)]">{pick.post_title || pick.title || pick.external_id}</p>
        {pick.post_title && pick.title && pick.post_title !== pick.title ? (
          <p className="line-clamp-1 text-xs text-[var(--text-tertiary)]">{pick.title}</p>
        ) : null}
        {pick.topic ? (
          <p className="line-clamp-1 text-xs text-[var(--text-tertiary)]">
            <Globe2 size={11} className="mr-1 inline align-[-1px]" />
            {pick.topic}
          </p>
        ) : null}
        <div className="mt-1 text-xs text-[var(--text-secondary)]">
          {pick.state === "dubbing" ? (
            waiting ? (
              L("Job đang chờ bạn duyệt một bước — mở job để tiếp tục.", "The job waits for a review step — open it to continue.")
            ) : (
              <ProgressBar value={pick.job_progress ?? 0} size="sm" className="max-w-[260px]" />
            )
          ) : null}
          {pick.scheduled_at && (pick.state === "review" || pick.state === "scheduled") ? (
            <span className="inline-flex items-center gap-1">
              <CalendarClock size={12} /> {fmtTime(pick.scheduled_at, lang)}
              {pick.state === "review" ? L(" (gợi ý)", " (suggested)") : ""}
            </span>
          ) : null}
          {pick.error ? <span className={clsx("block", pick.state === "failed" && "text-[var(--danger)]")}>{pick.error}</span> : null}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
        {pick.state === "review" ? (
          <Button size="sm" variant="primary" onClick={onApprove}>
            <Check size={14} /> {L("Duyệt & lên lịch", "Approve")}
          </Button>
        ) : null}
        {pick.media_job_id ? (
          <Button size="sm" variant="secondary" onClick={() => onOpenJob(pick.media_job_id!)}>
            {L("Xem job", "Open job")}
          </Button>
        ) : null}
        {pick.published_url ? (
          <Button size="sm" variant="ghost" onClick={() => void openUrl(pick.published_url!)} title={L("Xem bài đã đăng", "Open the post")}>
            <ExternalLink size={14} />
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => void openUrl(pick.url)} title={L("Video gốc trên Douyin", "Original on Douyin")}>
            <ExternalLink size={14} />
          </Button>
        )}
        {pick.state === "review" || pick.state === "dubbing" || pick.state === "failed" ? (
          <Button size="sm" variant="ghost" onClick={onSkip} title={L("Bỏ qua video này", "Skip this video")}>
            <SkipForward size={14} />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
