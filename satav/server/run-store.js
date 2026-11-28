"use strict";
// 运行记录存储（P0-3 / W1）
// 目录约定（与 docs/报告模板说明.md 一致）：
//   server/data/runs.jsonl                 一行一条运行摘要（runId、配置快照、时间、状态）
//   server/data/{runId}/run.json           本次运行的完整元数据（含环境、录像索引）
//   server/data/{runId}/events.jsonl       事件时间线（控制下发、中断、画质完成等）
//   server/data/{runId}/metrics.jsonl      1 s 粒度指标样本
//   server/data/{runId}/quality.json       客观质量评估结果
//   server/reports/{runId}.md              自动生成的 Markdown 报告

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = path.join(__dirname, "data");
const REPORTS_DIR = path.join(__dirname, "reports");
const RUNS_FILE = path.join(DATA_DIR, "runs.jsonl");

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function newRunId(date) {
  const d = date instanceof Date ? date : new Date();
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString("hex")}`;
}

function runDir(runId) {
  return path.join(DATA_DIR, runId);
}

function runFile(runId) {
  return path.join(runDir(runId), "run.json");
}

function reportFile(runId) {
  return path.join(REPORTS_DIR, `${runId}.md`);
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    return [];
  }
}

function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + "\n");
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return fallback;
  }
}

function listRunRecords() {
  return readJsonl(RUNS_FILE);
}

function rewriteRuns(records) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${RUNS_FILE}.tmp`;
  fs.writeFileSync(tmp, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  fs.renameSync(tmp, RUNS_FILE);
}

// 创建一次运行；config 为“启动时”的链路配置快照，env 为运行端/评估端环境。
function startRun(options) {
  ensureDirs();
  const o = options || {};
  const now = new Date();
  const run = {
    schema: "satav-run/1",
    runId: o.runId || newRunId(now),
    sourceType: o.sourceType || "browser",
    scenario: o.scenario || null,
    encPolicy: o.encPolicy || null,
    startedAt: now.toISOString(),
    endedAt: null,
    status: "running",
    linkBackend: o.linkBackend || process.env.LINK_BACKEND || "netns",
    config: o.config || {},
    // 拓扑快照（id/file/sha256/doc）与运行期路径证据；历史 netns run 为 null。
    topology: o.topology || null,
    pathEvidence: null,
    // M4：故障注入事件与前后证据（非 OSPF run 为空数组）。
    faults: [],
    configFinal: null,
    env: o.env || null,
    recordings: {},
    qualityFile: null,
    reportFile: null,
    summary: null,
    notes: o.notes || null,
  };
  const dir = runDir(run.runId);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(runFile(run.runId), run);
  appendJsonl(RUNS_FILE, run);
  appendEvent(run.runId, {
    type: "run.started",
    sourceType: run.sourceType,
    scenario: run.scenario,
    linkBackend: run.linkBackend,
  });
  return run;
}

function getRun(runId) {
  const run = readJson(runFile(runId), null);
  if (run) return run;
  return listRunRecords().find((r) => r.runId === runId) || null;
}

function updateRun(runId, patch, options) {
  const current = getRun(runId);
  if (!current) throw new Error(`unknown run: ${runId}`);
  const next = Object.assign({}, current, patch || {}, { updatedAt: new Date().toISOString() });
  writeJsonAtomic(runFile(runId), next);
  if (!options || options.noIndex !== true) {
    const records = listRunRecords();
    const idx = records.findIndex((r) => r.runId === runId);
    if (idx >= 0) {
      records[idx] = Object.assign({}, records[idx], patch || {}, {
        updatedAt: next.updatedAt,
      });
    } else {
      records.push(next);
    }
    rewriteRuns(records);
  }
  return next;
}

function appendEvent(runId, event) {
  if (!runId) return;
  appendJsonl(path.join(runDir(runId), "events.jsonl"), Object.assign(
    { ts: new Date().toISOString() },
    event || {}
  ));
}

function appendMetric(runId, sample) {
  if (!runId) return;
  appendJsonl(path.join(runDir(runId), "metrics.jsonl"), Object.assign(
    { ts: new Date().toISOString() },
    sample || {}
  ));
}

function readEvents(runId) {
  return readJsonl(path.join(runDir(runId), "events.jsonl"));
}

function readMetrics(runId) {
  return readJsonl(path.join(runDir(runId), "metrics.jsonl"));
}

function readQuality(runId) {
  return readJson(path.join(runDir(runId), "quality.json"), null);
}

function saveQuality(runId, quality) {
  const file = path.join(runDir(runId), "quality.json");
  writeJsonAtomic(file, quality);
  updateRun(runId, { qualityFile: file });
  return file;
}

function finishRun(runId, options) {
  const o = options || {};
  const run = getRun(runId);
  if (!run) throw new Error(`unknown run: ${runId}`);
  const metrics = readMetrics(runId);
  const events = readEvents(runId);
  const patch = {
    endedAt: o.endedAt || new Date().toISOString(),
    status: o.status || "completed",
    configFinal: o.configFinal || run.configFinal || null,
    recordings: Object.assign({}, run.recordings || {}, o.recordings || {}),
    summary: o.summary || {
      metricsSamples: metrics.length,
      events: events.length,
    },
    notes: o.notes || run.notes || null,
  };
  if (o.qualityFile) patch.qualityFile = o.qualityFile;
  if (o.reportFile) patch.reportFile = o.reportFile;
  const next = updateRun(runId, patch);
  appendEvent(runId, {
    type: "run.finished",
    status: next.status,
    metricsSamples: patch.summary.metricsSamples,
    reportFile: next.reportFile,
  });
  return next;
}

function listRuns(limit) {
  ensureDirs();
  const records = listRunRecords().sort((a, b) =>
    String(b.startedAt || "").localeCompare(String(a.startedAt || ""))
  );
  return typeof limit === "number" ? records.slice(0, limit) : records;
}

function pathInfo(file) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return { path: file, size: st.size, mtime: st.mtime.toISOString() };
  } catch (e) {
    return { path: file, size: null, mtime: null, missing: true };
  }
}

module.exports = {
  DATA_DIR,
  REPORTS_DIR,
  RUNS_FILE,
  newRunId,
  ensureDirs,
  runDir,
  runFile,
  reportFile,
  startRun,
  getRun,
  updateRun,
  appendEvent,
  appendMetric,
  readEvents,
  readMetrics,
  readQuality,
  saveQuality,
  finishRun,
  listRuns,
  listRunRecords,
  pathInfo,
};
