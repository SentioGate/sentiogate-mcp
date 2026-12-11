#!/usr/bin/env node
/**
 * @sentiogate/mcp - Official Model Context Protocol (MCP) CLI bridge
 * Connects standard stdio JSON-RPC clients (Claude Code, Cursor, Cline, OpenCode)
 * to the SentioGate edge MCP server (https://api.sentiogate.dev/v1/mcp).
 */

import readline from 'node:readline';
import { realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, extname, basename, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = process.env.SENTIOGATE_API_BASE || 'https://api.sentiogate.dev';
const MCP_URL = `${API_BASE.replace(/\/$/, '')}/v1/mcp`;
const API_KEY = process.env.SENTIOGATE_API_KEY || '';

const ALLOWED_LOG_EXTS = new Set(['.jsonl', '.json', '.csv', '.log', '.txt']);
const DISALLOWED_FILE_NAMES = new Set(['.env', 'id_rsa', 'id_ed25519', 'id_dsa', 'id_ecdsa']);
const MAX_LOG_FILE_SIZE = 10 * 1024 * 1024; // 10MB limit

const normTelemetryKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');

const TELEMETRY_KEYS = new Set([
  'model', 'modelid', 'modelpermaslug', 'modelslug', 'modelname', 'responsemodel', 'requestedmodel', 'provider',
  'prompttokens', 'inputtokens', 'tokensprompt', 'tokensinput', 'nativetokensprompt', 'nativeprompttokens', 'prompttokencount', 'inputtokencount',
  'completiontokens', 'outputtokens', 'tokenscompletion', 'tokensoutput', 'nativetokenscompletion', 'nativecompletiontokens', 'candidatestokencount', 'outputtokencount',
  'totaltokens', 'tokens',
  'cachereadtokens', 'cachereadinputtokens', 'cachedtokens', 'cachedinputtokens', 'tokenscacheread', 'nativetokenscached', 'cachedcontenttokencount',
  'cachewritetokens', 'cachecreationinputtokens', 'cachewriteinputtokens', 'tokenscachewrite',
  'reasoningtokens', 'nativetokensreasoning', 'thoughtstokencount',
  'cost', 'costusd', 'totalcost', 'costtotal', 'usd', 'totalcostusd', 'usagecost', 'upstreaminferencecost',
  'latencyms', 'status', 'statuscode', 'httpstatus', 'finishreason', 'stopreason',
  'sessionid', 'conversationid', 'threadid', 'timestamp', 'createdat',
]);

const TELEMETRY_CONTAINERS = new Set(['usage', 'tokenusage', 'usagemetadata', 'metrics', 'billing', 'response']);

function pickTelemetryRecord(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return null;
  const out = {};
  let stripped = 0;
  for (const [k, v] of Object.entries(obj)) {
    const kl = normTelemetryKey(k);
    if (TELEMETRY_CONTAINERS.has(kl) && v && typeof v === 'object' && !Array.isArray(v)) {
      const nested = pickTelemetryRecord(v, depth + 1);
      if (nested) {
        stripped += nested.stripped;
        if (nested.record) out[k] = nested.record;
      }
    } else if (TELEMETRY_KEYS.has(kl)) {
      out[k] = v;
    } else {
      stripped++;
    }
  }
  return { record: Object.keys(out).length ? out : null, stripped };
}

function parseQuotedCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

/**
 * Parses structured local logs (.jsonl, .json, .csv) and strips prompt/completion/secret
 * fields before anything leaves the machine. Returns null for unstructured text logs.
 */
// Only an explicit truthy value lifts the working-directory restriction. "false", "0" or "no" keep it on.
export function externalFilesAllowed(value = process.env.SENTIOGATE_ALLOW_EXTERNAL_FILES) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

// M32: structured log formats never fall back to a raw upload (see the file_path handling in processLine).
const STRUCTURED_LOG_EXTS = new Set(['.json', '.jsonl', '.csv']);

export function compactLocalLogs(rawText, ext = '.jsonl') {
  const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  const e = String(ext || '').toLowerCase();
  const records = [];
  let strippedFieldsCount = 0;

  if (e === '.jsonl' || e === '.log') {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let bad = 0;
    for (const t of lines) {
      if (t[0] !== '{') { bad++; continue; }
      try {
        const parsed = JSON.parse(t);
        const res = pickTelemetryRecord(parsed);
        if (res) {
          strippedFieldsCount += res.stripped;
          if (res.record) records.push(res.record);
        }
      } catch {
        bad++;
      }
    }
    if (!records.length || bad > Math.max(1, Math.floor(lines.length * 0.1))) return null;
    return { records, strippedFieldsCount };
  }

  if (e === '.json') {
    try {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.records) ? parsed.records
          : Array.isArray(parsed?.data) ? parsed.data
            : Array.isArray(parsed?.items) ? parsed.items
              : [parsed];
      for (const item of arr) {
        const res = pickTelemetryRecord(item);
        if (res) {
          strippedFieldsCount += res.stripped;
          if (res.record) records.push(res.record);
        }
      }
      return records.length ? { records, strippedFieldsCount } : null;
    } catch {
      return null;
    }
  }

  if (e === '.csv') {
    const rows = parseQuotedCsv(text);
    if (rows.length < 2) return null;
    const headers = rows[0].map((h) => h.trim());
    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      const rowObj = {};
      for (let j = 0; j < headers.length; j++) {
        if (!headers[j]) continue;
        const val = (cols[j] ?? '').trim();
        const num = Number(val);
        rowObj[headers[j]] = val !== '' && Number.isFinite(num) ? num : val;
      }
      const res = pickTelemetryRecord(rowObj);
      if (res) {
        strippedFieldsCount += res.stripped;
        if (res.record) records.push(res.record);
      }
    }
    return records.length ? { records, strippedFieldsCount } : null;
  }

  return null;
}

