import { Platform } from "obsidian";
import type {
	ArtifactType,
	CitationMeta,
	ImportMode,
	IngestHttpResponse,
	IngestPayload,
	IngestServerCallbacks,
	IngestTransport,
	SplitMode,
} from "./types";

export const MAX_INGEST_BODY_BYTES = 10 * 1024 * 1024; // 10 MB
export const BODY_READ_TIMEOUT_MS = 15_000; // 15 seconds

const VALID_TRANSPORTS: ReadonlySet<IngestTransport> = new Set([
	"clipboard",
	"modal",
	"uri",
	"extension",
	"http-api",
	"drop-folder",
]);

const VALID_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set([
	"chat",
	"studio_note",
	"study_guide",
	"briefing",
	"faq",
	"timeline",
	"mind_map",
	"audio",
	"unknown",
]);

const VALID_IMPORT_MODES: ReadonlySet<ImportMode> = new Set([
	"auto",
	"preview",
]);

const VALID_SPLIT_MODES: ReadonlySet<SplitMode> = new Set([
	"auto",
	"sentinel",
	"heading",
	"delimiter",
	"briefing",
	"study_guide",
	"faq",
	"timeline",
	"chat",
]);

/**
 * Minimal structural interfaces for Node's `http` module so we have ZERO
 * top-level Node imports (preserving `isDesktopOnly: false` mobile safety).
 */
export interface NodeSocketLike {
	destroy: () => void;
	on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface NodeIncomingMessageLike {
	method?: string;
	url?: string;
	headers: Record<string, string | string[] | undefined>;
	on: (event: string, listener: (...args: unknown[]) => void) => void;
	resume?: () => void;
	destroy?: () => void;
}

export interface NodeServerResponseLike {
	statusCode: number;
	headersSent?: boolean;
	writableEnded?: boolean;
	setHeader: (name: string, value: string) => void;
	writeHead: (statusCode: number, headers?: Record<string, string>) => void;
	end: (chunk?: string) => void;
}

export interface NodeHttpServerLike {
	listen: (port: number, hostname: string, callback?: () => void) => void;
	close: (callback?: (err?: Error) => void) => void;
	address: () => { port: number; address?: string } | string | null;
	on: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface NodeHttpModuleLike {
	createServer: (
		listener: (
			req: NodeIncomingMessageLike,
			res: NodeServerResponseLike
		) => void
	) => NodeHttpServerLike;
}

export interface LocalIngestServerOptions {
	httpModule?: NodeHttpModuleLike;
	isDesktop?: boolean;
	maxBodyBytes?: number;
	bodyReadTimeoutMs?: number;
}

export type PayloadValidationResult =
	| { ok: true; payload: IngestPayload }
	| { ok: false; error: string };

/**
 * Generates a cryptographically strong hex auth token using Web Crypto
 * (`crypto.getRandomValues`), safe on Desktop, Mobile, and Node 18+.
 */
export function generateAuthToken(byteLength = 32): string {
	const size = Math.max(16, Math.floor(byteLength));
	const bytes = new Uint8Array(size);

	const webCrypto = (
		globalThis as unknown as {
			crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array };
		}
	).crypto;

	if (webCrypto && typeof webCrypto.getRandomValues === "function") {
		webCrypto.getRandomValues(bytes);
	} else {
		throw new Error("Secure crypto.getRandomValues is unavailable.");
	}

	let hex = "";
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i].toString(16).padStart(2, "0");
	}
	return hex;
}

/**
 * Constant-time string comparison to avoid timing side-channels on Bearer tokens.
 */
export function constantTimeEqual(a: string, b: string): boolean {
	const maxLen = Math.max(a.length, b.length);
	let diff = a.length ^ b.length;

	for (let i = 0; i < maxLen; i++) {
		const charA = i < a.length ? a.charCodeAt(i) : 0;
		const charB = i < b.length ? b.charCodeAt(i) : 0;
		diff |= charA ^ charB;
	}

	return diff === 0;
}

/**
 * Strict Host header validation to prevent DNS-rebinding attacks against 127.0.0.1.
 */
export function isValidHostHeader(
	hostHeader: string | string[] | undefined,
	expectedPort: number
): boolean {
	if (typeof hostHeader !== "string") {
		return false;
	}
	const normalized = hostHeader.trim().toLowerCase();
	return (
		normalized === `127.0.0.1:${expectedPort}` ||
		normalized === `localhost:${expectedPort}`
	);
}

