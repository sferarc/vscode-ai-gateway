import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getConfiguration = vi.hoisted(() =>
	vi.fn(() => ({ get: vi.fn((_: string, d: unknown) => d), inspect: vi.fn() })),
);

vi.mock("vscode", () => ({
	workspace: { getConfiguration },
	l10n: {
		t: (message: string, ...args: unknown[]) =>
			message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
	},
	EventEmitter: class {
		event = vi.fn();
		fire = vi.fn();
		dispose = vi.fn();
	},
}));

import { DEFAULT_TIMEOUT_MS, MODELS_CACHE_TTL_MS } from "./constants";
import { type Model, ModelsClient, ModelsFetchError } from "./models";

describe("ModelsClient", () => {
	let originalFetch: typeof fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("requests {endpoint}/v1/models when the endpoint setting ends with a slash", async () => {
		getConfiguration.mockReturnValueOnce({
			get: vi.fn((_: string, d: unknown) => d),
			inspect: vi.fn(() => ({ globalValue: "https://gateway.example.com//" })),
		});
		const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		await new ModelsClient().getModels("test-key");

		expect(fetchMock.mock.calls[0]?.[0]).toBe("https://gateway.example.com/v1/models");
	});

	it("parses models with correct family, version, and capabilities", async () => {
		const models: Model[] = [
			{
				id: "openai:gpt-4o-2024-11-20",
				object: "model",
				created: 0,
				owned_by: "openai",
				name: "GPT-4o",
				description: "GPT-4o",
				context_window: 128000,
				max_tokens: 4096,
				type: "chat",
				tags: ["vision", "function_calling"],
				pricing: { input: "0", output: "0" },
			},
			{
				id: "openai:o3-mini",
				object: "model",
				created: 0,
				owned_by: "openai",
				name: "o3-mini",
				description: "Reasoning",
				context_window: 32768,
				max_tokens: 4096,
				type: "chat",
				tags: ["o3", "web-search"],
				pricing: { input: "0", output: "0" },
			},
		];

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ data: models }),
		}) as unknown as typeof fetch;

		const client = new ModelsClient();
		const result = await client.getModels("test-key");

		expect(result).toHaveLength(2);
		expect(result[0]).toMatchObject({
			family: "gpt-4o",
			version: "2024-11-20",
			maxInputTokens: 123904,
			maxOutputTokens: 4096,
		});
		expect(result[0]?.capabilities).toMatchObject({ imageInput: true, toolCalling: true });
		expect(result[1]?.capabilities).toMatchObject({ reasoning: true, webSearch: true });
	});

	it("filters out non-chat models, keeps undefined type", async () => {
		const models: Model[] = [
			{
				id: "a:chat",
				object: "model",
				created: 0,
				owned_by: "a",
				name: "Chat",
				description: "",
				context_window: 1000,
				max_tokens: 100,
				type: "chat",
				tags: [],
				pricing: { input: "0", output: "0" },
			},
			{
				id: "b:embed",
				object: "model",
				created: 0,
				owned_by: "b",
				name: "Embed",
				description: "",
				context_window: 1000,
				max_tokens: 100,
				type: "embedding",
				tags: [],
				pricing: { input: "0", output: "0" },
			},
			{
				id: "c:undef",
				object: "model",
				created: 0,
				owned_by: "c",
				name: "Undef",
				description: "",
				context_window: 1000,
				max_tokens: 100,
				type: undefined as unknown as string,
				tags: [],
				pricing: { input: "0", output: "0" },
			},
		];

		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ data: models }),
		}) as unknown as typeof fetch;

		const client = new ModelsClient();
		const result = await client.getModels("test-key");

		expect(result.map((m) => m.id)).toEqual(["a:chat", "c:undef"]);
	});

	it("leaves out batch only model ids, which synchronous requests reject", async () => {
		const model = (id: string): Model => ({
			id,
			object: "model",
			created: 0,
			owned_by: "anthropic",
			name: id,
			description: "",
			context_window: 1000,
			max_tokens: 100,
			type: "language",
			pricing: { input: "0.000001", output: "0.000005" },
		});
		globalThis.fetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				data: [model("anthropic/claude-haiku-4.5"), model("anthropic/claude-haiku-4.5-batch")],
			}),
		}) as unknown as typeof fetch;

		const client = new ModelsClient();
		const result = await client.getModels("test-key");

		expect(result.map((m) => m.id)).toEqual(["anthropic/claude-haiku-4.5"]);
		expect(client.priceOf("anthropic/claude-haiku-4.5-batch")).toBeUndefined();
	});

	describe("token limits", () => {
		async function limitsOf(context_window: number, max_tokens: number) {
			const model: Model = {
				id: "vendor:model",
				object: "model",
				created: 0,
				owned_by: "vendor",
				name: "Model",
				description: "",
				context_window,
				max_tokens,
				type: "language",
				pricing: { input: "0", output: "0" },
			};
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({ data: [model] }),
			}) as unknown as typeof fetch;

			const [result] = await new ModelsClient().getModels("test-key");
			return { maxInputTokens: result?.maxInputTokens, maxOutputTokens: result?.maxOutputTokens };
		}

		it("leaves room in the context window for the output limit", async () => {
			expect(await limitsOf(400000, 128000)).toEqual({
				maxInputTokens: 272000,
				maxOutputTokens: 128000,
			});
		});

		it("caps the output share at half a window that max_tokens fills", async () => {
			expect(await limitsOf(131072, 131072)).toEqual({
				maxInputTokens: 65536,
				maxOutputTokens: 65536,
			});
			expect(await limitsOf(32768, 65535)).toEqual({
				maxInputTokens: 16384,
				maxOutputTokens: 16384,
			});
		});

		it("passes unknown limits through unchanged", async () => {
			expect(await limitsOf(0, 4096)).toEqual({ maxInputTokens: 0, maxOutputTokens: 4096 });
			expect(await limitsOf(128000, 0)).toEqual({ maxInputTokens: 128000, maxOutputTokens: 0 });
		});
	});

	describe("capability detection", () => {
		const baseModel: Model = {
			id: "vendor:model",
			object: "model",
			created: 0,
			owned_by: "vendor",
			name: "Model",
			description: "",
			context_window: 1000,
			max_tokens: 100,
			type: "language",
			pricing: { input: "0", output: "0" },
		};

		async function capabilitiesOf(model: Model) {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({ data: [model] }),
			}) as unknown as typeof fetch;

			const result = await new ModelsClient().getModels("test-key");
			return result[0]?.capabilities;
		}

		it("prefers structured fields over tags", async () => {
			const capabilities = await capabilitiesOf({
				...baseModel,
				tags: [],
				modalities: { input: ["text", "image"], output: ["text"] },
				supported_parameters: ["tools", "tool_choice", "reasoning"],
			});

			expect(capabilities).toMatchObject({
				imageInput: true,
				toolCalling: true,
				reasoning: true,
			});
		});

		it("treats a present structured field as authoritative over contradicting tags", async () => {
			const capabilities = await capabilitiesOf({
				...baseModel,
				tags: ["vision", "tool-use", "reasoning"],
				modalities: { input: ["text"], output: ["text"] },
				supported_parameters: ["max_tokens", "temperature"],
			});

			expect(capabilities).toMatchObject({
				imageInput: false,
				toolCalling: false,
				reasoning: false,
			});
		});

		it("falls back to tags when structured fields are absent", async () => {
			const capabilities = await capabilitiesOf({
				...baseModel,
				tags: ["vision", "function_calling", "o3", "web-search"],
			});

			expect(capabilities).toMatchObject({
				imageInput: true,
				toolCalling: true,
				reasoning: true,
				webSearch: true,
			});
		});

		it("detects reasoning from reasoning_options alone", async () => {
			const capabilities = await capabilitiesOf({
				...baseModel,
				tags: [],
				supported_parameters: ["max_tokens"],
				reasoning_options: [{ type: "toggle" }],
			});

			// `reasoning` is sent to VS Code but is not part of the stable `LanguageModelChatCapabilities`
			// type, so it is asserted structurally rather than read as a typed property.
			expect(capabilities).toMatchObject({ reasoning: true });
		});

		it("reads which models take a temperature from the temperature flag, then supported_parameters", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{ ...baseModel, id: "flag-false", temperature: false },
						{
							...baseModel,
							id: "flag-true",
							temperature: true,
							supported_parameters: ["max_tokens"],
						},
						{ ...baseModel, id: "params-without", supported_parameters: ["max_tokens"] },
						{ ...baseModel, id: "params-with", supported_parameters: ["temperature"] },
						{ ...baseModel, id: "no-metadata" },
					],
				}),
			}) as unknown as typeof fetch;

			const client = new ModelsClient();
			await client.getModels("test-key");

			expect(client.acceptsTemperature("flag-false")).toBe(false);
			expect(client.acceptsTemperature("flag-true")).toBe(true);
			expect(client.acceptsTemperature("params-without")).toBe(false);
			expect(client.acceptsTemperature("params-with")).toBe(true);
			expect(client.acceptsTemperature("no-metadata")).toBe(true);
			expect(client.acceptsTemperature("not-listed")).toBe(true);
		});

		it("reads which models take PDF input from their input modalities, then the file-input tag", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{ ...baseModel, id: "pdf", modalities: { input: ["text", "image", "pdf"] } },
						{ ...baseModel, id: "image-only", modalities: { input: ["text", "image"] } },
						{
							...baseModel,
							id: "modalities-win",
							tags: ["file-input"],
							modalities: { input: ["text"] },
						},
						{ ...baseModel, id: "file-input-tag", tags: ["file-input"] },
						{ ...baseModel, id: "no-metadata", tags: [] },
					],
				}),
			}) as unknown as typeof fetch;

			const client = new ModelsClient();
			await client.getModels("test-key");

			expect(client.acceptsPdf("pdf")).toBe(true);
			expect(client.acceptsPdf("image-only")).toBe(false);
			expect(client.acceptsPdf("modalities-win")).toBe(false);
			expect(client.acceptsPdf("file-input-tag")).toBe(true);
			expect(client.acceptsPdf("no-metadata")).toBe(false);
			expect(client.acceptsPdf("not-listed")).toBe(false);
		});

		it("names the deprecation date of a model the gateway marks as deprecated", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{ ...baseModel, id: "ms", description: "Fast", deprecated_at: 1794960000000 },
						{ ...baseModel, id: "seconds", deprecated_at: 1793404800 },
						{ ...baseModel, id: "current", description: "Fast" },
					],
				}),
			}) as unknown as typeof fetch;

			const [ms, seconds, current] = await new ModelsClient().getModels("test-key");

			expect(ms).toMatchObject({
				detail: "Vercel AI Gateway, deprecated 2026-11-18",
				tooltip: "Fast\n\nThe gateway marks this model as deprecated from 2026-11-18.",
			});
			expect(seconds?.detail).toBe("Vercel AI Gateway, deprecated 2026-10-31");
			expect(current).toMatchObject({ detail: "Vercel AI Gateway", tooltip: "Fast" });
		});

		it("lists the gateway's prices per million tokens in the tooltip", async () => {
			const tier = (cost: string, min: number) => ({ cost, min });
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{
							...baseModel,
							id: "priced",
							description: "Fast",
							pricing: { input: "0.000002", output: "0.00001", input_cache_read: "0.0000001" },
							deprecated_at: 1794960000000,
						},
						{
							...baseModel,
							id: "tiered",
							description: "Long",
							pricing: {
								input: "0.0000012",
								input_tiers: [tier("0.0000012", 0), tier("0.0000024", 32001)],
								output: "0.00000004",
								output_tiers: [tier("0.00000004", 0)],
								input_cache_read: "0.00000012",
								input_cache_read_tiers: [tier("0.00000012", 0), tier("0.00000024", 32001)],
								input_cache_write: "0",
							},
						},
						{
							...baseModel,
							id: "cache-only",
							description: "Cache",
							pricing: { input_cache_read: "nope", input_cache_write: "0.00000375" },
						},
						{ ...baseModel, id: "output-only", description: "Out", pricing: { output: "x" } },
						{ ...baseModel, id: "unpriced", description: "None", pricing: undefined },
					],
				}),
			}) as unknown as typeof fetch;

			const client = new ModelsClient();
			const [priced, tiered, cacheOnly, invalid, unpriced] = await client.getModels("test-key");

			expect(client.priceOf("priced")).toEqual({
				input: "$2.00",
				output: "$10.00",
				cacheRead: "$0.10",
				cacheWrite: undefined,
			});
			expect(client.priceOf("tiered")).toEqual({
				input: "from $1.20",
				output: "$0.04",
				cacheRead: "from $0.12",
				cacheWrite: undefined,
			});
			expect(client.priceOf("cache-only")).toEqual({
				input: undefined,
				output: undefined,
				cacheRead: undefined,
				cacheWrite: "$3.75",
			});
			expect(client.priceOf("unpriced")).toEqual({
				input: undefined,
				output: undefined,
				cacheRead: undefined,
				cacheWrite: undefined,
			});
			expect(client.priceOf("missing")).toBeUndefined();

			expect(priced?.tooltip).toBe(
				"Fast\n\nPrice: $2.00 per million input tokens, $10.00 per million output tokens, $0.10 per million cache read tokens.\n\nThe gateway marks this model as deprecated from 2026-11-18.",
			);
			expect(tiered?.tooltip).toBe(
				"Long\n\nPrice: from $1.20 per million input tokens, $0.04 per million output tokens, from $0.12 per million cache read tokens.",
			);
			expect(cacheOnly?.tooltip).toBe("Cache\n\nPrice: $3.75 per million cache write tokens.");
			expect(invalid?.tooltip).toBe("Out");
			expect(unpriced?.tooltip).toBe("None");
		});

		it("shows the knowledge cutoff the gateway lists in the tooltip", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{
							...baseModel,
							id: "month",
							description: "Fast",
							pricing: { input: "0.000002", output: "0.00001" },
							knowledge: "2025-04",
							deprecated_at: 1794960000000,
						},
						{ ...baseModel, id: "day", description: "Day", knowledge: "2025-02-28" },
						{ ...baseModel, id: "null", description: "Null", knowledge: null },
						{ ...baseModel, id: "free-form", description: "Text", knowledge: "early 2025" },
					],
				}),
			}) as unknown as typeof fetch;

			const [month, day, missing, freeForm] = await new ModelsClient().getModels("test-key");

			expect(month?.tooltip).toBe(
				"Fast\n\nPrice: $2.00 per million input tokens, $10.00 per million output tokens.\n\nKnowledge cutoff: 2025-04.\n\nThe gateway marks this model as deprecated from 2026-11-18.",
			);
			expect(day?.tooltip).toBe("Day\n\nKnowledge cutoff: 2025-02-28.");
			expect(missing?.tooltip).toBe("Null");
			expect(freeForm?.tooltip).toBe("Text");
		});

		it("shows the inference regions the gateway lists in the tooltip", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{
							...baseModel,
							id: "regional",
							description: "Regional",
							knowledge: "2025-04",
							regions: ["eu", "us"],
							no_training: "all",
						},
						{ ...baseModel, id: "single", description: "Single", regions: ["us"] },
						{ ...baseModel, id: "empty", description: "Empty", regions: [] },
						{ ...baseModel, id: "missing", description: "Missing" },
						{ ...baseModel, id: "invalid", description: "Invalid", regions: "eu" },
						{
							...baseModel,
							id: "mixed",
							description: "Mixed",
							regions: ["jp", 1, null, "eu-west 1", "au"],
						},
					],
				}),
			}) as unknown as typeof fetch;

			const [regional, single, empty, missing, invalid, mixed] = await new ModelsClient().getModels(
				"test-key",
			);

			expect(regional?.tooltip).toBe(
				"Regional\n\nKnowledge cutoff: 2025-04.\n\nRegions: EU, US.\n\nData: no provider trains on prompts.",
			);
			expect(single?.tooltip).toBe("Single\n\nRegions: US.");
			expect(empty?.tooltip).toBe("Empty");
			expect(missing?.tooltip).toBe("Missing");
			expect(invalid?.tooltip).toBe("Invalid");
			expect(mixed?.tooltip).toBe("Mixed\n\nRegions: JP, AU.");
		});

		it("says whether the providers may train on prompts or retain data", async () => {
			globalThis.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					data: [
						{
							...baseModel,
							id: "strict",
							description: "Strict",
							knowledge: "2025-04",
							no_training: "all",
							zdr: "all",
							deprecated_at: 1794960000000,
						},
						{ ...baseModel, id: "mixed", description: "Mixed", no_training: "some", zdr: "some" },
						{ ...baseModel, id: "open", description: "Open", no_training: "none", zdr: "none" },
						{ ...baseModel, id: "half", description: "Half", no_training: "all", zdr: "maybe" },
						{
							...baseModel,
							id: "unknown",
							description: "Unknown",
							no_training: "toString",
							zdr: 1,
						},
						{ ...baseModel, id: "missing", description: "Missing" },
					],
				}),
			}) as unknown as typeof fetch;

			const [strict, mixed, open, half, unknown, missing] = await new ModelsClient().getModels(
				"test-key",
			);

			expect(strict?.tooltip).toBe(
				"Strict\n\nKnowledge cutoff: 2025-04.\n\nData: no provider trains on prompts; zero data retention with every provider.\n\nThe gateway marks this model as deprecated from 2026-11-18.",
			);
			expect(mixed?.tooltip).toBe(
				"Mixed\n\nData: some providers may train on prompts; zero data retention with some providers.",
			);
			expect(open?.tooltip).toBe(
				"Open\n\nData: providers may train on prompts; no provider offers zero data retention.",
			);
			expect(half?.tooltip).toBe("Half\n\nData: no provider trains on prompts.");
			expect(unknown?.tooltip).toBe("Unknown");
			expect(missing?.tooltip).toBe("Missing");
		});

		it("keeps using tags for web search, which has no structured field", async () => {
			const capabilities = await capabilitiesOf({
				...baseModel,
				tags: ["web-search"],
				modalities: { input: ["text"], output: ["text"] },
				supported_parameters: ["max_tokens"],
			});

			expect(capabilities).toMatchObject({ webSearch: true });
		});
	});
});

