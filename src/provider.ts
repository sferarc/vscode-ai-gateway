import { inflateSync, constants as zlibConstants } from "node:zlib";
import { createGatewayProvider } from "@ai-sdk/gateway";
import {
	type FilePart,
	type FinishReason,
	type ImagePart,
	jsonSchema,
	type LanguageModelUsage,
	type ModelMessage,
	streamText,
	type TextPart,
	type TextStreamPart,
	type ToolCallPart,
	type ToolResultPart,
	type ToolSet,
} from "ai";
import * as vscode from "vscode";
import {
	authentication,
	type CancellationToken,
	type LanguageModelChatInformation,
	type LanguageModelChatMessage,
	LanguageModelChatMessageRole,
	type LanguageModelChatProvider,
	LanguageModelChatToolMode,
	LanguageModelDataPart,
	type LanguageModelResponsePart,
	LanguageModelTextPart,
	LanguageModelToolCallPart,
	LanguageModelToolResultPart,
	type Progress,
	type ProvideLanguageModelChatResponseOptions,
	window,
} from "vscode";

import { VERCEL_AI_AUTH_PROVIDER_ID } from "./auth";
import {
	getConfig,
	type InferenceRegion,
	type ModelCapability,
	type ProviderSort,
	type ServiceTier,
} from "./config";
import { EXTENSION_ID } from "./constants";
import { describeGatewayError } from "./errors";
import type { LastChatRequestStore } from "./last-request";
import { extractErrorMessage, logger } from "./logger";
import { ModelsClient, ModelsFetchError } from "./models";
import type { ByokCredentials, ProviderKeyStore } from "./provider-keys";

type StreamChunk = TextStreamPart<ToolSet>;

const MIME_TYPE_PATTERN = /^[a-z]+\/[a-z0-9.+-]+$/i;

const WEB_SEARCH_TOOL = "perplexity_search";

// Finish reasons that end an answer early with no error part of their own.
function finishNote(reason: FinishReason): string | undefined {
	switch (reason) {
		case "length":
			return vscode.l10n.t(
				"The answer was cut off because it reached the model's output token limit.",
			);
		case "content-filter":
			return vscode.l10n.t(
				"The model provider's content filter stopped this answer. Rephrase the request or try another model.",
			);
		default:
			return undefined;
	}
}

function errorText(message: string): string {
	return `\n\n**${vscode.l10n.t("Error:")}** ${message}\n\n`;
}

/** The part of an authentication session the chat provider needs to talk to the gateway. */
interface ActiveSession {
	accessToken: string;
}

/** Identifies a chat request in failure logs. */
export interface ChatRequestContext {
	modelId: string;
	startedAt: number;
	/** The gateway's id for the request, which its generation lookup takes. */
	generationId?: string;
	/** An error is already in the chat, so a finish reason of `error` adds nothing. */
	errorReported?: boolean;
	/** The `providerOnly` slugs the request was sent with, which the error text names. */
	providerOnly?: string[];
	/** The pinned inference region, which the error text names. */
	inferenceRegion?: string;
	/** The excluded weight formats, which the error text names. */
	excludeQuantizations?: string[];
	/** The required capabilities, which the error text names. */
	requiredCapabilities?: string[];
}

