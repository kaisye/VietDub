// VietDub posting assistant, injected into the account's window (post_assistant.rs).
// Fills in the caption and attaches the video on Facebook (group / profile / page composer),
// TikTok Studio upload or YouTube Studio upload; the user checks and presses the site's own
// Post button, then "Đã đăng" here. Messages go out through document.title:
// "VDPOST|<n>|<kind>|<detail>" (need-file, filled, done, skip, error, logged-in). With
// TASK.auto (scheduled posting, hidden window) it also presses Post and reports done / error.
(function () {
  if (window.top !== window || window.__vdPost) return;
  var TASK = __VD_TASK__;
  window.__vdPost = TASK;

  var seq = 0;
  var savedTitle = null;
  function send(kind, detail) {
    if (savedTitle === null) savedTitle = document.title;
    seq += 1;
    document.title = "VDPOST|" + seq + "|" + kind + "|" + String(detail || "").slice(0, 300).replace(/\|/g, "/");
    setTimeout(function () {
      if (document.title.indexOf("VDPOST|") === 0) document.title = savedTitle || "";
      savedTitle = null;
    }, 150);
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  async function waitFor(find, ms) {
    var end = Date.now() + (ms || 20000);
    while (Date.now() < end) {
      try {
        var found = find();
        if (found) return found;
      } catch (e) { /* page still building */ }
      await sleep(400);
    }
    return null;
  }
  function visible(el) {
    return !!el && el.getClientRects().length > 0;
  }

  // ---- video: streamed in by the app as base64 chunks ------------------------------------
  var parts = [];
  var fileWaiters = null;
  var filePromise = null;
  window.__vdChunk = function (index, total, b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    parts[index] = bytes;
    status("Đang nạp video vào trang… " + Math.round(((index + 1) / total) * 100) + "%");
    if (index === 0 || index === total - 1) send("page", "file " + (index + 1) + "/" + total);
  };
  window.__vdFileEnd = function () {
    var file = new File(parts, TASK.videoName || "video.mp4", { type: TASK.videoType || "video/mp4" });
    parts = [];
    if (fileWaiters) fileWaiters.resolve(file);
  };
  window.__vdFileError = function (message) {
    if (fileWaiters) fileWaiters.reject(new Error(message));
  };
  function getFile() {
    if (!TASK.hasVideo) return Promise.resolve(null);
    if (!filePromise) {
      filePromise = new Promise(function (resolve, reject) {
        fileWaiters = { resolve: resolve, reject: reject };
        // Never wait for ever: a background post must end with done or an error.
        setTimeout(function () {
          reject(new Error("Không nạp được video vào trang (quá 5 phút, đã nhận " + parts.filter(Boolean).length + " phần)."));
        }, 5 * 60 * 1000);
      });
      send("need-file");
    }
    return filePromise;
  }
  function setFiles(input, file) {
    var dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // ---- text into rich editors (Lexical on Facebook, Draft.js on TikTok, YouTube textbox) --
  function textOf(el) {
    return (el.innerText || el.textContent || "").replace(/\s+/g, "");
  }
  function pasteText(el, text) {
    try {
      var dt = new DataTransfer();
      dt.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (e) { /* not supported */ }
  }
  async function typeInto(el, text, replace) {
    el.focus();
    await sleep(150);
    if (replace) {
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
      await sleep(100);
    }
    var lines = String(text).split("\n");
    for (var i = 0; i < lines.length; i++) {
      if (lines[i]) document.execCommand("insertText", false, lines[i]);
      if (i < lines.length - 1) document.execCommand("insertLineBreak", false) || document.execCommand("insertParagraph", false);
    }
    await sleep(300);
    var want = String(text).replace(/\s+/g, "");
    if (textOf(el).length < Math.min(want.length, 10)) {
      pasteText(el, text);
      await sleep(300);
    }
    return textOf(el).length >= Math.min(want.length, 10);
  }

  // ---- overlay ----------------------------------------------------------------------------
  var ui = null;
  function status(text, tone) {
    if (!ui) return;
    ui.status.textContent = text;
    ui.status.style.color = tone === "error" ? "#f87171" : tone === "ok" ? "#4ade80" : "#e5e7eb";
  }
  function copyCaption() {
    var text = TASK.caption || "";
    var done = function () { status("Đã sao chép nội dung — dán (⌘V / Ctrl+V) vào ô đăng bài.", "ok"); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text);
      done();
    }
  }
  function fallbackCopy(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  var OVERLAY_CSS =
    ".box{font:13px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#e5e7eb;background:#111827f2;" +
    "border:1px solid #374151;border-radius:12px;box-shadow:0 10px 30px #0008;width:300px;padding:12px 14px}" +
    ".head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:600;color:#fff}" +
    ".tag{font-size:11px;font-weight:600;background:#4f46e5;border-radius:6px;padding:1px 6px;margin-right:6px}" +
    ".sub{color:#9ca3af;font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
    ".status{margin:8px 0 10px;min-height:19px}" +
    ".row{display:flex;flex-wrap:wrap;gap:6px}" +
    "button{font:inherit;font-size:12px;border-radius:8px;border:1px solid #4b5563;background:#1f2937;color:#e5e7eb;padding:5px 9px;cursor:pointer}" +
    "button:hover{background:#374151}" +
    ".done{background:#16a34a;border-color:#16a34a;color:#fff;font-weight:600}.done:hover{background:#15803d}" +
    ".min{background:none;border:none;padding:0 2px;color:#9ca3af;font-size:15px}" +
    ".hint{color:#9ca3af;font-size:11.5px;margin-top:8px}" +
    ".hidden{display:none}";

  // Built node by node: YouTube Studio enforces Trusted Types, so innerHTML would throw.
  function node(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }
  function mountOverlay() {
    if (ui || !document.body) return;
    var host = document.createElement("div");
    host.id = "vietdub-post-assistant";
    host.style.cssText = "position:fixed;left:16px;bottom:16px;z-index:2147483647;";
    var root = host.attachShadow({ mode: "open" });
    var hasTask = !!TASK.taskId;
    var loginMode = !TASK.fill && !hasTask && !TASK.note;

    var style = document.createElement("style");
    style.textContent = OVERLAY_CSS;
    var box = node("div", "box");
    var head = node("div", "head");
    var title = node("span");
    title.appendChild(node("span", "tag", "VietDub"));
    title.appendChild(document.createTextNode("Trợ lý đăng"));
    var min = node("button", "min", "–");
    min.title = "Thu gọn";
    head.appendChild(title);
    head.appendChild(min);
    var body = node("div", "body");
    var statusLine = node("div", "status");
    var row = node("div", "row");
    var hint = node(
      "div",
      "hint",
      TASK.note ||
        (hasTask
          ? "Kiểm tra bài rồi tự bấm nút Đăng của trang, sau đó bấm “✓ Đã đăng”."
          : loginMode
            ? "Đăng nhập để kết nối tài khoản. Xong bấm “✓ Đã đăng nhập xong” nếu cửa sổ chưa tự đóng."
            : ""),
    );
    body.appendChild(node("div", "sub", [TASK.account, TASK.target].filter(Boolean).join(" · ")));
    body.appendChild(statusLine);
    body.appendChild(row);
    body.appendChild(hint);
    box.appendChild(head);
    box.appendChild(body);
    root.appendChild(style);
    root.appendChild(box);

    var button = function (label, className, onClick) {
      var b = node("button", className, label);
      b.onclick = onClick;
      row.appendChild(b);
    };
    if (hasTask) {
      button("✓ Đã đăng", "done", function () { status("Đã ghi nhận. Đang chuyển bài tiếp…", "ok"); send("done"); });
      button("Bỏ qua", "", function () { send("skip"); });
    }
    if (loginMode) button("✓ Đã đăng nhập xong", "done", function () { connected(); });
    if (TASK.fill) button("Điền lại", "", function () { run(true); });
    if (TASK.caption) button("Sao chép nội dung", "", copyCaption);
    min.onclick = function () { body.classList.toggle("hidden"); };

    document.documentElement.appendChild(host);
    ui = { root: root, status: statusLine };
    status(TASK.fill ? "Đang chờ trang tải xong…" : loginMode ? "Đang chờ bạn đăng nhập…" : "");
    // Facebook and YouTube are single-page apps that may drop foreign nodes: put it back.
    setInterval(function () { if (!host.isConnected) document.documentElement.appendChild(host); }, 1500);
  }

  // ---- shared -------------------------------------------------------------------------------
  var AUTO = !!TASK.auto;
  var KEY = "vdpost:" + TASK.taskId;

  function findButton(root, re) {
    var els = root.querySelectorAll('[role="button"], button');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var label = (el.getAttribute("aria-label") || "").trim();
      var text = (el.textContent || "").trim();
      if ((re.test(label) || re.test(text)) && visible(el)) return el;
    }
    return null;
  }
  function enabled(el) {
    if (!el || el.disabled) return false;
    if (el.getAttribute("aria-disabled") === "true" || el.getAttribute("data-disabled") === "true") return false;
    var cls = typeof el.className === "string" ? el.className : "";
    return !/--disabled|(^|\s)(is-)?disabled(\s|$)/i.test(cls);
  }
  /** A full pointer press (down, up, click) at the element's centre: some React handlers ignore a bare click(). */
  function realClick(el) {
    var rect = el.getBoundingClientRect();
    var init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
    };
    try { el.dispatchEvent(new PointerEvent("pointerover", init)); } catch (e) { /* no PointerEvent */ }
    try { el.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (e) { /* no PointerEvent */ }
    el.dispatchEvent(new MouseEvent("mousedown", init));
    init.buttons = 0;
    try { el.dispatchEvent(new PointerEvent("pointerup", init)); } catch (e) { /* no PointerEvent */ }
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.dispatchEvent(new MouseEvent("click", init));
  }
  function humanPause() {
    return sleep(1200 + Math.random() * 2500);
  }
  function markSubmitted() {
    try { sessionStorage.setItem(KEY, SCHEDULE_AT ? "submitted-scheduled" : "submitted"); } catch (e) { /* storage blocked */ }
  }

  // ---- Studio scheduling (TikTok / YouTube): the platform posts at the time, not us ----------
  // A failure is reported as "studio-schedule: …" and the app falls back to posting on time itself.
  // Studio pickers step in 5 (TikTok) or 15 (YouTube) minutes: round up once, the same on every page.
  var SCHEDULE_AT = TASK.scheduleAt ? roundUp(Number(TASK.scheduleAt), TASK.platform === "youtube" ? 15 : 5) : 0;

  function scheduleFail(message) {
    return fail("studio-schedule: " + message);
  }
  function scheduledDone() {
    send("done", "scheduled:" + SCHEDULE_AT);
  }
  /** Round up to the picker's step (minutes). */
  function roundUp(ms, stepMinutes) {
    var step = stepMinutes * 60 * 1000;
    return Math.ceil(ms / step) * step;
  }
  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }
  /** Smallest visible element whose own text is exactly matched by `re`. */
  function findText(re, root) {
    var els = (root || document).querySelectorAll("label, [role='radio'], [role='tab'], [role='option'], button, span, div, p, li");
    var best = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var text = (el.textContent || "").trim();
      if (text.length > 40 || !re.test(text) || !visible(el)) continue;
      if (!best || best.contains(el)) best = el;
    }
    return best;
  }
  function setInputValue(input, value) {
    var proto = Object.getPrototypeOf(input);
    var setter = Object.getOwnPropertyDescriptor(proto, "value") || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    input.focus();
    if (setter && setter.set) setter.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function pressEnter(el) {
    ["keydown", "keypress", "keyup"].forEach(function (type) {
      el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    });
  }
  function pageLang() {
    return document.documentElement.lang || navigator.language || "en";
  }
  /** Compare dates / times as shown: ignore spaces (incl. narrow no-break) and case. */
  function norm(text) {
    return String(text || "").replace(/\s+/g, "").toLowerCase();
  }
  function plainSpaces(text) {
    return String(text).replace(/[  ]/g, " ");
  }
  /** Visible childless elements whose text matches `re` (calendar days, picker hours / minutes). */
  function textLeaves(root, re) {
    var out = [];
    var els = root.querySelectorAll("span, div, li, p, button, td");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.children.length) continue;
      if (re.test((el.textContent || "").trim()) && visible(el)) out.push(el);
    }
    return out;
  }
  function lastVisible(selector) {
    var els = document.querySelectorAll(selector);
    for (var i = els.length - 1; i >= 0; i--) if (visible(els[i])) return els[i];
    return null;
  }
  /** Not signed in: a background post reports it so the app can ask to reconnect the account. */
  function needLogin(message) {
    return fail(AUTO ? "need-login: " + message : message + " Đăng nhập rồi bấm “Điền lại”.");
  }

  // ---- Facebook (group / profile / page composer) --------------------------------------------
  var OPENER_RE = /bạn viết gì|viết gì đó|bạn đang nghĩ gì|write something|what's on your mind|what’s on your mind|tạo bài viết công khai|create a public post/i;
  var POST_RE = /^(đăng|post|đăng bài)$/i;
  var NEXT_RE = /^(tiếp|next|tiếp tục)$/i;

  // The "Create post" box: a dialog (or a container labelled so) holding a rich textbox.
  // Comment boxes on the page are textboxes too, so a bare textbox is not enough.
  var FB_COMPOSER_SELECTOR = '[role="dialog"], [aria-label="Tạo bài viết"], [aria-label="Create post"], form[method="POST"]';
  function fbComposer() {
    var containers = Array.prototype.slice.call(document.querySelectorAll(FB_COMPOSER_SELECTOR)).reverse();
    for (var i = 0; i < containers.length; i++) {
      var box = containers[i].querySelector('[contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"]');
      if (box && visible(box) && !/bình luận|comment/i.test(box.getAttribute("aria-label") || "")) {
        return { dialog: containers[i], box: box };
      }
    }
    return null;
  }
  /** What the page shows, for the error message when the composer will not open. */
  function fbDiagnose(opener) {
    var count = function (sel) { return document.querySelectorAll(sel).length; };
    return (
      " [dialog=" + count('[role="dialog"]') +
      " textbox=" + count('[contenteditable="true"][role="textbox"]') +
      " lexical=" + count('[data-lexical-editor="true"]') +
      (opener ? " opener=“" + (opener.textContent || "").trim().slice(0, 40) + "” " + opener.tagName.toLowerCase() + "/" + (opener.getAttribute("role") || "") : "") +
      " path=" + location.pathname + "]"
    );
  }
  var fbCurrent = null; // the composer filled in (its container holds the Post button)
  /** A control whose label or visible text matches: Facebook's Post button may carry its text in a
   * child span rather than on the element that has role="button". Returns the clickable ancestor. */
  function fbFindAction(root, re) {
    var els = root.querySelectorAll('[role="button"], button, [aria-label], [tabindex], span');
    var first = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var label = (el.getAttribute("aria-label") || "").trim();
      var text = (el.textContent || "").trim();
      var leafOrControl = el.children.length === 0 || el.getAttribute("role") === "button" || el.tagName === "BUTTON";
      if (!(re.test(label) || (leafOrControl && re.test(text))) || !visible(el)) continue;
      var control = el.closest('[role="button"], button, [tabindex]') || el;
      // Facebook keeps earlier / later steps of the composer in the page (slid aside or under
      // the current one): take the control that is actually on top where it sits.
      if (onTop(control)) return control;
      if (!first) first = control;
    }
    return first;
  }
  /** Is this element what a pointer at its centre would hit (not covered, inside the viewport)? */
  function onTop(el) {
    var rect = el.getBoundingClientRect();
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
    var hit = document.elementFromPoint(x, y);
    return !!hit && (el === hit || el.contains(hit));
  }
  function fbDialogButton(re) {
    var containers = Array.prototype.slice.call(document.querySelectorAll(FB_COMPOSER_SELECTOR)).reverse();
    if (fbCurrent && fbCurrent.dialog.isConnected) containers.unshift(fbCurrent.dialog);
    for (var i = 0; i < containers.length; i++) {
      var found = fbFindAction(containers[i], re);
      if (found) return found;
    }
    return null;
  }
  /** Where "Đăng / Tiếp / Chia sẻ" appears in the composer, for the error message. */
  function fbButtonLabels() {
    var root = fbCurrent && fbCurrent.dialog.isConnected ? fbCurrent.dialog : document;
    var seen = [];
    var els = root.querySelectorAll("*");
    for (var i = 0; i < els.length && seen.length < 8; i++) {
      var el = els[i];
      if (el.tagName === "SPAN" && el.closest('[role="button"], button')) continue; // its button is listed
      var label = (el.getAttribute("aria-label") || "").trim();
      var own = el.children.length === 0 ? (el.textContent || "").trim() : "";
      var hit = /^(đăng|tiếp|tiếp tục|chia sẻ|post|next|share)/i.test(label) ? label : /^(đăng|tiếp|tiếp tục|chia sẻ|post|next|share)$/i.test(own) ? own : "";
      if (!hit) continue;
      var control = el.closest('[role="button"], button, [tabindex]');
      var box = (control || el).getBoundingClientRect();
      seen.push(
        "“" + hit.slice(0, 20) + "” " + el.tagName.toLowerCase() + (el.getAttribute("role") ? "/" + el.getAttribute("role") : "") +
          (control ? (enabled(control) ? "" : " tắt") : " không-nút") +
          " @" + Math.round(box.left) + "," + Math.round(box.top) + " " + Math.round(box.width) + "x" + Math.round(box.height) +
          (control && onTop(control) ? " TRÊN" : " khuất"),
      );
    }
    var dialog = fbCurrent ? fbCurrent.dialog : null;
    return " [" + (dialog ? dialog.tagName.toLowerCase() + "/" + (dialog.getAttribute("role") || dialog.getAttribute("aria-label") || "") : "?") + ": " + (seen.join(" | ") || "không có chữ Đăng/Tiếp") + "]";
  }
  function fbOpener() {
    var els = document.querySelectorAll('[role="button"], [role="link"]');
    for (var i = 0; i < els.length; i++) {
      var text = (els[i].textContent || "").trim();
      if (text.length < 90 && OPENER_RE.test(text) && visible(els[i])) return els[i];
    }
    return null;
  }
  function fbFileInput(dialog) {
    return dialog.querySelector('input[type="file"][accept*="video"]') || dialog.querySelector('input[type="file"]');
  }
  function fbMediaButton(dialog) {
    var els = dialog.querySelectorAll('[role="button"][aria-label], div[aria-label]');
    for (var i = 0; i < els.length; i++) {
      if (/ảnh\/video|photo\/video/i.test(els[i].getAttribute("aria-label") || "")) return els[i];
    }
    return null;
  }

  async function fillFacebook() {
    if (FB_VERIFY_RE.test(location.pathname) || !/(^|;\s*)c_user=\d+/.test(document.cookie)) {
      return needLogin("Tài khoản Facebook chưa đăng nhập.");
    }
    var composer = fbComposer();
    if (!composer) {
      status("Đang mở ô đăng bài…");
      var opener = await waitFor(fbOpener, 25000);
      if (!opener) return fail("Không thấy ô “Bạn viết gì đi…” (chưa vào nhóm, hoặc nhóm không cho đăng?)." + fbDiagnose(null));
      opener.scrollIntoView({ block: "center" });
      await sleep(400);
      realClick(opener);
      composer = await waitFor(fbComposer, 10000);
      if (!composer) {
        // A second try with the plain click some builds still listen to.
        opener.click();
        composer = await waitFor(fbComposer, 10000);
      }
      if (!composer) return fail("Ô đăng bài không mở được." + fbDiagnose(opener));
    }
    fbCurrent = composer;
    await sleep(600);
    if (TASK.caption) {
      status("Đang điền nội dung…");
      var ok = await typeInto(composer.box, TASK.caption, true);
      if (!ok) {
        if (AUTO) return fail("Không điền được nội dung vào ô đăng bài.");
        status("Chưa điền được chữ — bấm “Sao chép nội dung” rồi dán.", "error");
      }
    }
    if (TASK.hasVideo) {
      var input = fbFileInput(composer.dialog);
      if (!input) {
        var media = fbMediaButton(composer.dialog);
        if (media) {
          media.click();
          input = await waitFor(function () { return fbFileInput(composer.dialog); }, 8000);
        }
      }
      if (!input) return fail("Không tìm thấy chỗ gắn video trong ô đăng bài.");
      status("Đang nạp video…");
      setFiles(input, await getFile());
    }
    return true;
  }

  async function publishFacebook() {
    status("Đang chờ video tải xong…");
    var deadline = Date.now() + 15 * 60 * 1000;
    var noButtonSince = Date.now();
    var nextPresses = 0;
    while (Date.now() < deadline) {
      var post = fbDialogButton(POST_RE);
      if (post) noButtonSince = Date.now();
      else if (Date.now() - noButtonSince > 3 * 60 * 1000) {
        return fail("Không thấy nút Đăng trong ô đăng bài." + fbButtonLabels());
      }
      if (post && enabled(post)) {
        markSubmitted();
        await humanPause();
        realClick(post); // Facebook ignores a bare click()
        status("Đang đăng…");
        // Posted once the composer (its Post button) is gone; a video can take a while.
        var gone = await waitFor(function () { return fbDialogButton(POST_RE) ? null : true; }, TASK.hasVideo ? 15 * 60 * 1000 : 120000);
        if (!gone) return fail("Đã bấm Đăng nhưng Facebook chưa xác nhận — kiểm tra lại bài trên Facebook.");
        return send("done");
      }
      var next = !post && fbDialogButton(NEXT_RE);
      if (next && enabled(next)) {
        // Some composers (profile posts with a video) ask "Tiếp" before "Đăng".
        if (++nextPresses > 4) return fail("Bấm “Tiếp” mà Facebook không chuyển sang bước Đăng." + fbButtonLabels());
        await humanPause();
        realClick(next);
        noButtonSince = Date.now();
        // Wait for the next screen; if "Tiếp" is still there after a while, press it again.
        await waitFor(function () { return fbDialogButton(POST_RE) || !next.isConnected || !visible(next) ? true : null; }, 8000);
        continue;
      }
      await sleep(1000);
    }
    fail("Nút Đăng không bật (video chưa tải xong?)." + fbButtonLabels());
  }

  // ---- TikTok Studio --------------------------------------------------------------------------
  async function fillTikTok() {
    if (/login/.test(location.pathname)) return needLogin("Tài khoản TikTok chưa đăng nhập.");
    if (TASK.hasVideo) {
      status("Đang chờ trang tải lên…");
      var input = await waitFor(function () { return document.querySelector('input[type="file"][accept*="video"]') || document.querySelector('input[type="file"]'); }, 45000);
      if (!input) {
        if (/login/.test(location.pathname)) return needLogin("Tài khoản TikTok chưa đăng nhập.");
        return fail("Không thấy chỗ tải video của TikTok.");
      }
      setFiles(input, await getFile());
    }
    if (TASK.caption) {
      status("Đang chờ ô mô tả…");
      var editor = await waitFor(function () {
        return document.querySelector('.public-DraftEditor-content[contenteditable="true"]') ||
          document.querySelector('[data-e2e="caption_container"] [contenteditable="true"]');
      }, 120000);
      if (!editor) return fail("Không thấy ô mô tả của TikTok.");
      await sleep(2000); // TikTok writes the file name in first
      var ok = await typeInto(editor, TASK.caption, true);
      if (!ok && AUTO) return fail("Không điền được mô tả TikTok.");
      if (!ok) status("Chưa điền được chữ — bấm “Sao chép nội dung” rồi dán.", "error");
    }
    return true;
  }

  var TIKTOK_POSTED_RE = /video của bạn đang được tải lên tiktok|video đã được đăng|đã đăng video|your video (is being uploaded|has been uploaded|has been posted)/i;
  var TIKTOK_SCHEDULED_RE = /đã lên lịch|lên lịch thành công|đã được lên lịch|(has been|was|successfully) scheduled/i;

  /** The TikTok time picker: an hour column (00–23) and a minute column (00–55). */
  function tiktokTimeColumns() {
    var groups = [];
    textLeaves(document, /^\d{2}$/).forEach(function (leaf) {
      var col = leaf.parentElement;
      for (var up = 0; up < 4 && col; up++) {
        if (textLeaves(col, /^\d{2}$/).length >= 12) break;
        col = col.parentElement;
      }
      if (!col) return;
      var group = groups.filter(function (g) { return g.col === col; })[0];
      if (!group) groups.push((group = { col: col, values: [] }));
      group.values.push(Number(leaf.textContent.trim()));
    });
    var top = function (g) { return Math.max.apply(null, g.values); };
    var hours = groups.filter(function (g) { return top(g) === 23; })[0];
    var minutes = groups.filter(function (g) { return g !== hours && top(g) >= 55; })[0];
    return hours && minutes ? { hours: hours.col, minutes: minutes.col } : null;
  }
  function leafWithText(root, text) {
    return textLeaves(root, /^\d{1,2}$/).filter(function (el) { return el.textContent.trim() === text; })[0] || null;
  }
  function tiktokScheduleFields() {
    var inputs = Array.prototype.slice.call(document.querySelectorAll("input")).filter(visible);
    var time = inputs.filter(function (i) { return /^\d{1,2}:\d{2}$/.test(i.value); })[0];
    var date = inputs.filter(function (i) { return /^\d{4}-\d{2}-\d{2}$/.test(i.value); })[0];
    return time && date ? { time: time, date: date } : null;
  }
  function calendarDay(calendar, day) {
    var cells = textLeaves(calendar, /^\d{1,2}$/).filter(function (el) {
      if (el.textContent.trim() !== day) return false;
      for (var node = el, up = 0; node && up < 3; up++, node = node.parentElement) {
        var cls = typeof node.className === "string" ? node.className : "";
        if (/disabled|invalid|other-month|not-current|outside/i.test(cls) || node.getAttribute("aria-disabled") === "true") return false;
      }
      return true;
    });
    return cells[0] || null;
  }
  function calendarNextArrow(calendar) {
    var best = null;
    var els = calendar.querySelectorAll("[class*='arrow'], [class*='Arrow'], [class*='next'], [aria-label]");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var label = el.getAttribute("aria-label") || "";
      var cls = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
      if (!visible(el) || !(/arrow|next|right/i.test(cls) || /next|tháng sau|sau/i.test(label))) continue;
      if (!best || el.getBoundingClientRect().left > best.getBoundingClientRect().left) best = el;
    }
    return best;
  }

  /** "When to post" → Schedule, then the date and the time. Returns true or what went wrong. */
  async function setTikTokSchedule() {
    var when = new Date(SCHEDULE_AT);
    var wantDate = when.getFullYear() + "-" + pad2(when.getMonth() + 1) + "-" + pad2(when.getDate());
    var wantTime = pad2(when.getHours()) + ":" + pad2(when.getMinutes());
    var option = await waitFor(function () { return findText(/^(lên lịch|schedule)$/i); }, 20000);
    if (!option) return "không thấy tuỳ chọn Lên lịch";
    option.click();
    var fields = await waitFor(tiktokScheduleFields, 10000);
    if (!fields) return "không thấy ô chọn ngày giờ";

    if (fields.date.value !== wantDate) {
      fields.date.click();
      await sleep(800);
      var calendar = lastVisible("[class*='calendar'], [class*='Calendar'], [role='grid']");
      if (!calendar) return "không mở được lịch chọn ngày";
      if (fields.date.value.slice(0, 7) < wantDate.slice(0, 7)) {
        var next = calendarNextArrow(calendar);
        if (!next) return "không chuyển được sang tháng sau";
        next.click();
        await sleep(700);
      }
      var day = calendarDay(calendar, String(when.getDate()));
      if (!day) return "không chọn được ngày " + when.getDate();
      day.click();
      await sleep(800);
      fields = tiktokScheduleFields() || fields;
    }

    if (fields.time.value !== wantTime) {
      fields.time.click();
      await sleep(800);
      var columns = tiktokTimeColumns();
      if (!columns) return "không mở được bảng chọn giờ";
      var hour = leafWithText(columns.hours, wantTime.slice(0, 2));
      var minute = leafWithText(columns.minutes, wantTime.slice(3));
      if (!hour || !minute) return "không có giờ " + wantTime;
      hour.click();
      await sleep(400);
      minute.click();
      await sleep(800);
      fields = tiktokScheduleFields() || fields;
    }
    if (fields.date.value !== wantDate || fields.time.value !== wantTime) {
      return "TikTok đang để " + fields.date.value + " " + fields.time.value + " thay vì " + wantDate + " " + wantTime;
    }
    return true;
  }

  async function publishTikTok() {
    if (SCHEDULE_AT) {
      status("Đang hẹn giờ trên TikTok Studio…");
      var set = await setTikTokSchedule();
      if (set !== true) return scheduleFail(set);
    }
    status("Đang chờ video tải lên xong…");
    var post = await waitFor(function () {
      var b = document.querySelector('[data-e2e="post_video_button"]') || findButton(document, /^(đăng|post|lên lịch|schedule)$/i);
      return b && enabled(b) ? b : null;
    }, 15 * 60 * 1000);
    if (!post) return fail("Nút Đăng của TikTok không bật (video chưa tải xong?).");
    markSubmitted();
    await humanPause();
    post.click();
    status(SCHEDULE_AT ? "Đang lên lịch…" : "Đang đăng…");
    var ok = await waitFor(function () {
      // TikTok sometimes asks once more after its content check.
      var again = findButton(document, /^(đăng ngay|post now)$/i);
      if (again && enabled(again) && again !== post) {
        again.click();
        return null;
      }
      if (/\/content/.test(location.pathname)) return true;
      var text = document.body ? document.body.innerText : "";
      return (SCHEDULE_AT ? TIKTOK_SCHEDULED_RE : TIKTOK_POSTED_RE).test(text) ? true : null;
    }, 180000);
    if (!ok) return fail("Đã bấm " + (SCHEDULE_AT ? "Lên lịch" : "Đăng") + " nhưng TikTok chưa xác nhận — kiểm tra lại.");
    if (SCHEDULE_AT) scheduledDone();
    else send("done");
  }

  // ---- YouTube Studio -------------------------------------------------------------------------
  async function fillYouTube() {
    if (/accounts\.google\.com/.test(location.hostname)) return needLogin("Tài khoản YouTube chưa đăng nhập.");
    if (location.hostname !== "studio.youtube.com") {
      status("Đang chuyển sang YouTube Studio…");
      return "wait"; // youtube.com/upload redirects to Studio; the script runs again there
    }
    if (TASK.hasVideo) {
      status("Đang chờ hộp tải lên…");
      var input = await waitFor(function () { return document.querySelector('ytcp-uploads-file-picker input[type="file"]') || document.querySelector('input[type="file"]'); }, 45000);
      if (!input) return fail("Không thấy hộp tải lên của YouTube.");
      setFiles(input, await getFile());
    }
    if (TASK.caption) {
      var lines = TASK.caption.split("\n");
      var title = lines[0].slice(0, 100);
      var rest = lines.slice(1).join("\n").trim();
      status("Đang chờ ô tiêu đề…");
      var titleBox = await waitFor(function () { return document.querySelector("#title-textarea #textbox"); }, 120000);
      if (!titleBox) return fail("Không thấy ô tiêu đề của YouTube.");
      await sleep(1500);
      await typeInto(titleBox, title, true);
      var desc = document.querySelector("#description-textarea #textbox");
      if (desc && rest) await typeInto(desc, rest, true);
    }
    return true;
  }

  /** Visibility step → Schedule: type the date and time the way Studio shows them, then check. */
  async function setYouTubeSchedule() {
    var when = new Date(SCHEDULE_AT);
    var lang = pageLang();
    var dateText = plainSpaces(when.toLocaleDateString(lang, { day: "numeric", month: "short", year: "numeric" }));
    var timeText = plainSpaces(when.toLocaleTimeString(lang, { hour: "numeric", minute: "2-digit" }));
    var expand = await waitFor(function () {
      var b = document.querySelector("#second-container-expand-button");
      return b && visible(b) ? b : null;
    }, 30000);
    if (!expand) return "không thấy mục Lên lịch";
    expand.click();
    var trigger = await waitFor(function () {
      var t = document.querySelector("#datepicker-trigger");
      return t && visible(t) ? t : null;
    }, 10000);
    if (!trigger) return "không thấy ô chọn ngày";
    trigger.click();
    var dateInput = await waitFor(function () {
      var i = document.querySelector("ytcp-date-picker tp-yt-paper-input input") || document.querySelector("ytcp-date-picker input");
      return i && visible(i) ? i : null;
    }, 8000);
    if (!dateInput) return "không mở được lịch chọn ngày";
    setInputValue(dateInput, dateText);
    pressEnter(dateInput);
    await sleep(1000);
    var timeInput = document.querySelector("#time-of-day-container input");
    if (!timeInput) return "không thấy ô giờ";
    setInputValue(timeInput, timeText);
    pressEnter(timeInput);
    await sleep(1000);
    var shownDate = (trigger.textContent || "").trim();
    if (norm(shownDate) !== norm(dateText) || norm(timeInput.value) !== norm(timeText)) {
      return "YouTube đang để " + shownDate + " " + timeInput.value + " thay vì " + dateText + " " + timeText;
    }
    return true;
  }

  async function publishYouTube() {
    status("Đang thiết lập video…");
    var kids = await waitFor(function () { return document.querySelector('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'); }, 60000);
    if (kids) kids.click();
    for (var step = 0; step < 3; step++) {
      var next = await waitFor(function () {
        var b = document.querySelector("ytcp-uploads-dialog #next-button") || document.querySelector("#next-button");
        return b && enabled(b) ? b : null;
      }, 5 * 60 * 1000);
      if (!next) return fail("Không qua được bước tiếp theo của YouTube.");
      next.click();
      await sleep(1800);
    }
    if (SCHEDULE_AT) {
      status("Đang hẹn giờ trên YouTube Studio…");
      var set = await setYouTubeSchedule();
      if (set !== true) return scheduleFail(set);
    } else {
      var pub = await waitFor(function () { return document.querySelector('tp-yt-paper-radio-button[name="PUBLIC"]'); }, 60000);
      if (!pub) return fail("Không thấy bước Chế độ hiển thị của YouTube.");
      pub.click();
    }
    await sleep(800);
    var publish = await waitFor(function () {
      var b = document.querySelector("ytcp-uploads-dialog #done-button") || document.querySelector("#done-button");
      return b && enabled(b) ? b : null;
    }, 15 * 60 * 1000);
    if (!publish) return fail("Nút Xuất bản không bật (video chưa tải xong?).");
    markSubmitted();
    await humanPause();
    publish.click();
    status(SCHEDULE_AT ? "Đang lên lịch…" : "Đang xuất bản…");
    var ok = await waitFor(function () {
      if (document.querySelector("ytcp-video-share-dialog, ytcp-uploads-still-processing-dialog")) return true;
      var dialog = document.querySelector("ytcp-uploads-dialog tp-yt-paper-dialog");
      return !dialog || !visible(dialog) ? true : null;
    }, 180000);
    if (!ok) return fail("Đã bấm " + (SCHEDULE_AT ? "Lên lịch" : "Xuất bản") + " nhưng YouTube chưa xác nhận — kiểm tra lại.");
    if (SCHEDULE_AT) scheduledDone();
    else send("done");
  }

  // ---- Zalo -----------------------------------------------------------------------------------
  async function fillZalo() {
    if (AUTO) return fail("Zalo chưa hỗ trợ đăng tự động.");
    status("Mở nhóm cần đăng, bấm “Sao chép nội dung” rồi dán vào ô chat. Video: kéo file vào cửa sổ.");
    return "wait";
  }

  // ---- run ------------------------------------------------------------------------------------
  function fail(message) {
    status(message, "error");
    send("error", message);
    return false;
  }
  function filled(extra) {
    status("Đã điền xong. " + (extra || "Kiểm tra rồi bấm nút Đăng của trang."), "ok");
    send("filled");
  }

  var running = false;
  async function run(force) {
    if (running || !TASK.fill) return;
    try {
      if (!force && sessionStorage.getItem(KEY)) {
        status("Bài này đã điền ở trang này. Bấm “Điền lại” nếu cần.");
        return;
      }
    } catch (e) { /* storage blocked */ }
    running = true;
    try {
      var platform = TASK.platform;
      var result =
        platform === "facebook" ? await fillFacebook()
        : platform === "tiktok" ? await fillTikTok()
        : platform === "youtube" ? await fillYouTube()
        : await fillZalo();
      if (result !== true) return; // failed (reported) or waiting for a redirect
      try { sessionStorage.setItem(KEY, "filled"); } catch (e) { /* storage blocked */ }
      if (!AUTO) {
        filled(platform === "youtube" ? "Còn chọn “Không dành cho trẻ em” rồi bấm Tiếp → Xuất bản." : "");
        return;
      }
      send("filled");
      if (platform === "facebook") await publishFacebook();
      else if (platform === "tiktok") await publishTikTok();
      else if (platform === "youtube") await publishYouTube();
    } catch (error) {
      fail("Lỗi: " + (error && error.message ? error.message : error));
    } finally {
      running = false;
    }
  }

  // ---- login: tell the app once the account is signed in; it closes this window ----------------
  var reported = false;
  function connected() {
    if (reported) return;
    reported = true;
    status("Đã kết nối tài khoản.", "ok");
    send("logged-in");
  }
  // Signed in or out is told by where the site sends us: a signed-out visitor of the upload /
  // chat page is redirected to the sign-in page (Google accounts, id.zalo.me, /login).
  var FB_VERIFY_RE = /\/(login|checkpoint|two_step_verification|two_factor|auth_platform|recover|confirmemail|device-based)/;
  function signedIn(waited) {
    // Still on the Studio / chat page a few seconds after it loaded: not sent to sign in.
    var settled = waited > 6000 && document.readyState === "complete";
    if (TASK.platform === "facebook") {
      // c_user is set as soon as the password is accepted, before any security check
      // (checkpoint, two-step, "was this you"): only a normal Facebook page counts.
      return (
        /(^|;\s*)c_user=\d+/.test(document.cookie) &&
        !FB_VERIFY_RE.test(location.pathname) &&
        !document.querySelector('input[name="pass"], input[name="approvals_code"]') &&
        !!document.querySelector('[role="navigation"]') &&
        !!document.querySelector('[role="main"], [role="feed"]')
      );
    }
    if (TASK.platform === "youtube") return location.hostname === "studio.youtube.com";
    if (TASK.platform === "tiktok") return settled && /tiktokstudio/.test(location.pathname) && !/login/.test(location.pathname);
    if (TASK.platform === "zalo") return settled && location.hostname === "chat.zalo.me" && !/login/.test(location.pathname);
    return false;
  }
  function signedOutPage() {
    if (TASK.platform === "facebook") return FB_VERIFY_RE.test(location.pathname) || !!document.querySelector('input[name="pass"]');
    if (TASK.platform === "youtube") return /accounts\.google\.com/.test(location.hostname);
    if (TASK.platform === "tiktok") return /login/.test(location.pathname);
    if (TASK.platform === "zalo") return /^id\.zalo\.me$/.test(location.hostname) || /login/.test(location.pathname);
    return false;
  }
  /** Connection check: report signed in / out once the site has settled, then the window closes. */
  function probe() {
    var started = Date.now();
    var timer = setInterval(function () {
      var waited = Date.now() - started;
      try {
        if (signedIn(waited)) {
          clearInterval(timer);
          send("logged-in", "probe");
        } else if (waited > 4000 && signedOutPage()) {
          clearInterval(timer);
          send("signed-out", "probe");
        } else if (waited > 25000) {
          clearInterval(timer);
          send("probe-unknown", "probe");
        }
      } catch (e) { /* page still building */ }
    }, 1000);
  }
  function watchLogin() {
    var started = Date.now();
    var timer = setInterval(function () {
      if (reported || Date.now() - started > 15 * 60 * 1000) return clearInterval(timer);
      try {
        if (signedIn(Date.now() - started)) {
          clearInterval(timer);
          // Let the site finish its redirect so the session cookies are saved before closing.
          setTimeout(connected, 2500);
        }
      } catch (e) { /* page still building */ }
    }, 1000);
  }

  function start() {
    send("page", location.hostname + location.pathname);
    if (TASK.probe) return probe();
    if (AUTO) {
      // The page moved on after we pressed Post (TikTok opens its post list): that was the post.
      var submitted = "";
      try { submitted = sessionStorage.getItem(KEY) || ""; } catch (e) { /* storage blocked */ }
      if (submitted.indexOf("submitted") === 0) {
        setTimeout(function () {
          if (submitted === "submitted-scheduled") scheduledDone();
          else send("done");
        }, 1500);
        return;
      }
      setTimeout(function () { run(false); }, 3000);
      return;
    }
    try {
      mountOverlay();
    } catch (e) { /* the panel is a convenience; the work below must still run */ }
    if (TASK.note && !TASK.fill) return; // only opened to look at something
    if (!TASK.fill && !TASK.taskId) {
      // Already signed in (window reopened)? Wait a moment so a stale page doesn't count.
      setTimeout(watchLogin, 1500);
      return;
    }
    setTimeout(function () { run(false); }, 2500);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
