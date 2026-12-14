import { App, TFile, normalizePath } from "obsidian";
import { BundleOptions, BundlePart, BundleResult } from "./types";
import {
	ensureFolderExists,
	sanitizeVaultFileName,
	splitFrontmatter,
} from "./vaultWriter";

const DEFAULT_EXCLUDE_FOLDERS = [
	"_drop",
	"_exports",
	"_processed",
	"_failed",
	".obsidian",
	".trash",
];

const NOISY_FRONTMATTER_KEYS = new Set([
	"nlm_hash",
	"import_batch",
	"moc",
	"status",
	"cssclasses",
	"cssclass",
	"position",
]);

const BINARY_EMBED_EXT_RE =
	/\.(?:png|jpe?g|gif|svg|webp|bmp|ico|pdf|mp3|wav|m4a|ogg|mp4|webm|mov|canvas|excalidraw)$/i;

/**
 * Counts words cleanly across English & Turkish Unicode text.
 */
export function countWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	const tokens = trimmed.match(/[\p{L}\p{N}_-]+/gu);
	return tokens ? tokens.length : 0;
}

/**
 * Cleans Obsidian-specific noise (noisy frontmatter keys, %%comments%%, dataview/bases/query blocks)
 * so NotebookLM receives high-signal source markdown.
 */
