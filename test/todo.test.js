import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { BoardStore } from '../src/store.js';
import { startWebServer } from '../src/web.js';
import { localToday, normalizeDueDate, sortTodos } from '../src/todos.js';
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

function shiftDays(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return localToday(date);
}

test('due dates must be real YYYY-MM-DD dates and sorting puts dated items first', () => {
  assert.equal(normalizeDueDate('2027-01-05'), '2027-01-05');
  assert.equal(normalizeDueDate(''), null);
  assert.throws(() => normalizeDueDate('2026-02-30'), /real calendar date/);
  assert.throws(() => normalizeDueDate('Jan 5'), /YYYY-MM-DD/);
  const sorted = sortTodos([
    { id: 'c', due: null, createdAt: '2026-01-01' },
    { id: 'b', due: '2026-03-02', createdAt: '2026-01-03' },
    { id: 'a', due: '2026-03-01', createdAt: '2026-01-04' },
    { id: 'd', due: null, createdAt: '2025-12-01' },
  ]);
  assert.deepEqual(sorted.map((todo) => todo.id), ['a', 'b', 'd', 'c']);
});

test('the store keeps to-dos with owner, due date, author, and activity events', async () => {
  const root = await temporaryDirectory();
  await BoardStore.initialize(root);
  const board = await BoardStore.open(root);
  const { todo, event } = await board.addTodo({ text: 'Draft the brief', due: shiftDays(3), actor: 'scout' });
  assert.match(todo.id, /^todo-draft-the-brief-[a-f0-9]{4}$/);
  assert.equal(todo.owner, 'scout');
  assert.equal(todo.createdBy, 'scout');
  assert.equal(todo.status, 'open');
  assert.equal(event.action, 'todo-added');
  const stored = JSON.parse(await fs.readFile(path.join(root, '.crewboard', 'todos.json'), 'utf8'));
  assert.equal(stored.todos.length, 1);

  await board.addTodo({ text: 'Late item', owner: '@firstmate', due: shiftDays(-1), actor: 'scout' });
  const open = await board.listTodos();
  assert.deepEqual(open.map((item) => item.text), ['Late item', 'Draft the brief']);
  assert.equal(open[0].overdue, true);
  assert.equal(open[1].overdue, false);
  assert.deepEqual((await board.listTodos({ owner: 'firstmate' })).map((item) => item.text), ['Late item']);

  const done = await board.setTodoStatus(todo.id.slice(-4), 'done', { actor: 'scout' });
  assert.equal(done.todo.status, 'done');
  assert.equal(done.todo.doneBy, 'scout');
  assert.deepEqual((await board.listTodos()).map((item) => item.text), ['Late item']);
  assert.equal((await board.listTodos({ all: true })).length, 2);
  await board.setTodoStatus(todo.id, 'open', { actor: 'scout' });

  const edited = await board.editTodo(todo.id, { text: 'Draft the brief v2', clearDue: true, owner: 'worker', actor: 'scout' });
  assert.equal(edited.todo.text, 'Draft the brief v2');
  assert.equal(edited.todo.due, null);
  assert.equal(edited.todo.owner, 'worker');
  await assert.rejects(board.editTodo(todo.id, { due: '2027-01-01', clearDue: true, actor: 'scout' }), /either --due or --clear-due/);
  await assert.rejects(board.addTodo({ text: 'No author' }), /--as/);

  const inbox = await board.inbox('worker');
  assert.deepEqual(inbox.todos.map((item) => item.text), ['Draft the brief v2']);

  await board.removeTodo(todo.id, { actor: 'scout' });
  assert.equal((await board.listTodos({ all: true })).length, 1);
  const actions = (await board.activity(0)).events.map((item) => item.action);
  assert.deepEqual(actions, ['todo-added', 'todo-added', 'todo-done', 'todo-reopened', 'todo-edited', 'todo-removed']);
});

test('promoting a to-do creates a linked task and marks the to-do promoted', async () => {
  const root = await temporaryDirectory();
  await BoardStore.initialize(root);
  const board = await BoardStore.open(root);
  const { todo } = await board.addTodo({ text: 'Renew the domain', owner: 'worker', actor: 'firstmate' });
  const promoted = await board.promoteTodo(todo.id, { labels: ['ops'], priority: 'high', actor: 'firstmate' });
  assert.equal(promoted.ticket.title, 'Renew the domain');
  assert.equal(promoted.ticket.type, 'task');
  assert.equal(promoted.ticket.assignee, 'worker');
  assert.equal(promoted.ticket.priority, 'high');
  assert.deepEqual(promoted.ticket.labels, ['ops']);
  assert.deepEqual(promoted.ticket.links, ['crewboard-todo:' + todo.id]);
  assert.equal(promoted.todo.promotedTo, promoted.ticket.id);
  assert.equal((await board.listTodos()).length, 0);
  assert.equal((await board.listTodos({ all: true }))[0].promotedTo, promoted.ticket.id);
  const reopened = await BoardStore.open(root);
  assert.equal((await reopened.getTicket(promoted.ticket.id)).links[0], 'crewboard-todo:' + todo.id);
  await assert.rejects(board.promoteTodo(todo.id, { actor: 'firstmate' }), /already promoted/);
  assert.equal((await board.listTickets()).length, 1);
});

