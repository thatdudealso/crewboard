import path from 'node:path';
import process from 'node:process';
import { BoardStore } from './store.js';
import { assignTicket, createTicket, editTicket, moveTicket, postMessage } from './lifecycle.js';
import { importTasksAxi } from './importer.js';
import { findBoardRoot, normalizeBoardRoot, summarize } from './utils.js';
import {
  addBoardToWorkspace,
  approveWorkspaceProject,
  arrangeWorkspaceProject,
  createWorkspaceProject,
  discoverProjects,
  initializeWorkspace,
  listWorkspace,
  renameWorkspaceProject,
  updateWorkspaceProject,
} from './workspace.js';
import { assembleGithubAttention } from './github-attention.js';
import { startWebServer } from './web.js';

export const usage = `crewboard - a git-native coordination board for agent fleets

Usage:
  crewboard init [--name <name>] [--statuses inbox,ready,active,review,done]
  crewboard create <title> [--type story|task|subtask] [--parent <id>] [--body <text>]
                 [--status <column>] [--assignee <name>] [--label <label>] [--priority <level>] [--link <url>]
  crewboard list [--status <column>] [--assignee <name>]
  crewboard show <ticket-id>
  crewboard tree [<ticket-id>]
  crewboard move <ticket-id> <status> [--as <agent>] [--note <text>]
  crewboard assign <ticket-id> <agent> [--as <agent>]
  crewboard comment <ticket-id> <message> --as <agent> [--mention <agent>] [--reply-to <message-id>]
  crewboard edit <ticket-id> [--add-label <label>]... [--remove-label <label>]... [--priority <level>]
                 [--clear-priority] [--title <title>] [--body <text>] --as <agent>
  crewboard inbox --as <agent> [--since <cursor>]
  crewboard todo add <text> [--owner <handle>] [--due <YYYY-MM-DD>] --as <handle>
  crewboard todo list [--owner <handle>] [--all]
  crewboard todo done <todo-id> --as <handle>
  crewboard todo reopen <todo-id> --as <handle>
  crewboard todo edit <todo-id> [--text <text>] [--due <YYYY-MM-DD> | --clear-due] [--owner <handle>] --as <handle>
  crewboard todo promote <todo-id> [--type task|story|subtask] [--label <label>]... [--priority <level>] [--parent <id>] --as <handle>
  crewboard todo remove <todo-id> --as <handle>
  crewboard activity [--since <cursor>]
  crewboard agents
  crewboard import tasks-axi <backlog.md> [--as <agent>]
  crewboard web [--workspace <workspace.json>] [--port <port>]
  crewboard github attention [--all] [--workspace <workspace.json>]
  crewboard workspace init [--file <workspace.json>]
  crewboard workspace add <board-path> [--file <workspace.json>]
  crewboard workspace create <name> --path <board-path> [--organization <name>]
  crewboard workspace discover <local|claude|chatgpt> [--root <path>]
  crewboard workspace approve <project-id> [--path <board-path>]
  crewboard workspace rename <project-id> <name>
  crewboard workspace archive|restore <project-id>
  crewboard workspace organize <project-id> <organization>
  crewboard workspace arrange <project-id> <up|down>
  crewboard workspace list [--file <workspace.json>]

All commands accept --json. Board commands also accept --board <project-path>.
Ticket ids are short slugs such as premium-features-x4f2; unambiguous prefixes work for lookup.`;

function parseArguments(argv) {
  const positionals = [];
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) {
      positionals.push(value);
      continue;
    }
    const key = value.slice(2);
    if (key === 'json' || key === 'help' || key === 'all' || key === 'clear-priority' || key === 'clear-due') {
      options[key] = true;
      continue;
    }
    const optionValue = argv[index + 1];
    if (!optionValue || optionValue.startsWith('--')) throw new Error(`Option --${key} needs a value.`);
    index += 1;
    if (options[key] === undefined) options[key] = optionValue;
    else options[key] = Array.isArray(options[key]) ? [...options[key], optionValue] : [options[key], optionValue];
  }
  return { positionals, options };
}

