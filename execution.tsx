// Execution mode shared by the make form and Settings. Isolated runs never append to main's chat.

import { PickRow, RowList, TextRow, ValueRow } from "@earendil-works/pi-roam/v1/web";
import type { ExecutionMode, LatestRun } from "./contract.ts";
import { type T, timeText } from "./when.tsx";

/** An execution mode, read only unless a picker is supplied. */
export function ExecutionRow({
	execution,
	onPick,
	t,
}: {
	readonly execution: ExecutionMode;
	readonly onPick?: (execution: ExecutionMode) => void;
	readonly t: T;
}) {
	return (
		<PickRow
			data={{ "data-automation-execution": "" }}
			label={t("execution")}
			{...(onPick === undefined
				? {}
				: {
						onPick: (value: string) => {
							if (value === "main" || value === "isolated") onPick(value);
						},
					})}
			options={[
				{ value: "main", label: t("executionMain") },
				{ value: "isolated", label: t("executionIsolated") },
			]}
			value={execution}
		/>
	);
}

/** The latest isolated result, rendered as data; reading it never wakes an agent. */
export function LatestResult({ run, t }: { readonly run: LatestRun; readonly t: T }) {
	const status = {
		running: t("runRunning"),
		succeeded: t("runSucceeded"),
		failed: t("runFailed"),
		cancelled: t("runCancelled"),
	}[run.status];
	return (
		<RowList>
			<ValueRow data={{ "data-automation-result-status": "" }} label={t("latestIsolatedRun")} value={status} />
			<ValueRow label={t("runStarted")} value={timeText(run.startedAt)} />
			{run.finishedAt === 0 ? null : <ValueRow label={t("runFinished")} value={timeText(run.finishedAt)} />}
			{run.result === "" ? null : (
				<TextRow
					data={{ "data-automation-result": "" }}
					empty=""
					text={run.result.trim() === "NO_REPLY" ? t("runQuiet") : run.result}
					whole
				/>
			)}
			{run.error === "" ? null : (
				<TextRow data={{ "data-automation-result-error": "" }} empty="" text={run.error} whole />
			)}
		</RowList>
	);
}
