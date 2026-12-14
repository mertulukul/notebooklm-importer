import { App, EventRef, TAbstractFile, TFile } from "obsidian";
import {
	VaultConceptEntry,
	VaultLinkEnrichment,
	VaultLinkEnrichmentOptions,
} from "./types";

const STOPWORDS_EN_TR = new Set<string>([
	// English common words / generic note titles
	"about",
	"after",
	"again",
	"against",
	"also",
	"among",
	"another",
	"answer",
	"answers",
	"article",
	"based",
	"basic",
	"basics",
	"because",
	"before",
	"being",
	"between",
	"both",
	"brief",
	"chapter",
	"concept",
	"concepts",
	"conclusion",
	"content",
	"could",
	"daily",
	"data",
	"date",
	"definition",
	"detail",
	"details",
	"document",
	"does",
	"doing",
	"done",
	"during",
	"each",
	"either",
	"every",
	"example",
	"examples",
	"first",
	"found",
	"from",
	"general",
	"glossary",
	"guide",
	"have",
	"having",
	"here",
	"however",
	"idea",
	"ideas",
	"important",
	"inbox",
	"index",
	"info",
	"information",
	"into",
	"intro",
	"introduction",
	"item",
	"items",
	"just",
	"keep",
	"key",
	"know",
	"large",
	"last",
	"later",
	"less",
	"like",
	"link",
	"links",
	"list",
	"long",
	"made",
	"main",
	"make",
	"many",
	"might",
	"more",
	"most",
	"much",
	"must",
	"name",
	"need",
	"next",
	"note",
	"notes",
	"only",
	"other",
	"others",
	"outline",
	"over",
	"overview",
	"page",
	"part",
	"parts",
	"people",
	"point",
	"points",
	"question",
	"questions",
	"quick",
	"quiz",
	"read",
	"reading",
	"reference",
	"references",
	"related",
	"review",
	"same",
	"section",
	"sections",
	"should",
	"since",
	"small",
	"some",
	"source",
	"sources",
	"start",
	"still",
	"study",
	"such",
	"summary",
	"system",
	"take",
	"template",
	"templates",
	"term",
	"terms",
	"test",
	"than",
	"that",
	"their",
	"them",
	"then",
	"there",
	"these",
	"they",
	"thing",
	"things",
	"think",
	"this",
	"those",
	"through",
	"time",
	"timeline",
	"title",
	"today",
	"todo",
	"topic",
	"topics",
	"type",
	"under",
	"unit",
	"untitled",
	"update",
	"used",
	"user",
	"using",
	"very",
	"want",
	"well",
	"were",
	"what",
	"when",
	"where",
	"which",
	"while",
	"will",
	"with",
	"within",
	"without",
	"work",
	"would",
	"your",
	// Turkish common words / generic note titles
	"açıklama",
	"amaç",
	"ancak",
	"artık",
	"aslında",
	"ayrıca",
	"başka",
	"başlangıç",
	"başlık",
	"bazı",
	"belge",
	"benzer",
	"bilgi",
	"bilgiler",
	"birçok",
	"birlikte",
	"böyle",
	"böylece",
	"bölüm",
	"bölümler",
	"bugün",
	"bütün",
	"cevap",
	"cevaplar",
	"çalışma",
	"çünkü",
	"daha",
	"diğer",
	"doğru",
	"dolayı",
	"durum",
	"eğer",
	"ekstra",
	"fakat",
	"farklı",
	"genel",
	"gerek",
	"gibi",
	"giriş",
	"görev",
	"günlük",
	"hakkında",
	"halde",
	"hangi",
	"hatta",
	"hemen",
	"hepsi",
	"herkes",
	"içerir",
	"içerik",
	"için",
	"içinde",
	"ilgili",
	"işlem",
	"kadar",
	"karşı",
	"kavram",
	"kavramlar",
	"kaynak",
	"kaynaklar",
	"kendi",
	"kısa",
	"kısım",
	"kişi",
	"konu",
	"konular",
	"liste",
	"madde",
	"maddeler",
	"nasıl",
	"neden",
	"nedir",
	"notlar",
	"olabilir",
	"olarak",
	"olan",
	"olduğu",
	"olmak",
	"olur",
	"önce",
	"önemli",
	"örnek",
	"örnekler",
	"özet",
	"özetler",
	"özellik",
	"plan",
	"rehber",
	"sadece",
	"sayfa",
	"sınav",
	"sonra",
	"sonuç",
	"soru",
	"sorular",
	"sözlük",
	"şablon",
	"şekil",
	"şekilde",
	"şimdi",
	"tanım",
	"tarih",
	"temel",
	"terim",
	"terimler",
	"tüm",
	"üzerinde",
	"üzerine",
	"vardır",
	"veya",
	"yani",
	"yapı",
	"yeni",
	"yerine",
	"yine",
	"yoksa",
	"zaman",
	"zaten",
]);

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const UPPERCASE_LETTER_RE = /\p{Lu}/u;
const ACRONYM_RE = /^[\p{Lu}0-9]{3,}$/u;
const PURE_NUMERIC_RE = /^\d+$/;