// The gateway's docs say it tags the first content chunk, so the id is known before a mid-stream failure.
function gatewayGenerationId(chunk: StreamChunk): string | undefined {
	const metadata = "providerMetadata" in chunk ? chunk.providerMetadata : undefined;
	const id = metadata?.gateway?.generationId;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

// The gateway's docs say it sets this only for a non-standard tier, so a missing value means the default tier.
function servedServiceTier(chunk: StreamChunk): string {
	const tier =
		chunk.type === "finish-step" ? chunk.providerMetadata?.gateway?.serviceTier : undefined;
	return typeof tier === "string" && tier.length > 0 ? tier : "default";
}

function usageFields(usage: LanguageModelUsage | undefined): string[] {
	const count = (value: number | undefined) => value ?? "unknown";
	return [
		`inputTokens=${count(usage?.inputTokens)}`,
		`cacheReadTokens=${count(usage?.inputTokenDetails.cacheReadTokens)}`,
		`cacheWriteTokens=${count(usage?.inputTokenDetails.cacheWriteTokens)}`,
		`outputTokens=${count(usage?.outputTokens)}`,
		`reasoningTokens=${count(usage?.outputTokenDetails.reasoningTokens)}`,
	];
}

function defaultMaxOutputTokens(model: LanguageModelChatInformation): number | undefined {
	return model.maxOutputTokens > 0 ? model.maxOutputTokens : undefined;
}

// Callers set a limit without knowing the model, and one above its own limit can overflow the context window.
function outputTokenLimit(
	model: LanguageModelChatInformation,
	requested: unknown,
): number | undefined {
	const own = defaultMaxOutputTokens(model);
	const limit =
		typeof requested === "number" && Number.isFinite(requested)
			? Math.floor(requested)
			: Number.NaN;
	if (!(limit >= 1)) return own;
	if (own === undefined || limit <= own) return limit;
	logger.debug(`Lowering the requested output limit ${limit} to ${own} for ${model.id}`);
	return own;
}

// What VS Code's mainThreadAuthentication.ts rejects getSession with when sign-in is dismissed; AuthCancelledError uses the same name.
function isSignInCancellation(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.message === "User did not consent to login." || error.name === "Canceled";
}

function isValidMimeType(mimeType: string): boolean {
	return MIME_TYPE_PATTERN.test(mimeType);
}

type ThinkingPartConstructor = new (value: string) => LanguageModelResponsePart;

// A proposed API class, so it is missing from @types/vscode and may be missing at runtime.
function thinkingPartConstructor(): ThinkingPartConstructor | undefined {
	const ctor = (vscode as Record<string, unknown>).LanguageModelThinkingPart;
	return typeof ctor === "function" ? (ctor as ThinkingPartConstructor) : undefined;
}

function isThinkingPart(part: object): boolean {
	const ThinkingPart = thinkingPartConstructor();
	return ThinkingPart !== undefined && part instanceof ThinkingPart;
}

export class VercelAIChatModelProvider implements LanguageModelChatProvider, vscode.Disposable {
	private readonly modelInfoChangeEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this.modelInfoChangeEmitter.event;
	private readonly sessionChangeSubscription: vscode.Disposable;
	private readonly configChangeSubscription: vscode.Disposable;

	/**
	 * @param getActiveSession Resolves the session the user has made active, read straight from the
	 * authentication provider this extension registers, so requests use that session rather than
	 * whichever one VS Code happens to prefer.
	 * @param modelsClient Shared with the status tool, so both read one model list cache.
	 * @param lastRequest Shared with the status tool, which reports the last completed request's cost.
	 * @param providerKeys The user's own provider keys, sent as request-scoped BYOK credentials.
	 * @param onRequestCompleted Called after each request whose stream ended, so the credit balance can refresh.
	 */
	constructor(
		private readonly getActiveSession?: () => Promise<ActiveSession | null>,
		private readonly modelsClient = new ModelsClient(),
		private readonly lastRequest?: LastChatRequestStore,
		private readonly providerKeys?: Pick<ProviderKeyStore, "credentials">,
		private readonly onRequestCompleted?: () => void,
	) {
		this.sessionChangeSubscription = authentication.onDidChangeSessions((event) => {
			if (event.provider.id !== VERCEL_AI_AUTH_PROVIDER_ID) return;
			this.refreshModels();
		});
		// The model cache is keyed by API key only, so a list from the old endpoint would outlive the switch.
		this.configChangeSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
			if (!event.affectsConfiguration(`${EXTENSION_ID}.endpoint`)) return;
			this.refreshModels();
		});
	}

	private refreshModels(): void {
		this.modelsClient.invalidateCache();
		this.modelInfoChangeEmitter.fire();
	}

	dispose(): void {
		this.sessionChangeSubscription.dispose();
		this.configChangeSubscription.dispose();
		this.modelInfoChangeEmitter.dispose();
	}

	async provideLanguageModelChatInformation(
		options: { silent: boolean },
		_token: CancellationToken,
	): Promise<LanguageModelChatInformation[]> {
		const apiKey = await this.getApiKey(options.silent);
		if (!apiKey) {
			return [];
		}

		try {
			const models = await this.modelsClient.getModels(apiKey);
			logger.info(`Loaded ${models.length} models from Vercel AI Gateway`);
			return models;
		} catch (error) {
			logger.error("Failed to fetch models from Vercel AI Gateway", error);
			if (!options.silent) {
				this.showModelsFetchError(error).catch((notifyError: unknown) =>
					logger.error("Failed to show the model list error", notifyError),
				);
			}
			return [];
		}
	}

	private async showModelsFetchError(error: unknown): Promise<void> {
		const showLogs = vscode.l10n.t("Show Logs");
		const manageAuth = vscode.l10n.t("Manage Authentication");
		const status = error instanceof ModelsFetchError ? error.status : undefined;
		const actions = status === 401 || status === 403 ? [manageAuth, showLogs] : [showLogs];

		const choice = await window.showErrorMessage(
			vscode.l10n.t(
				"Failed to fetch models from Vercel AI Gateway: {0}",
				extractErrorMessage(error),
			),
			...actions,
		);
		if (choice === showLogs) {
			logger.show();
		} else if (choice === manageAuth) {
			await vscode.commands.executeCommand(`${EXTENSION_ID}.manage`);
		}
	}

	async provideLanguageModelChatResponse(
		model: LanguageModelChatInformation,
		chatMessages: readonly LanguageModelChatMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<LanguageModelResponsePart>,
		token: CancellationToken,
	): Promise<void> {
		logger.info(`Chat request to ${model.id} with ${chatMessages.length} messages`);
		const request: ChatRequestContext = { modelId: model.id, startedAt: Date.now() };

		const abortController = new AbortController();
		const abortSubscription = token.onCancellationRequested(() => abortController.abort());
		let responseSent = false;

		try {
			const apiKey = await this.getApiKey(false);
			if (!apiKey) {
				throw new Error(
					vscode.l10n.t(
						'Not signed in to Vercel AI Gateway. Run "{0}" to add an API key or sign in with Vercel OIDC, then send the message again.',
						vscode.l10n.t("Vercel AI Gateway: Manage Authentication"),
					),
				);
			}

			const config = getConfig();
			request.providerOnly = config.providerOnly;
			request.inferenceRegion = config.inferenceRegion;
			request.excludeQuantizations = config.excludeQuantizations;
			request.requiredCapabilities = config.requiredCapabilities;
			const gateway = createGatewayProvider({
				apiKey,
				baseURL: `${config.endpoint}/v1/ai`,
			});

			const tools = this.buildToolSet(options.tools);
			// A required tool call must reach VS Code, so the search cannot stand in for it.
			if (
				config.webSearch &&
				model.capabilities.toolCalling &&
				options.toolMode !== LanguageModelChatToolMode.Required &&
				!(WEB_SEARCH_TOOL in tools)
			) {
				tools[WEB_SEARCH_TOOL] = gateway.tools.perplexitySearch();
			}
			const toolChoice = this.getToolChoice(options.toolMode, tools);

			const { messages, instructions } = convertMessages(chatMessages, {
				pdfInput: this.modelsClient.acceptsPdf(model.id),
			});

			const response = streamText({
				model: gateway(model.id),
				messages,
				instructions,
				toolChoice,
				temperature: this.temperatureFor(model.id, options.modelOptions?.temperature),
				maxOutputTokens: outputTokenLimit(model, options.modelOptions?.maxOutputTokens),
				reasoning: config.reasoningEffort,
				tools: Object.keys(tools).length > 0 ? tools : undefined,
				providerOptions: gatewayOptions({
					autoCaching: hasCacheBreakpoint(chatMessages),
					disallowPromptTraining: config.disallowPromptTraining,
					zeroDataRetention: config.zeroDataRetention,
					sort: config.providerSort,
					order: config.providerOrder,
					only: config.providerOnly,
					tags: config.reportingTags,
					user: config.reportingUser,
					quotaEntityId: config.quotaEntity,
					models: config.fallbackModels?.filter((id) => id !== model.id),
					region: config.inferenceRegion,
					excludeQuantizations: config.excludeQuantizations,
					requiredCapabilities: config.requiredCapabilities,
					serviceTier: config.serviceTier,
					sessionAffinity: config.sessionAffinity,
					byokProviderTimeouts: config.byokProviderTimeouts,
					byok: await this.byokCredentials(model.id),
				}),
				abortSignal: abortController.signal,
				timeout: { firstChunkMs: config.timeout, chunkMs: config.timeout },
			});

			const sources = new Map<string, string | undefined>();
			let usage: LanguageModelUsage | undefined;
			let servedTier = "default";
			for await (const chunk of response.fullStream) {
				request.generationId ??= gatewayGenerationId(chunk);
				if (chunk.type === "finish") usage = chunk.totalUsage;
				if (chunk.type === "finish-step") servedTier = servedServiceTier(chunk);
				if (chunk.type === "source" && chunk.sourceType === "url") {
					if (!sources.has(chunk.url)) sources.set(chunk.url, chunk.title);
				}
				if (chunk.type === "finish" && this.reportSources(sources, progress)) {
					responseSent = true;
				}
				// streamText ends the stream with an abort part instead of throwing when a chunk timeout fires.
				if (chunk.type === "abort") {
					if (!token.isCancellationRequested && !abortController.signal.aborted) {
						logger.error("Stream aborted:", chunk.reason);
						this.reportTimeout(progress, responseSent);
					}
					return;
				}
				const emitted = this.handleStreamChunk(chunk, progress, request);
				if (emitted) responseSent = true;
			}

			if (!responseSent) {
				logger.error("Stream completed with no content");
				progress.report(
					new LanguageModelTextPart(errorText(vscode.l10n.t("No response received from model."))),
				);
			}

			const fields = [
				`model=${model.id}`,
				`generation=${request.generationId ?? "none"}`,
				...usageFields(usage),
				...(config.serviceTier
					? [`requestedTier=${config.serviceTier}`, `servedTier=${servedTier}`]
					: []),
				`elapsedMs=${Date.now() - request.startedAt}`,
			];
			logger.info(`Chat request completed: ${fields.join(" ")}`);
			if (request.generationId) {
				this.lastRequest?.record({ generationId: request.generationId, model: model.id });
			}
			this.onRequestCompleted?.();
		} catch (error) {
			if (token.isCancellationRequested || abortController.signal.aborted) {
				logger.debug("Request was cancelled");
				return;
			}

			if (this.isAbortError(error)) {
				logger.error("Exception during streaming:", error);
				this.reportTimeout(progress, responseSent);
			} else {
				this.reportError(error, progress, request);
			}
		} finally {
			abortSubscription.dispose();
		}
	}

	async provideTokenCount(
		model: LanguageModelChatInformation,
		text: string | LanguageModelChatMessage,
		_token: CancellationToken,
	): Promise<number> {
		if (typeof text === "string") {
			return Math.ceil(text.length / 4);
		}

		const tally: Tally = {
			characters: 0,
			images: 0,
			pdfPages: 0,
			pdfInput: this.modelsClient.acceptsPdf(model.id),
		};
		for (const part of text.content) {
			tallyPart(part, tally);
		}
		return (
			Math.ceil(tally.characters / 4) +
			tally.images * IMAGE_TOKENS +
			tally.pdfPages * PDF_PAGE_TOKENS +
			MESSAGE_OVERHEAD_TOKENS
		);
	}

	private buildToolSet(
		tools?: readonly { name: string; description?: string; inputSchema?: unknown }[],
	): ToolSet {
		const toolSet: ToolSet = {};
		for (const { name, description, inputSchema } of tools ?? []) {
			// ToolSet's complex union type requires a cast here; the shape is correct
			// (inputSchema from jsonSchema() satisfies Tool's FlexibleSchema requirement)
			toolSet[name] = {
				description,
				inputSchema: jsonSchema(objectSchema(name, inputSchema)),
			} as ToolSet[string];
		}
		return toolSet;
	}

	// Callers set a temperature without knowing the model, and the gateway lists models that take none.
	private temperatureFor(modelId: string, temperature: number | undefined): number | undefined {
		if (temperature === undefined || this.modelsClient.acceptsTemperature(modelId)) {
			return temperature;
		}
		logger.debug(`Dropping temperature ${temperature} for ${modelId}, which takes none`);
		return undefined;
	}

	private getToolChoice(
		toolMode: LanguageModelChatToolMode | undefined,
		tools: ToolSet,
	): "auto" | "required" | "none" {
		if (toolMode === LanguageModelChatToolMode.Required) return "required";
		if (Object.keys(tools).length === 0) return "none";
		return "auto";
	}

	// The timeout is an idle limit, so it can also fire in a pause after part of the answer streamed.
	private reportTimeout(progress: Progress<LanguageModelResponsePart>, partial: boolean): void {
		const ms = getConfig().timeout;
		const message = partial
			? vscode.l10n.t(
					"Request timed out: the model sent nothing for {0} ms, so the answer above is incomplete.",
					ms,
				)
			: vscode.l10n.t("Request timed out after {0} ms with no output from the model.", ms);
		progress.report(new LanguageModelTextPart(errorText(message)));
	}

	private isAbortError(error: unknown): boolean {
		if (!(error instanceof Error)) return false;
		return error.name === "AbortError" || error.name === "TimeoutError";
	}

	// Without the keys the gateway still serves the request, with the team's credentials.
	private async byokCredentials(modelId: string): Promise<ByokCredentials | undefined> {
		try {
			return await this.providerKeys?.credentials(modelId);
		} catch (error) {
			logger.error("Failed to read the stored provider keys", extractErrorMessage(error));
			return undefined;
		}
	}

	/**
	 * Reads the token from our own authentication provider instead of `authentication.getSession`.
	 * Sessions created through the provider interface never go through the consumer code path that
	 * records an access grant, so VS Code answers `undefined` for them when asked silently, even
	 * though this extension owns them. `authentication.getSession` is only used as a fallback to
	 * start the sign-in flow when there is no session at all.
	 */
	private async getApiKey(silent: boolean): Promise<string | undefined> {
		try {
			const session = await this.getActiveSession?.();
			if (session) {
				return session.accessToken;
			}

			if (silent) {
				return undefined;
			}

			const created = await authentication.getSession(VERCEL_AI_AUTH_PROVIDER_ID, [], {
				createIfNone: true,
			});
			return created?.accessToken;
		} catch (error) {
			if (isSignInCancellation(error)) {
				logger.info("Sign-in was cancelled");
				return undefined;
			}
			if (!silent) {
				logger.error("Failed to get authentication session:", error);
				window.showErrorMessage(
					vscode.l10n.t("Failed to authenticate with Vercel AI Gateway. Please try again."),
				);
			}
			return undefined;
		}
	}

	handleStreamChunk(
		chunk: StreamChunk,
		progress: Progress<LanguageModelResponsePart>,
		request?: ChatRequestContext,
	): boolean {
		switch (chunk.type) {
			case "text-delta": {
				if (chunk.text) {
					progress.report(new LanguageModelTextPart(chunk.text));
					return true;
				}
				return false;
			}

			case "reasoning-delta":
				return this.handleReasoningChunk(chunk.text, progress);

			case "file":
				return this.handleFileChunk(chunk.file, progress);

			case "error":
				this.reportError(chunk.error, progress, request);
				return true;

			case "tool-call": {
				// The gateway runs its own tools, so VS Code must not try to run one it does not have.
				if (chunk.providerExecuted) {
					logger.debug(`Gateway tool call: ${chunk.toolName} (${chunk.toolCallId})`);
					return false;
				}
				// Unparsable input arrives as the raw string; VS Code needs an object and answers the call itself.
				const input = isPlainObject(chunk.input) ? chunk.input : {};
				if (chunk.invalid) {
					logger.warn(
						`Invalid tool call ${chunk.toolName} (${chunk.toolCallId}): ${extractErrorMessage(chunk.error)}`,
					);
				}
				progress.report(new LanguageModelToolCallPart(chunk.toolCallId, chunk.toolName, input));
				logger.debug(`Tool call: ${chunk.toolName} (${chunk.toolCallId})`);
				return true;
			}

			case "tool-error": {
				// Tools here have no execute, so a local tool error only follows an invalid call already handed to VS Code.
				if (!chunk.providerExecuted) return false;
				logger.error(`Tool error in ${chunk.toolName}:`, chunk.error);
				this.reportError(chunk.error, progress, request);
				return true;
			}

			case "finish": {
				if (chunk.finishReason === "error") {
					return this.reportFinishError(chunk.rawFinishReason, progress, request);
				}
				const note = finishNote(chunk.finishReason);
				if (!note) return false;
				progress.report(new LanguageModelTextPart(`\n\n*${note}*`));
				return true;
			}

			// Lifecycle events — no content to emit
			case "start":
			case "start-step":
			case "finish-step":
			case "abort":
			case "text-start":
			case "text-end":
			case "reasoning-start":
			case "reasoning-end":
			case "source":
			case "tool-result":
			case "tool-input-start":
			case "tool-input-delta":
			case "tool-input-end":
			case "tool-output-denied":
				return false;

			default:
				return false;
		}
	}

	// Search models cite pages as [1], [2] in the text and send the pages only as source parts.
	private reportSources(
		sources: ReadonlyMap<string, string | undefined>,
		progress: Progress<LanguageModelResponsePart>,
	): boolean {
		const items: string[] = [];
		for (const [url, title] of sources) {
			const href = webUrl(url);
			if (!href) continue;
			const label = title?.trim() ? escapeMarkdown(title.trim()) : undefined;
			items.push(`${items.length + 1}. ${label ? `[${label}](<${href}>)` : `<${href}>`}`);
		}
		if (items.length === 0) return false;
		progress.report(
			new LanguageModelTextPart(`\n\n**${vscode.l10n.t("Sources")}**\n\n${items.join("\n")}\n`),
		);
		return true;
	}

	// Gemini ends with MALFORMED_FUNCTION_CALL as finish reason error, with no error part and often no text.
	private reportFinishError(
		rawReason: string | undefined,
		progress: Progress<LanguageModelResponsePart>,
		request?: ChatRequestContext,
	): boolean {
		if (request?.errorReported) return false;
		const reason = rawReason?.trim();
		logger.error(
			`Chat request ended with finish reason error: model=${request?.modelId ?? "unknown"} generation=${request?.generationId ?? "none"} reason=${reason || "none"}`,
		);
		const message = reason
			? vscode.l10n.t(
					"The model provider ended the answer with an error ({0}), so it is missing or incomplete. Try again or pick another model.",
					escapeMarkdown(reason),
				)
			: vscode.l10n.t(
					"The model provider ended the answer with an error, so it is missing or incomplete. Try again or pick another model.",
				);
		progress.report(new LanguageModelTextPart(errorText(message)));
		return true;
	}

	private handleReasoningChunk(
		text: string,
		progress: Progress<LanguageModelResponsePart>,
	): boolean {
		const ThinkingCtor = thinkingPartConstructor();
		if (ThinkingCtor && text) {
			progress.report(new ThinkingCtor(text));
			return true;
		}
		return false;
	}

	private handleFileChunk(
		file: { uint8Array: Uint8Array; mediaType: string },
		progress: Progress<LanguageModelResponsePart>,
	): boolean {
		const { mediaType, uint8Array: data } = file;
		if (!mediaType || !isValidMimeType(mediaType)) {
			logger.warn(`Unsupported file mime type: ${mediaType ?? "unknown"}`);
			return false;
		}

		try {
			if (mediaType.startsWith("image/")) {
				progress.report(LanguageModelDataPart.image(data, mediaType));
			} else if (mediaType === "application/json" || mediaType.endsWith("+json")) {
				const jsonValue = JSON.parse(new TextDecoder().decode(data));
				progress.report(LanguageModelDataPart.json(jsonValue, mediaType));
			} else if (mediaType.startsWith("text/")) {
				progress.report(LanguageModelDataPart.text(new TextDecoder().decode(data), mediaType));
			} else {
				progress.report(new LanguageModelDataPart(data, mediaType));
			}
			return true;
		} catch (error) {
			logger.warn("Failed to process file chunk:", error);
			return false;
		}
	}

	private reportError(
		error: unknown,
		progress: Progress<LanguageModelResponsePart>,
		request?: ChatRequestContext,
	): void {
		const { statusCode, url, isRetryable, modelNotFound, generationId, userMessage } =
			describeGatewayError(error, {
				providerOnly: request?.providerOnly,
				inferenceRegion: request?.inferenceRegion,
				excludeQuantizations: request?.excludeQuantizations,
				requiredCapabilities: request?.requiredCapabilities,
			});
		// A model the gateway dropped stays in the picker until the cached list expires.
		if (modelNotFound) this.refreshModels();
		// The error object is not logged: an APICallError carries the request body and headers.
		const fields = [
			`model=${request?.modelId ?? "unknown"}`,
			`generation=${request?.generationId ?? generationId ?? "none"}`,
			`status=${statusCode ?? "none"}`,
			`url=${url ?? "none"}`,
			`retryable=${isRetryable ?? "unknown"}`,
			`elapsedMs=${request ? Date.now() - request.startedAt : "unknown"}`,
		];
		logger.error(`Chat request failed: ${fields.join(" ")}: ${userMessage}`);
		if (request) request.errorReported = true;
		if (error instanceof Error && error.stack) logger.debug(error.stack);
		progress.report(new LanguageModelTextPart(errorText(userMessage)));
	}
}

