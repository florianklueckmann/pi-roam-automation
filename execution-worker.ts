// Install durable definitions independently of the tools switch. Only the server can dispatch. Registration and
// archival use the session agents' real rights. A result and acknowledgement of child-stop are separate facts.
import {
	allow,
	constant,
	contribute,
	deny,
	epochNow,
	type FacetHost,
	type PiRoamPrincipal,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { IsolatedExecution } from "./execution.ts";
import { CancelExecution, ExecutionDoc, executionTask, initialResult } from "./execution-task.ts";
import { automationPlugin } from "./plugin.ts";

export function serveExecutions(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, automationPlugin.id("execution-driver"), (self) => {
		const Task = executionTask({ harness: self.registry(SessionHarness), settings: self.registry(SessionSettings) });
		self.contribute(HarnessPlugins, [
			defineExtension({ name: automationPlugin.id("execution-tasks"), tasks: [Task] }),
		]);
	});
	host.serve(
		IsolatedExecution,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			const Task = executionTask({ harness, settings });
			return {
				step: async ({ input, cancel }, context) => {
					const open = (await until(harness, (value) => value !== undefined, context))!;
					const known = await until(settings, (value) => value?.known === true, context);
					if (known?.known !== true || known.ended || open.closing)
						throw new Error("The session's work has ended.");
					const doc = await open.durable.commit(async (tx) => {
						const doc = await tx.doc(ExecutionDoc, input.runKey, initialResult(input));
						const existing = doc.task;
						const ownership = {
							ownership: { kind: "conversation" as const },
							conversationId: conversationId(known.main),
							background: true,
						};
						if (existing === null && cancel === true) {
							doc.stopped = true;
							doc.result = {
								...doc.result,
								status: "cancelled",
								error: "The automation was removed or moved before dispatch.",
								finishedAt: epochNow(),
							};
						}
						if (existing === null && cancel !== true && doc.result.status === "running") {
							const task = await tx.createTask(
								Task,
								{ ...input, model: known.model, location: known.location },
								ownership,
							);
							const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
							doc.task = task;
							doc.conversation = conversation.id;
							doc.result.conversation = conversationKey(conversation.id);
						}
						// A fault can leave the supervisor completing while its child unwinds. Recover only cleanup, never
						// input delivery: the replacement keeps this conversation and begins at the stop checkpoint.
						if (existing !== null && !doc.stopped) {
							const task = await tx.task(existing);
							if (
								task !== undefined &&
								(task.state.status === "terminal" || task.state.status === "completing")
							) {
								if (doc.result.status === "running")
									doc.result = {
										...doc.result,
										status: task.state.outcome.status === "aborted" ? "cancelled" : "failed",
										error: `The execution supervisor ended: ${JSON.stringify(task.state.outcome).slice(0, 400)}`,
										finishedAt: epochNow(),
									};
								doc.task = await tx.createTask(
									Task,
									{ ...input, cleanupOnly: true, model: known.model, location: known.location },
									ownership,
								);
							}
						}
						return { ...doc, result: { ...doc.result } };
					}, context);
					if (cancel === true && doc.task !== null && doc.result.status === "running")
						await open.durable.commit((tx) => tx.signal(doc.task!, CancelExecution, "cancel", {}), context);
					return { run: doc.result, stopped: doc.stopped };
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "server" ? allow({}) : deny("automation: isolated executions take the server only"),
				),
		},
	);
}
