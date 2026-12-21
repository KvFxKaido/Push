// The dispatcher checks a detected call's arguments against a tool schema and
// logs `tool_arg_mismatch` when they don't fit. The CLI's local tools share
// names with GitHub-shaped tools in the shared registry (`read_file` there is
// `repo_read(repo, path)`), so the check has to use the CLI's own schemas.
import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { detectAllToolCalls, detectNativeToolCalls } from '../tools.ts';

const fenced = (obj) => '```json\n' + JSON.stringify(obj) + '\n```';

let originalError;
let logged;

beforeEach(() => {
  originalError = console.error;
  logged = [];
  console.error = (line) => {
    try {
      logged.push(JSON.parse(String(line)));
    } catch {
      // Not a structured log line.
    }
  };
});

afterEach(() => {
  console.error = originalError;
});

const mismatches = () => logged.filter((entry) => entry.event === 'tool_arg_mismatch');

describe('CLI tool argument checks use the CLI schemas', () => {
  it('logs no mismatch for a valid local read_file (text dispatch)', () => {
    const { calls } = detectAllToolCalls(fenced({ tool: 'read_file', args: { path: 'a.txt' } }));
    assert.equal(calls.length, 1);
    assert.deepEqual(mismatches(), []);
  });

  it('logs no mismatch for a valid local search_files (native dispatch)', () => {
    const { calls } = detectNativeToolCalls([
      { id: 'c1', name: 'search_files', args: { pattern: 'needle', path: 'src' } },
    ]);
    assert.equal(calls.length, 1);
    assert.deepEqual(mismatches(), []);
  });

  it('still reports a local call that omits its own required argument', () => {
    detectAllToolCalls(fenced({ tool: 'read_file', args: {} }));
    const found = mismatches();
    assert.equal(found.length, 1);
    assert.equal(found[0].tool, 'read_file');
    assert.deepEqual(
      found[0].mismatches.map((m) => `${m.param}:${m.reason}`),
      ['path:missing_required'],
    );
  });

  it('still coerces a quoted integer on a local call', () => {
    const { calls } = detectAllToolCalls(
      fenced({ tool: 'read_file', args: { path: 'a.txt', start_line: '5' } }),
    );
    assert.equal(calls[0].args.start_line, 5);
  });

  it('keeps checking GitHub tools against the shared registry', () => {
    detectAllToolCalls(fenced({ tool: 'repo_read', args: { path: 'a.txt' } }));
    const found = mismatches();
    assert.equal(found.length, 1);
    assert.ok(found[0].mismatches.some((m) => m.param === 'repo'));
  });
});