// Message conversion utilities

interface ConvertedMessages {
	/** Conversation messages, for the `messages` field. Never contains `system` role messages. */
	messages: ModelMessage[];
	/** System prompt extracted from the messages preceding the first user message. */
	instructions: string | undefined;
}

interface ConvertOptions {
	/** Send PDF data parts as files; only for a model the gateway lists as taking PDF input. */
	pdfInput?: boolean;
}

/** @internal Exported as the seam that message conversion tests drive directly. */
export function convertMessages(
	messages: readonly LanguageModelChatMessage[],
	options: ConvertOptions = {},
): ConvertedMessages {
	const toolNameMap: Record<string, string> = {};
	for (const msg of messages) {
		for (const part of msg.content) {
			if (part instanceof LanguageModelToolCallPart) {
				toolNameMap[part.callId] = part.name;
			}
		}
	}

	const result = answerUnansweredToolCalls(
		messages
			.flatMap((msg) => convertSingleMessage(msg, toolNameMap, options))
			.filter(isValidMessage),
	);

	return extractInstructions(result);
}

const NO_TOOL_RESULT = "[No result was returned for this tool call]";

/**
 * Gives every tool call that has no result a placeholder result directly after it. The AI SDK
 * throws `MissingToolResultsError` for a call still unanswered at the next user message or at the
 * end of the prompt, which would fail this request and every later one in the same chat.
 */
