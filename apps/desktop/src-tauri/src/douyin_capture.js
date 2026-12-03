// Injected into the Douyin page opened by douyin_reader.rs (never into the app window): a
// creator page (MODE "creator") or a video search page (MODE "search"). It watches the page's
// own requests for the post list (and the creator profile), keeps only the fields the backend
// scores on, scrolls for more until it has enough, then hands the result back through
// document.title in acknowledged chunks ("VDCAP|..."), so the Douyin page never gets access to
// the app's commands.
(function () {
  if (window.__vdCapture) return;
  var WANT = Number("__VD_MAX_ITEMS__") || 40;
  var MODE = "__VD_MODE__" === "search" ? "search" : "creator";
  var POST_RE = /\/aweme\/v1\/web\/aweme\/post\//;
  var PROFILE_RE = /\/aweme\/v1\/web\/user\/profile\/other\//;
  var SEARCH_RE = /\/aweme\/v1\/web\/(general\/)?search\/(item|single|stream)\//;
  function watched(url) {
    return MODE === "search" ? SEARCH_RE.test(url) : POST_RE.test(url) || PROFILE_RE.test(url);
  }
  var state = { items: {}, order: [], hasMore: true, profile: null, lastData: Date.now(), started: Date.now(), sent: false };
  window.__vdCapture = state;

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function cover(video) {
    if (!video) return "";
    var keys = ["origin_cover", "cover", "dynamic_cover"];
    for (var i = 0; i < keys.length; i++) {
      var c = video[keys[i]];
      if (c && c.url_list && c.url_list.length) return String(c.url_list[0]);
    }
    return "";
  }

  function onPosts(data) {
    if (!data || typeof data !== "object") return;
    addAwemes(data.aweme_list || []);
    state.hasMore = !!data.has_more;
    state.lastData = Date.now();
  }

  // Search results: {data: [{type, aweme_info}, ...], has_more} (cards without a video are skipped).
  function onSearch(data) {
    if (!data || typeof data !== "object") return;
    var list = [];
    var entries = Array.isArray(data.data) ? data.data : [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i] || {};
      if (e.aweme_info) list.push(e.aweme_info);
    }
    if (Array.isArray(data.aweme_list)) list = list.concat(data.aweme_list);
    addAwemes(list);
    state.hasMore = !!data.has_more;
    state.lastData = Date.now();
  }

  function addAwemes(list) {
    for (var i = 0; i < list.length; i++) {
      var a = list[i] || {};
      var id = String(a.aweme_id || "");
      if (!id || state.items[id]) continue;
      var s = a.statistics || {};
      var au = a.author || {};
      var v = a.video || {};
      state.items[id] = {
        aweme_id: id,
        desc: String(a.desc || a.preview_title || "").slice(0, 600),
        create_time: num(a.create_time),
        duration: num(a.duration || v.duration),
        is_top: a.is_top ? 1 : 0,
        aweme_type: num(a.aweme_type),
        images: a.images && a.images.length ? a.images.length : 0,
        statistics: {
          play_count: num(s.play_count),
          digg_count: num(s.digg_count),
          comment_count: num(s.comment_count),
          share_count: num(s.share_count),
          collect_count: num(s.collect_count),
        },
        author: { nickname: String(au.nickname || ""), sec_uid: String(au.sec_uid || ""), uid: String(au.uid || ""), follower_count: num(au.follower_count) },
        video: { cover: { url_list: [cover(v)] } },
      };
      state.order.push(id);
    }
  }

  function onProfile(data) {
    var u = data && data.user;
    if (!u) return;
    state.profile = { nickname: String(u.nickname || ""), sec_uid: String(u.sec_uid || ""), follower_count: num(u.follower_count), aweme_count: num(u.aweme_count) };
    state.lastData = Date.now();
  }

  function route(url, body) {
    try {
      var data = typeof body === "string" ? JSON.parse(body) : body;
      if (MODE === "search") onSearch(data);
      else if (POST_RE.test(url)) onPosts(data);
      else if (PROFILE_RE.test(url)) onProfile(data);
    } catch (e) {}
  }

  var open = XMLHttpRequest.prototype.open;
  var send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__vdUrl = String(url || "");
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    var xhr = this;
    if (watched(xhr.__vdUrl || "")) {
      xhr.addEventListener("load", function () {
        var body = null;
        try {
          body = xhr.responseType === "json" ? xhr.response : xhr.responseText;
        } catch (e) {}
        if (body) route(xhr.__vdUrl, body);
      });
    }
    return send.apply(this, arguments);
  };
  if (window.fetch) {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      var p = origFetch.apply(this, arguments);
      if (watched(url)) {
        p.then(function (res) {
          res.clone().text().then(function (t) { route(url, t); }, function () {});
        }, function () {});
      }
      return p;
    };
  }

  function blocked() {
    if (document.querySelector("#captcha_container, .captcha_verify_container, iframe[src*='verify']")) return "verify";
    if (/验证码中间页/.test(document.title || "")) return "verify";
    var text = (document.body && document.body.innerText) || "";
    if (/用户不存在|账号已注销|该账号已被封禁/.test(text)) return "missing";
    return "";
  }

  // ---- hand-off through document.title, one acknowledged chunk at a time -------------
  // WebKit keeps at most 1024 characters of a title: stay well below with the prefix.
  var CHUNK = 900;
  var chunks = [];
  var acked = -1;
  var resendTimer = null;
  function emit(i) {
    if (!state.sent) return;
    document.title = "VDCAP|" + i + "|" + chunks.length + "|" + chunks[i].length + "|" + chunks[i];
    clearTimeout(resendTimer);
    resendTimer = setTimeout(function () { if (acked < i) emit(i); }, 1500);
  }
  window.__vdAck = function (i) {
    if (i <= acked) return;
    acked = i;
    if (i + 1 < chunks.length) emit(i + 1);
    else clearTimeout(resendTimer);
  };
  function finish(status) {
    if (state.sent) return;
    state.sent = true;
    var items = state.order.map(function (id) { return state.items[id]; });
    var hit = document.querySelector("#captcha_container, .captcha_verify_container, iframe[src*='verify']");
    var diag = {
      title: String(document.title || "").slice(0, 120),
      text: ((document.body && document.body.innerText) || "").replace(/\s+/g, " ").slice(0, 400),
      hit: hit ? (hit.id || hit.className || hit.getAttribute("src") || hit.tagName).toString().slice(0, 200) : "",
      seconds: Math.round((Date.now() - state.started) / 1000),
    };
    var payload = JSON.stringify({ status: status, url: location.href, profile: state.profile, has_more: state.hasMore, items: items, diag: diag });
    var encoded = encodeURIComponent(payload);
    chunks = [];
    for (var i = 0; i < encoded.length; i += CHUNK) chunks.push(encoded.slice(i, i + CHUNK));
    if (!chunks.length) chunks.push("");
    emit(0);
  }

  // ---- drive the page: scroll for more posts, decide when we are done ------------------
  var tick = setInterval(function () {
    if (state.sent) return clearInterval(tick);
    var now = Date.now();
    var count = state.order.length;
    var why = blocked();
    if (why && (count === 0 || why === "missing") && now - state.started > 12000) return finish(why);
    if (count >= WANT || (count > 0 && !state.hasMore)) return finish("ok");
    if (count > 0) {
      var list = document.querySelector("[data-e2e='user-post-list']") || document.scrollingElement || document.body;
      window.scrollTo(0, document.body.scrollHeight);
      if (list && list.scrollIntoView) {
        var last = list.querySelector("li:last-child");
        if (last) last.scrollIntoView({ block: "end" });
      }
      if (now - state.lastData > 8000) return finish("ok");
    } else if (now - state.started > 25000) {
      return finish(why || "empty");
    }
  }, 1000);
})();
