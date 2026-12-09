#!/usr/bin/env node
/**
 * Note Offload Ring 3: Sanitized Incident Replay Harness
 * 在隔离沙箱中逐条回放 tests/replays/*.replay.json 真实故障夹具，确保历史缺陷零回归。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataDir, getPluginRoot } from '../plugin/lib/paths.mjs';
import { extractNoteDir } from '../plugin/lib/workspace.mjs';
import { createSandbox } from '../tests/helpers/sandbox.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const PLUGIN_DIR = join(REPO_ROOT, 'plugin');
const REPLAY_DIR = join(REPO_ROOT, 'tests', 'replays');
const NOTICE = join(PLUGIN_DIR, 'scripts', 'hook-notice.mjs');
const RETRY = join(PLUGIN_DIR, 'scripts', 'hook-retry.mjs');

function runHook(script, payload, env) {
  return execFileSync(process.execPath, [script], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf-8',
  }).trim();
}

function executeFixture(fixture) {
  const sb = createSandbox();
  try {
    if (fixture.kind === 'extract_note_dir') {
      for (const f of fixture.setup?.rootFiles || []) {
        writeFileSync(join(sb.noteRoot, f), 'standalone file\n', 'utf-8');
      }
      for (const d of fixture.setup?.workspaceDirs || []) {
        mkdirSync(join(sb.noteRoot, d), { recursive: true });
      }
      for (const c of fixture.cases || []) {
        const actual = extractNoteDir(c.input, sb.env);
        if (Object.hasOwn(c, 'expectedDir')) {
          assert.equal(actual, c.expectedDir, `extractNoteDir(${c.input}) => ${actual}`);
        }
        if (c.expectedSuffix) {
          assert.equal(actual.endsWith(c.expectedSuffix), true, `expected suffix ${c.expectedSuffix}, got ${actual}`);
        }
      }
      return;
    }

    if (fixture.kind === 'env_isolation') {
      const foreign = fixture.foreignPluginName || 'agy-powertools';
      const foreignEnv = {
        HOME: sb.homeDir,
        PLUGIN_DATA: join(sb.root, 'pdata', foreign),
        PLUGIN_ROOT: join(sb.root, 'plugins', foreign),
      };
      const expectedData = join(sb.homeDir, '.gemini', 'antigravity', 'plugin_data', 'note-offload');
      assert.equal(getDataDir(foreignEnv), expectedData);
      assert.equal(getPluginRoot(foreignEnv), PLUGIN_DIR);
      return;
    }

    if (fixture.kind === 'ct_controller_guard') {
      const convId = fixture.controllerConvId;
      const ws1 = join(sb.root, 'ws-local-reg');
      mkdirSync(join(ws1, '.agents'), { recursive: true });
      writeFileSync(
        join(ws1, '.agents', 'SESSION-REGISTRY.md'),
        `- **当前现役总控会话**：[\`${convId.slice(0, 8)}\`](conversation://${convId}) | 状态：\`ONLINE\`\n`,
        'utf-8',
      );

      const ws2 = join(sb.root, 'ws-managed-reg');
      mkdirSync(ws2, { recursive: true });
      const wsHash = createHash('sha256').update(realpathSync(ws2), 'utf8').digest('hex').slice(0, 16);
      const managedDir = join(sb.homeDir, '.gemini', 'antigravity', 'plugin_data', 'control-tower', 'workspaces', wsHash);
      mkdirSync(managedDir, { recursive: true });
      writeFileSync(
        join(managedDir, 'SESSION-REGISTRY.md'),
        `- **当前现役总控会话**：[\`${convId.slice(0, 8)}\`](conversation://${convId}) | 状态：\`ONLINE\`\n`,
        'utf-8',
      );

      for (const ws of [ws1, ws2]) {
        const out = runHook(NOTICE, {
          conversationId: convId,
          workspacePaths: [ws],
          lastUserInput: fixture.userInput,
        }, sb.env);
        assert.equal(out, '{}');
      }

      const stateFile = join(sb.dataDir, '.filter-retry-state.json');
      if (existsSync(stateFile)) {
        const st = JSON.parse(readFileSync(stateFile, 'utf-8'));
        assert.equal(Object.hasOwn(st, convId), false);
      }

      const logPath = join(sb.dataDir, 'hook-invocations.log');
      const logContent = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '';
      assert.equal(logContent.includes('skip_ct_controller'), false, 'hook-invocations.log must not be flooded by skip_ct_controller');
      return;
    }

    if (fixture.kind === 'stop_plan_multiturn') {
      const transcript = join(sb.root, 'multi-plan.jsonl');
      const rows = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 第一轮\n</USER_REQUEST>' },
        { step_index: 2, type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: worker turn' },
        { step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', content: 'done' },
        { step_index: 4, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 第二轮规划\n</USER_REQUEST>' },
        { step_index: 5, type: 'SYSTEM_MESSAGE', content: 'Plan mode is on: planning turn' },
      ];
      const filler = Number(fixture.fillerSteps || 50);
      for (let i = 0; i < filler; i += 1) {
        rows.push({ step_index: 6 + i, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high', content: `step ${i}` });
      }
      rows.push({
        step_index: 6 + filler,
        type: 'PLANNER_RESPONSE',
        output_tokens: 450,
        content: "This request was blocked by Gemini's filters.",
      });
      writeFileSync(transcript, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      const out = runHook(RETRY, { transcriptPath: transcript, conversationId: fixture.convId }, sb.env);
      assert.match(out, new RegExp(fixture.expectedMatch || '\\[规划精简\\]'));
      return;
    }

    if (fixture.kind === 'compact_and_stop_skips') {
      const convId = fixture.convId;
      const stateFile = join(sb.dataDir, '.filter-retry-state.json');
      writeFileSync(stateFile, JSON.stringify({
        [convId]: {
          step: 10,
          tries: 3,
          dead: true,
          dead_reason: 'max_retry',
          offload_mode: true,
          alias_injected: true,
          rule_rev: 2,
          ts: Date.now() / 1000,
        },
      }));

      // /compact 解除熔断
      assert.equal(runHook(NOTICE, { conversationId: convId, initialNumSteps: 11, lastUserInput: '/compact' }, sb.env), '{}');
      const afterCompact = JSON.parse(readFileSync(stateFile, 'utf-8'))[convId];
      assert.equal(afterCompact.dead, undefined);
      assert.equal(afterCompact.tries, undefined);

      // Stop 收到 TERMINAL_CUSTOM_HOOK / INJECTED_RESPONSE / USER_CANCELED 立即跳过且不增 tries
      const transcript = join(sb.root, 'skip.jsonl');
      writeFileSync(
        transcript,
        `${JSON.stringify({ step_index: 12, type: 'PLANNER_RESPONSE', output_tokens: 900, content: "This request was blocked by Gemini's filters." })}\n`,
        'utf-8',
      );
      const logPath = join(sb.dataDir, 'hook-invocations.log');
      const logBefore = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '';
      for (const reason of fixture.skipReasons || []) {
        const out = runHook(RETRY, {
          conversationId: convId,
          terminationReason: reason,
          transcriptPath: transcript,
        }, sb.env);
        assert.equal(out, '{}', `Stop should immediately skip ${reason}`);
      }
      const afterSkip = JSON.parse(readFileSync(stateFile, 'utf-8'))[convId];
      assert.equal(afterSkip.tries, undefined);
      const logAfter = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '';
      assert.equal(logAfter, logBefore, 'Skipped Stop reasons must not write hook-invocations.log');
      return;
    }

    if (fixture.kind === 'new_orchestrator_dual_phase') {
      // 1) 新版双阶段：Turn 1 走完 Plan mode is off + Hydrogen，Turn 2 新 USER_INPUT 自动回到 Plan Mode（无 Plan mode is on）
      const planTranscript = join(sb.root, 'new-orch-turn2-plan.jsonl');
      const planRows = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 第一轮修复\n</USER_REQUEST>' },
        { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', tool_calls: [{ name: 'exit_plan_mode' }] },
        { step_index: 3, type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' },
        { step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', content: 'turn 1 done' },
        { step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 第二轮方案\n</USER_REQUEST>' },
        { step_index: 6, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', output_tokens: 920, content: "This request was blocked by Gemini's filters." },
      ];
      writeFileSync(planTranscript, `${planRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      const planOut = runHook(RETRY, { transcriptPath: planTranscript, conversationId: fixture.convId }, sb.env);
      assert.match(planOut, /\[规划精简\]/);
      assert.match(planOut, /exit_plan_mode/);

      // 2) 新版双阶段执行阶段：exit_plan_mode + Plan mode is off + gemini-4-hydrogen-high 不应误判为 Plan Mode
      const execTranscript = join(sb.root, 'new-orch-exec.jsonl');
      const execRows = [
        { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 执行重构\n</USER_REQUEST>' },
        { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', tool_calls: [{ name: 'exit_plan_mode' }] },
        { step_index: 3, type: 'SYSTEM_MESSAGE', content: 'Plan mode is off: this turn runs on the execution model.' },
        { step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', output_tokens: 400, thinking: 'ok', content: "This request was blocked by Gemini's filters." },
      ];
      writeFileSync(execTranscript, `${execRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      const execOut = runHook(RETRY, { transcriptPath: execTranscript, conversationId: fixture.execConvId }, sb.env);
      assert.match(execOut, /\[重写\]|\[落盘\]/);
      assert.doesNotMatch(execOut, /\[规划精简\]/);

      // 3) 执行阶段调用 enter_plan_mode 回退 [plan review] 后应走规划精简
      const revTranscript = join(sb.root, 'new-orch-enter-plan.jsonl');
      const revRows = [
        ...execRows.slice(0, 3),
        { step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', tool_calls: [{ name: 'enter_plan_mode' }] },
        { step_index: 5, type: 'SYSTEM_MESSAGE', content: '[plan review] Plan mode is on: this turn runs on the planning model.' },
        { step_index: 6, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', output_tokens: 610, content: "This request was blocked by Gemini's filters." },
      ];
      writeFileSync(revTranscript, `${revRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      const revOut = runHook(RETRY, { transcriptPath: revTranscript, conversationId: fixture.reviewConvId }, sb.env);
      assert.match(revOut, /\[规划精简\]/);

      // 4) PreInvocation 通过新版无 orchestrator 字样轨迹识别双阶段 Orchestrator 并弹出零配额确认卡
      const noticeCard = JSON.parse(runHook(NOTICE, {
        conversationId: fixture.noticeConvId,
        transcriptPath: revTranscript,
        lastUserInput: '/note-offload 检查新版 Orchestrator 识别',
      }, sb.env));
      assert.equal(noticeCard.terminationBehavior, 'terminate');
      assert.match(noticeCard.injectSteps[0].systemMessage.metadata.user_markdown, /Orchestrator 模式启用落盘提醒/);

      // 5) control-tower 首轮换届交接在台账尚指向前任 ID 时仍豁免静默绑定
      const wsCt = join(sb.root, 'ws-ct-handover');
      mkdirSync(join(wsCt, '.agents'), { recursive: true });
      const prevId = fixture.prevCtConvId;
      writeFileSync(
        join(wsCt, '.agents', 'SESSION-REGISTRY.md'),
        `- **当前现役总控会话**：[\`${prevId.slice(0, 8)}\`](conversation://${prevId}) | 状态：\`ONLINE\`\n`,
        'utf-8',
      );
      const handOut = runHook(NOTICE, {
        conversationId: fixture.handoverConvId,
        workspacePaths: [wsCt],
        lastUserInput: `请接任常驻主交流总控并先阅读前任交接文档 ~/agy-notes/${prevId.slice(0, 8)}/handover.md`,
      }, sb.env);
      assert.equal(handOut, '{}');
      const stFile = join(sb.dataDir, '.filter-retry-state.json');
      const stObj = existsSync(stFile) ? JSON.parse(readFileSync(stFile, 'utf-8')) : {};
      assert.equal(Object.hasOwn(stObj, fixture.handoverConvId), false);
      return;
    }

    if (fixture.kind === 'rewind_preserves_offload') {
      const stateFile = join(sb.dataDir, '.filter-retry-state.json');
      const convId = fixture.convId;

      // 1) step 0 启用落盘并注入一次规则
      const initOut = JSON.parse(runHook(NOTICE, {
        conversationId: convId,
        initialNumSteps: 0,
        lastUserInput: '/note-offload 启动分析',
      }, sb.env));
      assert.match(initOut.injectSteps[0].systemMessage.systemMessage, /\[落盘模式\]/);

      // 2) Stop 推高 step 至 159（模拟正常进度完成）
      const tPath = join(sb.root, 'rewind-r07.jsonl');
      writeFileSync(tPath, `${JSON.stringify({ step_index: 159, type: 'PLANNER_RESPONSE', content: 'done' })}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: convId, transcriptPath: tPath }, sb.env), '{}');

      // 3) 撤回重发退至 step 157（无 /note-offload）：不丢落盘态、不重复注规则
      assert.equal(runHook(NOTICE, {
        conversationId: convId,
        initialNumSteps: 157,
        lastUserInput: '/boost 继续分析',
      }, sb.env), '{}');
      const midSt = JSON.parse(readFileSync(stateFile, 'utf-8'))[convId];
      assert.equal(midSt.offload_mode, true);
      assert.equal(midSt.alias_injected, true);
      assert.equal(midSt.offload_step, 0);

      // 4) 随后在 step 158 遭遇过滤受限：Stop 依然自动触发续跑
      writeFileSync(tPath, `${JSON.stringify({
        step_index: 158,
        type: 'PLANNER_RESPONSE',
        output_tokens: 461,
        thinking: 't',
        content: "This request was blocked by Gemini's filters.",
      })}\n`, 'utf-8');
      assert.match(runHook(RETRY, { conversationId: convId, transcriptPath: tPath }, sb.env), /"decision":"continue"/);

      // 5) 中后段带 /note-offload 再次回退：仍不重复注入规则
      assert.equal(runHook(NOTICE, {
        conversationId: convId,
        initialNumSteps: 156,
        lastUserInput: '/note-offload 继续',
      }, sb.env), '{}');

      // 6) 非受限 Stop 发生步数回退（150 < 158）：保留 offload_mode 并清 tries
      writeFileSync(tPath, `${JSON.stringify({ step_index: 150, type: 'PLANNER_RESPONSE', content: 'ok' })}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: convId, transcriptPath: tPath }, sb.env), '{}');
      const afterFastRewind = JSON.parse(readFileSync(stateFile, 'utf-8'))[convId];
      assert.equal(afterFastRewind.offload_mode, true);
      assert.equal(afterFastRewind.tries, undefined);

      // 7) 启用前全量重置：在 step 10 开启，推到 step 25 后退回 step 5 且去掉 /note-offload -> 彻底退出并删状态
      const fullId = fixture.fullRewindConvId;
      assert.match(runHook(NOTICE, {
        conversationId: fullId,
        initialNumSteps: 10,
        lastUserInput: '/note-offload 中途开启',
      }, sb.env), /\[落盘模式\]/);
      const fullT = join(sb.root, 'rewind-r07-full.jsonl');
      writeFileSync(fullT, `${JSON.stringify({ step_index: 25, type: 'PLANNER_RESPONSE', content: 'ok' })}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: fullId, transcriptPath: fullT }, sb.env), '{}');
      assert.equal(runHook(NOTICE, {
        conversationId: fullId,
        initialNumSteps: 5,
        lastUserInput: '改问普通问题',
      }, sb.env), '{}');
      const fullObj = JSON.parse(readFileSync(stateFile, 'utf-8'));
      assert.equal(Object.hasOwn(fullObj, fullId), false);
      return;
    }

    if (fixture.kind === 'midstream_block_and_subagent') {
      const fullSuffix =
        "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. " +
        'Please try rephrasing your prompt. You can [send feedback](https://aistudio.google.com/docs/troubleshooting#file-bug) ' +
        'or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy).';

      // 1) 超 600 字节长前缀中段拦截：准确命中续跑
      const midConv = fixture.midstreamConvId;
      runHook(NOTICE, { conversationId: midConv, lastUserInput: '/note-offload 长前缀测试' }, sb.env);
      const midT = join(sb.root, 'r08-midstream.jsonl');
      const longPrefix = '已完成多模块离线基线核验与差异对比，正在整理构建产物校验摘要并准备落盘汇报。'.repeat(12);
      assert.equal((longPrefix + fullSuffix).length > 700, true);
      writeFileSync(midT, `${JSON.stringify({
        step_index: 42,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-high',
        output_tokens: 1157,
        content: `${longPrefix}${fullSuffix}`,
      })}\n`, 'utf-8');
      assert.match(runHook(RETRY, { conversationId: midConv, transcriptPath: midT }, sb.env), /"decision":"continue"/);

      // 2) 正文中顺口提及 blocked by Gemini 但并非官方结尾：绝不误触发
      writeFileSync(midT, `${JSON.stringify({
        step_index: 43,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        output_tokens: 200,
        content: '排查完成：历史会话在 step 42 遇到 blocked by Gemini 误拦，现已修复并归档结论。',
      })}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: midConv, transcriptPath: midT }, sb.env), '{}');

      // 3) invoke_subagent 通过 SYSTEM_MESSAGE [Message] 派单且指定 ~/agy-notes/<ws>/：自动接管续跑
      const subT = join(sb.root, 'r08-sub-offload.jsonl');
      writeFileSync(subT, `${[
        {
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          content: 'The following system message was injected by a SessionStart hook: [startup snapshot]',
        },
        {
          step_index: 1,
          type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE> [Message] timestamp=2026-12-01T00:00:00Z sender=parent01-aaaa priority=MESSAGE_PRIORITY_HIGH content=请完成分析并把阶段进展写入 ~/agy-notes/sub-w49/status.md </SYSTEM_MESSAGE>',
        },
        {
          step_index: 15,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-carbon-high',
          output_tokens: 1200,
          content: `${longPrefix}${fullSuffix}`,
        },
      ].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      const subOut = runHook(RETRY, { conversationId: fixture.subOffloadConvId, transcriptPath: subT }, sb.env);
      assert.match(subOut, /"decision":"continue"/);
      assert.match(subOut, /sub-w49\/turn-1\.md/);

      // 4) 普通未带落盘路径或开关的 invoke_subagent 保持零介入
      const plainSubT = join(sb.root, 'r08-sub-plain.jsonl');
      writeFileSync(plainSubT, `${[
        {
          step_index: 1,
          type: 'SYSTEM_MESSAGE',
          content: '<SYSTEM_MESSAGE> [Message] timestamp=2026-12-01T00:00:00Z sender=parent01-aaaa priority=MESSAGE_PRIORITY_HIGH content=请只读核查 Makefile 宏定义并返回文本 </SYSTEM_MESSAGE>',
        },
        {
          step_index: 8,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-carbon-high',
          output_tokens: 900,
          content: fullSuffix,
        },
      ].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: fixture.subPlainConvId, transcriptPath: plainSubT }, sb.env), '{}');
      return;
    }

    if (fixture.kind === 'safety_error_and_host_retries') {
      // 1) 宿主内置 Retries remaining 3->2->1 全部耗尽且零输出停在 PLANNER_RESPONSE.error：
      //    直接落账 context_locked 熔断且不再返回 continue 烧配额，下轮重复/继续由 PreInvocation 零配额拦截
      const exhConv = fixture.exhaustedConvId;
      runHook(NOTICE, {
        conversationId: exhConv,
        initialNumSteps: 1,
        lastUserInput: '/note-offload 执行安全审计任务',
      }, sb.env);
      const exhT = join(sb.root, 'r09-exhausted.jsonl');
      writeFileSync(exhT, `${[
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 执行安全审计任务\n</USER_REQUEST>' },
        { step_index: 23, type: 'PLANNER_RESPONSE', model: 'claude-sonnet-5-5-low', output_tokens: 0, content: '', error: 'response was blocked by content safety filters' },
        { step_index: 24, type: 'ERROR_MESSAGE', error: 'A response attempt was blocked by content safety filters\nRetries remaining: 3', content: 'Error: A response attempt was blocked by content safety filters Retries remaining: 3' },
        { step_index: 25, type: 'PLANNER_RESPONSE', model: 'claude-sonnet-5-5-low', output_tokens: 0, content: '', error: 'response was blocked by content safety filters' },
        { step_index: 26, type: 'ERROR_MESSAGE', error: 'A response attempt was blocked by content safety filters\nRetries remaining: 2', content: 'Error: A response attempt was blocked by content safety filters Retries remaining: 2' },
        { step_index: 27, type: 'PLANNER_RESPONSE', model: 'claude-sonnet-5-5-low', output_tokens: 0, content: '', error: 'response was blocked by content safety filters' },
        { step_index: 28, type: 'ERROR_MESSAGE', error: 'A response attempt was blocked by content safety filters\nRetries remaining: 1', content: 'Error: A response attempt was blocked by content safety filters Retries remaining: 1' },
        { step_index: 29, type: 'PLANNER_RESPONSE', model: 'claude-sonnet-5-5-low', output_tokens: 0, content: '', error: 'response was blocked by content safety filters' },
      ].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: exhConv, transcriptPath: exhT }, sb.env), '{}');
      const stExh = JSON.parse(readFileSync(join(sb.dataDir, '.filter-retry-state.json'), 'utf-8'))[exhConv];
      assert.equal(stExh.dead, true);
      assert.equal(stExh.dead_reason, 'context_locked');
      const blockedNudge = JSON.parse(runHook(NOTICE, {
        conversationId: exhConv,
        initialNumSteps: 30,
        lastUserInput: '继续',
      }, sb.env));
      assert.equal(blockedNudge.terminationBehavior, 'terminate');
      assert.match(blockedNudge.injectSteps[0].systemMessage.metadata.user_markdown, /上下文锁定/);

      // 2) 新版 Gemini 4 输出有效前半段正文后遭遇 error 字段中段拦截：按分级落盘保护已查实成果
      const midConv = fixture.midstreamErrConvId;
      runHook(NOTICE, {
        conversationId: midConv,
        initialNumSteps: 1,
        lastUserInput: '/note-offload 分析模块配置',
      }, sb.env);
      const midT = join(sb.root, 'r09-midstream-err.jsonl');
      writeFileSync(midT, `${[
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n/note-offload 分析模块配置\n</USER_REQUEST>' },
        {
          step_index: 15,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          output_tokens: 1800,
          content: '观察结果：已完成前半段配置解析并确认关键模块入口，接下来继续整理完整清单。',
          error: "response was blocked by content safety filters: This request was blocked by Gemini's filters.",
        },
      ].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      const midOut = runHook(RETRY, { conversationId: midConv, transcriptPath: midT }, sb.env);
      assert.match(midOut, /"decision":"continue"/);
      assert.match(midOut, /\[落盘\]/);

      // 3) 未启用落盘且未绑定工作台的普通会话遇到 error 安全拦截仍保持零介入
      const unmConv = fixture.unmanagedConvId;
      const unmT = join(sb.root, 'r09-unmanaged.jsonl');
      writeFileSync(unmT, `${[
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n普通日常问题\n</USER_REQUEST>' },
        { step_index: 5, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', output_tokens: 0, content: '', error: "response was blocked by content safety filters: This request was blocked by Gemini's filters." },
      ].map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf-8');
      assert.equal(runHook(RETRY, { conversationId: unmConv, transcriptPath: unmT }, sb.env), '{}');
      return;
    }

    throw new Error(`未知回放夹具类型: ${fixture.kind}`);
  } finally {
    sb.cleanup();
  }
}

export function runReplays() {
  const files = readdirSync(REPLAY_DIR)
    .filter((f) => f.endsWith('.replay.json'))
    .sort();
  const results = [];
  for (const file of files) {
    const fixture = JSON.parse(readFileSync(join(REPLAY_DIR, file), 'utf-8'));
    const t0 = Date.now();
    executeFixture(fixture);
    results.push({
      id: fixture.id,
      title: fixture.title,
      ok: true,
      durationMs: Date.now() - t0,
    });
  }
  return {
    ok: true,
    total: results.length,
    results,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const jsonMode = process.argv.includes('--json');
  try {
    const res = runReplays();
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      for (const r of res.results) {
        process.stdout.write(`[PASS] ${r.id} (${r.durationMs}ms): ${r.title}\n`);
      }
      process.stdout.write(`----\nReplays: ${res.total}/${res.total} PASS\n`);
    }
  } catch (err) {
    process.stderr.write(`REPLAY FAIL: ${err?.message || err}\n`);
    process.exit(1);
  }
}