function answerUnansweredToolCalls(messages: ModelMessage[]): ModelMessage[] {
	const result: ModelMessage[] = [];
	let pending = new Map<string, string>();

	const answerPending = () => {
		if (pending.size === 0) return;
		logger.warn(`No result for tool call ${[...pending.keys()].join(", ")}, sending a placeholder`);
		const placeholders: ToolResultPart[] = [...pending].map(([toolCallId, toolName]) => ({
			type: "tool-result",
			toolCallId,
			toolName,
			output: { type: "text", value: NO_TOOL_RESULT },
		}));
		const last = result.at(-1);
		if (last?.role === "tool") {
			result[result.length - 1] = { role: "tool", content: [...last.content, ...placeholders] };
		} else {
			result.push({ role: "tool", content: placeholders });
		}
		pending = new Map();
	};

	for (const msg of messages) {
		if (msg.role === "tool") {
			for (const part of msg.content) {
				if (part.type === "tool-result") pending.delete(part.toolCallId);
			}
			result.push(msg);
			continue;
		}
		answerPending();
		result.push(msg);
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (part.type === "tool-call") pending.set(part.toolCallId, part.toolName);
			}
		}
	}
	answerPending();
	return result;
}

type ContentPart = TextPart | ImagePart | FilePart | ToolCallPart;
type ToolResultOutput = ToolResultPart["output"];
type ToolResultContent = Extract<ToolResultOutput, { type: "content" }>["value"];

