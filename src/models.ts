import { type LanguageModelChatInformation, l10n } from "vscode";
import { getConfig } from "./config";
import { MODELS_CACHE_TTL_MS, MODELS_ENDPOINT } from "./constants";
import { logger } from "./logger";
import { parseModelIdentity } from "./models/identity";

const IMAGE_INPUT_TAGS = new Set(["vision", "image", "image-input", "file-input", "multimodal"]);
const TOOL_CALLING_TAGS = new Set([
	"tool-use",
	"tool_use",
	"tool-calling",
	"function_calling",
	"function-calling",
	"function_call",
	"tools",
	"json_mode",
	"json-mode",
]);
const REASONING_TAGS = new Set(["reasoning", "o1", "o3", "extended-thinking", "extended_thinking"]);
const WEB_SEARCH_TAGS = new Set(["web-search", "web_search", "search", "grounding"]);

export interface Model {
	id: string;
	object: string;
	created: number;
	owned_by: string;
	name: string;
	description: string;
	context_window: number;
	max_tokens: number;
	type?: string;
	tags?: string[];
	/** Input/output modalities, e.g. `{ input: ["text", "image"] }`. */
	modalities?: {
		input?: string[];
		output?: string[];
	};
	/** Request parameters the model accepts, e.g. `["tools", "reasoning"]`. */
	supported_parameters?: string[];
	/** Present when the model exposes configurable reasoning. */
	reasoning_options?: { type: string }[];
	/** False for models that take no temperature, such as OpenAI's reasoning models. */
	temperature?: boolean;
	/** Training data cutoff, as `YYYY-MM` or `YYYY-MM-DD`; absent for many models. */
	knowledge?: string | null;
	/** Regions with a provider for regional inference, e.g. `["eu", "us"]`; absent when the model has none. */
	regions?: string[];
	/** When the gateway deprecates the model, in milliseconds since the epoch, unlike `created`. */
	deprecated_at?: number;
	/** How many of the providers serving the model do not train on prompts: `all`, `some` or `none`. */
	no_training?: string;
	/** How many of the providers serving the model offer zero data retention: `all`, `some` or `none`. */
	zdr?: string;
	/** US dollars per token, as decimal strings. */
	pricing?: {
		input?: string;
		output?: string;
		/** Prompt size bands, cheapest first; the plain `input` is the first band's cost. */
		input_tiers?: unknown[];
		output_tiers?: unknown[];
		input_cache_read?: string;
		input_cache_read_tiers?: unknown[];
		input_cache_write?: string;
		input_cache_write_tiers?: unknown[];
	};
}

const ERROR_BODY_LIMIT = 500;

/** A failed model-list request, carrying the HTTP status when the gateway answered. */
export class ModelsFetchError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "ModelsFetchError";
	}
}

async function readBody(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch {
		return "";
	}
}

function describeErrorBody(body: string): string {
	let detail = body.trim();
	try {
		const message = (JSON.parse(body) as { error?: { message?: unknown } })?.error?.message;
		if (typeof message === "string" && message) {
			detail = message;
		}
	} catch {
		// Not JSON; keep the raw text.
	}
	return detail.length > ERROR_BODY_LIMIT ? `${detail.slice(0, ERROR_BODY_LIMIT)}...` : detail;
}

/** Whether the model picker offers this entry; the gateway also lists embedding, image, video and other models. */
export function isChatModel(model: { id?: unknown; type?: unknown }): boolean {
	// A `-batch` id only runs in the gateway's batch API, which rejects it on a synchronous request.
	if (typeof model.id === "string" && model.id.endsWith("-batch")) return false;
	return model.type === "chat" || model.type === "language" || model.type === undefined;
}

interface ModelsCache {
	apiKey: string;
	fetchedAt: number;
	models: LanguageModelChatInformation[];
}

function hasTag(tags: string[], tagSet: Set<string>): boolean {
	return tags.some((tag) => tagSet.has(tag));
}

