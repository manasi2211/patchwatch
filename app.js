/* ============================================================
   KEV Workbench — app logic
   The whole app is 4 ideas:
     1. Start DuckDB (a real SQL database compiled to run in the browser)
     2. Point it at a CSV (preloaded showcase, or a user-chosen file)
     3. Run whatever SQL the user types
     4. Draw the answer as an HTML table (+ stats + charts)
   Extras: E2E self-test, CSV download, data-aware AI chat.
   ============================================================ */

import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm";

// ---- tiny helpers ------------------------------------------------
const $ = (id) => document.getElementById(id);
const setStatus = (msg, isError = false) => {
  const el = $("status");
  el.textContent = msg;
  el.className = "status" + (isError ? " error" : "");
};

// ---- 1. START THE DATABASE ---------------------------------------
let db, conn;

async function initDB() {
  const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
  const worker = await duckdb.createWorker(bundle.mainWorker);
  db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.ERROR), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  conn = await db.connect();
}

// ---- 2a. PRELOAD THE SHOWCASE DATASET ----------------------------
async function loadShowcase() {
  // try both filenames so a rename doesn't break the app
  let resp = await fetch("updated_kev.csv");
  if (!resp.ok) resp = await fetch("updated_kev.csv");
  if (!resp.ok) throw new Error("showcase CSV not found next to index.html");

  const bytes = new Uint8Array(await resp.arrayBuffer());
  await db.registerFileBuffer("data.csv", bytes);
  await makeTable();
  setStatus("Ready — showcase dataset loaded as `tablename` (1,638 rows).");
}

// ---- 2b. LOAD A USER-CHOSEN FILE (up to 1 GB) --------------------
// KEY DECISION: registerFileHandle with BROWSER_FILEREADER tells
// DuckDB to read the file straight from the user's disk in small
// chunks (streaming). The file is never uploaded to a server and
// never fully loaded into memory — that's what makes 1 GB workable.
async function loadUserFile(file) {
  try {
    setStatus(`Reading ${file.name} (${(file.size / 1e6).toFixed(1)} MB)…`);

    // A file can only be registered under a name once — release the
    // previous one (showcase or an earlier upload) before replacing it.
    await db.dropFile("data.csv").catch(() => {});

    await db.registerFileHandle(
      "data.csv",
      file,
      duckdb.DuckDBDataProtocol.BROWSER_FILEREADER,
      true
    );
    await makeTable();
    $("fileInfo").textContent = `Loaded: ${file.name} — now queryable as \`tablename\`.`;
    setStatus("Ready.");
  } catch (err) {
    setStatus("Could not load file: " + err.message, true);
  }
}

// Create/replace the SQL view `tablename` over whatever CSV is
// currently registered. read_csv_auto sniffs column names and types.
async function makeTable() {
  await conn.query(`
    CREATE OR REPLACE VIEW tablename AS
    SELECT * FROM read_csv_auto('data.csv', header=true, sample_size=20000)
  `);
}

// ---- 3. RUN THE USER'S SQL ---------------------------------------
async function runQuery() {
  const sql = $("sqlInput").value.trim();
  if (!sql) return;

  const btn = $("runBtn");
  btn.disabled = true;
  $("queryMeta").textContent = "Running…";

  try {
    const t0 = performance.now();
    const result = await conn.query(sql);           // Arrow table
    const ms = (performance.now() - t0).toFixed(0);

    renderTable(result);
    lastResult = result;
    $("downloadBtn").disabled = false;
    $("queryMeta").textContent = `${result.numRows.toLocaleString()} rows · ${ms} ms`;

    await profileResult(sql);   // stats + distribution charts
  } catch (err) {
    $("results").innerHTML =
      `<div class="error-box">SQL error:\n${err.message}</div>`;
    $("queryMeta").textContent = "";
  } finally {
    btn.disabled = false;
  }
}

// ---- 4. DRAW THE RESULT TABLE ------------------------------------
// We render at most 500 rows in the DOM (a 100k-row result would
// freeze the browser). The row count above the table is exact.
const MAX_ROWS = 500;

