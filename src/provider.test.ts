import { deflateSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelChatMessage } from "vscode";
import { AuthCancelledError } from "./errors";
import { convertMessages, VercelAIChatModelProvider } from "./provider";

const AUTH_FAILED = "Failed to authenticate with Vercel AI Gateway. Please try again.";
const NOT_SIGNED_IN =
	'Not signed in to Vercel AI Gateway. Run "Vercel AI Gateway: Manage Authentication" to add an API key or sign in with Vercel OIDC, then send the message again.';

const hoisted = vi.hoisted(() => {
	class MockEventEmitter {
		event = vi.fn();
		fire = vi.fn();
		dispose = vi.fn();
	}

	class MockLanguageModelTextPart {
		constructor(public value: string) {}
	}

	class MockLanguageModelToolCallPart {
		constructor(
			public callId: string,
			public name: string,
			public input: unknown,
		) {}
	}

	class MockLanguageModelToolResultPart {
		constructor(
			public callId: string,
			public content: unknown[],
		) {}
	}

	class MockLanguageModelDataPart {
		constructor(
			public data: Uint8Array,
			public mimeType: string,
		) {}
		static image(data: Uint8Array, mimeType: string) {
			return new MockLanguageModelDataPart(data, mimeType);
		}
		static text(value: string, mimeType: string) {
			return new MockLanguageModelDataPart(new TextEncoder().encode(value), mimeType);
		}
		static json(value: unknown, mimeType = "application/json") {
			return new MockLanguageModelDataPart(
				new TextEncoder().encode(JSON.stringify(value)),
				mimeType,
			);
		}
	}

	class MockLanguageModelThinkingPart {
		constructor(public value: string | string[]) {}
	}

	return {
		MockEventEmitter,
		mockGetConfiguration: vi.fn(),
		mockAcceptsTemperature: vi.fn((_modelId: string) => true),
		mockAcceptsPdf: vi.fn((_modelId: string) => false),
		MockLanguageModelTextPart,
		MockLanguageModelToolCallPart,
		MockLanguageModelToolResultPart,
		MockLanguageModelDataPart,
		MockLanguageModelThinkingPart,
	};
});

vi.mock("vscode", () => ({
	EventEmitter: hoisted.MockEventEmitter,
	l10n: {
		t: (message: string, ...args: unknown[]) =>
			message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
	},
	authentication: { getSession: vi.fn(), onDidChangeSessions: vi.fn(() => ({ dispose: vi.fn() })) },
	commands: { executeCommand: vi.fn() },
	window: {
		showErrorMessage: vi.fn(),
		createOutputChannel: vi.fn(() => ({ appendLine: vi.fn(), show: vi.fn(), dispose: vi.fn() })),
	},
	workspace: {
		getConfiguration: hoisted.mockGetConfiguration,
		onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
	},
	LanguageModelTextPart: hoisted.MockLanguageModelTextPart,
	LanguageModelToolCallPart: hoisted.MockLanguageModelToolCallPart,
	LanguageModelToolResultPart: hoisted.MockLanguageModelToolResultPart,
	LanguageModelDataPart: hoisted.MockLanguageModelDataPart,
	LanguageModelThinkingPart: hoisted.MockLanguageModelThinkingPart,
	LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
	LanguageModelChatToolMode: { Auto: "auto", Required: "required" },
}));

vi.mock("./auth", () => ({ VERCEL_AI_AUTH_PROVIDER_ID: "vercelAiGateway" }));
vi.mock("@ai-sdk/gateway", async (importOriginal) => ({
	...(await importOriginal<typeof import("@ai-sdk/gateway")>()),
	createGatewayProvider: vi.fn(() =>
		Object.assign(() => ({}), {
			tools: { perplexitySearch: () => ({ type: "provider", id: "gateway.perplexity_search" }) },
		}),
	),
}));
vi.mock("ai", async (importOriginal) => ({
	...(await importOriginal<typeof import("ai")>()),
	jsonSchema: vi.fn((schema) => schema),
	streamText: vi.fn(),
}));
vi.mock("./models", () => ({
	ModelsFetchError: class extends Error {
		constructor(
			message: string,
			readonly status?: number,
		) {
			super(message);
		}
	},
	ModelsClient: class {
		getModels = vi.fn();
		invalidateCache = vi.fn();
		acceptsTemperature = hoisted.mockAcceptsTemperature;
		acceptsPdf = hoisted.mockAcceptsPdf;
	},
}));

function createProvider() {
	return new VercelAIChatModelProvider();
}

describe("session change refresh", () => {
	it("invalidates cache and fires model info change when our auth provider's sessions change", async () => {
		const vscode = await import("vscode");
		const onDidChangeSessions = vscode.authentication.onDidChangeSessions as unknown as ReturnType<
			typeof vi.fn
		>;
		onDidChangeSessions.mockClear();

		const provider = createProvider();
		const fireSpy = vi.spyOn(
			(provider as unknown as { modelInfoChangeEmitter: { fire: () => void } })
				.modelInfoChangeEmitter,
			"fire",
		);
		const invalidateSpy = vi.spyOn(
			(provider as unknown as { modelsClient: { invalidateCache: () => void } }).modelsClient,
			"invalidateCache",
		);

		const handler = onDidChangeSessions.mock.calls.at(-1)?.[0] as (event: {
			provider: { id: string };
		}) => void;
		expect(handler).toBeTypeOf("function");

		handler({ provider: { id: "vercelAiGateway" } });
		expect(invalidateSpy).toHaveBeenCalledTimes(1);
		expect(fireSpy).toHaveBeenCalledTimes(1);

		handler({ provider: { id: "github" } });
		expect(invalidateSpy).toHaveBeenCalledTimes(1);
		expect(fireSpy).toHaveBeenCalledTimes(1);
	});

	it("invalidates cache and fires model info change when the endpoint setting changes", async () => {
		const vscode = await import("vscode");
		const onDidChangeConfiguration = vi.mocked(vscode.workspace.onDidChangeConfiguration);
		onDidChangeConfiguration.mockClear();

		const provider = createProvider();
		const fireSpy = vi.spyOn(
			(provider as unknown as { modelInfoChangeEmitter: { fire: () => void } })
				.modelInfoChangeEmitter,
			"fire",
		);
		const invalidateSpy = vi.spyOn(
			(provider as unknown as { modelsClient: { invalidateCache: () => void } }).modelsClient,
			"invalidateCache",
		);

		const handler = onDidChangeConfiguration.mock.calls.at(-1)?.[0] as unknown as (event: {
			affectsConfiguration: (section: string) => boolean;
		}) => void;
		expect(handler).toBeTypeOf("function");

		handler({ affectsConfiguration: (section) => section === "vercelAiGateway.timeout" });
		expect(invalidateSpy).not.toHaveBeenCalled();
		expect(fireSpy).not.toHaveBeenCalled();

		handler({ affectsConfiguration: (section) => section === "vercelAiGateway.endpoint" });
		expect(invalidateSpy).toHaveBeenCalledTimes(1);
		expect(fireSpy).toHaveBeenCalledTimes(1);
	});

	it("stops listening for setting changes when disposed", async () => {
		const vscode = await import("vscode");
		const onDidChangeConfiguration = vi.mocked(vscode.workspace.onDidChangeConfiguration);
		const subscription = { dispose: vi.fn() };
		onDidChangeConfiguration.mockReturnValueOnce(subscription);

		createProvider().dispose();

		expect(subscription.dispose).toHaveBeenCalledTimes(1);
	});
});