export function cleanMarkdownForNotebookLM(
	rawContent: string,
	options?: {
		stripNoisyFrontmatter?: boolean;
		stripCommentsAndQueries?: boolean;
	}
): string {
	const stripNoisyFrontmatter = options?.stripNoisyFrontmatter !== false;
	const stripCommentsAndQueries = options?.stripCommentsAndQueries !== false;

	let working = rawContent.replace(/\r\n?/g, "\n");

	// Handle YAML frontmatter cleanly
	if (stripNoisyFrontmatter) {
		const fmSplit = splitFrontmatter(working);
		if (fmSplit.frontmatter) {
			const keptMeta: string[] = [];
			const fm = fmSplit.frontmatter;
			for (const key of Object.keys(fm)) {
				if (NOISY_FRONTMATTER_KEYS.has(key.toLowerCase())) {
					continue;
				}
				const val = fm[key];
				if (val === undefined || val === null || val === "") continue;
				if (Array.isArray(val)) {
					const items = val.map((v) => String(v).trim()).filter(Boolean);
					if (items.length > 0) {
						keptMeta.push(`${key}: ${items.join(", ")}`);
					}
				} else {
					keptMeta.push(`${key}: ${String(val).trim()}`);
				}
			}

			working =
				keptMeta.length > 0
					? `> Metadata: ${keptMeta.join(" | ")}\n\n${fmSplit.bodyWithHeading}`
					: fmSplit.bodyWithHeading;
		}
	}

	if (stripCommentsAndQueries) {
		// 1. Strip ```dataview, ```dataviewjs, ```bases, ```query blocks
		working = working.replace(
			/(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*(?:dataviewjs|dataview|bases|query)\b[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/gi,
			"$1"
		);

		// 2. Protect remaining fenced code blocks before stripping %%comments%%
		const codeBlocks: string[] = [];
		working = working.replace(
			/(^|\n)([ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$))/g,
			(_m, lead: string, block: string) => {
				const token = `\uE200CB_${codeBlocks.length}\uE201`;
				codeBlocks.push(block);
				return `${lead}${token}`;
			}
		);

		// Strip inline and multiline Obsidian %% comments %%
		working = working.replace(/%%[\s\S]*?%%/g, "");

		// Restore fenced code blocks
		working = working.replace(/\uE200CB_(\d+)\uE201/g, (_m, idx: string) => {
			return codeBlocks[Number(idx)] ?? "";
		});
	}

	return working.replace(/\n{3,}/g, "\n\n").trim();
}

export type EmbedResolver = (
	linkTarget: string,
	fromPath: string
) => Promise<{ path: string; title: string; content: string } | null>;

/**
 * Recursively expands `![[Note]]` markdown embeds outside code fences up to `maxDepth`,
 * strictly guarding against circular embed loops via `visitedPaths`.
 */
export async function expandEmbedsRecursive(
	content: string,
	currentPath: string,
	resolveEmbed: EmbedResolver,
	visitedPaths: Set<string>,
	depth = 0,
	maxDepth = 2,
	cleanOptions?: {
		stripNoisyFrontmatter?: boolean;
		stripCommentsAndQueries?: boolean;
	}
): Promise<string> {
	// Protect fenced code blocks so literal `![[...]]` examples inside code aren't expanded
	const codeBlocks: string[] = [];
	const masked = content.replace(
		/(^|\n)([ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$))/g,
		(_m, lead: string, block: string) => {
			const token = `\uE200EM_${codeBlocks.length}\uE201`;
			codeBlocks.push(block);
			return `${lead}${token}`;
		}
	);

	const embedRe = /!\[\[([^|\]]+)(?:\|[^\]]+)?\]\]/g;
	const matches: Array<{ full: string; rawTarget: string; start: number; end: number }> =
		[];
	let m: RegExpExecArray | null;
	while ((m = embedRe.exec(masked)) !== null) {
		matches.push({
			full: m[0],
			rawTarget: m[1].trim(),
			start: m.index,
			end: m.index + m[0].length,
		});
	}

	if (matches.length === 0) {
		return content;
	}

	let rebuilt = "";
	let cursor = 0;

	for (const hit of matches) {
		rebuilt += masked.slice(cursor, hit.start);
		cursor = hit.end;

		const targetNoSubpath = hit.rawTarget.split(/[#^]/)[0].trim();
		if (!targetNoSubpath || BINARY_EMBED_EXT_RE.test(targetNoSubpath)) {
			rebuilt += hit.full;
			continue;
		}

		const resolved = await resolveEmbed(targetNoSubpath, currentPath);
		if (!resolved) {
			rebuilt += hit.full;
			continue;
		}

		const resolvedKey = resolved.path.toLocaleLowerCase("tr-TR");
		if (visitedPaths.has(resolvedKey)) {
			rebuilt += `*[Circular embed skipped: ${targetNoSubpath}]*`;
			continue;
		}

		if (depth >= maxDepth) {
			rebuilt += `*[Embed depth limit reached: ${targetNoSubpath}]*`;
			continue;
		}

		const branchVisited = new Set<string>(visitedPaths);
		branchVisited.add(resolvedKey);

		const childCleaned = cleanMarkdownForNotebookLM(
			resolved.content,
			cleanOptions
		);
		const expandedChild = await expandEmbedsRecursive(
			childCleaned,
			resolved.path,
			resolveEmbed,
			branchVisited,
			depth + 1,
			maxDepth,
			cleanOptions
		);

		rebuilt += `\n\n> **Embedded Note: ${resolved.title}**\n\n${expandedChild}\n\n`;
	}

	rebuilt += masked.slice(cursor);

	return rebuilt.replace(/\uE200EM_(\d+)\uE201/g, (_m, idx: string) => {
		return codeBlocks[Number(idx)] ?? "";
	});
}

export interface BundleNoteBlock {
	path: string;
	title: string;
	markdown: string;
	wordCount: number;
}

/**
 * Chunks formatted source note blocks cleanly at note boundaries into `BundlePart[]`
 * respecting `maxWordsPerPart` (default 400k words, safe under NotebookLM's 500k cap).
 */
export function chunkNotesIntoBundleParts(
	bundleName: string,
	blocks: BundleNoteBlock[],
	maxWordsPerPart = 400000
): BundlePart[] {
	const safeMaxWords = Math.max(500, maxWordsPerPart);
	const safeBundleName = sanitizeVaultFileName(bundleName || "Obsidian Vault");

	if (blocks.length === 0) {
		return [];
	}

	const rawParts: Array<{
		chunks: string[];
		wordCount: number;
		noteCount: number;
		includedPaths: string[];
	}> = [];

	let current = {
		chunks: [] as string[],
		wordCount: 0,
		noteCount: 0,
		includedPaths: [] as string[],
	};

	for (const block of blocks) {
		if (
			current.noteCount > 0 &&
			current.wordCount + block.wordCount > safeMaxWords
		) {
			rawParts.push(current);
			current = {
				chunks: [],
				wordCount: 0,
				noteCount: 0,
				includedPaths: [],
			};
		}

		current.chunks.push(block.markdown);
		current.wordCount += block.wordCount;
		current.noteCount++;
		current.includedPaths.push(block.path);
	}

	if (current.noteCount > 0) {
		rawParts.push(current);
	}

	const totalParts = rawParts.length;
	return rawParts.map((part, idx) => {
		const partNumber = idx + 1;
		const fileName =
			totalParts === 1
				? `${safeBundleName} - NotebookLM Bundle.md`
				: `${safeBundleName} - NotebookLM Bundle (Part ${partNumber} of ${totalParts}).md`;

		const header = [
			`<!-- Obsidian Bundle for NotebookLM | ${safeBundleName} | Part ${partNumber}/${totalParts} | ${part.noteCount} notes | ~${part.wordCount} words -->`,
			"",
		].join("\n");

		return {
			partNumber,
			totalParts,
			fileName,
			content: `${header}${part.chunks.join("\n\n---\n\n")}\n`,
			wordCount: part.wordCount,
			noteCount: part.noteCount,
			includedPaths: part.includedPaths,
		};
	});
}

function normalizeTagFilter(rawTag: string): string {
	return rawTag
		.normalize("NFC")
		.trim()
		.replace(/^#+/, "")
		.toLocaleLowerCase("tr-TR");
}

function fileMatchesTag(
	app: App,
	file: TFile,
	normalizedTargetTag: string
): boolean {
	const cache = app.metadataCache.getFileCache(file);
	const matches = (raw: string): boolean => {
		const norm = normalizeTagFilter(raw);
		return (
			norm === normalizedTargetTag ||
			norm.startsWith(`${normalizedTargetTag}/`)
		);
	};

	const fmTags = cache?.frontmatter?.tags;
	if (Array.isArray(fmTags)) {
		for (const t of fmTags) {
			if (typeof t === "string" && matches(t)) return true;
		}
	} else if (typeof fmTags === "string") {
		for (const part of fmTags.split(/[,\s]+/)) {
			if (part && matches(part)) return true;
		}
	}

	if (cache?.tags) {
		for (const tagCache of cache.tags) {
			if (matches(tagCache.tag)) return true;
		}
	}

	return false;
}

/**
 * Two-Way Synergy Exporter: bundles an Obsidian Folder, MOC (1-hop links), or Tag
 * into clean, provenance-annotated Markdown ready to upload as a NotebookLM source.
 */
export class BundleExporter {
	private app: App;

	constructor(app: App) {
		this.app = app;
	}

	private isPathExcluded(path: string, excludeFolders: string[]): boolean {
		const segments = path.toLowerCase().split("/");
		for (const excl of excludeFolders) {
			const clean = excl.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
			if (!clean) continue;
			if (segments.includes(clean) || path.toLowerCase().startsWith(`${clean}/`)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Collects `.md` files matching a Folder, MOC (1-hop outgoing links), or Tag target.
	 */
	async collectFiles(
		options: BundleOptions
	): Promise<{ files: TFile[]; skippedPaths: string[]; defaultName: string }> {
		const excludeFolders = options.excludeFolders ?? DEFAULT_EXCLUDE_FOLDERS;
		const skippedPaths: string[] = [];

		if (options.sourceType === "folder") {
			const normFolder = normalizePath(options.target.trim()).replace(
				/^\/+|\/+$/g,
				""
			);
			const prefix = normFolder ? `${normFolder}/` : "";
			const allFiles = this.app.vault.getMarkdownFiles();
			const matched: TFile[] = [];

			for (const file of allFiles) {
				if (prefix && !file.path.startsWith(prefix)) {
					continue;
				}
				// Allow explicit bundling of an excluded folder if the user explicitly picked it
				const relativeToTarget = prefix
					? file.path.slice(prefix.length)
					: file.path;
				if (this.isPathExcluded(relativeToTarget, excludeFolders)) {
					skippedPaths.push(file.path);
					continue;
				}
				matched.push(file);
			}

			matched.sort((a, b) => a.path.localeCompare(b.path, "tr-TR"));
			const defaultName =
				normFolder.split("/").filter(Boolean).pop() || "Vault Root";
			return { files: matched, skippedPaths, defaultName };
		}

		if (options.sourceType === "tag") {
			const normTag = normalizeTagFilter(options.target);
			if (!normTag) {
				return { files: [], skippedPaths, defaultName: "Tag Bundle" };
			}
			const allFiles = this.app.vault.getMarkdownFiles();
			const matched: TFile[] = [];

			for (const file of allFiles) {
				if (this.isPathExcluded(file.path, excludeFolders)) {
					skippedPaths.push(file.path);
					continue;
				}
				if (fileMatchesTag(this.app, file, normTag)) {
					matched.push(file);
				}
			}

			matched.sort((a, b) => a.path.localeCompare(b.path, "tr-TR"));
			return { files: matched, skippedPaths, defaultName: `Tag - ${normTag}` };
		}

		// sourceType === "moc": Seed note + 1-hop resolved outgoing [[Wiki-links]]
		const targetTrim = options.target.trim();
		let seedFile: TFile | null = null;
		const direct = this.app.vault.getAbstractFileByPath(
			normalizePath(targetTrim)
		);
		if (direct instanceof TFile) {
			seedFile = direct;
		} else {
			seedFile = this.app.metadataCache.getFirstLinkpathDest(targetTrim, "");
		}

		if (!seedFile) {
			return {
				files: [],
				skippedPaths,
				defaultName: targetTrim || "MOC Bundle",
			};
		}

		const files: TFile[] = [seedFile];
		const seenPaths = new Set<string>([seedFile.path.toLocaleLowerCase("tr-TR")]);

		const linkTargets: string[] = [];
		const cache = this.app.metadataCache.getFileCache(seedFile);
		if (cache?.links) {
			for (const link of cache.links) {
				if (link.link) linkTargets.push(link.link);
			}
		}
		if (cache?.embeds) {
			for (const emb of cache.embeds) {
				if (emb.link) linkTargets.push(emb.link);
			}
		}

		// Regex fallback in case metadataCache hasn't populated links yet (e.g., tests or fresh note)
		if (linkTargets.length === 0) {
			const raw = await this.app.vault.cachedRead(seedFile);
			const wikiRe = /!?\[\[([^|\]#^]+)(?:[#^][^|\]]*)?(?:\|[^\]]+)?\]\]/g;
			let m: RegExpExecArray | null;
			while ((m = wikiRe.exec(raw)) !== null) {
				linkTargets.push(m[1].trim());
			}
		}

		for (const linkTarget of linkTargets) {
			const cleanLink = linkTarget.split(/[#^]/)[0].trim();
			if (!cleanLink || BINARY_EMBED_EXT_RE.test(cleanLink)) continue;

			const resolved = this.app.metadataCache.getFirstLinkpathDest(
				cleanLink,
				seedFile.path
			);
			if (resolved instanceof TFile && resolved.extension === "md") {
				const key = resolved.path.toLocaleLowerCase("tr-TR");
				if (!seenPaths.has(key)) {
					seenPaths.add(key);
					files.push(resolved);
				}
			}
		}

		return {
			files,
			skippedPaths,
			defaultName: seedFile.basename,
		};
	}

	/**
	 * Builds a cleaned, embed-expanded, auto-chunked NotebookLM source bundle.
	 */
	async buildBundle(options: BundleOptions): Promise<BundleResult> {
		const { files, skippedPaths, defaultName } =
			await this.collectFiles(options);
		const bundleName = options.bundleName?.trim() || defaultName;
		const maxWordsPerPart = options.maxWordsPerPart ?? 400000;
		const maxEmbedDepth = options.maxEmbedDepth ?? 2;

		const resolveEmbed: EmbedResolver = async (linkTarget, fromPath) => {
			const resolved = this.app.metadataCache.getFirstLinkpathDest(
				linkTarget,
				fromPath
			);
			if (!(resolved instanceof TFile) || resolved.extension !== "md") {
				return null;
			}
			const content = await this.app.vault.cachedRead(resolved);
			return {
				path: resolved.path,
				title: resolved.basename,
				content,
			};
		};

		const blocks: BundleNoteBlock[] = [];
		let totalWords = 0;

		for (const file of files) {
			const raw = await this.app.vault.cachedRead(file);
			const cleanOptions = {
				stripNoisyFrontmatter: options.stripNoisyFrontmatter,
				stripCommentsAndQueries: options.stripCommentsAndQueries,
			};
			const cleaned = cleanMarkdownForNotebookLM(raw, cleanOptions);

			const visited = new Set<string>([file.path.toLocaleLowerCase("tr-TR")]);
			const expanded = await expandEmbedsRecursive(
				cleaned,
				file.path,
				resolveEmbed,
				visited,
				0,
				maxEmbedDepth,
				cleanOptions
			);

			const formatted = [
				`# Source Note: ${file.basename}`,
				`> Vault Path: \`${file.path}\``,
				"",
				expanded.trim(),
			].join("\n");

			const wc = countWords(formatted);
			totalWords += wc;
			blocks.push({
				path: file.path,
				title: file.basename,
				markdown: formatted,
				wordCount: wc,
			});
		}

		const parts = chunkNotesIntoBundleParts(bundleName, blocks, maxWordsPerPart);

		return {
			bundleName,
			sourceType: options.sourceType,
			target: options.target,
			totalNotes: blocks.length,
			totalWords,
			exceedsSingleSourceCap: totalWords > 500000 || parts.length > 1,
			skippedPaths,
			parts,
		};
	}

	/**
	 * Writes all BundleParts to `exportFolder` inside the vault and returns their paths.
	 */
	async saveBundleToVault(
		result: BundleResult,
		exportFolder: string
	): Promise<string[]> {
		const normalizedFolder = await ensureFolderExists(
			this.app,
			exportFolder || "01_Inbox/NotebookLM/_exports"
		);
		const savedPaths: string[] = [];

		for (const part of result.parts) {
			const targetPath = normalizePath(`${normalizedFolder}/${part.fileName}`);
			const existing = this.app.vault.getAbstractFileByPath(targetPath);
			if (existing instanceof TFile) {
				await this.app.vault.modify(existing, part.content);
			} else {
				await this.app.vault.create(targetPath, part.content);
			}
			savedPaths.push(targetPath);
		}

		return savedPaths;
	}

	/**
	 * Lists available vault folders, markdown notes, and tags for the Bundle UI picker.
	 */
	listTargets(): { folders: string[]; notes: string[]; tags: string[] } {
		const folderSet = new Set<string>();
		const notes: string[] = [];
		const tagSet = new Set<string>();

		const mdFiles = this.app.vault.getMarkdownFiles();
		for (const file of mdFiles) {
			notes.push(file.path);

			const slashIdx = file.path.lastIndexOf("/");
			if (slashIdx > 0) {
				const parts = file.path.slice(0, slashIdx).split("/");
				let acc = "";
				for (const part of parts) {
					acc = acc ? `${acc}/${part}` : part;
					folderSet.add(acc);
				}
			}

			const cache = this.app.metadataCache.getFileCache(file);
			const fmTags = cache?.frontmatter?.tags;
			if (Array.isArray(fmTags)) {
				for (const t of fmTags) {
					if (typeof t === "string" && t.trim()) {
						tagSet.add(normalizeTagFilter(t));
					}
				}
			} else if (typeof fmTags === "string" && fmTags.trim()) {
				for (const t of fmTags.split(/[,\s]+/)) {
					if (t.trim()) tagSet.add(normalizeTagFilter(t));
				}
			}
			if (cache?.tags) {
				for (const t of cache.tags) {
					const norm = normalizeTagFilter(t.tag);
					if (norm) tagSet.add(norm);
				}
			}
		}

		return {
			folders: Array.from(folderSet).sort((a, b) => a.localeCompare(b, "tr-TR")),
			notes: notes.sort((a, b) => a.localeCompare(b, "tr-TR")),
			tags: Array.from(tagSet)
				.filter(Boolean)
				.sort((a, b) => a.localeCompare(b, "tr-TR")),
		};
	}
}