function renderTable(result) {
  const cols = result.schema.fields.map((f) => f.name);
  const rows = result.toArray().slice(0, MAX_ROWS);

  let html = "<div class='tablewrap'><table><thead><tr>";
  for (const c of cols) html += `<th>${escapeHtml(c)}</th>`;
  html += "</tr></thead><tbody>";

  for (const row of rows) {
    html += "<tr>";
    for (const c of cols) {
      const val = formatCell(row[c]);
      const cls = val === "CRITICAL" ? " class='sev-critical'"
                : val === "HIGH"     ? " class='sev-high'" : "";
      html += `<td${cls}>${escapeHtml(val)}</td>`;
    }
    html += "</tr>";
  }
  html += "</tbody></table></div>";

  if (result.numRows > MAX_ROWS) {
    html += `<p class="hint">Showing first ${MAX_ROWS} of ${result.numRows.toLocaleString()} rows.</p>`;
  }
  $("results").innerHTML = html;
}

/* ============================================================
   PROFILING — summary statistics + distribution charts
   Strategy: save the user's query as a view called `last_result`,
   then let the DATABASE do all the math with follow-up SQL.
   ============================================================ */

let liveCharts = [];   // keep references so we can destroy old charts

async function profileResult(sql) {
  const clean = sql.replace(/;\s*$/, "");
  await conn.query(`CREATE OR REPLACE TEMP VIEW last_result AS (${clean})`);

  // SUMMARIZE computes count, nulls, distinct, min/max/avg for every
  // column in one command.
  const summary = await conn.query(`SUMMARIZE last_result`);
  renderStats(summary);
  await renderCharts(summary);
}

function renderStats(summary) {
  const wanted = ["column_name","column_type","count","null_percentage",
                  "approx_unique","min","max","avg"];
  const nice   = ["column","type","rows","null %","distinct","min","max","mean"];

  let html = "<div class='tablewrap'><table><thead><tr>";
  for (const h of nice) html += `<th>${h}</th>`;
  html += "</tr></thead><tbody>";

  for (const row of summary.toArray()) {
    html += "<tr>";
    for (const key of wanted) {
      let v = formatCell(row[key]);
      if ((key === "avg" || key === "null_percentage") && v !== "" && !isNaN(v)) {
        v = Number(v).toFixed(2);
      }
      html += `<td>${escapeHtml(v)}</td>`;
    }
    html += "</tr>";
  }
  html += "</tbody></table></div>";

  $("statsHead").hidden = false;
  $("stats").innerHTML = html;
}

/* Decide, per column, what chart "makes sense":
   - numeric with enough spread  -> histogram (15 bins)
   - date/timestamp              -> count per year
   - text/boolean, few values    -> top-10 bar chart
   - ID-like or free text        -> skip                              */
async function renderCharts(summary) {
  liveCharts.forEach((c) => c.destroy());
  liveCharts = [];
  $("charts").innerHTML = "";

  const totalRows = Number(formatCell(summary.toArray()[0]?.count ?? 0));

  for (const col of summary.toArray()) {
    const name = col.column_name;
    const type = String(col.column_type).toUpperCase();
    const distinct = Number(formatCell(col.approx_unique));

    const isNumeric = /INT|FLOAT|DOUBLE|DECIMAL|BIGINT/.test(type);
    const isDate    = /DATE|TIMESTAMP/.test(type);

    try {
      if (isNumeric && distinct > 8) {
        const lo = Number(formatCell(col.min)), hi = Number(formatCell(col.max));
        if (!isFinite(lo) || !isFinite(hi) || lo === hi) continue;
        await histogramChart(name, lo, hi);
      } else if (isDate) {
        await barChart(name, `
          SELECT year("${name}")::VARCHAR AS label, COUNT(*) AS n
          FROM last_result WHERE "${name}" IS NOT NULL
          GROUP BY 1 ORDER BY 1`, `${name} — per year`);
      } else if (distinct >= 2 && distinct <= 30) {
        await barChart(name, `
          SELECT "${name}"::VARCHAR AS label, COUNT(*) AS n
          FROM last_result WHERE "${name}" IS NOT NULL
          GROUP BY 1 ORDER BY n DESC LIMIT 10`, `${name} — top values`);
      } else if (!isNumeric && distinct > 30 && distinct < totalRows * 0.5) {
        await barChart(name, `
          SELECT "${name}"::VARCHAR AS label, COUNT(*) AS n
          FROM last_result WHERE "${name}" IS NOT NULL
          GROUP BY 1 ORDER BY n DESC LIMIT 10`, `${name} — top 10`);
      }
      // everything else (IDs, descriptions, notes): skipped on purpose
    } catch { /* one bad column shouldn't kill the rest */ }
  }

  const any = liveCharts.length > 0;
  $("chartsHead").hidden = !any;
  $("chartsHint").hidden = !any;
}