/**
 * Capability detection prefers the structured metadata the API returns and only falls back to
 * the tag heuristics when a field is absent, since keyword matching on tags is fragile.
 * A field that is present is authoritative, including when it says the capability is missing.
 */
function detectImageInput(model: Model, tags: string[]): boolean {
	const inputModalities = model.modalities?.input;
	if (inputModalities) {
		return inputModalities.includes("image");
	}
	return hasTag(tags, IMAGE_INPUT_TAGS);
}

function detectPdfInput(model: Model): boolean {
	const inputModalities = model.modalities?.input;
	if (inputModalities) {
		return inputModalities.includes("pdf");
	}
	return (model.tags ?? []).some((tag) => tag.toLowerCase() === "file-input");
}

function detectToolCalling(model: Model, tags: string[]): boolean {
	const supportedParameters = model.supported_parameters;
	if (supportedParameters) {
		return supportedParameters.includes("tools") || supportedParameters.includes("tool_choice");
	}
	return hasTag(tags, TOOL_CALLING_TAGS);
}

function detectReasoning(model: Model, tags: string[]): boolean {
	if (model.reasoning_options?.length) {
		return true;
	}
	const supportedParameters = model.supported_parameters;
	if (supportedParameters) {
		return (
			supportedParameters.includes("reasoning") || supportedParameters.includes("include_reasoning")
		);
	}
	return hasTag(tags, REASONING_TAGS);
}

function acceptsTemperature(model: Model): boolean {
	if (typeof model.temperature === "boolean") {
		return model.temperature;
	}
	return model.supported_parameters?.includes("temperature") ?? true;
}

// Observed in milliseconds while every other gateway timestamp is in seconds, so accept either.
function deprecationDate(model: Model): string | undefined {
	const value = model.deprecated_at;
	if (typeof value !== "number" || !(value > 0)) return undefined;
	const date = new Date(value < 1e12 ? value * 1000 : value);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

// Only the date forms the gateway sends are shown, so a free-form value cannot reach the tooltip.
function knowledgeCutoff(model: Model): string | undefined {
	const value = model.knowledge;
	return typeof value === "string" && /^\d{4}-\d{2}(-\d{2})?$/.test(value) ? value : undefined;
}

// Region codes only, so a free-form value cannot reach the tooltip.
function describeRegions(model: Model): string | undefined {
	const regions = Array.isArray(model.regions)
		? model.regions.filter((region) => typeof region === "string" && /^[a-z]{2,8}$/.test(region))
		: [];
	return regions.length > 0 ? l10n.t("Regions: {0}.", regions.join(", ").toUpperCase()) : undefined;
}

function trainingPolicy(value: unknown): string | undefined {
	switch (value) {
		case "all":
			return l10n.t("no provider trains on prompts");
		case "some":
			return l10n.t("some providers may train on prompts");
		case "none":
			return l10n.t("providers may train on prompts");
		default:
			return undefined;
	}
}

function retentionPolicy(value: unknown): string | undefined {
	switch (value) {
		case "all":
			return l10n.t("zero data retention with every provider");
		case "some":
			return l10n.t("zero data retention with some providers");
		case "none":
			return l10n.t("no provider offers zero data retention");
		default:
			return undefined;
	}
}

// The gateway assumes a provider trains on prompts unless it has an agreement saying otherwise.
function describeDataPolicy(model: Model): string | undefined {
	const parts = [trainingPolicy(model.no_training), retentionPolicy(model.zdr)].filter(Boolean);
	return parts.length > 0 ? l10n.t("Data: {0}.", parts.join("; ")) : undefined;
}

const PRICE_FORMAT = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 4,
});

// Zero or missing reads as an unlisted price rather than a free model.
function perMillionTokens(perToken: unknown, tiers: unknown): string | undefined {
	const value = typeof perToken === "string" ? Number(perToken) : Number.NaN;
	if (!(value > 0) || !Number.isFinite(value)) return undefined;
	const price = PRICE_FORMAT.format(value * 1_000_000);
	return Array.isArray(tiers) && tiers.length > 1 ? `from ${price}` : price;
}