/**
 * Converts one VS Code message. Tool calls stay in a single assistant message alongside its text,
 * and all tool results go in a single tool message, because OpenAI-style APIs require an assistant
 * message with tool calls to be followed directly by the results for every one of them.
 */
function convertSingleMessage(
	msg: LanguageModelChatMessage,
	toolNameMap: Record<string, string>,
	options: ConvertOptions,
): ModelMessage[] {
	const role = msg.role === LanguageModelChatMessageRole.User ? "user" : "assistant";
	const parts: ContentPart[] = [];
	const toolCalls: ToolCallPart[] = [];
	const toolResults: ToolResultPart[] = [];

	for (const part of msg.content) {
		if (typeof part !== "object" || part === null) continue;
		// A thinking part has a string value too, so it must be caught before isTextPart.
		if (isThinkingPart(part)) continue;

		if (isTextPart(part)) {
			parts.push({ type: "text", text: part.value });
		} else if (part instanceof LanguageModelDataPart) {
			if (part.mimeType === CACHE_CONTROL_MIME_TYPE) continue;
			const imageType = sendableImageType(part.mimeType);
			if (imageType) {
				const base64 = Buffer.from(part.data).toString("base64");
				parts.push({ type: "image", image: `data:${imageType};base64,${base64}` });
			} else if (options.pdfInput && isPdf(part.mimeType)) {
				parts.push({
					type: "file",
					mediaType: PDF_MIME_TYPE,
					data: { type: "data", data: part.data },
				});
			} else if (isTextualMimeType(part.mimeType)) {
				parts.push({ type: "text", text: new TextDecoder().decode(part.data) });
			} else {
				logger.warn(`Unsupported message data part: ${part.mimeType}`);
				parts.push({ type: "text", text: `[Unsupported ${part.mimeType} content]` });
			}
		} else if (part instanceof LanguageModelToolCallPart) {
			const call: ToolCallPart = {
				type: "tool-call",
				toolName: part.name,
				toolCallId: part.callId,
				input: part.input,
			};
			if (role === "assistant") parts.push(call);
			else toolCalls.push(call);
		} else if (part instanceof LanguageModelToolResultPart) {
			toolResults.push(convertToolResult(part, toolNameMap, options));
		}
	}

	const message = createMessage(role, parts);
	const callMessage: ModelMessage[] =
		toolCalls.length > 0 ? [{ role: "assistant", content: toolCalls }] : [];
	const toolMessage: ModelMessage[] =
		toolResults.length > 0 ? [{ role: "tool", content: toolResults }] : [];

	// Results answer calls made earlier, so they precede this message unless it makes the calls itself.
	const results = parts.some((p) => p.type === "tool-call")
		? [message, ...toolMessage]
		: [...callMessage, ...toolMessage, message];

	const valid = results.filter(isValidMessage);
	return valid.length > 0 ? valid : [{ role, content: "" }];
}

