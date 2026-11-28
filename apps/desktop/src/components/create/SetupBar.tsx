import { BookmarkPlus, FastForward, Save, Star, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  archiveProductionPreset,
  createProductionPreset,
  listProductionPresets,
  updateProductionPreset,
  type ProductionPreset,
} from "../../api";
import { applySetupToDraft, draftSetupConfiguration, stableStringify, type CreateDraft } from "../../lib/create-draft";
import { useT } from "../../i18n";
import { Button } from "../ui/button";
import { Select, TextField } from "../ui/form";

const DEFAULT_KEY = "vd.create.defaultSetup";
const LAST_KEY = "vd.create.lastSetup";

function readKey(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeKey(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Private mode: the choice lasts this session only.
  }
}

/**
 * Saved setups for New video: every choice except the video itself (voice, translation,
 * subtitles, audio, output). Pick one and only the link is left to fill in; the default
 * one is applied to every fresh draft.
 */
export function SetupBar({
  draft,
  fresh,
  onApply,
  onJumpToReview,
  canJump,
}: {
  draft: CreateDraft;
  /** The draft was just created (nothing restored): apply the default setup to it. */
  fresh: boolean;
  onApply: (draft: CreateDraft) => void;
  onJumpToReview: () => void;
  canJump: boolean;
}) {
  const { lang } = useT();
  const L = (vi: string, en: string) => (lang === "vi" ? vi : en);
  const [presets, setPresets] = useState<ProductionPreset[]>([]);
  const [selectedId, setSelectedId] = useState(() => readKey(LAST_KEY));
  const [defaultId, setDefaultId] = useState(() => readKey(DEFAULT_KEY));
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const autoApplied = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const select = (preset: ProductionPreset | null, apply: boolean) => {
    setSelectedId(preset?.id ?? "");
    writeKey(LAST_KEY, preset?.id ?? "");
    if (preset && apply) onApply(applySetupToDraft(draftRef.current, preset.configuration));
  };

  useEffect(() => {
    listProductionPresets()
      .then((items) => {
        const own = items.filter((item) => item.category !== "Built-in");
        setPresets(own);
        if (!own.some((item) => item.id === readKey(LAST_KEY))) setSelectedId("");
        const fallback = own.find((item) => item.id === readKey(DEFAULT_KEY));
        if (fresh && fallback && !autoApplied.current) {
          autoApplied.current = true;
          select(fallback, true);
          setNote({ tone: "ok", text: L(`Đã áp dụng cấu hình mặc định "${fallback.name}".`, `Applied the default setup "${fallback.name}".`) });
        }
      })
      .catch((e) => setNote({ tone: "err", text: e instanceof Error ? e.message : String(e) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = presets.find((item) => item.id === selectedId) ?? null;
  const current = draftSetupConfiguration(draft);
  const dirty = selected ? stableStringify(current) !== stableStringify(selected.configuration) : false;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setNote({ tone: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const saveNew = () =>
    run(async () => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const preset = await createProductionPreset(trimmed, current);
      setPresets((items) => [preset, ...items]);
      select(preset, false);
      setNaming(false);
      setName("");
      setNote({ tone: "ok", text: L(`Đã lưu cấu hình "${preset.name}".`, `Saved setup "${preset.name}".`) });
    });

  const update = () =>
    run(async () => {
      if (!selected) return;
      const preset = await updateProductionPreset(selected.id, { configuration: current });
      setPresets((items) => items.map((item) => (item.id === preset.id ? preset : item)));
      setNote({ tone: "ok", text: L(`Đã cập nhật "${preset.name}".`, `Updated "${preset.name}".`) });
    });

  const remove = () =>
    run(async () => {
      if (!selected) return;
      if (!window.confirm(L(`Xoá cấu hình "${selected.name}"?`, `Delete setup "${selected.name}"?`))) return;
      await archiveProductionPreset(selected.id);
      setPresets((items) => items.filter((item) => item.id !== selected.id));
      if (defaultId === selected.id) {
        setDefaultId("");
        writeKey(DEFAULT_KEY, "");
      }
      select(null, false);
      setNote({ tone: "ok", text: L("Đã xoá cấu hình.", "Setup deleted.") });
    });

  const toggleDefault = () => {
    if (!selected) return;
    const next = defaultId === selected.id ? "" : selected.id;
    setDefaultId(next);
    writeKey(DEFAULT_KEY, next);
    setNote({
      tone: "ok",
      text: next
        ? L(`Video mới sẽ tự dùng "${selected.name}".`, `New videos will start from "${selected.name}".`)
        : L("Đã bỏ cấu hình mặc định.", "No default setup."),
    });
  };

  return (
    <div className="mb-5 rounded-[var(--radius-lg,12px)] border border-[var(--border)] bg-[var(--surface-muted)] p-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-sm font-bold text-[var(--text-primary)]">{L("Cấu hình đã lưu", "Saved setup")}</span>
        <Select
          className="!w-auto min-w-[220px] flex-1 sm:flex-none"
          value={selectedId}
          onChange={(event) => select(presets.find((item) => item.id === event.target.value) ?? null, true)}
        >
          <option value="">{presets.length ? L("— Chọn cấu hình —", "— Choose a setup —") : L("Chưa có cấu hình nào", "No saved setups yet")}</option>
          {presets.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.id === defaultId ? "★ " : ""}
              {preset.name}
            </option>
          ))}
        </Select>
        {selected ? (
          <>
            {dirty ? (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void update()}>
                <Save size={14} /> {L("Cập nhật cấu hình", "Update setup")}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" disabled={busy} onClick={toggleDefault} title={L("Video mới tự dùng cấu hình này", "New videos start from this setup")}>
              <Star size={14} fill={defaultId === selected.id ? "currentColor" : "none"} />
              {defaultId === selected.id ? L("Mặc định", "Default") : L("Đặt mặc định", "Make default")}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove()} title={L("Xoá cấu hình", "Delete setup")}>
              <Trash2 size={14} />
            </Button>
          </>
        ) : null}
        {naming ? (
          <form
            className="flex flex-1 items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void saveNew();
            }}
          >
            <TextField
              autoFocus
              className="min-w-[180px]"
              placeholder={L("Tên cấu hình, vd. TikTok giọng nam", "Setup name, e.g. TikTok male voice")}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <Button size="sm" variant="primary" type="submit" disabled={busy || !name.trim()}>
              {L("Lưu", "Save")}
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setNaming(false)}>
              {L("Huỷ", "Cancel")}
            </Button>
          </form>
        ) : (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setNaming(true)}>
            <BookmarkPlus size={14} /> {L("Lưu thành cấu hình mới", "Save as new setup")}
          </Button>
        )}
        {selected && canJump ? (
          <Button size="sm" variant="outline" className="ml-auto" onClick={onJumpToReview}>
            <FastForward size={14} /> {L("Tới bước Xem lại", "Skip to review")}
          </Button>
        ) : null}
      </div>
      <p className="mt-2 text-xs text-[var(--text-secondary)]">
        {note ? (
          <span className={note.tone === "err" ? "text-[var(--danger)]" : "text-[var(--success,inherit)]"}>{note.text}</span>
        ) : (
          L(
            "Lưu mọi lựa chọn (giọng, dịch, phụ đề, âm thanh, xuất) trừ video. Lần sau chọn cấu hình rồi chỉ cần dán link.",
            "Keeps every choice (voice, translation, subtitles, audio, output) except the video. Next time pick a setup and just paste the link.",
          )
        )}
      </p>
    </div>
  );
}