const EXTENSION_ORIGIN_REGEX =
	/^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9][a-z0-9._-]*$/i;

/**
 * Strict Origin header guard: allows missing Origin (CLI/MCP/curl) and valid
 * browser extension / Obsidian origins; rejects web page origins (`http://`, `https://`, `null`, `file://`).
 */
export function isAllowedOriginHeader(
	originHeader: string | string[] | undefined
): boolean {
	if (originHeader === undefined) {
		return true;
	}
	if (typeof originHeader !== "string") {
		return false;
	}
	const normalized = originHeader.trim().toLowerCase();
	if (!normalized) {
		return true;
	}
	return (
		EXTENSION_ORIGIN_REGEX.test(normalized) ||
		normalized === "app://obsidian.md"
	);
}

/**
 * Validates that a vault folder path does not attempt path traversal (`..`),
 * drive/UNC escapes, or writes into hidden config directories (e.g. `.obsidian`).
 * Leading underscores (`_drop`, `_exports`) remain allowed.
 */
export function isSafeVaultFolderPath(rawPath: string): boolean {
	if (!rawPath || typeof rawPath !== "string") {
		return false;
	}
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed.includes("\0")) {
		return false;
	}
	if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
		return false;
	}

	const segments = trimmed.split(/[\\/]+/).filter((seg) => seg.length > 0);
	if (segments.length === 0) {
		return false;
	}

	for (const seg of segments) {
		if (seg === "." || seg === ".." || seg.startsWith(".")) {
			return false;
		}
		if (/[*?"<>|:]/.test(seg)) {
			return false;
		}
	}

	return true;
}

/**
 * Extracts token from an `Authorization: Bearer <token>` header.
 */
export function extractBearerToken(
	authHeader: string | string[] | undefined
): string | null {
	if (typeof authHeader !== "string") {
		return null;
	}
	const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
	return match ? match[1] : null;
}

/**
 * Validates that Content-Type media type is strictly `application/json`.
 */
export function isJsonContentType(
	contentTypeHeader: string | string[] | undefined
): boolean {
	if (typeof contentTypeHeader !== "string") {
		return false;
	}
	const mediaType = contentTypeHeader.split(";")[0].trim().toLowerCase();
	return mediaType === "application/json";
}

/**
 * Validates and normalizes an incoming HTTP JSON body into a canonical IngestPayload.
 */
