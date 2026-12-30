import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Config, Role } from '../src/config.ts';
import { agentFile, isGenerated, isNative, renderRouting, spliceRouting, START, END } from '../src/roles.ts';

const WRAP = (n: string) => `You forward one task to another model and return its answer. Do no work of your own.

1. Run, with the task you were given in place of TASK, exactly as given:
   \`\`\`
   relay exec ${n} <<'RELAY_TASK'
   TASK
   RELAY_TASK
   \`\`\`
2. Return the command's output unchanged. If it exits non-zero, say so and include its error output. Never answer the task yourself.`;

const small: Role = { name: 'small-review', purpose: 'Review small diffs', provider: 'claude', model: 'sonnet', effort: 'medium', tools: ['Read', 'Grep'] };
const scout: Role = { name: 'scout', purpose: 'Scout repos', provider: 'agy', model: 'gemini-low' };

// Minimal parse of a TOML basic or multi-line literal string value for `key`.
function tomlString(text: string, key: string): string {
  const m = text.match(new RegExp(`^${key} = (?:'''\\n?([\\s\\S]*?)'''|"((?:[^"\\\\]|\\\\.)*)")$`, 'm'));
  assert.ok(m, `no ${key}`);
  if (m[1] !== undefined) return m[1].replace(/\n$/, '');
  return m[2].replace(/\\(u[0-9a-f]{4}|.)/g, (_, c) => (c.length > 1 ? String.fromCharCode(parseInt(c.slice(1), 16)) : ({ n: '\n', r: '\r', t: '\t' } as Record<string, string>)[c] ?? c));
}

test('claude native', () => {
  assert.deepEqual(agentFile(small, 'claude'), {
    name: 'small-review.md',
    text: `---\nname: small-review\ndescription: Review small diffs\nmodel: sonnet\neffort: medium\ntools: Read, Grep\n---\n<!-- relay:generated -->\n\nReview small diffs\n`,
  });
  const bare = agentFile({ ...small, effort: undefined, tools: undefined, readOnly: true }, 'claude').text;
  assert.ok(!bare.includes('effort:') && !bare.includes('tools:'));
  assert.ok(bare.endsWith('Review small diffs\n\nDo not edit files.\n'));
});

test('claude wrapper', () => {
  assert.equal(agentFile(scout, 'claude').text,
    `---\nname: scout\ndescription: Scout repos (runs on agy gemini-low)\nmodel: haiku\ntools: Bash\n---\n<!-- relay:generated -->\n\n${WRAP('scout')}\n`);
});