describe("active session", () => {
	async function mockedGetSession() {
		const vscode = await import("vscode");
		const getSession = vi.mocked(vscode.authentication.getSession);
		getSession.mockClear();
		getSession.mockResolvedValue({ accessToken: "created" } as never);
		return getSession;
	}

	it("reads the token from our own auth provider instead of authentication.getSession", async () => {
		const getSession = await mockedGetSession();
		const provider = new VercelAIChatModelProvider(async () => ({ accessToken: "active" }));
		const getModels = vi.spyOn(
			(provider as unknown as { modelsClient: { getModels: (key: string) => unknown } })
				.modelsClient,
			"getModels",
		);

		await provider.provideLanguageModelChatInformation({ silent: true }, {} as never);

		expect(getModels).toHaveBeenCalledWith("active");
		expect(getSession).not.toHaveBeenCalled();
	});

	it("stays silent when there is no session and silent mode is requested", async () => {
		const getSession = await mockedGetSession();
		const provider = new VercelAIChatModelProvider(async () => null);

		const models = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			{} as never,
		);

		expect(models).toEqual([]);
		expect(getSession).not.toHaveBeenCalled();
	});

	it("asks VS Code to start sign-in when there is no session and prompting is allowed", async () => {
		const getSession = await mockedGetSession();
		const provider = new VercelAIChatModelProvider(async () => null);
		const getModels = vi.spyOn(
			(provider as unknown as { modelsClient: { getModels: (key: string) => unknown } })
				.modelsClient,
			"getModels",
		);

		await provider.provideLanguageModelChatInformation({ silent: false }, {} as never);

		expect(getSession).toHaveBeenCalledWith("vercelAiGateway", [], { createIfNone: true });
		expect(getModels).toHaveBeenCalledWith("created");
	});
	describe("sign-in fallback", () => {
		const TOKEN = "tok_secret_value";

		async function setup(getActiveSession: () => Promise<{ accessToken: string } | null>) {
			hoisted.mockGetConfiguration.mockReturnValue({
				get: (_: string, d?: unknown) => d,
				inspect: () => undefined,
			});
			const vscode = await import("vscode");
			const getSession = vi.mocked(vscode.authentication.getSession);
			getSession.mockReset();
			const showErrorMessage = vi.mocked(vscode.window.showErrorMessage);
			showErrorMessage.mockClear();
			const { createGatewayProvider } = await import("@ai-sdk/gateway");
			const gateway = vi.mocked(createGatewayProvider);
			gateway.mockClear();
			const { streamText } = await import("ai");
			const stream = vi.mocked(streamText);
			stream.mockClear();
			const { logger } = await import("./logger");
			const logs = (["error", "warn", "info", "debug"] as const).map((level) =>
				vi
					.spyOn(logger, level)
					.mockClear()
					.mockImplementation(() => {}),
			);
			const provider = new VercelAIChatModelProvider(getActiveSession);
			const getModels = vi.spyOn(
				(provider as unknown as { modelsClient: { getModels: (key: string) => unknown } })
					.modelsClient,
				"getModels",
			);
			return {
				provider,
				getSession,
				showErrorMessage,
				gateway,
				stream,
				getModels,
				logged: () => logs.flatMap((spy) => spy.mock.calls),
				errorLog: logs[0],
				infoLog: logs[2],
			};
		}

		function expectNoTokenLogged(calls: unknown[][]) {
			for (const args of calls) {
				for (const arg of args) {
					const text = arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg);
					expect(text).not.toContain(TOKEN);
					expect(JSON.stringify(arg) ?? "").not.toContain(TOKEN);
				}
			}
		}

		async function chat(provider: VercelAIChatModelProvider) {
			const report = vi.fn();
			await provider.provideLanguageModelChatResponse(
				{ id: "openai/gpt-4o" } as never,
				[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
				{} as never,
				{ report },
				{
					isCancellationRequested: false,
					onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
				} as never,
			);
			return report.mock.calls.map(([part]) => (part as { value: string }).value).join("");
		}

		const secretStorageFailure = () => Promise.reject(new Error("SecretStorage unavailable"));

		it("returns no models and stays quiet when reading the session fails silently", async () => {
			const t = await setup(secretStorageFailure);

			const models = await t.provider.provideLanguageModelChatInformation(
				{ silent: true },
				{} as never,
			);

			expect(models).toEqual([]);
			expect(t.getModels).not.toHaveBeenCalled();
			expect(t.getSession).not.toHaveBeenCalled();
			expect(t.showErrorMessage).not.toHaveBeenCalled();
			expect(t.errorLog).not.toHaveBeenCalled();
		});

		it("logs and shows AUTH_FAILED when reading the session fails and prompting is allowed", async () => {
			const t = await setup(secretStorageFailure);

			const models = await t.provider.provideLanguageModelChatInformation(
				{ silent: false },
				{} as never,
			);

			expect(models).toEqual([]);
			expect(t.getSession).not.toHaveBeenCalled();
			expect(t.errorLog).toHaveBeenCalledWith(
				"Failed to get authentication session:",
				expect.objectContaining({ message: "SecretStorage unavailable" }),
			);
			expect(t.showErrorMessage).toHaveBeenCalledWith(AUTH_FAILED);
		});

		it("shows no error toast when the user declines the sign-in prompt", async () => {
			const t = await setup(async () => null);
			t.getSession.mockRejectedValue(new Error("User did not consent to login."));

			const models = await t.provider.provideLanguageModelChatInformation(
				{ silent: false },
				{} as never,
			);

			expect(models).toEqual([]);
			expect(t.showErrorMessage).not.toHaveBeenCalled();
			expect(t.errorLog).not.toHaveBeenCalled();
		});

		it("shows no error toast when VS Code cancels the sign-in", async () => {
			const t = await setup(async () => null);
			const cancelled = new Error("Canceled");
			cancelled.name = "Canceled";
			t.getSession.mockRejectedValue(cancelled);

			await t.provider.provideLanguageModelChatInformation({ silent: false }, {} as never);

			expect(t.showErrorMessage).not.toHaveBeenCalled();
			expect(t.errorLog).not.toHaveBeenCalled();
		});

		it("logs a dismissed sign-in picker at info after VS Code relays it to getSession", async () => {
			const t = await setup(async () => null);
			// VS Code 1.137.0 rpcProtocol.ts _receiveReplyErr rebuilds a relayed error from name, message and stack only.
			const thrown = new AuthCancelledError("API key required");
			const relayed = Object.assign(new Error(), { name: thrown.name, message: thrown.message });
			t.getSession.mockRejectedValue(relayed);

			await t.provider.provideLanguageModelChatInformation({ silent: false }, {} as never);

			expect(t.infoLog).toHaveBeenCalledWith("Sign-in was cancelled");
			expect(t.showErrorMessage).not.toHaveBeenCalled();
			expect(t.errorLog).not.toHaveBeenCalled();
		});

		it("still shows AUTH_FAILED when sign-in fails for another reason", async () => {
			const t = await setup(async () => null);
			t.getSession.mockRejectedValue(new Error("Dynamic authentication provider not found"));

			await t.provider.provideLanguageModelChatInformation({ silent: false }, {} as never);

			expect(t.errorLog).toHaveBeenCalledWith(
				"Failed to get authentication session:",
				expect.any(Error),
			);
			expect(t.showErrorMessage).toHaveBeenCalledWith(AUTH_FAILED);
		});

		it("returns no models without a toast when sign-in resolves no session", async () => {
			const t = await setup(async () => null);
			t.getSession.mockResolvedValue(undefined as never);

			const models = await t.provider.provideLanguageModelChatInformation(
				{ silent: false },
				{} as never,
			);

			expect(models).toEqual([]);
			expect(t.getModels).not.toHaveBeenCalled();
			expect(t.showErrorMessage).not.toHaveBeenCalled();
		});

		it("returns no models without fetching when silent and signed out", async () => {
			const t = await setup(async () => null);

			const models = await t.provider.provideLanguageModelChatInformation(
				{ silent: true },
				{} as never,
			);

			expect(models).toEqual([]);
			expect(t.getModels).not.toHaveBeenCalled();
			expect(t.getSession).not.toHaveBeenCalled();
		});

		it("tells a signed-out chat to run Manage Authentication and makes no gateway request", async () => {
			const t = await setup(async () => null);
			t.getSession.mockResolvedValue(undefined as never);

			const output = await chat(t.provider);

			expect(output).toContain(`**Error:** ${NOT_SIGNED_IN}`);
			expect(output).toContain('Run "Vercel AI Gateway: Manage Authentication"');
			expect(output).not.toContain("API key not found");
			expect(t.gateway).not.toHaveBeenCalled();
			expect(t.stream).not.toHaveBeenCalled();
			expect(t.showErrorMessage).not.toHaveBeenCalled();
		});

		it("reports a missing key without a toast when the user cancels sign-in from a chat", async () => {
			const t = await setup(async () => null);
			t.getSession.mockRejectedValue(new Error("User did not consent to login."));

			const output = await chat(t.provider);

			expect(output).toContain(`**Error:** ${NOT_SIGNED_IN}`);
			expect(t.gateway).not.toHaveBeenCalled();
			expect(t.stream).not.toHaveBeenCalled();
			expect(t.showErrorMessage).not.toHaveBeenCalled();
		});

		it("never logs the access token on the sign-in paths", async () => {
			const fromSession = await setup(async () => ({ accessToken: TOKEN }));
			fromSession.getModels.mockRejectedValue(new Error("gateway down"));
			await fromSession.provider.provideLanguageModelChatInformation(
				{ silent: false },
				{} as never,
			);
			expectNoTokenLogged(fromSession.logged());

			const created = await setup(async () => null);
			created.getSession.mockResolvedValue({ accessToken: TOKEN } as never);
			created.stream.mockReturnValue({ fullStream: [] } as never);
			await chat(created.provider);
			expectNoTokenLogged(created.logged());
			expect(created.gateway).toHaveBeenCalledWith(expect.objectContaining({ apiKey: TOKEN }));
		});
	});
});

describe("model list failures", () => {
	async function setup(error: Error, choice?: string) {
		const vscode = await import("vscode");
		const showErrorMessage = vi.mocked(vscode.window.showErrorMessage);
		showErrorMessage.mockReset();
		showErrorMessage.mockResolvedValue(choice as never);
		const executeCommand = vi.mocked(vscode.commands.executeCommand);
		executeCommand.mockReset();
		const { logger } = await import("./logger");
		const showLogs = vi.spyOn(logger, "show").mockImplementation(() => {});
		showLogs.mockClear();

		const provider = new VercelAIChatModelProvider(async () => ({ accessToken: "key" }));
		vi.mocked(
			(provider as unknown as { modelsClient: { getModels: (key: string) => unknown } })
				.modelsClient.getModels,
		).mockRejectedValue(error);
		return { provider, showErrorMessage, executeCommand, showLogs };
	}

	async function flush() {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	it("shows the reason with a Show Logs action when not silent", async () => {
		const { ModelsFetchError } = await import("./models");
		const { provider, showErrorMessage, showLogs } = await setup(
			new ModelsFetchError("HTTP 500 from https://gw/v1/models: boom", 500),
			"Show Logs",
		);

		const models = await provider.provideLanguageModelChatInformation(
			{ silent: false },
			{} as never,
		);
		await flush();

		expect(models).toEqual([]);
		expect(showErrorMessage).toHaveBeenCalledWith(
			"Failed to fetch models from Vercel AI Gateway: HTTP 500 from https://gw/v1/models: boom",
			"Show Logs",
		);
		expect(showLogs).toHaveBeenCalledTimes(1);
	});

	it("offers Manage Authentication for a 401 or 403", async () => {
		const { ModelsFetchError } = await import("./models");
		for (const status of [401, 403]) {
			const { provider, showErrorMessage, executeCommand } = await setup(
				new ModelsFetchError(`HTTP ${status}`, status),
				"Manage Authentication",
			);

			await provider.provideLanguageModelChatInformation({ silent: false }, {} as never);
			await flush();

			expect(showErrorMessage).toHaveBeenCalledWith(
				expect.stringContaining(`HTTP ${status}`),
				"Manage Authentication",
				"Show Logs",
			);
			expect(executeCommand).toHaveBeenCalledWith("vercelAiGateway.manage");
		}
	});

	it("reports non-JSON and malformed replies the same way", async () => {
		const { ModelsFetchError } = await import("./models");
		for (const message of [
			"Invalid JSON from https://gw/v1/models: Unexpected token '<'",
			'Unexpected response from https://gw/v1/models: expected a "data" array of models',
		]) {
			const { provider, showErrorMessage } = await setup(new ModelsFetchError(message, 200));

			await provider.provideLanguageModelChatInformation({ silent: false }, {} as never);

			expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining(message), "Show Logs");
		}
	});

	it("stays notification-free on silent calls", async () => {
		const { provider, showErrorMessage } = await setup(new Error("network down"));

		const models = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			{} as never,
		);

		expect(models).toEqual([]);
		expect(showErrorMessage).not.toHaveBeenCalled();
	});
});

