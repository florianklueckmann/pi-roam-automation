// Test-only execution boundary: A fails with a private marker, B stays running until its automation is removed.
// This keeps the real store's provenance writes and readers in play, with no fast-model race during assertions.
// Only the temporary plugin copy uses this facet; production source and worker behavior remain untouched.
import { allow, constant, defineFacet, epochOf } from "@earendil-works/pi-roam/v1";
import { IsolatedExecution } from "../execution.ts";

export const PRIVATE_FAILURE = "PRIVATE_A_FAILURE_925168_DO_NOT_DISCLOSE";

export default defineFacet((host) => {
	host.serve(
		IsolatedExecution,
		() => ({
			step: async ({ input, cancel }) => {
				const failed = input.text.includes(PRIVATE_FAILURE);
				const stopped = failed || cancel === true;
				return {
					run: {
						runKey: input.runKey,
						conversation: "privacy-test-held-worker",
						status: failed ? ("failed" as const) : cancel ? ("cancelled" as const) : ("running" as const),
						startedAt: input.startedAt,
						finishedAt: epochOf(stopped ? Date.now() : 0),
						result: "",
						error: failed ? PRIVATE_FAILURE : "",
					},
					stopped,
				};
			},
		}),
		{ admit: () => constant(allow({})) },
	);
});