function optionList(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function progressLabel(ticket) {
  if (!ticket.progress || ticket.progress.total === 0) return '';
  if (ticket.progress.kind === 'self' && ticket.type === 'subtask') return '';
  return ` [${ticket.progress.completed}/${ticket.progress.total}]`;
}

function humanTicket(ticket) {
  const owner = ticket.assignee ? ` · @${ticket.assignee}` : '';
  const assignedBy = ticket.assignedBy ? ` · by @${ticket.assignedBy}` : '';
  const type = ticket.type ? ` · ${ticket.type}` : '';
  return `${ticket.id}  ${ticket.status.padEnd(7)} ${ticket.title}${type}${progressLabel(ticket)}${owner}${assignedBy}`;
}

function humanActivity(event) {
  const subject = event.ticketId ?? 'board';
  if (event.action === 'message-posted') return `${event.cursor}  ${subject}  @${event.actor}: ${summarize(event.data.message.body)}`;
  if (event.action === 'ticket-moved') return `${event.cursor}  ${subject}  moved ${event.data.from} -> ${event.data.to}`;
  if (event.action === 'ticket-created') return `${event.cursor}  ${subject}  created: ${event.data.title}`;
  return `${event.cursor}  ${subject}  ${event.action}`;
}

function renderTreeNode(node, indent = '') {
  const lines = [`${indent}${node.type || 'task'}  ${humanTicket(node)}`];
  for (const child of node.nodes || []) lines.push(...renderTreeNode(child, `${indent}  `));
  return lines;
}

function render(value, { json, human }) {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${human(value)}\n`);
}

async function resolveBoard(options, cwd) {
  return options.board ? normalizeBoardRoot(options.board, cwd) : findBoardRoot(cwd);
}

function workspacePath(options, cwd) {
  return path.resolve(cwd, options.file || 'crewboard-workspace.json');
}

export async function run(argv, { cwd = process.cwd() } = {}) {
  const { positionals, options } = parseArguments(argv);
  const [command, ...arguments_] = positionals;
  if (!command || options.help || command === 'help' || command === '--help') {
    return render({ usage }, { json: Boolean(options.json), human: () => usage });
  }
  const json = Boolean(options.json);

  if (command === 'init') {
    const board = await BoardStore.initialize(cwd, { name: options.name, columns: options.statuses?.split(',') });
    return render({ board: board.config, path: board.root }, { json, human: (result) => `Initialized ${result.board.name} at ${result.path}` });
  }

  if (command === 'web') {
    const port = options.port === undefined ? undefined : Number(options.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error('Web port must be an integer from 0 to 65535.');
    const result = await startWebServer({ cwd, workspaceFile: options.workspace || 'crewboard-workspace.json', port });
    return render({ url: result.url, workspaceFile: result.workspaceFile }, { json, human: (value) => `Crewboard web is listening at ${value.url}\nWorkspace: ${value.workspaceFile}` });
  }

  if (command === 'github') {
    const [githubCommand] = arguments_;
    if (githubCommand !== 'attention') throw new Error('Usage: crewboard github attention [--all] [--workspace <workspace.json>].');
    const result = await assembleGithubAttention({
      cwd,
      workspaceFile: options.workspace || options.file || 'crewboard-workspace.json',
      all: Boolean(options.all),
    });
    return render(result, {
      json,
      human: (value) => {
        if (!value.available) return `GitHub attention unavailable: ${value.error}`;
        if (!value.items.length) return value.notice || (value.mode === 'all' ? 'No open GitHub items for the configured repositories.' : 'Nothing on GitHub needs the captain right now.');
        return value.items.map((item) => {
          const flags = [item.kind.toUpperCase(), item.draft ? 'draft' : null, item.reviewState !== 'none' ? `review:${item.reviewState}` : null, item.mergeableState !== 'unknown' ? `merge:${item.mergeableState}` : null, item.ciStatus !== 'unknown' ? `ci:${item.ciStatus}` : null, item.reasons.length ? `why:${item.reasons.join(',')}` : null].filter(Boolean).join(' · ');
          return `${item.repo}#${item.number}  ${item.title}\n  ${flags}\n  ${item.url}`;
        }).join('\n');
      },
    });
  }

  if (command === 'workspace') {
    const [workspaceCommand, firstArgument, secondArgument] = arguments_;
    const filePath = workspacePath(options, cwd);
    if (workspaceCommand === 'init') {
      const result = await initializeWorkspace(filePath);
      return render(result, { json, human: (value) => `Initialized workspace at ${value.filePath}` });
    }
    if (workspaceCommand === 'add') {
      if (!firstArgument) throw new Error('Usage: crewboard workspace add <board-path>.');
      const result = await addBoardToWorkspace(filePath, path.resolve(cwd, firstArgument));
      return render(result, { json, human: (value) => value.unchanged ? `${value.project.name} is already registered.` : `Registered ${value.project.name}.` });
    }
    if (workspaceCommand === 'create') {
      if (!firstArgument || !options.path) throw new Error('Usage: crewboard workspace create <name> --path <board-path>.');
      const result = await createWorkspaceProject(filePath, { name: firstArgument, boardPath: path.resolve(cwd, options.path), organization: options.organization });
      return render(result, { json, human: (value) => `Created project ${value.project.name}.` });
    }
    if (workspaceCommand === 'discover') {
      if (!firstArgument) throw new Error('Usage: crewboard workspace discover <local|claude|chatgpt> [--root <path>].');
      const result = await discoverProjects(filePath, { source: firstArgument, root: options.root || undefined });
      return render(result, { json, human: (value) => value.sourceFound ? `Found ${value.discovered.length} project candidate(s) awaiting approval.` : `No ${value.source} source found.` });
    }
    if (workspaceCommand === 'approve') {
      if (!firstArgument) throw new Error('Usage: crewboard workspace approve <project-id> [--path <board-path>].');
      const result = await approveWorkspaceProject(filePath, firstArgument, { boardPath: options.path || null });
      return render(result, { json, human: (value) => `Approved ${value.project.name}.` });
    }
    if (workspaceCommand === 'rename') {
      if (!firstArgument || !secondArgument) throw new Error('Usage: crewboard workspace rename <project-id> <name>.');
      const result = await renameWorkspaceProject(filePath, firstArgument, secondArgument);
      return render(result, { json, human: (value) => `Renamed project to ${value.project.name}.` });
    }
    if (workspaceCommand === 'archive' || workspaceCommand === 'restore') {
      if (!firstArgument) throw new Error(`Usage: crewboard workspace ${workspaceCommand} <project-id>.`);
      const result = await updateWorkspaceProject(filePath, firstArgument, { state: workspaceCommand === 'archive' ? 'archived' : 'active' });
      return render(result, { json, human: (value) => `${workspaceCommand === 'archive' ? 'Archived' : 'Restored'} ${value.project.name}.` });
    }
    if (workspaceCommand === 'organize') {
      if (!firstArgument || !secondArgument) throw new Error('Usage: crewboard workspace organize <project-id> <organization>.');
      const result = await updateWorkspaceProject(filePath, firstArgument, { organization: secondArgument });
      return render(result, { json, human: (value) => `Organized ${value.project.name} in ${value.project.organization}.` });
    }
    if (workspaceCommand === 'arrange') {
      if (!firstArgument || !secondArgument) throw new Error('Usage: crewboard workspace arrange <project-id> <up|down>.');
      const result = await arrangeWorkspaceProject(filePath, firstArgument, secondArgument);
      return render(result, { json, human: (value) => value.unchanged ? `${value.project.name} is already at that edge.` : `Arranged ${value.project.name}.` });
    }
    if (workspaceCommand === 'list') {
      const result = await listWorkspace(filePath);
      return render(result, { json, human: (value) => value.projects.length ? value.projects.map((project) => `${project.name}  ${project.tickets.length} ticket(s)  ${project.path}`).join('\n') : 'Workspace has no boards.' });
    }
    throw new Error('Usage: crewboard workspace <init|add|create|discover|approve|rename|archive|restore|organize|arrange|list>.');
  }

  const root = await resolveBoard(options, cwd);
  if (command === 'create') {
    const title = arguments_.join(' ');
    const result = await createTicket(root, {
      title,
      body: options.body || '',
      status: options.status,
      assignee: options.assignee,
      labels: optionList(options.label),
      priority: options.priority,
      links: optionList(options.link),
      type: options.type,
      parent: options.parent || null,
      actor: options.as || null,
    });
    return render(result, { json, human: (value) => `Created ${humanTicket(value.ticket)}` });
  }
  if (command === 'list') {
    const board = await BoardStore.open(root);
    const tickets = await board.listTickets({ status: options.status, assignee: options.assignee });
    return render({ board: { name: board.config.name, columns: board.config.columns }, tickets, cursor: (await board.activity()).cursor }, { json, human: (value) => value.tickets.length ? value.tickets.map(humanTicket).join('\n') : 'No tickets.' });
  }
  if (command === 'show') {
    const [id] = arguments_;
    if (!id) throw new Error('Usage: crewboard show <ticket-id>.');
    const board = await BoardStore.open(root);
    const ticket = await board.getTicketDetail(id);
    return render(ticket, { json, human: (value) => {
      const ancestors = value.breadcrumb?.length
        ? `Breadcrumb\n${value.breadcrumb.map((item) => `- ${item.kind}${item.id ? `  ${item.id}` : ''}  ${item.title}`).join('\n')}\n\n`
        : '';
      const children = (value.ticket.childTickets || []).length
        ? `Children\n${value.ticket.childTickets.map((child) => `- ${child.type}  ${child.id}  ${child.status.padEnd(7)} ${child.title}${child.assignee ? ` @${child.assignee}` : ''} [${child.progress.completed}/${child.progress.total}]`).join('\n')}\n\n`
        : '';
      const activity = value.activity?.length
        ? `Activity\n${value.activity.map((entry) => `- ${entry.at}  ${entry.action}${entry.actor ? ` @${entry.actor}` : ''}`).join('\n')}\n\n`
        : '';
      const comments = value.comments?.length ? `Comments\n${value.comments.map((message) => `- ${message.createdAt} @${message.author}: ${message.body}`).join('\n')}` : '';
      return `${ancestors}${humanTicket(value.ticket)}\nReporter: ${value.ticket.reporter ? `@${value.ticket.reporter}` : '—'}${value.ticket.assignedBy ? ` · assigned by @${value.ticket.assignedBy}` : ''}\nPriority: ${value.ticket.priority}\nProgress: ${value.ticket.progress.completed}/${value.ticket.progress.total} ${value.ticket.progress.kind}\nCreated: ${value.ticket.createdAt}\nUpdated: ${value.ticket.updatedAt}\n\n${value.ticket.body || '(no description)'}\n\n${children}${activity}${comments}`.trim();
    } });
  }
  if (command === 'tree') {
    const [id] = arguments_;
    const board = await BoardStore.open(root);
    const tree = await board.tree(id || null);
    return render(tree, { json, human: (value) => {
      if (value.roots) {
        const lines = value.roots.flatMap((node) => renderTreeNode(node));
        return lines.length ? lines.join('\n') : 'No tickets.';
      }
      return renderTreeNode(value).join('\n');
    } });
  }
  if (command === 'agents') {
    const board = await BoardStore.open(root);
    const result = await board.agents();
    return render(result, { json, human: (value) => value.agents.map((agent) => `${agent.name.padEnd(12)} ${agent.role.padEnd(8)} ${agent.description}`).join('\n') });
  }
  if (command === 'move') {
    const [id, status] = arguments_;
    if (!id || !status) throw new Error('Usage: crewboard move <ticket-id> <status>.');
    const result = await moveTicket(root, id, status, { actor: options.as || null, note: options.note || null });
    return render(result, { json, human: (value) => value.unchanged ? `${value.ticket.id} is already in ${value.ticket.status}.` : `Moved ${value.ticket.id} to ${value.ticket.status}.` });
  }
  if (command === 'assign') {
    const [id, assignee] = arguments_;
    if (!id || !assignee) throw new Error('Usage: crewboard assign <ticket-id> <agent>.');
    const result = await assignTicket(root, id, assignee, { actor: options.as || null });
    return render(result, { json, human: (value) => {
      const by = value.ticket.assignedBy ? ` by @${value.ticket.assignedBy}` : '';
      return `Assigned ${value.ticket.id} to @${value.ticket.assignee}${by}.`;
    } });
  }
  if (command === 'edit') {
    const [id, ...extra] = arguments_;
    const editUsage = 'Usage: crewboard edit <ticket-id> [--add-label <label>] [--remove-label <label>] [--priority <level>] [--clear-priority] [--title <title>] [--body <text>] --as <agent>.';
    if (!id || extra.length) throw new Error(editUsage);
    if (!options.as?.trim()) throw new Error('An edit author is required. Pass --as <agent-name>. ' + editUsage);
    for (const key of ['priority', 'title', 'body']) {
      if (Array.isArray(options[key])) throw new Error('Pass --' + key + ' only once.');
    }
    const result = await editTicket(root, id, {
      addLabels: optionList(options['add-label']),
      removeLabels: optionList(options['remove-label']),
      priority: options.priority,
      clearPriority: Boolean(options['clear-priority']),
      title: options.title,
      body: options.body,
      actor: options.as,
    });
    return render(result, { json, human: (value) => {
      if (value.unchanged) return 'No changes to ' + value.ticket.id + '.';
      const summary = Object.entries(value.changes).map(([field, change]) => {
        const show = (item) => Array.isArray(item) ? (item.length ? item.join(', ') : '(none)') : (item === '' ? '(empty)' : item);
        return field + ': ' + show(change.from) + ' -> ' + show(change.to);
      }).join('; ');
      return 'Edited ' + value.ticket.id + ' (' + summary + ').';
    } });
  }
  if (command === 'comment') {
    const [id, ...messageParts] = arguments_;
    if (!id || messageParts.length === 0) throw new Error('Usage: crewboard comment <ticket-id> <message> --as <agent>.');
    const result = await postMessage(root, id, { author: options.as, body: messageParts.join(' '), mentions: optionList(options.mention), replyTo: options['reply-to'] });
    return render(result, { json, human: (value) => `Posted ${value.message.id} to ${value.ticket.id} as @${value.message.author}.` });
  }
  if (command === 'todo') {
    const [todoCommand, ...rest] = arguments_;
    const todoUsage = 'Usage: crewboard todo <add|list|done|reopen|edit|promote|remove>. Run crewboard help.';
    const board = await BoardStore.open(root);
    const todoLine = (todo) => {
      const box = todo.promotedTo ? '[>]' : todo.status === 'done' ? '[x]' : '[ ]';
      const owner = todo.owner ? '  @' + todo.owner : '';
      const due = todo.due ? '  due ' + todo.due + (todo.overdue ? ' (overdue)' : '') : '';
      const promoted = todo.promotedTo ? '  promoted to ' + todo.promotedTo : '';
      return todo.id + '  ' + box + '  ' + todo.text + owner + due + promoted;
    };
    if (todoCommand === 'add') {
      const result = await board.addTodo({ text: rest.join(' '), owner: options.owner ?? null, due: options.due ?? null, actor: options.as });
      return render(result, { json, human: (value) => 'Added ' + todoLine(value.todo) });
    }
    if (todoCommand === 'list') {
      const todos = await board.listTodos({ owner: options.owner ?? null, all: Boolean(options.all) });
      return render({ todos, owner: options.owner ?? null, all: Boolean(options.all) }, { json, human: (value) => {
        const scope = (value.owner ? ' for @' + value.owner : '') + (value.all ? '' : ' (open)');
        return value.todos.length ? 'To-dos' + scope + '\n' + value.todos.map(todoLine).join('\n') : 'No to-dos' + scope + '.';
      } });
    }
    if (todoCommand === 'done' || todoCommand === 'reopen') {
      const [id, ...extra] = rest;
      if (!id || extra.length) throw new Error('Usage: crewboard todo ' + todoCommand + ' <todo-id> --as <handle>.');
      const result = await board.setTodoStatus(id, todoCommand === 'done' ? 'done' : 'open', { actor: options.as });
      return render(result, { json, human: (value) => value.unchanged
        ? value.todo.id + ' is already ' + (todoCommand === 'done' ? 'done' : 'open') + '.'
        : (todoCommand === 'done' ? 'Done ' : 'Reopened ') + todoLine(value.todo) });
    }
    if (todoCommand === 'edit') {
      const [id, ...extra] = rest;
      if (!id || extra.length) throw new Error('Usage: crewboard todo edit <todo-id> [--text <text>] [--due <YYYY-MM-DD> | --clear-due] [--owner <handle>] --as <handle>.');
      for (const key of ['text', 'due', 'owner']) {
        if (Array.isArray(options[key])) throw new Error('Pass --' + key + ' only once.');
      }
      const result = await board.editTodo(id, {
        text: options.text,
        due: options.due,
        clearDue: Boolean(options['clear-due']),
        owner: options.owner,
        actor: options.as,
      });
      return render(result, { json, human: (value) => value.unchanged ? 'No changes to ' + value.todo.id + '.' : 'Edited ' + todoLine(value.todo) });
    }
    if (todoCommand === 'promote') {
      const [id, ...extra] = rest;
      if (!id || extra.length) throw new Error('Usage: crewboard todo promote <todo-id> [--type task] [--label <label>] [--priority <level>] [--parent <id>] --as <handle>.');
      if (Array.isArray(options.priority) || Array.isArray(options.type) || Array.isArray(options.parent)) throw new Error('Pass --type, --priority, and --parent only once.');
      const result = await board.promoteTodo(id, {
        type: options.type || 'task',
        labels: optionList(options.label),
        priority: options.priority,
        parent: options.parent || null,
        actor: options.as,
      });
      return render(result, { json, human: (value) => 'Promoted ' + value.todo.id + ' to ticket ' + value.ticket.id + (value.ticket.assignee ? ' @' + value.ticket.assignee : '') + '.' });
    }
    if (todoCommand === 'remove') {
      const [id, ...extra] = rest;
      if (!id || extra.length) throw new Error('Usage: crewboard todo remove <todo-id> --as <handle>.');
      const result = await board.removeTodo(id, { actor: options.as });
      return render(result, { json, human: (value) => 'Removed ' + value.todo.id + '.' });
    }
    throw new Error(todoUsage);
  }
  if (command === 'inbox') {
    const board = await BoardStore.open(root);
    const result = await board.inbox(options.as, options.since);
    return render(result, { json, human: (value) => {
      const entries = [...value.messages, ...value.assignments].sort((left, right) => left.cursor - right.cursor);
      const head = entries.length ? `Inbox @${value.agent} through ${value.cursor}\n${entries.map(humanActivity).join('\n')}` : `Inbox @${value.agent} is clear through ${value.cursor}.`;
      const todos = value.todos || [];
      if (!todos.length) return head;
      return head + `\n\nOpen to-dos @${value.agent} (${todos.length})\n` + todos.map((todo) => `${todo.id}  [ ]  ${todo.text}${todo.due ? `  due ${todo.due}${todo.overdue ? ' (overdue)' : ''}` : ''}`).join('\n');
    } });
  }
  if (command === 'activity') {
    const board = await BoardStore.open(root);
    const result = await board.activity(options.since);
    return render(result, { json, human: (value) => value.events.length ? `Activity through ${value.cursor}\n${value.events.map(humanActivity).join('\n')}` : `No activity through ${value.cursor}.` });
  }
  if (command === 'import') {
    const [kind, sourcePath] = arguments_;
    if (kind !== 'tasks-axi' || !sourcePath) throw new Error('Usage: crewboard import tasks-axi <backlog.md>.');
    const board = await BoardStore.open(root);
    const result = await importTasksAxi(board, path.resolve(cwd, sourcePath), { actor: options.as || 'tasks-axi' });
    return render(result, { json, human: (value) => `tasks-axi sync: ${value.imported.length} imported, ${value.updated.length} updated, ${value.unchanged.length} unchanged, ${value.normalizations.length} priority normalized.` });
  }
  throw new Error(`Unknown command: ${command}. Run \`crewboard help\`.`);
}
