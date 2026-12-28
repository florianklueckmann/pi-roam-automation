// Server-only entry to the session worker. Never an agent tool and never a main-conversation send.
import { bool, EpochMs, method, obj, opt, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { LatestRun } from "./contract.ts";
import { automationPlugin } from "./plugin.ts";

/** A bounded run: one hour including registration/readiness. */
export const EXECUTION_TIMEOUT_MS = 60 * 60_000;
/** Result display is bounded; the retained conversation still contains the original answer. */
export const RESULT_MAX = 50_000;
/** Optional registration cleanup never keeps a stopped run alive indefinitely. */
export const ARCHIVE_GRACE_MS = 30_000;
export const ExecutionInput = obj({
	runKey: str(),
	text: str(),
	name: str(),
	startedAt: EpochMs,
	deadline: EpochMs,
});
export const IsolatedExecution = automationPlugin.remote("isolated-execution", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		/** Create exactly once, or read the existing occurrence; cancellation never creates work. */
		step: method(obj({ input: ExecutionInput, cancel: opt(bool()) }), obj({ run: LatestRun, stopped: bool() })),
	},
});