describe("provideLanguageModelChatResponse", () => {
	it("sends the system prompt via instructions, not inside messages", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});

		const vscode = await import("vscode");
		const getSession = vi.mocked(vscode.authentication.getSession);
		getSession.mockResolvedValue({ accessToken: "key" } as never);

		const { streamText } = await import("ai");
		const streamTextMock = vi.mocked(streamText);
		streamTextMock.mockClear();
		streamTextMock.mockReturnValue({ fullStream: [{ type: "text-delta", text: "hi" }] } as never);

		const provider = createProvider();
		const chatMessages = [
			{ role: 2, content: [new hoisted.MockLanguageModelTextPart("You are helpful.")] },
			{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] },
		] as unknown as LanguageModelChatMessage[];

		await provider.provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			chatMessages,
			{} as never,
			{ report: vi.fn() },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		const [call] = streamTextMock.mock.calls;
		if (!call) throw new Error("streamText was not called");
		const options = call[0];
		expect(options.instructions).toBe("You are helpful.");
		expect(options.messages).toEqual([{ role: "user", content: "Hello" }]);
	});

	async function requestOptions(
		model: object,
		modelOptions?: Record<string, unknown>,
		content: unknown[] = [new hoisted.MockLanguageModelTextPart("Hello")],
		userSettings: Record<string, unknown> = {},
		providerKeys?: ConstructorParameters<typeof VercelAIChatModelProvider>[3],
		requestExtras: Record<string, unknown> = {},
	) {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (key: string, d?: unknown) => (key in userSettings ? userSettings[key] : d),
			inspect: (key: string) =>
				key in userSettings ? { globalValue: userSettings[key] } : undefined,
		});

		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);

		const { streamText } = await import("ai");
		const streamTextMock = vi.mocked(streamText);
		streamTextMock.mockClear();
		streamTextMock.mockReturnValue({ fullStream: [{ type: "text-delta", text: "hi" }] } as never);

		await new VercelAIChatModelProvider(
			undefined,
			undefined,
			undefined,
			providerKeys,
		).provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o", ...model } as never,
			[{ role: 1, content }] as never,
			{ modelOptions, ...requestExtras } as never,
			{ report: vi.fn() },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);
		const [call] = streamTextMock.mock.calls;
		if (!call) throw new Error("streamText was not called");
		return call[0];
	}

	it("leaves temperature to the provider and uses the model's output limit by default", async () => {
		const options = await requestOptions({ maxOutputTokens: 32000 });
		expect(options.temperature).toBeUndefined();
		expect(options.maxOutputTokens).toBe(32000);
	});

	it("sends no output limit when the model does not report one", async () => {
		expect((await requestOptions({ maxOutputTokens: 0 })).maxOutputTokens).toBeUndefined();
		expect((await requestOptions({})).maxOutputTokens).toBeUndefined();
	});

	it("lets the caller's model options override the defaults", async () => {
		const options = await requestOptions(
			{ maxOutputTokens: 32000 },
			{ temperature: 0.2, maxOutputTokens: 1000 },
		);
		expect(options.temperature).toBe(0.2);
		expect(options.maxOutputTokens).toBe(1000);
	});

	it("lowers a caller's output limit above the model's own to the model's", async () => {
		const options = await requestOptions({ maxOutputTokens: 8192 }, { maxOutputTokens: 64000 });
		expect(options.maxOutputTokens).toBe(8192);
	});

	it("keeps a caller's output limit when the model reports none", async () => {
		expect((await requestOptions({}, { maxOutputTokens: 64000 })).maxOutputTokens).toBe(64000);
	});

	it("leaves the output limit unset for an infinite caller limit and no model limit", async () => {
		const options = await requestOptions({}, { maxOutputTokens: Number.POSITIVE_INFINITY });
		expect(options.maxOutputTokens).toBeUndefined();
	});

	it("uses the model's output limit when the caller's is not a positive number", async () => {
		for (const maxOutputTokens of [0, -1, 0.5, Number.NaN, "1000", null]) {
			const options = await requestOptions({ maxOutputTokens: 8192 }, { maxOutputTokens });
			expect(options.maxOutputTokens).toBe(8192);
		}
	});

	it("rounds a fractional output limit down, since the AI SDK takes integers only", async () => {
		const options = await requestOptions({ maxOutputTokens: 8192 }, { maxOutputTokens: 1000.7 });
		expect(options.maxOutputTokens).toBe(1000);
	});

	it("drops the caller's temperature for a model the gateway lists as taking none", async () => {
		hoisted.mockAcceptsTemperature.mockReturnValueOnce(false);
		const options = await requestOptions({}, { temperature: 0, maxOutputTokens: 1000 });
		expect(hoisted.mockAcceptsTemperature).toHaveBeenLastCalledWith("openai/gpt-4o");
		expect(options.temperature).toBeUndefined();
		expect(options.maxOutputTokens).toBe(1000);
	});

	it("sends a PDF as a file only to a model the gateway lists as taking PDF input", async () => {
		const pdf = new hoisted.MockLanguageModelDataPart(
			new Uint8Array([37, 80, 68, 70]),
			"application/pdf",
		);
		const userContent = async () =>
			((await requestOptions({}, {}, [pdf])).messages as any)?.[0]?.content;

		expect(await userContent()).toBe("[Unsupported application/pdf content]");
		expect(hoisted.mockAcceptsPdf).toHaveBeenLastCalledWith("openai/gpt-4o");

		hoisted.mockAcceptsPdf.mockReturnValueOnce(true);
		expect(await userContent()).toEqual([
			{ type: "file", mediaType: "application/pdf", data: { type: "data", data: pdf.data } },
		]);
	});

	it("asks the gateway for automatic caching when VS Code marks a cache breakpoint", async () => {
		const breakpoint = hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control");
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const inToolResult = new hoisted.MockLanguageModelToolResultPart("call-1", [text, breakpoint]);

		expect((await requestOptions({}, {}, [text, breakpoint])).providerOptions).toEqual({
			gateway: { caching: "auto" },
		});
		expect((await requestOptions({}, {}, [inToolResult])).providerOptions).toEqual({
			gateway: { caching: "auto" },
		});
	});

	it("sends no provider options when the request has no cache breakpoint", async () => {
		expect((await requestOptions({})).providerOptions).toBeUndefined();
	});

	it("asks the gateway to skip providers that train on prompts when the setting is on", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const on = { disallowPromptTraining: true };

		expect((await requestOptions({}, {}, [text], on)).providerOptions).toEqual({
			gateway: { disallowPromptTraining: true },
		});
	});

	it("sends the prompt training filter together with automatic caching", async () => {
		const breakpoint = hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control");
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text, breakpoint], {
			disallowPromptTraining: true,
		});
		expect(options.providerOptions).toEqual({
			gateway: { caching: "auto", disallowPromptTraining: true },
		});
	});

	it("leaves the prompt training filter out when the setting is off", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const off = { disallowPromptTraining: false };

		expect((await requestOptions({}, {}, [text], off)).providerOptions).toBeUndefined();
	});

	it("asks the gateway for zero data retention when the setting is on", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const on = { zeroDataRetention: true };

		expect((await requestOptions({}, {}, [text], on)).providerOptions).toEqual({
			gateway: { zeroDataRetention: true },
		});
	});

	it("sends zero data retention together with the other gateway options", async () => {
		const breakpoint = hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control");
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text, breakpoint], {
			disallowPromptTraining: true,
			zeroDataRetention: true,
		});
		expect(options.providerOptions).toEqual({
			gateway: { caching: "auto", disallowPromptTraining: true, zeroDataRetention: true },
		});
	});

	it("leaves zero data retention out when the setting is off", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const off = { zeroDataRetention: false };

		expect((await requestOptions({}, {}, [text], off)).providerOptions).toBeUndefined();
	});

	it("asks the gateway to sort providers by the chosen metric", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { providerSort: "ttft" })).providerOptions,
		).toEqual({ gateway: { sort: "ttft" } });
	});

	it("sends the provider sort together with the other gateway options", async () => {
		const breakpoint = hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control");
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text, breakpoint], {
			zeroDataRetention: true,
			providerSort: "cost",
		});
		expect(options.providerOptions).toEqual({
			gateway: { caching: "auto", zeroDataRetention: true, sort: "cost" },
		});
	});

	it("leaves the provider sort out for the default ranking", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const byDefault = { providerSort: "default" };

		expect((await requestOptions({}, {}, [text], byDefault)).providerOptions).toBeUndefined();
	});

	it("asks the gateway to try the listed providers first", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");
		const preferred = { providerOrder: ["bedrock", "anthropic"] };

		expect((await requestOptions({}, {}, [text], preferred)).providerOptions).toEqual({
			gateway: { order: ["bedrock", "anthropic"] },
		});
	});

	it("sends the provider order together with the sort", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			providerSort: "tps",
			providerOrder: ["vertex"],
		});
		expect(options.providerOptions).toEqual({ gateway: { sort: "tps", order: ["vertex"] } });
	});

	it("leaves the provider order out when the list is empty", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { providerOrder: [] })).providerOptions,
		).toBeUndefined();
	});

	it("restricts the request to the listed providers, ordered and sorted inside them", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			providerSort: "cost",
			providerOrder: ["vertex"],
			providerOnly: ["anthropic", "vertex"],
		});
		expect(options.providerOptions).toEqual({
			gateway: { sort: "cost", order: ["vertex"], only: ["anthropic", "vertex"] },
		});
	});

	it("leaves the provider restriction out when the list is empty", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { providerOnly: [] })).providerOptions,
		).toBeUndefined();
	});

	it("tags the request for the gateway's usage reports", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			providerOnly: ["anthropic"],
			reportingTags: ["team:platform", "tool:vscode"],
		});
		expect(options.providerOptions).toEqual({
			gateway: { only: ["anthropic"], tags: ["team:platform", "tool:vscode"] },
		});
	});

	it("leaves the reporting tags out when the list is empty", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { reportingTags: [] })).providerOptions,
		).toBeUndefined();
	});

	it("attributes the request to the reporting user", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			reportingTags: ["tool:vscode"],
			reportingUser: "dev-ana",
		});
		expect(options.providerOptions).toEqual({
			gateway: { tags: ["tool:vscode"], user: "dev-ana" },
		});
	});

	it("leaves the reporting user out when it is empty", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { reportingUser: " " })).providerOptions,
		).toBeUndefined();
	});

	it("tracks quota against the quota entity", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			reportingUser: "dev-ana",
			quotaEntity: "project-docs",
		});
		expect(options.providerOptions).toEqual({
			gateway: { user: "dev-ana", quotaEntityId: "project-docs" },
		});
	});

	it("leaves the quota entity out when it is empty", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { quotaEntity: " " })).providerOptions,
		).toBeUndefined();
	});

	it("sends the fallback models without the requested model", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			providerOrder: ["bedrock"],
			fallbackModels: ["anthropic/claude-sonnet-4.5", "openai/gpt-4o", "google/gemini-2.5-pro"],
		});
		expect(options.providerOptions).toEqual({
			gateway: {
				order: ["bedrock"],
				models: ["anthropic/claude-sonnet-4.5", "google/gemini-2.5-pro"],
			},
		});
	});

	it("leaves the fallback models out when the list holds only the requested model", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { fallbackModels: ["openai/gpt-4o"] })).providerOptions,
		).toBeUndefined();
	});

	it("pins inference to the chosen region", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			zeroDataRetention: true,
			inferenceRegion: "eu",
		});
		expect(options.providerOptions).toEqual({
			gateway: { zeroDataRetention: true, inferenceRegion: { scope: "zone", geoRegion: "eu" } },
		});
	});

	it("asks the gateway to skip providers serving the excluded weight formats", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			zeroDataRetention: true,
			excludeQuantizations: ["fp8", "INT4"],
		});
		expect(options.providerOptions).toEqual({
			gateway: { zeroDataRetention: true, has: ["!quantization:fp8", "!quantization:int4"] },
		});
	});

	it("sends no capability filter when no weight format is excluded", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { excludeQuantizations: [] })).providerOptions,
		).toBeUndefined();
	});

	it("asks the gateway for providers whose model has the required capabilities", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			requiredCapabilities: ["tool-use", "implicit-caching"],
		});
		expect(options.providerOptions).toEqual({
			gateway: { has: ["tool-use", "implicit-caching"] },
		});
	});

	it("sends required capabilities and excluded weight formats in one capability filter", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			requiredCapabilities: ["free"],
			excludeQuantizations: ["fp8"],
		});
		expect(options.providerOptions).toEqual({
			gateway: { has: ["free", "!quantization:fp8"] },
		});
	});

	it("sends no capability filter when no capability is required", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { requiredCapabilities: [] })).providerOptions,
		).toBeUndefined();
	});

	it("asks the gateway for the chosen service tier", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		const options = await requestOptions({}, {}, [text], {
			zeroDataRetention: true,
			serviceTier: "flex",
		});
		expect(options.providerOptions).toEqual({
			gateway: { zeroDataRetention: true, serviceTier: "flex" },
		});
	});

	it("leaves the service tier out for the default tier", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { serviceTier: "default" })).providerOptions,
		).toBeUndefined();
	});

	it("asks the gateway to keep the provider order when session affinity is off", async () => {
		const options = await requestOptions({}, {}, undefined, {
			providerOrder: ["bedrock", "anthropic"],
			sessionAffinity: false,
		});
		expect(options.providerOptions).toEqual({
			gateway: { order: ["bedrock", "anthropic"], sessionAffinity: false },
		});
	});

	it("sends BYOK provider timeouts to the gateway", async () => {
		const options = await requestOptions({}, {}, undefined, {
			byokProviderTimeouts: { anthropic: 10000 },
		});
		expect(options.providerOptions).toEqual({
			gateway: { providerTimeouts: { byok: { anthropic: 10000 } } },
		});
	});

	it("sends the user's stored provider keys as request-scoped BYOK credentials", async () => {
		const byok = { openai: [{ apiKey: "sk-openai" }] as [{ apiKey: string }] };
		const credentials = vi.fn(async () => byok);
		const options = await requestOptions({}, {}, undefined, {}, { credentials });
		expect(options.providerOptions).toEqual({ gateway: { byok } });
		expect(credentials).toHaveBeenCalledWith("openai/gpt-4o");
	});

	it("sends no BYOK credentials when no provider key is stored", async () => {
		const options = await requestOptions(
			{},
			{},
			undefined,
			{},
			{
				credentials: async () => undefined,
			},
		);
		expect(options.providerOptions).toBeUndefined();
	});

	it("still sends the request when the stored provider keys cannot be read", async () => {
		const options = await requestOptions(
			{},
			{},
			undefined,
			{},
			{
				credentials: () => Promise.reject(new Error("keychain locked")),
			},
		);
		expect(options.providerOptions).toBeUndefined();
	});

	it("leaves session affinity to the gateway by default", async () => {
		expect(
			(await requestOptions({}, {}, undefined, { sessionAffinity: true })).providerOptions,
		).toBeUndefined();
		expect((await requestOptions({})).providerOptions).toBeUndefined();
	});

	describe("web search", () => {
		const toolModel = { capabilities: { toolCalling: true } };
		const searchTool = { type: "provider", id: "gateway.perplexity_search" };

		it("offers the gateway's Perplexity search tool to a model that calls tools", async () => {
			const options = await requestOptions(toolModel, {}, undefined, { webSearch: true });
			expect(options.tools).toEqual({ perplexity_search: searchTool });
			expect(options.toolChoice).toBe("auto");
		});

		it("adds the search tool next to VS Code's tools", async () => {
			const options = await requestOptions(
				toolModel,
				{},
				undefined,
				{ webSearch: true },
				undefined,
				{
					tools: [{ name: "read_file", description: "Read", inputSchema: { type: "object" } }],
				},
			);
			expect(Object.keys(options.tools ?? {})).toEqual(["read_file", "perplexity_search"]);
		});

		it("keeps a VS Code tool that has the search tool's name", async () => {
			const options = await requestOptions(
				toolModel,
				{},
				undefined,
				{ webSearch: true },
				undefined,
				{
					tools: [
						{ name: "perplexity_search", description: "Mine", inputSchema: { type: "object" } },
					],
				},
			);
			expect(options.tools?.perplexity_search).toMatchObject({ description: "Mine" });
		});

		it("sends no search tool when the setting is off", async () => {
			expect((await requestOptions(toolModel)).tools).toBeUndefined();
		});

		it("sends no search tool to a model that does not call tools", async () => {
			const options = await requestOptions(
				{ capabilities: { toolCalling: false } },
				{},
				undefined,
				{ webSearch: true },
			);
			expect(options.tools).toBeUndefined();
			expect(options.toolChoice).toBe("none");
		});

		it("sends no search tool when the request requires a tool call", async () => {
			const options = await requestOptions(
				toolModel,
				{},
				undefined,
				{ webSearch: true },
				undefined,
				{
					toolMode: "required",
					tools: [{ name: "read_file", description: "Read", inputSchema: { type: "object" } }],
				},
			);
			expect(Object.keys(options.tools ?? {})).toEqual(["read_file"]);
			expect(options.toolChoice).toBe("required");
		});
	});

	it("asks the model for the chosen reasoning effort", async () => {
		const options = await requestOptions({}, {}, undefined, { reasoningEffort: "high" });
		expect(options.reasoning).toBe("high");
		expect(options.providerOptions).toBeUndefined();
	});

	it("leaves reasoning to the provider by default", async () => {
		expect((await requestOptions({})).reasoning).toBeUndefined();
		expect(
			(await requestOptions({}, {}, undefined, { reasoningEffort: "provider-default" })).reasoning,
		).toBeUndefined();
	});

	it("leaves the inference region out for the global default", async () => {
		const text = new hoisted.MockLanguageModelTextPart("Hello");

		expect(
			(await requestOptions({}, {}, [text], { inferenceRegion: "global" })).providerOptions,
		).toBeUndefined();
	});

	it("names the providerOnly setting when no listed provider serves the model", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: (key: string) =>
				key === "providerOnly" ? { globalValue: ["anthropic"] } : undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { APICallError, streamText } = await import("ai");
		const cause = new APICallError({
			message: "Bad Request",
			url: "https://ai-gateway.vercel.sh/v1/ai/language-model",
			requestBodyValues: {},
			statusCode: 400,
			responseBody: JSON.stringify({
				error: "No providers available for model: openai/gpt-4o",
				type: "no_providers_available",
			}),
		});
		vi.mocked(streamText).mockReturnValue({
			fullStream: [{ type: "error", error: cause }],
		} as never);

		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		expect(report.mock.calls[0]?.[0].value).toContain(
			'is in the "vercelAiGateway.providerOnly" setting (anthropic)',
		);
	});

	it("names the excludeQuantizations setting when no provider is left for the model", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: (key: string) =>
				key === "excludeQuantizations" ? { globalValue: ["FP8"] } : undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { APICallError, streamText } = await import("ai");
		const cause = new APICallError({
			message: "Bad Request",
			url: "https://ai-gateway.vercel.sh/v1/ai/language-model",
			requestBodyValues: {},
			statusCode: 400,
			responseBody: JSON.stringify({
				error: "No providers available for model: openai/gpt-4o",
				type: "no_providers_available",
			}),
		});
		vi.mocked(streamText).mockReturnValue({
			fullStream: [{ type: "error", error: cause }],
		} as never);

		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		expect(report.mock.calls[0]?.[0].value).toContain(
			'The "vercelAiGateway.excludeQuantizations" setting skips providers serving fp8 weights',
		);
	});

	it("names the requiredCapabilities setting when no provider is left for the model", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: (key: string) =>
				key === "requiredCapabilities" ? { globalValue: ["free", "bogus"] } : undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { APICallError, streamText } = await import("ai");
		const cause = new APICallError({
			message: "Bad Request",
			url: "https://ai-gateway.vercel.sh/v1/ai/language-model",
			requestBodyValues: {},
			statusCode: 400,
			responseBody: JSON.stringify({
				error: "No providers available for model: openai/gpt-4o",
				type: "no_providers_available",
			}),
		});
		vi.mocked(streamText).mockReturnValue({
			fullStream: [{ type: "error", error: cause }],
		} as never);

		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		expect(report.mock.calls[0]?.[0].value).toContain(
			'The "vercelAiGateway.requiredCapabilities" setting keeps only providers with free,',
		);
	});

	it("names the inferenceRegion setting when a pinned region fails the request", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: (key: string) => (key === "inferenceRegion" ? { globalValue: "eu" } : undefined),
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { APICallError, streamText } = await import("ai");
		const cause = new APICallError({
			message: "Bad Request",
			url: "https://ai-gateway.vercel.sh/v1/ai/language-model",
			requestBodyValues: {},
			statusCode: 400,
		});
		vi.mocked(streamText).mockReturnValue({
			fullStream: [{ type: "error", error: cause }],
		} as never);

		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		expect(report.mock.calls[0]?.[0].value).toContain(
			'The "vercelAiGateway.inferenceRegion" setting pins inference to the eu region',
		);
	});

	async function respondWithTimeout(
		isCancellationRequested: boolean,
		textBeforeStall?: string,
		thrown?: Error,
	) {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});

		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);

		const { streamText } = await import("ai");
		const streamTextMock = vi.mocked(streamText);
		streamTextMock.mockClear();
		streamTextMock.mockReturnValue({
			fullStream: (async function* () {
				if (textBeforeStall) yield { type: "text-delta", text: textBeforeStall };
				if (thrown) throw thrown;
				yield { type: "abort", reason: "Chunk timeout of 30000ms exceeded" };
			})(),
		} as never);

		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{
				isCancellationRequested,
				onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
			} as never,
		);
		const [call] = streamTextMock.mock.calls;
		if (!call) throw new Error("streamText was not called");
		return { report, options: call[0] };
	}

	it("bounds silence between chunks instead of the total response time", async () => {
		const { options } = await respondWithTimeout(false);
		expect(options.timeout).toEqual({ firstChunkMs: 30000, chunkMs: 30000 });
	});

	it("reports a timeout that the user did not cause", async () => {
		const { report } = await respondWithTimeout(false);
		expect(report).toHaveBeenCalledTimes(1);
		expect(report.mock.calls[0]?.[0].value).toContain(
			"**Error:** Request timed out after 30000 ms with no output from the model.",
		);
	});

	it("reports a timeout after a partial answer instead of ending it silently", async () => {
		const { report } = await respondWithTimeout(false, "Half an answer");
		expect(report).toHaveBeenCalledTimes(2);
		expect(report.mock.calls[0]?.[0].value).toBe("Half an answer");
		expect(report.mock.calls[1]?.[0].value).toBe(
			"\n\n**Error:** Request timed out: the model sent nothing for 30000 ms, so the answer above is incomplete.\n\n",
		);
	});

	it("says a thrown timeout after a partial answer cut the answer off", async () => {
		const timeout = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
		const { report } = await respondWithTimeout(false, "Half an answer", timeout);
		expect(report).toHaveBeenCalledTimes(2);
		expect(report.mock.calls[1]?.[0].value).toContain("so the answer above is incomplete.");
		expect(report.mock.calls[1]?.[0].value).not.toContain("no output from the model");
	});

	it("stays silent when the user cancelled", async () => {
		const { report } = await respondWithTimeout(true);
		expect(report).not.toHaveBeenCalled();
	});

	async function respondWithStream(
		fullStream: unknown[],
		userSettings: Record<string, unknown> = {},
		provider = createProvider(),
	) {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (key: string, d?: unknown) => (key in userSettings ? userSettings[key] : d),
			inspect: (key: string) =>
				key in userSettings ? { globalValue: userSettings[key] } : undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { streamText } = await import("ai");
		vi.mocked(streamText).mockReturnValue({ fullStream } as never);

		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: "perplexity/sonar" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);
		return report.mock.calls.map(([part]) => part.value as string);
	}

	it("lists cited sources under the answer, numbered in arrival order", async () => {
		const source = (url: string, title?: string) => ({
			type: "source",
			sourceType: "url",
			id: url,
			url,
			title,
		});
		const parts = await respondWithStream([
			source("https://example.com/a", "First [page]"),
			{ type: "text-delta", text: "Answer [1][2]" },
			source("https://example.com/b?q=a b"),
			source("https://example.com/a", "Repeated"),
			source("javascript:alert(1)", "Script"),
			{
				type: "source",
				sourceType: "document",
				id: "d",
				mediaType: "application/pdf",
				title: "Doc",
			},
			{ type: "finish", finishReason: "length" },
		]);

		expect(parts).toEqual([
			"Answer [1][2]",
			"\n\n**Sources**\n\n1. [First \\[page\\]](<https://example.com/a>)\n2. <https://example.com/b?q=a%20b>\n",
			expect.stringContaining("output token limit"),
		]);
	});

	it("logs the gateway's generation id and the token usage when a request completes", async () => {
		const { logger } = await import("./logger");
		const logInfo = vi.spyOn(logger, "info").mockImplementation(() => {});
		await respondWithStream([
			{
				type: "text-delta",
				text: "Answer",
				providerMetadata: { gateway: { generationId: "gen_01abc" } },
			},
			{
				type: "finish",
				finishReason: "stop",
				totalUsage: {
					inputTokens: 1200,
					inputTokenDetails: { cacheReadTokens: 1000, cacheWriteTokens: 0 },
					outputTokens: 80,
					outputTokenDetails: { reasoningTokens: 30 },
				},
			},
		]);

		const line = logInfo.mock.calls.find(([message]) =>
			message.startsWith("Chat request completed"),
		);
		expect(line?.[0]).toMatch(
			/^Chat request completed: model=perplexity\/sonar generation=gen_01abc inputTokens=1200 cacheReadTokens=1000 cacheWriteTokens=0 outputTokens=80 reasoningTokens=30 elapsedMs=\d+$/,
		);
		logInfo.mockRestore();
	});

	it("records the last completed request's generation id for the status tool", async () => {
		const { LastChatRequestStore } = await import("./last-request");
		const lastRequest = new LastChatRequestStore();
		const provider = new VercelAIChatModelProvider(undefined, undefined, lastRequest);
		await respondWithStream(
			[
				{
					type: "text-delta",
					text: "Answer",
					providerMetadata: { gateway: { generationId: "gen_01abc" } },
				},
				{ type: "finish", finishReason: "stop" },
			],
			{},
			provider,
		);

		expect(lastRequest.get()).toEqual({ generationId: "gen_01abc", model: "perplexity/sonar" });
	});

	it("reports a completed request so the credit balance can refresh", async () => {
		const onRequestCompleted = vi.fn();
		const provider = new VercelAIChatModelProvider(
			undefined,
			undefined,
			undefined,
			undefined,
			onRequestCompleted,
		);

		await respondWithStream([{ type: "text-delta", text: "Answer" }], {}, provider);

		expect(onRequestCompleted).toHaveBeenCalledTimes(1);
	});

	it("does not report a request whose stream threw", async () => {
		const { logger } = await import("./logger");
		const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
		const onRequestCompleted = vi.fn();
		const provider = new VercelAIChatModelProvider(
			undefined,
			undefined,
			undefined,
			undefined,
			onRequestCompleted,
		);
		const failing = (async function* () {
			yield* [];
			throw new Error("connection reset");
		})();

		await respondWithStream(failing as never, {}, provider);

		expect(onRequestCompleted).not.toHaveBeenCalled();
		logError.mockRestore();
	});

	it("keeps the previous record when a request carries no generation id", async () => {
		const { LastChatRequestStore } = await import("./last-request");
		const lastRequest = new LastChatRequestStore();
		lastRequest.record({ generationId: "gen_00old", model: "openai/gpt-5" });
		const provider = new VercelAIChatModelProvider(undefined, undefined, lastRequest);

		await respondWithStream([{ type: "text-delta", text: "Answer" }], {}, provider);

		expect(lastRequest.get()).toEqual({ generationId: "gen_00old", model: "openai/gpt-5" });
	});

	it("records a stream that reported an error part, since the gateway may still bill it", async () => {
		const { GatewayInternalServerError } = await import("@ai-sdk/gateway");
		const { LastChatRequestStore } = await import("./last-request");
		const { logger } = await import("./logger");
		const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
		const lastRequest = new LastChatRequestStore();
		const provider = new VercelAIChatModelProvider(undefined, undefined, lastRequest);

		await respondWithStream(
			[
				{
					type: "text-delta",
					text: "Partial",
					providerMetadata: { gateway: { generationId: "gen_02def" } },
				},
				{ type: "error", error: new GatewayInternalServerError() },
			],
			{},
			provider,
		);

		expect(lastRequest.get()).toEqual({ generationId: "gen_02def", model: "perplexity/sonar" });
		logError.mockRestore();
	});

	it("logs the service tier the provider served next to the requested one", async () => {
		const { logger } = await import("./logger");
		const logInfo = vi.spyOn(logger, "info").mockImplementation(() => {});
		await respondWithStream(
			[
				{ type: "text-delta", text: "Answer" },
				{
					type: "finish-step",
					finishReason: "stop",
					providerMetadata: { gateway: { serviceTier: "flex" } },
				},
				{ type: "finish", finishReason: "stop" },
			],
			{ serviceTier: "priority" },
		);

		const line = logInfo.mock.calls.find(([message]) =>
			message.startsWith("Chat request completed"),
		);
		expect(line?.[0]).toMatch(/ requestedTier=priority servedTier=flex elapsedMs=\d+$/);
		logInfo.mockRestore();
	});

	it("logs the default tier as served when the gateway reports no tier", async () => {
		const { logger } = await import("./logger");
		const logInfo = vi.spyOn(logger, "info").mockImplementation(() => {});
		await respondWithStream(
			[
				{ type: "text-delta", text: "Answer" },
				{ type: "finish-step", finishReason: "stop", providerMetadata: { gateway: {} } },
			],
			{ serviceTier: "flex" },
		);

		const line = logInfo.mock.calls.find(([message]) =>
			message.startsWith("Chat request completed"),
		);
		expect(line?.[0]).toContain(" requestedTier=flex servedTier=default ");
		logInfo.mockRestore();
	});

	it("logs no service tier for a request that asked for none", async () => {
		const { logger } = await import("./logger");
		const logInfo = vi.spyOn(logger, "info").mockImplementation(() => {});
		await respondWithStream([
			{ type: "text-delta", text: "Answer" },
			{
				type: "finish-step",
				finishReason: "stop",
				providerMetadata: { gateway: { serviceTier: "priority" } },
			},
		]);

		const line = logInfo.mock.calls.find(([message]) =>
			message.startsWith("Chat request completed"),
		);
		expect(line?.[0]).not.toContain("Tier=");
		logInfo.mockRestore();
	});

	it("logs unknown usage and no generation id when the stream reports neither", async () => {
		const { logger } = await import("./logger");
		const logInfo = vi.spyOn(logger, "info").mockImplementation(() => {});
		await respondWithStream([{ type: "text-delta", text: "Answer" }]);

		const line = logInfo.mock.calls.find(([message]) =>
			message.startsWith("Chat request completed"),
		);
		expect(line?.[0]).toContain(
			"generation=none inputTokens=unknown cacheReadTokens=unknown cacheWriteTokens=unknown outputTokens=unknown reasoningTokens=unknown",
		);
		logInfo.mockRestore();
	});

	it("logs the generation id a stream carried before it failed", async () => {
		const { GatewayInternalServerError } = await import("@ai-sdk/gateway");
		const { logger } = await import("./logger");
		const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
		await respondWithStream([
			{
				type: "text-delta",
				text: "Partial",
				providerMetadata: { gateway: { generationId: "gen_02def" } },
			},
			{ type: "error", error: new GatewayInternalServerError() },
		]);

		const line = logError.mock.calls.find(([message]) => message.startsWith("Chat request failed"));
		expect(line?.[0]).toContain("model=perplexity/sonar generation=gen_02def status=500");
		logError.mockRestore();
	});

	it("adds no source list when the model cites nothing", async () => {
		const parts = await respondWithStream([
			{ type: "text-delta", text: "Answer" },
			{ type: "finish", finishReason: "stop" },
		]);
		expect(parts).toEqual(["Answer"]);
	});

	it("names the provider's reason when a stream ends with finish reason error and no error part", async () => {
		const parts = await respondWithStream([
			{ type: "finish", finishReason: "error", rawFinishReason: "MALFORMED_FUNCTION_CALL" },
		]);
		expect(parts).toEqual([
			"\n\n**Error:** The model provider ended the answer with an error (MALFORMED\\_FUNCTION\\_CALL), so it is missing or incomplete. Try again or pick another model.\n\n",
		]);
	});

	it("flags a partial answer that ends with finish reason error", async () => {
		const parts = await respondWithStream([
			{ type: "text-delta", text: "Partial" },
			{ type: "finish", finishReason: "error", rawFinishReason: undefined },
		]);
		expect(parts).toEqual([
			"Partial",
			expect.stringContaining("ended the answer with an error, so it is missing or incomplete"),
		]);
	});

	it("adds nothing for finish reason error after an error part was reported", async () => {
		const { GatewayInternalServerError } = await import("@ai-sdk/gateway");
		const parts = await respondWithStream([
			{ type: "error", error: new GatewayInternalServerError() },
			{ type: "finish", finishReason: "error", rawFinishReason: undefined },
		]);
		expect(parts).toHaveLength(1);
		expect(parts[0]).toContain("HTTP 500");
	});

	it("explains a filtered answer instead of reporting no response", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { streamText } = await import("ai");
		vi.mocked(streamText).mockReturnValue({
			fullStream: [{ type: "finish", finishReason: "content-filter" }],
		} as never);

		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "google/gemini-2.5-pro" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		expect(report).toHaveBeenCalledTimes(1);
		expect(report.mock.calls[0]?.[0].value).toContain("content filter stopped this answer");
		expect(report.mock.calls[0]?.[0].value).not.toContain("No response received");
	});

	it("logs the status of a rejected request without its body and points to sign-in", async () => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);

		const { APICallError, streamText } = await import("ai");
		const { GatewayAuthenticationError } = await import("@ai-sdk/gateway");
		const cause = new APICallError({
			message: "Unauthorized",
			url: "https://ai-gateway.vercel.sh/v1/ai/language-model",
			requestBodyValues: { prompt: "private prompt" },
			statusCode: 401,
		});
		vi.mocked(streamText).mockReturnValue({
			fullStream: [{ type: "error", error: new GatewayAuthenticationError({ cause }) }],
		} as never);

		const { logger } = await import("./logger");
		const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
		const report = vi.fn();
		await createProvider().provideLanguageModelChatResponse(
			{ id: "openai/gpt-4o" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);

		const line = logError.mock.calls.find(([message]) => message.startsWith("Chat request failed"));
		expect(line?.[0]).toMatch(
			/model=openai\/gpt-4o generation=none status=401 url=https:\/\/ai-gateway\.vercel\.sh\/v1\/ai\/language-model retryable=false elapsedMs=\d+/,
		);
		expect(JSON.stringify(logError.mock.calls)).not.toContain("private prompt");
		expect(report.mock.calls[0]?.[0].value).toContain("Vercel AI Gateway: Manage Authentication");
		logError.mockRestore();
	});

	async function respondWithError(error: Error) {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { streamText } = await import("ai");
		vi.mocked(streamText).mockReturnValue({ fullStream: [{ type: "error", error }] } as never);

		const provider = createProvider();
		const internals = provider as unknown as {
			modelInfoChangeEmitter: { fire: () => void };
			modelsClient: { invalidateCache: () => void };
		};
		const fire = vi.spyOn(internals.modelInfoChangeEmitter, "fire");
		const invalidate = vi.spyOn(internals.modelsClient, "invalidateCache");
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: "openai/gone" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{} as never,
			{ report },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);
		return { report, fire, invalidate };
	}

	it("refreshes the model list when the gateway no longer serves the model", async () => {
		const { GatewayModelNotFoundError } = await import("@ai-sdk/gateway");
		const { report, fire, invalidate } = await respondWithError(
			new GatewayModelNotFoundError({ modelId: "openai/gone" }),
		);

		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(fire).toHaveBeenCalledTimes(1);
		expect(report.mock.calls[0]?.[0].value).toContain("pick another model");
	});

	it("keeps the model list on other failures", async () => {
		const { GatewayInternalServerError } = await import("@ai-sdk/gateway");
		const { fire, invalidate } = await respondWithError(new GatewayInternalServerError());

		expect(invalidate).not.toHaveBeenCalled();
		expect(fire).not.toHaveBeenCalled();
	});

	async function sentToolSchemas(tools: { name: string; inputSchema?: unknown }[]) {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});
		const vscode = await import("vscode");
		vi.mocked(vscode.authentication.getSession).mockResolvedValue({ accessToken: "key" } as never);
		const { streamText } = await import("ai");
		const streamTextMock = vi.mocked(streamText);
		streamTextMock.mockClear();
		streamTextMock.mockReturnValue({ fullStream: [{ type: "text-delta", text: "hi" }] } as never);

		await createProvider().provideLanguageModelChatResponse(
			{ id: "anthropic/claude-sonnet-4.5" } as never,
			[{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Hello")] }] as never,
			{ tools } as never,
			{ report: vi.fn() },
			{ onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) } as never,
		);
		const sent = streamTextMock.mock.calls[0]?.[0].tools ?? {};
		return Object.fromEntries(Object.entries(sent).map(([name, tool]) => [name, tool.inputSchema]));
	}

	it("sends every tool's input as an object schema with properties", async () => {
		const properties = { path: { type: "string" } };
		const schemas = await sentToolSchemas([
			{ name: "none" },
			{ name: "empty", inputSchema: {} },
			{ name: "untyped", inputSchema: { properties, required: ["path"] } },
			{ name: "bare", inputSchema: { type: "object" } },
			{ name: "notObject", inputSchema: "path" },
		]);

		expect(schemas).toEqual({
			none: { type: "object", properties: {} },
			empty: { type: "object", properties: {} },
			untyped: { type: "object", properties, required: ["path"] },
			bare: { type: "object", properties: {} },
			notObject: { type: "object", properties: {} },
		});
	});

	it("passes a complete object schema through unchanged", async () => {
		const inputSchema = { type: "object", properties: { path: { type: "string" } } };
		expect((await sentToolSchemas([{ name: "read", inputSchema }])).read).toBe(inputSchema);
	});
});