/** Prices per million tokens as the tooltip shows them; a side the gateway does not list is absent. */
export interface ModelPrice {
	input?: string;
	output?: string;
	cacheRead?: string;
	cacheWrite?: string;
}

function modelPrice(model: Model): ModelPrice {
	const pricing = model.pricing;
	return {
		input: perMillionTokens(pricing?.input, pricing?.input_tiers),
		output: perMillionTokens(pricing?.output, pricing?.output_tiers),
		cacheRead: perMillionTokens(pricing?.input_cache_read, pricing?.input_cache_read_tiers),
		cacheWrite: perMillionTokens(pricing?.input_cache_write, pricing?.input_cache_write_tiers),
	};
}

function describePricing(model: Model): string | undefined {
	const { input, output, cacheRead, cacheWrite } = modelPrice(model);
	const parts = [
		input && l10n.t("{0} per million input tokens", input),
		output && l10n.t("{0} per million output tokens", output),
		cacheRead && l10n.t("{0} per million cache read tokens", cacheRead),
		cacheWrite && l10n.t("{0} per million cache write tokens", cacheWrite),
	].filter(Boolean);
	return parts.length > 0 ? l10n.t("Price: {0}.", parts.join(", ")) : undefined;
}

/**
 * Splits the gateway's `context_window`, which covers input and output together, so that a prompt
 * filled to `maxInputTokens` still leaves room for `maxOutputTokens`. Many models report `max_tokens`
 * equal to the whole window, so the output share is capped at half of it.
 */
function splitContextWindow(
	contextWindow: number,
	maxTokens: number,
): { maxInputTokens: number; maxOutputTokens: number } {
	if (!(contextWindow > 0) || !(maxTokens > 0)) {
		return { maxInputTokens: contextWindow, maxOutputTokens: maxTokens };
	}
	const maxOutputTokens = Math.min(maxTokens, Math.floor(contextWindow / 2));
	return { maxInputTokens: contextWindow - maxOutputTokens, maxOutputTokens };
}

export class ModelsClient {
	private modelsCache?: ModelsCache;
	private inflightFetch?: { apiKey: string; promise: Promise<LanguageModelChatInformation[]> };
	private generation = 0;
	private temperatureUnsupported = new Set<string>();
	private pdfInput = new Set<string>();
	private prices = new Map<string, ModelPrice>();

	/** False only for a model the last fetched list marked as taking no temperature. */
	acceptsTemperature(modelId: string): boolean {
		return !this.temperatureUnsupported.has(modelId);
	}

	/** True only for a model the last fetched list names as taking PDF input. */
	acceptsPdf(modelId: string): boolean {
		return this.pdfInput.has(modelId);
	}

	/** The price the last fetched list gives for a chat model, or undefined for a model it did not list. */
	priceOf(modelId: string): ModelPrice | undefined {
		return this.prices.get(modelId);
	}

	invalidateCache(): void {
		this.modelsCache = undefined;
		this.inflightFetch = undefined;
		this.generation++;
	}

	async getModels(apiKey: string): Promise<LanguageModelChatInformation[]> {
		const cache = this.modelsCache;
		if (cache && cache.apiKey === apiKey && Date.now() - cache.fetchedAt < MODELS_CACHE_TTL_MS) {
			return cache.models;
		}

		if (this.inflightFetch?.apiKey === apiKey) {
			return this.inflightFetch.promise;
		}

		const generation = this.generation;
		const promise = this.fetchAndTransform(apiKey)
			.then((models) => {
				// A fetch that outlived invalidateCache belongs to the previous session.
				if (generation === this.generation) {
					this.modelsCache = { apiKey, fetchedAt: Date.now(), models };
				}
				return models;
			})
			.catch((error: unknown) => {
				const stale = this.modelsCache;
				if (generation !== this.generation || stale?.apiKey !== apiKey) {
					throw error;
				}
				logger.warn(
					`Model list refresh failed, keeping the list fetched at ${new Date(stale.fetchedAt).toISOString()}`,
					error,
				);
				return stale.models;
			})
			.finally(() => {
				if (this.inflightFetch?.promise === promise) {
					this.inflightFetch = undefined;
				}
			});
		this.inflightFetch = { apiKey, promise };

		return promise;
	}

