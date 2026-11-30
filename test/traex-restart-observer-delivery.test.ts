/** Isolated daemon transport: real SQLite close/reopen, host IPC handlers,
 * worker assignment/emitter and transcript queue. The only output double is
 * sessionReply: no real credentials, live daemon or adopted pane are used. */
import { setTimeout as wallTimer } from 'node:timers';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as bots from '../src/bot-registry.js';
import * as sessions from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { activeSessionKey } from '../src/core/types.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { UniversalOutputHandoff } from '../src/services/universal-output-handoff.js';
import { WorkerOutputJournal } from '../src/services/worker-output-journal.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { frozenReplyContextForTurn } from '../src/core/reply-target.js';
import { sameExecution, sameRuntime } from '../src/services/session-contract.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { RestoredObserverGrantWait, RestoredObserverTurnBuffer, RESTORED_OBSERVER_GRANT_WAIT_MS } from '../src/services/restored-observer-grant-wait.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/im/lark/client.js')>()),
  updateMessage: vi.fn(async () => {}), addReaction: vi.fn(async () => 'reaction_id'),
  removeReaction: vi.fn(async () => {}), sendUserMessage: vi.fn(async () => {}), deleteMessage: vi.fn(async () => {}),
}));
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanup.splice(0).reverse()) fn();
  workerPool.__testOnly_resetOrdinaryImDeliveries();
  vi.restoreAllMocks();
});