describe("file chunk MIME validation", () => {
	beforeEach(() => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});
	});

	function reportsFile(mediaType: string): boolean {
		const progress = { report: vi.fn() };
		const file = { uint8Array: new TextEncoder().encode("{}"), mediaType };
		createProvider().handleStreamChunk({ type: "file", file } as any, progress);
		return progress.report.mock.calls.length > 0;
	}

	it("accepts valid MIME types", () => {
		const valid = ["text/plain", "image/png", "application/json", "audio/mpeg", "model/gltf+json"];
		for (const mime of valid) expect(reportsFile(mime)).toBe(true);
	});

	it("rejects invalid MIME types", () => {
		const invalid = ["cache_control", "textplain", "text/", "", "invalid", "a/b/c"];
		for (const mime of invalid) expect(reportsFile(mime)).toBe(false);
	});
});

describe("handleStreamChunk", () => {
	beforeEach(() => {
		hoisted.mockGetConfiguration.mockReturnValue({
			get: (_: string, d?: unknown) => d,
			inspect: () => undefined,
		});
	});

	it("ignores lifecycle events without reporting", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		const ignored = [
			"start",
			"finish",
			"abort",
			"text-start",
			"text-end",
			"source",
			"tool-result",
			"tool-input-start",
			"tool-input-delta",
			"tool-input-end",
			"tool-output-denied",
		];
		for (const type of ignored) provider.handleStreamChunk({ type } as any, progress);
		expect(progress.report).not.toHaveBeenCalled();
	});

	it("notes when the answer stopped at the output limit", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		expect(
			provider.handleStreamChunk({ type: "finish", finishReason: "length" } as any, progress),
		).toBe(true);
		expect(progress.report).toHaveBeenCalledTimes(1);
		expect(progress.report.mock.calls[0]?.[0].value).toContain("output token limit");

		progress.report.mockClear();
		provider.handleStreamChunk({ type: "finish", finishReason: "stop" } as any, progress);
		expect(progress.report).not.toHaveBeenCalled();
	});

	it("notes when the provider's content filter stopped the answer", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		expect(
			provider.handleStreamChunk(
				{ type: "finish", finishReason: "content-filter" } as any,
				progress,
			),
		).toBe(true);
		expect(progress.report).toHaveBeenCalledTimes(1);
		expect(progress.report.mock.calls[0]?.[0].value).toContain("content filter");
	});

	it("reports text-delta chunks using chunk.text", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		provider.handleStreamChunk({ type: "text-delta", text: "hello" } as any, progress);
		expect(progress.report).toHaveBeenCalledTimes(1);
		expect(progress.report.mock.calls[0]?.[0]).toBeInstanceOf(hoisted.MockLanguageModelTextPart);
	});

	it("reports reasoning-delta chunks as thinking parts", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		expect(
			provider.handleStreamChunk({ type: "reasoning-delta", text: "hmm" } as any, progress),
		).toBe(true);
		expect(progress.report.mock.calls[0]?.[0]).toBeInstanceOf(
			hoisted.MockLanguageModelThinkingPart,
		);
	});

	it("reports tool-call chunks using chunk.input", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		provider.handleStreamChunk(
			{ type: "tool-call", toolCallId: "c1", toolName: "search", input: { query: "test" } } as any,
			progress,
		);
		expect(progress.report).toHaveBeenCalledTimes(1);
		const reported = progress.report.mock.calls[0]?.[0];
		expect(reported).toBeInstanceOf(hoisted.MockLanguageModelToolCallPart);
		expect(reported.input).toEqual({ query: "test" });
	});

	it("keeps a tool call the gateway runs itself out of VS Code's tool loop", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		const result = provider.handleStreamChunk(
			{
				type: "tool-call",
				toolCallId: "c1",
				toolName: "perplexity_search",
				providerExecuted: true,
				input: { query: "vitest 4 release notes" },
			} as any,
			progress,
		);
		expect(result).toBe(false);
		expect(progress.report).not.toHaveBeenCalled();
	});

	it("reports provider-executed tool errors as errors", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		const result = provider.handleStreamChunk(
			{
				type: "tool-error",
				toolCallId: "c1",
				toolName: "web_search",
				providerExecuted: true,
				error: new Error("fail"),
			} as any,
			progress,
		);
		expect(result).toBe(true);
		expect(progress.report).toHaveBeenCalledTimes(1);
		expect(progress.report.mock.calls[0]?.[0].value).toContain("fail");
	});

	it("hands an invalid tool call to VS Code with object input and no chat error", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		const error = new Error("Invalid input for tool search: JSON parse failed");
		const call = {
			type: "tool-call",
			toolCallId: "c1",
			toolName: "search",
			input: '{"query": "te',
			dynamic: true,
			invalid: true,
			error,
		};
		const toolError = {
			type: "tool-error",
			toolCallId: "c1",
			toolName: "search",
			input: call.input,
			error: error.message,
			dynamic: true,
		};

		expect(provider.handleStreamChunk(call as any, progress)).toBe(true);
		expect(provider.handleStreamChunk(toolError as any, progress)).toBe(false);

		expect(progress.report).toHaveBeenCalledTimes(1);
		const reported = progress.report.mock.calls[0]?.[0];
		expect(reported).toBeInstanceOf(hoisted.MockLanguageModelToolCallPart);
		expect(reported.callId).toBe("c1");
		expect(reported.input).toEqual({});
	});

	it("keeps the parsed input of a call to an unknown tool", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		provider.handleStreamChunk(
			{
				type: "tool-call",
				toolCallId: "c2",
				toolName: "missing_tool",
				input: { path: "a" },
				dynamic: true,
				invalid: true,
				error: new Error("Model tried to call unavailable tool 'missing_tool'"),
			} as any,
			progress,
		);
		expect(progress.report).toHaveBeenCalledTimes(1);
		expect(progress.report.mock.calls[0]?.[0].input).toEqual({ path: "a" });
	});

	it("handles file chunks with valid MIME types, skips invalid", () => {
		const provider = createProvider();
		const valid = { report: vi.fn() };
		const invalid = { report: vi.fn() };

		provider.handleStreamChunk(
			{ type: "file", file: { uint8Array: new Uint8Array([1]), mediaType: "image/png" } } as any,
			valid,
		);
		provider.handleStreamChunk(
			{
				type: "file",
				file: { uint8Array: new Uint8Array([1]), mediaType: "cache_control" },
			} as any,
			invalid,
		);

		expect(valid.report).toHaveBeenCalledTimes(1);
		expect(invalid.report).not.toHaveBeenCalled();
	});

	it("handles unknown chunk types without crashing", () => {
		const provider = createProvider();
		const progress = { report: vi.fn() };
		expect(() =>
			provider.handleStreamChunk({ type: "unknown-type" } as any, progress),
		).not.toThrow();
	});
});