const DEFAULT_EXCLUDE_FOLDERS = [
	"_drop",
	"_exports",
	"_processed",
	"_failed",
	".obsidian",
	".trash",
];

/**
 * Normalizes a concept term with NFC and Turkish locale lowercasing.
 */
export function normalizeConceptTerm(raw: string): string {
	return raw
		.normalize("NFC")
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.replace(/\u00A0/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.toLocaleLowerCase("tr-TR");
}

/**
 * Checks whether a term is eligible for unlinked vault-concept matching.
 * Enforces min length >= 4 (except uppercase acronyms >= 3) and EN+TR stopword exclusion.
 */
export function isEligibleConceptTerm(rawTerm: string): boolean {
	const cleaned = rawTerm
		.normalize("NFC")
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned || PURE_NUMERIC_RE.test(cleaned)) {
		return false;
	}

	const normalized = normalizeConceptTerm(cleaned);
	if (!normalized || STOPWORDS_EN_TR.has(normalized)) {
		return false;
	}

	if (ACRONYM_RE.test(cleaned)) {
		return cleaned.length >= 3;
	}

	return cleaned.length >= 4;
}

function isProperOrMultiWordTerm(rawTerm: string): boolean {
	const trimmed = rawTerm.normalize("NFC").trim();
	if (/\s/.test(trimmed)) {
		return true;
	}
	if (ACRONYM_RE.test(trimmed)) {
		return true;
	}
	return UPPERCASE_LETTER_RE.test(trimmed.charAt(0));
}

