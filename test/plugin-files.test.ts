import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('..', import.meta.url);
const read = (rel: string) => JSON.parse(fs.readFileSync(new URL(rel, root), 'utf8'));

const EVENTS = ['SessionStart', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'StopFailure'];

test('plugin files parse and agree', () => {
  const plugin = read('plugin/.claude-plugin/plugin.json');
  const hooks = read('plugin/hooks/hooks.json');
  const marketplace = read('.claude-plugin/marketplace.json');

  assert.ok(hooks.hooks);
  const entry = marketplace.plugins.find((p: any) => p.name === plugin.name);
  assert.ok(entry, 'marketplace lists the plugin');
  assert.equal(entry.name, plugin.name);
  assert.equal(entry.description, plugin.description);
  const source = new URL(`${entry.source}/`, root);
  assert.ok(fs.existsSync(new URL('.claude-plugin/plugin.json', source)));
});

test('every hook is async, short and points at the logger', () => {
  const hooks = read('plugin/hooks/hooks.json').hooks;
  for (const event of EVENTS) {
    const handlers = hooks[event];
    assert.ok(Array.isArray(handlers) && handlers.length === 1, `${event} has one handler group`);
    const [handler] = handlers[0].hooks;
    assert.equal(handler.type, 'command');
    assert.equal(handler.async, true, `${event} async`);
    assert.ok(handler.timeout <= 5, `${event} timeout`);
    assert.match(handler.command, /hooks\/log-step\.mjs/);
    assert.ok(fs.existsSync(new URL('plugin/hooks/log-step.mjs', root)));
  }
});

test('handover skill names the target path and every section', () => {
  const skill = fs.readFileSync(new URL('plugin/skills/handover/SKILL.md', root), 'utf8');
  assert.match(skill, /^---\nname: handover\n/);
  assert.ok(skill.includes('${CLAUDE_SESSION_ID}'));
  assert.ok(skill.includes('handovers/'));
  for (const heading of ['Goal', 'Plan', 'Done', 'Next', 'Key files', 'Open questions']) {
    assert.match(skill, new RegExp(`^## ${heading}$`, 'm'));
  }
});