describe("convertMessages", () => {
	it("converts various content types without crashing", () => {
		const contents = [
			[new hoisted.MockLanguageModelTextPart("hello")],
			[new hoisted.MockLanguageModelToolCallPart("c1", "tool", {})],
			[new hoisted.MockLanguageModelToolResultPart("c1", [{ value: "result" }])],
			[],
		];
		contents.forEach((content) => {
			const msg = { role: 1, content } as unknown as LanguageModelChatMessage;
			expect(() => convertMessages([msg])).not.toThrow();
		});
	});

	it("maps tool result names from prior tool calls", () => {
		const messages = [
			{ role: 2, content: [new hoisted.MockLanguageModelToolCallPart("c1", "searchDocs", {})] },
			{
				role: 2,
				content: [new hoisted.MockLanguageModelToolResultPart("c1", [{ value: "result" }])],
			},
		] as unknown as LanguageModelChatMessage[];

		const { messages: converted } = convertMessages(messages);
		const toolResult = converted.find((m) => m.role === "tool" && Array.isArray(m.content));

		expect(toolResult).toBeDefined();
		expect((toolResult?.content as any)?.[0]?.toolName).toBe("searchDocs");
	});

	it("drops cache control parts instead of sending their marker as text", () => {
		const { messages } = convertMessages([
			{
				role: 1,
				content: [
					new hoisted.MockLanguageModelTextPart("Explain this"),
					hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control"),
				],
			},
			{
				role: 2,
				content: [
					new hoisted.MockLanguageModelTextPart("Sure."),
					hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control"),
				],
			},
		] as unknown as LanguageModelChatMessage[]);

		expect(messages).toEqual([
			{ role: "user", content: "Explain this" },
			{ role: "assistant", content: "Sure." },
		]);
	});

	it("drops thinking parts from earlier answers instead of sending the reasoning as text", () => {
		const { messages } = convertMessages([
			{ role: 1, content: [new hoisted.MockLanguageModelTextPart("Fix the bug")] },
			{
				role: 2,
				content: [
					new hoisted.MockLanguageModelThinkingPart("I should read the file first."),
					new hoisted.MockLanguageModelThinkingPart(["Then ", "edit it."]),
					new hoisted.MockLanguageModelTextPart("Reading it."),
					new hoisted.MockLanguageModelToolCallPart("c1", "read", { path: "a.ts" }),
				],
			},
			{
				role: 1,
				content: [
					new hoisted.MockLanguageModelToolResultPart("c1", [
						new hoisted.MockLanguageModelTextPart("const a = 1;"),
					]),
				],
			},
			{ role: 2, content: [new hoisted.MockLanguageModelThinkingPart("Only thinking.")] },
		] as unknown as LanguageModelChatMessage[]);

		expect(messages).toEqual([
			{ role: "user", content: "Fix the bug" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading it." },
					{ type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "a.ts" } },
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "c1",
						toolName: "read",
						output: { type: "text", value: "const a = 1;" },
					},
				],
			},
		]);
	});

	it("decodes textual data parts and replaces binary ones with a placeholder", () => {
		const { messages } = convertMessages([
			{
				role: 1,
				content: [
					hoisted.MockLanguageModelDataPart.json({ a: 1 }),
					new hoisted.MockLanguageModelDataPart(new Uint8Array([0, 255, 1]), "application/pdf"),
				],
			},
		] as unknown as LanguageModelChatMessage[]);

		expect(messages).toEqual([
			{ role: "user", content: '{"a":1}[Unsupported application/pdf content]' },
		]);
	});

	it("sends only image types providers accept as images", () => {
		const bytes = new Uint8Array([1, 2, 3]);
		const { messages } = convertMessages([
			{
				role: 1,
				content: [
					new hoisted.MockLanguageModelTextPart("Compare these"),
					hoisted.MockLanguageModelDataPart.image(bytes, "image/JPG"),
					hoisted.MockLanguageModelDataPart.image(bytes, "image/bmp"),
					hoisted.MockLanguageModelDataPart.text("<svg/>", "image/svg+xml"),
				],
			},
		] as unknown as LanguageModelChatMessage[]);

		expect(messages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "Compare these" },
					{ type: "image", image: "data:image/jpeg;base64,AQID" },
					{ type: "text", text: "[Unsupported image/bmp content]" },
					{ type: "text", text: "<svg/>" },
				],
			},
		]);
	});
});

