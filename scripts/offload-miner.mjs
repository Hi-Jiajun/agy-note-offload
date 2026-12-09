#!/usr/bin/env node
/**
 * Note Offload Ring 2: Read-Only Telemetry Mining & Improvement Proposal Engine
 * 只读聚合近端黑匣子飞行日志、hook-invocations.log、状态库、工作台健康度与近端 transcript，
 * 产出完全脱敏的量化遥测摘要与可落地改进提案（支持 --json）。
 */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadArchivedMap } from '../plugin/lib/archive.mjs';
import { readFlightEvents, sanitizeLogString, summarizeFlightEvents } from '../plugin/lib/logger.mjs';
import { getBrainDirs, getDataDir, getLogPath, getNoteRoot, getStatePath } from '../plugin/lib/paths.mjs';
import { IGNORED_CONV_IDS, TTL_SEC } from '../plugin/lib/state.mjs';
import { hasExplicitOffload, isWorkspaceFileCandidate, wsNameFromEntry } from '../plugin/lib/workspace.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HEAD_BYTES = 32_768;
const TAIL_BYTES = 131_072;
const FULL_READ_THRESHOLD_BYTES = HEAD_BYTES + TAIL_BYTES;
const LARGE_FILE_BYTES = 512 * 1024;
const STALE_DAYS_MS = 7 * 24 * 3600 * 1000;
const MAX_CANDIDATE_DIRS = 500;
const MAX_MAIN_TRANSCRIPTS = 100;
const MAX_SUBAGENT_TRANSCRIPTS = 60;
const FULL_BLOCK_MARKER = "This request was blocked by Gemini's filters.";
const FULL_BLOCK_SUFFIX = 'policies.google.com/terms/generative-ai/use-policy).';
const SAFETY_ERROR_RE = /blocked by content safety filters|blocked by Gemini(?:'s)? filters/i;

function isGeminiFilterBlocked(body) {
  if (typeof body !== 'string') return false;
  const trimmed = body.trimEnd();
  if (!trimmed.includes('blocked by Gemini')) return false;
  const tail = trimmed.slice(-460);
  if (tail.endsWith(FULL_BLOCK_SUFFIX) && tail.includes(FULL_BLOCK_MARKER)) {
    return true;
  }
  return (
    trimmed.length <= 600 &&
    (trimmed.endsWith(FULL_BLOCK_MARKER) || trimmed.endsWith("blocked by Gemini's filters"))
  );
}

function readHeadAndTailText(filePath, headBytes = HEAD_BYTES, tailBytes = TAIL_BYTES) {
  let fd = -1;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return '';
    fd = openSync(filePath, 'r');
    if (size <= headBytes + tailBytes || size <= FULL_READ_THRESHOLD_BYTES) {
      const buf = Buffer.allocUnsafe(size);
      const n = readSync(fd, buf, 0, size, 0);
      return buf.subarray(0, n).toString('utf-8');
    }
    const hBuf = Buffer.allocUnsafe(headBytes);
    const hn = readSync(fd, hBuf, 0, headBytes, 0);
    const tStart = Math.max(headBytes, size - tailBytes);
    const tLen = size - tStart;
    const tBuf = Buffer.allocUnsafe(tLen);
    const tn = readSync(fd, tBuf, 0, tLen, tStart);
    return `${hBuf.subarray(0, hn).toString('utf-8')}\n${tBuf.subarray(0, tn).toString('utf-8')}`;
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function readHeadSample(filePath, maxBytes = HEAD_BYTES) {
  let fd = -1;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return '';
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(filePath, 'r');
    const n = readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n).toString('utf-8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function scanHookLog(logPath) {
  if (!existsSync(logPath)) {
    return { lines: 0, ctSkipLines: 0, unmanagedSkipLines: 0, deadLines: 0, retryLines: 0, confirmPromptLines: 0 };
  }
  const lines = readFileSync(logPath, 'utf-8').split(/\r?\n/).filter(Boolean);
  let ctSkipLines = 0;
  let unmanagedSkipLines = 0;
  let deadLines = 0;
  let retryLines = 0;
  let confirmPromptLines = 0;
  for (const ln of lines) {
    if (ln.includes('skip_ct_controller') || ln.includes('skip=ct_controller')) ctSkipLines += 1;
    if (ln.includes('skip=unmanaged')) unmanagedSkipLines += 1;
    if (ln.includes('ladder=dead')) deadLines += 1;
    if (ln.includes(' tier=')) retryLines += 1;
    if (ln.includes('confirm_prompt')) confirmPromptLines += 1;
  }
  return {
    lines: lines.length,
    ctSkipLines,
    unmanagedSkipLines,
    deadLines,
    retryLines,
    confirmPromptLines,
  };
}

function scanState(statePath, env) {
  const emptyResult = {
    totalEntries: 0,
    expiredEntries: 0,
    offloadActive: 0,
    deadCount: 0,
    orchConfirmedCount: 0,
    fileNoteDirAnomalies: 0,
    multiSessionWorkspaces: 0,
    maxSessionsPerWorkspace: 0,
    activeConvIds: [],
  };
  if (!existsSync(statePath)) {
    return emptyResult;
  }
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(statePath, 'utf-8'));
  } catch {
    return emptyResult;
  }
  const noteRoot = getNoteRoot(env);
  const nowSec = Date.now() / 1000;
  const wsCounts = new Map();
  const activeConvIds = [];
  let totalEntries = 0;
  let expiredEntries = 0;
  let offloadActive = 0;
  let deadCount = 0;
  let orchConfirmedCount = 0;
  let fileNoteDirAnomalies = 0;

  for (const [cid, entry] of Object.entries(raw || {})) {
    if (!entry || typeof entry !== 'object' || IGNORED_CONV_IDS.has(cid)) continue;
    const ts = Number(entry.ts || 0);
    if (nowSec - ts >= TTL_SEC) {
      expiredEntries += 1;
      continue;
    }
    totalEntries += 1;
    activeConvIds.push(cid);
    if (entry.offload_mode) offloadActive += 1;
    if (entry.dead) deadCount += 1;
    if (entry.orch_confirmed) orchConfirmedCount += 1;
    const nd = String(entry.note_dir || '');
    if (nd) {
      const seg = nd.replace(/\/+$/, '').split('/').pop() || '';
      if (isWorkspaceFileCandidate(seg, { noteRoot })) {
        fileNoteDirAnomalies += 1;
      }
    }
    const wsName = wsNameFromEntry(cid, entry, env);
    wsCounts.set(wsName, (wsCounts.get(wsName) || 0) + 1);
  }

  let multiSessionWorkspaces = 0;
  let maxSessionsPerWorkspace = 0;
  for (const count of wsCounts.values()) {
    if (count > 1) multiSessionWorkspaces += 1;
    if (count > maxSessionsPerWorkspace) maxSessionsPerWorkspace = count;
  }

  return {
    totalEntries,
    expiredEntries,
    offloadActive,
    deadCount,
    orchConfirmedCount,
    fileNoteDirAnomalies,
    multiSessionWorkspaces,
    maxSessionsPerWorkspace,
    activeConvIds,
  };
}