function createMessage(role: "user" | "assistant", parts: ContentPart[]): ModelMessage {
	if (parts.every((p) => p.type === "text")) {
		return { role, content: parts.map((p) => p.text).join("") };
	}

	if (role === "user") {
		return { role, content: parts.filter((p) => p.type !== "tool-call") };
	}

	const content: Array<TextPart | ToolCallPart> = [];
	for (const part of parts) {
		const last = content.at(-1);
		if (part.type === "tool-call") {
			content.push(part);
			continue;
		}
		const text = part.type === "text" ? part.text : part.type === "image" ? "[Image]" : "[File]";
		if (last?.type === "text") last.text += text;
		else if (text.length > 0) content.push({ type: "text", text });
	}

	if (content.every((p) => p.type === "text")) {
		return { role, content: content.map((p) => p.text).join("") };
	}
	return { role, content };
}

function isTextPart(part: object): part is { value: string } {
	return "value" in part && typeof (part as { value: unknown }).value === "string";
}

function convertToolResult(
	part: LanguageModelToolResultPart,
	toolNameMap: Record<string, string>,
	options: ConvertOptions,
): ToolResultPart {
	const toolName = toolNameMap[part.callId] ?? "unknown_tool";
	if (toolName === "unknown_tool") {
		logger.warn(`Tool result references unknown callId: ${part.callId}`);
	}
	return {
		type: "tool-result",
		toolCallId: part.callId,
		toolName,
		output: convertToolResultOutput(part.content, options),
	};
}

/** Every result part yields some output, so a tool call is never left without a matching result. */
function convertToolResultOutput(
	content: readonly unknown[],
	options: ConvertOptions,
): ToolResultOutput {
	const items: ToolResultContent = [];
	const appendText = (text: string) => {
		const last = items.at(-1);
		if (last?.type === "text") last.text += text;
		else items.push({ type: "text", text });
	};

	for (const part of content) {
		if (typeof part !== "object" || part === null) {
			appendText(UNSUPPORTED_TOOL_RESULT);
		} else if (isTextPart(part)) {
			appendText(part.value);
		} else if (part instanceof LanguageModelDataPart) {
			if (part.mimeType === CACHE_CONTROL_MIME_TYPE) continue;
			const imageType = sendableImageType(part.mimeType);
			if (imageType) {
				items.push({
					type: "file",
					mediaType: imageType,
					data: { type: "data", data: part.data },
				});
			} else if (options.pdfInput && isPdf(part.mimeType)) {
				items.push({
					type: "file",
					mediaType: PDF_MIME_TYPE,
					data: { type: "data", data: part.data },
				});
			} else if (isTextualMimeType(part.mimeType)) {
				appendText(new TextDecoder().decode(part.data));
			} else {
				appendText(UNSUPPORTED_TOOL_RESULT);
			}
		} else {
			appendText(UNSUPPORTED_TOOL_RESULT);
		}
	}

	if (items.every((item) => item.type === "text")) {
		return { type: "text", value: items.map((item) => item.text).join("") };
	}
	return { type: "content", value: items };
}

