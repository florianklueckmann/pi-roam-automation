// Exercise the server's persisted manual occurrence, not only the worker's dedupe journal. The schedule remains
// paused and in the future: only recovery of pending-executions can finish it after a complete server restart.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { owner, TEST_MODEL_PROVIDER, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { makeAutomation, settled } from "./isolated-world.ts";
import {
	as,
	editing,
	newSession,
	piOf,
	placeOf,
	pluginCopy,
	runsIn,
	sessionsAnswer,
	timing,
	type World,
} from "./world.ts";

it("recovers a paused manual occurrence after server restart and hides its old result after a move", async () => {
	const plugin = await pluginCopy();
	let world: World | undefined;
	try {
		let server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
		world = { t: server, owner: await owner(server, context), pi: await piOf(server) };
		await sessionsAnswer(world, ["PRIVATE_SOURCE_RESULT"]);
		const source = await newSession(world, "Source");
		const destination = await newSession(world, "Destination");
		const schedule = await makeAutomation(world, source, "Recover manual", "isolated");
		const started = await editing(world, schedule, async (ref, ctx) => {
			await ref.pause({}, ctx);
			await ref.runNow({}, ctx);
			const run = (await until(
				ref.latestRun,
				(run) => run?.status === "running" && run.conversation !== "",
				within("worker accepted the durable occurrence", ctx),
			))!;
			await ref.runNow({}, ctx); // A second manual trigger while pending must not overlap it.
			return run;
		});
		const dataDir = server.dataDir;
		await server.stop(context);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], dataDir }, context);
		world = { t: server, owner: await owner(server, context), pi: await piOf(server) };
		const result = await settled(world, schedule);
		assert.equal(result.runKey, started.runKey);
		assert.equal(result.conversation, started.conversation);
		assert.equal(result.status, "succeeded");
		assert.equal(result.result, "PRIVATE_SOURCE_RESULT");
		const when = await timing(world, schedule, (timing) => timing.runs === 1, "exactly one manual run recorded");
		assert.equal(when.paused, true);
		assert.ok(when.nextAt > Date.now());
		await as(world, world.owner, async (ctx) => {
			const feed = await ctx.get(AgentConversation, {
				session: source,
				conversation: result.conversation as ConversationKey,
			});
			const view = (await until(
				withTicks(feed, "read")!.view,
				(view) =>
					(view as ConversationView | null)?.entries.some((entry) => entry.kind === "pi.assistant") === true,
				within("the retained isolated transcript", ctx),
			)) as ConversationView;
			assert.equal(runsIn(view.entries).length, 1, "recovery did not admit another copy of the input");
			const to = withTicks(await ctx.get(Workspace, { workspace: placeOf(destination) }), "move")!;
			await to.moveThing({ thing: schedule.automation, from: schedule.place }, ctx);
		});
		const moved = { ...schedule, place: placeOf(destination) };
		await editing(world, moved, async (ref) => {
			assert.equal(ref.latestRun.value, null, "the destination must not read the previous session's report");
			assert.equal(ref.timing.value.lastError, "");
		});
		await editing(world, moved, (ref, ctx) => ref.runNow({}, ctx));
		const next = await settled(world, moved, result.runKey);
		assert.equal(next.status, "succeeded");
		assert.notEqual(next.runKey, result.runKey);
		assert.ok(next.conversation, "conversation keys are scoped to their session, so may coincide across a move");
		assert.deepEqual(server.errors, []);
	} finally {
		if (world) await world.t.close(context);
		await rm(plugin, { recursive: true, force: true });
	}
});