describe("tool message conversion", () => {
	const {
		MockLanguageModelTextPart,
		MockLanguageModelToolCallPart,
		MockLanguageModelToolResultPart,
	} = hoisted;
	const { MockLanguageModelDataPart } = hoisted;

	function message(role: 1 | 2, content: unknown[]) {
		return { role, content } as unknown as LanguageModelChatMessage;
	}

	function toolResultOutput(content: unknown[], options?: { pdfInput?: boolean }) {
		const { messages } = convertMessages(
			[
				message(1, [new MockLanguageModelTextPart("Run it")]),
				message(2, [new MockLanguageModelToolCallPart("c1", "readFile", {})]),
				message(1, [new MockLanguageModelToolResultPart("c1", content)]),
			],
			options,
		);
		const tool = messages.find((m) => m.role === "tool");
		expect(tool).toBeDefined();
		return (tool?.content as any)?.[0]?.output;
	}

	it("serialises a JSON data part tool result instead of dropping it", () => {
		const output = toolResultOutput([MockLanguageModelDataPart.json({ ok: true, items: [1, 2] })]);

		expect(output).toEqual({ type: "text", value: '{"ok":true,"items":[1,2]}' });
	});

	it("sends an image data part tool result as file content", () => {
		const bytes = new Uint8Array([137, 80, 78, 71]);
		const output = toolResultOutput([
			new MockLanguageModelTextPart("Screenshot:"),
			MockLanguageModelDataPart.image(bytes, "image/png"),
		]);

		expect(output).toEqual({
			type: "content",
			value: [
				{ type: "text", text: "Screenshot:" },
				{ type: "file", mediaType: "image/png", data: { type: "data", data: bytes } },
			],
		});
	});

	it("sends a PDF tool result as file content only when the model takes PDF input", () => {
		const bytes = new Uint8Array([37, 80, 68, 70]);
		const content = [
			new MockLanguageModelTextPart("Report:"),
			new MockLanguageModelDataPart(bytes, "Application/PDF"),
		];

		expect(toolResultOutput(content)).toEqual({
			type: "text",
			value: "Report:[Unsupported tool result content]",
		});
		expect(toolResultOutput(content, { pdfInput: true })).toEqual({
			type: "content",
			value: [
				{ type: "text", text: "Report:" },
				{ type: "file", mediaType: "application/pdf", data: { type: "data", data: bytes } },
			],
		});
	});

	it("sends an SVG tool result as text and other unsendable images as a placeholder", () => {
		const output = toolResultOutput([
			MockLanguageModelDataPart.text("<svg/>", "image/svg+xml"),
			MockLanguageModelDataPart.image(new Uint8Array([1]), "image/tiff"),
		]);

		expect(output).toEqual({ type: "text", value: "<svg/>[Unsupported tool result content]" });
	});

	it("emits a placeholder result for content it cannot convert", () => {
		const output = toolResultOutput([{ value: { node: "prompt-tsx" } }]);

		expect(output).toEqual({ type: "text", value: "[Unsupported tool result content]" });
	});

	it("joins text parts of a tool result without inserting separators", () => {
		const output = toolResultOutput([
			new MockLanguageModelTextPart("con"),
			new MockLanguageModelTextPart("tent"),
		]);

		expect(output).toEqual({ type: "text", value: "content" });
	});

	it("groups parallel tool calls into one assistant message followed by one tool message", () => {
		const { messages } = convertMessages([
			message(1, [new MockLanguageModelTextPart("Check both files")]),
			message(2, [
				new MockLanguageModelTextPart("Reading them now."),
				new MockLanguageModelToolCallPart("c1", "readFile", { path: "a" }),
				new MockLanguageModelToolCallPart("c2", "readFile", { path: "b" }),
			]),
			message(1, [
				new MockLanguageModelToolResultPart("c1", [new MockLanguageModelTextPart("A")]),
				new MockLanguageModelToolResultPart("c2", [new MockLanguageModelTextPart("B")]),
			]),
		]);

		expect(messages).toEqual([
			{ role: "user", content: "Check both files" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading them now." },
					{ type: "tool-call", toolCallId: "c1", toolName: "readFile", input: { path: "a" } },
					{ type: "tool-call", toolCallId: "c2", toolName: "readFile", input: { path: "b" } },
				],
			},
			{
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "c1",
						toolName: "readFile",
						output: { type: "text", value: "A" },
					},
					{
						type: "tool-result",
						toolCallId: "c2",
						toolName: "readFile",
						output: { type: "text", value: "B" },
					},
				],
			},
		]);
	});

	it("keeps user text that accompanies tool results after the tool message", () => {
		const { messages } = convertMessages([
			message(1, [new MockLanguageModelTextPart("Go")]),
			message(2, [new MockLanguageModelToolCallPart("c1", "run", {})]),
			message(1, [
				new MockLanguageModelToolResultPart("c1", [new MockLanguageModelTextPart("done")]),
				new MockLanguageModelTextPart("Now summarise"),
			]),
		]);

		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
		expect(messages[3]).toEqual({ role: "user", content: "Now summarise" });
	});
});