const UNSUPPORTED_TOOL_RESULT = "[Unsupported tool result content]";
/** VS Code marks prompt cache breakpoints with a data part of this type; it carries no content. */
const CACHE_CONTROL_MIME_TYPE = "cache_control";

// The gateway's typed `has` omits `free`, which Vercel's model filtering docs list and the API accepts.
type GatewayHas = (Exclude<ModelCapability, "free"> | `!quantization:${string}`)[];

// The breakpoints themselves are dropped, so the gateway is asked to cache wherever the provider supports it.
function gatewayOptions(options: {
	autoCaching: boolean;
	disallowPromptTraining: boolean;
	zeroDataRetention: boolean;
	sort: ProviderSort | undefined;
	order: string[] | undefined;
	only: string[] | undefined;
	tags: string[] | undefined;
	user: string | undefined;
	quotaEntityId: string | undefined;
	models: string[] | undefined;
	region: InferenceRegion | undefined;
	excludeQuantizations: string[] | undefined;
	requiredCapabilities: ModelCapability[] | undefined;
	serviceTier: ServiceTier | undefined;
	sessionAffinity: boolean;
	byokProviderTimeouts: Record<string, number> | undefined;
	byok: ByokCredentials | undefined;
}):
	| {
			gateway: {
				caching?: "auto";
				disallowPromptTraining?: true;
				zeroDataRetention?: true;
				sort?: ProviderSort;
				order?: string[];
				only?: string[];
				tags?: string[];
				user?: string;
				quotaEntityId?: string;
				models?: string[];
				inferenceRegion?: { scope: "zone"; geoRegion: InferenceRegion };
				has?: GatewayHas;
				serviceTier?: ServiceTier;
				sessionAffinity?: false;
				providerTimeouts?: { byok: Record<string, number> };
				byok?: ByokCredentials;
			};
	  }
	| undefined {
	const {
		autoCaching,
		disallowPromptTraining,
		zeroDataRetention,
		sort,
		order,
		only,
		tags,
		user,
		quotaEntityId,
		region,
		excludeQuantizations,
		requiredCapabilities,
		serviceTier,
		sessionAffinity,
		byokProviderTimeouts,
		byok,
	} = options;
	// A list holding only the requested model has nothing to fall back to.
	const models = options.models?.length ? options.models : undefined;
	if (
		!autoCaching &&
		!disallowPromptTraining &&
		!zeroDataRetention &&
		!sort &&
		!order &&
		!only &&
		!tags &&
		!user &&
		!quotaEntityId &&
		!models &&
		!region &&
		!excludeQuantizations &&
		!requiredCapabilities &&
		!serviceTier &&
		sessionAffinity &&
		!byokProviderTimeouts &&
		!byok
	) {
		return undefined;
	}
	return {
		gateway: {
			...(autoCaching && { caching: "auto" }),
			...(disallowPromptTraining && { disallowPromptTraining: true }),
			...(zeroDataRetention && { zeroDataRetention: true }),
			...(sort && { sort }),
			...(order && { order }),
			...(only && { only }),
			...(tags && { tags }),
			...(user && { user }),
			...(quotaEntityId && { quotaEntityId }),
			...(models && { models }),
			...(region && { inferenceRegion: { scope: "zone", geoRegion: region } }),
			...((requiredCapabilities || excludeQuantizations) && {
				has: [
					...(requiredCapabilities ?? []),
					...(excludeQuantizations ?? []).map((format) => `!quantization:${format}` as const),
				] as GatewayHas,
			}),
			...(serviceTier && { serviceTier }),
			...(!sessionAffinity && { sessionAffinity: false }),
			...(byokProviderTimeouts && { providerTimeouts: { byok: byokProviderTimeouts } }),
			...(byok && { byok }),
		},
	};
}

function isCacheBreakpoint(part: unknown): boolean {
	return part instanceof LanguageModelDataPart && part.mimeType === CACHE_CONTROL_MIME_TYPE;
}

function hasCacheBreakpoint(messages: readonly LanguageModelChatMessage[]): boolean {
	return messages.some((msg) =>
		msg.content.some(
			(part) =>
				isCacheBreakpoint(part) ||
				(part instanceof LanguageModelToolResultPart && part.content.some(isCacheBreakpoint)),
		),
	);
}

function isTextualMimeType(mimeType: string): boolean {
	return (
		mimeType.startsWith("text/") ||
		mimeType === "application/json" ||
		mimeType.endsWith("+json") ||
		mimeType === "application/xml" ||
		mimeType.endsWith("+xml")
	);
}

// The image formats OpenAI and Anthropic both accept; any other image type fails the whole request.
const SENDABLE_IMAGE_TYPES: ReadonlyMap<string, string> = new Map([
	["image/png", "image/png"],
	["image/jpeg", "image/jpeg"],
	["image/jpg", "image/jpeg"],
	["image/gif", "image/gif"],
	["image/webp", "image/webp"],
]);

/** The media type to send an image data part as, or undefined when providers would reject it. */
function sendableImageType(mimeType: string): string | undefined {
	return SENDABLE_IMAGE_TYPES.get(mimeType.toLowerCase());
}

const PDF_MIME_TYPE = "application/pdf";

function isPdf(mimeType: string): boolean {
	return mimeType.toLowerCase() === PDF_MIME_TYPE;
}

// Role and message framing tokens that providers add around every message.
const MESSAGE_OVERHEAD_TOKENS = 4;
// Image cost depends on resolution and provider; this sits near the top of the common range so a
// prompt with images is overestimated rather than overflowing the context window.
const IMAGE_TOKENS = 1600;
// Anthropic's PDF docs put a page at 1,500 to 3,000 text tokens plus the page as an image.
const PDF_PAGE_TOKENS = 3000 + IMAGE_TOKENS;