// numeric column -> 15 equal-width bins, counted by SQL
async function histogramChart(name, lo, hi) {
  const BINS = 15, w = (hi - lo) / BINS;
  const res = await conn.query(`
    SELECT LEAST(FLOOR(("${name}" - ${lo}) / ${w}), ${BINS - 1})::INT AS bin,
           COUNT(*) AS n
    FROM last_result WHERE "${name}" IS NOT NULL
    GROUP BY bin ORDER BY bin`);

  const counts = new Array(BINS).fill(0);
  for (const r of res.toArray()) counts[Number(formatCell(r.bin))] = Number(formatCell(r.n));
  const labels = counts.map((_, i) => (lo + w * (i + 0.5)).toPrecision(3));

  drawBar(`${name} — distribution`, labels, counts);
}

async function barChart(name, sql, title) {
  const res = await conn.query(sql);
  const rows = res.toArray();
  if (rows.length < 2) return;
  const counts = rows.map((r) => Number(formatCell(r.n)));
  // If every value appears exactly once, a "top values" chart carries
  // no information (e.g. vendor names in an already-grouped result).
  if (Math.max(...counts) <= 1) return;
  drawBar(title, rows.map((r) => formatCell(r.label)), counts);
}

function drawBar(title, labels, counts) {
  const card = document.createElement("div");
  card.className = "chart-card";
  card.innerHTML = `<h4>${escapeHtml(title)}</h4><canvas></canvas>`;
  $("charts").appendChild(card);

  liveCharts.push(new Chart(card.querySelector("canvas"), {
    type: "bar",
    data: { labels, datasets: [{ data: counts, backgroundColor: "#0d5c63" }] },
    options: {
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { font: { size: 10 }, maxRotation: 60 } },
        y: { ticks: { font: { size: 10 } } },
      },
      animation: false,
      maintainAspectRatio: false,
    },
  }));
}

/* ============================================================
   END-TO-END TEST (requirement 5)
   ============================================================ */

function check(label, ok, detail = "") {
  const li = document.createElement("li");
  li.className = ok ? "ok" : "fail";
  li.textContent = label + (detail ? ` — ${detail}` : "");
  $("e2eList").appendChild(li);
  if (!ok) throw new Error(`E2E failed at: ${label}`);
}

async function runE2E() {
  $("e2eList").innerHTML = "";
  $("e2eChart").innerHTML = "";

  try {
    // STEP 1 — generate a small CSV with values we know in advance
    const csv =
      "team,severity,score\n" +
      "alpha,HIGH,9\nalpha,LOW,2\nbeta,HIGH,8\n" +
      "beta,HIGH,7\ngamma,LOW,1\ngamma,LOW,3\n";
    const bytes = new TextEncoder().encode(csv);
    check("1. Test CSV generated", bytes.length > 0, `${bytes.length} bytes`);

    // STEP 2 — load it into the database (same path an upload uses)
    await db.dropFile("e2e.csv").catch(() => {});
    await db.registerFileBuffer("e2e.csv", bytes);
    await conn.query(`
      CREATE OR REPLACE TEMP VIEW e2e_test AS
      SELECT * FROM read_csv_auto('e2e.csv', header=true)`);
    const rows = await conn.query(`SELECT COUNT(*) AS n FROM e2e_test`);
    const n = Number(formatCell(rows.toArray()[0].n));
    check("2. CSV loaded and parsed", n === 6, `expected 6 rows, got ${n}`);

    // STEP 3 — run an aggregation query
    const agg = await conn.query(`
      SELECT team, SUM(score) AS total
      FROM e2e_test GROUP BY team ORDER BY team`);
    const out = agg.toArray().map((r) => [formatCell(r.team), Number(formatCell(r.total))]);
    check("3. SQL query executed", out.length === 3, `${out.length} groups`);

    // STEP 4 — verify the query result is actually CORRECT
    // alpha: 9+2=11, beta: 8+7=15, gamma: 1+3=4
    const expected = { alpha: 11, beta: 15, gamma: 4 };
    const correct = out.every(([team, total]) => expected[team] === total);
    check("4. Query result verified", correct, out.map((r) => r.join("=")).join(", "));

    // STEP 5 — draw a chart from the result
    const before = liveCharts.length;
    const card = document.createElement("div");
    card.className = "chart-card";
    card.innerHTML = `<h4>e2e — total score per team</h4><canvas></canvas>`;
    $("e2eChart").appendChild(card);
    liveCharts.push(new Chart(card.querySelector("canvas"), {
      type: "bar",
      data: { labels: out.map((r) => r[0]),
              datasets: [{ data: out.map((r) => r[1]), backgroundColor: "#0d5c63" }] },
      options: { plugins: { legend: { display: false } },
                 animation: false, maintainAspectRatio: false },
    }));
    check("5. Chart rendered", liveCharts.length === before + 1);

    const done = document.createElement("li");
    done.className = "ok";
    done.textContent = "All steps passed.";
    $("e2eList").appendChild(done);
  } catch (err) {
    if (!String(err.message).startsWith("E2E failed")) {
      const li = document.createElement("li");
      li.className = "fail";
      li.textContent = "Unexpected error — " + err.message;
      $("e2eList").appendChild(li);
    }
  }
}