describe("unanswered tool calls", () => {
	const {
		MockLanguageModelTextPart,
		MockLanguageModelToolCallPart,
		MockLanguageModelToolResultPart,
	} = hoisted;

	function message(role: 1 | 2, content: unknown[]) {
		return { role, content } as unknown as LanguageModelChatMessage;
	}

	function placeholder(toolCallId: string, toolName: string) {
		return {
			type: "tool-result",
			toolCallId,
			toolName,
			output: { type: "text", value: "[No result was returned for this tool call]" },
		};
	}

	it("answers a call left without a result before the next user message", () => {
		const { messages } = convertMessages([
			message(1, [new MockLanguageModelTextPart("Fix the bug")]),
			message(2, [
				new MockLanguageModelTextPart("Reading it."),
				new MockLanguageModelToolCallPart("c1", "read", { path: "a.ts" }),
			]),
			message(1, [new MockLanguageModelTextPart("Never mind")]),
		]);

		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
		expect(messages[2]).toEqual({ role: "tool", content: [placeholder("c1", "read")] });
	});

	it("adds the missing result to the results VS Code did send", () => {
		const { messages } = convertMessages([
			message(1, [new MockLanguageModelTextPart("Go")]),
			message(2, [
				new MockLanguageModelToolCallPart("c1", "read", {}),
				new MockLanguageModelToolCallPart("c2", "list", {}),
			]),
			message(1, [
				new MockLanguageModelToolResultPart("c1", [new MockLanguageModelTextPart("ok")]),
			]),
		]);

		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
		expect(messages[2]?.content).toEqual([
			{
				type: "tool-result",
				toolCallId: "c1",
				toolName: "read",
				output: { type: "text", value: "ok" },
			},
			placeholder("c2", "list"),
		]);
	});

	it("leaves answered calls as they are", () => {
		const { messages } = convertMessages([
			message(1, [new MockLanguageModelTextPart("Go")]),
			message(2, [new MockLanguageModelToolCallPart("c1", "read", {})]),
			message(1, [
				new MockLanguageModelToolResultPart("c1", [new MockLanguageModelTextPart("ok")]),
			]),
			message(1, [new MockLanguageModelTextPart("Thanks")]),
		]);

		expect(JSON.stringify(messages)).not.toContain("No result was returned");
	});

	it("gives the AI SDK a prompt it accepts for a call the chat ends on", async () => {
		const { streamText } = await vi.importActual<typeof import("ai")>("ai");
		const { MockLanguageModelV4, convertArrayToReadableStream } = await import("ai/test");
		const model = new MockLanguageModelV4({
			doStream: async () => ({
				stream: convertArrayToReadableStream([
					{
						type: "finish",
						finishReason: { unified: "stop", raw: "stop" },
						usage: {
							inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
							outputTokens: { total: 0, text: 0, reasoning: 0 },
						},
					},
				]),
			}),
		});
		const { messages } = convertMessages([
			message(1, [new MockLanguageModelTextPart("Go")]),
			message(2, [new MockLanguageModelToolCallPart("c1", "read", {})]),
		]);

		const errors: unknown[] = [];
		for await (const part of streamText({ model, messages }).fullStream) {
			if (part.type === "error") errors.push(part.error);
		}

		expect(errors).toEqual([]);
		expect(model.doStreamCalls[0]?.prompt.at(-1)).toMatchObject({
			role: "tool",
			content: [{ type: "tool-result", toolCallId: "c1" }],
		});
	});
});

