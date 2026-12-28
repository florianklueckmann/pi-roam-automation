// A real plugin worker and Durable store, reopened through the public test harness. Direct server-principal calls
// target the in-process worker (the test server's runner otherwise starts a separate process, without h.respond).
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, afterEach, before, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context, epochOf, type Static, uuidv7 } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import type { LatestRun } from "../contract.ts";
import { type ExecutionInput, IsolatedExecution } from "../execution.ts";
import { ExecutionDoc } from "../execution-task.ts";
import { pluginCopy } from "./world.ts";

let plugin: string;
let server: TestServer;
let worker: TestHarness | undefined;
before(async () => {
	plugin = await pluginCopy();
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
});
afterEach(async () => {
	if (worker) {
		await worker.close(context);
		assert.deepEqual(worker.errors, []);
		worker = undefined;
	}
});
after(async () => {
	if (server) {
		await server.close(context);
		assert.deepEqual(server.errors, []);
	}
	if (plugin) await rm(plugin, { recursive: true, force: true });
});
async function fresh() {
	worker = await testHarness(server, { plugins: [plugin], settings: "agent thing" }, context);
	return worker;
}
function input(deadline = Date.now() + 60_000): Static<typeof ExecutionInput> {
	return {
		runKey: `lifecycle:${uuidv7()}`,
		name: "Lifecycle",
		text: "Complete this isolated run once.",
		startedAt: epochOf(Date.now()),
		deadline: epochOf(deadline),
	};
}
async function step(h: TestHarness, input: Static<typeof ExecutionInput>, cancel = false) {
	return (
		await h.host.root(
			async (ctx) =>
				(
					await ctx.get(IsolatedExecution, { session: h.session })
				).step({ input, ...(cancel ? { cancel } : {}) }, ctx),
			context,
			{ principal: { kind: "server" } },
		)
	).run;
}
async function ended(h: TestHarness, input: Static<typeof ExecutionInput>): Promise<LatestRun> {
	for (let tries = 0; tries < 600; tries++) {
		const run = await step(h, input);
		if (run.status !== "running") return run;
		await delay(50);
	}
	throw new Error("The durable execution did not settle in 30 seconds");
}
async function archived(h: TestHarness, input: Static<typeof ExecutionInput>) {
	const durable = (await h.harness(context)).durable;
	const doc = (await durable.snapshot(ExecutionDoc, input.runKey, context))!;
	assert.ok(doc.task);
	await durable.waitForTask(doc.task, context);
}

it("reuses the committed conversation across worker restart at dispatch and after completion", async () => {
	const h = await fresh();
	let calls = 0;
	h.respond([
		() => {
			calls++;
			return fauxAssistantMessage("Durable result");
		},
	]);
	const task = input();
	const first = await step(h, task);
	assert.ok(first.conversation);
	await h.restart(context);
	const result = await ended(h, task);
	assert.equal(result.conversation, first.conversation);
	assert.equal(result.status, "succeeded");
	assert.equal(result.result, "Durable result");
	await archived(h, task);
	assert.equal(calls, 1);
	await h.restart(context);
	assert.deepEqual(await step(h, task), result);
	assert.equal(calls, 1);
	const durable = (await h.harness(context)).durable;
	const target = (await durable.conversation(
		conversationId(result.conversation as Parameters<typeof conversationId>[0]),
		context,
	))!;
	const entries = await target.entries({ order: "ascending" }, 100, undefined, context);
	assert.equal(entries.items.filter((entry) => entry.model?.some((message) => message.role === "user")).length, 1);
	assert.equal(
		(await (await durable.root(context)).entries({}, 100, undefined, context)).items.length,
		0,
		"no main input or completion report",
	);
});

it("persists cancellation before creation, so a delayed retry cannot start a cancelled occurrence", async () => {
	const h = await fresh();
	let calls = 0;
	h.respond([
		() => {
			calls++;
			return fauxAssistantMessage("must not run");
		},
	]);
	const task = input();
	const cancelled = await step(h, task, true);
	assert.equal(cancelled.status, "cancelled");
	assert.equal(cancelled.conversation, "");
	await h.restart(context);
	assert.deepEqual(await step(h, task), cancelled);
	assert.equal(calls, 0);
});

