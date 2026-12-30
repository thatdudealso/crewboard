import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { temporaryDirectory } from '../test-support/helpers.js';

const binary = path.resolve('bin/crewboard.js');

function run(cwd, ...arguments_) {
  return spawnSync(process.execPath, [binary, ...arguments_, '--json'], { cwd, encoding: 'utf8' });
}

function command(cwd, ...arguments_) {
  const result = run(cwd, ...arguments_);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function failure(cwd, ...arguments_) {
  const result = run(cwd, ...arguments_);
  assert.equal(result.status, 1, result.stdout);
  return JSON.parse(result.stderr).error.message;
}

async function boardWithTicket() {
  const root = await temporaryDirectory();
  command(root, 'init', '--name', 'Edits');
  const ticket = command(root, 'create', 'Relabel outbound work', '--label', 'gare-partners', '--label', 'p3', '--label', 'todo', '--body', 'Original body').ticket;
  return { root, ticket };
}

test('edit adds and removes labels, sets priority, and records a ticket-edited event', async () => {
  const { root, ticket } = await boardWithTicket();
  const result = command(root, 'edit', ticket.id, '--remove-label', 'p3', '--add-label', 'outbound', '--add-label', 'recurring,bug', '--priority', 'low', '--as', 'firstmate');

  assert.equal(result.unchanged, false);
  assert.deepEqual(result.ticket.labels, ['gare-partners', 'todo', 'outbound', 'recurring', 'bug']);
  assert.equal(result.ticket.priority, 'low');
  assert.equal(result.event.action, 'ticket-edited');
  assert.equal(result.event.actor, 'firstmate');
  assert.deepEqual(result.event.data.fields, ['labels', 'priority']);
  assert.deepEqual(result.event.data.changes.priority, { from: 'medium', to: 'low' });

  const shown = command(root, 'show', ticket.id).ticket;
  assert.deepEqual(shown.labels, ['gare-partners', 'todo', 'outbound', 'recurring', 'bug']);
  assert.equal(shown.priority, 'low');
  assert.equal(shown.body, 'Original body');
  const activity = command(root, 'activity', '--since', '0');
  assert.equal(activity.events.at(-1).action, 'ticket-edited');
});

test('edit resolves an unambiguous id prefix and can change title and body', async () => {
  const { root, ticket } = await boardWithTicket();
  const prefix = ticket.id.slice(0, ticket.id.length - 4);
  const result = command(root, 'edit', prefix, '--title', 'Relabel outbound jobs', '--body', 'Updated body', '--as', 'firstmate');

  assert.equal(result.ticket.id, ticket.id);
  assert.equal(result.ticket.title, 'Relabel outbound jobs');
  assert.equal(result.ticket.body, 'Updated body');
  assert.deepEqual(result.ticket.labels, ['gare-partners', 'p3', 'todo']);
  const shown = command(root, 'show', ticket.id).ticket;
  assert.equal(shown.title, 'Relabel outbound jobs');
  assert.equal(shown.body, 'Updated body');
});

test('edit validates priority with the shared priority levels and aliases', async () => {
  const { root, ticket } = await boardWithTicket();
  assert.equal(command(root, 'edit', ticket.id, '--priority', 'p1', '--as', 'firstmate').ticket.priority, 'high');
  assert.equal(command(root, 'edit', ticket.id, '--priority', 'highest', '--as', 'firstmate').ticket.priority, 'highest');
  assert.match(failure(root, 'edit', ticket.id, '--priority', 'p9', '--as', 'firstmate'), /Unknown priority "p9"/);
  assert.equal(command(root, 'show', ticket.id).ticket.priority, 'highest');
  assert.equal(command(root, 'edit', ticket.id, '--clear-priority', '--as', 'firstmate').ticket.priority, 'medium');
  assert.match(failure(root, 'edit', ticket.id, '--priority', 'low', '--clear-priority', '--as', 'firstmate'), /either --priority or --clear-priority/);
});

test('edit requires --as and at least one change, and skips events when nothing changes', async () => {
  const { root, ticket } = await boardWithTicket();
  assert.match(failure(root, 'edit', ticket.id, '--priority', 'low'), /Pass --as <agent-name>/);
  assert.match(failure(root, 'edit', ticket.id, '--as', 'firstmate'), /Nothing to edit/);
  assert.match(failure(root, 'edit', ticket.id, '--title', '   ', '--as', 'firstmate'), /title is required/);
  assert.match(failure(root, 'edit', 'missing-ticket', '--priority', 'low', '--as', 'firstmate'), /Ticket not found/);

  const before = command(root, 'activity', '--since', '0').events.length;
  const same = command(root, 'edit', ticket.id, '--remove-label', 'not-there', '--add-label', 'todo', '--priority', 'medium', '--as', 'firstmate');
  assert.equal(same.unchanged, true);
  assert.equal(same.event, null);
  assert.equal(command(root, 'activity', '--since', '0').events.length, before);
  const persisted = await fs.readFile(path.join(root, '.crewboard', 'tickets', ticket.id + '.md'), 'utf8');
  assert.match(persisted, /labels: \["gare-partners","p3","todo"\]/);
});

test('help lists the edit command', async () => {
  const root = await temporaryDirectory();
  assert.match(command(root, 'help').usage, /crewboard edit <ticket-id> \[--add-label <label>\]/);
});
