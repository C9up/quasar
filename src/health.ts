/**
 * Health checks, so a readiness endpoint can answer for Redis too.
 *
 * Shaped like upstream's `RedisCheck` / `RedisMemoryUsageCheck`, which extend
 * the framework's `BaseCheck`: a per-connection name, `as()`, `cacheFor()`,
 * and a result carrying `finishedAt`. Quasar is a leaf and does not import
 * ream, so the base is carried here and the contract is met structurally —
 * both checks register with ream's `HealthChecks` as they are.
 *
 * Both return a result rather than throwing: a health endpoint reports, it
 * does not crash.
 */

import { E_INVALID_BYTES_VALUE } from "./errors.js";
import { isRetired, type QuasarConnection } from "./QuasarConnection.js";
import { durationToSeconds, formatBytes, parseBytes } from "./units.js";

export type HealthStatus = "ok" | "warning" | "error";

/** What a check answers: ream's (and Adonis') `HealthCheckResult`. */
export interface HealthResult {
	message: string;
	status: HealthStatus;
	finishedAt: Date;
	meta?: Record<string, unknown>;
}

/**
 * What a check reads off a connection. A `QuasarConnection` is one; the type
 * is structural so a check can be exercised without a socket.
 */
export interface CheckedConnection {
	readonly connectionName: string;
	readonly status: string;
	readonly lastError: unknown;
	isConnecting(): boolean;
	isReady(): boolean;
	isClosed(): boolean;
	readonly ioConnection: {
		/** ioredis' own flag: `true` on a `Cluster`, `false` on a `Redis`. */
		readonly isCluster: boolean;
		ping(): Promise<string>;
		info(section: string): Promise<string>;
		cluster(subcommand: "INFO"): Promise<string>;
		connect(): Promise<void>;
	};
	/** A cluster's nodes of one role; only called on a cluster connection. */
	nodes(role: "master"): readonly CheckedNode[];
}

/** One node of a cluster, as a check reads it. */
export interface CheckedNode {
	info(section: string): Promise<string>;
}

/**
 * How long a check waits on a connection that is still dialling, and in how
 * many steps. Adonis' numbers: a server being reached for the first time
 * deserves a moment, and three seconds is the whole of it.
 */
const SETTLE_ATTEMPTS = 3;
const SETTLE_STEP_MS = 1_000;

/** The part of ream's `BaseCheck` a check needs: a name, renaming, caching. */
abstract class Check {
	abstract name: string;
	/** Seconds to reuse a previous result for. */
	cacheDuration?: number;

	/** Rename the check, so two checks of one kind stay distinguishable. */
	as(name: string): this {
		this.name = name;
		return this;
	}

	/** Reuse the result for this long — `60`, `'30s'`, `'1 minute'`. */
	cacheFor(duration: string | number): this {
		this.cacheDuration = durationToSeconds(duration);
		return this;
	}

	abstract run(): Promise<HealthResult>;
}

/**
 * PING the server and report whether it answered.
 *
 * NAMED DEVIATION — on a cluster connection the check also reads `CLUSTER
 * INFO` and fails unless the cluster serves every slot. Upstream's
 * `RedisCheck` only PINGs, and PING is keyless: a node of a cluster in
 * `cluster_state:fail` still answers PONG while every GET and SET is refused
 * with CLUSTERDOWN. A health endpoint must not report that outage as healthy.
 */
export class QuasarCheck extends Check {
	name: string;
	readonly #connection: CheckedConnection;

	constructor(connection: CheckedConnection) {
		super();
		this.#connection = connection;
		this.name = `Redis health check (${connection.connectionName})`;
	}