interface Tally {
	characters: number;
	images: number;
	pdfPages: number;
	/** Whether PDF data parts are sent as files, so their pages count. */
	pdfInput: boolean;
}

const PDF_PAGE_OBJECT = /\/Type\s*\/Page(?![A-Za-z])/g;
// The dictionary between an object's "obj" and its "stream" keyword, and where the stream starts.
const PDF_STREAM_HEADER = /\bobj\b((?:(?!\bobj\b|\bstream\b)[\s\S])*?)\bstream\r?\n/g;
// Bounds what one object stream may inflate to, so a crafted PDF cannot exhaust memory.
const MAX_OBJECT_STREAM_BYTES = 16 * 1024 * 1024;
const pdfPageCache = new WeakMap<Uint8Array, number>();

/**
 * Page objects in the PDF, at least one: those in its plain bytes plus those in FlateDecode object
 * streams, where PDF 1.5 writers such as pdfTeX keep every page. Cached per data part, since VS
 * Code counts the same messages again on each turn.
 */
function pdfPageCount(data: Uint8Array): number {
	const cached = pdfPageCache.get(data);
	if (cached !== undefined) return cached;
	// latin1 maps each byte to one character, so string offsets are byte offsets.
	const source = new TextDecoder("latin1").decode(data);
	let pages = source.match(PDF_PAGE_OBJECT)?.length ?? 0;
	for (const header of source.matchAll(PDF_STREAM_HEADER)) {
		const dictionary = header[1] ?? "";
		if (!/\/Type\s*\/ObjStm\b/.test(dictionary) || !/\/FlateDecode\b/.test(dictionary)) continue;
		const start = header.index + header[0].length;
		const end = source.indexOf("endstream", start);
		if (end < 0) continue;
		pages += objectStreamPageCount(data.subarray(start, end));
	}
	const count = Math.max(1, pages);
	pdfPageCache.set(data, count);
	return count;
}

function objectStreamPageCount(compressed: Uint8Array): number {
	try {
		const inflated = inflateSync(compressed, {
			finishFlush: zlibConstants.Z_SYNC_FLUSH,
			maxOutputLength: MAX_OBJECT_STREAM_BYTES,
		});
		return inflated.toString("latin1").match(PDF_PAGE_OBJECT)?.length ?? 0;
	} catch {
		return 0;
	}
}

/**
 * Adds the characters and images a message part sends to the model, for token estimates. Tool
 * results carry the bulk of an agent's prompt (file contents, terminal output), so leaving them out
 * makes VS Code budget its prompt against a count far below what the gateway receives.
 */
function tallyPart(part: unknown, tally: Tally): void {
	if (typeof part !== "object" || part === null || isThinkingPart(part)) return;
	if (isTextPart(part)) {
		tally.characters += part.value.length;
	} else if (part instanceof LanguageModelToolCallPart) {
		tally.characters += part.name.length + JSON.stringify(part.input ?? {}).length;
	} else if (part instanceof LanguageModelToolResultPart) {
		for (const item of part.content) tallyPart(item, tally);
	} else if (part instanceof LanguageModelDataPart) {
		if (sendableImageType(part.mimeType)) {
			tally.images += 1;
		} else if (tally.pdfInput && isPdf(part.mimeType)) {
			tally.pdfPages += pdfPageCount(part.data);
		} else if (isTextualMimeType(part.mimeType)) {
			tally.characters += new TextDecoder().decode(part.data).length;
		}
	}
}

/** The URL normalised for a Markdown link, or undefined when it is not an http or https address. */
function webUrl(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
	} catch {
		return undefined;
	}
}

function escapeMarkdown(text: string): string {
	return text.replace(/\s+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
}

type ToolInputSchema = Parameters<typeof jsonSchema>[0];

// Anthropic and OpenAI reject tool parameters that are not an object schema, which fails the whole request.
function objectSchema(toolName: string, schema: unknown): ToolInputSchema {
	if (!isPlainObject(schema)) return { type: "object", properties: {} };
	if (schema.type !== undefined && schema.type !== "object") return schema as ToolInputSchema;
	if (schema.type === "object" && isPlainObject(schema.properties))
		return schema as ToolInputSchema;
	logger.debug(`Declaring the input schema of tool ${toolName} an object with properties`);
	const properties = isPlainObject(schema.properties) ? schema.properties : {};
	return { ...schema, type: "object", properties } as ToolInputSchema;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMessage(msg: ModelMessage): boolean {
	if (typeof msg.content === "string") return msg.content.trim().length > 0;
	return Array.isArray(msg.content) && msg.content.length > 0;
}

/**
 * Splits the system prompt out of the conversation.
 *
 * VS Code sends its instructions as assistant messages before the first user message. They cannot
 * be turned into `system` role messages and left in `messages`: the AI SDK rejects system messages
 * in the `messages` field with "System messages are not allowed in the prompt or messages fields",
 * so they have to travel in the `instructions` option instead.
 *
 * With no user message there is nothing to instruct about, so the assistant messages are left as
 * conversation rather than draining `messages` empty.
 */
function extractInstructions(messages: ModelMessage[]): ConvertedMessages {
	const cutoff = Math.max(
		messages.findIndex((msg) => msg.role === "user"),
		0,
	);

	const instructionParts: string[] = [];
	const conversation: ModelMessage[] = [];

	messages.forEach((msg, index) => {
		// Instructions require string content; anything richer stays in the conversation.
		if (index < cutoff && msg.role === "assistant" && typeof msg.content === "string") {
			instructionParts.push(msg.content);
		} else {
			conversation.push(msg);
		}
	});

	return {
		messages: conversation,
		instructions: instructionParts.length > 0 ? instructionParts.join("\n\n") : undefined,
	};
}
