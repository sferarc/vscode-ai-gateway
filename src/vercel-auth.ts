import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { TOKEN_REFRESH_MARGIN, VERCEL_API_TIMEOUT_MS } from "./constants";
import { AuthCancelledError } from "./errors";
import { logger } from "./logger";

interface VercelTokenResponse {
	token: string;
}

interface TokenPayload {
	exp?: number;
}

interface StoredOidcToken {
	token: string;
	expiresAt: number;
	projectId: string;
	projectName: string;
	teamId?: string;
	teamName?: string;
}

interface Team {
	id: string;
	name: string | null;
	slug: string;
}

interface Project {
	id: string;
	name: string;
}

interface PaginatedResponse {
	[key: string]: unknown;
	pagination?: { next?: number | string | null };
}

class VercelOidcTokenError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message);
		this.name = "VercelOidcTokenError";
		if (cause) {
			this.cause = cause;
		}
	}
}

// Mirrors xdg-portable 7.3.0, which the Vercel CLI uses through xdg-app-paths to place com.vercel.cli.
function getUserDataDir(): string {
	if (process.env.XDG_DATA_HOME) {
		return process.env.XDG_DATA_HOME;
	}

	switch (os.platform()) {
		case "darwin":
			return path.join(os.homedir(), "Library", "Application Support");
		case "win32":
			return path.join(
				process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
				"xdg.data",
			);
		default:
			return path.join(os.homedir(), ".local", "share");
	}
}

function getVercelCliToken(): string | null {
	const tokenPath = path.join(getUserDataDir(), "com.vercel.cli", "auth.json");
	if (!fs.existsSync(tokenPath)) {
		return null;
	}

	try {
		const tokenData = fs.readFileSync(tokenPath, "utf8");
		const authJson = JSON.parse(tokenData);
		return typeof authJson?.token === "string" && authJson.token !== "" ? authJson.token : null;
	} catch {
		return null;
	}
}

function getTokenPayload(token: string): TokenPayload {
	try {
		const [, payload] = token.split(".");
		if (!payload) {
			throw new VercelOidcTokenError("Invalid JWT token");
		}
		const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
		const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
		return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
	} catch {
		throw new VercelOidcTokenError("Invalid JWT token");
	}
}

function isExpired(expiresAt: number): boolean {
	return expiresAt < Date.now() + TOKEN_REFRESH_MARGIN;
}

// Default token expiration: 1 hour from now
const DEFAULT_TOKEN_EXPIRATION_MS = 60 * 60 * 1000;

function createStoredToken(
	tokenResponse: VercelTokenResponse,
	projectId: string,
	projectName: string,
	teamId?: string,
	teamName?: string,
): StoredOidcToken {
	const payload = getTokenPayload(tokenResponse.token);

	// Handle missing or invalid expiration field
	let expiresAt: number;
	if (typeof payload.exp === "number" && !Number.isNaN(payload.exp)) {
		expiresAt = payload.exp * 1000;
	} else {
		// Default to 1 hour from now if exp is missing or invalid
		logger.warn("JWT token missing or invalid exp field, using default expiration");
		expiresAt = Date.now() + DEFAULT_TOKEN_EXPIRATION_MS;
	}

	return {
		token: tokenResponse.token,
		expiresAt,
		projectId,
		projectName,
		teamId,
		teamName,
	};
}

export type VercelCliStatus = "logged-in" | "logged-out" | "not-installed";

