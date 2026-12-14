import { App, EventRef, Notice, TAbstractFile, TFile, normalizePath } from "obsidian";
import { validateIngestPayload } from "./ingestServer";
import type {
	ArtifactType,
	DropScanResult,
	DropWatcherCallbacks,
	IngestPayload,
	NotebookLMImporterSettings,
} from "./types";

const PROCESSED_DIR_NAME = "_processed";
const FAILED_DIR_NAME = "_failed";
const DEFAULT_DEBOUNCE_MS = 600;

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

export interface DropFolderWatcherOptions {
	debounceMs?: number;
	notify?: (message: string, timeoutMs?: number) => void;
}

export type DropParseResult =
	| { ok: true; payload: IngestPayload }
	| { ok: false; skipped?: boolean; error: string };

/**
 * Normalizes a vault folder path by stripping leading/trailing slashes.
 */
export function normalizeDropFolderPath(folderPath: string): string {
	const cleaned = normalizePath((folderPath ?? "").trim()).replace(/^\/+|\/+$/g, "");
	return cleaned || "01_Inbox/NotebookLM/_drop";
}

/**
 * Checks whether a vault file path is eligible for drop-folder ingestion.
 * Ignores dotfiles, `_processed/`, `_failed/`, and non `.nlm.json` / `.md` files.
 */
export function isEligibleDropFile(
	filePath: string,
	dropFolderPath: string
): boolean {
	const normalizedFolder = normalizeDropFolderPath(dropFolderPath);
	const normalizedFile = normalizePath(filePath);

	const prefix = `${normalizedFolder}/`;
	if (!normalizedFile.startsWith(prefix)) {
		return false;
	}

	const relativePath = normalizedFile.slice(prefix.length);
	if (!relativePath) {
		return false;
	}

	const segments = relativePath.split("/");
	for (const seg of segments) {
		if (!seg || seg.startsWith(".")) {
			return false;
		}
		const lower = seg.toLowerCase();
		if (lower === PROCESSED_DIR_NAME || lower === FAILED_DIR_NAME) {
			return false;
		}
	}

	const lowerName = segments[segments.length - 1].toLowerCase();
	return lowerName.endsWith(".nlm.json") || lowerName.endsWith(".md");
}

/**
 * Parses lightweight top-level YAML key/value metadata from a dropped `.md` file
 * without requiring external YAML dependencies.
 */