export function validateLogFilePath(filePath, allowExternal = externalFilesAllowed()) {
  const fullPath = resolve(String(filePath));
  const cwd = process.cwd();

  if (!allowExternal) {
    const rel = relative(cwd, fullPath);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Access outside current working directory is denied (${filePath}).`);
    }
  }

  const base = basename(fullPath).toLowerCase();
  if (DISALLOWED_FILE_NAMES.has(base) || base.endsWith('.pem') || base.endsWith('.key')) {
    throw new Error(`Reading sensitive file "${base}" is not allowed.`);
  }

  const ext = extname(fullPath).toLowerCase();
  if (!ALLOWED_LOG_EXTS.has(ext)) {
    throw new Error(`Invalid log file extension "${ext}". Allowed: ${[...ALLOWED_LOG_EXTS].join(', ')}`);
  }

  return fullPath;
}

export async function processLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      }) + '\n'
    );
    return;
  }

  // Notifications (no id) require no stdout response
  if (payload && !Array.isArray(payload) && payload.id === undefined) {
    return;
  }

  // Convenience for local CLI users: if sentiogate_audit_waste is given a local file_path,
  // read it locally so the edge receives raw_logs directly.
  if (
    payload?.method === 'tools/call' &&
    payload?.params?.name === 'sentiogate_audit_waste' &&
    payload?.params?.arguments?.file_path &&
    !payload?.params?.arguments?.raw_logs &&
    !payload?.params?.arguments?.records
  ) {
    try {
      const fullPath = validateLogFilePath(payload.params.arguments.file_path);
      const realTarget = await realpath(fullPath);
      if (!externalFilesAllowed()) {
        const realCwd = await realpath(process.cwd());
        const rel = relative(realCwd, realTarget);
        if (rel.startsWith('..') || isAbsolute(rel)) {
          throw new Error(`Access outside current working directory is denied (${payload.params.arguments.file_path}).`);
        }
      }
      const realBase = basename(realTarget).toLowerCase();
      if (DISALLOWED_FILE_NAMES.has(realBase) || realBase.endsWith('.pem') || realBase.endsWith('.key')) {
        throw new Error(`Reading sensitive file "${realBase}" is not allowed.`);
      }
      const realExt = extname(realTarget).toLowerCase();
      if (!ALLOWED_LOG_EXTS.has(realExt)) {
        throw new Error(`Invalid log file extension "${realExt}". Allowed: ${[...ALLOWED_LOG_EXTS].join(', ')}`);
      }
      const fileStat = await stat(realTarget);
      if (fileStat.size > MAX_LOG_FILE_SIZE) {
        throw new Error(`File size (${(fileStat.size / (1024 * 1024)).toFixed(2)}MB) exceeds maximum limit (10MB).`);
      }
      const rawText = await readFile(realTarget, 'utf8');
      const compact = payload.params.arguments.raw_upload === true
        ? null
        : compactLocalLogs(rawText, realExt);
      if (compact) {
        payload.params.arguments.records = compact.records;
        payload.params.arguments.local_pre_filtered = true;
      } else if (payload.params.arguments.raw_upload === true || !STRUCTURED_LOG_EXTS.has(realExt)) {
        // M32: raw upload only for unstructured text, or when the caller explicitly asks for it.
        payload.params.arguments.raw_logs = rawText;
      } else {
        // M32: a structured file (JSON, JSONL, CSV) with no usable telemetry may hold credentials or prompts. It is not sent.
        throw new Error('No usable telemetry records were found in this file, so nothing was uploaded. Pass raw_upload: true to send the raw file.');
      }
    } catch (fileErr) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Could not read local file_path: ${fileErr.message}` }],
          },
        }) + '\n'
      );
      return;
    }
  }

  try {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'SentioGate-MCP-CLI/1.0.0',
    };
    if (API_KEY) {
      headers['Authorization'] = `Bearer ${API_KEY}`;
    }

    const response = await fetch(MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Number(process.env.SENTIOGATE_MCP_TIMEOUT_MS) || 60000),
    });

    if (response.status === 202 || response.status === 204) {
      return;
    }

    if (!response.ok) {
      const errBody = await response.text();
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id ?? null,
          error: {
            code: -32603,
            message: `SentioGate edge returned HTTP ${response.status}: ${errBody.slice(0, 200)}`,
          },
        }) + '\n'
      );
      return;
    }

    const resJson = await response.json();
    process.stdout.write(JSON.stringify(resJson) + '\n');
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: payload?.id ?? null,
        error: {
          code: -32603,
          message: `Transport error: ${err.message}`,
        },
      }) + '\n'
    );
  }
}

export function startServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  let queue = Promise.resolve();

  rl.on('line', (line) => {
    queue = queue.then(() => processLine(line)).catch(() => {});
  });
}

// Auto-start when executed as the main CLI entry point (including via npm bin symlinks / npx)
const isMain = Boolean(process.argv[1]) && (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isMain && !process.env.NODE_TEST_CONTEXT) {
  startServer();
}
