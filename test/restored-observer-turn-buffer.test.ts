import { mkdtempSync, rmSync, symlinkSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RestoredObserverTurnBuffer } from '../src/services/restored-observer-grant-wait.js';
import type { CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const execution = { executionId: 'exact-execution', turnId: 'om_retained', dispatchAttempt: 1 };
const turn = { turnId: execution.turnId, dispatchAttempt: 1, started: true, finalText: 'completed answer', terminalStatus: 'completed' } as CodexPendingTurn;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'observer-buffer-')); roots.push(root);
  return { root, buffer: new RestoredObserverTurnBuffer(root, 'app_test', 'session-test') };
}
describe('unpublished completed observer turns', () => {
  it('survives a fresh store instance and removes only the exact attempt', () => {
    const { root, buffer } = fixture(); buffer.retain(execution, turn);
    const reopened = new RestoredObserverTurnBuffer(root, 'app_test', 'session-test');
    expect(reopened.pending()).toEqual([{ version: 1, execution, turn }]);
    reopened.remove({ ...execution, dispatchAttempt: 2 }); expect(reopened.pending()).toHaveLength(1);
    reopened.remove(execution); expect(buffer.pending()).toEqual([]);
  });
  it('keeps the first completed body immutable while separating attempts', () => {
    const { buffer } = fixture(); buffer.retain(execution, turn); buffer.retain(execution, { ...turn, finalText: 'changed body' });
    buffer.retain({ ...execution, dispatchAttempt: 2 }, { ...turn, dispatchAttempt: 2 });
    expect(buffer.pending()).toHaveLength(2);
    expect(buffer.pending().find(row => row.execution.dispatchAttempt === 1)?.turn.finalText).toBe('completed answer');
  });
  it.each([
    { ...turn, turnId: 'wrong-turn' }, { ...turn, dispatchAttempt: 9 }, { ...turn, started: false }, { ...turn, finalText: undefined },
  ])('rejects a non-completed or mismatched admitted result: %j', invalid => {
    const { buffer } = fixture(); expect(() => buffer.retain(execution, invalid)).toThrow(); expect(buffer.pending()).toEqual([]);
  });
  it('refuses symlink entries and never deletes their external target', () => {
    const { root, buffer } = fixture(); buffer.retain(execution, turn);
    const path = join(buffer.directory, readdirSync(buffer.directory).find(name => name.endsWith('.json'))!);
    // A valid record behind the symlink must be refused by the file guard,
    // not merely by JSON parsing a malformed external target.
    const original = readFileSync(path, 'utf8');
    const target = join(root, 'external'); writeFileSync(target, original); rmSync(path); symlinkSync(target, path);
    expect(() => buffer.pending()).toThrow(); expect(() => buffer.remove(execution)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe(original);
  });
  it('does not erase a corrupt retained record on cleanup', () => {
    const { buffer } = fixture(); buffer.retain(execution, turn);
    const path = join(buffer.directory, readdirSync(buffer.directory).find(name => name.endsWith('.json'))!);
    writeFileSync(path, '{}'); expect(() => buffer.pending()).toThrow(); expect(() => buffer.remove(execution)).toThrow();
    expect(readdirSync(buffer.directory)).toHaveLength(1);
  });
  it.each(['../escape', '/absolute', '', 'with/slash'])('rejects an unsafe session path: %s', session => {
    const { root } = fixture(); expect(() => new RestoredObserverTurnBuffer(root, 'app_test', session)).toThrow();
  });
});