test('the CLI runs the to-do workflow', async () => {
  const root = await temporaryDirectory();
  command(root, 'init');
  const first = command(root, 'todo', 'add', 'Call', 'the', 'printer', '--owner', 'worker', '--due', shiftDays(-2), '--as', 'firstmate').todo;
  command(root, 'todo', 'add', 'Order paper', '--as', 'scout');
  const listed = command(root, 'todo', 'list');
  assert.deepEqual(listed.todos.map((todo) => todo.text), ['Call the printer', 'Order paper']);
  assert.equal(listed.todos[0].overdue, true);
  assert.equal(command(root, 'todo', 'list', '--owner', 'scout').todos.length, 1);
  assert.match(failure(root, 'todo', 'add', 'Bad date', '--due', '12/30/2026', '--as', 'scout'), /YYYY-MM-DD/);
  assert.match(failure(root, 'todo', 'done', first.id), /--as/);

  command(root, 'todo', 'done', first.id, '--as', 'worker');
  assert.equal(command(root, 'todo', 'list').todos.length, 1);
  assert.equal(command(root, 'todo', 'list', '--all').todos.length, 2);
  command(root, 'todo', 'reopen', first.id, '--as', 'worker');
  command(root, 'todo', 'edit', first.id, '--text', 'Call the printer shop', '--clear-due', '--as', 'worker');
  const promoted = command(root, 'todo', 'promote', first.id, '--label', 'ops', '--as', 'firstmate');
  assert.equal(promoted.ticket.title, 'Call the printer shop');
  assert.equal(promoted.ticket.assignee, 'worker');
  assert.match(failure(root, 'todo', 'promote', first.id, '--as', 'firstmate'), /already promoted/);
  const inbox = command(root, 'inbox', '--as', 'scout');
  assert.deepEqual(inbox.todos.map((todo) => todo.text), ['Order paper']);
  command(root, 'todo', 'remove', first.id, '--as', 'firstmate');
  assert.equal(command(root, 'todo', 'list', '--all').todos.length, 1);
  assert.match(command(root, 'help').usage, /crewboard todo promote <todo-id>/);
});

