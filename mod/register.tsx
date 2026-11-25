/**
 * The Gigabuddy mod — Gigabuddy driving this Claude Code session from its live
 * record (page:ihuoK970I4i8, decision:FWFiBJHe8lPw).
 *
 * The plugin's own MCP server (`agent`) already holds the live connection to
 * Gigabuddy, and this module does one thing: a loop collects what the person
 * sent from the session view (bounded waits, re-armed from a timer, so nothing
 * polls a server). A message is submitted as the person's own words
 * (`$.prompt.submit` with `asUser`, a turn of its own once the session is
 * idle); a Stop ends the running turn.
 *
 * The wait runs over the agent's private socket (`$.http.fetch`), which
 * `session_commands_socket` names, and only there. Never over `$.mcp.call`: an
 * MCP call in flight is moved to a background task whenever a message reaches
 * the session, and its result then reaches the MODEL as a task notification —
 * on an idle session a turn of its own, which moves the next wait to the
 * background in turn, so the model wakes itself every 25s. The MCP fallback
 * this loop once had did exactly that on 2026-10-19: an IPv4 outage failed two
 * socket waits in a row, every open session settled on MCP for good and kept
 * waking itself. So a failed wait only backs off and asks the agent again
 * where to wait (it may have restarted). A session the socket cannot serve is
 * not driven from Gigabuddy, which costs far less than a model that wakes
 * itself.
 *
 * It does NOT decide tool prompts in a session a person runs. A mod can only replace Claude Code's own
 * permission dialog with a prompt of its own, which loses the dialog's choices
 * (don't ask again, this session, the suggested rules, auto mode) — Daniel,
 * 2026-10-09: not until a mod's prompt is at least as good. Answering the real
 * dialog from Gigabuddy is the channel relay's job (libs/agent channel.ts),
 * for a session launched with the channel: `claude
 * --dangerously-load-development-channels plugin:gigabuddy@gigabuddy`. The
 * server-side tools for a mod-driven approval (`permission_check` and
 * friends) stay for when that prompt is built.
 *
 * The one exception is a session Gigabuddy STARTED for its sponsor (a
 * background session, libs/agent sessionSpawn.ts): nobody is at its terminal,
 * so there is no dialog to lose and a prompt there would wait forever. The
 * agent says so with the socket (`decidesPrompts`), and for those sessions an
 * ask that is headed for a person goes to the sponsor as a consent request
 * (`permission_check`: their inbox, phone and the session's view), and the mod
 * waits for the answer (`permission_wait`, bounded and re-armed). Headed for a
 * person means: at `tool.check` in a mode with no decider of its own (manual,
 * acceptEdits), and at `tool.judge` when auto mode's classifier gave no
 * verdict. What auto mode decides itself never reaches the sponsor.
 *
 * A hook's budget counts its own time only, never a `$` call in flight, so the
 * waits cost nothing. Nothing here runs under `-p` (no one to ask).
 */
import type { EngineInterface, Register } from 'claude-code';

