// Each occurrence has a Durable document and one background supervisor. Creating the document, supervisor and fresh
// conversation is a single commit. Its phases never admit anything to main and never fork an existing transcript.
import {
	AssistantEntry,
	type Context,
	epochOf,
	obj,
	type RegistryValue,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, inputDraft, type Location, type ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	chord,
	defineDocFamily,
	defineSignal,
	defineTask,
	SubmissionSettled,
	type TaskId,
	type TaskRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import type { LatestRun } from "./contract.ts";
import { ARCHIVE_GRACE_MS, RESULT_MAX } from "./execution.ts";
import { automationPlugin } from "./plugin.ts";

export type Execution = {
	runKey: string;
	text: string;
	name: string;
	startedAt: number;
	deadline: number;
	cleanupOnly?: boolean;
	model: ModelChoice | null;
	location: Location | null;
};
export type ExecutionRecord = {
	task: TaskId | null;
	conversation: ConversationId | null;
	result: LatestRun;
	stopped: boolean;
	archiveError: string;
};
/** A family avoids rewriting an ever-growing session-wide map. History is retained, not fed to a later run. */
export const ExecutionDoc = defineDocFamily<ExecutionRecord, LatestRun>({
	kind: automationPlugin.id("execution"),
	version: 1,
	scope: "session",
	family: true,
	initial: (result) => ({ task: null, conversation: null, result, stopped: false, archiveError: "" }),
	checkpointWhen: () => true,
});
export const CancelExecution = defineSignal({
	name: automationPlugin.id("cancel-execution"),
	version: 1,
	schema: obj({}),
});
const SETTLED = "settled";
const CANCEL = "cancel";
export type ExecutionSources = {
	harness: RegistryValue<OpenHarness | undefined>;
	settings: RegistryValue<SessionSettings | null | undefined>;
};
type State =
	| { phase: "register"; error?: string }
	| { phase: "deliver" }
	| { phase: "settled" }
	| { phase: "stop" }
	| { phase: "archive"; until: number };
type Runtime = TaskRuntime<Execution, State, null, object>;

export function initialResult(input: Pick<Execution, "runKey" | "startedAt">): LatestRun {
	return {
		runKey: input.runKey,
		conversation: "",
		status: "running",
		startedAt: epochOf(input.startedAt),
		finishedAt: epochOf(0),
		result: "",
		error: "",
	};
}

export function executionTask(sources: ExecutionSources) {
	const record = (input: Execution, runtime: Runtime, context: Context) =>
		runtime.snapshot(ExecutionDoc, input.runKey, context);
	const finish = (
		input: Execution,
		runtime: Runtime,
		status: LatestRun["status"],
		result: string,
		error: string,
		context: Context,
	) =>
		runtime.commit(async (tx) => {
			const doc = await tx.doc(ExecutionDoc, input.runKey, initialResult(input));
			doc.result = {
				...doc.result,
				status,
				result: result.slice(0, RESULT_MAX),
				error: error.slice(0, 500),
				finishedAt: epochOf(runtime.now()),
			};
			return { status: "running", checkpoint: { phase: "stop" } };
		}, context);
	const interrupted = async (input: Execution, runtime: Runtime, context: Context) => {
		const cancel = await runtime.readSignal(CancelExecution, CANCEL, context);
		const expired = runtime.now() >= input.deadline;
		if (cancel !== undefined || expired) {
			await finish(
				input,
				runtime,
				expired ? "failed" : "cancelled",
				"",
				expired ? "The isolated run exceeded its one-hour deadline." : "The isolated run was cancelled.",
				context,
			);
			return true;
		}
		return false;
	};
	return defineTask<Execution, State, null>({
		name: automationPlugin.id("execution-task"),
		version: 1,
		initial: (input) => ({ phase: input.cleanupOnly ? "stop" : "register" }),
		phases: {
			register: async ({ input }, runtime, context) => {
				if (await interrupted(input, runtime, context)) return;
				const doc = (await record(input, runtime, context))!;
				const key = conversationKey(doc.conversation!);
				try {
					const open = sources.harness.value!;
					const attempt = withAbortSignal(
						AbortSignal.timeout(Math.max(1, Math.min(10_000, input.deadline - runtime.now()))),
						context,
					);
					await open.ready(attempt);
					const agent = open.objects?.agent;
					const spawn = agent === undefined ? undefined : withTicks(agent, "spawn");
					if (agent === undefined) throw new Error("The session's holding is not ready.");
					if (spawn === undefined)
						return finish(
							input,
							runtime,
							"failed",
							"",
							"The session's agents do not hold Spawn; no task was sent.",
							context,
						);
					// Reading the agent's authoritative registry (not a possibly stale settings snapshot) also reconciles
					// an addAgent which committed before a crash or a lost RPC reply. addAgent itself is not idempotent.
					const registered = (await until(agent.settings, () => true, attempt)).rows.find(
						(row) => row.conversation === key && row.name !== undefined,
					);
					if (registered === undefined)
						await chord(
							(ctx) =>
								spawn.addAgent(
									{
										conversation: key,
										name: `Automation ${key}`,
										model: input.model,
										location: input.location,
									},
									ctx,
								),
							attempt,
						);
					await until(
						sources.settings,
						(now) => now?.known === true && now.conversations.get(key)?.name !== undefined,
						attempt,
					);
					await open.ready(attempt);
					if (
						input.model === null ||
						runtime.models.getModel(input.model.provider, input.model.model) === undefined
					)
						return finish(
							input,
							runtime,
							"failed",
							"",
							"The session's selected model is unavailable; no task was sent.",
							context,
						);
					await runtime.commit(() => ({ status: "running", checkpoint: { phase: "deliver" } }), context);
				} catch (error) {
					if (context.abortSignal?.aborted) throw error;
					// A disconnected server or a holding hand-over is retried, with the original conversation, until the
					// bounded deadline. No uncertain registration is replaced by another conversation.
					await runtime.commit(
						() => ({
							status: "sleeping",
							until: Math.min(runtime.now() + 1000, input.deadline),
							signals: [CancelExecution.key(CANCEL)],
							checkpoint: { phase: "register", error: String(error).slice(0, 500) },
						}),
						context,
					);
				}
			},
			deliver: async ({ input }, runtime, context) => {
				if (await interrupted(input, runtime, context)) return;
				const doc = (await record(input, runtime, context))!;
				const target = (await runtime.conversation(doc.conversation!, context))!;
				await runtime.commit(async (tx) => {
					await target.admit(tx, {
						...inputDraft(
							{ kind: "plugin", plugin: automationPlugin.name, name: `Schedule: ${input.name}` },
							input.text,
							[],
						),
						requestId: input.runKey,
						notify: { taskId: runtime.taskId, key: SETTLED },
					});
					return {
						status: "sleeping",
						signals: [SubmissionSettled.key(SETTLED), CancelExecution.key(CANCEL)],
						until: input.deadline,
						checkpoint: { phase: "settled" },
					};
				}, context);
			},
			settled: async ({ input }, runtime, context) => {
				// An actual settlement wins over a simultaneous timeout/cancel. Idle is never treated as success.
				const signal = await runtime.readSignal(SubmissionSettled, SETTLED, context);
				if (signal?.kind !== "value") {
					if (await interrupted(input, runtime, context)) return;
					throw new Error("An isolated execution woke without its settlement.");
				}
				const settled = signal.value;
				if (settled.type !== "input") throw new Error("An isolated execution settled a non-input.");
				if (settled.status !== "done")
					return finish(
						input,
						runtime,
						settled.reason === "aborted" ? "cancelled" : "failed",
						"",
						`The isolated run ended: ${settled.reason}${settled.detail === undefined ? "" : ` (${JSON.stringify(settled.detail)})`}`,
						context,
					);
				await runtime.commit(async (tx) => {
					const message = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
					const text =
						message?.role === "assistant"
							? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
							: "";
					const doc = await tx.doc(ExecutionDoc, input.runKey, initialResult(input));
					doc.result = {
						...doc.result,
						status: "succeeded",
						result: text.slice(0, RESULT_MAX),
						error: "",
						finishedAt: epochOf(runtime.now()),
					};
					return { status: "running", checkpoint: { phase: "stop" } };
				}, context);
			},
			stop: async ({ input }, runtime, context) => {
				const doc = (await record(input, runtime, context))!;
				try {
					// Cancellation may take longer than one RPC (a tool is still unwinding). Each wait is bounded, but
					// the durable obligation is not discarded: the server's pending gate stays until this commits.
					const attempt = withAbortSignal(AbortSignal.timeout(10_000), context);
					await (await runtime.conversation(doc.conversation!, context))!.abort(attempt);
					await runtime.commit(async (tx) => {
						const doc = await tx.doc(ExecutionDoc, input.runKey, initialResult(input));
						doc.stopped = true;
						return {
							status: "running",
							checkpoint: { phase: "archive", until: runtime.now() + ARCHIVE_GRACE_MS },
						};
					}, context);
				} catch (error) {
					if (context.abortSignal?.aborted) throw error;
					await runtime.sleepUntil(runtime.now() + 1000, { phase: "stop" }, context);
				}
			},
			archive: async ({ input, state }, runtime, context) => {
				const done = () =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
				const untilAt = state.checkpoint.until;
				if (runtime.now() >= untilAt) return done();
				const doc = (await record(input, runtime, context))!;
				try {
					const attempt = withAbortSignal(
						AbortSignal.timeout(Math.max(1, Math.min(10_000, untilAt - runtime.now()))),
						context,
					);
					const open = sources.harness.value!;
					await open.ready(attempt);
					const agent = open.objects?.agent;
					if (agent === undefined) throw new Error("The session's holding is not ready.");
					const archive = withTicks(agent, "archive");
					// Optional cleanup: losing Archive never grants us more authority, nor destroys the saved answer.
					if (
						archive !== undefined &&
						(await until(agent.settings, () => true, attempt)).rows.some(
							(row) => row.conversation === conversationKey(doc.conversation!) && row.name !== undefined,
						)
					)
						await chord(
							(ctx) =>
								archive.archiveAgent({ conversation: conversationKey(doc.conversation!), archived: true }, ctx),
							attempt,
						);
					await done();
				} catch (error) {
					if (context.abortSignal?.aborted) throw error;
					await runtime.commit(async (tx) => {
						const doc = await tx.doc(ExecutionDoc, input.runKey, initialResult(input));
						doc.archiveError = String(error).slice(0, 500);
						return {
							status: "sleeping",
							until: Math.min(runtime.now() + 1000, untilAt),
							checkpoint: { phase: "archive", until: untilAt },
						};
					}, context);
				}
			},
		},
		abort: ({ input }, runtime, context) =>
			runtime.commit(async (tx) => {
				const doc = await tx.doc(ExecutionDoc, input.runKey, initialResult(input));
				if (doc.result.status === "running")
					doc.result = {
						...doc.result,
						status: "cancelled",
						error: "The execution supervisor was stopped.",
						finishedAt: epochOf(runtime.now()),
					};
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});
}
