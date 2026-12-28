// Real server, store, orchestration and session harness; only the provider is a library test double. Its callbacks
// capture the actual provider requests, not a model's claim that it forgot. The plugin copy keeps node_modules out
// of discovery. One server is shared to bound startup cost. Context/failure tests call the worker boundary directly
// because testHarness has no process-runner route; schedule/result and tool tests also exercise server dispatch.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, afterEach, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { execute, mainOf, makeAutomation, occurrence, settled, transcript } from "./isolated-world.ts";
import {
	editing,
	entriesOf,
	named,
	newSession,
	piOf,
	pluginCopy,
	runsIn,
	runsOf,
	sessionsAnswer,
	TOOLS,
	timing,
	type World,
} from "./world.ts";

let world: World;
let plugin: string;
let h: TestHarness | undefined;

before(async () => {
	plugin = await pluginCopy();
	const t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	world = { t, owner: await owner(t, context), pi: await piOf(t) };
});

async function freshHarness() {
	h = await testHarness(world.t, { plugins: [plugin], settings: "agent thing" }, context);
	return h;
}

afterEach(async () => {
	const current = h;
	h = undefined;
	if (current) {
		await current.close(context);
		assert.deepEqual(current.errors, []);
	}
});

after(async () => {
	try {
		if (world) {
			await world.t.close(context);
			assert.deepEqual(world.t.errors, []);
		}
	} finally {
		if (plugin) await rm(plugin, { recursive: true, force: true });
	}
});

it("uses fresh provider context for every isolated occurrence and stores results without touching main", async () => {
	const worker = await freshHarness();
	const mainMarker = "MAIN_ONLY_693271_CONTEXT_MARKER";
	const previousMarker = "RUN_ONE_ONLY_845931_RESULT_MARKER";
	const requests: { text: string; providerSession: string | undefined; model: string }[] = [];
	let providerState: { callCount: number } | undefined;
	worker.respond(
		[
			fauxAssistantMessage("Main acknowledged."),
			fauxAssistantMessage(previousMarker),
			fauxAssistantMessage([fauxToolCall("codemode", { code: `return await ${TOOLS}list({});` })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Second isolated result."),
		].map((answer) => (input, options, state, model) => {
			providerState = state;
			requests.push({ text: JSON.stringify(input), providerSession: options?.sessionId, model: model.id });
			return answer;
		}),
	);
	await worker.ask(mainMarker, context);
	const main = await mainOf(world, worker.session);
	const before = await transcript(worker);
	const snapshot = JSON.stringify(before);
	assert.match(requests[0]!.text, new RegExp(mainMarker));
	assert.ok(snapshot.includes(mainMarker), "the marker really reached main");

	const firstInput = occurrence();
	const first = await execute(worker, firstInput);
	assert.equal(first.status, "succeeded");
	assert.equal(first.result, previousMarker);
	assert.equal(first.error, "");
	assert.ok(first.startedAt > 0 && first.finishedAt >= first.startedAt);
	assert.notEqual(first.conversation, main);

	const second = await execute(worker, occurrence());
	assert.equal(second.status, "succeeded");
	assert.equal(second.result, "Second isolated result.");
	assert.equal(second.error, "");
	assert.notEqual(second.conversation, first.conversation);
	assert.notEqual(second.conversation, main);
	assert.ok(second.startedAt >= first.finishedAt && second.finishedAt >= second.startedAt);
	assert.deepEqual(await execute(worker, firstInput), first, "a replay returns the retained result");

	assert.equal(providerState?.callCount, 4, "main, two runs and one tool continuation; no reporting or replay turn");
	assert.equal(requests.length, 4);
	assert.match(
		requests[3]!.text,
		/__automation__tools__list does not exist|for the session's top-level conversations, not a subagent's/,
		"isolated runs cannot call main-only tools",
	);
	assert.equal(new Set(requests.map((request) => request.providerSession)).size, 3);
	for (const request of requests.slice(1)) {
		assert.ok(request.providerSession);
		assert.equal(request.model, requests[0]!.model, "the run inherits the selected model");
		assert.match(request.text, /Inspect the current repository status/);
		assert.match(request.text, /<senders>/, "normal harness instructions still apply");
		assert.doesNotMatch(request.text, new RegExp(`${mainMarker}|${previousMarker}`));
	}
	assert.equal(await mainOf(world, worker.session), main, "main was not replaced");
	assert.equal(JSON.stringify(await transcript(worker)), snapshot);
});

it("defaults an old make input to main and changes execution only when explicitly requested", async () => {
	await sessionsAnswer(world, ["NO_REPLY"]);
	const session = await newSession(world, "Legacy session");
	const schedule = await makeAutomation(world, session, "Legacy input");
	await editing(world, schedule, async (ref) => {
		assert.equal(ref.execution.value, "main");
		assert.equal(ref.latestRun.value, null);
	});
	await editing(world, schedule, (ref, ctx) => ref.runNow({}, ctx));
	const [input] = await runsOf(world, session, 1);
	assert.match(JSON.stringify(input!.model), /Inspect the current repository status/);
	await timing(world, schedule, ({ runs }) => runs === 1, "legacy dispatch recorded");
	const before = JSON.stringify(await entriesOf(world, session, () => true, "legacy report"));
	assert.match(before, /NO_REPLY/);
	await editing(world, schedule, async (ref, ctx) => {
		assert.equal(ref.latestRun.value, null, "main dispatch does not manufacture an isolated result");
		await ref.change({ execution: "isolated" }, ctx);
		await until(ref.execution, (mode) => mode === "isolated", within("explicit opt-in", ctx));
		await ref.runNow({}, ctx);
	});
	const run = await settled(world, schedule);
	assert.equal(run.status, "succeeded");
	assert.equal(run.result, "NO_REPLY", "quiet completion is still a stored result");
	const after = await entriesOf(world, session, () => true, "no quiet report to main");
	assert.equal(runsIn(after).length, 1);
	assert.equal(JSON.stringify(after), before);
});

it("records provider failure as a terminal failed run, not successful delivery or a report to main", async () => {
	const worker = await freshHarness();
	let calls = 0;
	worker.respond([
		(input) => {
			calls++;
			assert.match(JSON.stringify(input), /Inspect the current repository status/);
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "ISOLATED_PROVIDER_FAILURE" });
		},
	]);
	const main = await mainOf(world, worker.session);
	const before = JSON.stringify(await transcript(worker));
	const run = await execute(worker, occurrence());
	assert.equal(run.status, "failed");
	assert.match(run.error, /ISOLATED_PROVIDER_FAILURE/);
	assert.equal(run.result, "");
	assert.ok(run.finishedAt >= run.startedAt && run.startedAt > 0);
	assert.equal(calls, 1, "a provider error is not retried as another occurrence");

	assert.equal(await mainOf(world, worker.session), main);
	assert.equal(JSON.stringify(await transcript(worker)), before);
});