it("checks the absolute deadline before submission, including after a worker restart", async () => {
	const h = await fresh();
	let calls = 0;
	h.respond([
		() => {
			calls++;
			return fauxAssistantMessage("must not run");
		},
	]);
	const task = input(Date.now() - 1);
	const first = await step(h, task);
	await h.restart(context);
	const result = await ended(h, task);
	assert.equal(result.status, "failed");
	assert.equal(result.conversation, first.conversation);
	assert.match(result.error, /deadline/);
	assert.equal(calls, 0);
	await archived(h, task);
});

it("a main Stop cannot abort the isolated background supervisor; explicit cancellation stops its input", async () => {
	const h = await fresh();
	let requested!: () => void;
	const began = new Promise<void>((resolve) => {
		requested = resolve;
	});
	h.respond([
		async (_input, options) => {
			requested();
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return fauxAssistantMessage("cancelled", { stopReason: "aborted" });
		},
	]);
	const task = input();
	await step(h, task);
	await began;
	const durable = (await h.harness(context)).durable;
	await (await durable.root(context)).abort(context);
	assert.equal((await step(h, task)).status, "running");
	await step(h, task, true);
	const result = await ended(h, task);
	assert.equal(result.status, "cancelled");
	await archived(h, task);
});

for (const phase of ["deliver", "settled", "archive"] as const) {
	it(`recovers the ${phase} checkpoint without another input or lost result`, async () => {
		const h = await fresh();
		let calls = 0;
		const answer = () => {
			calls++;
			return fauxAssistantMessage("Boundary result");
		};
		h.respond([answer, answer]);
		const task = input();
		const durable = (await h.harness(context)).durable;
		let matched = false;
		let resolve!: () => void;
		let reject!: (error: unknown) => void;
		const restarted = new Promise<void>((yes, no) => {
			resolve = yes;
			reject = no;
		});
		const observation = durable.observeCommits({
			advance: ({ changes }) => {
				if (
					matched ||
					!changes.some(
						(change) =>
							change.type === "task" &&
							change.value.kind === "badlogic.automation.execution-task" &&
							"checkpoint" in change.value.state &&
							(change.value.state.checkpoint as { phase?: string } | undefined)?.phase === phase,
					)
				)
					return;
				matched = true;
				// Never reenter Durable from its commit observer. The next microtask closes the real worker and opens
				// its SQLite store again; the checkpoint just observed is already persisted.
				queueMicrotask(() => {
					void h.restart(context).then(resolve, reject);
				});
			},
			end: () => {},
		});
		try {
			try {
				await step(h, task);
			} catch (error) {
				if (!matched) throw error;
			}
			await Promise.race([
				restarted,
				delay(30_000, undefined, { ref: false }).then(() => {
					throw new Error(`Never reached ${phase}`);
				}),
			]);
			const result = await ended(h, task);
			assert.equal(result.status, "succeeded");
			assert.equal(result.result, "Boundary result");
			await archived(h, task);
			const open = (await h.harness(context)).durable;
			const doc = (await open.snapshot(ExecutionDoc, task.runKey, context))!;
			const target = (await open.conversation(doc.conversation!, context))!;
			const entries = await target.entries({ order: "ascending" }, 100, undefined, context);
			assert.equal(
				entries.items.filter((entry) => entry.model?.some((message) => message.role === "user")).length,
				1,
			);
			// A request interrupted while streaming may be retried by Durable. A persisted answer must never be.
			assert.ok(calls >= 1 && calls <= (phase === "archive" ? 1 : 2));
			assert.deepEqual(await step(h, task), result);
		} finally {
			observation.detach();
		}
	});
}

it("does not admit an ordinary worker to the server-only execution remote", async () => {
	const h = await fresh();
	await assert.rejects(() =>
		h.host.root(async (ctx) => {
			const execution = await ctx.get(IsolatedExecution, { session: h.session });
			await execution.step({ input: input() }, ctx);
		}, context),
	);
	const durable = (await h.harness(context)).durable;
	assert.equal((await durable.inspect(context)).tasks.length, 0);
});
