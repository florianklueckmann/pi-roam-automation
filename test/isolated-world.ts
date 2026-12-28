// Public-contract helpers for isolated execution tests. Keep the existing process-worker tests' world unchanged.

import {
	BACKGROUND_CONTEXT as context,
	epochOf,
	idOf,
	type SessionId,
	sleep,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { type TestHarness, within } from "@earendil-works/pi-roam/v1/testing";
import { AutomationKind, type ExecutionMode, type LatestRun } from "../contract.ts";
import { EXECUTION_TIMEOUT_MS, IsolatedExecution } from "../execution.ts";
import { as, editing, type Listed, named, placeOf, type World } from "./world.ts";

/** A future schedule: only a manual run can fire during these tests. Omission exercises the legacy make input. */
export async function makeAutomation(world: World, session: SessionId, name: string, execution?: ExecutionMode) {
	await as(world, world.owner, async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: placeOf(session) }), "make")!;
		await place.makeThing(
			{
				kind: AutomationKind.name,
				name,
				input: { task: "Inspect the current repository status", every: 1440, ...(execution ? { execution } : {}) },
			},
			ctx,
		);
	});
	return named(world, name);
}

/** Wait for settlement, then let the test assert success or failure rather than timing out on the wrong outcome. */
export async function settled(world: World, at: Listed, previous?: string): Promise<LatestRun> {
	return editing(
		world,
		at,
		async (ref, ctx) =>
			(await until(
				ref.latestRun,
				(run) => run !== null && run.runKey !== previous && run.status !== "running",
				within("the isolated run's terminal result", ctx),
			))!,
	);
}

/** A session's actual main identity, not an assumption that main is always Durable's root. */
export function mainOf(world: World, session: SessionId) {
	return as(world, world.owner, async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: placeOf(session), kind: AgentKind.name, from: "" });
		const { rows } = await until(list.list, (value) => value.rows.length > 0, within("the session agent", ctx));
		const agent = await ctx.get(AgentKind.contract, {
			workspace: placeOf(session),
			thing: idOf(AgentKind, rows[0]!)!,
		});
		return until(agent.main, (main) => main !== null, within("the main identity", ctx));
	});
}

/** Read committed history from the library harness (it deliberately does not serve the page conversation remote). */
export async function transcript(worker: TestHarness) {
	const root = await (await worker.harness(context)).durable.root(context);
	const page = await root.entries({ order: "ascending" }, 100, undefined, context);
	if (page.next !== undefined) throw new Error("test transcript exceeded its single page");
	return page.items;
}

/** The worker boundary, under the same server principal as dispatch. The fixture has no process-runner route. */
export function occurrence() {
	return {
		runKey: uuidv7(),
		text: "Inspect the current repository status",
		name: "Context check",
		startedAt: epochOf(Date.now()),
		deadline: epochOf(Date.now() + EXECUTION_TIMEOUT_MS),
	};
}

export function execute(worker: TestHarness, input: ReturnType<typeof occurrence>): Promise<LatestRun> {
	return worker.host.root(
		async (ctx) => {
			const ref = await ctx.get(IsolatedExecution, { session: worker.session });
			for (;;) {
				const { run, stopped } = await ref.step({ input }, ctx);
				if (run.status !== "running" && stopped) return run;
				await sleep(20, ctx);
			}
		},
		within("the worker execution settles", context),
		{ principal: { kind: "server" } },
	);
}