test('the web API lists, toggles, and promotes to-dos', async () => {
  const root = await temporaryDirectory();
  const workspaceFile = path.join(root, 'fleet-workspace.json');
  const { server, url, csrfToken } = await startWebServer({ cwd: root, workspaceFile, port: 0 });
  const call = async (route, method = 'GET', body) => {
    const response = await fetch(url + route, {
      method,
      headers: { 'content-type': 'application/json', 'x-crewboard-csrf': csrfToken },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, payload: await response.json() };
  };
  try {
    const created = await call('/api/projects', 'POST', { name: 'Todos', boardPath: path.join(root, 'todos-board') });
    const projectId = created.payload.project.id;
    const added = await call('/api/projects/' + projectId + '/todos', 'POST', { text: 'Check the web panel', owner: 'worker', due: shiftDays(-1) });
    assert.equal(added.status, 201);
    const todoId = added.payload.todo.id;
    await call('/api/projects/' + projectId + '/todos', 'POST', { text: 'Second item', owner: 'scout' });

    const snapshot = await call('/api/board');
    assert.equal(snapshot.payload.projects[0].todos.length, 2);

    const mine = await call('/api/projects/' + projectId + '/todos?owner=worker');
    assert.deepEqual(mine.payload.todos.map((todo) => todo.text), ['Check the web panel']);
    assert.equal(mine.payload.todos[0].overdue, true);

    const noCsrf = await fetch(url + '/api/projects/' + projectId + '/todos', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x' }) });
    assert.equal(noCsrf.status, 403);

    const toggled = await call('/api/projects/' + projectId + '/todos/' + todoId, 'PATCH', { status: 'done' });
    assert.equal(toggled.payload.todo.status, 'done');
    assert.equal((await call('/api/projects/' + projectId + '/todos')).payload.todos.length, 1);
    await call('/api/projects/' + projectId + '/todos/' + todoId, 'PATCH', { status: 'open' });

    const promoted = await call('/api/projects/' + projectId + '/todos/' + todoId + '/promote', 'POST', { type: 'task' });
    assert.equal(promoted.status, 201);
    assert.equal(promoted.payload.ticket.assignee, 'worker');
    assert.equal(promoted.payload.todo.promotedTo, promoted.payload.ticket.id);
    const again = await call('/api/projects/' + projectId + '/todos/' + todoId + '/promote', 'POST', {});
    assert.equal(again.status, 400);

    const removed = await call('/api/projects/' + projectId + '/todos/' + todoId, 'DELETE', {});
    assert.equal(removed.payload.todo.id, todoId);
    const page = await (await fetch(url + '/')).text();
    assert.match(page, /data-view="todos"/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('a promoted to-do cannot be marked done or reopened, in the store, CLI, and web API', async () => {
  const root = await temporaryDirectory();
  command(root, 'init');
  const todo = command(root, 'todo', 'add', 'Promoted item', '--owner', 'worker', '--as', 'firstmate').todo;
  const promoted = command(root, 'todo', 'promote', todo.id, '--as', 'firstmate');
  assert.match(failure(root, 'todo', 'done', todo.id, '--as', 'worker'), /promoted to ticket .* can no longer be marked done or reopened/);
  assert.match(failure(root, 'todo', 'reopen', todo.id, '--as', 'worker'), /promoted to ticket .* can no longer be marked done or reopened/);
  const board = await BoardStore.open(root);
  await assert.rejects(board.setTodoStatus(todo.id, 'done', { actor: 'worker' }), /promoted to ticket/);
  const stored = (await board.listTodos({ all: true })).find((item) => item.id === todo.id);
  assert.equal(stored.status, 'open');
  assert.equal(stored.promotedTo, promoted.ticket.id);

  const workspaceFile = path.join(root, 'fleet-workspace.json');
  const { server, url, csrfToken } = await startWebServer({ cwd: root, workspaceFile, port: 0 });
  try {
    const created = await fetch(url + '/api/projects', { method: 'POST', headers: { 'content-type': 'application/json', 'x-crewboard-csrf': csrfToken }, body: JSON.stringify({ name: 'Promoted', boardPath: root }) });
    const projectId = (await created.json()).project.id;
    const patched = await fetch(url + '/api/projects/' + projectId + '/todos/' + todo.id, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-crewboard-csrf': csrfToken }, body: JSON.stringify({ status: 'done' }) });
    assert.equal(patched.status, 400);
    assert.match((await patched.json()).error.message, /promoted to ticket/);
    const script = await (await fetch(url + '/assets/app.js')).text();
    assert.match(script, /todo-ticket-link/);
    assert.doesNotMatch(script, /promoted\s*\?\s*'<label class="todo-check"/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('a failed promote rolls back the ticket, the to-do, and the ticket-created activity event', async () => {
  const root = await temporaryDirectory();
  await BoardStore.initialize(root);
  const board = await BoardStore.open(root);
  const { todo } = await board.addTodo({ text: 'Rollback me', owner: 'worker', actor: 'firstmate' });
  const before = (await board.activity(0)).events.map((event) => event.id);

  const originalAppend = board.appendEvent.bind(board);
  board.appendEvent = async (action, options) => {
    if (action === 'todo-promoted') throw new Error('simulated to-do save failure');
    return originalAppend(action, options);
  };
  await assert.rejects(board.promoteTodo(todo.id, { actor: 'firstmate' }), /simulated to-do save failure/);
  board.appendEvent = originalAppend;

  const reopened = await BoardStore.open(root);
  assert.equal((await reopened.listTickets()).length, 0);
  assert.equal((await fs.readdir(path.join(root, '.crewboard', 'tickets'))).length, 0);
  const stored = (await reopened.listTodos({ all: true })).find((item) => item.id === todo.id);
  assert.equal(stored.promotedTo, null);
  const events = (await reopened.activity(0)).events;
  assert.equal(events.some((event) => event.action === 'ticket-created'), false);
  assert.equal(events.some((event) => event.action === 'todo-promoted'), false);
  const compensation = events.at(-1);
  assert.equal(compensation.action, 'ticket-deleted');
  assert.equal(compensation.data.reason, 'todo-promote-rolled-back');
  assert.equal(compensation.data.revertedEventIds.length, 1);
  assert.equal(before.includes(compensation.data.revertedEventIds[0]), false);

  const retried = await reopened.promoteTodo(todo.id, { actor: 'firstmate' });
  assert.equal(retried.todo.promotedTo, retried.ticket.id);
  assert.equal((await reopened.listTickets()).length, 1);
});