describe("instruction extraction", () => {
	function textMessage(role: 1 | 2, text: string) {
		return {
			role,
			content: [new hoisted.MockLanguageModelTextPart(text)],
		} as unknown as LanguageModelChatMessage;
	}

	it("moves pre-user assistant messages into instructions instead of the messages array", () => {
		const { messages, instructions } = convertMessages([
			textMessage(2, "You are a helpful assistant."),
			textMessage(1, "Hello"),
		]);

		expect(instructions).toBe("You are a helpful assistant.");
		expect(messages).toEqual([{ role: "user", content: "Hello" }]);
	});

	it("joins multiple pre-user messages into a single instruction block", () => {
		const { messages, instructions } = convertMessages([
			textMessage(2, "First rule."),
			textMessage(2, "Second rule."),
			textMessage(1, "Hello"),
		]);

		expect(instructions).toBe("First rule.\n\nSecond rule.");
		expect(messages).toHaveLength(1);
	});

	it("leaves assistant replies after the first user message in the conversation", () => {
		const { messages, instructions } = convertMessages([
			textMessage(1, "Hello"),
			textMessage(2, "Hi there"),
			textMessage(1, "How are you?"),
		]);

		expect(instructions).toBeUndefined();
		expect(messages).toEqual([
			{ role: "user", content: "Hello" },
			{ role: "assistant", content: "Hi there" },
			{ role: "user", content: "How are you?" },
		]);
	});

	it("keeps assistant messages when the conversation has no user message", () => {
		const { messages, instructions } = convertMessages([textMessage(2, "Only an assistant turn")]);

		expect(instructions).toBeUndefined();
		expect(messages).toEqual([{ role: "assistant", content: "Only an assistant turn" }]);
	});

	it("never emits system role messages in the messages array", () => {
		const { messages } = convertMessages([
			textMessage(2, "You are a helpful assistant."),
			textMessage(1, "Hello"),
		]);

		expect(messages.some((msg) => msg.role === "system")).toBe(false);
	});
});

describe("provideTokenCount", () => {
	const model = { id: "openai/gpt-4o" } as never;
	const token = {} as never;
	const overhead = 4;
	const imageTokens = 1600;
	const count = (content: unknown[]) =>
		createProvider().provideTokenCount(
			model,
			{ role: 1, content } as unknown as LanguageModelChatMessage,
			token,
		);
	const textOnly = new hoisted.MockLanguageModelTextPart("q".repeat(40));
	const textOnlyCount = 10 + overhead;

	it("estimates a string at four characters a token", async () => {
		expect(await createProvider().provideTokenCount(model, "a".repeat(10), token)).toBe(3);
	});

	it("adds a per message overhead to text parts", async () => {
		expect(await count([textOnly])).toBe(textOnlyCount);
		expect(await count([])).toBe(overhead);
	});

	it("counts the text inside tool results", async () => {
		const result = new hoisted.MockLanguageModelToolResultPart("call_1", [
			new hoisted.MockLanguageModelTextPart("a".repeat(400)),
			hoisted.MockLanguageModelDataPart.text("b".repeat(400), "text/plain"),
		]);

		expect(await count([textOnly, result])).toBe(textOnlyCount + 200);
	});

	it("counts the name and input of tool calls", async () => {
		const call = new hoisted.MockLanguageModelToolCallPart("call_1", "read", { path: "a.ts" });

		expect(await count([textOnly, call])).toBe(
			Math.ceil((40 + 'read{"path":"a.ts"}'.length) / 4) + overhead,
		);
	});

	it("counts textual and JSON data parts by their decoded length", async () => {
		expect(
			await count([textOnly, hoisted.MockLanguageModelDataPart.text("c".repeat(40), "text/plain")]),
		).toBe(textOnlyCount + 10);
		expect(
			await count([textOnly, hoisted.MockLanguageModelDataPart.json({ key: "v".repeat(30) })]),
		).toBe(textOnlyCount + 10);
	});

	it("counts each image at a fixed estimate, inside tool results too", async () => {
		const image = hoisted.MockLanguageModelDataPart.image(new Uint8Array(10_000), "image/png");
		const result = new hoisted.MockLanguageModelToolResultPart("call_1", [image]);

		expect(await count([textOnly, image])).toBe(textOnlyCount + imageTokens);
		expect(await count([textOnly, image, result])).toBe(textOnlyCount + 2 * imageTokens);
	});

	it("counts an SVG by its text and an image type that is not sent as nothing", async () => {
		expect(
			await count([
				textOnly,
				hoisted.MockLanguageModelDataPart.text("s".repeat(40), "image/svg+xml"),
				hoisted.MockLanguageModelDataPart.image(new Uint8Array(400), "image/bmp"),
			]),
		).toBe(textOnlyCount + 10);
	});

	it("ignores thinking parts, which are not sent", async () => {
		expect(
			await count([textOnly, new hoisted.MockLanguageModelThinkingPart("r".repeat(400))]),
		).toBe(textOnlyCount);
	});

	it("counts each PDF page for a model the gateway lists as taking PDF input", async () => {
		const pdfPageTokens = 3000 + imageTokens;
		const pdf = (body: string) =>
			new hoisted.MockLanguageModelDataPart(new TextEncoder().encode(body), "application/pdf");
		const twoPages = pdf(
			"%PDF-1.4 1 0 obj <</Type /Pages /Count 2>> 2 0 obj <</Type/Page>> 3 0 obj <</Type /Page /Parent 1 0 R>>",
		);
		const result = new hoisted.MockLanguageModelToolResultPart("call_1", [
			pdf("%PDF-1.7 compressed"),
		]);

		expect(await count([textOnly, twoPages, result])).toBe(textOnlyCount);
		expect(hoisted.mockAcceptsPdf).toHaveBeenLastCalledWith("openai/gpt-4o");

		hoisted.mockAcceptsPdf.mockReturnValueOnce(true);
		expect(await count([textOnly, twoPages, result])).toBe(textOnlyCount + 3 * pdfPageTokens);
	});

	it("counts the PDF pages kept in compressed object streams", async () => {
		const pdfPageTokens = 3000 + imageTokens;
		const pages =
			"<</Type /Page /Parent 1 0 R>> <</Type/Page>> <</Type /Pages /Count 3>> <</Type /Page>>";
		const objectStream = (body: Uint8Array, filter = "/Filter /FlateDecode") => [
			new TextEncoder().encode(
				`5 0 obj <</Type /ObjStm /N 4 /First 20 ${filter} /Length ${body.length}>> stream\r\n`,
			),
			body,
			new TextEncoder().encode("\r\nendstream endobj "),
		];
		const pdf = (...chunks: Uint8Array[][]) => {
			const parts = [new TextEncoder().encode("%PDF-1.5 "), ...chunks.flat()];
			const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
			let offset = 0;
			for (const part of parts) {
				bytes.set(part, offset);
				offset += part.length;
			}
			return new hoisted.MockLanguageModelDataPart(bytes, "application/pdf");
		};
		const compressed = deflateSync(pages);
		const threePages = pdf(objectStream(compressed));
		const corrupt = pdf(objectStream(new Uint8Array([1, 2, 3, 4])));
		const unfiltered = pdf(objectStream(new TextEncoder().encode("plain"), ""));

		for (let call = 0; call < 4; call++) hoisted.mockAcceptsPdf.mockReturnValueOnce(true);
		expect(await count([textOnly, threePages])).toBe(textOnlyCount + 3 * pdfPageTokens);
		expect(await count([textOnly, threePages])).toBe(textOnlyCount + 3 * pdfPageTokens);
		expect(await count([textOnly, corrupt])).toBe(textOnlyCount + pdfPageTokens);
		expect(await count([textOnly, unfiltered])).toBe(textOnlyCount + pdfPageTokens);
	});

	it("ignores binary and cache control data parts", async () => {
		expect(
			await count([
				textOnly,
				new hoisted.MockLanguageModelDataPart(new Uint8Array(400), "application/octet-stream"),
				hoisted.MockLanguageModelDataPart.text("ephemeral", "cache_control"),
			]),
		).toBe(textOnlyCount);
	});
});
