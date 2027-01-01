import * as vscode from "vscode";
import { getConfig } from "./config";
import { EXTENSION_ID } from "./constants";
import { type Credits, type DiagnosticsSession, readCredits } from "./diagnostics";
import { extractErrorMessage, logger } from "./logger";

export interface StatusBarSession extends DiagnosticsSession {
	id: string;
}

const BALANCE_FORMAT = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});

function formatAmount(amount: string): string {
	const value = Number(amount);
	return Number.isFinite(value) ? BALANCE_FORMAT.format(value) : amount;
}

/** The active session's credit balance, refreshed on events only, never on a timer. */
export class CreditsStatusBar implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly subscriptions: vscode.Disposable[];
	private inflight: Promise<void> | undefined;
	private refreshAgain = false;
	private disposed = false;
	private last: { sessionId: string; label: string; credits: Credits } | undefined;

	constructor(
		private readonly getActiveSession: () => Promise<StatusBarSession | null>,
		onDidChangeSessions: vscode.Event<unknown>,
	) {
		this.item = vscode.window.createStatusBarItem(
			`${EXTENSION_ID}.credits`,
			vscode.StatusBarAlignment.Right,
		);
		this.item.name = vscode.l10n.t("Vercel AI Gateway Credits");
		this.item.command = `${EXTENSION_ID}.checkConnection`;
		this.subscriptions = [
			onDidChangeSessions(() => void this.refresh()),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration(`${EXTENSION_ID}.statusBar`) ||
					event.affectsConfiguration(`${EXTENSION_ID}.endpoint`)
				) {
					void this.refresh();
				}
			}),
		];
	}

	/** One credits request at a time; a refresh asked for meanwhile runs once after it. */
	refresh(): Promise<void> {
		if (this.inflight) {
			this.refreshAgain = true;
			return this.inflight;
		}
		this.inflight = this.update().finally(() => {
			this.inflight = undefined;
			if (this.refreshAgain && !this.disposed) {
				this.refreshAgain = false;
				void this.refresh();
			}
		});
		return this.inflight;
	}

	private async update(): Promise<void> {
		const { endpoint, timeout, statusBar } = getConfig();
		if (!statusBar) {
			this.hide();
			return;
		}
		let session: StatusBarSession | null;
		try {
			session = await this.getActiveSession();
		} catch (error) {
			logger.info(`Status bar balance not refreshed: ${extractErrorMessage(error)}`);
			this.showStale(undefined);
			return;
		}
		if (!session) {
			this.last = undefined;
			this.hide();
			return;
		}
		const read = await readCredits(session.accessToken, endpoint, timeout);
		if (read.credits) {
			this.last = { sessionId: session.id, label: session.account.label, credits: read.credits };
			this.show(false);
		} else if (read.status === 401 || read.status === 403) {
			// An OIDC token may have no access to the balance for good, so there is nothing to show.
			this.last = undefined;
			this.hide();
		} else {
			this.showStale(session.id);
		}
	}

	private showStale(sessionId: string | undefined): void {
		// Another session's balance would be wrong, not just old.
		if (sessionId !== undefined && this.last?.sessionId !== sessionId) {
			this.last = undefined;
		}
		if (this.last) {
			this.show(true);
		} else {
			this.hide();
		}
	}

	private show(stale: boolean): void {
		if (this.disposed || !this.last) return;
		const { label, credits } = this.last;
		const balance = formatAmount(credits.balance);
		const used = formatAmount(credits.totalUsed);
		const summary = stale
			? vscode.l10n.t("Gateway credits: {0} left, {1} used (stale)", balance, used)
			: vscode.l10n.t("Gateway credits: {0} left, {1} used", balance, used);
		this.item.text = `$(credit-card) ${balance}`;
		this.item.tooltip = [
			summary,
			vscode.l10n.t("Session: {0}", label),
			vscode.l10n.t("Click to run Check Connection."),
		].join("\n");
		this.item.show();
	}

	private hide(): void {
		if (!this.disposed) this.item.hide();
	}

	dispose(): void {
		this.disposed = true;
		for (const subscription of this.subscriptions) subscription.dispose();
		this.item.dispose();
	}
}
