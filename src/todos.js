import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from './atomic.js';
import { now, pathExists } from './utils.js';

export const TODO_STATUSES = ['open', 'done'];

export function todoFilePath(boardDirectory) {
  return path.join(boardDirectory, 'todos.json');
}

export async function readTodos(boardDirectory) {
  const filePath = todoFilePath(boardDirectory);
  if (!(await pathExists(filePath))) return [];
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    throw new Error('Could not read ' + filePath + ': ' + error.message);
  }
  if (!parsed || !Array.isArray(parsed.todos)) throw new Error('Invalid to-do file: ' + filePath);
  return parsed.todos;
}

export async function writeTodos(boardDirectory, todos) {
  await atomicWriteFile(todoFilePath(boardDirectory), JSON.stringify({ schemaVersion: 1, todos }, null, 2) + '\n');
}

export function generateTodoId(text, existingIds) {
  const slug = String(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '') || 'todo';
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const id = 'todo-' + slug + '-' + crypto.randomBytes(2).toString('hex');
    if (!existingIds.has(id)) return id;
  }
  throw new Error('Unable to allocate a unique to-do id.');
}

export function resolveTodoQuery(query, todos) {
  const needle = String(query || '').trim();
  if (!needle) throw new Error('A to-do id is required.');
  const exact = todos.find((todo) => todo.id === needle);
  if (exact) return exact;
  const matches = todos.filter((todo) => todo.id.startsWith(needle) || todo.id.endsWith('-' + needle));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error('Ambiguous to-do id: ' + needle);
  throw new Error('To-do not found: ' + needle);
}

export function normalizeDueDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error('Invalid due date "' + value + '". Use YYYY-MM-DD.');
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error('Invalid due date "' + value + '". Use a real calendar date in YYYY-MM-DD.');
  }
  return raw;
}

export function localToday(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

export function decorateTodo(todo, today = localToday()) {
  const open = todo.status === 'open' && !todo.promotedTo;
  return { ...todo, overdue: Boolean(open && todo.due && todo.due < today) };
}

export function sortTodos(todos) {
  return [...todos].sort((left, right) => {
    if (left.due && right.due && left.due !== right.due) return left.due < right.due ? -1 : 1;
    if (left.due && !right.due) return -1;
    if (!left.due && right.due) return 1;
    return String(left.createdAt).localeCompare(String(right.createdAt)) || left.id.localeCompare(right.id);
  });
}

export function normalizeHandle(value) {
  if (value === undefined || value === null) return null;
  const handle = String(value).trim().replace(/^@/, '');
  return handle || null;
}

export function todoLink(todoId) {
  return 'crewboard-todo:' + todoId;
}
