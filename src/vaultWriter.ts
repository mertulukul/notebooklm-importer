import {
	App,
	Notice,
	TAbstractFile,
	TFile,
	normalizePath,
	parseYaml,
	stringifyYaml,
} from "obsidian";
import { isSafeVaultFolderPath } from "./ingestServer";
import {
	BatchUndoModifiedFile,
	BatchUndoRecord,
	DuplicateBehavior,
	ImportSummary,
	NotebookLMImporterSettings,
	NoteCollisionStatus,
	ParsedNote,
	PreviewNoteItem,
	SplitResult,
} from "./types";

const WINDOWS_RESERVED_NAMES = new Set([
	"CON",
	"PRN",
	"AUX",
	"NUL",
	"COM1",
	"COM2",
	"COM3",
	"COM4",
	"COM5",
	"COM6",
	"COM7",
	"COM8",
	"COM9",
	"LPT1",
	"LPT2",
	"LPT3",
	"LPT4",
	"LPT5",
	"LPT6",
	"LPT7",
	"LPT8",
	"LPT9",
]);

const IMPORTER_MANAGED_KEYS = new Set([
	"aliases",
	"tags",
	"date",
	"source",
	"source_notebook",
	"source_url",
	"source_type",
	"import_batch",
	"moc",
	"status",
	"sources",
	"nlm_hash",
	"parent",
	"note_type",
	"type",
	"order",
	"timeline_date",
	"question",
	"prev",
	"next",
]);

export interface ParsedFrontmatterSplit {
	frontmatter: Record<string, unknown> | null;
	bodyWithHeading: string;
	bodyWithoutH1: string;
}

export interface WriteBatchOptions {
	items: PreviewNoteItem[];
	splitResult: SplitResult;
	targetFolder: string;
	settings: NotebookLMImporterSettings;
	generateMoc: boolean;
	mocTitleOverride?: string;
	computeBodyHash: (body: string) => string;
	rebuildNote?: (
		note: ParsedNote,
		editedTitle: string,
		editedFileName: string
	) => ParsedNote;
}

export interface WriteBatchResult {
	summary: ImportSummary;
	undoRecord: BatchUndoRecord;
}

export interface UndoBatchResult {
	deleted: number;
	restored: number;
	errors: number;
}

/**
 * Ensures the target folder hierarchy exists in the Vault, creating folders recursively if needed.
 */
export async function ensureFolderExists(
	app: App,
	folderPath: string
): Promise<string> {
	const candidate = folderPath.trim() || "01_Inbox/NotebookLM";
	if (!isSafeVaultFolderPath(candidate)) {
		throw new Error(
			"Invalid target folder: path traversal and hidden config folders are forbidden."
		);
	}
	const normalized = normalizePath(candidate);
	const existing = app.vault.getAbstractFileByPath(normalized);
	if (existing) {
		return normalized;
	}

	const parts = normalized.split("/").filter((p) => p.length > 0);
	let currentPath = "";

	for (const part of parts) {
		currentPath = currentPath ? `${currentPath}/${part}` : part;
		const abstractFile = app.vault.getAbstractFileByPath(currentPath);
		if (!abstractFile) {
			try {
				await app.vault.createFolder(currentPath);
			} catch (err) {
				if (!app.vault.getAbstractFileByPath(currentPath)) {
					throw err;
				}
			}
		}
	}

	return normalized;
}

/**
 * Sanitizes a filename safely for Windows/macOS/Linux and Obsidian links.
 */
