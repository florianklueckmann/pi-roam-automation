// Regression for failure provenance after a move: starting B used to relabel A's still-retained lastError as B's.
// Real server/store/thing and agent readers; the worker reports A failed and holds B running at its
// public execution boundary. No sleep races a fast faux model. One server; no real provider or external network.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, type SessionId, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { owner, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { AutomationStore } from "../own.server.ts";
import { AutomationAgents } from "../own.ts";
import { PRIVATE_FAILURE } from "./isolated-privacy-worker.ts";
import { makeAutomation, settled } from "./isolated-world.ts";
import { as, editing, newSession, piOf, placeOf, pluginCopy, timing, type World } from "./world.ts";

it("does not reveal a source session's private failure when an isolated occurrence starts in the destination", async () => {
	const plugin = await pluginCopy();
	let world: World | undefined;
	try {
		const workerCode = await readFile(new URL("isolated-privacy-worker.ts", import.meta.url), "utf8");
		await writeFile(join(plugin, "worker.ts"), workerCode.replaceAll('"../', '"./'));
		const serverPath = join(plugin, "server.ts");
		let serverCode = await readFile(serverPath, "utf8");
		// Opt-in mutation changes only the throwaway copy: the pre-fix readers used the latest run's provenance.
		if (process.env.AUTOMATION_PRIVACY_MUTATION === "1") {
			assert.ok(serverCode.includes("lastErrorSession"), "the mutation must reach the fixed timing reader");
			serverCode = serverCode.replaceAll("lastErrorSession", "latestRunSession");
			const agentPath = join(plugin, "agents.ts");
			const agents = await readFile(agentPath, "utf8");
			assert.ok(agents.includes("lastErrorSession"), "the mutation must reach the fixed agent reader");
			await writeFile(agentPath, agents.replaceAll("lastErrorSession", "latestRunSession"));
		}
		await writeFile(serverPath, serverCode);
		const t = await testServer({ plugins: [plugin] }, context);
		world = { t, owner: await owner(t, context), pi: await piOf(t) };
		const w = world;
		const source = await newSession(w, "Private source A");
		const destination = await newSession(w, "Destination B");
		const schedule = await makeAutomation(w, source, "Moved failed check", "isolated");
		const marker = PRIVATE_FAILURE;
		await editing(w, schedule, async (ref, ctx) => {
			await ref.change({ task: marker }, ctx);
			await ref.runNow({}, ctx);
		});
		const failed = await settled(w, schedule);
		assert.equal(failed.status, "failed");
		assert.equal(failed.error, marker);
		await editing(w, schedule, (ref, ctx) => ref.change({ task: "Inspect the current repository status" }, ctx));
		assert.equal((await timing(w, schedule, (value) => value.runs === 1, "A's stored failure")).lastError, marker);
		const agent = <T>(
			session: SessionId,
			fn: (
				ref: Awaited<ReturnType<typeof agents>>,
				ctx: Parameters<Parameters<typeof t.host.root>[0]>[0],
			) => Promise<T>,
		) => t.host.root(async (ctx) => fn(await agents(ctx), ctx), context, { principal: { kind: "worker", session } });
		async function agents(ctx: Parameters<Parameters<typeof t.host.root>[0]>[0]) {
			return ctx.get(AutomationAgents, {});
		}
		const sourceList = await agent(source, (ref, ctx) => ref.list({}, ctx));
		assert.equal(sourceList.schedules[0]!.lastError, marker, "A may read its own failure");
		await as(w, w.owner, async (ctx) => {
			const to = withTicks(await ctx.get(Workspace, { workspace: placeOf(destination) }), "move")!;
			await to.moveThing({ thing: schedule.automation, from: schedule.place }, ctx);
		});
		const moved = { ...schedule, place: placeOf(destination) };
		await editing(w, moved, async (ref) => {
			assert.equal(ref.latestRun.value, null);
			assert.equal(ref.timing.value.lastError, "", "before B starts, A's failure is hidden");
		});
		const before = await agent(destination, (ref, ctx) => ref.list({}, ctx));
		assert.equal(before.schedules[0]!.lastError, null);
		assert.doesNotMatch(JSON.stringify(before), new RegExp(marker));

		const trigger = await agent(destination, (ref, ctx) => ref.run({ schedule: schedule.automation }, ctx));
		assert.doesNotMatch(JSON.stringify(trigger), new RegExp(marker), "run's immediate schedule response is private");
		await editing(w, moved, (ref, ctx) =>
			until(
				ref.latestRun,
				(run) => run?.status === "running" && run.conversation === "privacy-test-held-worker",
				within("B's worker accepted the still-pending occurrence", ctx),
			),
		);
		const stored = await t.host.root(
			async (ctx) => (await ctx.get(AutomationStore, {})).ofThings({ automations: [schedule.automation] }, ctx),
			context,
		);
		assert.equal(
			stored[0]!.latestRunSession,
			destination,
			"the real isolated-start transaction changed the latest run owner",
		);
		assert.equal(
			stored[0]!.lastError,
			marker,
			"the old error still exists, so this tests provenance rather than deletion",
		);
		assert.equal(stored[0]!.lastErrorSession, source);
		const during = {
			timing: await timing(w, moved, () => true, "B's pending timing"),
			list: await agent(destination, (ref, ctx) => ref.list({}, ctx)),
			changed: await agent(destination, (ref, ctx) =>
				ref.change({ schedule: schedule.automation, prompt: "Check current status" }, ctx),
			),
			runAgain: await agent(destination, (ref, ctx) => ref.run({ schedule: schedule.automation }, ctx)),
		};
		assert.doesNotMatch(
			JSON.stringify(during),
			new RegExp(marker),
			"pending B must not expose A's private failure through timing or agent responses",
		);
		assert.deepEqual(
			[
				during.timing.lastError,
				during.list.schedules[0]!.lastError,
				during.changed.lastError,
				during.runAgain.lastError,
			],
			["", null, null, null],
		);
		assert.equal(during.list.schedules[0]!.latestRun?.status, "running");
		await editing(w, moved, async (ref) =>
			assert.equal(ref.latestRun.value?.status, "running", "B remained pending throughout the assertions"),
		);
		await as(w, w.owner, async (ctx) => {
			const place = withTicks(await ctx.get(Workspace, { workspace: moved.place }), "move")!;
			await place.removeThing({ thing: moved.automation }, ctx);
		});
	} finally {
		if (world) {
			await world.t.close(context);
			assert.deepEqual(world.t.errors, []);
		}
		await rm(plugin, { recursive: true, force: true });
	}
});