function scanNoteRoot(noteRoot, archivedMap = {}) {
  if (!existsSync(noteRoot)) {
    return {
      workspaceDirs: 0,
      activeWorkspaceDirs: 0,
      archivedWorkspaceDirs: 0,
      emptyDirs: 0,
      missingStatusDirs: 0,
      largeFiles: 0,
      archivedLargeFiles: 0,
      staleActive7d: 0,
      staleActiveBytes7d: 0,
      standaloneRootFiles: 0,
    };
  }
  const staleCutoffMs = Date.now() - STALE_DAYS_MS;
  let workspaceDirs = 0;
  let activeWorkspaceDirs = 0;
  let archivedWorkspaceDirs = 0;
  let emptyDirs = 0;
  let missingStatusDirs = 0;
  let largeFiles = 0;
  let archivedLargeFiles = 0;
  let staleActive7d = 0;
  let staleActiveBytes7d = 0;
  let standaloneRootFiles = 0;

  for (const ent of readdirSync(noteRoot, { withFileTypes: true })) {
    const full = join(noteRoot, ent.name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    if (ent.isFile()) {
      standaloneRootFiles += 1;
      continue;
    }
    if (!ent.isDirectory() || ent.name === '_archive') continue;
    workspaceDirs += 1;
    const isArchived = Boolean(archivedMap[ent.name]);
    if (isArchived) archivedWorkspaceDirs += 1;
    else activeWorkspaceDirs += 1;

    let items = [];
    try {
      items = readdirSync(full, { withFileTypes: true });
    } catch {
      continue;
    }
    if (items.length === 0) {
      if (!isArchived) emptyDirs += 1;
      continue;
    }
    let hasStatus = false;
    let dirBytes = 0;
    let maxMtimeMs = lst.mtimeMs;
    for (const f of items) {
      if (!f.isFile()) continue;
      if (f.name === 'status.md') hasStatus = true;
      try {
        const fst = statSync(join(full, f.name));
        dirBytes += fst.size;
        if (fst.mtimeMs > maxMtimeMs) maxMtimeMs = fst.mtimeMs;
        if (fst.size > LARGE_FILE_BYTES) {
          if (isArchived) archivedLargeFiles += 1;
          else largeFiles += 1;
        }
      } catch {
        // ignore
      }
    }
    if (!isArchived) {
      if (!hasStatus) missingStatusDirs += 1;
      if (maxMtimeMs < staleCutoffMs) {
        staleActive7d += 1;
        staleActiveBytes7d += dirBytes;
      }
    }
  }

  return {
    workspaceDirs,
    activeWorkspaceDirs,
    archivedWorkspaceDirs,
    emptyDirs,
    missingStatusDirs,
    largeFiles,
    archivedLargeFiles,
    staleActive7d,
    staleActiveBytes7d,
    standaloneRootFiles,
  };
}

function scanRecentTranscripts(env, days = 7, activeConvIds = []) {
  const sinceMs = Date.now() - Math.max(1, days) * 24 * 3600 * 1000;
  const activeSet = new Set(Array.isArray(activeConvIds) ? activeConvIds : []);
  const candidates = [];
  const seenPaths = new Set();

  for (const brain of getBrainDirs(env)) {
    let entries = [];
    try {
      entries = readdirSync(brain, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = join(brain, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(tPath) || seenPaths.has(tPath)) continue;
      try {
        const st = statSync(tPath);
        const isTracked = activeSet.has(ent.name);
        if (st.mtimeMs >= sinceMs || isTracked) {
          seenPaths.add(tPath);
          candidates.push({ id: ent.name, path: tPath, mtimeMs: st.mtimeMs, isTracked });
        }
      } catch {
        // ignore
      }
    }
  }

  const totalRecentDirs = candidates.length;
  candidates.sort((a, b) => {
    if (a.isTracked !== b.isTracked) return a.isTracked ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  const pickedMain = [];
  const pickedSub = [];
  const inspectCap = Math.min(candidates.length, MAX_CANDIDATE_DIRS);
  for (let i = 0; i < inspectCap; i += 1) {
    const item = candidates[i];
    if (!item.isTracked && pickedMain.length >= MAX_MAIN_TRANSCRIPTS && pickedSub.length >= MAX_SUBAGENT_TRANSCRIPTS) {
      break;
    }
    const head = readHeadSample(item.path, HEAD_BYTES);
    if (!head) continue;
    const isMain = head.includes('"type":"USER_INPUT"') || head.includes('"type": "USER_INPUT"');
    if (isMain) {
      if (item.isTracked || pickedMain.length < MAX_MAIN_TRANSCRIPTS) {
        pickedMain.push({ ...item, isMain: true });
      }
    } else if (item.isTracked || pickedSub.length < MAX_SUBAGENT_TRANSCRIPTS) {
      pickedSub.push({ ...item, isMain: false });
    }
  }

  const picked = [...pickedMain, ...pickedSub];
  let sessionsScanned = 0;
  let mainSessionsScanned = 0;
  let subagentSessionsScanned = 0;
  let offloadSessions = 0;
  let ruleInjectedSessions = 0;
  let filterBlockSteps = 0;
  let claudeSafetyBlocks = 0;
  let safetyErrorSteps = 0;
  let safetyErrorRecovered = 0;
  let safetyErrorTerminal = 0;

  for (const item of picked) {
    const raw = readHeadAndTailText(item.path, HEAD_BYTES, TAIL_BYTES);
    if (!raw) continue;
    sessionsScanned += 1;
    if (item.isMain) mainSessionsScanned += 1;
    else subagentSessionsScanned += 1;

    const recs = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        recs.push(rec);
      }
    }

    let sawOffload = false;
    let sawRuleInject = false;
    for (let i = 0; i < recs.length; i += 1) {
      const rec = recs[i];
      const content = typeof rec.content === 'string' ? rec.content : '';
      const errStr = typeof rec.error === 'string' ? rec.error : '';

      if (rec.type === 'USER_INPUT' && hasExplicitOffload(content)) {
        sawOffload = true;
      } else if (rec.type === 'SYSTEM_MESSAGE' && (content.includes('[落盘模式]') || content.includes('[落盘模式规则已升级'))) {
        sawOffload = true;
        sawRuleInject = true;
      } else if (rec.type === 'PLANNER_RESPONSE') {
        if (isGeminiFilterBlocked(content)) {
          filterBlockSteps += 1;
        } else if (errStr && SAFETY_ERROR_RE.test(errStr)) {
          safetyErrorSteps += 1;
          const next = recs[i + 1];
          const nextNext = recs[i + 2];
          const isTurnEnd =
            !next ||
            next.type === 'USER_INPUT' ||
            (Number.isInteger(next.step_index) && Number.isInteger(rec.step_index) && next.step_index <= rec.step_index);
          if (isTurnEnd) {
            safetyErrorTerminal += 1;
          } else if (
            next.type === 'ERROR_MESSAGE' &&
            nextNext?.type === 'PLANNER_RESPONSE' &&
            !SAFETY_ERROR_RE.test(String(nextNext.error || ''))
          ) {
            safetyErrorRecovered += 1;
          }
        }
      } else if (rec.type === 'ERROR_MESSAGE') {
        const hay = `${errStr}\n${content}`;
        if (/blocked by content safety filters/i.test(hay)) {
          if (!/blocked by Gemini/i.test(hay)) {
            claudeSafetyBlocks += 1;
          }
        }
      }
    }
    if (sawOffload) offloadSessions += 1;
    if (sawRuleInject) ruleInjectedSessions += 1;
  }

  return {
    totalRecentDirs,
    sessionsScanned,
    mainSessionsScanned,
    subagentSessionsScanned,
    offloadSessions,
    ruleInjectedSessions,
    filterBlockSteps,
    claudeSafetyBlocks,
    safetyErrorSteps,
    safetyErrorRecovered,
    safetyErrorTerminal,
  };
}

export function runMiner({ env = process.env, dataDir = '', noteRoot = '', days = 7 } = {}) {
  const effectiveEnv = {
    ...env,
    ...(dataDir ? { AGY_OFFLOAD_DATA_DIR: resolve(dataDir) } : {}),
    ...(noteRoot ? { AGY_NOTE_ROOT: resolve(noteRoot) } : {}),
  };
  const resolvedDataDir = getDataDir(effectiveEnv);
  const resolvedNoteRoot = getNoteRoot(effectiveEnv);

  const flight = summarizeFlightEvents(resolvedDataDir, { windowMs: days * 24 * 3600 * 1000 });
  const recentFlight = readFlightEvents(resolvedDataDir, { limit: 200, sinceMs: Date.now() - days * 24 * 3600 * 1000 });
  const hookLog = scanHookLog(getLogPath(effectiveEnv));
  const archivedMap = loadArchivedMap(effectiveEnv);
  const stateRaw = scanState(getStatePath(effectiveEnv), effectiveEnv);
  const { activeConvIds, ...state } = stateRaw;
  const workspaces = scanNoteRoot(resolvedNoteRoot, archivedMap);
  const transcripts = scanRecentTranscripts(effectiveEnv, days, activeConvIds);

  const proposals = [];
  if (flight.byLevel.error > 0) {
    proposals.push({
      priority: 'P0',
      code: 'flight_errors_detected',
      summary: `近 ${days} 天黑匣子记录 ${flight.byLevel.error} 条错误事件，建议优先核查最近错误详情并补入回归回放夹具`,
      metric: flight.byLevel.error,
    });
  }
  if (flight.lockTimeoutCount > 0) {
    proposals.push({
      priority: 'P0',
      code: 'lock_contention_timeout',
      summary: `检测到 ${flight.lockTimeoutCount} 次文件锁等待超时，建议检查并发 Hook 写入热路径`,
      metric: flight.lockTimeoutCount,
    });
  }
  if (state.fileNoteDirAnomalies > 0) {
    proposals.push({
      priority: 'P1',
      code: 'legacy_file_note_dir',
      summary: `状态库中仍有 ${state.fileNoteDirAnomalies} 条历史单文件 note_dir 记录（已由内核自动回退保护），可按需清理`,
      metric: state.fileNoteDirAnomalies,
    });
  }
  if (hookLog.lines > 0 && (hookLog.ctSkipLines + hookLog.unmanagedSkipLines) / hookLog.lines > 0.35) {
    const pct = Math.round(((hookLog.ctSkipLines + hookLog.unmanagedSkipLines) / hookLog.lines) * 100);
    proposals.push({
      priority: 'P1',
      code: 'hook_log_noise_high',
      summary: `历史 hook-invocations.log 中跳过类噪声占比 ${pct}%（升级去噪版后随轮转自动消退）`,
      metric: pct,
    });
  }
  if (workspaces.emptyDirs > 0) {
    proposals.push({
      priority: 'P2',
      code: 'empty_workspaces',
      summary: `工作台根目录存在 ${workspaces.emptyDirs} 个 0 文件空目录，可运行 agynote clean 或在 Sidecar 一键清理`,
      metric: workspaces.emptyDirs,
    });
  }
  if (workspaces.activeWorkspaceDirs >= 80) {
    proposals.push({
      priority: 'P1',
      code: 'large_workspace_scale',
      summary: `当前未归档活跃工作台目录达 ${workspaces.activeWorkspaceDirs} 个（总计 ${workspaces.workspaceDirs} 个，已归档 ${workspaces.archivedWorkspaceDirs} 个），建议运行 agynote archive --older-than 7d 逻辑归档历史工作台`,
      metric: workspaces.activeWorkspaceDirs,
    });
  } else if (workspaces.staleActive7d >= 15) {
    proposals.push({
      priority: 'P2',
      code: 'stale_workspaces_7d',
      summary: `当前活跃工作台中有 ${workspaces.staleActive7d}/${workspaces.activeWorkspaceDirs} 个超过 7 天未更新，建议运行 agynote archive --older-than 7d 逻辑归档`,
      metric: workspaces.staleActive7d,
    });
  }
  if (state.multiSessionWorkspaces > 0) {
    proposals.push({
      priority: 'P2',
      code: 'multi_session_workspaces',
      summary: `有 ${state.multiSessionWorkspaces} 个工作台关联了多个会话（最高 ${state.maxSessionsPerWorkspace} 个），建议在详情页查看完整会话历史`,
      metric: state.multiSessionWorkspaces,
    });
  }
  if (flight.slowCount > 0) {
    const unclassified = Math.max(0, flight.slowCount - flight.slowManagedCount - flight.slowFastExitCount);
    const severe =
      flight.slowManagedCount > 0 ||
      flight.maxDurationMs >= 500 ||
      (unclassified > 0 && flight.slowFastExitCount === 0);
    const parts = [];
    if (flight.slowManagedCount > 0 || flight.slowFastExitCount > 0) {
      parts.push(`受管=${flight.slowManagedCount}`, `快出口=${flight.slowFastExitCount}`);
      if (unclassified > 0) parts.push(`历史未分类=${unclassified}`);
    } else if (unclassified > 0) {
      parts.push(`历史未分类=${unclassified}`);
    }
    if (flight.maxDurationMs > 0) parts.push(`最大=${flight.maxDurationMs}ms`);
    proposals.push({
      priority: severe ? 'P1' : 'P2',
      code: 'slow_operations',
      summary: `近 ${days} 天捕获 ${flight.slowCount} 次慢操作 (${parts.join(', ')})，建议核查慢点来源`,
      metric: flight.slowCount,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    windowDays: days,
    flight: {
      total: flight.total,
      byLevel: flight.byLevel,
      bySource: flight.bySource,
      slowCount: flight.slowCount,
      slowManagedCount: flight.slowManagedCount,
      slowFastExitCount: flight.slowFastExitCount,
      maxDurationMs: flight.maxDurationMs,
      lockTimeoutCount: flight.lockTimeoutCount,
      blockedCount: flight.blockedCount,
      recentEventsSampled: recentFlight.length,
    },
    hookLog,
    state,
    workspaces,
    transcripts,
    proposals: proposals.map((p) => ({
      ...p,
      summary: sanitizeLogString(p.summary, 300),
    })),
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const daysArg = args.find((a) => a.startsWith('--days='));
  const dataArg = args.find((a) => a.startsWith('--data-dir='));
  const noteArg = args.find((a) => a.startsWith('--note-root='));
  const days = daysArg ? Math.max(1, Number.parseInt(daysArg.slice(7), 10) || 7) : 7;

  const report = runMiner({
    days,
    dataDir: dataArg ? dataArg.slice('--data-dir='.length) : '',
    noteRoot: noteArg ? noteArg.slice('--note-root='.length) : '',
  });

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`=== Note Offload 遥测矿机报告 (近 ${report.windowDays} 天) ===\n`);
    process.stdout.write(
      `黑匣子事件: total=${report.flight.total}, err=${report.flight.byLevel.error}, warn=${report.flight.byLevel.warn}, slow=${report.flight.slowCount}, lockTimeout=${report.flight.lockTimeoutCount}\n`,
    );
    process.stdout.write(
      `追踪状态: entries=${report.state.totalEntries}, activeOffload=${report.state.offloadActive}, dead=${report.state.deadCount}, multiSessionWs=${report.state.multiSessionWorkspaces}\n`,
    );
    process.stdout.write(
      `工作台健康: dirs=${report.workspaces.workspaceDirs} (active=${report.workspaces.activeWorkspaceDirs}, stale7d=${report.workspaces.staleActive7d}, archived=${report.workspaces.archivedWorkspaceDirs}), empty=${report.workspaces.emptyDirs}, missingStatus=${report.workspaces.missingStatusDirs}, largeFiles=${report.workspaces.largeFiles} (archivedLarge=${report.workspaces.archivedLargeFiles}), rootFiles=${report.workspaces.standaloneRootFiles}\n`,
    );
    process.stdout.write(
      `近端会话抽样: recentDirs=${report.transcripts.totalRecentDirs}, scanned=${report.transcripts.sessionsScanned} (main=${report.transcripts.mainSessionsScanned}, sub=${report.transcripts.subagentSessionsScanned}), offload=${report.transcripts.offloadSessions}, ruleInjected=${report.transcripts.ruleInjectedSessions}, filterBlocks=${report.transcripts.filterBlockSteps}, safetyErrors=${report.transcripts.safetyErrorSteps} (recovered=${report.transcripts.safetyErrorRecovered}, terminal=${report.transcripts.safetyErrorTerminal}), claudeBlocks=${report.transcripts.claudeSafetyBlocks}\n`,
    );
    if (report.proposals.length === 0) {
      process.stdout.write('改进提案: 当前运行健康，无待处理异常提案。\n');
    } else {
      process.stdout.write(`改进提案 (${report.proposals.length}):\n`);
      for (const p of report.proposals) {
        process.stdout.write(`- [${p.priority}][${p.code}] ${p.summary}\n`);
      }
    }
  }
}
