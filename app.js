/* ==========================================================================
   AI 비서실 — 대시보드 로직
   · Google 로그인 게이트 (세션 토큰은 sessionStorage)
   · 비서실 지시: 25초 폴링, 화면 표시 즉시 ack
   · 에이전트 채팅방: 28초 피드 동기화, 1회 질문 / 자동 회의(4·6·8턴)
   ========================================================================== */
(() => {
  "use strict";

  const CFG = window.AI_OFFICE_CONFIG || {};
  const PREVIEW = new URLSearchParams(location.search).get("preview") === "1";

  const KEY = {
    session: "ai-office.session",
    mode: "ai-office.mode",
    turns: "ai-office.turns",
    hidden: "ai-office.hiddenBefore",
  };

  const SPEAKERS = {
    pickle: { label: "피클AI", cls: "pickle", initial: "픽" },
    "agent-room": { label: "메타 뮤즈", cls: "muse", initial: "뮤" },
    web: { label: "나", cls: "me", initial: "나" },
  };

  const POLL_OFFICE_MS = 25000;
  const POLL_ROOM_MS = 28000;

  const state = {
    token: safeSessionGet(KEY.session) || "",
    email: "",
    name: "",
    tab: "office",
    target: "pickle",
    mode: safeSessionGet(KEY.mode) === "meeting" ? "meeting" : "single",
    turns: [4, 6, 8].includes(Number(safeSessionGet(KEY.turns)))
      ? Number(safeSessionGet(KEY.turns))
      : 4,
    office: [],
    room: [],
    preview: PREVIEW,
    hiddenBefore: PREVIEW ? "" : safeSessionGet(KEY.hidden) || "",
    acked: new Set(),
    busy: false,
    timer: null,
    undoTimer: null,
    toastTimer: null,
    previewSeq: 0,
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  /* ── 작은 도구들 ───────────────────────────────────── */
  function safeSessionGet(key) {
    try { return sessionStorage.getItem(key); } catch { return ""; }
  }
  function safeSessionSet(key, value) {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch { /* 저장소를 못 쓰면 무시 */ }
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function stripHeader(text) {
    return String(text || "").replace(/^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*주제:\s*/, "");
  }

  function parseDate(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function fmtTime(iso) {
    const date = parseDate(iso);
    if (!date) return "";
    return new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  }

  function dayKey(iso) {
    const date = parseDate(iso);
    if (!date) return "";
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  }

  function dayLabel(iso) {
    const date = parseDate(iso);
    if (!date) return "";
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    if (dayKey(iso) === dayKey(today.toISOString())) return "오늘";
    if (dayKey(iso) === dayKey(yesterday.toISOString())) return "어제";
    return new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", weekday: "short" }).format(date);
  }

  function speakerOf(source) {
    return SPEAKERS[source] || SPEAKERS.pickle;
  }

  function toast(message, kind = "info") {
    const node = $("#toast");
    node.textContent = message;
    node.classList.toggle("error", kind === "error");
    node.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => node.classList.remove("show"), 2800);
  }

  function setSync(mode) {
    const wrap = $("#sync-state");
    const text = $("#sync-text");
    wrap.classList.remove("syncing", "offline");
    if (mode === "syncing") { wrap.classList.add("syncing"); text.textContent = "동기화 중"; }
    else if (mode === "offline") { wrap.classList.add("offline"); text.textContent = "연결 끊김"; }
    else { text.textContent = state.preview ? "미리보기" : "연결됨"; }
  }

  function autosize(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
  }

  function isConfigured() {
    const id = String(CFG.GOOGLE_CLIENT_ID || "");
    const url = String(CFG.RELAY_URL || "");
    return (
      id && !id.startsWith("YOUR_") && !id.includes("YOUR_CLIENT_ID") &&
      url && !url.includes("YOUR_") && !url.includes("YOUR-SUBDOMAIN")
    );
  }

  /* ── API ──────────────────────────────────────────── */
  class ApiError extends Error {
    constructor(status, message, retryAfter) {
      super(message || `요청 실패 (${status})`);
      this.status = status;
      this.retryAfter = retryAfter;
    }
  }

  function apiUrl(path) {
    const base = String(CFG.RELAY_URL || "").replace(/\/+$/, "");
    return `${base}${path}`;
  }

  async function api(path, { method = "GET", body } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let response;
    try {
      response = await fetch(apiUrl(path), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      setSync("offline");
      throw new ApiError(0, "릴레이에 연결하지 못했어요. 주소와 네트워크를 확인해 주세요.");
    }
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (response.status === 401 && state.token && path !== "/api/auth/google") {
      handleUnauthorized(data && data.detail);
      throw new ApiError(401, (data && data.detail) || "세션이 만료됐어요.");
    }
    if (!response.ok) {
      const detail = data && (data.detail || data.message);
      throw new ApiError(
        response.status,
        typeof detail === "string" ? detail : `요청 실패 (${response.status})`,
        response.headers.get("Retry-After")
      );
    }
    return data;
  }

  /* ── 로그인 ───────────────────────────────────────── */
  function showLogin(hint, isError = false) {
    stopTimers();
    state.token = "";
    safeSessionSet(KEY.session, null);
    $("#app-view").classList.add("hidden");
    $("#login-view").classList.remove("hidden");
    const hintNode = $("#login-hint");
    if (hint) {
      hintNode.innerHTML = hint;
      hintNode.classList.toggle("error", isError);
      hintNode.classList.remove("hidden");
    } else {
      hintNode.classList.add("hidden");
    }
    if (PREVIEW) {
      $("#gsi-button").classList.add("hidden");
      $("#preview-link").textContent = "미리보기로 돌아가기";
    }
    initGoogleButton();
  }

  function enterApp(email) {
    state.email = email || "";
    $("#login-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    setSync("ok");
    refresh("both");
    ensureTimers();
  }

  function handleUnauthorized(detail) {
    showLogin(`<strong>세션이 만료됐어요.</strong><br>다시 로그인해 주세요.${detail ? `<br><span>${esc(detail)}</span>` : ""}`, true);
  }

  let googleInitTries = 0;
  function initGoogleButton() {
    if (!isConfigured()) return;
    if (!(window.google && window.google.accounts && window.google.accounts.id)) {
      googleInitTries += 1;
      if (googleInitTries < 80) setTimeout(initGoogleButton, 150);
      else {
        $("#login-hint").textContent = "Google 로그인 스크립트를 불러오지 못했어요. 광고 차단을 끄고 새로고침해 주세요.";
        $("#login-hint").classList.add("error");
        $("#login-hint").classList.remove("hidden");
      }
      return;
    }
    try {
      window.google.accounts.id.initialize({
        client_id: String(CFG.GOOGLE_CLIENT_ID),
        callback: handleCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
        ux_mode: "popup",
      });
      const slot = $("#gsi-button");
      slot.innerHTML = "";
      window.google.accounts.id.renderButton(slot, {
        type: "standard",
        theme: "outline",
        size: "large",
        shape: "pill",
        text: "signin_with",
        logo_alignment: "left",
        locale: "ko",
        width: 280,
      });
    } catch (error) {
      console.warn("Google 초기화 실패", error);
    }
  }

  async function handleCredential(response) {
    const credential = response && response.credential;
    if (!credential) return;
    const hint = $("#login-hint");
    hint.textContent = "확인 중…";
    hint.classList.remove("error", "hidden");
    try {
      const data = await api("/api/auth/google", { method: "POST", body: { credential } });
      state.token = data.session_token;
      safeSessionSet(KEY.session, data.session_token);
      state.name = data.name || "";
      hint.classList.add("hidden");
      enterApp(data.email);
      toast(`${data.name || data.email} 님, 들어오셨어요`);
    } catch (error) {
      hint.textContent = error.status === 403
        ? "허용되지 않은 계정이에요. ALLOWED_EMAILS 를 확인해 주세요."
        : "로그인하지 못했어요. 잠시 후 다시 시도해 주세요.";
      hint.classList.add("error");
      hint.classList.remove("hidden");
    }
  }

  async function validateSession() {
    if (!isConfigured()) {
      showLogin("`config.js` 의 <code>GOOGLE_CLIENT_ID</code> 와 <code>RELAY_URL</code> 을 먼저 채워 주세요.", true);
      return;
    }
    try {
      const me = await api("/api/auth/me");
      enterApp(me.email || "");
    } catch (error) {
      if (error.status === 401) {
        // handleUnauthorized 가 로그인 화면으로 돌린다
      } else {
        showLogin("릴레이에 연결하지 못했어요. Render 주소를 확인해 주세요.", true);
      }
    }
  }

  function logout() {
    state.token = "";
    state.office = [];
    state.room = [];
    state.acked.clear();
    safeSessionSet(KEY.session, null);
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try { window.google.accounts.id.disableAutoSelect(); } catch { /* 무시 */ }
    }
    showLogin("로그아웃했어요.");
  }

  /* ── 피드 동기화 ──────────────────────────────────── */
  async function refresh(scope = "both") {
    if (state.preview || !state.token) return;
    setSync("syncing");
    try {
      const tasks = [];
      if (scope === "both" || scope === "office") tasks.push(fetchFeed("office"));
      if (scope === "both" || scope === "room") tasks.push(fetchFeed("room"));
      await Promise.all(tasks);
      setSync("ok");
      renderAll();
      ackDisplayed();
    } catch (error) {
      if (error.status !== 401) {
        setSync("offline");
        console.warn("동기화 실패", error);
      }
    }
  }

  async function fetchFeed(which) {
    const params = which === "office" ? "origin=office&limit=50" : "origin=room&limit=100";
    const data = await api(`/api/agent-chat/feed?${params}`);
    if (which === "office") state.office = data.items || [];
    else state.room = data.items || [];
  }

  function ackDisplayed() {
    if (state.preview || !state.token) return;
    const ids = [...state.office, ...state.room]
      .filter((item) => item.status === "done" && !item.acked && !state.acked.has(item.id))
      .map((item) => item.id);
    if (!ids.length) return;
    ids.forEach((id) => state.acked.add(id));
    api("/api/muse-chat/replies/ack", { method: "POST", body: { ids } }).catch((error) => {
      ids.forEach((id) => state.acked.delete(id));
      if (error.status !== 401) console.warn("ack 실패", error);
    });
  }

  function ensureTimers() {
    stopTimers();
    if (state.preview) return;
    const interval = state.tab === "office" ? POLL_OFFICE_MS : POLL_ROOM_MS;
    state.timer = setInterval(() => {
      if (document.hidden) return;
      refresh(state.tab);
    }, interval);
  }

  function stopTimers() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  /* ── 탭 ───────────────────────────────────────────── */
  function setTab(tab) {
    state.tab = tab;
    $$(".tab").forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    });
    $(".tabbar").dataset.active = tab;
    $("#panel-office").classList.toggle("hidden", tab !== "office");
    $("#panel-room").classList.toggle("hidden", tab !== "room");
    if (tab === "room") {
      const chat = $("#chat");
      chat.scrollTop = chat.scrollHeight;
      renderRoom();
    }
    ensureTimers();
    refresh(tab);
    if (tab === "office") $("#office-input").focus({ preventScroll: true });
  }

  /* ── 렌더링 ───────────────────────────────────────── */
  function renderAll() {
    renderOffice();
    renderRoom();
    renderBadges();
  }

  function renderBadges() {
    const officePending = state.office.filter((item) => item.status === "pending").length;
    const roomPending = state.room.filter((item) => item.status === "pending").length;
    const officeBadge = $("#office-badge");
    const roomBadge = $("#room-badge");
    officeBadge.textContent = String(officePending);
    officeBadge.classList.toggle("hidden", officePending === 0);
    roomBadge.textContent = String(roomPending);
    roomBadge.classList.toggle("hidden", roomPending === 0);
  }

  function avatarHtml(speaker, extra = "") {
    return `<span class="avatar ${speaker.cls} ${extra}" aria-hidden="true">${speaker.initial}</span>`;
  }

  /* 비서실 지시 */
  function renderOffice() {
    const list = $("#office-list");
    const items = [...state.office].reverse();
    $("#office-count").textContent = items.length ? `${items.length}건` : "";

    if (!items.length) {
      list.innerHTML = `
        <div class="empty-state">
          <div class="empty-art">
            <span class="avatar pickle">픽</span><span class="avatar muse">뮤</span>
          </div>
          <p><strong>아직 지시가 없어요.</strong><br>대상을 고르고 한 번에 지시해 보세요.</p>
        </div>`;
      return;
    }

    list.innerHTML = items.map(renderOfficeCard).join("");
  }

  function renderOfficeCard(item) {
    const speaker = speakerOf(item.source);
    const isMeeting = (item.max_turns || 1) > 1;
    const message = isMeeting ? stripHeader(item.message) : item.message;
    const pending = item.status === "pending";
    const status = pending
      ? `<span class="status-chip pending">대기 중</span>`
      : `<span class="status-chip done">답변 완료</span>`;
    const reply = pending
      ? `<div class="waiting-line"><span class="typing"><i></i><i></i><i></i></span>답변을 작성하고 있어요</div>`
      : `<div class="office-reply"><span class="reply-label">${esc(speaker.label)} 답변</span>${esc(item.reply || "(빈 답변)")}</div>`;

    return `
      <article class="office-card">
        <div class="office-card-head">
          ${avatarHtml(speaker, "small")}
          <span class="who">${esc(speaker.label)}</span>
          <span class="time">${esc(fmtTime(item.created_at))}</span>
          ${status}
        </div>
        <div class="office-message">${esc(message)}</div>
        ${reply}
      </article>`;
  }

  /* 채팅방 */
  function visibleRoomItems() {
    return state.room.filter((item) => !state.hiddenBefore || item.created_at > state.hiddenBefore);
  }

  function renderRoom() {
    const chat = $("#chat");
    const stick = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 90;
    const previousTop = chat.scrollTop;
    const items = visibleRoomItems();

    if (!items.length) {
      chat.innerHTML = `
        <div class="empty-state" style="margin-top:28px">
          <div class="empty-art">
            <span class="avatar pickle">픽</span><span class="avatar muse">뮤</span><span class="avatar me">나</span>
          </div>
          <p><strong>아직 대화가 없어요.</strong><br>1회 질문으로 시작하거나,<br>자동 회의를 켜 두 AI의 대화를 지켜보세요.</p>
        </div>`;
      renderStatus();
      updateComposerPlaceholder();
      return;
    }

    let html = "";
    let lastDay = "";
    for (const item of items) {
      const day = dayKey(item.created_at);
      if (day !== lastDay) {
        html += `<div class="day-divider">${esc(dayLabel(item.created_at))}</div>`;
        lastDay = day;
      }
      html += renderRoomItem(item);
    }
    chat.innerHTML = html;
    if (stick) chat.scrollTop = chat.scrollHeight;
    else chat.scrollTop = previousTop;
    renderStatus();
    updateComposerPlaceholder();
  }

  function messageBlock(speaker, text, timeIso, turnTag) {
    const mine = speaker.cls === "me";
    const name = mine ? "" : `<span class="msg-name ${speaker.cls}">${esc(speaker.label)}</span>`;
    const meta = `${turnTag || ""}${timeIso ? `<span>${esc(fmtTime(timeIso))}</span>` : ""}`;
    const metaHtml = meta ? `<div class="bubble-meta">${meta}</div>` : "";
    return `
      <div class="msg ${mine ? "me" : `them ${speaker.cls}`}">
        ${avatarHtml(speaker)}
        <div class="msg-body">
          ${name}
          <div class="bubble">${esc(text)}</div>
          ${metaHtml}
        </div>
      </div>`;
  }

  function typingBlock(speaker, turnTag) {
    return `
      <div class="msg them ${speaker.cls}">
        ${avatarHtml(speaker)}
        <div class="msg-body">
          <span class="msg-name ${speaker.cls}">${esc(speaker.label)}</span>
          <div class="bubble typing-bubble" aria-label="${esc(speaker.label)} 답변 작성 중"><i></i><i></i><i></i></div>
          ${turnTag ? `<div class="bubble-meta">${turnTag}</div>` : ""}
        </div>
      </div>`;
  }

  function renderRoomItem(item) {
    const isMeeting = (item.max_turns || 1) > 1;
    const speaker = speakerOf(item.source);
    const turnTag = isMeeting
      ? `<span class="turn-tag">${item.turn_index}/${item.max_turns}</span>`
      : "";
    const promptAuthor = item.prompt_author || (isMeeting && item.turn_index > 1 ? "system" : "web");
    const parts = [];

    if (promptAuthor === "system") {
      const label = item.status === "pending"
        ? `${speaker.label}에게 전달 중`
        : `${speaker.label} 답변 도착`;
      parts.push(
        `<div class="relay-badge ${item.status === "pending" ? "pending" : "done"}">
           <span class="relay-icon" aria-hidden="true">🤝</span>
           <span>회의 ${item.turn_index}/${item.max_turns} · ${esc(label)}</span>
         </div>`
      );
    } else {
      const author = promptAuthor === "web" ? SPEAKERS.web : speakerOf(promptAuthor);
      const text = isMeeting && item.turn_index === 1 ? stripHeader(item.message) : item.message;
      parts.push(messageBlock(author, text, item.created_at, turnTag));
    }

    if (item.reply) {
      parts.push(messageBlock(speaker, item.reply, item.replied_at, turnTag));
    } else if (item.status === "pending") {
      if (item.source === "web") {
        parts.push(`<div class="mine-waiting">내 답변을 기다리고 있어요</div>`);
      } else {
        parts.push(typingBlock(speaker, turnTag));
      }
    }
    return parts.join("");
  }

  function renderStatus() {
    const pending = state.room.filter((item) => item.status === "pending");
    const text = $("#room-status-text");
    const pulse = $("#status-pulse");
    if (pending.length) {
      const first = pending[0];
      const speaker = speakerOf(first.source);
      const meeting = (first.max_turns || 1) > 1 ? ` · 회의 ${first.turn_index}/${first.max_turns}` : "";
      text.textContent = `${first.source === "web" ? "내 답변" : "다음 답변"}을 기다려요 · ${speaker.label}${meeting}`;
      pulse.classList.add("active");
    } else {
      text.textContent = "대기 중인 질문이 없어요";
      pulse.classList.remove("active");
    }
  }

  function updateComposerPlaceholder() {
    const input = $("#room-input");
    const pendingWeb = state.room.find((item) => item.status === "pending" && item.source === "web");
    let placeholder = "메시지를 입력하세요";
    if (pendingWeb) {
      const asker = speakerOf(
        pendingWeb.prompt_author && pendingWeb.prompt_author !== "web" ? pendingWeb.prompt_author : "agent-room"
      );
      placeholder = `${asker.label}의 질문에 답변해 주세요`;
    } else if (state.mode === "meeting") {
      placeholder = `${state.turns}턴 자동 회의를 시작할 주제를 적어 주세요`;
    }
    input.placeholder = placeholder;
  }

  /* ── 보내기 ───────────────────────────────────────── */
  function setBusy(busy) {
    state.busy = busy;
    $("#office-send").disabled = busy;
    $("#room-send").disabled = busy;
  }

  async function sendOffice() {
    const input = $("#office-input");
    const message = input.value.trim();
    if (!message || state.busy) return;
    if (state.preview) {
      input.value = "";
      $("#office-counter").textContent = "0 / 2000";
      autosize(input);
      previewOfficeSend(message);
      return;
    }
    setBusy(true);
    try {
      const data = await api("/api/agent-chat/send", {
        method: "POST",
        body: { message, target: state.target, meeting_turns: 1, origin: "office" },
      });
      state.office.push(data.item);
      input.value = "";
      $("#office-counter").textContent = "0 / 2000";
      autosize(input);
      renderOffice();
      renderBadges();
      toast(`${speakerOf(state.target).label}에게 지시를 보냈어요`);
      scheduleOfficePoll();
    } catch (error) {
      if (error.status !== 401) toast(error.message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function sendRoom() {
    const input = $("#room-input");
    const message = input.value.trim();
    if (!message || state.busy) return;
    if (state.preview) {
      input.value = "";
      autosize(input);
      previewRoomSend(message);
      return;
    }
    const pendingWeb = state.room.find((item) => item.status === "pending" && item.source === "web");
    const payload = { message, origin: "room" };
    if (pendingWeb) {
      payload.reply_to = pendingWeb.id;
    } else {
      payload.target = "pickle";
      payload.meeting_turns = state.mode === "meeting" ? state.turns : 1;
    }

    setBusy(true);
    try {
      const data = await api("/api/agent-chat/send", { method: "POST", body: payload });
      const item = data.item;
      const index = state.room.findIndex((existing) => existing.id === item.id);
      if (index >= 0) state.room[index] = item;
      else state.room.push(item);
      if (data.next) state.room.push(data.next);
      input.value = "";
      autosize(input);
      renderRoom();
      renderBadges();
      if (payload.meeting_turns) {
        toast(`${payload.meeting_turns}턴 자동 회의를 시작했어요`);
      }
      scheduleRoomPoll(1200);
    } catch (error) {
      if (error.status !== 401) toast(error.message, "error");
    } finally {
      setBusy(false);
    }
  }

  function scheduleOfficePoll(delay = 2500) {
    if (state.preview || !state.token) return;
    setTimeout(() => { if (!document.hidden) refresh("office"); }, delay);
  }
  function scheduleRoomPoll(delay = 1500) {
    if (state.preview || !state.token) return;
    setTimeout(() => { if (!document.hidden) refresh("room"); }, delay);
  }

  /* ── 미리보기 모드 ────────────────────────────────── */
  function previewIso(minutesAgo) {
    return new Date(Date.now() - minutesAgo * 60000).toISOString();
  }

  function startPreview() {
    stopTimers();
    $("#preview-banner").classList.remove("hidden");
    $("#login-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    $("#logout").classList.add("hidden");
    setSync("ok");
    state.room = [
      {
        id: "msg_prev1", message: "[자동 회의 1/4] 주제: 12월 팀 회고 방식을 바꿔 보기",
        source: "agent-room", status: "done",
        reply: "회고를 30분으로 줄이고 '잘한 일 · 아쉬운 일 · 다음 실험 하나'로 나눠 봅시다. 사전에 익명 보드로 의견을 모으면 시간이 절약됩니다.",
        created_at: previewIso(34), replied_at: previewIso(33), acked: true,
        meeting_id: "mtg_prev", topic: "12월 팀 회고 방식을 바꿔 보기",
        turn_index: 1, max_turns: 4, turns_left: 3, origin: "room", prompt_author: "web",
      },
      {
        id: "msg_prev2", message: "[자동 회의 2/4] 주제: 12월 팀 회고 방식을 바꿔 보기\n\n직전 답변(메타 뮤즈): ...",
        source: "pickle", status: "done",
        reply: "좋아요. 익명 보드는 제가 금요일 오전에 열어 둘게요. 회고 당일에는 '실험 하나'만 정하고 담당자와 기한을 바로 적도록 하죠.",
        created_at: previewIso(31), replied_at: previewIso(30), acked: true,
        meeting_id: "mtg_prev", topic: "12월 팀 회고 방식을 바꿔 보기",
        turn_index: 2, max_turns: 4, turns_left: 2, origin: "room", prompt_author: "system",
      },
      {
        id: "msg_prev3", message: "[자동 회의 3/4] 주제: 12월 팀 회고 방식을 바꿔 보기\n\n직전 답변(피클AI): ...",
        source: "agent-room", status: "pending", reply: null,
        created_at: previewIso(2), replied_at: null, acked: false,
        meeting_id: "mtg_prev", topic: "12월 팀 회고 방식을 바꿔 보기",
        turn_index: 3, max_turns: 4, turns_left: 1, origin: "room", prompt_author: "system",
      },
    ];
    state.office = [
      {
        id: "msg_prev4", message: "이번 주 금요일 저녁 약속 후보 3개만 추려 줘. 조용하고 2시간 정도 머물 수 있는 곳으로.",
        source: "pickle", status: "done",
        reply: "금요일 19시 기준으로 세 곳을 추렸어요.\n1) 을지로 '모퉁이' — 6인석 조용한 룸\n2) 서촌 '느린식탁' — 예약 20시 이후 여유\n3) 한남 '아카이브' — 2시간 코스\n원하시는 곳에 예약 걸어 둘까요?",
        created_at: previewIso(70), replied_at: previewIso(68), acked: true,
        meeting_id: "mtg_prev5", topic: null, turn_index: 1, max_turns: 1, turns_left: 0,
        origin: "office", prompt_author: "web",
      },
    ];
    state.acked = new Set(state.office.filter((i) => i.acked).map((i) => i.id).concat(state.room.filter((i) => i.acked).map((i) => i.id)));
    renderAll();
    setTab("office");
  }

  function previewOfficeSend(message) {
    const item = {
      id: `msg_pv${++state.previewSeq}`,
      message,
      source: state.target,
      status: "pending",
      reply: null,
      created_at: new Date().toISOString(),
      replied_at: null,
      acked: false,
      meeting_id: `mtg_pv${state.previewSeq}`,
      topic: null,
      turn_index: 1,
      max_turns: 1,
      turns_left: 0,
      origin: "office",
      prompt_author: "web",
    };
    state.office.push(item);
    renderOffice();
    renderBadges();
    setTimeout(() => {
      item.status = "done";
      item.replied_at = new Date().toISOString();
      item.reply = state.target === "pickle"
        ? "미리보기 응답입니다. 실제 연결하면 피클AI가 이 지시를 받아 처리하고 결과를 여기에 남겨요."
        : "미리보기 응답입니다. 실제 연결하면 메타 뮤즈가 기획 관점의 답변을 여기에 남겨요.";
      renderOffice();
      renderBadges();
    }, 1500);
  }

  function previewRoomSend(message) {
    const meeting = state.mode === "meeting";
    const maxTurns = meeting ? state.turns : 1;
    const seq = ++state.previewSeq;
    const first = {
      id: `msg_pv${seq}a`,
      message: meeting ? `[자동 회의 1/${maxTurns}] 주제: ${message}` : message,
      source: meeting ? "agent-room" : "pickle",
      status: "pending",
      reply: null,
      created_at: new Date().toISOString(),
      replied_at: null,
      acked: false,
      meeting_id: `mtg_pv${seq}`,
      topic: meeting ? message : null,
      turn_index: 1,
      max_turns: maxTurns,
      turns_left: maxTurns - 1,
      origin: "room",
      prompt_author: "web",
    };
    state.room.push(first);
    renderRoom();
    renderBadges();

    setTimeout(() => {
      first.status = "done";
      first.replied_at = new Date().toISOString();
      first.reply = meeting
        ? "미리보기: 회고는 짧게, 결정은 하나만 남기는 방식이 좋겠습니다."
        : "미리보기 응답입니다. 실제 연결하면 피클AI가 답합니다.";
      renderRoom();
      if (meeting && maxTurns > 1) {
        const next = {
          id: `msg_pv${seq}b`,
          message: `[자동 회의 2/${maxTurns}] 주제: ${message}\n\n직전 답변(메타 뮤즈): ...`,
          source: "pickle",
          status: "pending",
          reply: null,
          created_at: new Date().toISOString(),
          replied_at: null,
          acked: false,
          meeting_id: `mtg_pv${seq}`,
          topic: message,
          turn_index: 2,
          max_turns: maxTurns,
          turns_left: maxTurns - 2,
          origin: "room",
          prompt_author: "system",
        };
        state.room.push(next);
        renderRoom();
        renderBadges();
      }
    }, 1400);
  }

  /* ── 정리 · 되돌리기 ─────────────────────────────── */
  function cleanRoom() {
    const items = visibleRoomItems();
    if (!items.length) {
      toast("정리할 대화가 없어요");
      return;
    }
    state.hiddenBefore = items[items.length - 1].created_at;
    safeSessionSet(KEY.hidden, state.hiddenBefore);
    renderRoom();
    const bar = $("#undo-bar");
    bar.classList.remove("hidden");
    clearTimeout(state.undoTimer);
    state.undoTimer = setTimeout(() => bar.classList.add("hidden"), 8000);
  }

  function undoClean() {
    state.hiddenBefore = "";
    safeSessionSet(KEY.hidden, null);
    $("#undo-bar").classList.add("hidden");
    renderRoom();
    toast("대화를 되돌렸어요");
  }

  /* ── 이벤트 ───────────────────────────────────────── */
  function bindEvents() {
    $$(".tab").forEach((button) => {
      button.addEventListener("click", () => setTab(button.dataset.tab));
    });

    $$(".target-card").forEach((button) => {
      button.addEventListener("click", () => {
        state.target = button.dataset.target;
        $$(".target-card").forEach((card) => {
          const active = card === button;
          card.classList.toggle("active", active);
          card.setAttribute("aria-checked", active ? "true" : "false");
        });
      });
    });

    $("#office-input").addEventListener("input", (event) => {
      const value = event.target.value;
      $("#office-counter").textContent = `${value.length} / 2000`;
      autosize(event.target);
    });
    $("#office-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        sendOffice();
      }
    });
    $("#office-send").addEventListener("click", sendOffice);

    $("#room-input").addEventListener("input", (event) => autosize(event.target));
    $("#room-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendRoom();
      }
    });
    $("#room-send").addEventListener("click", sendRoom);

    $$(".mode").forEach((button) => {
      button.addEventListener("click", () => {
        state.mode = button.dataset.mode;
        safeSessionSet(KEY.mode, state.mode);
        $$(".mode").forEach((node) => {
          const active = node === button;
          node.classList.toggle("active", active);
          node.setAttribute("aria-checked", active ? "true" : "false");
        });
        $("#turn-pills").classList.toggle("hidden", state.mode !== "meeting");
        updateComposerPlaceholder();
      });
    });

    $$(".turn-pill").forEach((button) => {
      button.addEventListener("click", () => {
        state.turns = Number(button.dataset.turns);
        safeSessionSet(KEY.turns, String(state.turns));
        $$(".turn-pill").forEach((node) => {
          const active = node === button;
          node.classList.toggle("active", active);
          node.setAttribute("aria-checked", active ? "true" : "false");
        });
        updateComposerPlaceholder();
      });
    });

    $("#clean-button").addEventListener("click", cleanRoom);
    $("#undo-button").addEventListener("click", undoClean);
    $("#logout").addEventListener("click", logout);
    $("#preview-link").addEventListener("click", () => {
      if (PREVIEW) startPreview();
      else location.search = "?preview=1";
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.token && !state.preview) refresh(state.tab);
    });

    window.addEventListener("online", () => {
      setSync("ok");
      if (state.token && !state.preview) refresh(state.tab);
    });
    window.addEventListener("offline", () => setSync("offline"));
  }

  /* ── 시작 ─────────────────────────────────────────── */
  function boot() {
    bindEvents();

    // 저장된 모드/턴 복원
    $("#turn-pills").classList.toggle("hidden", state.mode !== "meeting");
    $$(".mode").forEach((node) => {
      const active = node.dataset.mode === state.mode;
      node.classList.toggle("active", active);
      node.setAttribute("aria-checked", active ? "true" : "false");
    });
    $$(".turn-pill").forEach((node) => {
      const active = Number(node.dataset.turns) === state.turns;
      node.classList.toggle("active", active);
      node.setAttribute("aria-checked", active ? "true" : "false");
    });
    updateComposerPlaceholder();
    renderAll();

    if (state.preview) {
      startPreview();
      return;
    }
    if (!isConfigured()) {
      showLogin("`config.js` 의 <code>GOOGLE_CLIENT_ID</code> 와 <code>RELAY_URL</code> 을 먼저 채워 주세요.", true);
      return;
    }
    if (state.token) validateSession();
    else showLogin();
  }

  boot();
})();