	private async fetchAndTransform(apiKey: string): Promise<LanguageModelChatInformation[]> {
		const { endpoint, timeout } = getConfig();
		const url = `${endpoint}${MODELS_ENDPOINT}`;

		const startTime = Date.now();
		logger.info(`Fetching models from ${url}`);

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeout);
		let data: Model[];
		try {
			data = await this.fetchModels(apiKey, url, controller.signal);
		} catch (error) {
			if (controller.signal.aborted) {
				throw new ModelsFetchError(`Timed out after ${timeout} ms waiting for ${url}`);
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
		const models = this.transformToVSCodeModels(data);
		this.temperatureUnsupported = new Set(
			data.filter((model) => !acceptsTemperature(model)).map((model) => model.id),
		);
		this.pdfInput = new Set(data.filter(detectPdfInput).map((model) => model.id));
		this.prices = new Map(data.filter(isChatModel).map((model) => [model.id, modelPrice(model)]));

		logger.info(`Models fetched in ${Date.now() - startTime}ms, count: ${models.length}`);
		return models;
	}

	private async fetchModels(apiKey: string, url: string, signal: AbortSignal): Promise<Model[]> {
		const response = await fetch(url, {
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
			signal,
		});

		if (!response.ok) {
			const detail = describeErrorBody(await readBody(response));
			const statusLine = `HTTP ${response.status} ${response.statusText}`.trim();
			throw new ModelsFetchError(
				`${statusLine} from ${url}${detail ? `: ${detail}` : ""}`,
				response.status,
			);
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch (error) {
			throw new ModelsFetchError(
				`Invalid JSON from ${url}: ${error instanceof Error ? error.message : String(error)}`,
				response.status,
			);
		}

		const data = (payload as { data?: unknown } | null)?.data;
		if (!Array.isArray(data)) {
			throw new ModelsFetchError(
				`Unexpected response from ${url}: expected a "data" array of models`,
				response.status,
			);
		}
		return data as Model[];
	}

	private transformToVSCodeModels(data: Model[]): LanguageModelChatInformation[] {
		return data.filter(isChatModel).map((model) => {
			const identity = parseModelIdentity(model.id);
			const tags = (model.tags ?? []).map((tag) => tag.toLowerCase());
			const description = model.description || l10n.t("No description available.");
			const deprecated = deprecationDate(model);
			const cutoff = knowledgeCutoff(model);
			const tooltip = [
				description,
				describePricing(model),
				cutoff && l10n.t("Knowledge cutoff: {0}.", cutoff),
				describeRegions(model),
				describeDataPolicy(model),
				deprecated && l10n.t("The gateway marks this model as deprecated from {0}.", deprecated),
			].filter(Boolean);

			return {
				id: model.id,
				name: model.name,
				detail: deprecated
					? l10n.t("Vercel AI Gateway, deprecated {0}", deprecated)
					: l10n.t("Vercel AI Gateway"),
				family: identity.family,
				version: identity.version,
				...splitContextWindow(model.context_window, model.max_tokens),
				tooltip: tooltip.join("\n\n"),
				capabilities: {
					imageInput: detectImageInput(model, tags),
					toolCalling: detectToolCalling(model, tags),
					reasoning: detectReasoning(model, tags),
					// No dedicated metadata field exists yet, so tags remain the only signal.
					webSearch: hasTag(tags, WEB_SEARCH_TAGS),
				},
			};
		});
	}
}