function escapeRegexChar(ch: string): string {
	return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds a Turkish-aware regex fragment for `rawTerm`.
 * ALL-CAPS acronyms (e.g. `LLM`, `RAG`, `API`) match uppercase-only to avoid
 * colliding with lowercase prose words (`rag`, `map`, `set`).
 */
function buildTurkishPattern(rawTerm: string): string {
	const nfc = rawTerm.normalize("NFC").trim();
	if (ACRONYM_RE.test(nfc)) {
		return nfc.split("").map((ch) => escapeRegexChar(ch)).join("");
	}

	let out = "";
	let prevSpace = false;

	for (const ch of nfc) {
		if (/\s/.test(ch)) {
			if (!prevSpace) {
				out += "\\s+";
				prevSpace = true;
			}
			continue;
		}
		prevSpace = false;

		if (ch === "i" || ch === "İ") {
			out += "[iİ]";
		} else if (ch === "ı" || ch === "I") {
			out += "[ıI]";
		} else {
			const lower = ch.toLocaleLowerCase("tr-TR");
			const upper = ch.toLocaleUpperCase("tr-TR");
			if (lower !== upper && lower.length === 1 && upper.length === 1) {
				out += `[${escapeRegexChar(lower)}${escapeRegexChar(upper)}]`;
			} else {
				out += escapeRegexChar(ch);
			}
		}
	}

	return out;
}

interface MaskResult {
	masked: string;
	tokens: string[];
}

function maskRegions(
	text: string,
	options: {
		maskHeadings: boolean;
		maskWikiLinks: boolean;
		maskMarkdownLinks: boolean;
		maskUrls: boolean;
	}
): MaskResult {
	const tokens: string[] = [];
	const stash = (value: string): string => {
		const idx = tokens.length;
		tokens.push(value);
		return `\uE100VL_${idx}\uE101`;
	};

	// 1. Mask fenced code blocks (``` or ~~~)
	let masked = text.replace(
		/(^|\n)([ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$))/g,
		(_m, lead: string, block: string) => `${lead}${stash(block)}`
	);

	// 2. Mask display math blocks ($$...$$)
	masked = masked.replace(/\$\$[\s\S]*?\$\$/g, (m) => stash(m));

	// 3. Mask inline code (`...`)
	masked = masked.replace(/(`+)([^\n]*?)\1/g, (m) => stash(m));

	// 4. Mask inline math ($...$)
	masked = masked.replace(/(?<!\\)\$(?!\$)([^$\n]+?)(?<!\\)\$/g, (m) =>
		stash(m)
	);

	// 5. Mask markdown headings if requested
	if (options.maskHeadings) {
		masked = masked.replace(/(^|\n)(#{1,6}[ \t]+[^\n]*)/g, (_m, lead: string, heading: string) => {
			return `${lead}${stash(heading)}`;
		});
	}

	// 6. Mask embeds ![[...]] (always protect embeds)
	masked = masked.replace(/!\[\[[^\]]+\]\]/g, (m) => stash(m));

	// 7. Mask existing [[Wiki-links]] if requested
	if (options.maskWikiLinks) {
		masked = masked.replace(/\[\[[^\]]+\]\]/g, (m) => stash(m));
	}

	// 8. Mask markdown links [label](url) & footnote definitions
	if (options.maskMarkdownLinks) {
		masked = masked.replace(/\[[^\]]+\]\([^)]+\)/g, (m) => stash(m));
		masked = masked.replace(/(^|\n)(\[\^[^\]]+\]:[^\n]*)/g, (_m, lead: string, def: string) => {
			return `${lead}${stash(def)}`;
		});
	}

	// 9. Mask raw URLs
	if (options.maskUrls) {
		masked = masked.replace(/https?:\/\/[^\s<>)\]]+/g, (m) => stash(m));
	}

	return { masked, tokens };
}

function restoreRegions(masked: string, tokens: string[]): string {
	// Restore iteratively in case nested masks existed
	let out = masked;
	for (let pass = 0; pass < 3; pass++) {
		const next = out.replace(/\uE100VL_(\d+)\uE101/g, (_m, idx: string) => {
			return tokens[Number(idx)] ?? "";
		});
		if (next === out) break;
		out = next;
	}
	return out;
}

function isBoundaryBefore(text: string, index: number): boolean {
	if (index <= 0) return true;
	const prev = text.charAt(index - 1);
	return !WORD_CHAR_RE.test(prev);
}

/**
 * Evaluates whether a match ending at `endIndex` obeys Turkish-safe word boundaries.
 * Returns `{ valid: boolean; suffixEndIndex: number }`.
 */
function checkEndBoundary(
	text: string,
	endIndex: number,
	rawTerm: string,
	matchedText: string
): { valid: boolean; suffixEndIndex: number } {
	if (endIndex >= text.length) {
		return { valid: true, suffixEndIndex: endIndex };
	}

	const nextChar = text.charAt(endIndex);

	// Exact word boundary
	if (!WORD_CHAR_RE.test(nextChar)) {
		// Check Turkish apostrophe suffixing: Obsidian'da, LLM’ler
		if (nextChar === "'" || nextChar === "’") {
			const tail = text.slice(endIndex + 1);
			const aposMatch = tail.match(/^([\p{L}]{1,8})(?![\p{L}\p{N}_])/u);
			if (aposMatch) {
				return {
					valid: true,
					suffixEndIndex: endIndex + 1 + aposMatch[1].length,
				};
			}
		}
		return { valid: true, suffixEndIndex: endIndex };
	}

	// Unapostrophized bounded suffix (1..6 letters) ONLY for multi-word phrases
	// or capitalized proper nouns of length >= 5 (prevents false hits on lowercase stems).
	const isMultiWord = /\s/.test(rawTerm.trim());
	const isProperInIndex = isProperOrMultiWordTerm(rawTerm);
	const isCapitalizedInProse = UPPERCASE_LETTER_RE.test(matchedText.charAt(0));

	if (
		isProperInIndex &&
		(isMultiWord || (rawTerm.trim().length >= 5 && isCapitalizedInProse))
	) {
		const tail = text.slice(endIndex);
		const suffixMatch = tail.match(/^([\p{L}]{1,6})(?![\p{L}\p{N}_])/u);
		if (suffixMatch) {
			return {
				valid: true,
				suffixEndIndex: endIndex + suffixMatch[1].length,
			};
		}
	}

	return { valid: false, suffixEndIndex: endIndex };
}

function extractFrontmatterAliases(frontmatter: Record<string, unknown> | undefined): string[] {
	if (!frontmatter) return [];
	const raw = frontmatter.aliases ?? frontmatter.alias;
	const result: string[] = [];
	const add = (v: unknown): void => {
		if (typeof v === "string") {
			const trimmed = v.normalize("NFC").trim();
			if (trimmed) result.push(trimmed);
		}
	};
	if (Array.isArray(raw)) {
		for (const item of raw) add(item);
	} else {
		add(raw);
	}
	return result;
}

function hasMocTag(frontmatter: Record<string, unknown> | undefined, inlineTags?: string[]): boolean {
	if (frontmatter) {
		const rawTags = frontmatter.tags;
		if (Array.isArray(rawTags)) {
			if (rawTags.some((t) => typeof t === "string" && normalizeConceptTerm(t.replace(/^#/, "")) === "moc")) {
				return true;
			}
		} else if (typeof rawTags === "string") {
			if (normalizeConceptTerm(rawTags.replace(/^#/, "")) === "moc") {
				return true;
			}
		}
	}
	if (inlineTags) {
		return inlineTags.some(
			(t) => normalizeConceptTerm(t.replace(/^#/, "")) === "moc"
		);
	}
	return false;
}

function insertRelatedSection(
	body: string,
	heading: string,
	relatedBasenames: string[]
): string {
	if (relatedBasenames.length === 0) {
		return body;
	}

	const cleanHeading = heading.trim() || "İlgili Kasa Notları";
	const headingLine = `## ${cleanHeading}`;

	// Avoid duplicating if heading already exists
	const existingHeadingRe = new RegExp(
		`^##\\s+${escapeRegexChar(cleanHeading)}\\s*$`,
		"im"
	);
	if (existingHeadingRe.test(body)) {
		return body;
	}

	const bullets = relatedBasenames.map((name) => `- [[${name}]]`).join("\n");
	const section = `${headingLine}\n\n${bullets}`;

	// Insert before trailing footnote definitions block if present
	const trimmed = body.replace(/\s+$/, "");
	const footnoteBlockMatch = trimmed.match(/(\n\n(?:\[\^\d+\]:[^\n]*(?:\n|$))+)$/);
	if (footnoteBlockMatch && footnoteBlockMatch.index !== undefined) {
		const beforeFootnotes = trimmed.slice(0, footnoteBlockMatch.index).replace(/\s+$/, "");
		const footnotes = footnoteBlockMatch[1].replace(/^\n+/, "");
		return `${beforeFootnotes}\n\n${section}\n\n${footnotes}`;
	}

	return trimmed ? `${trimmed}\n\n${section}` : section;
}

export interface VaultLinkerOptions {
	mocPrefix?: string;
	excludeFolders?: string[];
	debounceMs?: number;
}

/**
 * Incrementally cached, Turkish-aware Vault Concept Index & Link Enricher.
 * 100% mobile-safe (uses only Obsidian `metadataCache` and `vault` APIs).
 */
export class VaultLinker {
	private app?: App;
	private mocPrefix: string;
	private excludeFolders: string[];
	private debounceMs: number;

	private entriesByPath = new Map<string, VaultConceptEntry>();
	private termToEntry = new Map<string, VaultConceptEntry>();
	private candidateTerms: Array<{
		rawTerm: string;
		normalizedTerm: string;
		entry: VaultConceptEntry;
		isBasename: boolean;
		regex: RegExp;
	}> = [];

	private eventRefs: EventRef[] = [];
	private debounceTimer: number | null = null;
	private indexDirty = true;

	constructor(app?: App, options?: VaultLinkerOptions) {
		this.app = app;
		this.mocPrefix = options?.mocPrefix ?? "_MOC - ";
		this.excludeFolders = options?.excludeFolders ?? DEFAULT_EXCLUDE_FOLDERS;
		this.debounceMs = options?.debounceMs ?? 400;
	}

	/**
	 * Creates a pre-populated standalone VaultLinker (ideal for pure unit tests).
	 */
	static fromEntries(entries: VaultConceptEntry[]): VaultLinker {
		const linker = new VaultLinker(undefined);
		linker.setEntries(entries);
		return linker;
	}

	/**
	 * Replaces the in-memory concept index directly.
	 */
	setEntries(entries: VaultConceptEntry[]): void {
		this.entriesByPath.clear();
		for (const entry of entries) {
			this.entriesByPath.set(entry.path, entry);
		}
		this.compileLookupTables();
		this.indexDirty = false;
	}

	/**
	 * Registers debounced incremental vault/metadataCache listeners and builds the initial index.
	 */
	start(): void {
		if (!this.app) return;
		this.stop();

		const scheduleRebuild = (): void => {
			this.indexDirty = true;
			if (this.debounceTimer !== null) {
				window.clearTimeout(this.debounceTimer);
			}
			this.debounceTimer = window.setTimeout(() => {
				this.debounceTimer = null;
				this.rebuildIndex();
			}, this.debounceMs);
		};

		this.eventRefs.push(
			this.app.metadataCache.on("resolved", () => {
				this.rebuildIndex();
			})
		);
		this.eventRefs.push(
			this.app.metadataCache.on("changed", (file) => {
				if (file instanceof TFile && file.extension === "md") {
					this.updateSingleFile(file);
					scheduleRebuild();
				}
			})
		);
		this.eventRefs.push(
			this.app.vault.on("create", (file: TAbstractFile) => {
				if (file instanceof TFile && file.extension === "md") {
					this.updateSingleFile(file);
					scheduleRebuild();
				}
			})
		);
		this.eventRefs.push(
			this.app.vault.on("delete", (file: TAbstractFile) => {
				if (this.entriesByPath.delete(file.path)) {
					scheduleRebuild();
				}
			})
		);
		this.eventRefs.push(
			this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				this.entriesByPath.delete(oldPath);
				if (file instanceof TFile && file.extension === "md") {
					this.updateSingleFile(file);
				}
				scheduleRebuild();
			})
		);

		this.rebuildIndex();
	}

	/**
	 * Unregisters all vault/metadataCache listeners cleanly (`onunload()`).
	 */
	stop(): void {
		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
			this.debounceTimer = null;
		}
		if (this.app) {
			for (const ref of this.eventRefs) {
				this.app.metadataCache.offref(ref);
				this.app.vault.offref(ref);
			}
		}
		this.eventRefs = [];
	}

	private isPathExcluded(path: string): boolean {
		const segments = path.toLowerCase().split("/");
		for (const excl of this.excludeFolders) {
			const clean = excl.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
			if (!clean) continue;
			if (segments.includes(clean) || path.toLowerCase().startsWith(`${clean}/`)) {
				return true;
			}
		}
		return false;
	}

	private computeIncomingLinkCounts(): Map<string, number> {
		const counts = new Map<string, number>();
		if (!this.app) return counts;
		const resolvedLinks = this.app.metadataCache.resolvedLinks;
		if (!resolvedLinks) return counts;

		for (const sourcePath of Object.keys(resolvedLinks)) {
			const targets = resolvedLinks[sourcePath];
			if (!targets) continue;
			for (const targetPath of Object.keys(targets)) {
				counts.set(targetPath, (counts.get(targetPath) ?? 0) + targets[targetPath]);
			}
		}
		return counts;
	}

	private buildEntryForFile(
		file: TFile,
		incomingCounts?: Map<string, number>
	): VaultConceptEntry | null {
		if (!this.app || this.isPathExcluded(file.path)) {
			return null;
		}

		const cache = this.app.metadataCache.getFileCache(file);
		const frontmatter = cache?.frontmatter as Record<string, unknown> | undefined;
		const aliases = extractFrontmatterAliases(frontmatter);
		const inlineTags = cache?.tags?.map((t) => t.tag);
		const isMoc =
			file.basename.startsWith(this.mocPrefix) ||
			hasMocTag(frontmatter, inlineTags);

		const normalizedTermsSet = new Set<string>();
		const normBase = normalizeConceptTerm(file.basename);
		if (normBase) normalizedTermsSet.add(normBase);
		for (const alias of aliases) {
			const normAlias = normalizeConceptTerm(alias);
			if (normAlias) normalizedTermsSet.add(normAlias);
		}

		const outgoingCount = cache?.links?.length ?? 0;
		const incomingCount = incomingCounts?.get(file.path) ?? 0;
		const score = incomingCount * 2 + (isMoc ? 5 : 0) + Math.min(outgoingCount, 10) * 0.25;

		return {
			path: file.path,
			basename: file.basename.normalize("NFC"),
			aliases,
			normalizedTerms: Array.from(normalizedTermsSet),
			score,
			isMoc,
		};
	}

	private updateSingleFile(file: TFile): void {
		const entry = this.buildEntryForFile(file);
		if (entry) {
			this.entriesByPath.set(file.path, entry);
		} else {
			this.entriesByPath.delete(file.path);
		}
	}

	/**
	 * Rebuilds the cached index from Obsidian's `vault` and `metadataCache`.
	 */
	rebuildIndex(): void {
		if (!this.app) return;
		this.entriesByPath.clear();
		const incomingCounts = this.computeIncomingLinkCounts();
		const files = this.app.vault.getMarkdownFiles();

		for (const file of files) {
			const entry = this.buildEntryForFile(file, incomingCounts);
			if (entry) {
				this.entriesByPath.set(file.path, entry);
			}
		}

		this.compileLookupTables();
		this.indexDirty = false;
	}

	private compileLookupTables(): void {
		this.termToEntry.clear();
		const candidates: Array<{
			rawTerm: string;
			normalizedTerm: string;
			entry: VaultConceptEntry;
			isBasename: boolean;
			regex: RegExp;
		}> = [];

		// Prefer higher-scoring / MOC entries when two files share an alias
		const sortedEntries = Array.from(this.entriesByPath.values()).sort(
			(a, b) => b.score - a.score || a.basename.localeCompare(b.basename, "tr-TR")
		);

		const seenCandidateTerms = new Set<string>();

		for (const entry of sortedEntries) {
			const baseNorm = normalizeConceptTerm(entry.basename);
			if (baseNorm && !this.termToEntry.has(baseNorm)) {
				this.termToEntry.set(baseNorm, entry);
			}
			for (const alias of entry.aliases) {
				const aliasNorm = normalizeConceptTerm(alias);
				if (aliasNorm && !this.termToEntry.has(aliasNorm)) {
					this.termToEntry.set(aliasNorm, entry);
				}
			}

			// Skip MOC filenames (`_MOC - ...`) as prose scan terms, though keep their aliases
			const rawList: Array<{ term: string; isBasename: boolean }> = [];
			if (!entry.basename.startsWith(this.mocPrefix)) {
				rawList.push({ term: entry.basename, isBasename: true });
			}
			for (const alias of entry.aliases) {
				rawList.push({ term: alias, isBasename: false });
			}

			for (const item of rawList) {
				if (!isEligibleConceptTerm(item.term)) continue;
				const norm = normalizeConceptTerm(item.term);
				if (seenCandidateTerms.has(norm)) continue;
				seenCandidateTerms.add(norm);

				const pattern = buildTurkishPattern(item.term);
				if (!pattern) continue;

				candidates.push({
					rawTerm: item.term.normalize("NFC").trim(),
					normalizedTerm: norm,
					entry,
					isBasename: item.isBasename,
					regex: new RegExp(pattern, "g"),
				});
			}
		}

		// Longest match first to prevent shorter substrings stealing multi-word concepts
		candidates.sort(
			(a, b) =>
				b.rawTerm.length - a.rawTerm.length ||
				b.entry.score - a.entry.score
		);
		this.candidateTerms = candidates;
	}

	private ensureFreshIndex(): void {
		if (this.indexDirty && this.app) {
			this.rebuildIndex();
		}
	}

	/**
	 * Returns all cached vault concept entries.
	 */
	getEntries(): VaultConceptEntry[] {
		this.ensureFreshIndex();
		return Array.from(this.entriesByPath.values());
	}

	/**
	 * Returns top hub/MOC/concept titles in the vault for NotebookLM Prompt Vocab Injection.
	 */
	getTopVaultConcepts(limit = 40): string[] {
		this.ensureFreshIndex();
		if (limit <= 0) return [];

		const ranked = Array.from(this.entriesByPath.values())
			.filter((entry) => {
				if (entry.basename.startsWith(this.mocPrefix)) {
					return false;
				}
				return isEligibleConceptTerm(entry.basename);
			})
			.sort((a, b) => {
				const scoreA = (a.isMoc ? 50 : 0) + a.score;
				const scoreB = (b.isMoc ? 50 : 0) + b.score;
				if (scoreB !== scoreA) return scoreB - scoreA;
				return a.basename.localeCompare(b.basename, "tr-TR");
			});

		const result: string[] = [];
		const seen = new Set<string>();
		for (const entry of ranked) {
			const key = normalizeConceptTerm(entry.basename);
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(entry.basename);
			if (result.length >= limit) break;
		}
		return result;
	}

	/**
	 * Enriches a note body using the vault concept index:
	 * 1. Canonicalizes existing `[[Wiki-links]]` outside code/math fences to exact vault targets.
	 * 2. Scans masked prose for unlinked vault concepts with strict anti-noise & Turkish suffix guards.
	 * 3. Optionally links first occurrences inline and/or appends a capped `## Related Notes` section.
	 */
	enrichNoteLinks(
		noteBody: string,
		selfTitle: string,
		options?: VaultLinkEnrichmentOptions
	): VaultLinkEnrichment {
		this.ensureFreshIndex();

		const enableCanonicalize = options?.enableCanonicalize !== false;
		const enableRelatedNotesSection =
			options?.enableRelatedNotesSection !== false;
		const relatedNotesHeading =
			options?.relatedNotesHeading ?? "İlgili Kasa Notları";
		const enableInlineAutoLink = options?.enableInlineAutoLink === true;
		const maxRelatedNotes = options?.maxRelatedNotes ?? 6;

		if (!noteBody.trim() || this.entriesByPath.size === 0) {
			return {
				body: noteBody,
				canonicalizedCount: 0,
				inlineLinkedCount: 0,
				relatedNotes: [],
			};
		}

		const selfNorm = normalizeConceptTerm(selfTitle);
		const alreadyLinkedBasenames = new Set<string>();
		if (selfNorm) {
			alreadyLinkedBasenames.add(selfNorm);
		}

		let workingBody = noteBody;
		let canonicalizedCount = 0;

		// --- Stage 1: Canonicalize existing [[Wiki-links]] outside code/math/embeds ---
		if (enableCanonicalize) {
			const stage1Mask = maskRegions(workingBody, {
				maskHeadings: false,
				maskWikiLinks: false,
				maskMarkdownLinks: false,
				maskUrls: true,
			});

			const canonicalized = stage1Mask.masked.replace(
				/\[\[([^|\]]+)(?:\|([^\]]+))?\]\]/g,
				(fullMatch, rawTarget: string, rawAlias: string | undefined) => {
					const trimmedTarget = rawTarget.trim();
					// Separate optional #Heading or ^blockid subpath
					const subpathMatch = trimmedTarget.match(/^([^#^]+)([#^].*)$/);
					const baseTarget = subpathMatch
						? subpathMatch[1].trim()
						: trimmedTarget;
					const subpath = subpathMatch ? subpathMatch[2] : "";

					const targetNorm = normalizeConceptTerm(baseTarget);
					const matchedEntry = this.termToEntry.get(targetNorm);

					if (matchedEntry) {
						alreadyLinkedBasenames.add(
							normalizeConceptTerm(matchedEntry.basename)
						);
						if (matchedEntry.basename !== baseTarget) {
							canonicalizedCount++;
							const displayAlias = rawAlias?.trim() || baseTarget;
							return `[[${matchedEntry.basename}${subpath}|${displayAlias}]]`;
						}
					} else if (targetNorm) {
						alreadyLinkedBasenames.add(targetNorm);
					}
					return fullMatch;
				}
			);

			workingBody = restoreRegions(canonicalized, stage1Mask.tokens);
		} else {
			// Still record existing wiki-links so we don't duplicate them in Related Notes
			const existingRe = /\[\[([^|\]#^]+)(?:[#^][^|\]]*)?(?:\|[^\]]+)?\]\]/g;
			let m: RegExpExecArray | null;
			while ((m = existingRe.exec(workingBody)) !== null) {
				const targetNorm = normalizeConceptTerm(m[1]);
				const entry = this.termToEntry.get(targetNorm);
				if (entry) {
					alreadyLinkedBasenames.add(normalizeConceptTerm(entry.basename));
				} else if (targetNorm) {
					alreadyLinkedBasenames.add(targetNorm);
				}
			}
		}

		if (!enableRelatedNotesSection && !enableInlineAutoLink) {
			return {
				body: workingBody,
				canonicalizedCount,
				inlineLinkedCount: 0,
				relatedNotes: [],
			};
		}

		// --- Stage 2: Scan masked prose for unlinked vault concepts ---
		const stage2Mask = maskRegions(workingBody, {
			maskHeadings: true,
			maskWikiLinks: true,
			maskMarkdownLinks: true,
			maskUrls: true,
		});

		const proseText = stage2Mask.masked;
		const hitMap = new Map<
			string,
			{
				entry: VaultConceptEntry;
				hitCount: number;
				isBasenameMatch: boolean;
				firstMatchIndex: number;
				firstMatchLength: number;
				firstMatchedText: string;
			}
		>();

		// Track occupied character ranges for longest-match non-overlapping priority
		const occupiedRanges: Array<[number, number]> = [];
		const overlapsOccupied = (start: number, end: number): boolean => {
			for (const [s, e] of occupiedRanges) {
				if (start < e && end > s) return true;
			}
			return false;
		};

		for (const candidate of this.candidateTerms) {
			const entryNorm = normalizeConceptTerm(candidate.entry.basename);
			if (alreadyLinkedBasenames.has(entryNorm)) {
				continue;
			}

			candidate.regex.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = candidate.regex.exec(proseText)) !== null) {
				const startIdx = match.index;
				const matchedText = match[0];
				const endIdx = startIdx + matchedText.length;

				if (!isBoundaryBefore(proseText, startIdx)) {
					continue;
				}
				const boundary = checkEndBoundary(
					proseText,
					endIdx,
					candidate.rawTerm,
					matchedText
				);
				if (!boundary.valid) {
					continue;
				}
				if (overlapsOccupied(startIdx, boundary.suffixEndIndex)) {
					continue;
				}

				occupiedRanges.push([startIdx, boundary.suffixEndIndex]);
				const existingHit = hitMap.get(entryNorm);
				if (existingHit) {
					existingHit.hitCount++;
					if (candidate.isBasename) existingHit.isBasenameMatch = true;
				} else {
					hitMap.set(entryNorm, {
						entry: candidate.entry,
						hitCount: 1,
						isBasenameMatch: candidate.isBasename,
						firstMatchIndex: startIdx,
						firstMatchLength: matchedText.length,
						firstMatchedText: matchedText,
					});
				}
			}
		}

		// Rank & cap top hits
		const rankedHits = Array.from(hitMap.values())
			.sort((a, b) => {
				const rankA =
					(a.isBasenameMatch ? 3 : 2) +
					Math.min(a.hitCount, 3) +
					(a.entry.isMoc ? 1.5 : 0) +
					Math.min(a.entry.score * 0.2, 2);
				const rankB =
					(b.isBasenameMatch ? 3 : 2) +
					Math.min(b.hitCount, 3) +
					(b.entry.isMoc ? 1.5 : 0) +
					Math.min(b.entry.score * 0.2, 2);
				if (rankB !== rankA) return rankB - rankA;
				return a.firstMatchIndex - b.firstMatchIndex;
			})
			.slice(0, Math.max(0, maxRelatedNotes));

		let inlineLinkedCount = 0;

		// Optional Stage 2B: First-occurrence inline linking (opt-in)
		if (enableInlineAutoLink && rankedHits.length > 0) {
			// Apply replacements right-to-left so offsets stay valid
			const replacements = [...rankedHits].sort(
				(a, b) => b.firstMatchIndex - a.firstMatchIndex
			);
			let inlineText = proseText;
			for (const hit of replacements) {
				const start = hit.firstMatchIndex;
				const end = start + hit.firstMatchLength;
				const matched = hit.firstMatchedText;
				const linkText =
					matched === hit.entry.basename
						? `[[${hit.entry.basename}]]`
						: `[[${hit.entry.basename}|${matched}]]`;
				inlineText =
					inlineText.slice(0, start) + linkText + inlineText.slice(end);
				inlineLinkedCount++;
			}
			workingBody = restoreRegions(inlineText, stage2Mask.tokens);
		}

		const relatedNotes = rankedHits.map((h) => h.entry.basename);

		// Stage 2C: Append capped `## Related Notes` section
		if (enableRelatedNotesSection && relatedNotes.length > 0) {
			workingBody = insertRelatedSection(
				workingBody,
				relatedNotesHeading,
				relatedNotes
			);
		}

		return {
			body: workingBody,
			canonicalizedCount,
			inlineLinkedCount,
			relatedNotes,
		};
	}
}