describe("models cache", () => {
	interface PendingFetch {
		authorization: string | undefined;
		resolve: (modelIds: string[]) => void;
		reject: (status: number) => void;
	}

	let originalFetch: typeof fetch;
	let pending: PendingFetch[];

	function chatModel(id: string): Model {
		return {
			id,
			object: "model",
			created: 0,
			owned_by: "a",
			name: id,
			description: "",
			context_window: 1000,
			max_tokens: 100,
			type: "chat",
			pricing: { input: "0", output: "0" },
		};
	}

	function ids(models: { id: string }[]): string[] {
		return models.map((model) => model.id);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		originalFetch = globalThis.fetch;
		pending = [];
		globalThis.fetch = vi.fn(
			(_url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) =>
				new Promise((resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
					pending.push({
						authorization: init?.headers?.Authorization,
						resolve: (modelIds) =>
							resolve({ ok: true, json: async () => ({ data: modelIds.map(chatModel) }) }),
						reject: (status) => resolve({ ok: false, status, statusText: "Error" }),
					});
				}),
		) as unknown as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.useRealTimers();
	});

	it("shares one fetch between concurrent calls with the same key", async () => {
		const client = new ModelsClient();
		const first = client.getModels("keyA");
		const second = client.getModels("keyA");

		expect(pending).toHaveLength(1);
		pending[0]?.resolve(["a:one"]);

		expect(ids(await first)).toEqual(["a:one"]);
		expect(ids(await second)).toEqual(["a:one"]);
	});

	it("serves a fresh cache without fetching and refetches once it expires", async () => {
		const client = new ModelsClient();
		const initial = client.getModels("keyA");
		pending[0]?.resolve(["a:one"]);
		await initial;

		vi.advanceTimersByTime(MODELS_CACHE_TTL_MS - 1);
		expect(ids(await client.getModels("keyA"))).toEqual(["a:one"]);
		expect(pending).toHaveLength(1);

		vi.advanceTimersByTime(1);
		const refetch = client.getModels("keyA");
		expect(pending).toHaveLength(2);
		pending[1]?.resolve(["a:two"]);
		expect(ids(await refetch)).toEqual(["a:two"]);
	});

	it("does not cache a failed fetch", async () => {
		const client = new ModelsClient();
		const failed = client.getModels("keyA");
		pending[0]?.reject(500);
		await expect(failed).rejects.toThrow("HTTP 500");

		const retry = client.getModels("keyA");
		expect(pending).toHaveLength(2);
		pending[1]?.resolve(["a:one"]);
		expect(ids(await retry)).toEqual(["a:one"]);
	});

	it("does not let a fetch started before invalidateCache populate the cache", async () => {
		const client = new ModelsClient();
		const stale = client.getModels("keyA");

		client.invalidateCache();
		pending[0]?.resolve(["old:model"]);
		await stale;

		const fresh = client.getModels("keyA");
		expect(pending).toHaveLength(2);
		pending[1]?.resolve(["new:model"]);
		expect(ids(await fresh)).toEqual(["new:model"]);
	});

	it("gives up on a gateway that does not answer within the timeout setting", async () => {
		const client = new ModelsClient();
		const hanging = client.getModels("keyA");
		const outcome = expect(hanging).rejects.toThrow(
			`Timed out after ${DEFAULT_TIMEOUT_MS} ms waiting for https://ai-gateway.vercel.sh/v1/models`,
		);

		await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
		await outcome;

		const retry = client.getModels("keyA");
		expect(pending).toHaveLength(2);
		pending[1]?.resolve(["a:one"]);
		expect(ids(await retry)).toEqual(["a:one"]);
	});

	it("keeps serving the last good list when a refresh fails", async () => {
		const client = new ModelsClient();
		const initial = client.getModels("keyA");
		pending[0]?.resolve(["a:one"]);
		await initial;

		vi.advanceTimersByTime(MODELS_CACHE_TTL_MS);
		const refresh = client.getModels("keyA");
		pending[1]?.reject(503);
		expect(ids(await refresh)).toEqual(["a:one"]);

		const next = client.getModels("keyA");
		expect(pending).toHaveLength(3);
		pending[2]?.resolve(["a:two"]);
		expect(ids(await next)).toEqual(["a:two"]);
	});

	it("does not serve another key's or a previous session's list when a fetch fails", async () => {
		const client = new ModelsClient();
		const initial = client.getModels("keyA");
		pending[0]?.resolve(["a:one"]);
		await initial;

		const otherKey = client.getModels("keyB");
		pending[1]?.reject(503);
		await expect(otherKey).rejects.toThrow("HTTP 503");

		client.invalidateCache();
		const afterSwitch = client.getModels("keyA");
		pending[2]?.reject(503);
		await expect(afterSwitch).rejects.toThrow("HTTP 503");
	});

	it("does not hand one key's in-flight fetch to a call with another key", async () => {
		const client = new ModelsClient();
		const forA = client.getModels("keyA");
		const forB = client.getModels("keyB");

		expect(pending).toHaveLength(2);
		expect(pending[1]?.authorization).toBe("Bearer keyB");
		pending[1]?.resolve(["b:model"]);
		pending[0]?.resolve(["a:model"]);

		expect(ids(await forB)).toEqual(["b:model"]);
		expect(ids(await forA)).toEqual(["a:model"]);
	});

	describe("fetch failures", () => {
		function mockResponse(response: Partial<Response>) {
			globalThis.fetch = vi.fn().mockResolvedValue(response) as unknown as typeof fetch;
		}

		it("names the endpoint, status and gateway error message for a non-ok JSON reply", async () => {
			mockResponse({
				ok: false,
				status: 401,
				statusText: "Unauthorized",
				text: async () => JSON.stringify({ error: { message: "Invalid API key" } }),
			});

			const error = await new ModelsClient().getModels("bad-key").catch((e: unknown) => e);

			expect(error).toBeInstanceOf(ModelsFetchError);
			expect((error as ModelsFetchError).status).toBe(401);
			expect((error as Error).message).toBe(
				"HTTP 401 Unauthorized from https://ai-gateway.vercel.sh/v1/models: Invalid API key",
			);
		});

		it("includes a truncated raw body for a non-ok reply that is not JSON", async () => {
			mockResponse({
				ok: false,
				status: 502,
				statusText: "Bad Gateway",
				text: async () => `<html>${"x".repeat(1000)}</html>`,
			});

			const error = (await new ModelsClient().getModels("key").catch((e: unknown) => e)) as Error;

			expect(error.message).toContain("HTTP 502 Bad Gateway from https://ai-gateway.vercel.sh");
			expect(error.message).toContain("<html>xxx");
			expect(error.message.endsWith("...")).toBe(true);
			expect(error.message.length).toBeLessThan(700);
		});

		it("reports a successful reply whose body is not JSON", async () => {
			mockResponse({
				ok: true,
				status: 200,
				json: async () => {
					throw new SyntaxError("Unexpected token '<'");
				},
			});

			await expect(new ModelsClient().getModels("key")).rejects.toThrow(
				/Invalid JSON from https:\/\/ai-gateway\.vercel\.sh\/v1\/models: Unexpected token/,
			);
		});

		it("reports a reply without a data array instead of returning undefined", async () => {
			mockResponse({ ok: true, status: 200, json: async () => ({ models: [] }) });

			await expect(new ModelsClient().getModels("key")).rejects.toThrow(/expected a "data" array/);
		});

		it("does not cache a failure", async () => {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
				.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });
			globalThis.fetch = fetchMock as unknown as typeof fetch;

			const client = new ModelsClient();
			await expect(client.getModels("key")).rejects.toThrow();
			await expect(client.getModels("key")).resolves.toEqual([]);
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});
	});
});
