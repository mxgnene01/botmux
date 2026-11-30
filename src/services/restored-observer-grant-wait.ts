import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import type { ExecutionRef } from './session-contract.js';
import type { CodexPendingTurn } from './codex-bridge-queue.js';

/** Upper bound for waiting on a host observer decision that never arrives
 * (the binding was refused, or its native identity was never published). */
export const RESTORED_OBSERVER_GRANT_WAIT_MS = 30_000;

/**
 * A restored transcript terminal can be drained before the host grants this
 * worker observation of its original execution. The structured bridge queue is
 * FIFO, so a held head also holds every successor behind it. Waiting is
 * therefore bounded by facts that end it:
 * - the host only grants where `supported` (the same predicate it evaluates);
 * - the host's decision for the current binding's native identity has arrived
 *   (`decide`); a later identity or control recovery may still grant it;
 * - otherwise a timer closes the wait and redrives once.
 * After that, the worker retains admitted completed results independently
 * instead of blocking successors or discarding a result before proof arrives.
 */
export class RestoredObserverGrantWait {
  private decided?: string;
  private pending?: { bindingId: string; timer: ReturnType<typeof setTimeout> };

  constructor(private readonly maxWaitMs = RESTORED_OBSERVER_GRANT_WAIT_MS) {}

  /** Whether unproven restored turns of `bindingId` should stay queued. */
  hold(bindingId: string | undefined, supported: boolean, redrive: () => void): boolean {
    if (!supported || !bindingId || this.decided === bindingId) return false;
    if (this.pending?.bindingId !== bindingId) {
      if (this.pending) clearTimeout(this.pending.timer);
      const timer = setTimeout(() => {
        if (this.pending?.timer !== timer) return;
        this.pending = undefined;
        this.decided = bindingId;
        redrive();
      }, this.maxWaitMs);
      timer.unref?.();
      this.pending = { bindingId, timer };
    }
    return true;
  }

  /** The host evaluated observer grants for this binding's native identity.
   * Returns true when restored turns were waiting for exactly this decision. */
  decide(bindingId: string): boolean {
    this.decided = bindingId;
    const waiting = this.pending?.bindingId === bindingId;
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = undefined;
    return waiting;
  }
}
interface RetainedObserverTurn { version: 1; execution: ExecutionRef; turn: CodexPendingTurn }

/** Completed, admitted results waiting for proof, not unfinished CLI input.
 * Keep them outside the FIFO so a late native SID or failed control operation
 * can recover them without holding successors busy. No entry grants authority.
 * The worker checks the current host admission/observer proof before emission. */
export class RestoredObserverTurnBuffer {
  readonly directory: string;
  constructor(dataDir: string, appId: string, sessionId: string) {
    if (![appId, sessionId].every(value => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))) {
      throw new Error('invalid_observer_buffer_identity');
    }
    this.directory = join(dataDir, 'observer-pending-turns', appId, sessionId);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (lstatSync(this.directory).isSymbolicLink()) throw new Error('unsafe_observer_buffer');
  }
  private path(execution: ExecutionRef): string {
    return join(this.directory, `${createHash('sha256').update(JSON.stringify([
      execution.executionId, execution.turnId, execution.dispatchAttempt ?? null,
    ])).digest('hex')}.json`);
  }
  private read(path: string): RetainedObserverTurn {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe_observer_turn');
    const value = JSON.parse(readFileSync(path, 'utf8')) as RetainedObserverTurn;
    if (value.version !== 1 || !value.execution?.executionId || !value.execution.turnId
      || value.turn?.turnId !== value.execution.turnId
      || value.turn.dispatchAttempt !== value.execution.dispatchAttempt
      || !value.turn.started || typeof value.turn.finalText !== 'string'
      || this.path(value.execution) !== path) throw new Error('invalid_observer_turn');
    return value;
  }
  pending(): RetainedObserverTurn[] {
    return readdirSync(this.directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(name => this.read(join(this.directory, name)));
  }
  retain(execution: ExecutionRef, turn: CodexPendingTurn): void {
    if (execution.turnId !== turn.turnId || execution.dispatchAttempt !== turn.dispatchAttempt
      || !turn.started || typeof turn.finalText !== 'string') throw new Error('invalid_observer_turn');
    const path = this.path(execution);
    withFileLockSync(path, () => {
      // The first completed body is immutable; replay never replaces it.
      if (existsSync(path)) { this.read(path); return; }
      atomicWriteFileSync(path, `${JSON.stringify({ version: 1, execution, turn })}\n`,
        { mode: 0o600, durable: true, followTargetSymlink: false });
    });
  }
  remove(execution: ExecutionRef): void {
    const path = this.path(execution);
    withFileLockSync(path, () => { if (existsSync(path)) { this.read(path); rmSync(path); } });
  }
}