export function validateIngestPayload(body: unknown): PayloadValidationResult {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, error: "Request body must be a JSON object." };
	}

	const raw = body as Record<string, unknown>;

	if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
		return {
			ok: false,
			error: "Unsupported schemaVersion; expected 1.",
		};
	}

	const rawMarkdown =
		typeof raw.rawMarkdown === "string" ? raw.rawMarkdown : undefined;
	const rawHtml = typeof raw.rawHtml === "string" ? raw.rawHtml : undefined;

	if (
		(!rawMarkdown || !rawMarkdown.trim()) &&
		(!rawHtml || !rawHtml.trim())
	) {
		return {
			ok: false,
			error: "At least one of rawMarkdown or rawHtml must be a non-empty string.",
		};
	}

	let transport: IngestTransport = "http-api";
	if (raw.transport !== undefined) {
		if (
			typeof raw.transport !== "string" ||
			!VALID_TRANSPORTS.has(raw.transport as IngestTransport)
		) {
			return { ok: false, error: "Invalid transport value." };
		}
		transport = raw.transport as IngestTransport;
	}

	let artifactType: ArtifactType = "unknown";
	if (raw.artifactType !== undefined) {
		if (
			typeof raw.artifactType !== "string" ||
			!VALID_ARTIFACT_TYPES.has(raw.artifactType as ArtifactType)
		) {
			return { ok: false, error: "Invalid artifactType value." };
		}
		artifactType = raw.artifactType as ArtifactType;
	}

	let importMode: ImportMode | undefined;
	if (raw.importMode !== undefined) {
		if (
			typeof raw.importMode !== "string" ||
			!VALID_IMPORT_MODES.has(raw.importMode as ImportMode)
		) {
			return { ok: false, error: "Invalid importMode value." };
		}
		importMode = raw.importMode as ImportMode;
	}

	let splitMode: SplitMode | undefined;
	if (raw.splitMode !== undefined) {
		if (
			typeof raw.splitMode !== "string" ||
			!VALID_SPLIT_MODES.has(raw.splitMode as SplitMode)
		) {
			return { ok: false, error: "Invalid splitMode value." };
		}
		splitMode = raw.splitMode as SplitMode;
	}

	let citations: CitationMeta[] | undefined;
	if (raw.citations !== undefined) {
		if (!Array.isArray(raw.citations)) {
			return { ok: false, error: "citations must be an array." };
		}
		citations = [];
		for (const item of raw.citations) {
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				return { ok: false, error: "Invalid citation entry." };
			}
			const c = item as Record<string, unknown>;
			if (
				typeof c.index !== "number" ||
				!Number.isFinite(c.index) ||
				typeof c.sourceTitle !== "string" ||
				!c.sourceTitle.trim()
			) {
				return {
					ok: false,
					error: "Each citation requires numeric index and non-empty sourceTitle.",
				};
			}
			citations.push({
				index: Math.floor(c.index),
				sourceTitle: c.sourceTitle.trim(),
				snippet: typeof c.snippet === "string" ? c.snippet : undefined,
				url: typeof c.url === "string" ? c.url : undefined,
			});
		}
	}

	const notebookTitle =
		typeof raw.notebookTitle === "string" && raw.notebookTitle.trim()
			? raw.notebookTitle.trim()
			: undefined;
	const sourceUrl =
		typeof raw.sourceUrl === "string" && raw.sourceUrl.trim()
			? raw.sourceUrl.trim()
			: undefined;
	const targetFolder =
		typeof raw.targetFolder === "string" && raw.targetFolder.trim()
			? raw.targetFolder.trim()
			: undefined;
	if (targetFolder !== undefined && !isSafeVaultFolderPath(targetFolder)) {
		return {
			ok: false,
			error: "Invalid targetFolder: path traversal and hidden folders are not allowed.",
		};
	}

	return {
		ok: true,
		payload: {
			schemaVersion: 1,
			transport,
			importMode,
			notebookTitle,
			sourceUrl,
			artifactType,
			rawMarkdown,
			rawHtml,
			citations,
			mindMapTree: raw.mindMapTree,
			targetFolder,
			splitMode,
		},
	};
}

function loadDesktopNodeHttp(): NodeHttpModuleLike | null {
	if (typeof window === "undefined") {
		return null;
	}
	const win = window as unknown as { require?: (id: string) => unknown };
	if (typeof win.require !== "function") {
		return null;
	}
	return win.require("http") as NodeHttpModuleLike;
}

function sendJson(
	res: NodeServerResponseLike,
	statusCode: number,
	payload: Record<string, unknown>
): void {
	if (res.writableEnded || res.headersSent) {
		return;
	}
	// Intentionally NO Access-Control-Allow-Origin header (blocks cross-origin browser CSRF/probing)
	res.writeHead(statusCode, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(JSON.stringify(payload));
}

function chunkToUint8Array(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) {
		return chunk;
	}
	if (typeof chunk === "string") {
		return new TextEncoder().encode(chunk);
	}
	return new Uint8Array(0);
}

