/**
 * aico-hook for Pi: the guard, file leases and session start, as for Claude Code and Codex (contracts/hook-payloads.schema.json).
 *
 * Pi has no command hooks, so this sends the Claude-style payload to `aico-hook pi` (next to this file, else on PATH):
 *   session_start           -> SessionStart (PI_SESSION_ID for shells; its lines go into the next system prompt once)
 *   tool_call bash, mcp__*  -> PreToolUse  (a guard deny blocks the call with its reason)
 *   tool_call edit, write   -> PreToolUse  (auto-lease; a foreign-lease WARNING is added to the tool result;
 *                                           blocks only under a live acceptance or deploy)
 *   tool_result bash        -> PostToolUse (one line on a shell write that overlaps another agent)
 * The guard fails closed: when aico-hook does not start, exits non-zero, is killed (timeout) or prints something
 * unreadable, a bash or connector call is refused. An edit goes ahead and its result says it went unchecked.
 * The coordination inbox is `aico-hook inbox turn pi` (the handshake requests and acks in Tether's coordination
 * store), checked at turn start, after tool results and every 15 s while idle. An FYI alone waits for a turn.
 */

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const TIMEOUT_MS = 10_000;
const TURN_INBOX_THROTTLE_MS = 15_000;
const IDLE_INBOX_DEDUP_MS = 1_500;
const CONNECTOR = /^mcp__.*(?:github|git).*/;

type Answer = { deny?: string; context?: string; fault?: string };

function binary(): string {
	try {
		const here = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "aico-hook");
		if (existsSync(here)) return here;
	} catch {}
	return "aico-hook";
}

function run(argv: string[], payload: Record<string, unknown>, cmd = binary()): Promise<Answer> {
	return new Promise((resolve) => {
		const out: Buffer[] = [];
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(cmd, argv, { stdio: ["pipe", "pipe", "ignore"] });
		} catch {
			return resolve({ fault: "aico-hook did not start" });
		}
		const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
		child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
		child.stdin?.on("error", () => {});
		child.on("error", () => {
			clearTimeout(timer);
			resolve({ fault: "aico-hook did not start" });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (signal) return resolve({ fault: `aico-hook was killed by ${signal}` });
			if (code !== 0) return resolve({ fault: `aico-hook exited ${code}` });
			const text = Buffer.concat(out).toString("utf8").trim();
			if (!text) return resolve({});
			try {
				const spec = JSON.parse(text).hookSpecificOutput;
				if (spec?.permissionDecision === "deny") return resolve({ deny: String(spec.permissionDecisionReason || "Blocked by aico-hook.") });
				return resolve({ context: spec?.additionalContext });
			} catch {
				return resolve({ fault: "aico-hook printed something unreadable" });
			}
		});
		child.stdin?.end(JSON.stringify(payload));
	});
}

const unchecked = (fault: string) => `${fault}: this call was not checked by the guard or the lease hook. Tell the owner.`;
const refused = (fault: string) => `aico-hook could not check this call (${fault}); execution refused. Tell the owner.`;

