/**
 * quiz-tool Sync Server
 * Express backend for cloud sync of custom question banks and wrong-answer records.
 *
 * Tech: Express (CommonJS), in-memory Map + JSON file persistence
 * Port: process.env.PORT || 3001
 */

"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3001;
const DATA_FILE = path.join(__dirname, "_sync_data.json");
const AUTO_SAVE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const SYNC_CODE_LENGTH = 6;
const SYNC_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I/1/O/0 to avoid confusion

/* ===================== In-Memory Data Store ===================== */
/** @type {Map<string, {data: object, updatedAt: string}>} */
let store = new Map();

/* ===================== Helpers ===================== */

/**
 * Generate a random sync code of specified length using unambiguous characters.
 * @param {number} len
 * @returns {string}
 */
function generateSyncCode(len) {
  const charsLen = SYNC_CODE_CHARS.length;
  let code = "";
  for (let i = 0; i < len; i++) {
    code += SYNC_CODE_CHARS.charAt(Math.floor(Math.random() * charsLen));
  }
  return code;
}

/**
 * Deep-merge two objects by union at the subject level.
 * For customSubjects: merge by subject name. If both sides have the same subject,
 * keep the one with more questions (questions only grow).
 * For wrongIds: union the ID arrays per subject.
 *
 * @param {object} base  - server-side data
 * @param {object} incoming - client-side data
 * @returns {{merged: object, changed: boolean}}
 */
function deepMerge(base, incoming) {
  let changed = false;
  const merged = {
    customSubjects: {},
    wrongIds: {},
  };

  // Merge customSubjects
  const baseCS = (base && base.customSubjects) ? base.customSubjects : {};
  const incCS = (incoming && incoming.customSubjects) ? incoming.customSubjects : {};

  const allCSKeys = new Set([...Object.keys(baseCS), ...Object.keys(incCS)]);
  for (const key of allCSKeys) {
    const b = baseCS[key];
    const inc = incCS[key];
    if (!inc) {
      merged.customSubjects[key] = b;
    } else if (!b) {
      merged.customSubjects[key] = inc;
      changed = true;
    } else {
      // Both exist: keep the one with more questions
      const bLen = (b.questions && b.questions.length) || 0;
      const incLen = (inc.questions && inc.questions.length) || 0;
      if (incLen > bLen) {
        merged.customSubjects[key] = inc;
        changed = true;
      } else {
        merged.customSubjects[key] = b;
      }
    }
  }

  // Merge wrongIds: union per subject
  const baseWI = (base && base.wrongIds) ? base.wrongIds : {};
  const incWI = (incoming && incoming.wrongIds) ? incoming.wrongIds : {};

  const allWIKeys = new Set([...Object.keys(baseWI), ...Object.keys(incWI)]);
  for (const key of allWIKeys) {
    const bArr = (baseWI[key] && Array.isArray(baseWI[key])) ? baseWI[key] : [];
    const incArr = (incWI[key] && Array.isArray(incWI[key])) ? incWI[key] : [];
    const unionSet = new Set([...bArr, ...incArr]);
    const unionArr = Array.from(unionSet).sort((a, b2) => a - b2);
    if (unionArr.length > bArr.length) {
      changed = true;
    }
    merged.wrongIds[key] = unionArr;
  }

  return { merged, changed };
}

/* ===================== JSON File Persistence ===================== */

/** Load data from disk on startup. */
function loadFromFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, "utf-8");
      const data = JSON.parse(raw);
      if (data && typeof data === "object") {
        for (const [code, entry] of Object.entries(data)) {
          if (entry && entry.data && entry.updatedAt) {
            store.set(code, { data: entry.data, updatedAt: entry.updatedAt });
          }
        }
        console.log("[sync-server] Loaded " + store.size + " sync entries from file.");
      }
    }
  } catch (err) {
    console.warn("[sync-server] Failed to load data file: " + err.message);
  }
}