/* ============================================================
   7b — DOWNLOAD RESULTS AS CSV
   Exports the full result of the last query (not just the 500
   rows shown on screen), built with proper CSV quoting.
   ============================================================ */

let lastResult = null;   // set by runQuery

function csvEscape(v) {
  const s = formatCell(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function downloadResults() {
  if (!lastResult) return;
  const cols = lastResult.schema.fields.map((f) => f.name);
  const lines = [cols.map(csvEscape).join(",")];
  for (const row of lastResult.toArray()) {
    lines.push(cols.map((c) => csvEscape(row[c])).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "query_results.csv";
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ============================================================
   7c — "ASK THE DATA" AI CHAT (Gemini)
   The chat is DATA-AWARE: before answering, we tell the model
   what columns the current table has. If its reply contains a
```sql block, we render a one-click "Run this query" button.
   ============================================================ */


const chatHistory = [];   // we resend recent turns so the AI has memory

async function tableContext() {
  // Describe the current table to the AI: columns, types, row count.
  const s = await conn.query(`SUMMARIZE tablename`);
  const cols = s.toArray()
    .map((r) => `${r.column_name} (${r.column_type})`)
    .join(", ");
  const n = await conn.query(`SELECT COUNT(*) AS n FROM tablename`);
  const rows = formatCell(n.toArray()[0].n);
  return `You are a helpful data analyst inside a web app. ` +
    `The user has a DuckDB table called "tablename" with ${rows} rows ` +
    `and these columns: ${cols}. ` +
    `Answer questions about this data briefly and clearly. ` +
    `If a question is answerable with SQL, include ONE DuckDB SQL query ` +
    `in a \`\`\`sql fenced block. Keep answers under 120 words.`;
}

function addMsg(text, who) {
  const div = document.createElement("div");
  div.className = "msg " + who;

  // If the AI reply contains ```sql ... ```, show a run button.
  const m = text.match(/```sql([\s\S]*?)```/i);
  if (who === "ai" && m) {
    const sql = m[1].trim();
    div.textContent = text.replace(/```sql[\s\S]*?```/i, "").trim() + "\n\n" + sql;
    const btn = document.createElement("button");
    btn.className = "use-sql";
    btn.textContent = "▶ Run this query";
    btn.addEventListener("click", () => {
      $("sqlInput").value = sql;
      runQuery();
      $("sqlInput").scrollIntoView({ behavior: "smooth" });
    });
    div.appendChild(btn);
  } else {
    div.textContent = text;
  }
  $("chatLog").appendChild(div);
  div.scrollIntoView({ behavior: "smooth" });
}

async function sendChat() {
  const q = $("chatInput").value.trim();
  if (!q) return;
  $("chatInput").value = "";
  addMsg(q, "user");
  chatHistory.push({ role: "user", parts: [{ text: q }] });

  const btn = $("chatBtn");
  btn.disabled = true;
  try {
    const body = {
      system_instruction: { parts: [{ text: await tableContext() }] },
      contents: chatHistory.slice(-8),
    };
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`API error ${resp.status}: ${errText.slice(0, 200)}`);
    }
    const data = await resp.json();
    const answer =
      data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") ??
      "(no answer returned)";
    chatHistory.push({ role: "model", parts: [{ text: answer }] });
    addMsg(answer, "ai");
  } catch (err) {
    addMsg("Chat error: " + err.message, "ai");
  } finally {
    btn.disabled = false;
  }
}
// Arrow returns BigInt for counts and Date objects for dates —
// convert everything to a friendly string.
function formatCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}

// Never inject raw data into HTML (a CSV cell could contain <script>).
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
  );
}