async function replacement(backend: 'tmux' | 'hc', handoff = true, reply: (...args: any[]) => Promise<string> = async () => 'om_recovered', recordWorkerLost = true) {
  const historicalTurn = handoff ? 'om_old' : 'codex-local-old';
  const dir = mkdtempSync(join(tmpdir(), 'traex-restart-delivery-'));
  const previousDir = config.session.dataDir; config.session.dataDir = dir;
  cleanup.push(() => { config.session.dataDir = previousDir; rmSync(dir, { recursive: true, force: true }); });
  const appId = 'cli_traex_restart_test'; sessions.init(appId);
  const session = sessions.createSession('oc_test', 'om_old', 'restart', 'group', 'chat');
  session.cliId = 'traex'; session.backendType = backend;
  session.replyTargets = { om_old: { rootMessageId: 'om_old', senderOpenId: 'ou_test', updatedAt: new Date().toISOString() } };
  sessions.updateSession(session);
  vi.spyOn(bots, 'getBot').mockReturnValue({ config: { larkAppId: appId, larkAppSecret: 'test', cliId: 'traex', replyDelivery: 'send' },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
  const sessionReply = vi.fn(reply);
  workerPool.initWorkerPool({ sessionReply, getSessionWorkingDir: () => dir, getActiveCount: () => 1, closeSession: vi.fn() } as any);
  const daemonSession = () => ({ session, larkAppId: appId, chatId: 'oc_test', chatType: 'group', scope: 'chat',
    workerGeneration: 2, workerPort: 0, workerToken: 'test', spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true } as any);
  const oldController = controllerForSession(daemonSession(), true)!;
  const ref = oldController.ref; const oldWorker = oldController.bindWorker(1).worker;
  const identity = { backend, proof: 'process_start' as const, physicalId: '111:original-start', nativeSessionId: 'original-native' };
  const old = oldController.reserveBinding('old-binding', oldWorker);
  oldController.bindRuntime('old-binding', oldWorker, identity);
  const predecessor = oldController.admitInput(historicalTurn);
  oldController.store.bindQueuedExecution(ref, predecessor, old);
  oldController.store.apply(ref, { type: 'execution_phase', runtime: old, execution: predecessor, phase: 'accepted' });
  if (recordWorkerLost) oldController.workerLost(oldWorker); await oldController.flushPrimary(); oldController.store.close();

  const ds = daemonSession(); const controller = controllerForSession(ds, true)!;
  const store = controller.store; cleanup.push(() => store.close());
  expect(store.execution(ref, predecessor.executionId)?.phase).toBe(recordWorkerLost ? 'reconciling' : 'accepted');
  const boot = controller.bindWorker(2); const producer = boot.worker;
  ds.workerGeneration = ds.session.workerGeneration = 2;
  const scope = new WorkerSessionEventScope(ref, producer);
  for (const state of boot.executions ?? []) scope.noteAdmission(state);
  const binding = scope.beginRuntime(); binding.identity = { ...identity, nativeSessionId: undefined };
  controller.reserveBinding(binding.bindingId, producer);
  const current = controller.bindRuntime(binding.bindingId, producer, binding.identity).ref;
  scope.assign(binding.bindingId, current);
  // A locally typed turn lands before the CLI's native SID is discovered.
  const middle = controller.admitInput('codex-local-middle');
  store.bindQueuedExecution(ref, middle, current);
  store.apply(ref, { type: 'execution_phase', runtime: current, execution: middle, phase: 'submitting' });
  scope.noteAdmission({ ref: middle, runtime: current, phase: 'submitting' }); scope.rememberExecution(middle, binding);
  ds.initConfig = { cliId: 'traex', larkAppId: appId, sessionId: ref.sessionId, backendType: backend, adoptMode: true, sessionContract: boot,
    finalOutputHandoff: { version: 2, token: randomUUID(), admitNew: false, frozenImOnly: true } };
  const outputJournal = outputDeliveryJournal(dir, appId); cleanup.push(() => outputJournal.close());
  if (handoff) {
    new TurnSendLedger(dir).enableHandoffFence({ larkAppId: appId, sessionId: ref.sessionId, turnId: historicalTurn }, true);
    outputJournal.rememberSink(ref.sessionId, historicalTurn, { kind: 'im', answerRequired: true,
      context: frozenReplyContextForTurn(ds, historicalTurn), chatId: ds.chatId, chatType: ds.chatType });
  }
  const worker = new EventEmitter() as any;
  worker.killed = false; worker.connected = true; worker.pid = process.pid;
  worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter(); worker.kill = vi.fn(); ds.worker = worker;
  const pending: Promise<unknown>[] = []; const buffer = new RestoredObserverTurnBuffer(dir, appId, ref.sessionId); const wait = new RestoredObserverGrantWait();
  const queue = new CodexBridgeQueue(() => Date.now());
  queue.restoreDrained([{ turnId: historicalTurn, isLocal: !handoff, userText: 'local terminal question', started: true, finalText: 'recovered old answer', terminalStatus: 'completed' }] as any);
  const workerJournal = new WorkerOutputJournal(dir, appId, ref.sessionId);
  const wire: any[] = [];
  const post = (message: any) => {
    wire.push(message); pending.push(Promise.all(worker.listeners('message').map((listener: any) => listener(message))));
  };
  const universal = new UniversalOutputHandoff({ appId, sessionId: ref.sessionId, token: ds.initConfig.finalOutputHandoff.token,
    persist: snapshot => workerJournal.save(snapshot), remove: snapshot => workerJournal.remove(snapshot),
    restore: () => workerJournal.readPending(), send: post, context: origin => scope.replayEnvelope(origin), error: error => { throw error; } });
  cleanup.push(() => universal.stop());
  const env: any = { workerSessionEventScope: scope, restoredObserverGrantWait: wait, restoredObserverTurnBuffer: buffer, universalOutputHandoff: universal, effectiveBackendType: backend, sameRuntime,
    lastInitConfig: ds.initConfig, sessionId: ref.sessionId, turnExecutionClock: { peek: () => undefined },
    frozenTurnLinkRefMode: () => undefined, publishedCliInputBacklog: undefined, closeRequested: false, log: vi.fn(),
    process: { env: { SESSION_DATA_DIR: dir }, send: post }, isWorkflowWorker: () => false };
  for (const name of ['sessionEventMetadata', 'workerIpcPayload', 'frozenImReplyTurn', 'send']) env[name] = loadWorkerFunction(name, env);
  const toHost = env.send;
  const localFields: any = { LOCAL_TURN_USER_MAX: 4096, LOCAL_TURN_ASSISTANT_MAX: 4096 };
  localFields.truncatePreambleText = loadWorkerFunction('truncatePreambleText', localFields);
  const formatLocalTurnFields = loadWorkerFunction('formatLocalTurnFields', localFields);
  const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', {
    codexBridgeQueue: queue, workerSessionEventScope: scope, restoredObserverTurnBuffer: buffer, sameExecution, recoverTraexQuotaTurn: () => false,
    restoredObserverGrantWait: wait, lastInitConfig: ds.initConfig, effectiveBackendType: backend,
    log: vi.fn(), codexBridgeDrainAndMaybeEmit: () => scope.run(binding, emit),
    universalOutputHandoff: universal, checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
    armPostTerminalInputFence: vi.fn(), sessionId: ref.sessionId, isExistingAppServerSharedBridge: () => false,
    structuredBridgeIs: () => false, zeroPromptTerminalSync: () => false, bridgeGateInputForTurn: () => ({}),
    structuredFallbackKind: () => 'final', bridgeTurnOutcome: () => 'answered', traexModelAccessSwitchNotice: undefined,
    notifyExplicitRepliesObserved: vi.fn(), attributableExplicitReplyMarkersForTurnWindow: () => [],
    shouldSuppressStructuredFallback: () => false, replyDeliveryMode: () => 'unified', deliveredFinalFailureNoticeSuppressed: () => false,
    usageLimitTracker: { noteTurnCompleted: vi.fn() }, bridgePostText: (text: string) => text,
    send: toHost, formatLocalTurnFields, emitTurnTerminal: (turnId: string, status: string) => toHost({ type: 'turn_terminal', turnId, status }),
    releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(), retireRpcLifecycleFromStructuredTerminal: vi.fn(), retireStructuredTurnAttribution: vi.fn(),
  });
  env.codexBridgeDrainAndMaybeEmit = () => scope.run(binding, emit);
  const assign = loadWorkerMessageHandler('runtime_contract_assigned', env);
  worker.send = vi.fn((message: any) => { if (message.type === 'runtime_contract_assigned') pending.push(assign(message));
    if (message.type === 'final_output_settled') universal.acknowledge(message); return true; });
  workerPool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  cleanup.push(() => workerPool.setActiveSessionsRegistry(undefined));
  workerPool.__testOnly_setupWorkerHandlers(ds, worker, undefined, 2);
  const settle = async () => {
    while (pending.length) {
      let done = false; const group = Promise.all(pending.splice(0)).finally(() => { done = true; });
      while (!done) { await new Promise(resolve => wallTimer(resolve, 1)); if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(25); }
      await group;
    }
  };
  const enrich = async () => {
    scope.run(binding, () => toHost({ type: 'runtime_binding', bindingId: binding.bindingId, identity })); await settle();
  };
  return { sessionReply, store, controller, ref, predecessor, middle, current, old, worker, producer, scope, binding, queue, wire, workerJournal, outputJournal, historicalTurn, buffer, dir, appId,
    settle, enrich, drain: async () => { scope.run(binding, emit); await settle(); },
    raw: async (message: any) => { await Promise.all(worker.listeners('message').map((fn: any) => fn(message))); },
  };
}