test('codex native round trips tricky strings', () => {
  const r: Role = { name: 'x', purpose: `say "hi" \\ it's '''q'''\nline2`, provider: 'codex', model: 'gpt', effort: 'high' };
  const { name, text } = agentFile(r, 'codex');
  assert.equal(name, 'x.toml');
  assert.equal(text.split('\n')[0], '# relay:generated');
  assert.match(text, /^model = "gpt"$/m);
  assert.match(text, /^model_reasoning_effort = "high"$/m);
  assert.equal(tomlString(text, 'developer_instructions'), r.purpose);
  assert.equal(tomlString(text, 'description'), r.purpose);
  const ctl: Role = { ...r, purpose: 'a\rb\tc\u007fd\nq' };
  const t2 = agentFile(ctl, 'codex').text;
  assert.equal(tomlString(t2, 'developer_instructions'), ctl.purpose);
  assert.equal(tomlString(t2, 'description'), ctl.purpose);
  const plain = agentFile({ ...r, purpose: 'plain' }, 'codex').text;
  assert.match(plain, /developer_instructions = '''/);
});

test('codex wrapper', () => {
  const t = agentFile(scout, 'codex').text;
  assert.ok(!/^model/m.test(t));
  assert.equal(tomlString(t, 'description'), 'Scout repos (runs on agy gemini-low)');
  assert.equal(tomlString(t, 'developer_instructions').trim(), WRAP('scout'));
});

test('agy wrapper', () => {
  assert.equal(agentFile(small, 'agy').text,
    `---\nname: small-review\ndescription: Review small diffs (runs on claude sonnet)\ntools: [run_command]\nmodel: flash\nsubagent: true\nmainAgent: false\ncommandExecutionPolicy: "auto"\n---\n<!-- relay:generated -->\n\n${WRAP('small-review')}\n`);
  assert.equal(agentFile(small, 'agy').name, 'small-review.md');
});

test('isNative', () => {
  assert.ok(isNative({ ...small, provider: 'codex' }, 'codex'));
  assert.ok(isNative(small, 'claude'));
  assert.ok(!isNative(scout, 'agy'));
  assert.ok(!isNative(small, 'codex'));
  assert.ok(!isNative(scout, 'claude'));
});

test('isGenerated', () => {
  assert.ok(isGenerated(agentFile(small, 'claude').text));
  assert.ok(isGenerated(agentFile(small, 'codex').text));
  assert.ok(!isGenerated('---\nname: hand\n---\nmine\n'));
});

test('claude yaml description is quoted only when needed', () => {
  const d = (purpose: string) => agentFile({ ...small, purpose }, 'claude').text.split('\n')[2];
  assert.equal(d('Review a: b #c'), `description: ${JSON.stringify('Review a: b #c')}`);
  assert.equal(d('- dash'), 'description: "- dash"');
  assert.equal(d('plain text'), 'description: plain text');
});

test('a hand-written file quoting the marker is not generated', () => {
  assert.ok(!isGenerated('---\nname: hand\n---\nmine\n<!-- relay:generated -->\n'));
  assert.ok(!isGenerated('# note\n# relay:generated\n'));
});

const lead: Role = { name: 'lead', purpose: 'planning', provider: 'claude', model: 'opus', effort: 'medium', account: 'claude/default', fallback: ['claude/devtech', 'agy/default'], orchestrator: true };

test('renderRouting', () => {
  assert.equal(renderRouting({ accounts: [], warnPercent: 90, shareProjects: false }), undefined);
  const cfg: Config = { accounts: [], warnPercent: 90, shareProjects: false, roles: [lead, small, { ...scout, readOnly: true }], routingNotes: ['Prefer scouts.'] };
  assert.equal(renderRouting(cfg), [
    START,
    '## Routing (generated by relay; edit with `relay role`)',
    'Orchestrator: lead (claude opus, effort medium) on claude/default; fallback claude/devtech, agy/default. These rules apply to whichever agent is acting as orchestrator, including after a takeover; any other agent ignores this section.',
    'Each role below is a subagent of that name. If your tool has no such subagent, run `relay exec <role>` with the task on stdin.',
    '- lead (orchestrator): planning',
    '- small-review (claude sonnet, effort medium): Review small diffs',
    '- scout (agy gemini-low, read-only): Scout repos',
    '- Prefer scouts.',
    'Project context: at the start of a session in a project folder, run `relay context` and read its output; save durable project facts to the memory folder it names.',
    END,
  ].join('\n'));
  const none = renderRouting({ accounts: [], warnPercent: 90, shareProjects: false, roles: [small] })!;
  assert.match(none, /^Orchestrator: none set\.$/m);
  assert.ok(!none.includes('(orchestrator)'));
  const bareLead = renderRouting({ accounts: [], warnPercent: 90, shareProjects: false, roles: [{ ...lead, effort: undefined, account: undefined, fallback: [] }] })!;
  assert.match(bareLead, /^Orchestrator: lead \(claude opus\)\. These rules/m);
});

test('spliceRouting', () => {
  const block = `${START}\nx\n${END}`;
  const out = spliceRouting('# Top\nbody\n', block);
  assert.equal(out, `# Top\nbody\n\n${block}\n`);
  assert.equal(spliceRouting(out, block), out);
  const newer = `${START}\ny\n${END}`;
  assert.equal(spliceRouting(`pre\n${block}\npost\n`, newer), `pre\n${newer}\npost\n`);
  assert.equal(spliceRouting(out, undefined), '# Top\nbody\n');
  assert.equal(spliceRouting('# Top\nbody\n', undefined), '# Top\nbody\n');
  assert.throws(() => spliceRouting(`a\n${START}\n`, block), /unbalanced relay routing markers/);
  assert.throws(() => spliceRouting(`a\n${END}\n`, undefined), /unbalanced relay routing markers/);
});