	async run(): Promise<HealthResult> {
		try {
			const unreachable = await settle(this.#connection);
			if (unreachable !== undefined) return unreachable;
			const io = this.#connection.ioConnection;
			const reply = await io.ping();
			// Upstream takes any reply as success; a server answering LOADING
			// is not ready to serve.
			if (reply !== "PONG") {
				return result(
					"error",
					`The redis server replied ${JSON.stringify(reply)} to PING`,
					this.#connection,
				);
			}
			if (io.isCluster) {
				const down = clusterDown(await io.cluster("INFO"), this.#connection);
				if (down !== undefined) return down;
			}
			return result(
				"ok",
				"Successfully connected to the redis server",
				this.#connection,
			);
		} catch (error) {
			return failed(error, this.#connection);
		}
	}
}

/**
 * Compare the server's memory use against a warning and a failure threshold.
 *
 * NAMED DEVIATION — on a cluster connection the check reads INFO memory from
 * every master and compares the largest. Upstream's `RedisMemoryUsageCheck`
 * sends one INFO through the cluster client, which answers from a node
 * picked at random: the same data reported ok on most runs and error on the
 * others. The report says how many masters were measured, not which one is
 * the fullest: a node's address is not for a report served to anyone.
 */
export class QuasarMemoryUsageCheck<
	Connection extends CheckedConnection = QuasarConnection,
> extends Check {
	name: string;
	readonly #connection: Connection;
	#warnAt = DEFAULT_WARN_BYTES;
	#failAt = DEFAULT_FAIL_BYTES;
	#compute: ((connection: Connection) => Promise<number | null>) | undefined;

	constructor(connection: Connection) {
		super();
		this.#connection = connection;
		this.name = `Redis memory consumption health check (${connection.connectionName})`;
	}

	/** Warn past this size — bytes, or `'100 mb'`. */
	warnWhenExceeds(value: string | number): this {
		this.#warnAt = bytesOf(value);
		return this;
	}

	/** Fail past this size — bytes, or `'120 mb'`. */
	failWhenExceeds(value: string | number): this {
		this.#failAt = bytesOf(value);
		return this;
	}

	/** Measure memory use some other way; answer `null` when it cannot be read. */
	compute(callback: (connection: Connection) => Promise<number | null>): this {
		this.#compute = callback;
		return this;
	}

	async run(): Promise<HealthResult> {
		try {
			const unreachable = await settle(this.#connection);
			if (unreachable !== undefined) return unreachable;
			const { used, masters } =
				this.#compute === undefined
					? await measureMemory(this.#connection)
					: { used: await this.#compute(this.#connection), masters: undefined };
			if (used === null || !Number.isFinite(used)) {
				return result(
					"error",
					"Check failed. Unable to get redis memory info",
					this.#connection,
				);
			}
			const meta = {
				memoryInBytes: {
					used,
					warningThreshold: this.#warnAt,
					failureThreshold: this.#failAt,
				},
				...(masters === undefined ? {} : { cluster: { masters } }),
			};
			const usage =
				masters === undefined
					? formatBytes(used)
					: `${formatBytes(used)} on the fullest of ${masters} cluster masters`;
			if (used > this.#failAt) {
				return result(
					"error",
					`Redis memory usage is ${usage}, which is above the threshold of ${formatBytes(this.#failAt)}`,
					this.#connection,
					meta,
				);
			}
			if (used > this.#warnAt) {
				return result(
					"warning",
					`Redis memory usage is ${usage}, which is above the threshold of ${formatBytes(this.#warnAt)}`,
					this.#connection,
					meta,
				);
			}
			return result(
				"ok",
				`Redis memory usage is ${usage}, which is under the defined thresholds`,
				this.#connection,
				meta,
			);
		} catch (error) {
			return failed(error, this.#connection);
		}
	}
}

/**
 * Adonis' defaults, in bytes. A check with no thresholds set must still be able
 * to fail — `Infinity` made one that always reported ok, which reads as a
 * monitored server and is worse than no check at all.
 */
const DEFAULT_WARN_BYTES = 100 * 1024 * 1024;
const DEFAULT_FAIL_BYTES = 120 * 1024 * 1024;

function bytesOf(value: string | number): number {
	const bytes = parseBytes(value);
	if (bytes === null) throw new E_INVALID_BYTES_VALUE([value]);
	return bytes;
}

/**
 * Wait for a connection to settle, and refuse to send a command on one that
 * never will.
 *
 * A check must not issue a command against a connection that is not ready.
 * ioredis does not fail such a command, it QUEUES it, and holds it for the
 * whole reconnect budget — measured at 73 seconds with the defaults, and
 * forever with `maxRetriesPerRequest: null`, which is what a queue needs. A
 * readiness probe that hangs for a minute is the outage it exists to report,
 * and it holds a request and a socket for every probe interval meanwhile.
 *
 * The shape is Adonis': wait on a connection that is still dialling, but not
 * on one that has already recorded an error, and dial once for a closed one.
 * Adonis retries that reconnect without a bound; one attempt is enough and
 * cannot loop.
 *
 * NAMED DEVIATION: a connection that was quit, or that the manager dropped,
 * is never dialled again. Upstream revives it, and since nothing tracks it
 * any more the revived socket survives shutdown and keeps the process alive.
 */
async function settle(
	connection: CheckedConnection,
): Promise<HealthResult | undefined> {
	let waited = 0;
	let reconnected = false;
	for (;;) {
		if (
			connection.isConnecting() &&
			waited < SETTLE_ATTEMPTS &&
			connection.lastError === undefined
		) {
			await delay(SETTLE_STEP_MS);
			waited++;
			continue;
		}
		if (connection.isClosed() && isRetired(connection)) {
			return result(
				"error",
				`The redis connection "${connection.connectionName}" was closed and is no longer in use`,
				connection,
			);
		}
		// `end` only: from `close` ioredis reconnects by itself, and dialling
		// as well would race its retry timer with a second socket.
		if (connection.status === "end" && !reconnected) {
			reconnected = true;
			await connection.ioConnection.connect();
			continue;
		}
		if (connection.isReady()) return undefined;
		return result(
			"error",
			"Unable to connect to the redis server",
			connection,
			connection.lastError === undefined
				? {}
				: { error: describeError(connection.lastError) },
		);
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/** A result, with the connection described the way Adonis' meta does it. */
function result(
	status: HealthStatus,
	message: string,
	connection: CheckedConnection,
	meta: Record<string, unknown> = {},
): HealthResult {
	return {
		message,
		status,
		finishedAt: new Date(),
		meta: {
			...meta,
			connection: {
				name: connection.connectionName,
				status: connection.status,
			},
		},
	};
}

/**
 * A check that threw.
 *
 * NAMED DEVIATION — upstream's `Result.failed(error)` reports the error's
 * message and puts the error object in `meta`. A health report is commonly
 * served to anyone, and that object is whatever ioredis attached: the
 * arguments of the failed command (the password of a rejected handshake),
 * the address it dialled. The report says what failed in fixed words and
 * names the error's kind; the error itself goes to the connection's logger.
 */
function failed(error: unknown, connection: CheckedConnection): HealthResult {
	return result("error", "The redis health check failed", connection, {
		error: describeError(error),
	});
}

/** A Redis reply prefix (`WRONGPASS`, `NOAUTH`) or a Node code (`ECONNREFUSED`). */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

/**
 * What a report may say about an error: its class name and a code, never its
 * message or its properties. The code is the error's own `code`, else the
 * first word of a Redis reply (`WRONGPASS invalid username-password pair`),
 * kept only when it has the shape of one.
 */
function describeError(error: unknown): { name: string; code?: string } {
	const name = error instanceof Error ? error.constructor.name : typeof error;
	const own: unknown =
		typeof error === "object" && error !== null
			? Reflect.get(error, "code")
			: undefined;
	const prefix =
		error instanceof Error ? error.message.split(" ", 1)[0] : undefined;
	const code = [own, prefix].find(
		(value): value is string =>
			typeof value === "string" && ERROR_CODE.test(value),
	);
	return code === undefined ? { name } : { name, code };
}

/**
 * The value of `field:value` in an INFO-shaped payload (INFO, CLUSTER INFO).
 *
 * Anchored on the colon, unlike Adonis, which matches the line PREFIX and so
 * would read `used_memory_rss` had Redis ever ordered the section differently.
 */
function infoField(info: string, field: string): string | undefined {
	const line = info
		.split(/\r?\n/)
		.find((entry) => entry.startsWith(`${field}:`));
	return line?.slice(field.length + 1).trim();
}

/**
 * The server's memory use: the `used_memory` of a standalone server, the
 * largest one of a cluster's masters. `null` when one cannot be read, or a
 * cluster has no master to read.
 */
async function measureMemory(
	connection: CheckedConnection,
): Promise<{ used: number | null; masters: number | undefined }> {
	if (!connection.ioConnection.isCluster) {
		return {
			used: readUsedMemory(await connection.ioConnection.info("memory")),
			masters: undefined,
		};
	}
	const masters = connection.nodes("master");
	const usages = await Promise.all(
		masters.map(async (node) => readUsedMemory(await node.info("memory"))),
	);
	const readable = usages.filter((used): used is number => used !== null);
	const all = readable.length > 0 && readable.length === usages.length;
	return { used: all ? Math.max(...readable) : null, masters: masters.length };
}

/** `used_memory:1234` out of an INFO payload. */
function readUsedMemory(info: string): number | null {
	const raw = infoField(info, "used_memory");
	if (raw === undefined) return null;
	const value = Number(raw);
	return Number.isFinite(value) ? value : null;
}

/**
 * An error result when `CLUSTER INFO` says some slots cannot be served,
 * `undefined` when the cluster serves them all. `cluster_state` alone is not
 * enough: with `cluster-require-full-coverage no` the state stays `ok` while
 * the slots of a lost master fail.
 */
function clusterDown(
	info: string,
	connection: CheckedConnection,
): HealthResult | undefined {
	const state = infoField(info, "cluster_state");
	const slotsFail = Number(infoField(info, "cluster_slots_fail"));
	if (state === "ok" && slotsFail === 0) return undefined;
	return result(
		"error",
		"The redis cluster cannot serve every key",
		connection,
		{
			cluster: {
				state: state ?? null,
				slotsFail: Number.isFinite(slotsFail) ? slotsFail : null,
			},
		},
	);
}