describe.each(['tmux', 'hc'] as const)('TRAE restart reply transport on %s', backend => {
  it.each([true, false])('recovers via actual runtime assignment and sends once (worker handoff=%s)', async handoff => {
    const h = await replacement(backend, handoff);
    await h.drain(); expect(h.sessionReply).not.toHaveBeenCalled(); expect(h.queue.peek()).toHaveLength(1);
    await h.enrich();
    expect(h.sessionReply).toHaveBeenCalledTimes(1);
    expect(h.sessionReply.mock.calls[0]![1]).toContain('recovered old answer');
    expect(h.store.execution(h.ref, h.predecessor.executionId)).toMatchObject({ phase: 'succeeded', runtime: h.old, output: { content: 'recovered old answer' } });
    expect(h.store.execution(h.ref, h.middle.executionId)).toMatchObject({ phase: 'submitting', runtime: h.current });
    expect(h.controller.currentRuntime()).toEqual(h.current);
    expect(h.store.authorizedProducer(h.ref, h.old, h.producer)).toBe(false);
    await h.enrich(); await h.drain(); await h.settle();
    expect(h.sessionReply).toHaveBeenCalledTimes(1);
    expect(h.workerJournal.readPending()).toEqual([]);
    const execution = h.store.execution(h.ref, h.predecessor.executionId)!;
    expect(execution.deliveries).toEqual([expect.objectContaining({ status: 'delivered', messageId: 'om_recovered' })]);
    expect(h.outputJournal.read(execution.deliveries[0]!.outputId)).toMatchObject({ state: 'settled', receipt: { status: 'delivered', messageId: 'om_recovered' } });
    // A duplicate final with a fresh event ID still cannot send twice.
    const duplicate = h.scope.run(h.binding, () => h.scope.bindExecutionEvent(() => h.scope.envelope(), () => ({ turnId: h.historicalTurn })))();
    const final = h.wire.find(message => message.type === 'final_output');
    await h.raw({ ...final, sessionContract: duplicate });
    expect(h.sessionReply).toHaveBeenCalledTimes(1);
  });
});