export function sanitizeVaultFileName(rawTitle: string): string {
	let cleaned = rawTitle
		.normalize("NFC")
		.replace(/[\u200B\uFEFF]/g, "")
		.replace(/\u00A0/g, " ")
		.replace(/[\\/*?:"<>|#^\[\]]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+|\.+$/g, "");

	if (cleaned.length > 120) {
		cleaned = cleaned.slice(0, 120).replace(/\s+\S*$/, "").trim() || cleaned.slice(0, 120);
	}

	if (!cleaned) {
		cleaned = "Untitled Note";
	}

	if (WINDOWS_RESERVED_NAMES.has(cleaned.toUpperCase())) {
		cleaned = `${cleaned} Note`;
	}

	return cleaned;
}

/**
 * Splits a Markdown document into parsed YAML frontmatter, body with H1, and body without leading H1.
 */
export function splitFrontmatter(content: string): ParsedFrontmatterSplit {
	const normalized = content.replace(/\r\n/g, "\n");
	const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);

	let frontmatter: Record<string, unknown> | null = null;
	let bodyWithHeading = normalized;

	if (match) {
		const yamlBlock = match[1];
		bodyWithHeading = match[2];
		try {
			const parsed = parseYaml(yamlBlock);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				frontmatter = parsed as Record<string, unknown>;
			}
		} catch {
			frontmatter = null;
		}
	}

	const trimmedBody = bodyWithHeading.replace(/^\n+/, "");
	let bodyWithoutH1 = trimmedBody;
	if (/^#\s+.+/.test(trimmedBody)) {
		const newlineIdx = trimmedBody.indexOf("\n");
		bodyWithoutH1 =
			newlineIdx === -1 ? "" : trimmedBody.slice(newlineIdx + 1).replace(/^\n+/, "");
	}

	return {
		frontmatter,
		bodyWithHeading: trimmedBody,
		bodyWithoutH1: bodyWithoutH1.replace(/\n+$/, ""),
	};
}

function serializeDocument(
	frontmatter: Record<string, unknown>,
	bodyWithHeading: string
): string {
	const cleanedFm: Record<string, unknown> = {};
	for (const key of Object.keys(frontmatter)) {
		const value = frontmatter[key];
		if (value === undefined || value === null || value === "") {
			continue;
		}
		if (Array.isArray(value) && value.length === 0) {
			continue;
		}
		cleanedFm[key] = value;
	}

	const yamlStr = stringifyYaml(cleanedFm).trim();
	const body = bodyWithHeading.replace(/^\n+/, "");
	return `---\n${yamlStr}\n---\n${body}`;
}

function mergeStringArrays(existing: unknown, incoming: unknown): string[] {
	const result: string[] = [];
	const seen = new Set<string>();

	const addValue = (val: unknown): void => {
		if (typeof val === "string") {
			const trimmed = val.trim();
			const key = trimmed.toLocaleLowerCase("tr-TR");
			if (trimmed && !seen.has(key)) {
				seen.add(key);
				result.push(trimmed);
			}
		}
	};

	if (Array.isArray(existing)) {
		for (const item of existing) addValue(item);
	} else {
		addValue(existing);
	}

	if (Array.isArray(incoming)) {
		for (const item of incoming) addValue(item);
	} else {
		addValue(incoming);
	}

	return result;
}

/**
 * Injects or updates batch-level properties (`moc`, `source_notebook`) in a note's YAML frontmatter.
 */
export function injectBatchMetadataIntoContent(
	content: string,
	metadata: { mocLink?: string; sourceNotebook?: string }
): string {
	if (!metadata.mocLink && !metadata.sourceNotebook) {
		return content;
	}
	const split = splitFrontmatter(content);
	if (!split.frontmatter) {
		return content;
	}
	const updatedFm: Record<string, unknown> = {
		...split.frontmatter,
	};
	if (metadata.sourceNotebook) {
		updatedFm.source_notebook = metadata.sourceNotebook;
	}
	if (metadata.mocLink) {
		updatedFm.moc = metadata.mocLink;
	}
	return serializeDocument(updatedFm, split.bodyWithHeading);
}

/**
 * Injects or updates the `moc` property in a note's YAML frontmatter cleanly.
 */
export function injectMocIntoContent(content: string, mocLink: string): string {
	return injectBatchMetadataIntoContent(content, { mocLink });
}

/**
 * Merges incoming importer frontmatter onto an existing note while preserving
 * all user-added frontmatter keys, custom status values, and user tags/aliases.
 */
export function mergeFrontmatterPreservingUserKeys(
	existingContent: string,
	incomingContent: string,
	mocLink?: string
): string {
	const existing = splitFrontmatter(existingContent);
	const incoming = splitFrontmatter(incomingContent);

	if (!incoming.frontmatter) {
		return incomingContent;
	}

	const merged: Record<string, unknown> = {
		...(existing.frontmatter ?? {}),
	};

	for (const key of Object.keys(incoming.frontmatter)) {
		const incomingVal = incoming.frontmatter[key];
		if (key === "tags" || key === "aliases") {
			merged[key] = mergeStringArrays(merged[key], incomingVal);
		} else if (
			key === "status" &&
			typeof merged.status === "string" &&
			merged.status.trim().length > 0 &&
			merged.status !== "inbox"
		) {
			// Preserve user's triaged status (e.g., "processed", "evergreen")
			continue;
		} else if (IMPORTER_MANAGED_KEYS.has(key) || !(key in merged)) {
			merged[key] = incomingVal;
		}
	}

	if (mocLink) {
		merged.moc = mocLink;
	}

	return serializeDocument(merged, incoming.bodyWithHeading);
}

function findExistingFileCaseInsensitive(
	app: App,
	targetPath: string
): TAbstractFile | null {
	const exact = app.vault.getAbstractFileByPath(targetPath);
	if (exact) {
		return exact;
	}

	const targetLower = targetPath.toLocaleLowerCase("tr-TR");
	const lastSlash = targetPath.lastIndexOf("/");
	const folderPrefix =
		lastSlash === -1 ? "" : targetPath.slice(0, lastSlash + 1).toLocaleLowerCase("tr-TR");

	const allFiles = app.vault.getFiles();
	for (const file of allFiles) {
		const pathLower = file.path.toLocaleLowerCase("tr-TR");
		if (folderPrefix && !pathLower.startsWith(folderPrefix)) {
			continue;
		}
		if (pathLower === targetLower) {
			return file;
		}
	}

	return null;
}

function resolveUniquePath(
	app: App,
	normalizedFolder: string,
	baseName: string,
	reservedLowerPaths: Set<string>
): string {
	let counter = 1;
	while (counter < 1000) {
		const candidate = normalizePath(
			`${normalizedFolder}/${baseName} (${counter}).md`
		);
		const candidateLower = candidate.toLocaleLowerCase("tr-TR");
		if (
			!reservedLowerPaths.has(candidateLower) &&
			!findExistingFileCaseInsensitive(app, candidate)
		) {
			return candidate;
		}
		counter++;
	}

	const fallback = normalizePath(
		`${normalizedFolder}/${baseName} (${Date.now()}).md`
	);
	return fallback;
}

async function evaluateSingleCollision(
	app: App,
	note: ParsedNote,
	fileName: string,
	normalizedFolder: string,
	duplicateBehavior: DuplicateBehavior,
	computeBodyHash: (body: string) => string,
	reservedLowerPaths: Set<string>
): Promise<{
	collisionStatus: NoteCollisionStatus;
	existingPath?: string;
	resolvedPath: string;
}> {
	const safeName = sanitizeVaultFileName(fileName);
	const basePath = normalizePath(`${normalizedFolder}/${safeName}.md`);
	const baseLower = basePath.toLocaleLowerCase("tr-TR");

	// Intra-batch collision with an earlier note in the same import
	if (reservedLowerPaths.has(baseLower)) {
		const uniquePath = resolveUniquePath(
			app,
			normalizedFolder,
			safeName,
			reservedLowerPaths
		);
		reservedLowerPaths.add(uniquePath.toLocaleLowerCase("tr-TR"));
		return {
			collisionStatus: "Rename",
			existingPath: basePath,
			resolvedPath: uniquePath,
		};
	}

	const existing = findExistingFileCaseInsensitive(app, basePath);
	if (!existing) {
		reservedLowerPaths.add(baseLower);
		return {
			collisionStatus: "New",
			resolvedPath: basePath,
		};
	}

	if (!(existing instanceof TFile)) {
		const uniquePath = resolveUniquePath(
			app,
			normalizedFolder,
			safeName,
			reservedLowerPaths
		);
		reservedLowerPaths.add(uniquePath.toLocaleLowerCase("tr-TR"));
		return {
			collisionStatus: "Rename",
			existingPath: existing.path,
			resolvedPath: uniquePath,
		};
	}

	if (duplicateBehavior === "Skip") {
		reservedLowerPaths.add(baseLower);
		return {
			collisionStatus: "Skip",
			existingPath: existing.path,
			resolvedPath: existing.path,
		};
	}

	if (duplicateBehavior === "Overwrite") {
		reservedLowerPaths.add(baseLower);
		return {
			collisionStatus: "Overwrite",
			existingPath: existing.path,
			resolvedPath: existing.path,
		};
	}

	if (duplicateBehavior === "Rename") {
		const uniquePath = resolveUniquePath(
			app,
			normalizedFolder,
			safeName,
			reservedLowerPaths
		);
		reservedLowerPaths.add(uniquePath.toLocaleLowerCase("tr-TR"));
		return {
			collisionStatus: "Rename",
			existingPath: existing.path,
			resolvedPath: uniquePath,
		};
	}

	// Default & recommended: "SmartUpdate" using nlm_hash
	const existingContent = await app.vault.cachedRead(existing);
	const parsedExisting = splitFrontmatter(existingContent);
	const storedHash =
		parsedExisting.frontmatter &&
		typeof parsedExisting.frontmatter.nlm_hash === "string"
			? parsedExisting.frontmatter.nlm_hash.trim()
			: "";

	if (storedHash && storedHash === note.nlmHash) {
		reservedLowerPaths.add(baseLower);
		return {
			collisionStatus: "Unchanged",
			existingPath: existing.path,
			resolvedPath: existing.path,
		};
	}

	if (storedHash) {
		const hashWithoutH1 = computeBodyHash(parsedExisting.bodyWithoutH1);
		const hashWithH1 = computeBodyHash(parsedExisting.bodyWithHeading);
		if (hashWithoutH1 === storedHash || hashWithH1 === storedHash) {
			reservedLowerPaths.add(baseLower);
			return {
				collisionStatus: "Safe Update",
				existingPath: existing.path,
				resolvedPath: existing.path,
			};
		}
	}

	// File either predates nlm_hash or was edited by the user — never silently overwrite!
	const safeRenamePath = resolveUniquePath(
		app,
		normalizedFolder,
		safeName,
		reservedLowerPaths
	);
	reservedLowerPaths.add(safeRenamePath.toLocaleLowerCase("tr-TR"));
	return {
		collisionStatus: "User Edited",
		existingPath: existing.path,
		resolvedPath: safeRenamePath,
	};
}

/**
 * Inspects collisions for a list of parsed notes against the target folder without writing anything.
 */
export async function inspectCollisions(
	app: App,
	notes: ParsedNote[],
	targetFolder: string,
	duplicateBehavior: DuplicateBehavior,
	computeBodyHash: (body: string) => string,
	existingOverrides?: Array<{
		selected?: boolean;
		editedTitle?: string;
		editedFileName?: string;
	}>
): Promise<PreviewNoteItem[]> {
	const normalizedFolder = normalizePath(
		targetFolder.trim() || "01_Inbox/NotebookLM"
	);
	const reservedLowerPaths = new Set<string>();
	const previewItems: PreviewNoteItem[] = [];

	for (let i = 0; i < notes.length; i++) {
		const note = notes[i];
		const override = existingOverrides?.[i];
		const editedTitle = override?.editedTitle ?? note.cleanTitle;
		const editedFileName = override?.editedFileName ?? note.safeFileName;

		const result = await evaluateSingleCollision(
			app,
			note,
			editedFileName,
			normalizedFolder,
			duplicateBehavior,
			computeBodyHash,
			reservedLowerPaths
		);

		const defaultSelected =
			result.collisionStatus !== "Unchanged" &&
			result.collisionStatus !== "Skip";

		previewItems.push({
			note,
			selected: override?.selected ?? defaultSelected,
			editedTitle,
			editedFileName: sanitizeVaultFileName(editedFileName),
			collisionStatus: result.collisionStatus,
			existingPath: result.existingPath,
			resolvedPath: result.resolvedPath,
		});
	}

	return previewItems;
}

/**
 * Determines the effective MOC title for a batch (returns undefined if no clean title exists).
 */
export function resolveBatchMocTitle(
	splitResult: SplitResult,
	mocTitleOverride?: string
): string | undefined {
	const candidate =
		mocTitleOverride?.trim() ||
		splitResult.sourceNotebook?.trim() ||
		splitResult.parentTitle?.trim();
	return candidate && candidate.length > 0 ? candidate : undefined;
}

function extractFirstSummaryLine(noteBody: string): string {
	const lines = noteBody.split(/\r?\n/);
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (
			!trimmed ||
			trimmed.startsWith("#") ||
			trimmed.startsWith("```") ||
			trimmed.startsWith("---") ||
			trimmed.startsWith("$$") ||
			trimmed.startsWith("[^")
		) {
			continue;
		}
		const clean = trimmed
			.replace(/^[-*+]\s+/, "")
			.replace(/^>\s*/, "")
			.replace(/\s+/g, " ")
			.trim();
		if (clean.length > 0) {
			return clean.length > 110 ? `${clean.slice(0, 107)}...` : clean;
		}
	}
	return "";
}

