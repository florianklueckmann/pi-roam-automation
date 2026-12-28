// Faults are injected only into copies loaded by testServer: the server's real pending store is tested against a
// worker boundary withholding stop acknowledgement, and the real Durable task against a failing archival RPC.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context, epochOf, until, uuidv7 } from "@earendil-works/pi-roam/v1";
import { owner, TEST_MODEL_PROVIDER, testHarness, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { IsolatedExecution } from "../execution.ts";
import { ExecutionDoc } from "../execution-task.ts";
import { makeAutomation } from "./isolated-world.ts";
import { editing, newSession, piOf, pluginCopy, sessionsAnswer, timing, type World } from "./world.ts";

it("retains the expired run's gate through uncertain cancellation and server restart until stop is acknowledged", async () => {
	const plugin = await pluginCopy();
	const dir = await mkdtemp(join(tmpdir(), "automation-stop-ack-"));
	const journal = join(dir, "journal.json");
	const ack = join(dir, "ack");
	await writeFile(journal, JSON.stringify({ keys: [] as string[], cancellations: 0 }));
	const contract = join(plugin, "execution.ts");
	await writeFile(contract, (await readFile(contract, "utf8")).replace("60 * 60_000", "2_000"));
	await writeFile(
		join(plugin, "worker.ts"),
		`
import { readFile, writeFile, access } from "node:fs/promises";
import { defineFacet, allow, constant, deny, epochOf } from "@earendil-works/pi-roam/v1";
import { IsolatedExecution } from "./execution.ts";
export default defineFacet((host) => host.serve(IsolatedExecution, () => ({
 step: async ({ input, cancel }) => {
  const path = ${JSON.stringify(journal)};
  const data = JSON.parse(await readFile(path, "utf8"));
  if (!data.keys.includes(input.runKey)) data.keys.push(input.runKey);
  if (cancel) data.cancellations++;
  await writeFile(path, JSON.stringify(data));
  // The first cancellation reply is lost. Subsequent terminal reports still cannot prove child-stop.
  if (cancel && data.cancellations === 1) throw new Error("lost cancellation acknowledgement");
  const stopped = cancel === true && await access(${JSON.stringify(ack)}).then(() => true, () => false);
  return { run: { runKey: input.runKey, conversation: "test-child-" + input.runKey, status: cancel ? "failed" : "running", startedAt: input.startedAt, finishedAt: epochOf(cancel ? Date.now() : 0), result: "", error: cancel ? "deadline reached" : "" }, stopped };
 }
}), { admit: (_p, principal) => constant(principal.kind === "server" ? allow({}) : deny("server only")) }));
`,
	);
	let world: World | undefined;
	const seen = async () => JSON.parse(await readFile(journal, "utf8")) as { keys: string[]; cancellations: number };
	try {
		let server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
		world = { t: server, owner: await owner(server, context), pi: await piOf(server) };
		await sessionsAnswer(world, ["unused"]);
		const session = await newSession(world, "Delayed cancellation");
		const schedule = await makeAutomation(world, session, "Stop acknowledgement", "isolated");
		await editing(world, schedule, async (ref, ctx) => {
			await ref.pause({}, ctx);
			await ref.runNow({}, ctx);
			await until(ref.latestRun, (run) => run?.status === "failed", within("deadline report despite lost RPC", ctx));
			assert.equal(ref.timing.value.runs, 0, "an unacknowledged stop has not released the occurrence");
			await ref.runNow({}, ctx);
		});
		assert.equal((await seen()).keys.length, 1);
		const dataDir = server.dataDir;
		await server.stop(context);
		server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], dataDir }, context);
		world = { t: server, owner: await owner(server, context), pi: await piOf(server) };
		await editing(world, schedule, (ref, ctx) => ref.runNow({}, ctx));
		await delay(1500);
		assert.equal((await seen()).keys.length, 1, "restart and manual trigger must reuse the pending occurrence");
		await writeFile(ack, "stopped");
		await timing(world, schedule, (when) => when.runs === 1, "stop acknowledged and gate released");
		await editing(world, schedule, (ref, ctx) => ref.runNow({}, ctx));
		for (let i = 0; i < 100 && (await seen()).keys.length !== 2; i++) await delay(50);
		assert.equal((await seen()).keys.length, 2, "only acknowledged child-stop permits the next occurrence");
		assert.deepEqual(server.errors, []);
	} finally {
		if (world) await world.t.close(context);
		await rm(plugin, { recursive: true, force: true });
		await rm(dir, { recursive: true, force: true });
	}
});

it("keeps a successful settlement when archival permanently fails, and ends optional cleanup after its grace", async () => {
	const plugin = await pluginCopy();
	const taskPath = join(plugin, "execution-task.ts");
	const source = await readFile(taskPath, "utf8");
	const target = "archive.archiveAgent({ conversation: conversationKey(doc.conversation!), archived: true }, ctx)";
	assert.ok(source.includes(target), "the test replaces only the optional public archival RPC");
	await writeFile(taskPath, source.replace(target, 'Promise.reject(new Error("injected archival failure"))'));
	const contract = join(plugin, "execution.ts");
	await writeFile(
		contract,
		(await readFile(contract, "utf8")).replace("ARCHIVE_GRACE_MS = 30_000", "ARCHIVE_GRACE_MS = 200"),
	);
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	const worker = await testHarness(server, { plugins: [plugin], settings: "agent thing" }, context);
	try {
		worker.respond([fauxAssistantMessage("Persisted successful answer")]);
		const input = {
			runKey: uuidv7(),
			name: "Archive fault",
			text: "Complete once",
			startedAt: epochOf(Date.now()),
			deadline: epochOf(Date.now() + 60_000),
		};
		const progress = await worker.host.root(
			async (ctx) => {
				const execution = await ctx.get(IsolatedExecution, { session: worker.session });
				for (;;) {
					const progress = await execution.step({ input }, ctx);
					if (progress.stopped) return progress;
					await delay(20);
				}
			},
			within("successful execution stops", context),
			{ principal: { kind: "server" } },
		);
		assert.equal(progress.run.status, "succeeded");
		assert.equal(progress.run.result, "Persisted successful answer");
		const durable = (await worker.harness(context)).durable;
		const doc = (await durable.snapshot(ExecutionDoc, input.runKey, context))!;
		await durable.waitForTask(doc.task!, within("bounded optional cleanup", context));
		const final = (await durable.snapshot(ExecutionDoc, input.runKey, context))!;
		assert.deepEqual(final.result, progress.run);
		assert.match(final.archiveError, /injected archival failure/);
		assert.equal(final.stopped, true);
		assert.equal((await durable.inspect(context)).tasks.length, 0, "no retry loop survives the archive grace");
		assert.deepEqual(worker.errors, []);
	} finally {
		await worker.close(context);
		await server.close(context);
		await rm(plugin, { recursive: true, force: true });
	}
});
