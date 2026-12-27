// WhatsBeenTried.org public workspace app.
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[c]));
const count = (value) => Number(value).toLocaleString("en-US");
const list = (value) => Array.isArray(value) ? value : [];

function resultData(envelope) {
  if (envelope && envelope.status === "FAILED") throw new Error(envelope.error?.message || "The evidence query failed.");
  return envelope?.data ?? envelope;
}

/* Every lens call goes through here.
 *
 * The reason is a failure mode that looked like nothing at all: when the server stops mid-request
 * the promise never settles, so a page with no timeout simply waits, showing no result and no
 * error. Silence is the worst outcome for a page whose whole claim is that it tells you what the
 * record does and does not contain — an unanswered question must never look like an empty answer.
 *
 * `unreachable` is set when the request never reached a response at all, so callers can tell "this
 * particular roll-up failed" from "nothing was fetched, and anything already on screen is stale".
 */
const LENS_TIMEOUT_MS = 180000;

async function invokeLens(id, args) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LENS_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`/api/v1/lenses/${encodeURIComponent(id)}/invoke`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args }),
      signal: controller.signal,
    });
  } catch (e) {
    const err = new Error(e && e.name === "AbortError"
      ? `The request took longer than ${Math.round(LENS_TIMEOUT_MS / 1000)} seconds and was stopped.`
      : "The server could not be reached.");
    err.unreachable = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    // A 401 is not a failure of the evidence — it is a session that has lapsed, and the fix is the
    // user's, so say that rather than reporting a request error they cannot act on.
    if (response.status === 401) throw new Error("Sign in to the Embabel workspace, then run the query again.");
    let detail = `Request failed (${response.status}).`;
    try {
      const body = await response.json();
      if (body?.error) detail = body.error.message || body.error.code || detail;
    } catch { /* not JSON — the status line is all we have */ }
    const err = new Error(detail);
    err.unreachable = response.status >= 500;
    throw err;
  }
  return resultData(await response.json());
}

function statusClass(status) {
  if (["TERMINATED", "WITHDRAWN", "SUSPENDED"].includes(status)) return "problem";
  if (status === "COMPLETED") return "done";
  return "";
}

/* ── Geography and time ──────────────────────────────────────────────────────────────────────
 * Both are computed from the records the traversal already returned, so they cost no extra
 * source calls and can never disagree with the numbers above them. Sequential single hue for
 * magnitude on the map; two validated categorical hues for the two time series.
 */
const MAP_STEPS = ["#d7ece7", "#a9d8cf", "#6fbfb2", "#3aa08f", "#168477", "#0d6055"];
const NO_DATA = "#e6e4df";
const C_STARTED = "#0d8a76";
const C_COMPLETED = "#8a5cf0";

/** Registry country spellings → the outline set's names. Unmapped names simply don't shade. */
const COUNTRY_ALIASES = {
  "United States": "United States of America", "Korea, Republic of": "South Korea",
  "Korea, Democratic People's Republic of": "North Korea", "Russian Federation": "Russia",
  "Iran, Islamic Republic of": "Iran", "Viet Nam": "Vietnam", "Türkiye": "Turkey",
  "Syrian Arab Republic": "Syria", "Tanzania, United Republic of": "Tanzania",
  "Venezuela, Bolivarian Republic of": "Venezuela", "Bolivia, Plurinational State of": "Bolivia",
  "Moldova, Republic of": "Moldova", "Macedonia, The Former Yugoslav Republic of": "North Macedonia",
  "Bosnia and Herzegovina": "Bosnia and Herz.", "Dominican Republic": "Dominican Rep.",
  "Czech Republic": "Czechia", "Congo, The Democratic Republic of the": "Dem. Rep. Congo",
  "Lao People's Democratic Republic": "Laos", "Brunei Darussalam": "Brunei",
  "Central African Republic": "Central African Rep.", "South Sudan": "S. Sudan",
  "Equatorial Guinea": "Eq. Guinea", "Solomon Islands": "Solomon Is.", "Côte D'Ivoire": "Côte d'Ivoire",
  "Taiwan, Province of China": "Taiwan", "Hong Kong": "China", "Macau": "China",
  "Palestinian Territories, Occupied": "Palestine", "United Kingdom": "United Kingdom",
};
const mapName = (c) => COUNTRY_ALIASES[c] || c;

