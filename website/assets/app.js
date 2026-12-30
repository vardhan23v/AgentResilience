// AgentResilience website interactions. No dependencies, no tracking.
(function () {
  "use strict";
  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* Theme toggle (persisted), respects OS preference on first visit */
  var root = document.documentElement;
  var stored = null;
  try { stored = localStorage.getItem("ares-theme"); } catch (e) { /* private mode */ }
  if (stored) root.setAttribute("data-theme", stored);
  var themeBtn = document.querySelector(".theme-toggle");
  function syncThemeBtn() {
    if (!themeBtn) return;
    var light = root.getAttribute("data-theme") === "light";
    themeBtn.setAttribute("aria-label", light ? "Switch to dark theme" : "Switch to light theme");
    themeBtn.textContent = light ? "Dark" : "Light";
  }
  if (themeBtn) {
    syncThemeBtn();
    themeBtn.addEventListener("click", function () {
      var next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("ares-theme", next); } catch (e) { /* ignore */ }
      syncThemeBtn();
    });
  }

  /* Mobile navigation */
  var navToggle = document.querySelector(".nav-toggle");
  var navLinks = document.querySelector(".nav-links");
  if (navToggle && navLinks) {
    navToggle.addEventListener("click", function () {
      var open = navLinks.classList.toggle("open");
      navToggle.setAttribute("aria-expanded", String(open));
    });
    document.addEventListener("click", function (ev) {
      if (navLinks.classList.contains("open") && !navLinks.contains(ev.target) && !navToggle.contains(ev.target)) {
        navLinks.classList.remove("open");
        navToggle.setAttribute("aria-expanded", "false");
      }
    });
  }

  /* Copy buttons: data-copy-target="#id" copies that element's text */
  document.querySelectorAll(".copy-btn[data-copy-target]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var target = document.querySelector(btn.getAttribute("data-copy-target"));
      if (!target) return;
      var text = target.innerText.trim();
      function done() {
        var prev = btn.textContent;
        btn.textContent = "Copied";
        btn.setAttribute("data-copied", "true");
        setTimeout(function () { btn.textContent = prev; btn.removeAttribute("data-copied"); }, 1800);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, done);
      } else {
        var ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); } catch (e) { /* fallback: selection only */ }
        document.body.removeChild(ta); done();
      }
    });
  });

  /* Tabs — WAI-ARIA tabs pattern (arrows, Home/End, roving tabindex) */
  document.querySelectorAll(".tabs").forEach(function (tabsEl) {
    var tablist = tabsEl.querySelector('[role="tablist"]');
    if (!tablist) return;
    var tabs = Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"]'));
    function select(tab, focus) {
      tabs.forEach(function (t) {
        var selected = t === tab;
        t.setAttribute("aria-selected", String(selected));
        t.tabIndex = selected ? 0 : -1;
        var panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !selected;
      });
      if (focus) tab.focus();
    }
    tabs.forEach(function (tab, i) {
      tab.addEventListener("click", function () { select(tab, false); });
      tab.addEventListener("keydown", function (ev) {
        var idx = null;
        if (ev.key === "ArrowRight") idx = (i + 1) % tabs.length;
        else if (ev.key === "ArrowLeft") idx = (i + tabs.length - 1) % tabs.length;
        else if (ev.key === "Home") idx = 0;
        else if (ev.key === "End") idx = tabs.length - 1;
        if (idx !== null) { ev.preventDefault(); select(tabs[idx], true); }
      });
    });
  });

  /* Interactive terminal — scripted walkthrough of the REAL v0.1.0 CLI.
     Output is condensed from actual runs (see README quickstart). */
  var termBody = document.querySelector(".term-body");
  var prevBtn = document.querySelector(".term-prev");
  var nextBtn = document.querySelector(".term-next");
  var playBtn = document.querySelector(".term-play");
  if (termBody && prevBtn && nextBtn) {
    var STEPS = [
      { label: "1 · Init the store", lines: [
        ["cmd", "ares init"],
        ["out", '{ "ok": true, "taskId": "task-9f2c…", "sessionId": "sess-41ab…",'],
        ["out", '  "journal": { "records": 1, "tornTail": false } }']
      ]},
      { label: "2 · Checkpoint the agent's work", lines: [
        ["cmd", 'ares checkpoint --note "auth refactor, tests pending"'],
        ["out", '{ "command": "checkpoint", "fileCount": 2,'],
        ["out", '  "files": [ { "path": "src/auth.ts", "status": "modified",'],
        ["out", '             "untracked" }, … ] }']
      ]},
      { label: "3 · The terminal dies mid-task (SIGKILL)", lines: [
        ["err", "— agent process killed; no SESSION_END. File left half-edited —"]
      ]},
      { label: "4 · Status: what does recovery see?", lines: [
        ["cmd", "ares status"],
        ["warn", '"verdict": "drifted",'],
        ["warn", '"drift": [ { "path": "src/auth.ts", "kind": "modified-since-checkpoint" } ]'],
        ["out", '"inDoubt": []   (no external operation was in flight)']
      ]},
      { label: "5 · Restore into a fresh worktree (non-destructive)", lines: [
        ["cmd", "ares recover --checkpoint <id> --into ../restored"],
        ["out", 'Preparing worktree (detached HEAD 620ad5b)'],
        ["ok", '"stateRestored": true, "verified": true, "taskComplete": "unknown"']
      ]},
      { label: "6 · Verify hashes before trusting it", lines: [
        ["cmd", "ares verify --checkpoint <id>"],
        ["ok", '{ "ok": true }   — every restored file matches its checkpoint hash']
      ]}
    ];
    var step = -1, timer = null;
    function render(upto) {
      termBody.innerHTML = "";
      for (var s = 0; s <= upto; s++) {
        STEPS[s].lines.forEach(function (line) {
          var p = document.createElement("p");
          p.className = "tline " + line[0];
          p.textContent = line[1];
          termBody.appendChild(p);
        });
      }
      var cursor = document.createElement("p");
      cursor.className = "tline cmd";
      cursor.innerHTML = '<span class="cursor-blink" aria-hidden="true">▌</span>';
      cursor.setAttribute("aria-hidden", "true");
      termBody.appendChild(cursor);
      var live = document.querySelector(".term-live");
      if (live) live.textContent = "Step " + (upto + 1) + " of " + STEPS.length + ": " + STEPS[upto].label;
      prevBtn.disabled = upto <= 0;
      nextBtn.disabled = upto >= STEPS.length - 1;
      if (playBtn) playBtn.textContent = upto >= STEPS.length - 1 ? "Replay" : "Play";
    }
    function go(n) { step = Math.max(0, Math.min(STEPS.length - 1, n)); render(step); }
    nextBtn.addEventListener("click", function () { go(step + 1); });
    prevBtn.addEventListener("click", function () { go(step - 1); });
    if (playBtn) playBtn.addEventListener("click", function () {
      if (timer) { clearInterval(timer); timer = null; playBtn.textContent = "Play"; return; }
      if (step >= STEPS.length - 1) step = -1;
      playBtn.textContent = "Pause";
      if (reducedMotion) { go(STEPS.length - 1); playBtn.textContent = "Play"; return; }
      timer = setInterval(function () {
        if (step >= STEPS.length - 1) { clearInterval(timer); timer = null; playBtn.textContent = "Replay"; return; }
        go(step + 1);
      }, 2200);
    });
    go(reducedMotion ? STEPS.length - 1 : 1);
  }

  /* Recovery timeline — signature visualisation, real v0.1.0 concepts only */
  var rail = document.querySelector(".tl-rail");
  if (rail) {
    var TL_STAGES = [
      { title: "The agent works — intent first", text: "Before an operation executes, its intent is appended to the hash-chained journal and fsynced. From this moment, a crash cannot erase the fact that the operation was attempted.", code: "ares op begin --class A --intent \"edit src/auth.ts\"" },
      { title: "Checkpoint: the tree, by hash", text: "Changed, added, deleted, renamed and untracked files are stored as content-addressed blobs. Unchanged files reuse their existing blob — checkpoints are incremental, with lineage to the previous one.", code: "ares checkpoint --note \"auth refactor, tests pending\"" },
      { title: "Unexpected failure", text: "The process is killed, the terminal closes, the machine restarts. No SESSION_END is written — the journal simply stops. That absence is itself evidence.", code: "# terminal dies mid-edit — no cleanup runs" },
      { title: "Drift detected, nothing guessed", text: "ares status compares the working tree against the last checkpoint and the journal. Files edited since the checkpoint and operations left unfinished are named explicitly — including external ones whose outcome is now IN_DOUBT.", code: "ares status\n→ { \"verdict\": \"drifted\", \"drift\": [\"src/auth.ts\"] }" },
      { title: "Recovery without overwriting you", text: "Restoration defaults to a fresh git worktree; your current tree is never overwritten without explicit --force, and in-place restores quarantine overwritten files first.", code: "ares recover --checkpoint <id> --into ../restored" },
      { title: "Verification: restored ≠ finished", text: "Every restored file is re-hashed against the checkpoint manifest. stateRestored is reported separately from taskComplete, which stays unknown until your tests actually pass.", code: "ares verify --checkpoint <id>\n→ { \"ok\": true }" }
    ];
    var tlStages = Array.prototype.slice.call(rail.querySelectorAll(".tl-stage"));
    var tlFill = rail.querySelector(".tl-fill");
    var tlPrev = document.querySelector(".tl-prev");
    var tlNext = document.querySelector(".tl-next");
    var tlPlay = document.querySelector(".tl-play");
    var tlTitle = document.querySelector(".tl-detail-title");
    var tlText = document.querySelector(".tl-detail-text");
    var tlCode = document.querySelector(".tl-detail-code");
    var tlLive = document.querySelector(".tl-live");
    var tlIndex = 0, tlTimer = null;
    var tlMobile = window.matchMedia("(max-width: 760px)");
    function tlRender(i) {
      tlIndex = Math.max(0, Math.min(TL_STAGES.length - 1, i));
      tlStages.forEach(function (btn, j) {
        btn.classList.toggle("is-active", j === tlIndex);
        btn.classList.toggle("is-done", j < tlIndex);
        if (j === tlIndex) btn.setAttribute("aria-current", "step"); else btn.removeAttribute("aria-current");
      });
      var pct = (tlIndex / (TL_STAGES.length - 1)) * 100;
      if (tlMobile.matches) { tlFill.style.height = pct + "%"; tlFill.style.width = "2px"; }
      else { tlFill.style.width = pct + "%"; tlFill.style.height = "2px"; }
      if (tlTitle) tlTitle.textContent = TL_STAGES[tlIndex].title;
      if (tlText) tlText.textContent = TL_STAGES[tlIndex].text;
      if (tlCode) tlCode.textContent = TL_STAGES[tlIndex].code;
      if (tlLive) tlLive.textContent = "Stage " + (tlIndex + 1) + " of " + TL_STAGES.length + ": " + TL_STAGES[tlIndex].title;
      if (tlPrev) tlPrev.disabled = tlIndex <= 0;
      if (tlNext) tlNext.disabled = tlIndex >= TL_STAGES.length - 1;
      if (tlPlay) tlPlay.textContent = tlIndex >= TL_STAGES.length - 1 ? "Replay" : "Play";
    }
    tlStages.forEach(function (btn) {
      btn.addEventListener("click", function () { tlRender(parseInt(btn.getAttribute("data-stage"), 10)); });
    });
    if (tlPrev) tlPrev.addEventListener("click", function () { tlRender(tlIndex - 1); });
    if (tlNext) tlNext.addEventListener("click", function () { tlRender(tlIndex + 1); });
    if (tlPlay) tlPlay.addEventListener("click", function () {
      if (tlTimer) { clearInterval(tlTimer); tlTimer = null; tlPlay.textContent = "Play"; return; }
      if (reducedMotion || tlIndex >= TL_STAGES.length - 1) {
        if (tlIndex >= TL_STAGES.length - 1) tlRender(0);
        tlRender(TL_STAGES.length - 1);
        return;
      }
      tlPlay.textContent = "Pause";
      tlTimer = setInterval(function () {
        if (tlIndex >= TL_STAGES.length - 1) { clearInterval(tlTimer); tlTimer = null; tlRender(TL_STAGES.length - 1); return; }
        tlRender(tlIndex + 1);
      }, 2400);
    });
    if (tlMobile.addEventListener) tlMobile.addEventListener("change", function () { tlRender(tlIndex); });
    tlRender(reducedMotion ? TL_STAGES.length - 1 : 1);
  }

  /* Releases — live from the GitHub API (public repo, no key needed) */
  var releaseList = document.getElementById("release-list");
  if (releaseList) {
    fetch("https://api.github.com/repos/vardhan23v/AgentResilience/releases?per_page=10", {
      headers: { "Accept": "application/vnd.github+json" }
    }).then(function (res) {
      if (!res.ok) throw new Error("GitHub API " + res.status);
      return res.json();
    }).then(function (releases) {
      if (!Array.isArray(releases) || releases.length === 0) {
        releaseList.innerHTML = "<p>No GitHub releases yet. Install from source — see the Installation page.</p>";
        return;
      }
      releaseList.innerHTML = "";
      releases.forEach(function (rel) {
        var article = document.createElement("article");
        article.className = "panel";
        var head = document.createElement("div");
        head.className = "panel-head";
        var title = document.createElement("h3");
        var link = document.createElement("a");
        link.href = /^https:\/\/github\.com\//.test(rel.html_url || "") ? rel.html_url : "https://github.com/vardhan23v/AgentResilience/releases";
        link.textContent = rel.name || rel.tag_name;
        title.appendChild(link);
        var when = document.createElement("span");
        when.className = "term-title";
        when.textContent = new Date(rel.published_at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
        head.appendChild(title); head.appendChild(when);
        article.appendChild(head);
        var notes = document.createElement("p");
        notes.textContent = (rel.body || "Release notes on GitHub.")
          .split("\n").slice(0, 3).join(" ")
          .replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/^#+\s*/gm, "");
        article.appendChild(notes);
        var dl = document.createElement("dl");
        dl.className = "kv";
        (rel.assets || []).forEach(function (asset) {
          var dt = document.createElement("dt"); dt.textContent = asset.name;
          var dd = document.createElement("dd");
          var a = document.createElement("a");
          a.href = /^https:\/\/github\.com\//.test(asset.browser_download_url || "") ? asset.browser_download_url : "https://github.com/vardhan23v/AgentResilience/releases";
          a.textContent = "Download (" + Math.round(asset.size / 1024) + " KB)";
          dd.appendChild(a);
          dl.appendChild(dt); dl.appendChild(dd);
        });
        var srcDt = document.createElement("dt"); srcDt.textContent = "Source";
        var srcDd = document.createElement("dd");
        var srcA = document.createElement("a");
        srcA.href = rel.html_url; srcA.textContent = "GitHub release page (source archives + checksums)";
        srcDd.appendChild(srcA); dl.appendChild(srcDt); dl.appendChild(srcDd);
        article.appendChild(dl);
        releaseList.appendChild(article);
      });
    }).catch(function () {
      releaseList.innerHTML = '<p>Could not load releases from GitHub right now. View them directly: <a href="https://github.com/vardhan23v/AgentResilience/releases">github.com/vardhan23v/AgentResilience/releases</a></p>';
    });
  }

  /* Docs search — filters doc sections by text, highlights sidebar matches */
  var docSearch = document.querySelector(".doc-search");
  var docMain = document.querySelector(".doc-main");
  if (docSearch && docMain) {
    var sections = Array.prototype.slice.call(docMain.querySelectorAll("section[id]"));
    docSearch.addEventListener("input", function () {
      var q = docSearch.value.trim().toLowerCase();
      var anyVisible = false;
      sections.forEach(function (sec) {
        var show = !q || sec.textContent.toLowerCase().indexOf(q) !== -1;
        sec.hidden = !show;
        if (show) anyVisible = true;
      });
      var empty = document.getElementById("doc-no-results");
      if (empty) empty.hidden = anyVisible || !q;
    });
    var clearBtn = document.getElementById("doc-clear");
    if (clearBtn) clearBtn.addEventListener("click", function () {
      docSearch.value = "";
      docSearch.dispatchEvent(new Event("input"));
      docSearch.focus();
    });
  }

  /* Sidebar active section (IntersectionObserver, progressive enhancement) */
  var sidebarLinks = document.querySelectorAll(".sidebar a[href^='#']");
  if (sidebarLinks.length && "IntersectionObserver" in window) {
    var byId = {};
    sidebarLinks.forEach(function (a) { byId[a.getAttribute("href").slice(1)] = a; });
    var obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          sidebarLinks.forEach(function (a) { a.removeAttribute("aria-current"); });
          var link = byId[en.target.id];
          if (link) link.setAttribute("aria-current", "true");
        }
      });
    }, { rootMargin: "-40% 0px -55% 0px" });
    sections_forEach();
    function sections_forEach() {
      sidebarLinks.forEach(function (a) {
        var target = document.getElementById(a.getAttribute("href").slice(1));
        if (target) obs.observe(target);
      });
    }
  }

  /* Footer year */
  var yearEl = document.querySelector("[data-year]");
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());
})();
