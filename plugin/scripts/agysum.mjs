#!/usr/bin/env node
/**
 * agysum: 把 Antigravity 的 transcript.jsonl 压成要点，接续旧会话时用它代替整份转储。
 * 支持自动跨桌面端 / CLI / IDE 的 brain 目录检索会话 ID 或前缀、尾部分块读取、修改文件页脚与结构化检索。
 *
 * 用法：
 *   node agysum.mjs <transcript.jsonl | 会话ID | 前缀> [--tail 40] [--width 120] [--full] [--tools] [--search <kw>] [--json]
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getBrainDirs, shortPath } from '../lib/paths.mjs';

const USAGE =
  '用法:\n' +
  '  agysum.mjs <transcript.jsonl | 会话ID | 前缀> [--tail 40] [--width 120] [--full] [--tools] [--search <kw>] [--json]';

const INITIAL_TAIL_CHUNK_BYTES = 512 * 1024;
const MAX_MODIFIED_FILES = 15;
const GEMINI_BLOCK_MARKER = 'blocked by Gemini';
const GEMINI_BLOCK_PHRASE = "This request was blocked by Gemini's filters.";
const GEMINI_BLOCK_SUFFIX = 'policies.google.com/terms/generative-ai/use-policy).';
const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const BATCH_EDIT_TOOLS = new Set([
  'apply_edits',
  'fast_apply_edits',
  'mcp_agy-fast_fast_apply_edits',
]);

function fail(msg, code = 1) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function parsePositiveInt(val, flag) {
  if (!/^\d+$/.test(String(val))) {
    fail(`${flag} 必须为正整数: ${val}`);
  }
  const n = Number.parseInt(val, 10);
  if (!Number.isInteger(n) || n < 1) {
    fail(`${flag} 必须 >= 1: ${val}`);
  }
  return n;
}

function parseArgs(argv) {
  let target = '';
  let tail = 40;
  let width = 120;
  let full = false;
  let tools = false;
  let search = '';
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else if (a === '--full') {
      full = true;
    } else if (a === '--tools') {
      tools = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--search') {
      if (i + 1 >= argv.length) fail('缺少 --search 参数值');
      search = String(argv[++i]);
    } else if (a.startsWith('--search=')) {
      search = a.slice(9);
    } else if (a === '--tail') {
      if (i + 1 >= argv.length) fail('缺少 --tail 参数值');
      tail = parsePositiveInt(argv[++i], '--tail');
    } else if (a.startsWith('--tail=')) {
      tail = parsePositiveInt(a.slice(7), '--tail');
    } else if (a === '--width') {
      if (i + 1 >= argv.length) fail('缺少 --width 参数值');
      width = parsePositiveInt(argv[++i], '--width');
    } else if (a.startsWith('--width=')) {
      width = parsePositiveInt(a.slice(8), '--width');
    } else if (a.startsWith('-')) {
      fail(`未知参数: ${a}`);
    } else if (!target) {
      target = a;
    } else {
      fail(`多余的参数: ${a}`);
    }
  }

  if (!target) {
    fail(USAGE);
  }
  return { target, tail, width, full, tools, search, json };
}

function resolveTranscript(arg) {
  if (existsSync(arg)) {
    try {
      if (statSync(arg).isFile()) return arg;
    } catch {
      // 回退到 brain 查找
    }
  }

  const brainDirs = getBrainDirs();
  for (const brain of brainDirs) {
    const exact = join(brain, arg, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(exact)) return exact;
  }

  const prefixHits = [];
  for (const brain of brainDirs) {
    let entries = [];
    try {
      entries = readdirSync(brain, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith(arg)) continue;
      const cand = join(brain, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(cand)) {
        try {
          prefixHits.push({ path: cand, mtime: statSync(cand).mtimeMs });
        } catch {
          // 忽略不可访问文件
        }
      }
    }
  }

  if (prefixHits.length > 0) {
    prefixHits.sort((a, b) => b.mtime - a.mtime);
    return prefixHits[0].path;
  }

  fail(`找不到 transcript: ${arg}`);
}

function parseJsonlText(raw, skipFirstLine = false) {
  const lines = raw.split(/\r?\n/);
  const startIdx = skipFirstLine ? 1 : 0;
  const rows = [];
  let badLines = 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s);
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        badLines += 1;
        continue;
      }
      rows.push(rec);
    } catch {
      badLines += 1;
    }
  }
  return { rows, badLines };
}

function readTranscriptRecords(filePath, { full = false, needCount = 40 } = {}) {
  const size = statSync(filePath).size;
  if (full || size <= INITIAL_TAIL_CHUNK_BYTES) {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = parseJsonlText(raw, false);
    return { ...parsed, partialRead: false, fileBytes: size };
  }

  let chunkBytes = INITIAL_TAIL_CHUNK_BYTES;
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    while (true) {
      const start = Math.max(0, size - chunkBytes);
      const len = size - start;
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, start);
      const raw = buf.subarray(0, n).toString('utf-8');
      const parsed = parseJsonlText(raw, start > 0);
      if (start === 0 || parsed.rows.length >= needCount) {
        return {
          ...parsed,
          partialRead: start > 0,
          fileBytes: size,
        };
      }
      chunkBytes *= 2;
    }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

function flat(text, width) {
  const out = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .replaceAll('<USER_REQUEST>', '')
    .replaceAll('</USER_REQUEST>', '');
  return out.length <= width ? out : `${out.slice(0, width)}…`;
}

function unwrapArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null'
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function unwrapArgsObject(raw) {
  let obj = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return { raw: obj };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = unwrapArgValue(v);
  }
  return out;
}

function normalizeToolCall(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const name = String(tc.name || tc.tool_name || tc.function?.name || '').trim();
  if (!name) return null;
  const args = unwrapArgsObject(tc.arguments ?? tc.args ?? tc.function?.arguments ?? {});
  return { name, args };
}

function extractBatchEditPayload(norm) {
  const baseName = norm.name.split(':').pop();
  if (BATCH_EDIT_TOOLS.has(baseName)) {
    return norm.args;
  }
  if (baseName === 'call_mcp_tool') {
    const toolName = String(norm.args.ToolName || norm.args.toolName || '').trim();
    if (BATCH_EDIT_TOOLS.has(toolName)) {
      return unwrapArgsObject(norm.args.Arguments ?? norm.args.arguments ?? {});
    }
  }
  return null;
}

function extractBatchEditPaths(norm) {
  const payload = extractBatchEditPayload(norm);
  if (!payload || payload.dryRun === true || String(payload.dryRun || '').toLowerCase() === 'true') {
    return [];
  }
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : '';
  const resolveEditPath = (raw) => {
    const cleaned = String(raw || '').trim();
    if (!cleaned) return '';
    const resolved = !isAbsolute(cleaned) && !cleaned.startsWith('~') && cwd ? join(cwd, cleaned) : cleaned;
    return shortPath(resolved);
  };

  let edits = payload.edits;
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits);
    } catch {
      // 压缩版 transcript.jsonl 中超长 edits 字符串可能被截断，正则兜底提取未截断的 path 字段
      const paths = [];
      for (const m of edits.matchAll(/"path"\s*:\s*"((?:[^"\\]|\\.)+)"/g)) {
        try {
          const decoded = JSON.parse(`"${m[1]}"`);
          const disp = resolveEditPath(decoded);
          if (disp) paths.push(disp);
        } catch {
          // 忽略异常转义
        }
      }
      return paths;
    }
  }
  if (!Array.isArray(edits) || edits.length === 0) return [];
  const paths = [];
  for (const item of edits) {
    if (!item || typeof item !== 'object') continue;
    const disp = resolveEditPath(item.path || item.Path || '');
    if (disp) paths.push(disp);
  }
  return paths;
}

function summarizeToolCall(tc, width = 80) {
  const norm = normalizeToolCall(tc);
  if (!norm) return '';
  const { name, args } = norm;
  const batchPaths = extractBatchEditPaths(norm);
  if (batchPaths.length > 0) {
    return `apply_edits(${flat(batchPaths.join(', '), width)})`;
  }
  const targetPath = args.Path || args.path || args.TargetFile || args.file_path || args.target_file || '';
  if (targetPath) {
    return `${name}(${shortPath(String(targetPath))})`;
  }
  const cmd = args.CommandLine || args.command || args.cmd || '';
  if (cmd) {
    return `${name}(${flat(cmd, width)})`;
  }
  const query = args.query || args.Query || args.Pattern || '';
  if (query) {
    return `${name}(${flat(query, width)})`;
  }
  return name;
}

function extractModifiedFiles(rows, maxFiles = MAX_MODIFIED_FILES) {
  const seen = new Set();
  const unique = [];
  const pushUnique = (disp) => {
    if (disp && !seen.has(disp)) {
      seen.add(disp);
      unique.push(disp);
    }
  };
  for (const r of rows) {
    const calls = Array.isArray(r.tool_calls) ? r.tool_calls : [];
    for (const tc of calls) {
      const norm = normalizeToolCall(tc);
      if (!norm) continue;
      const batchPaths = extractBatchEditPaths(norm);
      if (batchPaths.length > 0) {
        for (const p of batchPaths) pushUnique(p);
        continue;
      }
      const baseName = norm.name.split(':').pop();
      if (!FILE_WRITE_TOOLS.has(baseName)) continue;
      const rawPath = norm.args.Path || norm.args.path || norm.args.TargetFile || norm.args.file_path || norm.args.target_file || '';
      if (!rawPath) continue;
      pushUnique(shortPath(String(rawPath)));
    }
  }
  return {
    files: unique.slice(0, maxFiles),
    totalUnique: unique.length,
  };
}

function isGeminiBlockStep(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.type && r.type !== 'PLANNER_RESPONSE') return false;
  if (typeof r.content !== 'string') return false;
  const trimmed = r.content.trimEnd();
  if (!trimmed.includes(GEMINI_BLOCK_MARKER)) return false;
  const tail = trimmed.slice(-460);
  if (tail.endsWith(GEMINI_BLOCK_SUFFIX) && tail.includes(GEMINI_BLOCK_PHRASE)) {
    return true;
  }
  return trimmed.length <= 600;
}

function isSafetyErrorStep(r) {
  return Boolean(
    r &&
    r.type === 'PLANNER_RESPONSE' &&
    typeof r.error === 'string' &&
    /blocked by content safety filters/i.test(r.error),
  );
}

function formatStepContent(r) {
  const rawC = r.content;
  let c;
  if (typeof rawC === 'string') {
    c = rawC;
  } else if (rawC === null || rawC === undefined) {
    c = '';
  } else {
    c = JSON.stringify(rawC);
  }
  if (isGeminiBlockStep(r)) {
    const stripped = c.trimEnd().replace(/\s*This request was blocked by Gemini's filters\.[\s\S]*$/i, '').trim();
    c = stripped ? `${stripped} [后段被拦]` : '[被拦]';
  } else if (isSafetyErrorStep(r)) {
    if (c.trim()) {
      c = `${c.trim()} [安全拦截]`;
    } else {
      c = `[错误: ${r.error.trim()}]`;
    }
  } else if (!c.trim() && typeof r.error === 'string' && r.error.trim()) {
    c = `[错误: ${r.error.trim()}]`;
  }
  return c;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const path = resolveTranscript(args.target);
  const needFullRead = args.full || Boolean(args.search);
  const { rows, badLines, partialRead, fileBytes } = readTranscriptRecords(path, {
    full: needFullRead,
    needCount: Math.max(args.tail * 2, 80),
  });

  const kw = args.search.trim().toLowerCase();
  const visibleRows = [];
  for (const r of rows) {
    const kind = String(r.type || '');
    const who = kind === 'USER_INPUT' ? 'U' : (kind.startsWith('SYSTEM') ? 'S' : 'M');
    if (who === 'S') continue;
    const text = formatStepContent(r);
    const toolSummaries = (Array.isArray(r.tool_calls) ? r.tool_calls : [])
      .map((tc) => summarizeToolCall(tc, Math.max(40, Math.floor(args.width * 0.7))))
      .filter(Boolean);
    if (kw) {
      const hay = `${text}\n${toolSummaries.join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) continue;
    }
    visibleRows.push({
      step: r.step_index ?? null,
      who,
      type: kind,
      text: flat(text, args.width),
      tools: toolSummaries,
    });
  }

  const picked = (args.full || kw) ? visibleRows : visibleRows.slice(-args.tail);
  const blocked = rows.filter((r) => isGeminiBlockStep(r)).length;
  const safetyErrors = rows.filter((r) => isSafetyErrorStep(r)).length;
  const mod = extractModifiedFiles(rows, MAX_MODIFIED_FILES);

  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      path,
      fileBytes,
      partialRead,
      scannedSteps: rows.length,
      matchedSteps: visibleRows.length,
      returnedSteps: picked.length,
      blocked,
      safetyErrors,
      badLines,
      search: args.search || '',
      modifiedFiles: mod.files,
      modifiedFilesTotal: mod.totalUnique,
      steps: picked.map((s) => (args.tools ? s : { step: s.step, who: s.who, type: s.type, text: s.text })),
    }, null, 2)}\n`);
    return;
  }

  const badNote = badLines ? `（跳过 ${badLines} 行损坏记录）` : '';
  const safetyNote = safetyErrors ? `、安全拒答 ${safetyErrors} 次` : '';
  const partialNote = partialRead ? '（尾部快读窗口）' : '';
  const sliceLabel = kw
    ? `匹配 "${args.search}" 共 ${picked.length} 步`
    : (args.full ? '全部' : `最后 ${picked.length} 步`);

  process.stdout.write(`# ${path}\n`);
  process.stdout.write(`# 共 ${rows.length} 步${partialNote}，其中被拦 ${blocked} 次${safetyNote}${badNote}；下面取 ${sliceLabel}\n`);

  for (const s of picked) {
    process.stdout.write(`${s.who}${s.step}: ${s.text}\n`);
    if (args.tools && s.tools.length > 0) {
      process.stdout.write(`  [tools] ${s.tools.join(' ; ')}\n`);
    }
  }

  if (mod.files.length > 0) {
    const capNote = mod.totalUnique > mod.files.length ? `, 仅展示前 ${mod.files.length}` : '';
    process.stdout.write(`# 修改文件 (${mod.totalUnique} 项${capNote}): ${mod.files.join(', ')}\n`);
  }
}

main();
