(function () {
  "use strict";

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  window.SMMine = function create(options) {
    const { api, url, t, open, search, login, notify, watchChanged } = options;
    const tabs = document.getElementById("mineTabs");
    const panel = document.getElementById("minePanel");
    const privacy = document.getElementById("ratingsPrivacy");
    const library = document.getElementById("libraryTab");
    let user = null, active = false, mode = "favorites", revision = 0, loaded = false;
    let pendingPlayback = null, prompt = null, promptTimer, playbackCheck = null;
    const state = {
      history: { filter: "all", q: "", offset: 0 },
      ratings: { sort: "score_desc", q: "", offset: 0 }
    };
    const personal = () => /^u_\d+$/.test(user?.id || "");
    const path = (base, tid, tail = "") => "/api/" + base + "/" + encodeURIComponent(tid) + tail;
    const write = (route, method, data) => api(route, { method, body: data === undefined ? undefined : JSON.stringify(data) });
    function button(text, action, style = "secondary") {
      const item = node("button", style, text);
      item.type = "button";
      item.addEventListener("click", action);
      return item;
    }
    function renderTabs() {
      tabs.hidden = !active;
      panel.hidden = !active || mode === "favorites";
      library.classList.toggle("mine-detail", !panel.hidden);
      for (const tab of tabs.children) {
        const selected = tab.dataset.mode === mode;
        tab.classList.toggle("active", selected);
        tab.setAttribute("aria-selected", String(selected));
      }
    }
    function setActive(value) {
      const changed = active !== value;
      active = value;
      renderTabs();
      if (active && mode !== "favorites" && (changed || !loaded)) mount();
    }
    function setSession(next) {
      const changed = user?.id !== next?.id;
      user = next;
      if (changed) {
        pendingPlayback = null;
        playbackCheck = null;
        closePrompt(prompt);
        if (active && mode !== "favorites") mount();
      }
      privacy.replaceChildren();
      if (!personal()) return;
      const label = node("label", "ratings-privacy");
      const check = node("input");
      check.type = "checkbox";
      check.checked = Boolean(user.ratings_private);
      label.append(check, node("span", "", t("privacy")));
      privacy.append(label);
      check.addEventListener("change", async () => {
        check.disabled = true;
        try {
          const data = await write("/api/ratings/privacy", "POST", { private: check.checked });
          user.ratings_private = data.private;
        } catch (error) {
          check.checked = !check.checked;
          notify(error.message, true);
        } finally {
          check.disabled = false;
        }
      });
    }
    for (const name of ["favorites", "history", "ratings"]) {
      const tab = button(t(name), () => {
        mode = name;
        ++revision;
        renderTabs();
        if (mode !== "favorites") mount();
      }, "cat-chip");
      tab.dataset.mode = name;
      tab.setAttribute("role", "tab");
      tabs.append(tab);
    }
    window.addEventListener("i18nready", () => {
      for (const tab of tabs.children) tab.textContent = t(tab.dataset.mode);
      setSession(user);
      if (active && mode !== "favorites") mount();
    });

    function select(values, field, model, reload) {
      const control = node("select");
      control.setAttribute("aria-label", t(field));
      for (const key of values) {
        const option = node("option", "", t(key));
        option.value = key;
        control.append(option);
      }
      control.value = model[field];
      control.addEventListener("change", () => {
        model[field] = control.value;
        model.offset = 0;
        reload();
      });
      return control;
    }

    function mount() {
      ++revision;
      loaded = true;
      panel.replaceChildren();
      if (!personal()) {
        const card = node("div", "mine-empty");
        const link = node("a", "btn-discord", t("login"));
        link.href = login();
        card.append(node("p", "", t("sign_in_hint")), link);
        panel.append(card);
        return;
      }
      const history = mode === "history";
      const model = state[mode], tools = node("div", "mine-tools");
      const list = node("div"), footer = node("div", "mine-pagination"), stats = node("p", "mine-summary");
      const reload = () => load(history, model, list, footer, stats);
      tools.append(history
        ? select(["all", "completed", "in_progress"], "filter", model, reload)
        : select(["score_desc", "recent", "score_asc"], "sort", model, reload));
      const input = node("input");
      input.type = "search";
      input.placeholder = t("search");
      input.setAttribute("aria-label", t("search"));
      input.maxLength = 160;
      input.value = model.q;
      let timer;
      input.addEventListener("input", () => {
        model.q = input.value;
        model.offset = 0;
        clearTimeout(timer);
        timer = setTimeout(() => { if (input.isConnected) reload(); }, 280);
      });
      tools.append(input);
      if (history) {
        const clear = button(t("clear"), () => {
          clear.hidden = true;
          confirmation.hidden = false;
          accept.focus();
        });
        const confirmation = node("div", "mine-actions mine-confirm");
        confirmation.hidden = true;
        const cancel = button(t("cancel"), () => {
          confirmation.hidden = true;
          clear.hidden = false;
          clear.focus();
        });
        const accept = button(t("confirm_clear"), async () => {
          accept.disabled = cancel.disabled = true;
          try {
            await write("/api/history", "DELETE");
            confirmation.hidden = true;
            clear.hidden = false;
            clear.focus();
            model.offset = 0;
            reload();
          } catch (error) { notify(error.message, true); }
          finally { accept.disabled = cancel.disabled = false; }
        });
        confirmation.append(accept, cancel);
        tools.append(clear, confirmation);
      }
      panel.append(tools, stats, list, footer);
      reload();
    }

    function dateGroup(at) {
      const now = new Date();
      now.setHours(0, 0, 0, 0);
      if (at >= now.getTime()) return "today";
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      if (at >= yesterday.getTime()) return "yesterday";
      const monday = new Date(now);
      monday.setDate(now.getDate() - (now.getDay() + 6) % 7);
      return at >= monday.getTime() ? "this_week" : "earlier";
    }

    function image(poster, className) {
      const shell = node("div", className);
      if (typeof poster === "string" && poster.startsWith("/api/poster/img/")) {
        const img = node("img");
        img.alt = "";
        img.loading = "lazy";
        img.src = url(poster);
        shell.append(img);
      }
      return shell;
    }

    function otherRatings(rating) {
      return rating?.count ? t("other_ratings", { avg: rating.avg.toFixed(1), count: rating.count }) : t("unrated");
    }

    function tile(item, history, reload) {
      const card = node("article", history ? "mine-row" : "mine-tile");
      const art = image(item.poster, "mine-poster");
      const score = history ? item.myRating : item.score;
      const completed = item.currentCompleted ?? (item.completed && !item.rewatching);
      if (score != null) art.append(node("span", "mine-score", "★ " + score));
      const info = node("div", "mine-info");
      info.append(button(item.title, () => open(item), "mine-title"));
      if (item.year) info.append(node("span", "mine-muted", item.year));
      if (history) {
        const progress = node("progress", "mine-progress");
        progress.max = 1;
        progress.value = item.progress || 0;
        progress.setAttribute("aria-label", t("progress"));
        const episode = item.e == null ? "" : `S${String(item.s ?? 1).padStart(2, "0")}E${String(item.e).padStart(2, "0")} · `;
        info.append(node("span", "mine-muted", episode + t(item.rewatching ? "rewatching" : completed ? "completed" : "in_progress")), progress);
      }
      info.append(node("span", "mine-muted", otherRatings(item.serverRating)));
      const actions = node("div", "mine-actions");
      actions.append(button(t(item.inLibrary ? completed ? "rewatch" : "continue" : "find"), () => item.inLibrary ? open(item) : search(item.title)));
      if (history) actions.append(button(t("remove"), async () => {
        try { await write(path("history", item.tid), "DELETE"); reload(); }
        catch (error) { notify(error.message, true); }
      }));
      info.append(actions);
      card.append(art, info);
      return card;
    }

    async function load(history, model, list, footer, stats) {
      const version = ++revision;
      const query = new URLSearchParams(model);
      list.replaceChildren(node("p", "mine-muted", t("loading")));
      footer.replaceChildren();
      try {
        const data = await api((history ? "/api/history?" : "/api/ratings/me?") + query);
        if (version !== revision || !list.isConnected) return;
        const reload = () => load(history, model, list, footer, stats);
        if (!data.items.length && model.offset > 0) { model.offset = Math.max(0, model.offset - data.limit); reload(); return; }
        list.replaceChildren();
        list.className = history ? "mine-history" : "mine-grid";
        stats.textContent = history || !data.count ? "" : t("summary", { count: data.count, avg: data.average.toFixed(1) });
        let group = "";
        for (const item of data.items) {
          if (history) {
            const next = dateGroup(item.lastWatchedAt);
            if (next !== group) { group = next; list.append(node("h3", "mine-date", t(group))); }
          }
          list.append(tile(item, history, reload));
        }
        if (!data.items.length) list.append(node("p", "mine-empty", t("empty")));
        if (model.offset > 0) footer.append(button(t("prev"), () => { model.offset = Math.max(0, model.offset - data.limit); reload(); }));
        if (data.hasMore) footer.append(button(t("next"), () => { model.offset += data.limit; reload(); }));
      } catch (error) {
        if (version === revision && list.isConnected) list.replaceChildren(node("p", "error", error.message));
      }
    }

    function ratingBar(current, action) {
      const row = node("div", "mine-rating-bar");
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", t("score"));
      for (let score = 1; score <= 10; score++) {
        const item = button(String(score), () => action(score), "secondary");
        item.setAttribute("aria-pressed", String(score === current));
        row.append(item);
      }
      return row;
    }
    const detailRoute = tid => path("ratings/title", tid);
    async function sheet(container, item, onState, live = () => true, refreshing = false) {
      if (!refreshing) container.replaceChildren();
      if (!item?.tid) return;
      try {
        const data = await api(detailRoute(item.tid));
        if (!live()) return;
        item.tid = data.tid;
        onState(data);
        const block = node("div", "mine-sheet-rating");
        if (item.tmdbRating != null) block.append(node("span", "mine-muted", "TMDB ★ " + item.tmdbRating));
        block.append(node("strong", "", otherRatings(data.serverRating)));
        if (data.serverRating.voters.length || data.serverRating.hiddenCount) {
          const voters = node("div", "mine-voters");
          for (const voter of data.serverRating.voters) {
            const badge = node("span", "mine-voter");
            if (voter.avatar?.startsWith("/api/avatar/")) {
              const img = node("img");
              img.alt = "";
              img.src = url(voter.avatar);
              badge.append(img);
            }
            badge.append(node("span", "", voter.name + " · " + voter.score));
            voters.append(badge);
          }
          if (data.serverRating.hiddenCount) voters.append(node("span", "mine-muted", t("hidden", { count: data.serverRating.hiddenCount })));
          block.append(voters);
        }
        if (personal()) {
          const mutate = async (route, method, body) => {
            if (block.inert) return;
            block.inert = true;
            try {
              await write(route, method, body);
              if (method === "POST" && body.completed === false) watchChanged?.();
              if (live()) await sheet(container, item, onState, live, true);
              if (active && mode !== "favorites") mount();
            } catch (error) { notify(error.message, true); }
            finally { block.inert = false; }
          };
          block.append(ratingBar(data.myRating, score => mutate(path("ratings", data.tid), "PUT", { score, title: item.title })));
          const actions = node("div", "mine-actions");
          if (data.myRating != null) actions.append(button(t("remove_score"), () => mutate(path("ratings", data.tid), "DELETE")));
          const episode = item.e == null ? null : data.watched?.episodes?.[`S${item.s ?? 1}E${item.e}`];
          const complete = Boolean(item.e == null ? data.watched?.completed : episode?.completed);
          actions.append(button(t(complete ? "unmark" : "mark"), () => mutate(path("history", data.tid, "/watched"), "POST", {
            completed: !complete, title: item.title, magnetId: item.magnetId, s: item.s, e: item.e
          })));
          block.append(actions);
        }
        container.replaceChildren(block);
      } catch {
        if (!refreshing && live()) container.replaceChildren();
      }
    }

    function beginPlayback(item) {
      if (personal() && item?.tid) {
        playbackCheck = null;
        pendingPlayback = { ...item, started: Date.now() };
      }
    }
    function closePrompt(toast) {
      if (!toast || toast !== prompt) return;
      clearTimeout(promptTimer);
      toast.remove();
      prompt = null;
    }
    function onReturn() {
      if (!pendingPlayback || document.hidden || !personal()) return;
      const check = { item: pendingPlayback, retries: 3 };
      playbackCheck = check;
      checkPlayback(check);
    }
    async function checkPlayback(check) {
      const { item } = check;
      const activeCheck = () => playbackCheck === check && pendingPlayback === item && !document.hidden;
      if (!activeCheck()) return;
      try {
        const data = await api(detailRoute(item.tid));
        const watched = item.e == null ? data.watched : data.watched?.episodes?.[`S${item.s ?? 1}E${item.e}`];
        if (!activeCheck()) return;
        if (watched?.lastWatchedAt < item.started - 1000 || !(watched?.progress > 0.9)) {
          if (check.retries-- > 0) setTimeout(() => checkPlayback(check), 1200);
          return;
        }
        pendingPlayback = null;
        if (data.myRating != null) return;
        const claim = await write(path("ratings", data.tid, "/prompt-seen"), "POST", { dismissed: false });
        if (!claim.ok || playbackCheck !== check) return;
        closePrompt(prompt);
        const toast = node("aside", "mine-rate-toast");
        toast.setAttribute("role", "status");
        const dismiss = button("×", async () => {
          closePrompt(toast);
          try { await write(path("ratings", data.tid, "/prompt-seen"), "POST", { dismissed: true }); }
          catch (error) { notify(error.message, true); }
        });
        dismiss.setAttribute("aria-label", t("close"));
        toast.append(dismiss, node("strong", "", t("prompt", { title: item.title })), ratingBar(null, async score => {
          if (toast.inert) return;
          toast.inert = true;
          try {
            await write(path("ratings", data.tid), "PUT", { score, title: item.title });
            closePrompt(toast);
            if (active && mode !== "favorites") mount();
          }
          catch (error) { toast.inert = false; notify(error.message, true); }
        }));
        document.body.append(toast);
        prompt = toast;
        promptTimer = setTimeout(() => closePrompt(toast), 20_000);
      } catch { /* Retry when the browser next regains focus. */ }
    }
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("suslik-player-closed", onReturn);

    return { setActive, setSession, sheet, beginPlayback };
  };
})();
