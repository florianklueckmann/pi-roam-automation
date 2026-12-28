// Dispatch one occurrence as the plugin: main mode sends to the session's current main conversation; isolated mode
// delegates to the store's durable occurrence driver, which keeps the target and waits for child-stop acknowledgement.
// A stable request id names each slot. Archived sessions skip a fresh dispatch; a thing outside a session has nobody
// to wake. The store records the outcome and advances the next slot (main: accepted input; isolated: stopped execution).

import {
	type Ctx,
	type EpochMs,
	isChordError,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	sessionOf,
	ThingPlace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type ServerRuntime, Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { SAID_MAX, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { AutomationId } from "./contract.ts";
import type { AutomationRow } from "./own.server.ts";
import { automationPlugin } from "./plugin.ts";
import { everyText, ONCE } from "./slots.ts";

/** Which run: a slot's (`due`: the slot's time) or one asked now (`at`: when it was asked). */
export type RunKind = { readonly kind: "slot"; readonly due: EpochMs } | { readonly kind: "now"; readonly at: EpochMs };

/** How a run went: sent, not sent (`error`: why), or its thing is no more. */
export type RunOutcome =
	| { readonly kind: "sent"; readonly session?: SessionId }
	| { readonly kind: "failed"; readonly error: string; readonly session?: SessionId }
	| { readonly kind: "gone" };

/** What a run needs of its store: the server's runtime (to act as the server) and where it writes how it went. */
export type RunDeps = {
	readonly runtime: ServerRuntime;
	readonly isolated?: (
		input: { session: SessionId; name: string; text: string; runKey: string },
		ctx: Ctx<PiRoamPrincipal>,
	) => Promise<void>;
	readonly ran: (
		automation: AutomationId,
		kind: RunKind,
		outcome: RunOutcome,
		ctx: Ctx<PiRoamPrincipal>,
	) => Promise<void>;
};

/** Why a run in an archived session failed. */
export const ARCHIVED = "the session is archived";

/** Why a run outside a session failed. */
const NO_SESSION = "it is in no session, so there is no agent to wake: move it into one";

const GONE: RunOutcome = { kind: "gone" };

/** Runs automation `row` once (`kind`) and writes how it went; never throws (a failure is the run's). */
export async function runAutomation(row: AutomationRow, kind: RunKind, deps: RunDeps, ctx: Ctx<PiRoamPrincipal>) {
	let outcome: RunOutcome;
	try {
		outcome = await deliver(row, kind, deps, ctx);
	} catch (error) {
		outcome = { kind: "failed", error: messageOf(error) };
	}
	try {
		await deps.ran(row.automation, kind, outcome, ctx);
	} catch (error) {
		// A stop or a reload meanwhile: the run is sent again at the next start, under the same request id.
		if (ctx.abortSignal?.aborted !== true) reportError(`automation: ${row.automation}'s run`, error, ctx);
	}
}

/** Sends `row`'s task to the session its thing lives in, as the server. */
function deliver(row: AutomationRow, kind: RunKind, deps: RunDeps, ctx: Ctx<PiRoamPrincipal>) {
	return deps.runtime.host.root(async (root): Promise<RunOutcome> => {
		const name = await (await root.get(Things, {})).nameOf({ thing: row.automation }, root);
		if (name === null) return GONE;
		const place = await placeOf(row.automation, root);
		// Its thing is there, and in no place that is live.
		if (place === undefined) return { kind: "failed", error: ARCHIVED };
		if ((await root.get(WorkspaceKindOf, { workspace: place })).kind.value !== SessionWorkspace.name)
			return { kind: "failed", error: NO_SESSION };
		const session = sessionOf(place);
		try {
			if (row.execution === "isolated") {
				if (deps.isolated === undefined) throw new Error("Isolated execution is unavailable.");
				await deps.isolated(
					{
						session: sessionOf(place),
						name,
						text: taskText(row, name).slice(0, SAID_MAX),
						runKey: runKey(row, kind),
					},
					root,
				);
				return { kind: "sent", session };
			}
			await (await root.get(SessionControl, { session: sessionOf(place) })).send(
				{
					text: taskText(row, name).slice(0, SAID_MAX),
					author: { kind: "plugin", plugin: automationPlugin.name, name: `Schedule: ${name}` },
					requestId: runKey(row, kind),
					whenBusy: "followUp",
				},
				root,
			);
			return { kind: "sent", session };
		} catch (error) {
			return { kind: "failed", error: messageOf(error), session };
		}
	}, ctx);
}

/** The live place thing `automation` lives in; none while it is archived. */
async function placeOf(automation: AutomationId, root: Ctx<PiRoamPrincipal>): Promise<WorkspaceId | undefined> {
	try {
		return (await root.get(ThingPlace, { thing: automation })).workspace.value;
	} catch (error) {
		if (isChordError(error, "forbidden")) return undefined;
		throw error;
	}
}

/** What a run of `row`, named `name`, asks the agent (English: prompts are never translated). */
export function taskText(row: AutomationRow, name: string): string {
	const previous = row.lastAt === 0 ? "none" : new Date(row.lastAt).toISOString();
	const kind = row.every === ONCE ? "one-off task" : `every ${everyText(row.every)}; run ${row.runs + 1}`;
	return (
		`Scheduled task "${name}" (schedule ${row.automation}, ${kind}, previous run ${previous}). Do the task ` +
		"below now; your final answer is this run's report. If there is nothing worth reporting, answer with exactly " +
		(row.execution === "isolated"
			? "NO_REPLY. This is a fresh isolated conversation: its result is saved on the automation. Do not send a completion message to main or another agent; no automatic Discord delivery is configured.\n\n"
			: "NO_REPLY (in a Discord channel's session nothing is posted).\n\n") +
		row.task
	);
}

/** `error`'s words, at most 500 characters. */
function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

/** Stable id shared by server persistence and worker admission. */
export function runKey(row: Pick<AutomationRow, "origin">, kind: RunKind): string {
	return `automation:${row.origin}:${kind.kind === "slot" ? kind.due : `now-${kind.at}`}`;
}