function countryCounts(trials) {
  const counts = new Map();
  trials.forEach((t) => new Set(list(t.countries)).forEach((c) => {
    const k = String(c || "").trim();
    if (k) counts.set(k, (counts.get(k) || 0) + 1);
  }));
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/** Step index for a count, on a sqrt scale so one huge country doesn't flatten everything else. */
function stepFor(count, max) {
  if (!count) return -1;
  const t = Math.sqrt(count) / Math.sqrt(max);
  return Math.min(MAP_STEPS.length - 1, Math.max(0, Math.round(t * (MAP_STEPS.length - 1))));
}

function renderGeography(trials) {
  const host = $("#geography");
  if (!host) return;
  const ranked = countryCounts(trials);
  if (!ranked.length) { host.hidden = true; return; }
  host.hidden = false;
  const max = ranked[0][1];
  const byOutline = new Map();
  ranked.forEach(([c, n]) => {
    const key = mapName(c);
    byOutline.set(key, (byOutline.get(key) || 0) + n); // Hong Kong/Macau fold into China
  });

  const paths = window.WORLD_PATHS || {};
  const shapes = Object.keys(paths).map((name) => {
    const n = byOutline.get(name) || 0;
    const step = stepFor(n, max);
    const fill = step < 0 ? NO_DATA : MAP_STEPS[step];
    const label = n ? `${name}: ${n} trial${n === 1 ? "" : "s"}` : `${name}: no registered location`;
    return `<path d="${paths[name]}" fill="${fill}" data-label="${escapeHtml(label)}"><title>${escapeHtml(label)}</title></path>`;
  }).join("");

  const top = ranked.slice(0, 12);
  const bars = top.map(([c, n]) => `
    <div class="geo-row">
      <span class="geo-country">${escapeHtml(c)}</span>
      <span class="geo-track"><span class="geo-bar" style="width:${Math.max(2, (n / max) * 100)}%"></span></span>
      <span class="geo-value">${escapeHtml(n)}</span>
    </div>`).join("");

  host.innerHTML = `
    <div class="viz-head">
      <p class="answer-kicker">Where these trials are registered</p>
      <span class="viz-note">${escapeHtml(ranked.length)} countries · a trial counts once per country</span>
    </div>
    <svg class="worldmap" viewBox="0 0 1000 500" role="img" aria-label="Trials by country">${shapes}</svg>
    <div class="map-legend">
      <span>Fewer</span>${MAP_STEPS.map(c => `<i style="background:${c}"></i>`).join("")}<span>More</span>
      <i class="nodata" style="background:${NO_DATA}"></i><span>No registered location</span>
    </div>
    <div class="geo-bars">${bars}</div>`;
}

/** Year from a registry date string ("2021-04" / "2021-04-19"); null when the field is absent. */
function yearOf(value) {
  const m = /^(\d{4})/.exec(String(value || ""));
  return m ? Number(m[1]) : null;
}

function renderTimeline(trials) {
  const host = $("#timeline");
  if (!host) return;
  const started = new Map();
  const completed = new Map();
  let stopped = 0;
  trials.forEach((t) => {
    const s = yearOf(t.startDate);
    if (s) started.set(s, (started.get(s) || 0) + 1);
    const c = yearOf(t.completionDate || t.primaryCompletionDate);
    if (c) completed.set(c, (completed.get(c) || 0) + 1);
    if (["TERMINATED", "WITHDRAWN", "SUSPENDED"].includes(String(t.overallStatus))) stopped += 1;
  });
  const years = [...new Set([...started.keys(), ...completed.keys()])].filter(Boolean).sort();
  if (years.length < 2) { host.hidden = true; return; }
  // Clip to a readable window: a stray 2035 completion date must not squash every real year.
  const thisYear = new Date().getFullYear();
  const within = years.filter((y) => y >= thisYear - 12 && y <= thisYear + 3);
  // EVERY year in the range, including empty ones — a time axis that skips its quiet years
  // compresses them to nothing and misstates when the work actually happened.
  const shown = [];
  for (let y = Math.min(...within); y <= Math.max(...within); y++) shown.push(y);
  const max = Math.max(1, ...shown.map((y) => Math.max(started.get(y) || 0, completed.get(y) || 0)));

  const cols = shown.map((y) => {
    const s = started.get(y) || 0, c = completed.get(y) || 0;
    // Anything past this year has not happened: those completions are the registry's PLANNED
    // dates. Hatched, not solid, so a projection is never read as a result.
    const future = y > thisYear;
    const startedTip = future ? `${y}: ${s} due to start` : `${y}: ${s} started`;
    const doneTip = future ? `${y}: ${c} due to complete` : `${y}: ${c} completed`;
    return `
      <div class="tl-col${y === thisYear ? " now" : ""}${future ? " future" : ""}">
        ${y === thisYear ? '<span class="now-flag">we are here</span><span class="now-line"></span>' : ""}
        <div class="tl-pair">
          <span class="tl-bar started" style="height:${(s / max) * 100}%" title="${escapeHtml(startedTip)}"></span>
          <span class="tl-bar completed" style="height:${(c / max) * 100}%" title="${escapeHtml(doneTip)}"></span>
        </div>
        <span class="tl-year${y === thisYear ? " now" : ""}">${escapeHtml(String(y))}</span>
      </div>`;
  }).join("");

  host.hidden = false;
  host.innerHTML = `
    <div class="viz-head">
      <p class="answer-kicker">When these trials started, and when they are due to finish</p>
      <span class="viz-note">Registered dates · ${escapeHtml(stopped)} stopped early (terminated, withdrawn or suspended)</span>
    </div>
    <div class="tl-legend">
      <span><i style="background:${C_STARTED}"></i>Started</span>
      <span><i style="background:${C_COMPLETED}"></i>Completed</span>
      <span><i class="hatch"></i>Planned, not yet happened</span>
      <span class="viz-note">Peak ${escapeHtml(max)} trials in a year</span>
    </div>
    <div class="tl-chart" style="--started:${C_STARTED};--completed:${C_COMPLETED}">${cols}</div>
    <p class="themes-basis">A completion date in the future is the registry's own projection, not an outcome.</p>`;
}

function render(result) {
  const trials = list(result.trials);
  const findings = list(result.findings);
  const summary = result.summary || {};
  const partial = String(result.coverage?.state || "").startsWith("PARTIAL");
  const statuses = Object.entries(summary.byStatus || {}).sort((a,b) => b[1]-a[1]).slice(0, 4);
  const cards = [
    [summary.matchingTrials ?? trials.length, partial ? "trials listed here" : "matching trials after filters"],
    [summary.sourceMatches ?? trials.length, "records matched at source"],
    [trials.filter(t => t.hasResults).length, "with registry results"],
    [findings.length, "signals requiring attention"],
  ];
  const trialRows = trials.slice(0, 100).map((t) => `
    <a class="trial" href="${escapeHtml(t.registryUrl)}" target="_blank" rel="noreferrer">
      <span><b>${escapeHtml(t.title)}</b><small>${escapeHtml(t.nctId)} · ${escapeHtml(list(t.phases).join(", ") || t.studyType || "phase not stated")}</small></span>
      <span class="status ${statusClass(t.overallStatus)}">${escapeHtml(t.overallStatus || "UNKNOWN")}</span>
      <span class="sponsor">${escapeHtml(t.sponsor || "Sponsor not stated")}</span>
      <span class="results">${t.hasResults ? "Results posted" : "No registry results"}</span>
    </a>`).join("");
  const findingRows = findings.slice(0, 30).map((f) => `
    <div class="finding"><b>${escapeHtml(f.nctId)} · ${escapeHtml(f.statement)}</b><p>${escapeHtml(f.basis)}</p></div>`).join("");
  const ledger = list(result.sourceLedger)[0] || {};
  // A partial answer says so above the groups and charts, because they are drawn from the trials that were read.
  const coverageNote = partial
    ? `<div class="coverage"><strong>Not every matching trial is shown</strong><p>${escapeHtml(result.coverage.detail)} The groups, sponsors, map and timeline below are partial too.</p></div>`
    : `<div class="coverage"><strong>Coverage: ${escapeHtml(result.coverage?.state || "UNKNOWN")}</strong><p>${escapeHtml(result.coverage?.detail || "No coverage statement returned.")}</p></div>`;
  const lede = partial
    ? `The registry holds ${count(summary.sourceMatches)} matching records. This search read ${count(result.coverage.recordsFetched)} of them, and ${count(trials.length)} are listed here.`
    : `The current registry returned ${count(summary.sourceMatches ?? trials.length)} records; ${count(trials.length)} remain after the selected filters.`;
  $("#answer").innerHTML = `
    <section class="answer-main">
      <p class="answer-kicker">Live answer · distinctions preserved</p>
      <h2>${escapeHtml(result.question || "Clinical trial landscape")}</h2>
      ${partial ? coverageNote : ""}
      <div id="themes" class="themes">
        <div class="themes-head">
          <p class="answer-kicker">How these trials group</p>
          <span id="themes-status" class="themes-status"><span class="spinner"></span>Reading across the trials…</span>
        </div>
        <div id="themes-body"></div>
      </div>
      ${renderNarrowing(result.scope)}
      <div id="sponsors" class="sponsors">
        <div class="themes-head">
          <p class="answer-kicker">Who runs these</p>
          <span id="sponsors-status" class="themes-status"><span class="spinner"></span>Resolving sponsors to their owners…</span>
        </div>
        <div id="sponsors-body"></div>
      </div>
      <section id="geography" class="viz" hidden></section>
      <section id="timeline" class="viz" hidden></section>
      <p class="lede">${lede} Status describes conduct—not whether an intervention works.</p>
      <div class="summary-cards">${cards.map(([n,label]) => `<div class="summary-card"><b>${count(n)}</b><span>${escapeHtml(label)}</span></div>`).join("")}</div>
      ${partial ? "" : coverageNote}
      <div class="trial-list">${trialRows || "<p>No matching trial records were returned for this scope.</p>"}</div>
      ${trials.length > 100 ? `<p class="ledger">Showing the first 100 of ${escapeHtml(trials.length)} normalized records.</p>` : ""}
      ${findingRows ? `<div class="findings"><p class="answer-kicker">Problems visible in the current record</p>${findingRows}</div>` : ""}
    </section>
    <aside class="answer-side">
      <p class="answer-kicker">Evidence controls</p>
      <h3>${escapeHtml(result.coverage?.state === "COMPLETE" ? "Source traversal complete" : "Read the coverage boundary")}</h3>
      <p>${escapeHtml(result.coverage?.detail || "Coverage was not declared.")}</p>
      <dl>${statuses.map(([s,n]) => `<div><dt>${escapeHtml(n)}</dt><dd>${escapeHtml(s)}</dd></div>`).join("") || "<div><dt>0</dt><dd>No status counts</dd></div>"}</dl>
      <p class="answer-kicker" style="margin-top:28px">Unknowns retained</p>
      <ul class="unknowns">${list(result.unknowns).map(x => `<li>${escapeHtml(x)}</li>`).join("")}</ul>
      <div class="ledger"><b>Source ledger</b><br>${escapeHtml(ledger.source || "ClinicalTrials.gov")}<br>Data: ${escapeHtml(ledger.dataTimestamp || "not supplied")}<br>Retrieved: ${escapeHtml(ledger.retrievedAt || "not supplied")}<br>Query: ${escapeHtml(ledger.query || result.scope?.registryQuery || "")}</div>
    </aside>`;
  renderGeography(trials);
  renderTimeline(trials);
  $("#answer-title").textContent = `Evidence assembled for ${result.scope?.condition || "this disease"}`;
  $("#timestamp").textContent = ledger.dataTimestamp ? `Source data ${ledger.dataTimestamp}` : "Live source response";
}

/**
 * The recurring-themes read, fetched AFTER the landscape is on screen. It costs an LLM reduction
 * over every returned title (tens of seconds), so blocking the answer on it would trade a fast,
 * factual result for a slow one. The facts stay the registry's: `themes()`/`summarize()` reduce
 * the rows the traversal returned, so an empty traversal yields nothing rather than invented prose.
 */
/**
 * Live progress from the engine's own run events, rather than a spinner that says nothing for a
 * minute. `GET /api/v1/virtual-cypher/events` streams this user's virtual-cypher runs;
 * `producer.progress` carries current/total, so the percentage shown is the engine's real fetch
 * position, never an animation pretending to be one. If the stream is unavailable the page simply
 * keeps the plain status text — progress is an enhancement, never a precondition for the answer.
 */
function trackProgress(setStatus) {
  let source;
  try {
    source = new EventSource("/api/v1/virtual-cypher/events", { withCredentials: true });
  } catch (e) {
    return () => {};
  }
  const on = (name, handler) => source.addEventListener(name, (e) => {
    try { handler(JSON.parse(e.data)); } catch (_) { /* a malformed frame must not break the page */ }
  });
  on("producer.progress", (d) => {
    if (!d || !d.total) return;
    const pct = Math.min(100, Math.round((d.current / d.total) * 100));
    // `batch` is the LLM reduction walking its packs; anything else is a source fetch.
    const what = d.unit === "batch" ? "Reading" : "Fetching";
    setStatus(`${what} — ${pct}% (${d.current} of ${d.total})`);
  });
  on("producer.fetch", (d) => setStatus(`Calling ${escapeHtml(String(d && d.producer || "the source"))}…`));
  on("nodes.materialized", (d) => {
    if (d && d.count) setStatus(`Building the evidence graph — ${d.count} records`);
  });
  return () => { try { source.close(); } catch (_) {} };
}

/**
 * Where each filter was applied — at the registry, or over the fetched records.
 *
 * The distinction is invisible in the numbers and matters for reading them: a filter the source
 * applied means the registry was asked a narrower question, while one applied here means everything
 * was fetched and most of it discarded. Both give the same rows, so nothing else would ever say which
 * happened.
 */
function renderNarrowing(scope) {
  const applied = list((scope || {}).appliedInQuery);
  if (!applied.length) return "";
  const readable = {
    overallStatus: "status",
    sex: "open to",
    ageGroups: "age cohort",
    phases: "phase",
    countries: "country",
  };
  const chips = applied.map((c) => {
    const text = String(c);
    // An enumerated set has no single qualifier at the registry, so it is the one that stays local.
    const local = text.includes(" IN [");
    const field = Object.keys(readable).find(k => text.includes(k));
    const value = (text.match(/'([^']+)'/) || [])[1] || text;
    return `<span class="narrow-chip ${local ? "local" : "source"}">
      <b>${escapeHtml(readable[field] || "filter")}</b>${escapeHtml(value)}
      <small>${local ? "applied here" : "asked of the registry"}</small>
    </span>`;
  }).join("");
  return `<div class="narrowing"><p class="answer-kicker">Narrowed by</p><div class="narrow-chips">${chips}</div></div>`;
}

async function readSponsors(condition) {
  const status = $("#sponsors-status");
  const body = $("#sponsors-body");
  if (!status || !body) return;
  try {
    const result = await invokeLens("trial-sponsors", { condition });
    const owners = list(result.owners);
    if (!owners.length) {
      status.textContent = "No sponsors were named on these trials.";
      return;
    }
    const resolution = result.resolution || {};
    status.textContent = `${owners.length} owners across ${result.trialsRead || 0} trials`;
    const max = owners.reduce((m, o) => Math.max(m, Number(o.trials) || 0), 0) || 1;
    const rows = owners.slice(0, 25).map((o) => {
      const subs = list(o.subsidiaries);
      // Only a genuine roll-up opens: a single-name owner has nothing underneath to show, and a
      // disclosure triangle that reveals the name already on the row is noise.
      const rolled = subs.length > 1;
      const inner = subs.map(sub => `<li><span>${escapeHtml(sub.name)}</span><b>${escapeHtml(sub.trials)}</b></li>`).join("");
      const head = `
        <span class="cluster-label">${escapeHtml(o.owner)}${o.ambiguousMatch ? ` <em class="warn" title="More than one registry entity carries this name">ambiguous</em>` : ""}</span>
        <span class="cluster-track"><span class="cluster-bar" style="width:${Math.max(3, ((Number(o.trials) || 0) / max) * 100)}%"></span></span>
        <span class="cluster-count">${escapeHtml(o.trials)}${rolled ? `<small>${escapeHtml(subs.length)} names</small>` : ""}</span>`;
      return rolled
        ? `<details class="cluster"><summary>${head}</summary><ul class="cluster-examples owner-subs">${inner}</ul></details>`
        : `<div class="cluster flat">${head}</div>`;
    }).join("");
    body.innerHTML = `
      ${result.narrative ? `<p class="themes-narrative">${escapeHtml(result.narrative)}</p>` : ""}
      ${rows}
      <p class="themes-basis">${escapeHtml(resolution.detail || "")} ${escapeHtml(result.basis || "")}</p>`;
  } catch (error) {
    // A failed roll-up must not cast doubt on a landscape that IS correct — but if the request never
    // reached the server, nothing above was fetched either and saying it is unaffected would be false.
    status.textContent = error?.unreachable
      ? `Ownership could not be resolved — ${error.message} Anything shown above may be out of date.`
      : "Ownership could not be resolved — the evidence above is unaffected.";
  }
}

async function readThemes(condition) {
  const section = $("#themes");
  const status = $("#themes-status");
  const body = $("#themes-body");
  if (!section || !status || !body) return; // render() owns the block; nothing to fill before it runs
  const stopProgress = trackProgress((text) => {
    status.innerHTML = `<span class="spinner"></span>${text}`;
  });
  try {
    const result = await invokeLens("trial-themes", { condition });
    const clusters = list(result.clusters);
    // A written summary with no clean grouping is still worth showing.
    if (!clusters.length && !result.narrative && !result.digest) {
      status.textContent = "These trials could not be grouped.";
      return;
    }
    status.textContent = result.readAcross ? `Read across ${result.readAcross} trials` : "";
    // The prose leads and the groups substantiate it: a reader gets the gist in a sentence or two and
    // can then check it against counts drawn from the same rows.
    const digest = result.digest ? `<p class="themes-digest">${escapeHtml(result.digest)}</p>` : "";
    const max = clusters.reduce((m, c) => Math.max(m, Number(c.size) || 0), 0) || 1;
    // <details> so a group opens without JS and stays keyboard- and screen-reader-navigable.
    const rows = clusters.map((c) => `
      <details class="cluster">
        <summary>
          <span class="cluster-label">${escapeHtml(c.label)}</span>
          <span class="cluster-track"><span class="cluster-bar" style="width:${Math.max(3, ((Number(c.size) || 0) / max) * 100)}%"></span></span>
          <span class="cluster-count">${escapeHtml(c.size)}<small>${escapeHtml(c.share)}%</small></span>
        </summary>
        <ul class="cluster-examples">
          ${list(c.examples).map(x => `<li>${escapeHtml(x)}</li>`).join("") || "<li>No example titles were returned.</li>"}
        </ul>
      </details>`).join("");

    body.innerHTML = `
      ${digest}
      ${result.narrative ? `<p class="themes-narrative">${escapeHtml(result.narrative)}</p>` : ""}
      ${rows}
      <p class="themes-basis">${escapeHtml(result.basis || "")}</p>`;
  } catch (error) {
    // Same reasoning as the ownership roll-up: only claim the landscape is unaffected when we
    // actually reached the server to find out.
    status.textContent = error?.unreachable
      ? `The thematic reading is unavailable — ${error.message} Anything shown above may be out of date.`
      : "The thematic reading is unavailable — the evidence above is unaffected.";
  } finally {
    stopProgress();
  }
}

async function investigate(condition) {
  $("#error").hidden = true;
  // ONE status signal, in the status bar, in plain words. Three competing ones (a title, a
  // "no source call yet" stamp that contradicted it mid-call, and a panel of internal
  // vocabulary) over a dimmed body read as a broken page rather than a running query.
  $("#spinner").hidden = false;
  $("#live-dot").classList.add("busy");
  $("#answer-title").textContent = `Searching ClinicalTrials.gov for ${condition}…`;
  $("#timestamp").textContent = "Live query running";
  const stopProgress = trackProgress((text) => { $("#timestamp").textContent = text; });
  try {
    render(await invokeLens("trial-landscape", {
      condition,
      phases: "",
      countries: "",
      statuses: ($("#f-status") || {}).value || "",
      ageGroup: ($("#f-age") || {}).value || "",
      sex: ($("#f-sex") || {}).value || "",
    }));
    $("#answer").hidden = false;
    readThemes(condition); // deliberately not awaited — the landscape is already usable
    readSponsors(condition);
  } catch (error) {
    $("#error").textContent = error instanceof Error ? error.message : "The evidence query could not be completed.";
    $("#error").hidden = false;
    $("#answer-title").textContent = "The source traversal did not complete";
  } finally {
    stopProgress();
    $("#spinner").hidden = true;
    $("#live-dot").classList.remove("busy");
  }
}

["#f-status", "#f-age", "#f-sex"].forEach((sel) => {
  const el = $(sel);
  // Changing a filter re-runs the query rather than filtering what is on screen: the point is that
  // the narrowing reaches the registry, and a client-side filter would quietly stop it doing so.
  if (el) el.addEventListener("change", () => {
    const condition = $("#condition").value.trim();
    if (condition) investigate(condition);
  });
});

$("#question-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const condition = $("#condition").value.trim();
  if (condition) investigate(condition);
});
document.querySelectorAll("[data-condition]").forEach((button) => button.addEventListener("click", () => {
  $("#condition").value = button.dataset.condition;
  investigate(button.dataset.condition);
}));