describe('TRAE recovery failure windows', () => {
  const controlledTimers = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const answerCalls = (h: Awaited<ReturnType<typeof replacement>>) => h.sessionReply.mock.calls.filter(args => String(args[1]).includes('recovered old answer'));
  it.each([true, false])('retains a completed result after the wait and delivers on a late SID (original IM=%s)', async handoff => {
    controlledTimers(); const h = await replacement('tmux', handoff);
    await h.drain(); await vi.advanceTimersByTimeAsync(RESTORED_OBSERVER_GRANT_WAIT_MS + 1); await h.settle();
    expect(h.queue.size()).toBe(0); expect(h.buffer.pending()).toHaveLength(1); expect(h.sessionReply).not.toHaveBeenCalled();
    // Reopen the durable buffer: a second worker need not replay model input.
    expect(new RestoredObserverTurnBuffer(h.dir, h.appId, h.ref.sessionId).pending()).toHaveLength(1);
    await h.enrich(); await h.settle();
    expect(answerCalls(h)).toHaveLength(1); expect(h.buffer.pending()).toEqual([]);
    expect(h.store.execution(h.ref, h.predecessor.executionId)?.deliveries[0]?.messageId).toBe('om_recovered');
  });
  it.each(['cancel', 'suspend', 'restart'] as const)('recovers after a temporary %s failed before effect', async kind => {
    controlledTimers(); const h = await replacement('tmux', false); await h.drain();
    const operation = h.controller.beginControl(kind, undefined, h.predecessor).operation;
    h.controller.controlStarted(operation.operationId); await h.enrich();
    expect(h.buffer.pending()).toHaveLength(1); expect(h.sessionReply).not.toHaveBeenCalled();
    h.controller.controlResult(operation.operationId, 'failed_before_effect'); await h.enrich();
    expect(answerCalls(h)).toHaveLength(1); expect(h.buffer.pending()).toEqual([]);
    expect(h.store.execution(h.ref, h.middle.executionId)?.runtime).toEqual(h.current);
  });
  it('retains worker publication when host acceptance fails, then retries without model input replay', async () => {
    controlledTimers(); const h = await replacement('tmux', false);
    const db = openDatabaseSyncOrThrow(h.outputJournal.filename); cleanup.push(() => db.close());
    db.exec("CREATE TRIGGER fail_accept BEFORE INSERT ON outputs BEGIN SELECT RAISE(ABORT, 'accept_failed'); END");
    await h.drain(); await h.enrich();
    expect(h.workerJournal.readPending()).toHaveLength(1); expect(answerCalls(h)).toHaveLength(0);
    db.exec('DROP TRIGGER fail_accept'); await vi.advanceTimersByTimeAsync(5_001); await h.settle();
    expect(answerCalls(h)).toHaveLength(1); expect(h.workerJournal.readPending()).toEqual([]);
    expect(h.store.execution(h.ref, h.predecessor.executionId)?.deliveries[0]?.messageId).toBe('om_recovered');
  });
  it('reuses the provider receipt when output receipt commit fails instead of recording suppression', async () => {
    controlledTimers(); const h = await replacement('hc', false);
    vi.spyOn(h.outputJournal, 'complete').mockImplementationOnce(() => { throw new Error('receipt_commit_failed'); });
    await h.drain(); await h.enrich(); expect(answerCalls(h)).toHaveLength(1);
    expect(h.workerJournal.readPending()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_001); await h.settle(); await workerPool.__testOnly_pumpFinalOutputHandoffs(); await h.settle();
    expect(answerCalls(h)).toHaveLength(1); expect(h.workerJournal.readPending()).toEqual([]);
    const execution = h.store.execution(h.ref, h.predecessor.executionId)!;
    expect(execution.deliveries[0]).toMatchObject({ status: 'delivered', messageId: 'om_recovered' });
    expect(h.outputJournal.read(execution.deliveries[0]!.outputId)?.receipt).toMatchObject({ status: 'delivered', messageId: 'om_recovered' });
  });
  it('retains but does not authorize a predecessor whose worker loss was never proved', async () => {
    const h = await replacement('tmux', false, undefined, false); await h.enrich(); await h.drain();
    expect(answerCalls(h)).toHaveLength(0); expect(h.buffer.pending()).toHaveLength(1);
    expect(h.store.authorizedExecutionObserver(h.ref, h.old, h.producer, h.predecessor)).toBe(false);
    expect(h.store.authorizedProducer(h.ref, h.old, h.producer)).toBe(false);
    expect(h.store.execution(h.ref, h.middle.executionId)).toMatchObject({ phase: 'submitting', runtime: h.current });
  });
});