/** Save all data to disk. */
function saveToFile() {
  try {
    const obj = {};
    for (const [code, entry] of store.entries()) {
      obj[code] = entry;
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(obj, null, 2), "utf-8");
  } catch (err) {
    console.warn("[sync-server] Failed to save data file: " + err.message);
  }
}

/* ===================== Express App ===================== */

const app = express();

// CORS: allow all origins (this is a personal tool)
app.use(function (req, res, next) {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Parse JSON bodies
app.use(express.json({ limit: "10mb" }));

/* ===================== API Endpoints ===================== */

/**
 * POST /api/sync/create
 * Create a new sync code with empty data.
 * Response: { code, data: { customSubjects: {}, wrongIds: {} }, updatedAt }
 */
app.post("/api/sync/create", function (req, res) {
  try {
    const code = generateSyncCode(SYNC_CODE_LENGTH);
    const defaultData = {
      customSubjects: {},
      wrongIds: {},
    };
    const now = new Date().toISOString();
    store.set(code, { data: defaultData, updatedAt: now });
    res.status(201).json({ code: code, data: defaultData, updatedAt: now });
  } catch (err) {
    console.error("[sync-server] POST /api/sync/create error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /api/sync/:code
 * Fetch data for a sync code.
 * Response: { data, updatedAt }  or  404 { error: "Sync code not found" }
 */
app.get("/api/sync/:code", function (req, res) {
  try {
    const code = req.params.code;
    if (!store.has(code)) {
      return res.status(404).json({ error: "Sync code not found" });
    }
    const entry = store.get(code);
    res.json({ data: entry.data, updatedAt: entry.updatedAt });
  } catch (err) {
    console.error("[sync-server] GET /api/sync/:code error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * POST /api/sync/:code
 * Push data to sync. Performs deep merge.
 * Request body: { data: { customSubjects, wrongIds }, clientUpdatedAt }
 * Response: merged data + updatedAt
 */
app.post("/api/sync/:code", function (req, res) {
  try {
    const code = req.params.code;
    if (!store.has(code)) {
      return res.status(404).json({ error: "Sync code not found" });
    }
    const entry = store.get(code);
    const incoming = req.body.data;
    if (!incoming || typeof incoming !== "object") {
      return res.status(400).json({ error: "Missing or invalid 'data' field" });
    }

    const { merged, changed } = deepMerge(entry.data, incoming);

    if (changed) {
      const now = new Date().toISOString();
      store.set(code, { data: merged, updatedAt: now });
      res.json({ data: merged, updatedAt: now });
    } else {
      // No changes on server side — return current server data unchanged
      res.json({ data: entry.data, updatedAt: entry.updatedAt });
    }
  } catch (err) {
    console.error("[sync-server] POST /api/sync/:code error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * DELETE /api/sync/:code
 * Delete sync data (optional cleanup).
 */
app.delete("/api/sync/:code", function (req, res) {
  try {
    const code = req.params.code;
    if (!store.has(code)) {
      return res.status(404).json({ error: "Sync code not found" });
    }
    store.delete(code);
    res.json({ success: true, message: "Sync data deleted" });
  } catch (err) {
    console.error("[sync-server] DELETE /api/sync/:code error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ===================== Startup ===================== */

// Load persisted data from disk
loadFromFile();

// Auto-save every 10 minutes
setInterval(function () {
  if (store.size > 0) {
    saveToFile();
  }
}, AUTO_SAVE_INTERVAL_MS);

// Also save on process exit (graceful shutdown)
process.on("SIGINT", function () {
  saveToFile();
  process.exit(0);
});
process.on("SIGTERM", function () {
  saveToFile();
  process.exit(0);
});

// Start server
app.listen(PORT, function () {
  console.log("[sync-server] Quiz sync server running on http://localhost:" + PORT);
  console.log("[sync-server] Data file: " + DATA_FILE);
});
