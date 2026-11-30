import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { InputDeliveryEvidenceTracker } from '../src/services/input-delivery-evidence.js';
import { isAuthoritativeStructuredTranscriptTurn } from '../src/services/submit-confirmation.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { traexComposerHoldsInput } from '../src/adapters/cli/traex-footer.js';
import { traexTerminalSessionIsBound } from '../src/services/traex-terminal-session.js';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { drainTraexRollout } from '../src/services/traex-transcript.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

afterEach(() => vi.useRealTimers());

function scenario(cliId = 'traex') {
  const input = { content: 'ordinary follow-up with complete text', turnId: 'om_followup' };
  const inflightInputs = new InflightInputTracker();
  inflightInputs.onWrite(input);
  const scope: Record<string, any> = {
    sessionId: 'fixture', cliSpawnGeneration: 1, lastInitConfig: { cliId },
    inputDeliveryObservedCliSessionId: 'native-session', startupNativeInputSeen: false,
    inputDeliveryEvidence: new InputDeliveryEvidenceTracker(),
    queuedActivationReceipts: { hasTurn: () => false, confirmByTurn: vi.fn() },
    isAuthoritativeStructuredTranscriptTurn, inflightInputs,
    queuedTypeAheadTurns: [{ turnId: input.turnId, turnCallerOpenId: 'ou_followup' }],
    currentBotmuxTurnId: 'om_predecessor', currentBotmuxDispatchAttempt: undefined,
    activeTurnAuthority: { snapshot: () => undefined },
    turnTerminalEmitted: (turnId: string) => turnId === 'om_predecessor',
    advanceQueuedTypeAheadTurn: vi.fn(), writeCliPidMarker: vi.fn(), send: vi.fn(),
    syncQueuedTurnsFromMarkerDisk: () => false, dropQueuedTurnRecord: vi.fn(),
    markTurnRetired: vi.fn(), setCaptureIdentity: (turnId: string, attempt: number | undefined, caller: string) => {
      scope.currentBotmuxTurnId = turnId; scope.currentBotmuxDispatchAttempt = attempt;
      scope.currentTurnCallerOpenId = caller;
    },
    rememberQueuedTurnAdvanceForPendingReady: vi.fn(), markActiveTurnStarted: vi.fn(),
    publishSandboxRelayCapability: vi.fn(), cancelAntigravityFoldedReconcilePending: vi.fn(), log: vi.fn(),
    // The isolated test has no persistent session data directory.
    process: { env: {} },
  };
  for (const name of ['scheduleConsumedQueuedTurnAdvance', 'markReplyInputConsumed',
    'acknowledgeNativeInputConsumed', 'observeAuthoritativeStructuredTurnStart']) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  scope.advanceQueuedTypeAheadTurn = vi.fn(loadWorkerFunction('advanceQueuedTypeAheadTurn', scope));
  const queue = new CodexBridgeQueue(Date.now);
  scope.inputDeliveryEvidence.start({ turnId: input.turnId, cliGeneration: 1 }, Date.now());
  Object.assign(scope, {
    codexBridgeQueue: queue, codexBridgeFallbackActive: () => true,
    structuredBridgeIs: (id: string) => id === cliId, structuredTurnsWithSubmitNotice: new Set(),
    structuredBridgeRecoveryCursorAtMark: () => undefined,
    checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
  });
  queue.setTurnStartObserver(scope.observeAuthoritativeStructuredTurnStart);
  loadWorkerFunction('codexBridgeMarkPendingTurn', scope)(input.content, input.turnId);
  const user = (text = input.content, sourceSessionId = 'native-session') => queue.ingest([{
    kind: 'user', uuid: 'native-user-record', timestampMs: Date.now(), text,
    sourceSessionId, sourceTurnId: 'native-followup',
  }]);
  return { input, queue, scope, user };
}