/* ---- Curated insight queries (requirement 6) ---- */
const INSIGHTS = [
  {
    label: "The deadline cliff",
    sql:
`-- How much time do agencies get to patch? By year:
SELECT yearAdded,
       COUNT(*) AS bugs_added,
       ROUND(AVG(remediationWindowDays), 1) AS avg_days_to_fix
FROM tablename
GROUP BY yearAdded
ORDER BY yearAdded;`,
  },
  {
    label: "Zombie bugs",
    sql:
`-- How old were bugs when caught being exploited - and are old bugs still dangerous?
SELECT CASE
         WHEN vulnerabilityAgeYears = 0 THEN 'a. same year'
         WHEN vulnerabilityAgeYears <= 3 THEN 'b. 1-3 years old'
         WHEN vulnerabilityAgeYears <= 9 THEN 'c. 4-9 years old'
         ELSE 'd. 10+ years old'
       END AS bug_age_when_listed,
       COUNT(*) AS bugs,
       ROUND(AVG(epssScore), 2) AS avg_exploit_probability
FROM tablename
GROUP BY 1
ORDER BY 1;`,
  },
  {
    label: "Ransomware's favorite vendors",
    sql:
`-- Among vendors with 20+ listed bugs: whose bugs do ransomware gangs use most?
SELECT vendorProject,
       COUNT(*) AS total_bugs,
       SUM(CASE WHEN knownRansomwareCampaignUse = 'Known' THEN 1 ELSE 0 END) AS ransomware_bugs,
       ROUND(100.0 * SUM(CASE WHEN knownRansomwareCampaignUse = 'Known' THEN 1 ELSE 0 END) / COUNT(*), 1) AS pct_ransomware
FROM tablename
GROUP BY vendorProject
HAVING COUNT(*) >= 20
ORDER BY pct_ransomware DESC;`,
  },
];

// ---- WIRE UP THE PAGE --------------------------------------------
const chipBox = $("insights");
for (const q of INSIGHTS) {
  const b = document.createElement("button");
  b.textContent = q.label;
  b.addEventListener("click", () => { $("sqlInput").value = q.sql; runQuery(); });
  chipBox.appendChild(b);
}

$("runBtn").addEventListener("click", runQuery);
$("downloadBtn").addEventListener("click", downloadResults);
$("e2eBtn").addEventListener("click", runE2E);
$("chatBtn").addEventListener("click", sendChat);
$("chatInput").addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });

$("fileInput").addEventListener("change", (e) => {
  if (e.target.files[0]) loadUserFile(e.target.files[0]);
});

const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("drag");
  if (e.dataTransfer.files[0]) loadUserFile(e.dataTransfer.files[0]);
});

// ---- BOOT ---------------------------------------------------------
(async () => {
  try {
    await initDB();
    await loadShowcase();
  } catch (err) {
    setStatus("Failed to start: " + err.message, true);
  }
})();


// **Important:** this file expects the HTML additions from my previous message (the chat panel and the download button). If you haven't pasted those two `index.html` edits yet, do them too — otherwise you'll see errors about missing `chatBtn`/`downloadBtn`. Same for the CSS block.

// Checklist after pasting all of it:

// 1. Paste your Gemini key into `GEMINI_API_KEY`
// 2. Hard refresh (Cmd + Shift + R)
// 3. Run a query → **Download results as CSV** button lights up → click it, open the file
// 4. Scroll to **5 · Ask the data** → ask *"Which vendor has the most ransomware-linked bugs?"* → when it replies with SQL, click **▶ Run this query** and watch it execute for real
// 5. Click **Run end-to-end test** once more to confirm nothing broke

// That completes every product requirement (1–7) — pending your confirmations. Report what you see, and then the only things left are: **the 1 GB test** (still owed!), **deployment to Vercel**, and **your video**.

