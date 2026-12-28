// Isolated occurrences use the automation store's own transactions, not a second store or queue.
// This module owns their persisted gate, recovery and worker reconciliation; the scheduler owns timing.
import { setTimeout as delay } from "node:timers/promises";
import {
	bool,
	type Ctx,
	EpochMs,
	epochNow,
	epochOf,
	evolveTable,
	json,
	opt,
	type PiRoamPrincipal,
	query,
	reportError,
	SessionId,
	type StoreSelf,
	str,
	type TableOf,
	ThingPlace,
	type Tx,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { AutomationId, LatestRunOrNull } from "./contract.ts";
import { EXECUTION_TIMEOUT_MS, ExecutionInput, IsolatedExecution } from "./execution.ts";
import type { AutomationRow } from "./own.server.ts";
import { automationPlugin } from "./plugin.ts";
import { type RunDeps, type RunKind, runAutomation } from "./runs.ts";
import type { RowsV1 } from "./store.ts";

/** Keep the installed development schema's history; upgrading upstream's V1 leaves its errors unchanged. */
function developmentRows(previous: typeof RowsV1) {
	return evolveTable(previous, (t) =>
		t
			.add("execution", str<"main" | "isolated">({ default: "main" }))
			.add("latestRun", opt(json(LatestRunOrNull, { version: 1 })))
			.add("latestRunSession", opt(SessionId))
			.add("lastErrorSession", opt(SessionId))
			.rows((row) => ({ lastErrorSession: row.lastError === "" ? undefined : ("" as SessionId) })),
	);
}

export function executionRows(previous: typeof RowsV1) {
	return evolveTable(developmentRows(previous), (t) =>
		t
			// V2 copied execution errors into lastError. Never expose those cached details after removing its reader guard.
			// V1 errors have the unknown-owner sentinel and retain upstream's behavior; V2 source-tagged caches are cleared.
			.rows((row) => ({ lastError: row.lastErrorSession ? "" : row.lastError }))
			.drop("lastErrorSession"),
	);
}

/** An occurrence is durable before dispatch; its destination and task snapshot never change on retries. */
const Pending = automationPlugin.table("pending-executions", {
	version: 1,
	columns: {
		automation: AutomationId,
		session: SessionId,
		kind: str<"slot" | "now">(),
		at: EpochMs,
		input: json(ExecutionInput, { version: 1 }),
		stopped: bool(),
		cancelled: bool(),
	},
	key: ["automation"],
});
type PendingRun = {
	stopped: boolean;
	cancelled: boolean;
	automation: AutomationId;
	session: SessionId;
	kind: "slot" | "now";
	at: EpochMs;
	input: import("@earendil-works/pi-roam/v1").Static<typeof ExecutionInput>;
};

/** Attached to the existing store so admission, results and schedule advancement remain atomic. */
export function executionStore(
	self: StoreSelf<PiRoamPrincipal>,
	rows: TableOf<ReturnType<typeof executionRows>>,
	ran: RunDeps["ran"],
) {
	const pending = self.table(Pending);
	const things = self.get(Things, {});
	const runtime = self.registry(ServerRuntime);

	async function run(row: AutomationRow, kind: RunKind, ctx: Ctx<PiRoamPrincipal>) {
		try {
			const saved = await self.tx((tx) => tx.get(pending, { automation: row.automation }), ctx);
			if (saved !== undefined) {
				await follow(saved, ctx);
				await ran(row.automation, kindOf(saved), { kind: "sent" }, ctx);
			} else
				await runAutomation(
					row,
					kind,
					{
						runtime: runtime.value,
						ran,
						isolated: async (input, call) => {
							const now = epochNow();
							const saved: PendingRun = {
								stopped: false,
								cancelled: false,
								automation: row.automation,
								session: input.session,
								kind: kind.kind,
								at: kind.kind === "slot" ? kind.due : kind.at,
								input: {
									runKey: input.runKey,
									text: input.text,
									name: input.name,
									startedAt: now,
									deadline: epochOf(now + EXECUTION_TIMEOUT_MS),
								},
							};
							await self.tx(async (tx) => {
								const current = await tx.get(rows, { automation: row.automation });
								if (current === undefined) throw new Error("The automation was removed before dispatch.");
								tx.put(pending, saved);
								tx.update(
									rows,
									{ automation: row.automation },
									{
										latestRunSession: input.session,
										latestRun: {
											runKey: input.runKey,
											conversation: "",
											status: "running",
											startedAt: now,
											finishedAt: epochOf(0),
											result: "",
											error: "",
										},
									},
								);
							}, call);
							await follow(saved, call);
						},
					},
					ctx,
				);
		} catch (error) {
			if (ctx.abortSignal?.aborted !== true) reportError(`automation: ${row.automation}'s isolated run`, error, ctx);
		}
	}

	/** A report is not a stop acknowledgement. Pending survives every timeout until its child is stopped. */
	const follow = async (saved: PendingRun, ctx: Ctx<PiRoamPrincipal>) => {
		if (saved.stopped) return;
		const source = saved.session as unknown as WorkspaceId;
		const storeResult = async (
			result: NonNullable<AutomationRow["latestRun"]>,
			stopped: boolean,
			provisional = false,
		) => {
			await self.tx(async (tx) => {
				const row = await tx.get(rows, { automation: saved.automation });
				const active = await tx.get(pending, { automation: saved.automation });
				if (active?.input.runKey !== saved.input.runKey) return;
				if (row !== undefined && (!provisional || row.latestRun?.status === "running")) {
					// A delayed running snapshot cannot erase a deadline report. A confirmed terminal result can
					// replace that provisional report, including an answer which settled before its deadline.
					if (result.status !== "running" || row.latestRun?.status === "running")
						tx.update(rows, { automation: saved.automation }, { latestRun: result });
				}
				if (stopped) tx.update(pending, { automation: saved.automation }, { stopped: true });
			}, ctx);
		};
		const uncertain = async (status: "failed" | "cancelled", error: string, stopped: boolean) => {
			const row = await self.tx((tx) => tx.get(rows, { automation: saved.automation }), ctx);
			await storeResult(
				{
					runKey: saved.input.runKey,
					conversation: row?.latestRun?.conversation ?? "",
					status,
					startedAt: saved.input.startedAt,
					finishedAt: epochNow(),
					result: "",
					error,
				},
				stopped,
				true,
			);
		};
		const markCancelled = () =>
			self.tx(async (tx) => {
				const active = await tx.get(pending, { automation: saved.automation });
				if (active?.input.runKey === saved.input.runKey)
					tx.update(pending, { automation: saved.automation }, { cancelled: true });
			}, ctx);
		for (;;) {
			if (ctx.abortSignal?.aborted) throw ctx.abortSignal.reason;
			const expired = Date.now() >= saved.input.deadline;
			try {
				const [session] = await things.archivedOf({ workspaces: [source] }, ctx);
				if (session === undefined) {
					await uncertain("cancelled", "The source session was removed.", true);
					return;
				}
				const current = await self.tx((tx) => tx.get(rows, { automation: saved.automation }), ctx);
				const active = await self.tx((tx) => tx.get(pending, { automation: saved.automation }), ctx);
				let cancel = active?.cancelled === true || expired || current === undefined;
				if (cancel) await markCancelled();
				const progress = await runtime.value.host.root(
					async (root) => {
						if (!cancel) {
							const place = (await root.get(ThingPlace, { thing: saved.automation })).workspace.value;
							if (place !== source) {
								cancel = true;
								await markCancelled();
							}
						}
						return (await root.get(IsolatedExecution, { session: saved.session })).step(
							{ input: saved.input, ...(cancel ? { cancel: true } : {}) },
							root,
						);
					},
					withAbortSignal(AbortSignal.timeout(10_000), ctx),
				);
				await storeResult(progress.run, progress.stopped);
				if (progress.stopped && progress.run.status !== "running") return;
			} catch (error) {
				if (ctx.abortSignal?.aborted) throw error;
				// An uncertain RPC never grants permission to start another occurrence. Cancellation intent and the
				// gate are persisted before sending it, including while an archived worker cannot be reached.
			}
			if (expired)
				await uncertain(
					"failed",
					"The isolated run exceeded its one-hour deadline; waiting for confirmation that its work has stopped.",
					false,
				);
			await delay(expired ? 5000 : 1000, undefined, { signal: ctx.abortSignal });
		}
	};

	async function recover(
		start: (row: AutomationRow, kind: RunKind, ctx: Ctx<PiRoamPrincipal>) => void,
		ctx: Ctx<PiRoamPrincipal>,
	) {
		const saved = await self.tx(async (tx) => {
			const found: PendingRun[] = [];
			for await (const row of tx.rows(pending, query(Pending))) found.push(row);
			return found;
		}, ctx);
		for (const run of saved) {
			const row = await self.tx((tx) => tx.get(rows, { automation: run.automation }), ctx);
			if (row !== undefined) start({ ...row, latestRun: row.latestRun ?? null }, kindOf(run), ctx);
			else
				void follow(run, ctx)
					.then(() => self.tx((tx) => tx.delete(pending, { automation: run.automation }), ctx))
					.catch(() => {});
		}
	}

	/** Checked in the SAME transaction that advances the schedule and increments its run count. */
	async function finish(tx: Tx, automation: AutomationId): Promise<boolean> {
		const active = await tx.get(pending, { automation });
		if (active !== undefined && !active.stopped) return false;
		tx.delete(pending, { automation });
		return true;
	}
	return { run, recover, finish };
}

/** The original slot/manual identity, even after its schedule was edited. */
function kindOf(run: PendingRun): RunKind {
	return run.kind === "slot" ? { kind: "slot", due: run.at } : { kind: "now", at: run.at };
}
