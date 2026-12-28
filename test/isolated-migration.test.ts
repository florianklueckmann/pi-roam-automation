// Reopen a real SQLite store written with the shipped automations table. No version-2 defaults are seeded by hand.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	epochOf,
	type Facet,
	type Host,
	method,
	nul,
	obj,
	openStore,
	type PiRoamPrincipal,
	Server,
	sqliteBackend,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import type { AutomationId } from "../contract.ts";
import { AutomationRow } from "../own.server.ts";
import { automationPlugin } from "../plugin.ts";
import { Rows, RowsV1 } from "../store.ts";

const Store = automationPlugin.local("migration-check", {
	version: 1,
	params: {},
	members: { put: method(obj({}), nul()), read: method(obj({}), AutomationRow) },
});
const automation = "old-automation" as AutomationId;
const workspace = "old-session" as WorkspaceId;
const old = {
	automation,
	origin: "original-request-id",
	task: "Existing task",
	every: 60,
	paused: true,
	nextAt: epochOf(123_456),
	lastAt: epochOf(100_000),
	runs: 7,
	lastError: "previous failure",
	madeAt: epochOf(1),
	stands: true,
	madeIn: workspace,
};
const before = defineFacet((host) =>
	host.serve(Store, (_params, self) => {
		const rows = self.table(RowsV1);
		return {
			put: (_args, ctx) =>
				self.tx((tx) => {
					tx.put(rows, old);
					return null;
				}, ctx),
			read: () => {
				throw new Error("not used by the old writer");
			},
		};
	}),
);
const after = defineFacet((host) =>
	host.serve(Store, (_params, self) => {
		const rows = self.table(Rows);
		return {
			put: async () => null,
			read: (_args, ctx) =>
				self.tx(async (tx) => {
					const row = (await tx.get(rows, { automation }))!;
					const { stands: _stands, madeIn: _madeIn, ...publicRow } = row;
					return { ...publicRow, latestRun: row.latestRun ?? null };
				}, ctx),
		};
	}),
);

async function on(path: string, facet: Facet<PiRoamPrincipal>, work: (host: Host<PiRoamPrincipal>) => Promise<void>) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		await host.load([{ name: "automation-migration", facet }], context);
		await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}

it("migrates the shipped automations table to main mode without changing timing or request identity", async () => {
	const dir = await mkdtemp(join(tmpdir(), "automation-isolated-migration-"));
	try {
		const path = join(dir, "store.sqlite");
		await on(path, before, async (host) => {
			await (await host.get(Store, {}, context)).put({}, context);
		});
		for (let reopen = 0; reopen < 2; reopen++)
			await on(path, after, async (host) => {
				const row = await (await host.get(Store, {}, context)).read({}, context);
				const { stands: _stands, madeIn: _madeIn, ...expected } = old;
				// The old error survives internally, but its source cannot be inferred from its creation place.
				assert.deepEqual(row, { ...expected, execution: "main", latestRun: null, lastErrorSession: "" });
			});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
