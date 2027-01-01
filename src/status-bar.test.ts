import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
	const item = {
		text: "",
		tooltip: undefined as string | undefined,
		name: undefined as string | undefined,
		command: undefined as string | undefined,
		visible: false,
		show: vi.fn(() => {
			item.visible = true;
		}),
		hide: vi.fn(() => {
			item.visible = false;
		}),
		dispose: vi.fn(),
	};
	return {
		item,
		statusBarSetting: { globalValue: undefined as unknown },
		configListeners: [] as ((event: { affectsConfiguration: (key: string) => boolean }) => void)[],
	};
});

vi.mock("vscode", () => ({
	l10n: {
		t: (message: string, ...args: unknown[]) =>
			message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
	},
	StatusBarAlignment: { Left: 1, Right: 2 },
	window: { createStatusBarItem: vi.fn(() => hoisted.item) },
	workspace: {
		getConfiguration: vi.fn(() => ({
			get: vi.fn((_: string, d: unknown) => d),
			inspect: vi.fn((key: string) =>
				key === "statusBar" ? { key, ...hoisted.statusBarSetting } : undefined,
			),
		})),
		onDidChangeConfiguration: vi.fn((listener) => {
			hoisted.configListeners.push(listener);
			return { dispose: vi.fn() };
		}),
	},
}));

vi.mock("./logger", async (importOriginal) => ({
	...(await importOriginal<typeof import("./logger")>()),
	logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), show: vi.fn() },
}));

import * as vscode from "vscode";
import { CreditsStatusBar, type StatusBarSession } from "./status-bar";

const TOKEN = "vck_secret_token_value";
const work: StatusBarSession = {
	id: "work",
	accessToken: TOKEN,
	account: { label: "Work" },
	method: "api-key",
};

function creditsReply(balance: string, totalUsed: string) {
	return { ok: true, status: 200, json: async () => ({ balance, total_used: totalUsed }) };
}

function statusReply(status: number) {
	return { ok: false, status, json: async () => ({}) };
}

function setup(initial: StatusBarSession | null = work) {
	let session = initial;
	const sessionListeners: (() => void)[] = [];
	const onDidChangeSessions = vi.fn((listener: (event: unknown) => unknown) => {
		sessionListeners.push(() => listener(undefined));
		return { dispose: vi.fn() };
	});
	const bar = new CreditsStatusBar(async () => session, onDidChangeSessions);
	return {
		bar,
		setSession(next: StatusBarSession | null) {
			session = next;
			for (const listener of sessionListeners) listener();
		},
	};
}

describe("CreditsStatusBar", () => {
	const { item } = hoisted;

	beforeEach(() => {
		Object.assign(item, { text: "", tooltip: undefined, visible: false });
		item.show.mockClear();
		item.hide.mockClear();
		hoisted.statusBarSetting.globalValue = undefined;
		hoisted.configListeners.length = 0;
		vi.unstubAllGlobals();
	});

	it("shows the balance on the right and opens Check Connection on click", async () => {
		const fetchMock = vi.fn(async (_url: unknown) => creditsReply("12.345", "7.5"));
		vi.stubGlobal("fetch", fetchMock);
		const { bar } = setup();

		await bar.refresh();

		expect(vscode.window.createStatusBarItem).toHaveBeenCalledWith(
			"vercelAiGateway.credits",
			vscode.StatusBarAlignment.Right,
		);
		expect(item.command).toBe("vercelAiGateway.checkConnection");
		expect(item.visible).toBe(true);
		expect(item.text).toBe("$(credit-card) $12.35");
		expect(item.tooltip).toBe(
			"Gateway credits: $12.35 left, $7.50 used\nSession: Work\nClick to run Check Connection.",
		);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://ai-gateway.vercel.sh/v1/credits");
	});

	it("refreshes after a session change", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(creditsReply("10", "0"))
				.mockResolvedValueOnce(creditsReply("3", "1")),
		);
		const { bar, setSession } = setup();
		await bar.refresh();

		setSession({ ...work, id: "personal", account: { label: "Personal" } });

		await vi.waitFor(() => expect(item.text).toBe("$(credit-card) $3.00"));
		expect(item.tooltip).toContain("Session: Personal");
	});

	it("sends one credits request at a time and refreshes once more after it", async () => {
		let release: (() => void) | undefined;
		const fetchMock = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						release = () => resolve(creditsReply("10", "0"));
					}),
			)
			.mockResolvedValue(creditsReply("9", "1"));
		vi.stubGlobal("fetch", fetchMock);
		const { bar } = setup();

		const first = bar.refresh();
		void bar.refresh();
		void bar.refresh();
		await vi.waitFor(() => expect(release).toBeDefined());
		expect(fetchMock).toHaveBeenCalledTimes(1);
		release?.();
		await first;

		await vi.waitFor(() => expect(item.text).toBe("$(credit-card) $9.00"));
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("stays hidden without a session and sends nothing", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { bar } = setup(null);

		await bar.refresh();

		expect(item.visible).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("hides after the last session is removed", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => creditsReply("10", "0")),
		);
		const { bar, setSession } = setup();
		await bar.refresh();
		expect(item.visible).toBe(true);

		setSession(null);

		await vi.waitFor(() => expect(item.visible).toBe(false));
	});

	it.each([[401], [403]])("hides when the gateway answers %i to the balance", async (status) => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(creditsReply("10", "0"))
				.mockResolvedValueOnce(statusReply(status)),
		);
		const { bar } = setup();
		await bar.refresh();

		await bar.refresh();

		expect(item.visible).toBe(false);
	});

	it("stays hidden when the setting is off in user settings", async () => {
		hoisted.statusBarSetting.globalValue = false;
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const { bar } = setup();

		await bar.refresh();

		expect(item.visible).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("hides when the setting is turned off", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => creditsReply("10", "0")),
		);
		const { bar } = setup();
		await bar.refresh();

		hoisted.statusBarSetting.globalValue = false;
		for (const listener of hoisted.configListeners) {
			listener({ affectsConfiguration: (key) => key === "vercelAiGateway.statusBar" });
		}

		await vi.waitFor(() => expect(item.visible).toBe(false));
	});

	it("keeps the last balance and marks it stale when a refresh fails", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(creditsReply("10", "2"))
				.mockRejectedValueOnce(new Error("network down")),
		);
		const { bar } = setup();
		await bar.refresh();

		await bar.refresh();

		expect(item.visible).toBe(true);
		expect(item.text).toBe("$(credit-card) $10.00");
		expect(item.tooltip).toContain("Gateway credits: $10.00 left, $2.00 used (stale)");
	});

	it("does not show another session's balance as stale", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(creditsReply("10", "0"))
				.mockResolvedValueOnce(statusReply(500)),
		);
		const { bar, setSession } = setup();
		await bar.refresh();

		setSession({ ...work, id: "personal", account: { label: "Personal" } });

		await vi.waitFor(() => expect(item.visible).toBe(false));
	});

	it("never puts the token in the text or tooltip", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => creditsReply("10", "0")),
		);
		const { bar } = setup();

		await bar.refresh();

		expect(JSON.stringify([item.text, item.tooltip])).not.toContain(TOKEN);
	});
});