function extractFrontmatterHints(markdown: string): {
	notebookTitle?: string;
	sourceUrl?: string;
	artifactType?: ArtifactType;
} {
	const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!match) {
		return {};
	}

	const yamlBlock = match[1];
	const readField = (keys: string[]): string | undefined => {
		for (const key of keys) {
			const re = new RegExp(`^${key}\\s*:\\s*(.+)$`, "mi");
			const m = yamlBlock.match(re);
			if (m && m[1]) {
				const rawVal = m[1].trim().replace(/^["']|["']$/g, "").trim();
				if (rawVal.length > 0) {
					return rawVal;
				}
			}
		}
		return undefined;
	};

	const notebookTitle = readField(["source_notebook", "notebook", "notebook_title"]);
	const sourceUrl = readField(["source_url", "url"]);
	const rawType = readField(["source_type", "artifact_type"])?.toLowerCase();
	const artifactType =
		rawType && VALID_ARTIFACT_TYPES.has(rawType as ArtifactType)
			? (rawType as ArtifactType)
			: undefined;

	return { notebookTitle, sourceUrl, artifactType };
}

/**
 * Derives a clean notebook/batch title fallback from a dropped filename.
 */
function deriveNotebookTitleFromFileName(fileName: string): string | undefined {
	const base = fileName
		.replace(/\.nlm\.json$/i, "")
		.replace(/\.md$/i, "")
		.replace(/^\d{8}[-_]\d{6}[-_]?/, "")
		.replace(/[_]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return base.length > 0 ? base : undefined;
}

/**
 * Parses a `.nlm.json` drop file into a canonical IngestPayload.
 */
export function parseDropJsonFile(
	content: string,
	fileName: string
): DropParseResult {
	const trimmed = content.trim();
	if (!trimmed) {
		return { ok: false, error: "Empty .nlm.json file." };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { ok: false, error: "Malformed JSON in drop file." };
	}

	const validation = validateIngestPayload(parsed);
	if (!validation.ok) {
		return { ok: false, error: validation.error };
	}

	const payload: IngestPayload = {
		...validation.payload,
		transport: "drop-folder",
		importMode: validation.payload.importMode ?? "auto",
		notebookTitle:
			validation.payload.notebookTitle ??
			deriveNotebookTitleFromFileName(fileName),
	};

	return { ok: true, payload };
}

/**
 * Parses a `.md` drop file into a canonical IngestPayload.
 */
export function parseDropMarkdownFile(
	content: string,
	fileName: string
): DropParseResult {
	if (!content || !content.trim()) {
		return { ok: false, skipped: true, error: "Empty markdown drop file." };
	}

	const hints = extractFrontmatterHints(content);
	const notebookTitle =
		hints.notebookTitle ?? deriveNotebookTitleFromFileName(fileName);

	return {
		ok: true,
		payload: {
			schemaVersion: 1,
			transport: "drop-folder",
			importMode: "auto",
			notebookTitle,
			sourceUrl: hints.sourceUrl,
			artifactType: hints.artifactType ?? "unknown",
			rawMarkdown: content,
		},
	};
}

function formatArchiveTimestamp(date: Date = new Date()): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	const hh = String(date.getHours()).padStart(2, "0");
	const mm = String(date.getMinutes()).padStart(2, "0");
	const ss = String(date.getSeconds()).padStart(2, "0");
	return `${y}${m}${d}-${hh}${mm}${ss}`;
}

async function ensureVaultFolder(app: App, folderPath: string): Promise<string> {
	const normalized = normalizePath(folderPath.trim());
	if (!normalized) return "";
	if (app.vault.getAbstractFileByPath(normalized)) {
		return normalized;
	}

	const parts = normalized.split("/").filter((p) => p.length > 0);
	let current = "";
	for (const part of parts) {
		current = current ? `${current}/${part}` : part;
		if (!app.vault.getAbstractFileByPath(current)) {
			try {
				await app.vault.createFolder(current);
			} catch (err) {
				if (!app.vault.getAbstractFileByPath(current)) {
					throw err;
				}
			}
		}
	}
	return normalized;
}

/**
 * Mobile-safe Drop-Folder Watcher (`app.vault` API only — ZERO Node `fs`/`path` imports).
 * Watches a configured vault inbox folder for `.nlm.json` and `.md` drop files,
 * routes them through the canonical ingestion pipeline, and archives/deletes processed files
 * or moves malformed files to `_failed/` without creating re-ingestion loops.
 */
export class DropFolderWatcher {
	private readonly app: App;
	private readonly callbacks: DropWatcherCallbacks;
	private readonly debounceMs: number;
	private readonly notify: (message: string, timeoutMs?: number) => void;

	private enabled = false;
	private dropFolderPath = "01_Inbox/NotebookLM/_drop";
	private archiveProcessedDrops = true;

	private eventRefs: EventRef[] = [];
	private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly inFlightPaths = new Set<string>();

	constructor(
		app: App,
		callbacks: DropWatcherCallbacks,
		options?: DropFolderWatcherOptions
	) {
		this.app = app;
		this.callbacks = callbacks;
		this.debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		this.notify =
			options?.notify ??
			((message: string, timeoutMs = 5000) => {
				new Notice(message, timeoutMs);
			});
	}

	isWatching(): boolean {
		return this.enabled && this.eventRefs.length > 0;
	}

	getDropFolderPath(): string {
		return this.dropFolderPath;
	}

	start(
		settings: Pick<
			NotebookLMImporterSettings,
			"enableDropWatcher" | "dropFolderPath" | "archiveProcessedDrops"
		>
	): void {
		this.stop();
		this.dropFolderPath = normalizeDropFolderPath(settings.dropFolderPath);
		this.archiveProcessedDrops = settings.archiveProcessedDrops;
		this.enabled = settings.enableDropWatcher;

		if (!this.enabled) {
			return;
		}

		const onFileEvent = (file: TAbstractFile): void => {
			if (!this.enabled) return;
			if (!this.isTFile(file)) return;
			if (!isEligibleDropFile(file.path, this.dropFolderPath)) return;
			if (this.inFlightPaths.has(file.path)) return;
			this.scheduleFile(file.path);
		};

		this.eventRefs.push(this.app.vault.on("create", onFileEvent));
		this.eventRefs.push(this.app.vault.on("modify", onFileEvent));
	}

	updateSettings(
		settings: Pick<
			NotebookLMImporterSettings,
			"enableDropWatcher" | "dropFolderPath" | "archiveProcessedDrops"
		>
	): void {
		this.start(settings);
	}

	stop(): void {
		this.enabled = false;

		for (const ref of this.eventRefs) {
			this.app.vault.offref(ref);
		}
		this.eventRefs = [];

		for (const timer of this.pendingTimers.values()) {
			clearTimeout(timer);
		}
		this.pendingTimers.clear();
	}

	/**
	 * Scans all existing eligible `.nlm.json` and `.md` files currently in `dropFolderPath`
	 * and processes them sequentially. Safe to invoke on startup or from a manual command.
	 */
	async scanExistingFiles(): Promise<DropScanResult> {
		const result: DropScanResult = {
			processed: 0,
			failed: 0,
			skipped: 0,
		};

		const files = this.app.vault
			.getFiles()
			.filter((file) => isEligibleDropFile(file.path, this.dropFolderPath))
			.sort((a, b) => a.path.localeCompare(b.path));

		for (const file of files) {
			const status = await this.processDropFile(file);
			if (status === "processed") {
				result.processed++;
			} else if (status === "failed") {
				result.failed++;
			} else {
				result.skipped++;
			}
		}

		return result;
	}

	/**
	 * Processes a single drop file (`.nlm.json` or `.md`), archiving or deleting on success
	 * and moving to `_failed/` on parse/ingest error.
	 */
	async processDropFile(
		file: TFile
	): Promise<"processed" | "failed" | "skipped"> {
		const filePath = normalizePath(file.path);
		if (!isEligibleDropFile(filePath, this.dropFolderPath)) {
			return "skipped";
		}

		if (this.inFlightPaths.has(filePath)) {
			return "skipped";
		}

		const pending = this.pendingTimers.get(filePath);
		if (pending !== undefined) {
			clearTimeout(pending);
			this.pendingTimers.delete(filePath);
		}

		this.inFlightPaths.add(filePath);

		try {
			// Confirm the file still exists before reading
			const current = this.app.vault.getAbstractFileByPath(filePath);
			if (!current || !this.isTFile(current)) {
				return "skipped";
			}

			const content = await this.app.vault.read(current);
			const lowerName = current.name.toLowerCase();
			const parsed: DropParseResult = lowerName.endsWith(".nlm.json")
				? parseDropJsonFile(content, current.name)
				: parseDropMarkdownFile(content, current.name);

			if (!parsed.ok) {
				if (parsed.skipped) {
					return "skipped";
				}
				await this.moveToSubfolder(current, FAILED_DIR_NAME);
				this.notify(
					`NotebookLM Drop Watcher: "${current.name}" failed (${parsed.error}) and was moved to ${FAILED_DIR_NAME}/.`,
					6000
				);
				return "failed";
			}

			const response = await this.callbacks.onIngest(parsed.payload);
			if (response.statusCode === 200 || response.statusCode === 202) {
				if (this.archiveProcessedDrops) {
					await this.moveToSubfolder(current, PROCESSED_DIR_NAME);
				} else {
					await this.app.vault.delete(current);
				}
				return "processed";
			}

			const reason = response.body?.error ?? `HTTP ${response.statusCode}`;
			await this.moveToSubfolder(current, FAILED_DIR_NAME);
			this.notify(
				`NotebookLM Drop Watcher: "${current.name}" could not be imported (${reason}) and was moved to ${FAILED_DIR_NAME}/.`,
				6000
			);
			return "failed";
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			try {
				const current = this.app.vault.getAbstractFileByPath(filePath);
				if (current && this.isTFile(current)) {
					await this.moveToSubfolder(current, FAILED_DIR_NAME);
				}
			} catch {
				// Ignore secondary move errors
			}
			this.notify(
				`NotebookLM Drop Watcher: Error processing "${file.name}" (${msg}).`,
				6000
			);
			return "failed";
		} finally {
			this.inFlightPaths.delete(filePath);
		}
	}

	private scheduleFile(filePath: string): void {
		const normalized = normalizePath(filePath);
		const existing = this.pendingTimers.get(normalized);
		if (existing !== undefined) {
			clearTimeout(existing);
		}

		const timer = setTimeout(() => {
			this.pendingTimers.delete(normalized);
			if (!this.enabled) return;
			const target = this.app.vault.getAbstractFileByPath(normalized);
			if (target && this.isTFile(target)) {
				void this.processDropFile(target);
			}
		}, this.debounceMs);

		this.pendingTimers.set(normalized, timer);
	}

	private async moveToSubfolder(file: TFile, subDirName: string): Promise<string> {
		const targetDir = await ensureVaultFolder(
			this.app,
			`${this.dropFolderPath}/${subDirName}`
		);
		const stamp = formatArchiveTimestamp();
		let destPath = normalizePath(`${targetDir}/${stamp}_${file.name}`);

		let suffix = 1;
		while (this.app.vault.getAbstractFileByPath(destPath)) {
			destPath = normalizePath(`${targetDir}/${stamp}_${suffix}_${file.name}`);
			suffix++;
		}

		await this.app.vault.rename(file, destPath);
		return destPath;
	}

	private isTFile(file: TAbstractFile): file is TFile {
		if (typeof TFile === "function" && file instanceof TFile) {
			return true;
		}
		// Structural fallback for lightweight mock TFile objects in unit tests
		const candidate = file as unknown as {
			path?: unknown;
			name?: unknown;
			extension?: unknown;
		};
		return (
			typeof candidate.path === "string" &&
			typeof candidate.name === "string" &&
			typeof candidate.extension === "string"
		);
	}
}