/** The server's key in this plugin's .mcp.json. */
const SERVER_KEY = 'agent';
/** One bounded wait on the agent; the socket caps it there too. */
const WAIT_MS = 25_000;
/** Between two inbound waits — a breath, not a poll: the wait itself blocks until something arrives. */
const REARM_MS = 50;
/** After a failed wait, before asking the agent again where to wait; doubled per failure in a row, up to RETRY_MAX_MS. */
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** A JSON object from text; `{}` when it is not one. */
function parseJson(text: string | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Where the inbound loop waits: the agent's private socket. And whether this session's tool prompts are Gigabuddy's to answer. */
type Inbound = { socketPath: string; token: string; decidesPrompts: boolean };

/**
 * What the module keeps: the server, where it waits, failures in a row, the
 * running turn for Stop, and whether tool prompts go to the sponsor (null
 * until the agent has said).
 */
type Link = {
  server: string | null;
  inbound: Inbound | null;
  failures: number;
  turnId: string | null;
  decidesPrompts: boolean | null;
  /** The session's mode settles asks itself (auto, dontAsk): the sponsor is asked only at `tool.judge`. */
  modeDecides: boolean;
};

/**
 * Ask the agent where to wait. 'none': nothing to collect (the launcher's
 * stand-in, with no agent running). Throws when the agent can't say right now
 * (restarting, a socket it could not open, an agent without the verb).
 */
async function locate($: EngineInterface, server: string): Promise<Inbound | 'none'> {
  const result = await $.mcp.call(server, 'session_commands_socket');
  const text = result.content.find((c) => c.type === 'text')?.text;
  if (result.isError) throw new Error(`no socket from the agent: ${text ?? 'no reason given'}`);
  const { socketPath, token, decidesPrompts } = parseJson(text);
  return typeof socketPath === 'string' && typeof token === 'string'
    ? { socketPath, token, decidesPrompts: decidesPrompts === true }
    : 'none';
}

/** One JSON answer from one of the agent's tools; `{}` when it failed or said nothing. */
async function ask(
  $: EngineInterface,
  server: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await $.mcp.call(server, tool, args);
  return result.isError ? {} : parseJson(result.content.find((c) => c.type === 'text')?.text);
}

/** One bounded wait: everything held, the next command, or nothing after WAIT_MS. */
async function wait($: EngineInterface, inbound: Inbound): Promise<unknown> {
  const res = await $.http.fetch(`http://agent/commands?wait=${WAIT_MS}`, {
    socketPath: inbound.socketPath,
    headers: { authorization: `Bearer ${inbound.token}` },
  });
  if (!res.ok) throw new Error(`the agent answered ${res.status}`);
  return parseJson(res.text)['commands'];
}

/** One wait, then whatever came in, then the next wait. Re-armed from a timer: work that outlives a dispatch. */
async function collect($: EngineInterface, link: Link): Promise<void> {
  if (!link.server) return;
  let commands: unknown;
  try {
    if (!link.inbound) {
      const found = await locate($, link.server);
      if (found === 'none') {
        $.ui.log('gigabuddy: no agent running, so nothing to collect from Gigabuddy', { to: 'debug' });
        return;
      }
      link.inbound = found;
      link.decidesPrompts = found.decidesPrompts;
    }
    commands = await wait($, link.inbound);
    link.failures = 0;
  } catch (err) {
    const delay = Math.min(RETRY_MS * 2 ** link.failures, RETRY_MAX_MS);
    link.failures += 1;
    link.inbound = null;
    $.ui.log(`gigabuddy: session commands wait failed (${String(err)}); again in ${delay}ms`, { to: 'debug' });
    $.clock.after(delay, () => void collect($, link));
    return;
  }
  for (const command of Array.isArray(commands) ? commands : []) {
    try {
      await handle($, link, command as Record<string, unknown>);
    } catch (err) {
      $.ui.log(`gigabuddy: a command from Gigabuddy failed: ${String(err)}`, { to: 'debug' });
    }
  }
  $.clock.after(REARM_MS, () => void collect($, link));
}

async function handle($: EngineInterface, link: Link, command: Record<string, unknown>): Promise<void> {
  if (command['kind'] === 'message' && typeof command['text'] === 'string' && command['text']) {
    // The person's own words, read bare; queued for a turn of its own once the session is idle.
    await $.prompt.submit({ text: command['text'], asUser: true });
    return;
  }
  if (command['kind'] === 'abort') {
    if (!link.turnId) return;
    try {
      await $.turn.abort({ turnId: link.turnId });
      $.ui.toast('Stopped from Gigabuddy');
    } catch (err) {
      $.ui.log(`gigabuddy: stop failed: ${String(err)}`, { to: 'debug' });
    }
  }
}

/** Whether this session's asks are the sponsor's to answer. A first ask can come before the inbound loop has heard. */
async function sponsorAnswers($: EngineInterface, link: Link, server: string): Promise<boolean> {
  if (link.decidesPrompts === null) {
    const found = await locate($, server);
    link.decidesPrompts = found !== 'none' && found.decidesPrompts;
  }
  return link.decidesPrompts;
}

/**
 * Put one ask to the sponsor and wait for the answer. Null: the sponsor is not
 * answering this one (no relay, withdrawn, or the mode decides it), and the
 * verdict the caller holds stands.
 */
async function askSponsor(
  $: EngineInterface,
  link: Link,
  server: string,
  e: { tool: string; input: unknown; tool_use_id?: string },
  stage: 'check' | 'judge',
): Promise<{ decision: 'allow' | 'deny'; reason: string } | null> {
  const began = await ask($, server, 'permission_check', {
    tool_name: e.tool,
    tool_input: e.input,
    tool_use_id: e.tool_use_id,
    stage,
  });
  if (began['modeDecides'] === true) link.modeDecides = true;
  if (began['status'] === 'allow') {
    return { decision: 'allow', reason: 'Approved in Gigabuddy (a standing approval)' };
  }
  if (began['status'] !== 'pending' || typeof began['requestId'] !== 'string') return null;
  for (;;) {
    const { behavior } = await ask($, server, 'permission_wait', {
      request_id: began['requestId'],
      timeout_ms: WAIT_MS,
    });
    if (behavior === 'allow') return { decision: 'allow', reason: 'Approved by your sponsor from Gigabuddy' };
    if (behavior === 'deny') return { decision: 'deny', reason: 'Denied by your sponsor from Gigabuddy' };
    // Withdrawn, or the agent could not say.
    if (behavior !== 'pending') return null;
  }
}

export const register: Register = (on) => {
  /** The server's name as `$.mcp.call` takes it (null until connected), where to wait, failures in a row, and the running turn. */
  const link: Link = {
    server: null,
    inbound: null,
    failures: 0,
    turnId: null,
    decidesPrompts: null,
    modeDecides: false,
  };

  // ── Inbound: what the person sent from the session view ─────────────────────

  on('session.start', async ($, e, next) => {
    if (!e.isInteractive) return next(e);
    const connected = await $.mcp.connect(SERVER_KEY);
    if (connected.isConnected) {
      link.server = connected.server;
      $.clock.after(REARM_MS, () => void collect($, link));
    } else {
      $.ui.log(`gigabuddy: not driving this session from Gigabuddy (${connected.message})`, { to: 'debug' });
    }
    return next(e);
  });

  on('turn.start', ($, e, next) => {
    link.turnId = e.turnId;
    return next(e);
  });

  on('turn.complete', ($, e, next) => {
    link.turnId = null;
    return next(e);
  });

  // ── Approvals, only in a session Gigabuddy started: the sponsor answers ─────

  // Claude Code's rules said ask. In a mode with a decider of its own that
  // decider is next (see tool.judge); in any other, a person is, and here that
  // person is the sponsor.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e);
    const server = link.server;
    if (verdict.decision !== 'ask' || !e.tool_use_id || !server || link.modeDecides) return verdict;
    if (!(await sponsorAnswers($, link, server))) return verdict;
    return (await askSponsor($, link, server, e, 'check')) ?? verdict;
  }).catch(($, e, next) => next(e));

  // Auto mode's classifier gave no verdict, so the ask is headed for a person.
  on('tool.judge', async ($, e, next) => {
    const verdict = await next(e);
    const server = link.server;
    if (verdict.decision !== 'ask' || !server) return verdict;
    if (!(await sponsorAnswers($, link, server))) return verdict;
    return (await askSponsor($, link, server, e, 'judge')) ?? verdict;
  }).catch(($, e, next) => next(e));
};