export default function (pi: ExtensionAPI) {
	let notice: string | undefined;
	let inboxTimer: NodeJS.Timeout | undefined;
	let inboxBusy = false;
	let lastTurnInboxAt = 0;
	let lastIdleInboxAt = 0;
	let generation = 0;
	const pending = new Map<string, string[]>();

	const base = (ctx: ExtensionContext) => ({ session_id: ctx.sessionManager.getSessionId(), cwd: ctx.sessionManager.getCwd() });
	const later = (id: string, text: string | undefined) => {
		if (text) pending.set(id, [...(pending.get(id) ?? []), text]);
	};

	const checkInbox = async (ctx: ExtensionContext, gen: number) => {
		const now = Date.now();
		if (inboxBusy || !ctx.isIdle() || gen !== generation || now - lastIdleInboxAt < IDLE_INBOX_DEDUP_MS) return;
		inboxBusy = true;
		lastIdleInboxAt = now;
		try {
			const { context } = await run(["inbox", "turn", "pi"], { ...base(ctx), hook_event_name: "PiIdle" });
			if (context && gen === generation) pi.sendUserMessage(context, { deliverAs: "followUp" });
		} catch {
			// A coordination check never interrupts the current turn.
		} finally {
			inboxBusy = false;
		}
	};

	pi.on("session_start", async (event, ctx) => {
		if (inboxTimer) clearInterval(inboxTimer);
		generation += 1;
		lastTurnInboxAt = 0;
		lastIdleInboxAt = 0;
		process.env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const answer = await run(["pi"], { ...base(ctx), hook_event_name: "SessionStart", source: event.reason === "new" ? "clear" : event.reason });
		notice = answer.context ?? (answer.fault ? `${answer.fault}: session start (leases, startup brief) did not run.` : undefined);
		const gen = generation;
		inboxTimer = setInterval(() => void checkInbox(ctx, gen), 15_000);
		inboxTimer.unref();
		void checkInbox(ctx, gen);
	});
	pi.on("agent_end", async (_event, ctx) => checkInbox(ctx, generation));
	pi.on("agent_settled", async (_event, ctx) => checkInbox(ctx, generation));
	pi.on("session_shutdown", () => {
		if (inboxTimer) clearInterval(inboxTimer);
		inboxTimer = undefined;
	});
	pi.on("before_agent_start", async (event, ctx) => {
		const { context } = await run(["inbox", "turn", "pi"], { ...base(ctx), hook_event_name: "UserPromptSubmit" });
		if (!notice && !context) return;
		const line = notice;
		notice = undefined;
		return {
			...(line && { systemPrompt: `${event.systemPrompt}\n\n${line}` }),
			...(context && { message: { customType: "aico-inbox", content: context, display: false } }),
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		const input = (event.input ?? {}) as Record<string, unknown>;
		let payload: Record<string, unknown>;
		const guarded = event.toolName === "bash" || CONNECTOR.test(event.toolName);
		if (guarded) {
			payload = { tool_name: event.toolName === "bash" ? "Bash" : event.toolName, tool_input: event.input };
		} else if (event.toolName === "edit" || event.toolName === "write") {
			payload = { tool_name: "Edit", tool_input: { file_path: input.path } };
		} else return undefined;
		const answer = await run(["pi"], { ...base(ctx), hook_event_name: "PreToolUse", tool_use_id: event.toolCallId, ...payload });
		if (answer.deny) return { block: true, reason: answer.deny };
		if (answer.fault && guarded) return { block: true, reason: refused(answer.fault) };
		later(event.toolCallId, answer.context ?? (answer.fault && unchecked(answer.fault)));
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		const now = Date.now();
		const checkTurnInbox = now - lastTurnInboxAt >= TURN_INBOX_THROTTLE_MS;
		if (checkTurnInbox) lastTurnInboxAt = now;
		const bashPromise =
			event.toolName === "bash"
				? run(["pi"], {
						...base(ctx),
						hook_event_name: "PostToolUse",
						tool_name: "Bash",
						tool_use_id: event.toolCallId,
						tool_input: event.input,
						tool_response: event.content,
					})
				: null;
		const inboxPromise = checkTurnInbox ? run(["inbox", "turn", "pi"], { ...base(ctx), hook_event_name: "PostToolUse" }) : null;
		const [bashAnswer, inboxAnswer] = await Promise.all([bashPromise, inboxPromise]);
		if (bashAnswer) later(event.toolCallId, bashAnswer.context);
		if (inboxAnswer) later(event.toolCallId, inboxAnswer.context);
		const lines = pending.get(event.toolCallId);
		pending.delete(event.toolCallId);
		if (lines?.length) return { content: [...event.content, ...lines.map((text) => ({ type: "text" as const, text }))] };
	});
}
