import { Platform, htmlToMarkdown } from "obsidian";
import { isSafeVaultFolderPath } from "./ingestServer";
import type {
	ArtifactType,
	ImportMode,
	IngestPayload,
	ProtocolImportParams,
	SplitMode,
} from "./types";

export interface ClipboardReadResult {
	rawText: string;
	rawHtml?: string;
	markdown: string;
	usedHtml: boolean;
}

export interface ConvertHtmlOptions {
	htmlToMarkdownFn?: (html: string) => string;
}

export interface ReadClipboardOptions extends ConvertHtmlOptions {
	preferHtml?: boolean;
}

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

const CITATION_TEXT_REGEX = /^\s*\[?\s*(\d+(?:\s*,\s*\d+)*)\s*\]?\s*$/;

/**
 * Determines whether a <sup> element is a NotebookLM / scholarly citation chip
 * rather than an algebraic superscript like x^2 or m^2.
 */
function isLikelyCitationSup(supEl: Element): boolean {
	const text = (supEl.textContent ?? "").trim();
	if (!CITATION_TEXT_REGEX.test(text)) {
		return false;
	}

	// Explicit brackets like [1] or [1, 2]
	if (text.startsWith("[") && text.endsWith("]")) {
		return true;
	}

	// Citation class/attribute or interactive child button/link
	const cls = (supEl.getAttribute("class") ?? "").toLowerCase();
	if (
		cls.includes("cit") ||
		cls.includes("ref") ||
		cls.includes("footnote") ||
		supEl.hasAttribute("data-citation") ||
		supEl.querySelector("button, a") !== null
	) {
		return true;
	}

	// Check immediately preceding sibling text to distinguish x<sup>2</sup> from word.<sup>1</sup>
	const prev = supEl.previousSibling;
	if (!prev) {
		return true;
	}

	const prevText = prev.textContent ?? "";
	if (prevText.length === 0) {
		return true;
	}

	// Preceded by whitespace or sentence/clause punctuation -> citation
	if (/[\s.,;:!?"'”’)\]]$/.test(prevText)) {
		return true;
	}

	// Immediately preceded by a single letter or digits (e.g., x<sup>2</sup>, 10<sup>6</sup>, m<sup>2</sup>) -> likely exponent
	if (/(?:^|[\s(])[a-zA-Z]{1,2}$/.test(prevText) || /\d$/.test(prevText)) {
		return false;
	}

	// Multi-letter word immediately followed by a superscript digit (NotebookLM often renders `word<sup>1</sup>`)
	return true;
}

/**
 * Extracts raw LaTeX from KaTeX / MathML annotation elements and preserves numeric
 * citation chips before converting HTML to Markdown via Obsidian's htmlToMarkdown().
 *
 * Pure DOM + Obsidian API (100% mobile-safe, zero Node dependencies).
 */
export function convertHtmlToMarkdown(
	rawHtml: string,
	options?: ConvertHtmlOptions
): string {
	const trimmed = rawHtml.trim();
	if (!trimmed) {
		return "";
	}

	const converter = options?.htmlToMarkdownFn ?? htmlToMarkdown;

	if (typeof DOMParser === "undefined") {
		return converter(trimmed).trim();
	}

	const parser = new DOMParser();
	const doc = parser.parseFromString(trimmed, "text/html");
	const body = doc.body;
	if (!body) {
		return "";
	}

	// Strip non-content elements and decorative SVG icons
	const noiseNodes = body.querySelectorAll("script, style, noscript, svg");
	for (let i = 0; i < noiseNodes.length; i++) {
		noiseNodes[i].remove();
	}

	const placeholders = new Map<string, string>();
	let placeholderCounter = 0;

	const registerPlaceholder = (prefix: string, replacement: string): string => {
		const token = `NLM${prefix}${placeholderCounter++}END`;
		placeholders.set(token, replacement);
		return token;
	};

	// Pass 1A: KaTeX display blocks (.katex-display)
	const katexDisplayNodes = Array.from(body.querySelectorAll(".katex-display"));
	for (const el of katexDisplayNodes) {
		const annotation = el.querySelector(
			'annotation[encoding="application/x-tex"], annotation'
		);
		const tex = annotation?.textContent?.trim();
		if (tex) {
			const token = registerPlaceholder("KATEXBLOCK", `\n\n$$\n${tex}\n$$\n\n`);
			el.replaceWith(doc.createTextNode(token));
		}
	}

	// Pass 1B: Remaining KaTeX inline/display nodes (.katex)
	const katexNodes = Array.from(body.querySelectorAll(".katex"));
	for (const el of katexNodes) {
		if (!el.isConnected) continue;
		const annotation = el.querySelector(
			'annotation[encoding="application/x-tex"], annotation'
		);
		const tex = annotation?.textContent?.trim();
		if (tex) {
			const isDisplay =
				el.classList.contains("display") ||
				(el.parentElement?.tagName === "DIV" &&
					el.parentElement.children.length === 1 &&
					(el.parentElement.textContent ?? "").trim() ===
						(el.textContent ?? "").trim());
			const formatted = isDisplay ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
			const token = registerPlaceholder(
				isDisplay ? "KATEXBLOCK" : "KATEXINLINE",
				formatted
			);
			el.replaceWith(doc.createTextNode(token));
		}
	}

	// Pass 1C: Standalone MathML <math> elements with TeX annotations
	const mathNodes = Array.from(body.querySelectorAll("math"));
	for (const el of mathNodes) {
		if (!el.isConnected) continue;
		const annotation = el.querySelector(
			'annotation[encoding="application/x-tex"], annotation'
		);
		const tex = annotation?.textContent?.trim();
		if (tex) {
			const isDisplay =
				(el.getAttribute("display") ?? "").toLowerCase() === "block";
			const formatted = isDisplay ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
			const token = registerPlaceholder(
				isDisplay ? "KATEXBLOCK" : "KATEXINLINE",
				formatted
			);
			el.replaceWith(doc.createTextNode(token));
		}
	}

	// Pass 2A: Preserve <sup> citation chips as [n] / [1, 2]
	const supNodes = Array.from(body.querySelectorAll("sup"));
	for (const supEl of supNodes) {
		if (!supEl.isConnected) continue;
		if (!isLikelyCitationSup(supEl)) continue;

		const match = (supEl.textContent ?? "").trim().match(CITATION_TEXT_REGEX);
		if (match && match[1]) {
			const normalizedNums = match[1].replace(/\s*,\s*/g, ", ");
			const token = registerPlaceholder("CITE", `[${normalizedNums}]`);
			supEl.replaceWith(doc.createTextNode(token));
		}
	}

	// Pass 2B: Preserve explicit citation chip buttons/spans (NotebookLM web UI)
	const chipNodes = Array.from(
		body.querySelectorAll('[class*="citation"], [data-citation], button[aria-label]')
	);
	for (const chipEl of chipNodes) {
		if (!chipEl.isConnected) continue;
		if (
			chipEl.tagName === "BUTTON" &&
			!chipEl.hasAttribute("data-citation") &&
			!(chipEl.getAttribute("class") ?? "").toLowerCase().includes("citation")
		) {
			const aria = (chipEl.getAttribute("aria-label") ?? "").toLowerCase();
			if (!aria.includes("citation") && !aria.includes("source")) {
				continue;
			}
		}
		const match = (chipEl.textContent ?? "").trim().match(CITATION_TEXT_REGEX);
		if (match && match[1]) {
			const normalizedNums = match[1].replace(/\s*,\s*/g, ", ");
			const token = registerPlaceholder("CITE", `[${normalizedNums}]`);
			chipEl.replaceWith(doc.createTextNode(token));
		}
	}

	// Convert sanitized HTML to Markdown using Obsidian's htmlToMarkdown (Turndown)
	let markdown = converter(body.innerHTML);

	// Restore LaTeX and citation placeholders untouched by Turndown escaping
	placeholders.forEach((replacement, token) => {
		markdown = markdown.split(token).join(replacement);
	});

	// Clean excessive blank lines while preserving intentional paragraph breaks
	return markdown
		.replace(/\r\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * Heuristic deciding whether clipboard HTML provides richer fidelity than plain text
 * (e.g., NotebookLM KaTeX annotations, tables, headings, or <sup> citations)
 * without clobbering already-clean raw Markdown copied from an editor.
 */
export function shouldPreferHtml(rawHtml: string, rawText: string): boolean {
	const html = rawHtml.trim();
	const text = rawText.trim();

	if (!html) {
		return false;
	}
	if (!text) {
		return true;
	}

	// If HTML contains KaTeX, MathML, tables, or citation <sup> chips, HTML preserves
	// structure that plain text loses.
	const hasHighValueHtml =
		/class=["'][^"']*katex/i.test(html) ||
		/<math\b/i.test(html) ||
		/<table\b/i.test(html) ||
		/<sup\b[^>]*>\s*\[?\d/i.test(html);

	if (hasHighValueHtml) {
		return true;
	}

	// If plain text already contains explicit Markdown headings, fenced code, or
	// NotebookLM/Obsidian syntax, keep rawText to avoid redundant HTML round-tripping.
	const textLooksLikeMarkdown =
		/^#{1,6}\s+\S/m.test(text) ||
		/```/.test(text) ||
		/\$\$[\s\S]+?\$\$/.test(text) ||
		/\[\[[^\]]+\]\]/.test(text);

	if (textLooksLikeMarkdown) {
		return false;
	}

	// Otherwise prefer HTML when it contains real semantic formatting tags
	return /<(?:h[1-6]|ul|ol|li|strong|b|em|i|blockquote|pre|code|a)\b/i.test(
		html
	);
}

/**
 * Reads system clipboard with HTML awareness (modern Clipboard API -> Desktop Electron
 * clipboard fallback -> plain navigator.clipboard.readText fallback).
 */
export async function readClipboardContent(
	options?: ReadClipboardOptions
): Promise<ClipboardReadResult> {
	let rawText = "";
	let rawHtml: string | undefined;

	// 1. Modern Clipboard API: navigator.clipboard.read() for both HTML and plain text
	const modernClipboard =
		typeof navigator !== "undefined"
			? (navigator.clipboard as unknown as {
					read?: () => Promise<
						Array<{
							types: readonly string[];
							getType: (type: string) => Promise<Blob>;
						}>
					>;
					readText?: () => Promise<string>;
			  })
			: undefined;

	if (modernClipboard && typeof modernClipboard.read === "function") {
		try {
			const items = await modernClipboard.read();
			for (const item of items) {
				if (!rawHtml && item.types.includes("text/html")) {
					const blob = await item.getType("text/html");
					const html = await blob.text();
					if (html && html.trim()) {
						rawHtml = html;
					}
				}
				if (!rawText && item.types.includes("text/plain")) {
					const blob = await item.getType("text/plain");
					rawText = await blob.text();
				}
			}
		} catch {
			// Fallback below (e.g., restricted permissions or mobile WebView)
		}
	}

	// 2. Desktop Electron clipboard fallback (runtime-guarded, zero top-level imports)
	if (Platform.isDesktopApp && (!rawHtml || !rawText)) {
		try {
			const win =
				typeof window !== "undefined"
					? (window as unknown as { require?: (id: string) => unknown })
					: null;
			if (win && typeof win.require === "function") {
				const electron = win.require("electron") as {
					clipboard?: {
						readHTML?: () => string;
						readText?: () => string;
					};
				};
				if (electron?.clipboard) {
					if (!rawHtml && typeof electron.clipboard.readHTML === "function") {
						const html = electron.clipboard.readHTML();
						if (html && html.trim()) {
							rawHtml = html;
						}
					}
					if (!rawText && typeof electron.clipboard.readText === "function") {
						rawText = electron.clipboard.readText();
					}
				}
			}
		} catch {
			// Fallback to navigator.clipboard.readText below
		}
	}

	// 3. Universal plain-text fallback
	if (
		!rawText &&
		typeof navigator !== "undefined" &&
		navigator.clipboard &&
		typeof navigator.clipboard.readText === "function"
	) {
		rawText = await navigator.clipboard.readText();
	}

	const preferHtml =
		options?.preferHtml !== false &&
		rawHtml !== undefined &&
		shouldPreferHtml(rawHtml, rawText);

	if (preferHtml && rawHtml) {
		const converted = convertHtmlToMarkdown(rawHtml, options);
		if (converted.trim().length > 0) {
			return {
				rawText,
				rawHtml,
				markdown: converted,
				usedHtml: true,
			};
		}
	}

	return {
		rawText,
		rawHtml,
		markdown: rawText,
		usedHtml: false,
	};
}

/**
 * Builds a canonical IngestPayload from clipboard content and optional metadata overrides.
 */
export function buildClipboardIngestPayload(
	clip: ClipboardReadResult,
	overrides?: Partial<IngestPayload>
): IngestPayload {
	return {
		schemaVersion: 1,
		transport: overrides?.transport ?? "clipboard",
		importMode: overrides?.importMode,
		notebookTitle: overrides?.notebookTitle,
		sourceUrl: overrides?.sourceUrl,
		artifactType: overrides?.artifactType ?? "unknown",
		rawMarkdown: clip.markdown,
		rawHtml: clip.rawHtml,
		citations: overrides?.citations,
		mindMapTree: overrides?.mindMapTree,
		targetFolder: overrides?.targetFolder,
		splitMode: overrides?.splitMode,
	};
}

/**
 * Parses query parameters from `obsidian://notebooklm-import?source=clipboard&...`.
 * Intentionally does NOT accept raw markdown in the URL query string to avoid
 * Windows shell URI truncation (~2KB–8KB).
 */
export function parseProtocolParams(
	params: Record<string, string | undefined>
): ProtocolImportParams {
	const result: ProtocolImportParams = {};

	const sourceRaw = (params.source ?? "").trim().toLowerCase();
	if (!sourceRaw || sourceRaw === "clipboard") {
		result.source = "clipboard";
	}

	const folder = (params.folder ?? params.targetFolder ?? "").trim();
	if (folder.length > 0 && isSafeVaultFolderPath(folder)) {
		result.folder = folder;
	}

	const notebook = (params.notebook ?? params.notebookTitle ?? "").trim();
	if (notebook.length > 0) {
		result.notebook = notebook;
	}

	const modeRaw = (params.mode ?? params.importMode ?? "").trim().toLowerCase();
	if (VALID_IMPORT_MODES.has(modeRaw as ImportMode)) {
		result.mode = modeRaw as ImportMode;
	}

	const splitRaw = (params.splitMode ?? params.split ?? "")
		.trim()
		.toLowerCase();
	if (VALID_SPLIT_MODES.has(splitRaw as SplitMode)) {
		result.splitMode = splitRaw as SplitMode;
	}

	const artifactRaw = (params.artifactType ?? params.type ?? "")
		.trim()
		.toLowerCase();
	if (VALID_ARTIFACT_TYPES.has(artifactRaw as ArtifactType)) {
		result.artifactType = artifactRaw as ArtifactType;
	}

	return result;
}