function extractExistingWikiTargets(content: string): Set<string> {
	const targets = new Set<string>();
	const regex = /\[\[([^|\]#^]+)(?:[#^][^|\]]*)?(?:\|[^\]]+)?\]\]/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(content)) !== null) {
		const raw = match[1].trim();
		if (raw) {
			targets.add(raw.toLocaleLowerCase("tr-TR"));
		}
	}
	return targets;
}

function getFileBaseName(path: string): string {
	const slashIdx = path.lastIndexOf("/");
	const fileName = slashIdx === -1 ? path : path.slice(slashIdx + 1);
	return fileName.endsWith(".md") ? fileName.slice(0, -3) : fileName;
}

interface MocLinkEntry {
	baseName: string;
	displayTitle: string;
	summary: string;
}

async function upsertLivingBatchMoc(
	app: App,
	normalizedFolder: string,
	mocTitle: string,
	mocFileName: string,
	splitResult: SplitResult,
	settings: NotebookLMImporterSettings,
	entries: MocLinkEntry[]
): Promise<{
	mocPath: string;
	mocCreated: boolean;
	previousContent?: string;
}> {
	const mocPath = normalizePath(`${normalizedFolder}/${mocFileName}.md`);
	const existing = findExistingFileCaseInsensitive(app, mocPath);

	const formatBullet = (entry: MocLinkEntry): string => {
		const link =
			entry.baseName.toLocaleLowerCase("tr-TR") ===
			entry.displayTitle.toLocaleLowerCase("tr-TR")
				? `[[${entry.baseName}]]`
				: `[[${entry.baseName}|${entry.displayTitle}]]`;
		return entry.summary ? `- ${link} — ${entry.summary}` : `- ${link}`;
	};

	const sectionHeading = `## Import ${splitResult.date}`;

	if (existing instanceof TFile) {
		const previousContent = await app.vault.read(existing);
		const existingTargets = extractExistingWikiTargets(previousContent);

		const newLines: string[] = [];
		const seenBatch = new Set<string>();
		for (const entry of entries) {
			const key = entry.baseName.toLocaleLowerCase("tr-TR");
			if (!existingTargets.has(key) && !seenBatch.has(key)) {
				seenBatch.add(key);
				newLines.push(formatBullet(entry));
			}
		}

		if (newLines.length === 0) {
			return {
				mocPath: existing.path,
				mocCreated: false,
				previousContent,
			};
		}

		let updatedContent = previousContent.replace(/\s+$/, "");
		if (updatedContent.includes(sectionHeading)) {
			const headingIdx = updatedContent.lastIndexOf(sectionHeading);
			const nextHeadingMatch = updatedContent
				.slice(headingIdx + sectionHeading.length)
				.match(/\n##\s+/);
			if (nextHeadingMatch && nextHeadingMatch.index !== undefined) {
				const insertPos =
					headingIdx + sectionHeading.length + nextHeadingMatch.index;
				updatedContent =
					updatedContent.slice(0, insertPos).replace(/\s+$/, "") +
					"\n" +
					newLines.join("\n") +
					"\n" +
					updatedContent.slice(insertPos);
			} else {
				updatedContent = `${updatedContent}\n${newLines.join("\n")}\n`;
			}
		} else {
			updatedContent = `${updatedContent}\n\n${sectionHeading}\n\n${newLines.join(
				"\n"
			)}\n`;
		}

		await app.vault.modify(existing, updatedContent);
		return {
			mocPath: existing.path,
			mocCreated: false,
			previousContent,
		};
	}

	// Create new Living Batch MOC
	const baseTags = settings.defaultTags
		.split(",")
		.map((t) => t.trim().toLocaleLowerCase("tr-TR"))
		.filter((t) => t.length > 0);
	const mocTags = mergeStringArrays(baseTags, ["moc"]);

	const fm: Record<string, unknown> = {
		aliases: [mocTitle],
		tags: mocTags,
		date: splitResult.date,
		source: "NotebookLM",
		source_notebook: splitResult.sourceNotebook || mocTitle,
		source_url: splitResult.sourceUrl,
		source_type: splitResult.sourceType,
		import_batch: splitResult.batchId,
		status: "inbox",
	};

	const seenBatch = new Set<string>();
	const bulletLines: string[] = [];
	for (const entry of entries) {
		const key = entry.baseName.toLocaleLowerCase("tr-TR");
		if (!seenBatch.has(key)) {
			seenBatch.add(key);
			bulletLines.push(formatBullet(entry));
		}
	}

	const bodyParts: string[] = [`# ${mocTitle}`];
	if (splitResult.preamble && splitResult.preamble.trim().length > 0) {
		bodyParts.push("", splitResult.preamble.trim());
	}
	bodyParts.push("", sectionHeading, "", ...bulletLines, "");

	const mocContent = serializeDocument(fm, bodyParts.join("\n"));
	await app.vault.create(mocPath, mocContent);

	return {
		mocPath,
		mocCreated: true,
	};
}

/**
 * Writes a reviewed or auto-approved import batch to the vault with SmartUpdate (`nlm_hash`),
 * Living Batch MOC upsert (when >= 2 notes), and full BatchUndoRecord tracking.
 */
export async function writeImportBatch(
	app: App,
	options: WriteBatchOptions
): Promise<WriteBatchResult> {
	const {
		items,
		splitResult,
		targetFolder,
		settings,
		generateMoc,
		mocTitleOverride,
		computeBodyHash,
		rebuildNote,
	} = options;

	const normalizedFolder = await ensureFolderExists(app, targetFolder);

	const summary: ImportSummary = {
		batchId: splitResult.batchId,
		created: 0,
		updated: 0,
		overwritten: 0,
		skipped: 0,
		failed: 0,
		createdPaths: [],
		updatedPaths: [],
	};

	const modifiedFiles: BatchUndoModifiedFile[] = [];
	const undoRecord: BatchUndoRecord = {
		batchId: splitResult.batchId,
		timestamp: Date.now(),
		targetFolder: normalizedFolder,
		createdPaths: [],
		modifiedFiles,
	};

	// Determine whether a Living Batch MOC should be generated/upserted
	const activeBatchCount = items.filter(
		(it) => it.selected || it.collisionStatus === "Unchanged"
	).length;
	const mocTitle = resolveBatchMocTitle(splitResult, mocTitleOverride);
	const effectiveSourceNotebook =
		mocTitleOverride?.trim() || splitResult.sourceNotebook?.trim() || undefined;
	const shouldWriteMoc =
		generateMoc && activeBatchCount >= 2 && Boolean(mocTitle);
	const mocFileName =
		shouldWriteMoc && mocTitle
			? sanitizeVaultFileName(`${settings.mocPrefix}${mocTitle}`)
			: undefined;
	const mocLink = mocFileName ? `[[${mocFileName}]]` : undefined;

	const reservedLowerPaths = new Set<string>();
	if (mocFileName) {
		reservedLowerPaths.add(
			normalizePath(`${normalizedFolder}/${mocFileName}.md`).toLocaleLowerCase(
				"tr-TR"
			)
		);
	}

	const mocEntries: MocLinkEntry[] = [];

	for (const item of items) {
		if (!item.selected) {
			summary.skipped++;
			if (item.collisionStatus === "Unchanged" && item.existingPath) {
				mocEntries.push({
					baseName: getFileBaseName(item.existingPath),
					displayTitle: item.editedTitle || item.note.cleanTitle,
					summary: extractFirstSummaryLine(item.note.noteBody),
				});
			}
			continue;
		}

		try {
			const effectiveNote =
				rebuildNote &&
				(item.editedTitle !== item.note.cleanTitle ||
					item.editedFileName !== item.note.safeFileName)
					? rebuildNote(item.note, item.editedTitle, item.editedFileName)
					: item.note;

			const evaluation = await evaluateSingleCollision(
				app,
				effectiveNote,
				item.editedFileName || effectiveNote.safeFileName,
				normalizedFolder,
				settings.duplicateBehavior,
				computeBodyHash,
				reservedLowerPaths
			);

			const contentWithMoc =
				mocLink || effectiveSourceNotebook
					? injectBatchMetadataIntoContent(effectiveNote.fullContent, {
							mocLink,
							sourceNotebook: effectiveSourceNotebook,
					  })
					: effectiveNote.fullContent;

			if (
				evaluation.collisionStatus === "Unchanged" ||
				evaluation.collisionStatus === "Skip"
			) {
				summary.skipped++;
				mocEntries.push({
					baseName: getFileBaseName(evaluation.resolvedPath),
					displayTitle: effectiveNote.cleanTitle,
					summary: extractFirstSummaryLine(effectiveNote.noteBody),
				});
				continue;
			}

			if (evaluation.collisionStatus === "Safe Update") {
				const targetFile = app.vault.getAbstractFileByPath(
					evaluation.resolvedPath
				);
				if (targetFile instanceof TFile) {
					const previousContent = await app.vault.read(targetFile);
					const mergedContent = mergeFrontmatterPreservingUserKeys(
						previousContent,
						contentWithMoc,
						mocLink
					);
					await app.vault.modify(targetFile, mergedContent);
					modifiedFiles.push({
						path: targetFile.path,
						previousContent,
					});
					summary.updated++;
					summary.updatedPaths.push(targetFile.path);
					mocEntries.push({
						baseName: getFileBaseName(targetFile.path),
						displayTitle: effectiveNote.cleanTitle,
						summary: extractFirstSummaryLine(effectiveNote.noteBody),
					});
					continue;
				}
			}

			if (evaluation.collisionStatus === "Overwrite") {
				const targetFile = app.vault.getAbstractFileByPath(
					evaluation.resolvedPath
				);
				if (targetFile instanceof TFile) {
					const previousContent = await app.vault.read(targetFile);
					await app.vault.modify(targetFile, contentWithMoc);
					modifiedFiles.push({
						path: targetFile.path,
						previousContent,
					});
					summary.overwritten++;
					summary.updatedPaths.push(targetFile.path);
					mocEntries.push({
						baseName: getFileBaseName(targetFile.path),
						displayTitle: effectiveNote.cleanTitle,
						summary: extractFirstSummaryLine(effectiveNote.noteBody),
					});
					continue;
				}
			}

			// "New", "Rename", or "User Edited" (safe-renamed to preserve user edits!)
			await app.vault.create(evaluation.resolvedPath, contentWithMoc);
			summary.created++;
			summary.createdPaths.push(evaluation.resolvedPath);
			undoRecord.createdPaths.push(evaluation.resolvedPath);
			mocEntries.push({
				baseName: getFileBaseName(evaluation.resolvedPath),
				displayTitle: effectiveNote.cleanTitle,
				summary: extractFirstSummaryLine(effectiveNote.noteBody),
			});
		} catch (err) {
			console.error(
				`NotebookLM Importer - Failed writing "${item.editedFileName}":`,
				err
			);
			summary.failed++;
		}
	}

	if (shouldWriteMoc && mocTitle && mocFileName && mocEntries.length >= 2) {
		try {
			const mocResult = await upsertLivingBatchMoc(
				app,
				normalizedFolder,
				mocTitle,
				mocFileName,
				splitResult,
				settings,
				mocEntries
			);
			summary.mocPath = mocResult.mocPath;
			summary.mocCreated = mocResult.mocCreated;
			undoRecord.mocPath = mocResult.mocPath;
			undoRecord.mocWasCreated = mocResult.mocCreated;
			undoRecord.mocPreviousContent = mocResult.previousContent;
		} catch (mocErr) {
			console.error("NotebookLM Importer - Failed writing MOC:", mocErr);
		}
	}

	return { summary, undoRecord };
}

/**
 * Reverts the last import batch: restores modified files/MOC and moves newly created notes to vault trash.
 */
export async function undoLastImportBatch(
	app: App,
	undoRecord: BatchUndoRecord
): Promise<UndoBatchResult> {
	const result: UndoBatchResult = {
		deleted: 0,
		restored: 0,
		errors: 0,
	};

	// 1. Restore modified files
	for (const mod of undoRecord.modifiedFiles) {
		try {
			const existing = app.vault.getAbstractFileByPath(mod.path);
			if (existing instanceof TFile) {
				await app.vault.modify(existing, mod.previousContent);
				result.restored++;
			} else {
				await app.vault.create(mod.path, mod.previousContent);
				result.restored++;
			}
		} catch (err) {
			console.error(`NotebookLM Importer - Undo restore error (${mod.path}):`, err);
			result.errors++;
		}
	}

	// 2. Restore or trash MOC
	if (undoRecord.mocPath) {
		try {
			const mocFile = app.vault.getAbstractFileByPath(undoRecord.mocPath);
			if (undoRecord.mocWasCreated) {
				if (mocFile instanceof TFile) {
					await app.vault.trash(mocFile, false);
					result.deleted++;
				}
			} else if (undoRecord.mocPreviousContent !== undefined) {
				if (mocFile instanceof TFile) {
					await app.vault.modify(mocFile, undoRecord.mocPreviousContent);
					result.restored++;
				}
			}
		} catch (err) {
			console.error("NotebookLM Importer - Undo MOC error:", err);
			result.errors++;
		}
	}

	// 3. Trash newly created notes
	for (const createdPath of undoRecord.createdPaths) {
		try {
			const file = app.vault.getAbstractFileByPath(createdPath);
			if (file instanceof TFile) {
				await app.vault.trash(file, false);
				result.deleted++;
			}
		} catch (err) {
			console.error(`NotebookLM Importer - Undo delete error (${createdPath}):`, err);
			result.errors++;
		}
	}

	return result;
}

/**
 * Displays an Obsidian Notice summarizing the import batch, with a clickable "Open MOC" action when available.
 */
export function showImportSummaryNotice(
	app: App,
	summary: ImportSummary,
	targetFolder: string
): void {
	const totalWritten = summary.created + summary.updated + summary.overwritten;
	const details: string[] = [];

	if (summary.created > 0) details.push(`${summary.created} created`);
	if (summary.updated > 0) details.push(`${summary.updated} updated`);
	if (summary.overwritten > 0) details.push(`${summary.overwritten} overwritten`);
	if (summary.skipped > 0) details.push(`${summary.skipped} skipped`);
	if (summary.failed > 0) details.push(`${summary.failed} failed`);

	if (
		totalWritten === 0 &&
		summary.skipped === 0 &&
		summary.failed === 0 &&
		!summary.mocPath
	) {
		new Notice("NotebookLM Importer: No valid notes found to import.");
		return;
	}

	const summaryText = `NotebookLM Importer: ${totalWritten} note(s) processed in "${targetFolder}" (${details.join(
		", "
	)}).`;

	if (!summary.mocPath) {
		new Notice(summaryText, 5500);
		return;
	}

	const mocPath = summary.mocPath;
	const fragment = document.createDocumentFragment();
	const wrapper = document.createElement("div");
	wrapper.className = "notebooklm-notice-row";

	const msgEl = document.createElement("div");
	msgEl.textContent = summaryText;
	wrapper.appendChild(msgEl);

	const openBtn = document.createElement("button");
	openBtn.className = "mod-cta notebooklm-notice-link";
	openBtn.textContent = summary.mocCreated ? "Open New MOC" : "Open Updated MOC";
	openBtn.addEventListener("click", async () => {
		const file = app.vault.getAbstractFileByPath(mocPath);
		if (file instanceof TFile) {
			await app.workspace.getLeaf(false).openFile(file);
		} else {
			await app.workspace.openLinkText(mocPath, "", false);
		}
	});
	wrapper.appendChild(openBtn);

	fragment.appendChild(wrapper);
	new Notice(fragment, 8000);
}