describe('TraeX native input acceptance', () => {
  it.each(['deferred', 'throw'] as const)('retains the literal prepared draft after a %s submission', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'traex-prepared-draft-'));
    const previousHome = process.env.TRAE_HOME;
    const previousScale = process.env.BOTMUX_TIME_SCALE;
    const h = workerSubmitHarness();
    try {
      process.env.TRAE_HOME = root;
      process.env.BOTMUX_TIME_SCALE = '0.001';
      mkdirSync(join(root, 'cli'), { recursive: true });
      const original = 'check version';
      h.scope.pendingMessages.splice(0, 1, { content: original, turnId: 'om_draft' });
      let pasted = '';
      const terminal = { cliPid: process.pid, write: vi.fn(),
        pasteText: vi.fn((text: string) => { pasted = text; }), sendSpecialKeys: vi.fn() };
      h.scope.backend = terminal;
      const adapter = createTraexAdapter();
      h.scope.cliAdapter = { reliableTurnTerminal: true, quarantineUnconfirmedSubmits: true,
        writeInput: mode === 'deferred' ? adapter.writeInput : vi.fn(async (_pty, text, context) => {
          pasted = `${text}\n\n<botmux_routing>\nbotmux_input_id: ${'a'.repeat(32)}\n</botmux_routing>`;
          context?.onInputPrepared?.(pasted);
          throw new Error('transport failed after preparation');
        }) };
      h.scope.traexQuestionSubmitGuard = () => ({ current: () => true, blocked: async () => undefined,
        maxWaitMs: 100, pollMs: 1 });
      h.scope.inputDeliveryQuarantine = null;
      h.scope.structuredTurnsWithSubmitNotice = new Set();
      h.scope.postTerminalInputIsBlocked = () => false;
      h.scope.createQueuedActivationReceiptObserver = () => ({ watch: () => undefined, clear: () => undefined });
      h.scope.armInputDeliveryQuarantine = vi.fn(loadWorkerFunction('armInputDeliveryQuarantine', h.scope));
      h.scope.currentInputDeliveryQuarantine = () => h.scope.inputDeliveryQuarantine;
      // No notification timer is needed to prove the exact bytes reaching its
      // production draft guard. Full one-shot recovery runs in the worker integration test.
      h.scope.scheduleSubmitFailureNotify = vi.fn();
      await h.flush();
      expect(pasted).toMatch(/botmux_input_id: [0-9a-f]{32}/);
      expect(h.scope.inputDeliveryQuarantine.draftContent).toBe(pasted);
      const screen = `──────────────────────────────────────────\n❯ [Pasted Content ${Array.from(pasted).length} chars]\n  GPT-6-Astra xhigh · Context 99% left\n  ? for shortcuts\n`;
      expect(traexComposerHoldsInput(screen, h.scope.inputDeliveryQuarantine.draftContent)).toBe(true);
      expect(traexComposerHoldsInput(screen, original)).toBe(false);
      expect(traexComposerHoldsInput(screen, `${pasted} unrelated`)).toBe(false);
      expect(h.scope.send.mock.calls.map(([message]: any[]) => message.type)).not.toContain('native_input_consumed');
    } finally {
      h.scope.inputDeliveryQuarantine?.cancelReceipt?.();
      h.submitFailureChains.clear();
      h.queuedActivationReceipts.clear();
      if (previousHome === undefined) delete process.env.TRAE_HOME; else process.env.TRAE_HOME = previousHome;
      if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE; else process.env.BOTMUX_TIME_SCALE = previousScale;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['together', 'split'])('accepts a complete native user mirror read %s exactly once', async mode => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    const sid = '00000000-0000-7000-8000-000000000101';
    scope.inputDeliveryObservedCliSessionId = sid;
    const root = mkdtempSync(join(tmpdir(), 'traex-split-receipt-'));
    const path = join(root, `rollout-2026-11-30-${sid}.jsonl`);
    const record = (payload: object, at = 101_000) => JSON.stringify({
      timestamp: new Date(at).toISOString(), type: 'event_msg', payload,
    }) + '\n';
    const legacy = record({ type: 'user_message', message: input.content });
    const mirror = record({ type: 'item_completed', turn_id: 'native-current', item: {
      id: 'native-message', type: 'UserMessage', content: [{ type: 'text', text: input.content }],
    } }, 102_000);
    let offset = 0;
    const drain = () => {
      const data = drainTraexRollout(path, offset); offset = data.newOffset;
      queue.ingest(data.events);
      return data.events;
    };
    try {
      writeFileSync(path, legacy + (mode === 'together' ? mirror : ''));
      drain();
      if (mode === 'split') {
        expect(scope.send).not.toHaveBeenCalled();
        expect(scope.currentBotmuxTurnId).toBe('om_predecessor');
        appendFileSync(path, mirror);
        const events = drain();
        // A second observation with a different record identity still refers
        // to the same native user mirror and must not publish another receipt.
        queue.ingest(events.map(event => ({ ...event, uuid: `${event.uuid}:replayed` })));
      }
      await Promise.resolve();
      expect(scope.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'native_input_consumed', turnId: input.turnId,
        nativeSessionId: sid, nativeTurnId: 'native-current',
      }));
      expect(scope.currentBotmuxTurnId).toBe(input.turnId);
      expect(queue.peek()[0].nativeUserProof?.sourceTurnId).toBe('native-current');
      expect(queue.peek()[0].nativeUserProof?.timestampMs).toBe(101_000);
      appendFileSync(path, mirror); drain();
      await vi.advanceTimersByTimeAsync(120_000);
      scope.scheduleConsumedQueuedTurnAdvance();
      await Promise.resolve();
      expect(scope.send).toHaveBeenCalledTimes(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['old-mirror', 'before-legacy', 'wrong-sid', 'prefix', 'bind-rewritten-body',
    'bind-before-legacy', 'bind-origin-time-mismatch', 'native-turn-conflict',
    'task-start-only', 'bind-only', 'unproven-bind', 'no-native-id'] as const)(
    'does not strengthen an id-less native user with %s evidence', async mode => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const { queue, scope, input } = scenario();
      const sid = '00000000-0000-7000-8000-000000000101';
      scope.inputDeliveryObservedCliSessionId = sid;
      const root = mkdtempSync(join(tmpdir(), 'traex-rejected-mirror-'));
      const path = join(root, `rollout-2026-11-30-${sid}.jsonl`);
      const record = (payload: object, at = 102_000) => JSON.stringify({
        timestamp: new Date(at).toISOString(), type: 'event_msg', payload,
      }) + '\n';
      let offset = 0;
      const drain = () => {
        const data = drainTraexRollout(path, offset); offset = data.newOffset;
        queue.ingest(data.events);
      };
      try {
        writeFileSync(path, record({ type: 'user_message', message: input.content }, 101_000));
        drain();
        if (mode === 'native-turn-conflict' || mode === 'task-start-only') {
          appendFileSync(path, record({ type: 'task_started', turn_id: 'native-other' })); drain();
        }
        if (mode === 'bind-only' || mode === 'unproven-bind') {
          queue.ingest([{ kind: 'turn_bind', uuid: 'unverified-bind', timestampMs: 102_000,
            text: mode === 'unproven-bind' ? input.content : '', sourceSessionId: sid, sourceTurnId: 'native-current',
            ...(mode === 'unproven-bind' ? { userMirrorOf: { uuid: 'another-user', timestampMs: 101_000 } } : {}),
          }]);
        } else if (mode !== 'task-start-only') {
          const mirror = record({ type: 'item_completed',
            ...(mode === 'no-native-id' ? {} : { turn_id: 'native-current' }), item: {
              id: 'native-message', type: 'UserMessage', content: [{ type: 'text',
                text: mode === 'prefix' ? input.content.slice(0, 30) : input.content }],
            } }, mode === 'old-mirror' ? 99_000 : mode === 'before-legacy' ? 100_500 : 102_000);
          if (mode === 'wrong-sid') {
            appendFileSync(path, mirror);
            queue.ingest(drainTraexRollout(path, offset).events.map(event => ({
              ...event, sourceSessionId: '00000000-0000-7000-8000-000000000102',
            })));
          } else if (mode.startsWith('bind-')) {
            appendFileSync(path, mirror);
            queue.ingest(drainTraexRollout(path, offset).events.map(event => ({
              ...event,
              ...(mode === 'bind-rewritten-body' ? { text: event.text.replace(' ', '  ') } : {}),
              ...(mode === 'bind-before-legacy' ? { timestampMs: 100_500 } : {}),
              ...(mode === 'bind-origin-time-mismatch' && event.userMirrorOf
                ? { userMirrorOf: { ...event.userMirrorOf, timestampMs: 100_500 } } : {}),
            })));
          } else { appendFileSync(path, mirror); drain(); }
        }
        await vi.advanceTimersByTimeAsync(120_000);
        scope.scheduleConsumedQueuedTurnAdvance();
        await Promise.resolve();
        expect(scope.send).not.toHaveBeenCalled();
        expect(scope.currentBotmuxTurnId).toBe('om_predecessor');
        expect(scope.queuedTypeAheadTurns[0].inputConsumed).toBeUndefined();
        expect(queue.peek()[0].nativeUserProof?.sourceTurnId).toBeUndefined();
      } finally { rmSync(root, { recursive: true, force: true }); }
    },
  );

  it('publishes an exact native user receipt and advances the consumed follow-up after its predecessor ends', async () => {
    const { scope, user } = scenario();
    expect(scope.send).not.toHaveBeenCalled();
    user();
    await Promise.resolve();
    expect(scope.send).toHaveBeenCalledExactlyOnceWith({
      type: 'native_input_consumed', turnId: 'om_followup',
      proofKind: 'traex_transcript_user_record', nativeSessionId: 'native-session',
      nativeTurnId: 'native-followup',
    });
    expect(scope.queuedTypeAheadTurns).toEqual([]);
    expect(scope.currentBotmuxTurnId).toBe('om_followup');
    expect(scope.currentTurnCallerOpenId).toBe('ou_followup');
    expect(scope.markActiveTurnStarted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      turnId: 'om_followup', turnCallerOpenId: 'ou_followup', inputConsumed: true,
    }));
    expect(scope.publishSandboxRelayCapability).toHaveBeenCalledOnce();
    expect(scope.advanceQueuedTypeAheadTurn).toHaveBeenCalledExactlyOnceWith('queued_input_consumed');
    expect(scope.inflightInputs.onCliExit()).toBe(0);
    expect(scope.inflightInputs.takeCarryOver()).toEqual([]);
    // A mirrored/replayed native user event cannot publish another acceptance.
    user();
    expect(scope.send).toHaveBeenCalledTimes(1);
  });

  it('keeps the predecessor authority until its terminal even after the native follow-up is consumed', async () => {
    const { scope, user } = scenario();
    const active = { turnId: 'om_predecessor' };
    scope.activeTurnAuthority.snapshot = () => active;
    user();
    await Promise.resolve();
    expect(scope.advanceQueuedTypeAheadTurn).not.toHaveBeenCalled();
    expect(scope.currentBotmuxTurnId).toBe('om_predecessor');
    expect(scope.queuedTypeAheadTurns[0].inputConsumed).toBe(true);
    scope.activeTurnAuthority.snapshot = () => undefined;
    scope.scheduleConsumedQueuedTurnAdvance();
    await Promise.resolve();
    expect(scope.currentBotmuxTurnId).toBe('om_followup');
    expect(scope.publishSandboxRelayCapability).toHaveBeenCalledOnce();
  });

  it('does not accept a provisional start, prefix match, or a foreign native conversation', () => {
    const { queue, scope, user } = scenario();
    queue.ingest([{ kind: 'turn_started', uuid: 'native-start', timestampMs: Date.now(),
      text: '', sourceSessionId: 'native-session', sourceTurnId: 'native-followup' }]);
    expect(scope.send).not.toHaveBeenCalled();
    user('ordinary follow-up with complete text and different suffix');
    expect(scope.send).not.toHaveBeenCalled();
    const foreign = scenario();
    foreign.user(undefined, 'foreign-session');
    expect(foreign.scope.send).not.toHaveBeenCalled();
    expect(foreign.scope.queuedTypeAheadTurns[0].inputConsumed).toBeUndefined();
  });

  it('rejects a previous native turn with identical text inside the timestamp tolerance, then accepts the current turn', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    queue.ingest([{ kind: 'turn_started', uuid: 'new-start', timestampMs: 100_000,
      text: '', sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    queue.ingest([{ kind: 'user', uuid: 'old-user', timestampMs: 99_000, text: input.content,
      sourceSessionId: 'native-session', sourceTurnId: 'native-old' }]);
    expect(scope.send).not.toHaveBeenCalled();
    expect(queue.peek()[0]).toMatchObject({ sourceTurnId: 'native-new', provisionalTaskStartedAtMs: 100_000 });
    expect(queue.peek()[0].nativeUserProof).toBeUndefined();
    expect(scope.inputDeliveryEvidence.authoritativeReceipt({ turnId: input.turnId, cliGeneration: 1 })).toBeUndefined();
    queue.ingest([{ kind: 'user', uuid: 'new-user', timestampMs: 101_000, text: input.content,
      sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    expect(scope.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      turnId: input.turnId, nativeTurnId: 'native-new', proofKind: 'traex_transcript_user_record',
    }));
  });

  it.each([undefined, 'native-new'])('keeps valid corroboration compatible with native user turn id %s', sourceTurnId => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    queue.ingest([{ kind: 'turn_started', uuid: 'new-start', timestampMs: 100_000,
      text: '', sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    queue.ingest([{ kind: 'user', uuid: 'current-user', timestampMs: 101_000,
      text: input.content, sourceSessionId: 'native-session', sourceTurnId }]);
    expect(isAuthoritativeStructuredTranscriptTurn(queue.peek()[0])).toBe(true);
    expect(scope.inputDeliveryEvidence.authoritativeReceipt({ turnId: input.turnId, cliGeneration: 1 }))
      .toMatchObject({ evidence: 'structured-transcript' });
    // Legacy records still bridge their reply, but a missing native user turn
    // id cannot replace the stronger current-turn consumption proof.
    expect(scope.send).toHaveBeenCalledTimes(sourceTurnId ? 1 : 0);
  });

  it('keeps a fresh record from a different native turn from corroborating the pending start', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    queue.ingest([{ kind: 'turn_started', uuid: 'new-start', timestampMs: 100_000,
      text: '', sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    queue.ingest([{ kind: 'user', uuid: 'other-user', timestampMs: 101_000, text: input.content,
      sourceSessionId: 'native-session', sourceTurnId: 'native-other' }]);
    expect(queue.peek()[0].provisionalTaskStartedAtMs).toBe(100_000);
    expect(queue.peek()[0].nativeUserProof).toBeUndefined();
    expect(scope.send).not.toHaveBeenCalled();
  });

  it('does not replay an older conflicting user as a new local turn in an adopted queue', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    queue.setLocalTurns(true, 100_000);
    queue.ingest([{ kind: 'turn_started', uuid: 'new-start', timestampMs: 100_000,
      text: '', sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    queue.ingest([{ kind: 'user', uuid: 'old-user', timestampMs: 99_000, text: input.content,
      sourceSessionId: 'native-session', sourceTurnId: 'native-old' }]);
    expect(queue.peek()).toEqual([expect.objectContaining({ turnId: input.turnId,
      sourceTurnId: 'native-new', provisionalTaskStartedAtMs: 100_000 })]);
    expect(scope.send).not.toHaveBeenCalled();
  });

  it('does not publish consumption for a same-turn record that predates the literal write', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    queue.ingest([{ kind: 'turn_started', uuid: 'new-start', timestampMs: 100_000,
      text: '', sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    queue.ingest([{ kind: 'user', uuid: 'old-user', timestampMs: 99_000,
      text: input.content, sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    expect(scope.send).not.toHaveBeenCalled();
    expect(scope.queuedTypeAheadTurns[0].inputConsumed).toBeUndefined();
    expect(queue.peek()[0].provisionalTaskStartedAtMs).toBe(100_000);
    expect(scope.inputDeliveryEvidence.authoritativeReceipt({ turnId: input.turnId, cliGeneration: 1 })).toBeUndefined();
  });

  it('rejects direct old same-text user evidence without task_started, then accepts the new native input', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { queue, scope, input } = scenario();
    queue.ingest([{ kind: 'user', uuid: 'old-user', timestampMs: 99_000, text: input.content,
      sourceSessionId: 'native-session', sourceTurnId: 'native-old' }]);
    expect(scope.send).not.toHaveBeenCalled();
    expect(scope.queuedTypeAheadTurns[0].inputConsumed).toBeUndefined();
    expect(queue.peek()[0].started).toBe(false);
    expect(scope.inputDeliveryEvidence.authoritativeReceipt({ turnId: input.turnId, cliGeneration: 1 })).toBeUndefined();
    // The caller's own write remains unconfirmed as native consumption. A
    // genuine distinct input/turn provides new full proof, never old history.
    queue.ingest([{ kind: 'user', uuid: 'new-user', timestampMs: 101_000, text: input.content,
      sourceSessionId: 'native-session', sourceTurnId: 'native-new' }]);
    expect(scope.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      turnId: input.turnId, nativeTurnId: 'native-new', proofKind: 'traex_transcript_user_record',
    }));
  });

  it.each(['unwritten', 'mismatched-turn', 'before-write'] as const)(
    'does not publish a native receipt with %s evidence even if a collector reports a full match', mode => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const { scope, input } = scenario();
      if (mode === 'unwritten') scope.inputDeliveryEvidence.clear();
      scope.observeAuthoritativeStructuredTurnStart({
        turnId: input.turnId, started: true, exactUserInputMatch: true,
        sourceSessionId: 'native-session', sourceTurnId: 'native-new',
        nativeUserProof: { timestampMs: mode === 'before-write' ? 99_000 : 101_000,
          sourceTurnId: mode === 'mismatched-turn' ? 'native-old' : 'native-new' },
      }, { exactUserInputMatch: true });
      expect(scope.send).not.toHaveBeenCalled();
      expect(scope.queuedTypeAheadTurns[0].inputConsumed).toBeUndefined();
    },
  );

  it.each(['codex', 'pi'])('preserves the %s consumption owner', cliId => {
    const { scope, user } = scenario(cliId);
    user();
    expect(scope.send).not.toHaveBeenCalled();
    expect(scope.queuedTypeAheadTurns[0].inputConsumed).toBeUndefined();
  });

  it('binds an ordinary shared-server input from its own receipt rather than a sibling with the same text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'traex-normal-receipt-'));
    const previousHome = process.env.TRAE_HOME;
    const previousScale = process.env.BOTMUX_TIME_SCALE;
    try {
      process.env.TRAE_HOME = root;
      process.env.BOTMUX_TIME_SCALE = '0.01';
      mkdirSync(join(root, 'cli'), { recursive: true });
      const history = join(root, 'cli', 'history.jsonl');
      const owned = '00000000-0000-7000-8000-000000000001';
      const foreign = '00000000-0000-7000-8000-000000000002';
      const { scope, flush } = workerSubmitHarness();
      const text = 'ordinary shared-server input';
      scope.pendingMessages.splice(0, 1, { content: text, turnId: 'om_shared' });
      let pasted = '';
      const terminal = {
        cliPid: process.pid, write: vi.fn(), pasteText: vi.fn((value: string) => { pasted = value; }),
        sendSpecialKeys: vi.fn(() => {
          // The frontend has no rollout FD. Its native background server writes
          // the receipt, after a sibling submitted the same original text.
          appendFileSync(history, JSON.stringify({ session_id: foreign, text }) + '\n');
          appendFileSync(history, JSON.stringify({ session_id: owned, text: pasted }) + '\n');
        }),
      };
      scope.backend = terminal;
      scope.cliAdapter.writeInput = createTraexAdapter().writeInput;
      scope.traexQuestionSubmitGuard = () => ({ current: () => true, blocked: async () => undefined,
        maxWaitMs: 100, pollMs: 1 });
      scope.codexBridgeNotifyCliSessionId = vi.fn();
      await flush();
      expect(terminal.pasteText).toHaveBeenCalledOnce();
      expect(terminal.sendSpecialKeys).toHaveBeenCalledExactlyOnceWith('Enter');
      expect(traexTerminalSessionIsBound(terminal, owned)).toBe(true);
      expect(traexTerminalSessionIsBound(terminal, foreign)).toBe(false);
      expect(scope.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(owned);
      // Submit history identifies the conversation, but does not prove that
      // this queued input has started a native task.
      expect(scope.send.mock.calls.map(([message]: any[]) => message.type)).not.toContain('native_input_consumed');
    } finally {
      if (previousHome === undefined) delete process.env.TRAE_HOME; else process.env.TRAE_HOME = previousHome;
      if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE; else process.env.BOTMUX_TIME_SCALE = previousScale;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