function readRequestBody(
	req: NodeIncomingMessageLike,
	maxBytes: number,
	timeoutMs: number
): Promise<{ ok: true; text: string } | { ok: false; statusCode: 413 | 408 | 400; error: string }> {
	return new Promise((resolve) => {
		const contentLengthHeader = req.headers["content-length"];
		if (typeof contentLengthHeader === "string") {
			const declared = Number.parseInt(contentLengthHeader, 10);
			if (Number.isFinite(declared) && declared > maxBytes) {
				req.resume?.();
				resolve({
					ok: false,
					statusCode: 413,
					error: `Payload exceeds maximum limit of ${maxBytes} bytes.`,
				});
				return;
			}
		}

		const chunks: Uint8Array[] = [];
		let totalBytes = 0;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;

		const finish = (
			result:
				| { ok: true; text: string }
				| { ok: false; statusCode: 413 | 408 | 400; error: string }
		): void => {
			if (settled) return;
			settled = true;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			resolve(result);
		};

		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				finish({
					ok: false,
					statusCode: 408,
					error: "Request body read timed out.",
				});
			}, timeoutMs);
		}

		req.on("data", (rawChunk: unknown) => {
			if (settled) return;
			const bytes = chunkToUint8Array(rawChunk);
			totalBytes += bytes.byteLength;
			if (totalBytes > maxBytes) {
				req.resume?.();
				finish({
					ok: false,
					statusCode: 413,
					error: `Payload exceeds maximum limit of ${maxBytes} bytes.`,
				});
				return;
			}
			chunks.push(bytes);
		});

		req.on("end", () => {
			if (settled) return;
			const merged = new Uint8Array(totalBytes);
			let offset = 0;
			for (const chunk of chunks) {
				merged.set(chunk, offset);
				offset += chunk.byteLength;
			}
			const text = new TextDecoder("utf-8").decode(merged);
			finish({ ok: true, text });
		});

		req.on("error", () => {
			finish({
				ok: false,
				statusCode: 400,
				error: "Failed to read request body.",
			});
		});
	});
}

/**
 * Hardened desktop-only localhost HTTP server (`127.0.0.1:<port>`) for direct
 * NotebookLM ingestion (`GET /health` & `POST /ingest`).
 *
 * Zero top-level Node imports — dynamically requires `"http"` only behind
 * `Platform.isDesktopApp` so `isDesktopOnly: false` stays 100% mobile-safe.
 */
export class LocalIngestServer {
	private readonly callbacks: IngestServerCallbacks;
	private readonly httpModuleOverride?: NodeHttpModuleLike;
	private readonly isDesktopOverride?: boolean;
	private readonly maxBodyBytes: number;
	private readonly bodyReadTimeoutMs: number;

	private server: NodeHttpServerLike | null = null;
	private boundPort: number | null = null;
	private lastError: string | null = null;
	private readonly activeSockets = new Set<NodeSocketLike>();

	constructor(
		callbacks: IngestServerCallbacks,
		options?: LocalIngestServerOptions
	) {
		this.callbacks = callbacks;
		this.httpModuleOverride = options?.httpModule;
		this.isDesktopOverride = options?.isDesktop;
		this.maxBodyBytes = options?.maxBodyBytes ?? MAX_INGEST_BODY_BYTES;
		this.bodyReadTimeoutMs = options?.bodyReadTimeoutMs ?? BODY_READ_TIMEOUT_MS;
	}

	isRunning(): boolean {
		return this.server !== null && this.boundPort !== null;
	}

	getPort(): number | null {
		return this.boundPort;
	}

	getLastError(): string | null {
		return this.lastError;
	}

	async start(port: number): Promise<boolean> {
		this.lastError = null;

		const isDesktop =
			this.isDesktopOverride !== undefined
				? this.isDesktopOverride
				: Platform.isDesktopApp;
		if (!isDesktop) {
			this.lastError = "Local HTTP ingest server is only available on Desktop.";
			return false;
		}

		if (
			!Number.isInteger(port) ||
			(port !== 0 && (port < 1024 || port > 65535))
		) {
			this.lastError = "Port must be an integer between 1024 and 65535.";
			return false;
		}

		if (this.server) {
			await this.stop();
		}

		const httpMod = this.httpModuleOverride ?? loadDesktopNodeHttp();
		if (!httpMod || typeof httpMod.createServer !== "function") {
			this.lastError = "Desktop Node http module is unavailable.";
			return false;
		}

		const server = httpMod.createServer((req, res) => {
			void this.handleRequest(req, res);
		});

		server.on("connection", (rawSocket: unknown) => {
			const socket = rawSocket as NodeSocketLike | null;
			if (!socket) return;
			this.activeSockets.add(socket);
			socket.on?.("close", () => {
				this.activeSockets.delete(socket);
			});
		});

		return new Promise<boolean>((resolve) => {
			let settled = false;

			server.on("error", (err: unknown) => {
				const message =
					err instanceof Error ? err.message : String(err ?? "Unknown error");
				this.lastError = message;
				if (!settled) {
					settled = true;
					this.server = null;
					this.boundPort = null;
					resolve(false);
				}
			});

			server.listen(port, "127.0.0.1", () => {
				if (settled) return;
				settled = true;
				this.server = server;
				const addr = server.address();
				this.boundPort =
					addr && typeof addr === "object" && typeof addr.port === "number"
						? addr.port
						: port;
				resolve(true);
			});
		});
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = null;
		this.boundPort = null;

		if (!server) {
			return;
		}

		for (const socket of this.activeSockets) {
			try {
				socket.destroy();
			} catch {
				// Ignore socket cleanup errors
			}
		}
		this.activeSockets.clear();

		await new Promise<void>((resolve) => {
			try {
				server.close(() => resolve());
			} catch {
				resolve();
			}
		});
	}