function isVercelCliOnPath(): boolean {
	const names = os.platform() === "win32" ? ["vercel.cmd", "vercel.exe", "vercel.ps1"] : ["vercel"];
	return (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter(Boolean)
		.some((dir) => names.some((name) => fs.existsSync(path.join(dir, name))));
}

export function getVercelCliStatus(): VercelCliStatus {
	if (getVercelCliToken() !== null) {
		return "logged-in";
	}
	// The CLI creates its data directory on first run, which covers installs outside PATH.
	const installed =
		isVercelCliOnPath() || fs.existsSync(path.join(getUserDataDir(), "com.vercel.cli"));
	return installed ? "logged-out" : "not-installed";
}

const VERCEL_API = "https://api.vercel.com";
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;

function vercelApiUrl(pathname: string, teamId?: string): URL {
	const url = new URL(pathname, VERCEL_API);
	if (teamId) {
		url.searchParams.set("teamId", teamId);
	}
	return url;
}

// Races the request against the timer so a mock or runtime that ignores the abort still settles.
async function withVercelTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const error = new VercelOidcTokenError(
				`Timed out contacting Vercel after ${VERCEL_API_TIMEOUT_MS} ms`,
			);
			controller.abort(error);
			reject(error);
		}, VERCEL_API_TIMEOUT_MS);
	});
	try {
		return await Promise.race([run(controller.signal), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

async function fetchAllPages<T>(
	authToken: string,
	url: URL,
	key: "teams" | "projects",
): Promise<T[]> {
	const items: T[] = [];
	let until: number | string | null = null;

	for (let page = 0; page < MAX_PAGES; page++) {
		const pageUrl = new URL(url);
		pageUrl.searchParams.set("limit", String(PAGE_LIMIT));
		if (until !== null) {
			pageUrl.searchParams.set("until", String(until));
		}

		const data = await withVercelTimeout(async (signal) => {
			const response = await fetch(pageUrl, {
				headers: {
					Authorization: `Bearer ${authToken}`,
				},
				signal,
			});

			if (!response.ok) {
				throw new Error(`Failed to fetch ${key}: ${response.status} ${response.statusText}`.trim());
			}

			return (await response.json()) as PaginatedResponse;
		});
		const pageItems = data[key];
		if (Array.isArray(pageItems)) {
			items.push(...(pageItems as T[]));
		}

		until = data.pagination?.next ?? null;
		if (until === null) {
			return items;
		}
	}

	logger.warn(`Stopped loading ${key} after ${MAX_PAGES} pages`);
	return items;
}

async function getVercelOidcToken(
	authToken: string,
	projectId: string,
	teamId?: string,
): Promise<VercelTokenResponse | null> {
	try {
		const url = vercelApiUrl(`/v1/projects/${encodeURIComponent(projectId)}/token`, teamId);
		url.searchParams.set("source", "vercel-oidc-refresh");
		const tokenRes = await withVercelTimeout(async (signal) => {
			const res = await fetch(url, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${authToken}`,
				},
				signal,
			});

			if (!res.ok) {
				throw new VercelOidcTokenError(
					`Failed to refresh OIDC token: ${res.status} ${res.statusText}`.trim(),
				);
			}

			return (await res.json()) as { token?: string };
		});

		if (!tokenRes || typeof tokenRes.token !== "string") {
			throw new VercelOidcTokenError("Invalid token response from Vercel API");
		}

		return tokenRes as VercelTokenResponse;
	} catch (error) {
		if (error instanceof VercelOidcTokenError) {
			throw error;
		}
		throw new VercelOidcTokenError(
			`Network error: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : vscode.l10n.t("Unknown error");
}

async function selectTeam(authToken: string): Promise<Team | null> {
	try {
		const teams = await fetchAllPages<Team>(authToken, vercelApiUrl("/v2/teams"), "teams");

		// Always include "Personal Account" option at the top
		const options: Array<{
			label: string;
			description: string;
			value: Team | null;
		}> = [
			{
				label: vscode.l10n.t("Personal Account"),
				description: vscode.l10n.t("Use your personal Vercel account"),
				value: null,
			},
		];

		// Add team options
		for (const team of teams) {
			options.push({
				label: team.name || team.slug,
				description: vscode.l10n.t("Team: {0}", team.slug),
				value: { id: team.id, name: team.name, slug: team.slug },
			});
		}

		const selected = await vscode.window.showQuickPick(options, {
			placeHolder: vscode.l10n.t("Select a team or personal account"),
		});

		if (!selected) {
			throw new AuthCancelledError("Team selection cancelled");
		}

		return selected.value;
	} catch (error) {
		if (error instanceof VercelOidcTokenError || error instanceof AuthCancelledError) {
			throw error;
		}
		throw new VercelOidcTokenError(vscode.l10n.t("Failed to load teams: {0}", errorText(error)));
	}
}

async function selectProject(
	authToken: string,
	team: Team | null,
): Promise<{ id: string; name: string }> {
	try {
		const projects = await fetchAllPages<Project>(
			authToken,
			vercelApiUrl("/v10/projects", team?.id),
			"projects",
		);
		logger.debug(`Loaded ${projects.length} projects`);

		const options = projects.map((project) => ({
			label: project.name,
			description: vscode.l10n.t("ID: {0}", project.id),
			value: { id: project.id, name: project.name },
		}));

		const selected = await vscode.window.showQuickPick(options, {
			placeHolder: vscode.l10n.t("Select a project"),
		});

		if (!selected) {
			throw new AuthCancelledError("Project selection is required");
		}

		return selected.value;
	} catch (error) {
		if (error instanceof VercelOidcTokenError || error instanceof AuthCancelledError) {
			throw error;
		}
		throw new VercelOidcTokenError(vscode.l10n.t("Failed to load projects: {0}", errorText(error)));
	}
}

export async function createInteractiveOidcSession(): Promise<StoredOidcToken> {
	const authToken = getVercelCliToken();
	if (!authToken) {
		throw new VercelOidcTokenError(vscode.l10n.t("Vercel CLI not logged in"));
	}

	try {
		// Interactive team selection
		const team = await selectTeam(authToken);

		// Interactive project selection
		const project = await selectProject(authToken, team);

		// Create OIDC token
		const newToken = await getVercelOidcToken(authToken, project.id, team?.id);
		if (!newToken) {
			throw new VercelOidcTokenError(vscode.l10n.t("Failed to create OIDC token"));
		}

		return createStoredToken(newToken, project.id, project.name, team?.id, team?.name || undefined);
	} catch (error) {
		if (error instanceof VercelOidcTokenError || error instanceof AuthCancelledError) {
			throw error;
		}
		throw new VercelOidcTokenError(
			vscode.l10n.t("Failed to create interactive OIDC session: {0}", errorText(error)),
		);
	}
}

export async function refreshOidcToken(storedToken: StoredOidcToken): Promise<StoredOidcToken> {
	if (!isExpired(storedToken.expiresAt)) {
		return storedToken;
	}

	const authToken = getVercelCliToken();
	if (!authToken) {
		throw new VercelOidcTokenError("Vercel CLI not logged in");
	}

	const newToken = await getVercelOidcToken(authToken, storedToken.projectId, storedToken.teamId);
	if (!newToken) {
		throw new VercelOidcTokenError("Failed to refresh OIDC token");
	}

	return createStoredToken(
		newToken,
		storedToken.projectId,
		storedToken.projectName,
		storedToken.teamId,
		storedToken.teamName,
	);
}
