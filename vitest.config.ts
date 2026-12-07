import { configDefaults, defineConfig } from "vitest/config";

// The *.integration suites need a Redis server of their own on
// REDIS_TEST_URL. In CI they are always loaded and refuse to run without one
// (tests/_support/redisTestUrl.ts). Elsewhere, with no URL, they are left out
// of the run and said so, rather than failing on a server nobody started or
// being reported as skipped. The unit suites alone stay above the floor below.
const redisSuites = "tests/*.integration.test.ts";
const withoutRedis =
	(process.env.REDIS_TEST_URL ?? "").trim() === "" &&
	process.env.CI === undefined;
if (withoutRedis) {
	console.warn(
		`[quasar] REDIS_TEST_URL is not set: ${redisSuites} do not run. Start a Redis of its own and set it to run them.`,
	);
}

export default defineConfig({
	test: {
		exclude: withoutRedis
			? [...configDefaults.exclude, redisSuites]
			: configDefaults.exclude,
		coverage: {
			provider: "v8",
			include: ["src/**"],
			exclude: ["src/**/*.d.ts"],
			reporter: ["text-summary", "json-summary"],
			thresholds: {
				lines: 85,
				statements: 85,
				branches: 80,
				functions: 85,
			},
		},
	},
});