it("forwards execution through schedule and change tools and exposes the stored run through list", async () => {
	const worker = await freshHarness();
	const call = (code: string) => fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
	worker.respond([
		call(
			`return await ${TOOLS}schedule({name:'Tool isolated', prompt:'Inspect the repository', every:'1d', execution:'isolated'});`,
		),
		fauxAssistantMessage("Scheduled via tools."),
	]);
	await worker.ask("Schedule an isolated repository check", context);
	assert.equal(worker.results().length, 1);
	assert.equal(worker.results()[0]!.isError, false);
	assert.match(worker.results()[0]!.text, /"execution":\s*"isolated"/);
	const schedule = await named(world, "Tool isolated");
	await editing(world, schedule, (ref, ctx) => ref.runNow({}, ctx));
	const run = await settled(world, schedule);
	assert.equal(run.status, "succeeded");
	worker.respond([
		call(
			`const before = (await ${TOOLS}list({})).schedules[0]; ` +
				`const changed = await ${TOOLS}change({schedule:before.schedule, execution:'main'}); ` +
				`return {before, changed};`,
		),
		fauxAssistantMessage("Inspected and changed."),
	]);
	await worker.ask("Inspect the stored result and switch the schedule back to main", context);
	const results = worker.results();
	assert.equal(results.length, 2);
	assert.equal(results[1]!.isError, false);
	const output = results[1]!.text.split("\nOutput:\n")[1];
	assert.ok(output, results[1]!.text);
	const answer = JSON.parse(output);
	assert.equal(answer.before.execution, "isolated");
	assert.deepEqual(answer.before.latestRun, run);
	assert.equal(answer.changed.execution, "main");
	await editing(world, schedule, async (ref) => {
		assert.equal(ref.execution.value, "main");
	});
});
