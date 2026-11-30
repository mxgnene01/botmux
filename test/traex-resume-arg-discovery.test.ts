import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The live process's argv. `readProcessCommandLine` is the only OS-dependent
 *  step (macOS `ps` / Linux `/proc`), so it is stubbed here: argv parsing and
 *  rollout resolution are platform-neutral and must not depend on whether the
 *  test runner is allowed to shell out. */
const argv = vi.hoisted(() => ({ current: '' }));
vi.mock('../src/utils/process-cmdline.js', () => ({
  readProcessCommandLine: () => argv.current,
}));

import {
  findTraexRolloutByResumeArg,
  parseTraexResumeSessionId,
} from '../src/services/traex-transcript.js';

const RESUME_SID = '01a1c538-45fe-7fa1-8251-4a52f8df6ffd';

/** TRAE 0.216+ keeps rollouts in a shared `traex app-server --managed-daemon`,
 *  so an adopted pane's own fd table no longer names its session. A pane
 *  launched as `traex resume <uuid>` still names it in argv; this is the
 *  deterministic, injection-free discovery path for that case. */
describe('parseTraexResumeSessionId', () => {
  it('reads the resume target from a real TRAE argv', () => {
    expect(parseTraexResumeSessionId(`traex resume ${RESUME_SID}`)).toBe(RESUME_SID);
    expect(parseTraexResumeSessionId(`/Users/x/.local/bin/traex --no-alt-screen resume ${RESUME_SID} -C /w`)).toBe(RESUME_SID);
  });

  it('lowercases a mixed-case uuid', () => {
    expect(parseTraexResumeSessionId(`traex resume ${RESUME_SID.toUpperCase()}`)).toBe(RESUME_SID);
  });

  it('does not invent a session from a bare TUI or unrelated argv', () => {
    expect(parseTraexResumeSessionId('traex')).toBeUndefined();
    expect(parseTraexResumeSessionId('traex --resume-something')).toBeUndefined();
    expect(parseTraexResumeSessionId('traex resume not-a-uuid')).toBeUndefined();
    expect(parseTraexResumeSessionId('')).toBeUndefined();
  });
});

describe('findTraexRolloutByResumeArg', () => {
  let dir: string;
  let previousHome: string | undefined;

  const rolloutFile = (sid: string) => {
    const sessions = join(dir, 'cli', 'sessions', '2026', '11', '30');
    mkdirSync(sessions, { recursive: true });
    return join(sessions, `rollout-2026-11-30T12-36-27-${sid}.jsonl`);
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bmx-traex-resume-'));
    previousHome = process.env.TRAE_HOME;
    process.env.TRAE_HOME = dir;
    writeFileSync(rolloutFile(RESUME_SID), `${JSON.stringify({
      type: 'session_meta',
      payload: { id: RESUME_SID, cwd: '/w', source: 'cli', thread_source: 'user' },
    })}\n`);
  });

  beforeEach(() => { argv.current = ''; });

  afterAll(() => {
    if (previousHome === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = previousHome;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('resolves the rollout named by the resume argument', () => {
    argv.current = `/Users/x/.local/bin/traex --no-alt-screen resume ${RESUME_SID} -C /w`;
    expect(findTraexRolloutByResumeArg(4242)).toEqual({
      path: rolloutFile(RESUME_SID),
      cliSessionId: RESUME_SID,
    });
  });

  it('returns nothing for a bare TUI with no resume argument', () => {
    argv.current = 'traex';
    expect(findTraexRolloutByResumeArg(4242)).toBeUndefined();
  });

  it('returns nothing when the resume target has no rollout on disk', () => {
    argv.current = 'traex resume 01a1c538-0000-4000-8000-000000000000';
    expect(findTraexRolloutByResumeArg(4242)).toBeUndefined();
  });
});