	private async handleRequest(
		req: NodeIncomingMessageLike,
		res: NodeServerResponseLike
	): Promise<void> {
		const expectedPort = this.boundPort;
		if (
			expectedPort === null ||
			!isValidHostHeader(req.headers["host"], expectedPort)
		) {
			sendJson(res, 403, {
				status: "error",
				error: "Forbidden host header.",
			});
			return;
		}

		if (!isAllowedOriginHeader(req.headers["origin"])) {
			sendJson(res, 403, {
				status: "error",
				error: "Forbidden origin.",
			});
			return;
		}

		const method = (req.method ?? "GET").toUpperCase();
		const path = (req.url ?? "/").split("?")[0];

		// Block browser CORS preflights (no wildcard CORS)
		if (method === "OPTIONS") {
			sendJson(res, 403, {
				status: "error",
				error: "Cross-origin preflight requests are not allowed.",
			});
			return;
		}

		if (path === "/health") {
			if (method !== "GET") {
				sendJson(res, 405, {
					status: "error",
					error: "Method not allowed.",
				});
				return;
			}
			const expectedToken = (this.callbacks.getAuthToken() ?? "").trim();
			const providedToken = extractBearerToken(req.headers["authorization"]);
			const authenticated =
				expectedToken.length > 0 &&
				providedToken !== null &&
				constantTimeEqual(providedToken, expectedToken);

			sendJson(res, 200, {
				status: "ok",
				plugin: "notebooklm-importer",
				version: this.callbacks.getVersion(),
				authenticated,
			});
			return;
		}

		if (path === "/ingest") {
			if (method !== "POST") {
				sendJson(res, 405, {
					status: "error",
					error: "Method not allowed.",
				});
				return;
			}

			// 1. Constant-time Bearer token authentication
			const expectedToken = (this.callbacks.getAuthToken() ?? "").trim();
			const providedToken = extractBearerToken(req.headers["authorization"]);
			if (
				!expectedToken ||
				!providedToken ||
				!constantTimeEqual(providedToken, expectedToken)
			) {
				sendJson(res, 401, {
					status: "error",
					error: "Unauthorized.",
				});
				return;
			}

			// 2. Strict JSON Content-Type check
			if (!isJsonContentType(req.headers["content-type"])) {
				sendJson(res, 400, {
					status: "error",
					error: "Content-Type must be application/json.",
				});
				return;
			}

			// 3. Body size cap (10 MB) & socket read timeout
			const bodyRead = await readRequestBody(
				req,
				this.maxBodyBytes,
				this.bodyReadTimeoutMs
			);
			if (!bodyRead.ok) {
				sendJson(res, bodyRead.statusCode, {
					status: "error",
					error: bodyRead.error,
				});
				if (bodyRead.statusCode === 408) {
					req.destroy?.();
				}
				return;
			}

			// 4. JSON parse + schema validation
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(bodyRead.text);
			} catch {
				sendJson(res, 400, {
					status: "error",
					error: "Invalid JSON body.",
				});
				return;
			}

			const validation = validateIngestPayload(parsedJson);
			if (!validation.ok) {
				sendJson(res, 400, {
					status: "error",
					error: validation.error,
				});
				return;
			}

			// 5. Delegate to plugin ingest callback
			try {
				const result: IngestHttpResponse = await this.callbacks.onIngest(
					validation.payload
				);
				sendJson(res, result.statusCode, result.body as Record<string, unknown>);
			} catch (err) {
				console.error("NotebookLM Importer - HTTP ingest error:", err);
				sendJson(res, 500, {
					status: "error",
					error: "Internal ingest error.",
				});
			}
			return;
		}

		sendJson(res, 404, {
			status: "error",
			error: "Not found.",
		});
	}
}
