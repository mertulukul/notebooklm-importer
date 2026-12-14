import {
	ArtifactType,
	CitationMeta,
	CitationMode,
	IngestPayload,
	NotebookLMImporterSettings,
	ParsedNote,
	SplitConfidence,
	SplitMode,
	SplitResult,
	StudyOutputFormat,
	YamlSerializer,
} from "./types";

export interface ScannedLine {
	index: number;
	raw: string;
	trimmed: string;
	inCodeFence: boolean;
	isFenceDelimiter: boolean;
	inDisplayMath: boolean;
	isMathDelimiter: boolean;
	inFrontmatter: boolean;
	isFrontmatterDelimiter: boolean;
	headingLevel: number;
	headingText: string;
}

export interface ParseOverrides {
	splitMode?: SplitMode;
	citationMode?: CitationMode;
	studyOutputFormat?: StudyOutputFormat;
	notebookTitle?: string;
	mocLink?: string;
	date?: string;
	batchId?: string;
}

interface ChunkMeta {
	type?: string;
	parent?: string;
	sources?: number[];
	timelineDate?: string;
	question?: string;
	extraTags?: string[];
}

interface RawChunk {
	lines: string[];
	meta?: ChunkMeta;
}

interface PresetSplitOutput {
	chunks: RawChunk[];
	parentTitle?: string;
	preamble?: string;
	detectedSourceType?: ArtifactType;
	linkSequentialPrevNext?: boolean;
}

const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const YAML_RESERVED_WORDS = /^(true|false|null|yes|no|on|off|~)$/i;
const PRIMARY_SENTINEL_RE = /^\s*\*{0,2}===NOTE===\*{0,2}\s*$/i;
const END_SENTINEL_RE = /^\s*\*{0,2}===(?:NOTE_)?END===\*{0,2}\s*$/i;
const HTML_START_SENTINEL_RE =
	/^\s*<!--\s*NLM_NOTE_START(?:\s+(\{.*\}))?\s*-->\s*$/i;
const HTML_END_SENTINEL_RE = /^\s*<!--\s*NLM_NOTE_END\s*-->\s*$/i;
const INLINE_META_RE = /^\s*\[meta:\s*(.+?)\]\s*$/i;

let registeredYamlSerializer: YamlSerializer | null = null;

/**
 * Registers Obsidian's native `stringifyYaml` at plugin startup while keeping
 * parser.ts 100% pure TypeScript with zero runtime dependencies for tests.
 */
export function setYamlSerializer(fn: YamlSerializer | null): void {
	registeredYamlSerializer = fn;
}

/**
 * Formats a Date as local YYYY-MM-DD.
 */
export function getFormattedDate(now: Date = new Date()): string {
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, "0");
	const day = String(now.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/**
 * Generates an ISO-like local batch identifier (YYYY-MM-DDTHH-mm-ss).
 */
export function generateBatchId(now: Date = new Date()): string {
	const date = getFormattedDate(now);
	const hours = String(now.getHours()).padStart(2, "0");
	const minutes = String(now.getMinutes()).padStart(2, "0");
	const seconds = String(now.getSeconds()).padStart(2, "0");
	return `${date}T${hours}-${minutes}-${seconds}`;
}

/**
 * Pure-TS synchronous UTF-8 encoder (works without Node Buffer or TextEncoder).
 */
function encodeUtf8Bytes(input: string): number[] {
	const bytes: number[] = [];
	for (let i = 0; i < input.length; i++) {
		let codePoint = input.charCodeAt(i);
		if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
			const next = input.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				codePoint =
					0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
				i++;
			}
		}
		if (codePoint < 0x80) {
			bytes.push(codePoint);
		} else if (codePoint < 0x800) {
			bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
		} else if (codePoint < 0x10000) {
			bytes.push(
				0xe0 | (codePoint >> 12),
				0x80 | ((codePoint >> 6) & 0x3f),
				0x80 | (codePoint & 0x3f)
			);
		} else {
			bytes.push(
				0xf0 | (codePoint >> 18),
				0x80 | ((codePoint >> 12) & 0x3f),
				0x80 | ((codePoint >> 6) & 0x3f),
				0x80 | (codePoint & 0x3f)
			);
		}
	}
	return bytes;
}

const SHA256_K = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
	0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
	0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
	0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
	0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
	0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
	return (value >>> bits) | (value << (32 - bits));
}

/**
 * Pure-TS synchronous SHA-256 hex digest (mobile-safe, zero Node/WebCrypto deps).
 */
function sha256Hex(input: string): string {
	const bytes = encodeUtf8Bytes(input);
	const bitLen = bytes.length * 8;

	bytes.push(0x80);
	while (bytes.length % 64 !== 56) {
		bytes.push(0);
	}

	const highBits = Math.floor(bitLen / 0x100000000);
	const lowBits = bitLen >>> 0;
	bytes.push(
		(highBits >>> 24) & 0xff,
		(highBits >>> 16) & 0xff,
		(highBits >>> 8) & 0xff,
		highBits & 0xff,
		(lowBits >>> 24) & 0xff,
		(lowBits >>> 16) & 0xff,
		(lowBits >>> 8) & 0xff,
		lowBits & 0xff
	);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Array<number>(64);

	for (let offset = 0; offset < bytes.length; offset += 64) {
		for (let i = 0; i < 16; i++) {
			const j = offset + i * 4;
			w[i] =
				((bytes[j] << 24) |
					(bytes[j + 1] << 16) |
					(bytes[j + 2] << 8) |
					bytes[j + 3]) >>>
				0;
		}
		for (let i = 16; i < 64; i++) {
			const s0 =
				rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
			const s1 =
				rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}

		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i++) {
			const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (s0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return [h0, h1, h2, h3, h4, h5, h6, h7]
		.map((v) => v.toString(16).padStart(8, "0"))
		.join("");
}

/**
 * Computes a deterministic 12-character hex SHA-256 hash of normalized note body
 * for idempotent re-import & user-edit detection.
 */
export function computeNlmHash(noteBody: string): string {
	const normalized = noteBody
		.normalize("NFC")
		.replace(/\r\n?/g, "\n")
		.trim();
	return sha256Hex(normalized).slice(0, 12);
}

/**
 * Normalizes LaTeX delimiters `\(...\)` -> `$...$` and `\[...\]` -> `$$...$$`
 * outside fenced code blocks and inline code spans.
 */
function normalizeLatexOutsideCode(text: string): string {
	const lines = text.split("\n");
	const outLines: string[] = [];
	let fenceChar = "";
	let fenceLen = 0;

	// First pass: protect fenced code blocks, convert outside them.
	const segments: Array<{ isCode: boolean; content: string }> = [];
	let currentLines: string[] = [];
	let currentIsCode = false;

	for (const line of lines) {
		const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
		if (!currentIsCode && fenceMatch) {
			if (currentLines.length > 0) {
				segments.push({ isCode: false, content: currentLines.join("\n") });
				currentLines = [];
			}
			currentIsCode = true;
			fenceChar = fenceMatch[1][0];
			fenceLen = fenceMatch[1].length;
			currentLines.push(line);
		} else if (currentIsCode) {
			currentLines.push(line);
			const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
			if (closeRe.test(line)) {
				segments.push({ isCode: true, content: currentLines.join("\n") });
				currentLines = [];
				currentIsCode = false;
				fenceChar = "";
				fenceLen = 0;
			}
		} else {
			currentLines.push(line);
		}
	}
	if (currentLines.length > 0) {
		segments.push({ isCode: currentIsCode, content: currentLines.join("\n") });
	}

	for (const seg of segments) {
		if (seg.isCode) {
			outLines.push(seg.content);
			continue;
		}
		// Mask inline code spans `...`
		const codeTokens: string[] = [];
		let masked = seg.content.replace(/(`+)([\s\S]*?)\1/g, (match) => {
			const token = `\uE000CODE_${codeTokens.length}\uE001`;
			codeTokens.push(match);
			return token;
		});

		// Display math \[ ... \] -> $$ ... $$
		masked = masked.replace(
			/(?<!\\)\\\[([\s\S]*?)\\\]/g,
			(_match, inner: string) => {
				const trimmed = inner.trim();
				if (inner.includes("\n")) {
					return `$$\n${trimmed}\n$$`;
				}
				return `$$${trimmed}$$`;
			}
		);

		// Inline math \( ... \) -> $...$
		masked = masked.replace(
			/(?<!\\)\\\(([^\n]*?)\\\)/g,
			(_match, inner: string) => {
				const trimmed = inner.trim();
				return `$${trimmed}$`;
			}
		);

		// Restore inline code spans
		masked = masked.replace(/\uE000CODE_(\d+)\uE001/g, (_m, idx: string) => {
			return codeTokens[Number(idx)] ?? "";
		});

		outLines.push(masked);
	}

	return outLines.join("\n");
}

/**
 * Pre-normalizes raw text: Unicode NFC, line endings, invisible chars, NBSP,
 * and optional NotebookLM LaTeX delimiter conversion.
 */
export function preNormalizeText(
	rawText: string,
	options?: { normalizeLatex?: boolean }
): string {
	let text = rawText
		.normalize("NFC")
		.replace(/\r\n?/g, "\n")
		.replace(/[\u200B-\u200D\uFEFF]/g, "")
		.replace(/\u00A0/g, " ");

	if (options?.normalizeLatex !== false) {
		text = normalizeLatexOutsideCode(text);
	}

	return text;
}

/**
 * Detects whether a slice starting at `startIdx` (where line is `---`) is valid
 * YAML frontmatter rather than a horizontal rule or legacy note separator.
 */
function findValidFrontmatterEnd(lines: string[], startIdx: number): number {
	if (lines[startIdx]?.trim() !== "---") {
		return -1;
	}

	let hasYamlKey = false;
	for (let i = startIdx + 1; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (trimmed === "---" || trimmed === "...") {
			return hasYamlKey ? i : -1;
		}
		if (trimmed.length === 0 || trimmed.startsWith("#")) {
			// ATX heading like `# Title` means this is note content, NOT YAML comment/frontmatter
			if (/^#{1,6}\s+/.test(trimmed)) {
				return -1;
			}
			continue;
		}
		if (/^[a-zA-Z0-9_.-]+\s*:/.test(trimmed)) {
			hasYamlKey = true;
			continue;
		}
		// Indented YAML continuation or list item
		if (/^\s+/.test(lines[i]) || trimmed.startsWith("- ")) {
			continue;
		}
		// Plain prose / markdown line before closing `---` -> not YAML frontmatter
		return -1;
	}

	return -1;
}

/**
 * Single-pass Markdown-aware lexical scanner tracking fenced code blocks,
 * display math (`$$`), and top-of-document YAML frontmatter.
 */
export function scanMarkdownLines(text: string): ScannedLine[] {
	const lines = text.split("\n");
	const result: ScannedLine[] = [];

	// Check for leading YAML frontmatter at first non-empty line
	let firstNonEmpty = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim().length > 0) {
			firstNonEmpty = i;
			break;
		}
	}
	const frontmatterEnd =
		firstNonEmpty !== -1 ? findValidFrontmatterEnd(lines, firstNonEmpty) : -1;

	let inCodeFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let inDisplayMath = false;

	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		const trimmed = raw.trim();

		// Frontmatter region
		if (
			frontmatterEnd !== -1 &&
			i >= firstNonEmpty &&
			i <= frontmatterEnd
		) {
			const isFmDelim = i === firstNonEmpty || i === frontmatterEnd;
			result.push({
				index: i,
				raw,
				trimmed,
				inCodeFence: false,
				isFenceDelimiter: false,
				inDisplayMath: false,
				isMathDelimiter: false,
				inFrontmatter: true,
				isFrontmatterDelimiter: isFmDelim,
				headingLevel: 0,
				headingText: "",
			});
			continue;
		}

		// Code fence detection (only when not inside display math)
		if (!inDisplayMath) {
			if (!inCodeFence) {
				const openMatch = raw.match(/^\s*(`{3,}|~{3,})/);
				if (openMatch) {
					inCodeFence = true;
					fenceChar = openMatch[1][0];
					fenceLen = openMatch[1].length;
					result.push({
						index: i,
						raw,
						trimmed,
						inCodeFence: true,
						isFenceDelimiter: true,
						inDisplayMath: false,
						isMathDelimiter: false,
						inFrontmatter: false,
						isFrontmatterDelimiter: false,
						headingLevel: 0,
						headingText: "",
					});
					continue;
				}
			} else {
				const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
				const isClose = closeRe.test(raw);
				result.push({
					index: i,
					raw,
					trimmed,
					inCodeFence: true,
					isFenceDelimiter: isClose,
					inDisplayMath: false,
					isMathDelimiter: false,
					inFrontmatter: false,
					isFrontmatterDelimiter: false,
					headingLevel: 0,
					headingText: "",
				});
				if (isClose) {
					inCodeFence = false;
					fenceChar = "";
					fenceLen = 0;
				}
				continue;
			}
		}

		// Display math detection
		if (/^\s*\$\$\s*$/.test(raw)) {
			inDisplayMath = !inDisplayMath;
			result.push({
				index: i,
				raw,
				trimmed,
				inCodeFence: false,
				isFenceDelimiter: false,
				inDisplayMath: true,
				isMathDelimiter: true,
				inFrontmatter: false,
				isFrontmatterDelimiter: false,
				headingLevel: 0,
				headingText: "",
			});
			continue;
		}
		if (!inDisplayMath && /^\s*\$\$.+\$\$\s*$/.test(raw)) {
			result.push({
				index: i,
				raw,
				trimmed,
				inCodeFence: false,
				isFenceDelimiter: false,
				inDisplayMath: true,
				isMathDelimiter: true,
				inFrontmatter: false,
				isFrontmatterDelimiter: false,
				headingLevel: 0,
				headingText: "",
			});
			continue;
		}
		if (inDisplayMath) {
			result.push({
				index: i,
				raw,
				trimmed,
				inCodeFence: false,
				isFenceDelimiter: false,
				inDisplayMath: true,
				isMathDelimiter: false,
				inFrontmatter: false,
				isFrontmatterDelimiter: false,
				headingLevel: 0,
				headingText: "",
			});
			continue;
		}

		// ATX Heading detection
		const headingMatch = raw.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
		const headingLevel = headingMatch ? headingMatch[1].length : 0;
		const headingText = headingMatch ? headingMatch[2].trim() : "";

		result.push({
			index: i,
			raw,
			trimmed,
			inCodeFence: false,
			isFenceDelimiter: false,
			inDisplayMath: false,
			isMathDelimiter: false,
			inFrontmatter: false,
			isFrontmatterDelimiter: false,
			headingLevel,
			headingText,
		});
	}

	return result;
}

/**
 * Normalizes a raw string or Wiki-link target into a valid Obsidian tag.
 * Supports Turkish `tr-TR` lowercasing + Unicode letters (`çğıöşüâîû`),
 * preserves `-` and `/` (nested tags), rejects pure-numeric tags, and applies
 * an optional prefix (e.g. `topic/`).
 */
export function normalizeTag(rawTag: string, prefix = ""): string {
	let cleaned = rawTag
		.normalize("NFC")
		.trim()
		.replace(/^#+/, "")
		.toLocaleLowerCase("tr-TR")
		.replace(/\s+/g, "_")
		.replace(/[^\p{L}\p{N}_/-]/gu, "")
		.replace(/\/+/g, "/")
		.replace(/_+/g, "_")
		.replace(/^[_/-]+|[_/-]+$/g, "");

	if (!cleaned) {
		return "";
	}

	// Obsidian rejects tags that contain only numbers (and slashes)
	if (!/[\p{L}_-]/u.test(cleaned)) {
		return "";
	}

	const trimmedPrefix = prefix
		.normalize("NFC")
		.trim()
		.replace(/^#+/, "")
		.toLocaleLowerCase("tr-TR")
		.replace(/\s+/g, "_")
		.replace(/[^\p{L}\p{N}_/-]/gu, "")
		.replace(/\/+/g, "/")
		.replace(/^[_/-]+|[_/-]+$/g, "");

	if (trimmedPrefix) {
		const prefixWithSlash = `${trimmedPrefix}/`;
		if (!cleaned.startsWith(prefixWithSlash) && cleaned !== trimmedPrefix) {
			cleaned = `${prefixWithSlash}${cleaned}`;
		}
	}

	return cleaned;
}

/**
 * Masks code fences, display/inline math, inline code, and optionally embeds/links
 * with reversible placeholder tokens.
 */
function maskProtectedRegions(
	body: string,
	options: { maskEmbeds?: boolean; maskMarkdownLinks?: boolean }
): { masked: string; tokens: string[] } {
	const tokens: string[] = [];
	const pushToken = (match: string): string => {
		const token = `\uE000MSK_${tokens.length}\uE001`;
		tokens.push(match);
		return token;
	};

	let masked = body;

	// 1. Fenced code blocks
	masked = masked.replace(/(^|\n)([ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$))/g, (m) =>
		pushToken(m)
	);
	// Unclosed fence at EOF
	masked = masked.replace(/(^|\n)([ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*$)/g, (m) =>
		pushToken(m)
	);

	// 2. Display math $$...$$
	masked = masked.replace(/\$\$[\s\S]*?\$\$/g, (m) => pushToken(m));

	// 3. Inline code `...`
	masked = masked.replace(/(`+)([^\n`]*?)\1/g, (m) => pushToken(m));

	// 4. Inline math $...$
	masked = masked.replace(/(?<!\\)\$(?!\s)([^\n$]+?)(?<!\s)\$/g, (m) =>
		pushToken(m)
	);

	// 5. Obsidian embeds ![[...]]
	if (options.maskEmbeds) {
		masked = masked.replace(/!\[\[[^\]]+\]\]/g, (m) => pushToken(m));
	}

	// 6. Standard Markdown links [label](url) and images ![alt](url)
	if (options.maskMarkdownLinks) {
		masked = masked.replace(/!?\[[^\]]*\]\([^)\n]+\)/g, (m) => pushToken(m));
	}

	return { masked, tokens };
}

function restoreProtectedRegions(masked: string, tokens: string[]): string {
	return masked.replace(/\uE000MSK_(\d+)\uE001/g, (_m, idx: string) => {
		return tokens[Number(idx)] ?? "";
	});
}

/**
 * Extracts normalized tags from `[[Wiki-links]]` outside code fences, inline code,
 * LaTeX math, and `![[embeds]]`. Strips `#Heading` / `^block` subpaths.
 */
export function extractWikiLinkTags(noteBody: string, prefix = ""): string[] {
	const { masked } = maskProtectedRegions(noteBody, { maskEmbeds: true });
	const wikiLinkRegex = /\[\[([^|\]]+)(?:\|[^\]]+)?\]\]/g;
	const seen = new Set<string>();
	const extracted: string[] = [];
	let match: RegExpExecArray | null;

	while ((match = wikiLinkRegex.exec(masked)) !== null) {
		const rawTarget = match[1];
		if (!rawTarget) {
			continue;
		}
		const withoutSubpath = rawTarget.split("#")[0].trim();
		if (!withoutSubpath) {
			continue;
		}
		const normalized = normalizeTag(withoutSubpath, prefix);
		if (normalized && !seen.has(normalized)) {
			seen.add(normalized);
			extracted.push(normalized);
		}
	}

	return extracted;
}

/**
 * Cleans a raw title line by stripping ATX hashes, bold/italic wrappers,
 * optional list markers, trailing colons, and trailing NotebookLM citations `[1][2]`.
 */
export function cleanNoteTitle(rawLine: string, fallbackBody = ""): string {
	let title = rawLine.normalize("NFC").trim();

	// Strip leading ATX heading hashes and trailing closing hashes
	title = title.replace(/^#{1,6}\s+/, "").replace(/\s+#+$/, "").trim();

	// Strip leading bullet markers (e.g. "- **Concept**")
	title = title.replace(/^[-*+]\s+/, "").trim();

	// Strip outer bold / italic wrappers iteratively
	for (let i = 0; i < 3; i++) {
		const unwrapped = title
			.replace(/^\*{1,3}(.+?)\*{1,3}$/, "$1")
			.replace(/^_{1,3}(.+?)_{1,3}$/, "$1")
			.trim();
		if (unwrapped === title) {
			break;
		}
		title = unwrapped;
	}

	// Strip remaining inline ** markers if title had mixed bold like "**Topic:**"
	title = title.replace(/\*\*/g, "").trim();

	// Strip trailing inline citations like [1], [1, 2], [1][2]
	title = title.replace(/(?:\s*\[\d+(?:\s*,\s*\d+)*\])+\s*$/g, "").trim();

	// Strip trailing colon
	title = title.replace(/:+$/, "").trim();

	// Collapse whitespace
	title = title.replace(/\s+/g, " ").trim();

	if (!title && fallbackBody) {
		const firstLine = fallbackBody
			.split("\n")
			.map((l) => l.trim())
			.find((l) => l.length > 0);
		if (firstLine) {
			const plain = firstLine
				.replace(/[*_`#[\]]/g, "")
				.replace(/\s+/g, " ")
				.trim();
			if (plain.length <= 60) {
				title = plain;
			} else {
				const slice = plain.slice(0, 60);
				const lastSpace = slice.lastIndexOf(" ");
				title = (lastSpace > 20 ? slice.slice(0, lastSpace) : slice).trim();
			}
		}
	}

	return title || "Untitled Note";
}

/**
 * Sanitizes a note title for cross-platform filesystem & Obsidian wiki-link safety.
 */
export function sanitizeFileName(title: string, maxLength = 120): string {
	let safe = title
		.normalize("NFC")
		.replace(/[\x00-\x1F\x7F]/g, "")
		.replace(/[\\/*?:"<>|#^[\]]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+|\.+$/g, "")
		.trim();

	if (safe.length > maxLength) {
		const cut = safe.slice(0, maxLength);
		const lastSpace = cut.lastIndexOf(" ");
		safe = (lastSpace > Math.floor(maxLength * 0.6) ? cut.slice(0, lastSpace) : cut)
			.trim()
			.replace(/\.+$/, "")
			.trim();
	}

	if (!safe) {
		return "Untitled Note";
	}

	if (WINDOWS_RESERVED_NAMES.test(safe)) {
		safe = `${safe} Note`;
	}

	return safe;
}

/**
 * Processes inline NotebookLM citations (`[1]`, `[1, 2]`, `[1][2]`) outside code/math/links.
 */
export function processCitations(
	noteBody: string,
	mode: CitationMode,
	citations?: CitationMeta[]
): { body: string; citedIndices: number[]; sources: string[] } {
	const citationMap = new Map<number, CitationMeta>();
	if (citations) {
		for (const c of citations) {
			if (typeof c.index === "number" && !Number.isNaN(c.index)) {
				citationMap.set(c.index, c);
			}
		}
	}

	const { masked, tokens } = maskProtectedRegions(noteBody, {
		maskEmbeds: true,
		maskMarkdownLinks: true,
	});

	const citedSet = new Set<number>();
	const citationTokenRe = /\[(\d+(?:\s*,\s*\d+)*)\](?!\(|\[|:)/g;

	let transformed = masked.replace(
		citationTokenRe,
		(fullMatch: string, group: string) => {
			const nums = group
				.split(",")
				.map((s) => Number(s.trim()))
				.filter((n) => Number.isInteger(n) && n > 0);
			if (nums.length === 0) {
				return fullMatch;
			}
			for (const n of nums) {
				citedSet.add(n);
			}

			if (mode === "strip") {
				return "";
			}
			if (mode === "footnotes") {
				return nums.map((n) => `[^${n}]`).join("");
			}
			return fullMatch;
		}
	);

	if (mode === "strip") {
		// Clean stray spaces left before punctuation after stripping `[1]`
		transformed = transformed
			.replace(/[ \t]+([.,;:!?])/g, "$1")
			.replace(/[ \t]{2,}/g, " ");
	}

	let finalBody = restoreProtectedRegions(transformed, tokens).trim();
	const citedIndices = Array.from(citedSet).sort((a, b) => a - b);

	const sourceSet = new Set<string>();
	for (const idx of citedIndices) {
		const meta = citationMap.get(idx);
		if (meta?.sourceTitle) {
			sourceSet.add(meta.sourceTitle.trim());
		}
	}
	const sources = Array.from(sourceSet);

	if (mode === "footnotes" && citedIndices.length > 0) {
		const footnoteLines: string[] = [];
		for (const idx of citedIndices) {
			// Avoid duplicating footnote definitions if already present in body
			const existingDefRe = new RegExp(`^\\[\\^${idx}\\]:`, "m");
			if (existingDefRe.test(finalBody)) {
				continue;
			}
			const meta = citationMap.get(idx);
			if (meta) {
				let line = `[^${idx}]: ${meta.sourceTitle}`;
				if (meta.snippet) {
					line += ` — "${meta.snippet.replace(/\s+/g, " ").trim()}"`;
				}
				if (meta.url) {
					line += ` ([source](${meta.url}))`;
				}
				footnoteLines.push(line);
			} else {
				footnoteLines.push(`[^${idx}]: NotebookLM Source ${idx}`);
			}
		}

		if (footnoteLines.length > 0) {
			finalBody = `${finalBody}\n\n${footnoteLines.join("\n")}`;
		}
	}

	return {
		body: finalBody,
		citedIndices,
		sources,
	};
}

/**
 * Pure-TS fallback YAML serializer (used when Obsidian's `stringifyYaml` is not registered,
 * e.g. in standalone unit tests).
 */
function formatYamlScalar(value: unknown): string {
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	const str = String(value);
	const needsQuotes =
		str.length === 0 ||
		YAML_RESERVED_WORDS.test(str) ||
		/^[0-9+-]/.test(str) ||
		/[:#[\]{},&*!?|>'"%@`\n\r\\]/.test(str) ||
		/^\s|\s$/.test(str);

	if (!needsQuotes) {
		return str;
	}
	const escaped = str
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r");
	return `"${escaped}"`;
}

function fallbackStringifyYaml(obj: Record<string, unknown>): string {
	const lines: string[] = [];
	for (const [key, value] of Object.entries(obj)) {
		if (value === undefined || value === null) {
			continue;
		}
		if (Array.isArray(value)) {
			if (value.length === 0) {
				continue;
			}
			lines.push(`${key}:`);
			for (const item of value) {
				lines.push(`  - ${formatYamlScalar(item)}`);
			}
		} else {
			lines.push(`${key}: ${formatYamlScalar(value)}`);
		}
	}
	return lines.join("\n");
}

/**
 * Builds the complete Markdown content (YAML frontmatter + `# Title` + body)
 * for a ParsedNote using `stringifyYaml`, preserving `date: YYYY-MM-DD` and
 * omitting undefined/empty keys.
 */
export function buildNoteContent(
	note: Omit<ParsedNote, "fullContent"> | ParsedNote,
	yamlSerializer?: YamlSerializer
): string {
	const frontmatter: Record<string, unknown> = {
		aliases: [note.cleanTitle],
	};

	if (note.tags.length > 0) {
		frontmatter.tags = note.tags;
	}

	frontmatter.date = note.date;
	frontmatter.source = "NotebookLM";

	if (note.sourceNotebook) {
		frontmatter.source_notebook = note.sourceNotebook;
	}
	if (note.sourceUrl) {
		frontmatter.source_url = note.sourceUrl;
	}
	if (note.sourceType) {
		frontmatter.source_type = note.sourceType;
	}
	if (note.importBatch) {
		frontmatter.import_batch = note.importBatch;
	}
	if (note.mocLink) {
		frontmatter.moc = note.mocLink;
	}
	if (note.parentTitle && note.parentTitle !== note.sourceNotebook) {
		frontmatter.parent = note.parentTitle;
	}
	if (note.noteType) {
		frontmatter.note_type = note.noteType;
	}
	if (note.timelineDate) {
		frontmatter.timeline_date = note.timelineDate;
	}
	if (note.question) {
		frontmatter.question = note.question;
	}
	if (note.prevNote) {
		frontmatter.prev = note.prevNote;
	}
	if (note.nextNote) {
		frontmatter.next = note.nextNote;
	}

	frontmatter.status = "inbox";

	if (note.sources.length > 0) {
		frontmatter.sources = note.sources;
	}
	if (note.nlmHash) {
		frontmatter.nlm_hash = note.nlmHash;
	}

	const serializer =
		yamlSerializer ?? registeredYamlSerializer ?? fallbackStringifyYaml;
	const yamlBlock = serializer(frontmatter).trimEnd();

	const bodySection = note.noteBody ? `\n\n${note.noteBody}` : "";
	return `---\n${yamlBlock}\n---\n# ${note.cleanTitle}${bodySection}\n`;
}

/**
 * Parses `[meta: type=concept | parent=Overview | sources=1,2]` inline metadata.
 */
function parseInlineMetaLine(line: string): ChunkMeta | null {
	const match = line.match(INLINE_META_RE);
	if (!match) {
		return null;
	}
	const meta: ChunkMeta = {};
	const pairs = match[1].split("|");
	for (const pair of pairs) {
		const eqIdx = pair.indexOf("=");
		const colonIdx = pair.indexOf(":");
		const sepIdx =
			eqIdx !== -1 && (colonIdx === -1 || eqIdx < colonIdx)
				? eqIdx
				: colonIdx;
		if (sepIdx === -1) {
			continue;
		}
		const key = pair.slice(0, sepIdx).trim().toLowerCase();
		const val = pair.slice(sepIdx + 1).trim();
		if (!val) {
			continue;
		}
		if (key === "type") {
			meta.type = val;
		} else if (key === "parent") {
			meta.parent = val;
		} else if (key === "sources") {
			const nums = val
				.split(",")
				.map((s) => Number(s.trim()))
				.filter((n) => Number.isInteger(n) && n > 0);
			if (nums.length > 0) {
				meta.sources = nums;
			}
		}
	}
	return meta;
}

/**
 * Promotes ATX headings inside a chunk by `promoteBy` levels (outside code fences).
 */
function promoteChunkHeadings(lines: string[], promoteBy: number): string[] {
	if (promoteBy <= 0) {
		return lines;
	}
	const scanned = scanMarkdownLines(lines.join("\n"));
	return scanned.map((sl) => {
		if (sl.headingLevel > 0) {
			const newLevel = Math.max(1, sl.headingLevel - promoteBy);
			return `${"#".repeat(newLevel)} ${sl.headingText}`;
		}
		return sl.raw;
	});
}

function splitBySentinels(scanned: ScannedLine[]): RawChunk[] | null {
	const markerIndices: Array<{ index: number; meta?: ChunkMeta }> = [];

	for (const sl of scanned) {
		if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) {
			continue;
		}
		if (PRIMARY_SENTINEL_RE.test(sl.raw)) {
			markerIndices.push({ index: sl.index });
			continue;
		}
		const htmlStart = sl.raw.match(HTML_START_SENTINEL_RE);
		if (htmlStart) {
			let meta: ChunkMeta | undefined;
			if (htmlStart[1]) {
				try {
					const parsed = JSON.parse(htmlStart[1]) as Record<string, unknown>;
					meta = {};
					if (typeof parsed.type === "string") meta.type = parsed.type;
					if (typeof parsed.parent === "string") meta.parent = parsed.parent;
					if (Array.isArray(parsed.sources)) {
						meta.sources = parsed.sources
							.map((x) => Number(x))
							.filter((n) => Number.isInteger(n) && n > 0);
					}
				} catch {
					// Ignore malformed JSON inside optional HTML comment
				}
			}
			markerIndices.push({ index: sl.index, meta });
		}
	}

	if (markerIndices.length === 0) {
		return null;
	}

	const chunks: RawChunk[] = [];

	// Optional preamble chunk before first sentinel (if non-empty content exists)
	const preLines = scanned
		.slice(0, markerIndices[0].index)
		.map((s) => s.raw)
		.filter((l) => !END_SENTINEL_RE.test(l) && !HTML_END_SENTINEL_RE.test(l));
	if (preLines.some((l) => l.trim().length > 0)) {
		chunks.push({ lines: preLines });
	}

	for (let m = 0; m < markerIndices.length; m++) {
		const start = markerIndices[m].index + 1;
		const end =
			m + 1 < markerIndices.length
				? markerIndices[m + 1].index
				: scanned.length;
		const chunkLines: string[] = [];
		for (let i = start; i < end; i++) {
			const raw = scanned[i].raw;
			if (END_SENTINEL_RE.test(raw) || HTML_END_SENTINEL_RE.test(raw)) {
				continue;
			}
			chunkLines.push(raw);
		}
		if (chunkLines.some((l) => l.trim().length > 0)) {
			chunks.push({ lines: chunkLines, meta: markerIndices[m].meta });
		}
	}

	return chunks.length > 0 ? chunks : null;
}

function splitByHeadings(
	scanned: ScannedLine[]
): { chunks: RawChunk[]; parentTitle?: string; preamble?: string } {
	const counts = [0, 0, 0, 0, 0, 0, 0];
	for (const sl of scanned) {
		if (sl.headingLevel >= 1 && sl.headingLevel <= 6) {
			counts[sl.headingLevel]++;
		}
	}

	let splitLevel = 0;
	let parentHeadingLine: ScannedLine | null = null;

	if (counts[1] >= 2) {
		splitLevel = 1;
	} else if (counts[1] === 1 && counts[2] >= 2) {
		splitLevel = 2;
		parentHeadingLine = scanned.find((s) => s.headingLevel === 1) ?? null;
	} else if (counts[1] === 0 && counts[2] >= 2) {
		splitLevel = 2;
	} else if (counts[1] === 0 && counts[2] <= 1 && counts[3] >= 2) {
		splitLevel = 3;
		if (counts[2] === 1) {
			parentHeadingLine = scanned.find((s) => s.headingLevel === 2) ?? null;
		}
	}

	if (splitLevel === 0) {
		return {
			chunks: [{ lines: scanned.map((s) => s.raw) }],
		};
	}

	const splitIndices: number[] = [];
	for (const sl of scanned) {
		if (sl.headingLevel === splitLevel) {
			splitIndices.push(sl.index);
		}
	}

	let parentTitle: string | undefined;
	let preamble: string | undefined;

	if (parentHeadingLine) {
		parentTitle = cleanNoteTitle(parentHeadingLine.headingText);
		const preStart = parentHeadingLine.index + 1;
		const preEnd = splitIndices[0];
		if (preEnd > preStart) {
			const preText = scanned
				.slice(preStart, preEnd)
				.map((s) => s.raw)
				.join("\n")
				.trim();
			if (preText) {
				preamble = preText;
			}
		}
	} else if (splitIndices[0] > 0) {
		// Check if there is non-frontmatter preamble before the first heading
		const preLines = scanned
			.slice(0, splitIndices[0])
			.filter((s) => !s.inFrontmatter)
			.map((s) => s.raw)
			.join("\n")
			.trim();
		if (preLines) {
			preamble = preLines;
		}
	}

	const promoteBy = splitLevel - 1;
	const chunks: RawChunk[] = [];

	for (let i = 0; i < splitIndices.length; i++) {
		const start = splitIndices[i];
		const end =
			i + 1 < splitIndices.length ? splitIndices[i + 1] : scanned.length;
		const rawSlice = scanned.slice(start, end).map((s) => s.raw);
		const promoted = promoteChunkHeadings(rawSlice, promoteBy);
		chunks.push({ lines: promoted });
	}

	return { chunks, parentTitle, preamble };
}

function looksLikeNoteStart(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed) return false;
	if (/^#{1,6}\s+/.test(trimmed)) return true;
	if (/^\*\*[^*]+\*\*/.test(trimmed)) return true;
	if (trimmed === "---") return true;
	if (INLINE_META_RE.test(trimmed)) return true;
	return false;
}

function splitByDelimiter(
	scanned: ScannedLine[],
	delimiter: string,
	requireHeadingAfter: boolean
): RawChunk[] {
	const cleanDelim = delimiter.trim() || "---";
	const splitPoints: number[] = [];

	for (let i = 0; i < scanned.length; i++) {
		const sl = scanned[i];
		if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) {
			continue;
		}
		if (sl.trimmed !== cleanDelim) {
			continue;
		}

		// Ignore leading/trailing stray delimiters
		const hasContentBefore = scanned
			.slice(0, i)
			.some((s) => !s.inFrontmatter && s.trimmed.length > 0 && s.trimmed !== cleanDelim);
		const nextNonEmpty = scanned
			.slice(i + 1)
			.find((s) => s.trimmed.length > 0 && s.trimmed !== cleanDelim);

		if (!hasContentBefore || !nextNonEmpty) {
			continue;
		}

		if (cleanDelim === "---" && requireHeadingAfter) {
			if (!looksLikeNoteStart(nextNonEmpty.raw)) {
				continue;
			}
		}

		splitPoints.push(i);
	}

	if (splitPoints.length === 0) {
		return [{ lines: scanned.map((s) => s.raw) }];
	}

	const chunks: RawChunk[] = [];
	let start = 0;
	for (const pt of splitPoints) {
		const slice = scanned.slice(start, pt).map((s) => s.raw);
		if (slice.some((l) => l.trim().length > 0 && l.trim() !== cleanDelim)) {
			chunks.push({ lines: slice });
		}
		start = pt + 1;
	}
	const tail = scanned.slice(start).map((s) => s.raw);
	if (tail.some((l) => l.trim().length > 0 && l.trim() !== cleanDelim)) {
		chunks.push({ lines: tail });
	}

	return chunks;
}

/**
 * Strips leading YAML frontmatter from a single note chunk if present,
 * preventing duplicate YAML blocks in output notes.
 */
function stripChunkFrontmatter(lines: string[]): string[] {
	let firstNonEmpty = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim().length > 0) {
			firstNonEmpty = i;
			break;
		}
	}
	if (firstNonEmpty === -1) {
		return lines;
	}
	const fmEnd = findValidFrontmatterEnd(lines, firstNonEmpty);
	if (fmEnd !== -1) {
		return lines.slice(fmEnd + 1);
	}
	return lines;
}

function parseBaseDefaultTags(defaultTagsStr: string): string[] {
	const tags = defaultTagsStr
		.split(",")
		.map((t) => normalizeTag(t))
		.filter((t) => t.length > 0);
	return Array.from(new Set(tags));
}

function finalizeNoteFromChunk(
	chunk: RawChunk,
	orderIndex: number,
	context: {
		date: string;
		batchId: string;
		sourceNotebook?: string;
		sourceUrl?: string;
		sourceType: ArtifactType;
		parentTitle?: string;
		mocLink?: string;
		baseTags: string[];
		autoExtractWikiLinks: boolean;
		wikiLinkTagPrefix: string;
		citationMode: CitationMode;
		citations?: CitationMeta[];
		delimiter: string;
	}
): ParsedNote | null {
	let lines = stripChunkFrontmatter(chunk.lines);

	// Remove stray leading/trailing delimiter lines
	while (
		lines.length > 0 &&
		(lines[0].trim() === "" || lines[0].trim() === context.delimiter)
	) {
		lines.shift();
	}
	while (
		lines.length > 0 &&
		(lines[lines.length - 1].trim() === "" ||
			lines[lines.length - 1].trim() === context.delimiter)
	) {
		lines.pop();
	}

	if (lines.length === 0) {
		return null;
	}

	const meta: ChunkMeta = { ...(chunk.meta ?? {}) };

	// Check if first line is `[meta: ...]`
	const topMeta = parseInlineMetaLine(lines[0]);
	if (topMeta) {
		Object.assign(meta, topMeta);
		lines = lines.slice(1);
		while (lines.length > 0 && lines[0].trim() === "") {
			lines.shift();
		}
	}

	if (lines.length === 0) {
		return null;
	}

	const rawTitleLine = lines[0];
	let remainingLines = lines.slice(1);

	// Check if `[meta: ...]` was placed right after the `# Title` line
	while (remainingLines.length > 0 && remainingLines[0].trim() === "") {
		remainingLines.shift();
	}
	if (remainingLines.length > 0) {
		const belowTitleMeta = parseInlineMetaLine(remainingLines[0]);
		if (belowTitleMeta) {
			Object.assign(meta, belowTitleMeta);
			remainingLines = remainingLines.slice(1);
		}
	}

	const rawBody = remainingLines.join("\n").replace(/^\n+|\n+$/g, "");
	const cleanTitle = cleanNoteTitle(rawTitleLine, rawBody);
	const safeFileName = sanitizeFileName(cleanTitle);

	// Process inline citations
	const citationResult = processCitations(
		rawBody,
		context.citationMode,
		context.citations
	);

	// Merge any explicit `[meta: sources=1,2]` indices into citedIndices/sources
	const citedSet = new Set<number>(citationResult.citedIndices);
	const sourceSet = new Set<string>(citationResult.sources);
	if (meta.sources && meta.sources.length > 0) {
		const citationMap = new Map<number, CitationMeta>();
		for (const c of context.citations ?? []) {
			citationMap.set(c.index, c);
		}
		for (const idx of meta.sources) {
			citedSet.add(idx);
			const found = citationMap.get(idx);
			if (found?.sourceTitle) {
				sourceSet.add(found.sourceTitle.trim());
			}
		}
	}

	const noteBody = citationResult.body;
	const nlmHash = computeNlmHash(noteBody);

	// Build deduplicated tags
	const tagSet = new Set<string>(context.baseTags);
	if (context.autoExtractWikiLinks) {
		const extracted = extractWikiLinkTags(noteBody, context.wikiLinkTagPrefix);
		for (const t of extracted) {
			tagSet.add(t);
		}
	}
	if (meta.type) {
		const typeTag = normalizeTag(meta.type, context.wikiLinkTagPrefix);
		if (typeTag) {
			tagSet.add(typeTag);
		}
	}
	if (meta.extraTags) {
		for (const rawExtra of meta.extraTags) {
			const normalizedExtra = normalizeTag(rawExtra);
			if (normalizedExtra) {
				tagSet.add(normalizedExtra);
			}
		}
	}

	const partialNote: Omit<ParsedNote, "fullContent"> = {
		id: `${context.batchId}-${orderIndex + 1}`,
		cleanTitle,
		safeFileName,
		noteBody,
		tags: Array.from(tagSet),
		date: context.date,
		sourceNotebook: context.sourceNotebook,
		sourceUrl: context.sourceUrl,
		sourceType: context.sourceType,
		importBatch: context.batchId,
		mocLink: context.mocLink,
		parentTitle: meta.parent ?? context.parentTitle,
		noteType: meta.type,
		timelineDate: meta.timelineDate,
		question: meta.question,
		citedIndices: Array.from(citedSet).sort((a, b) => a - b),
		sources: Array.from(sourceSet),
		nlmHash,
		orderIndex,
	};

	const fullContent = buildNoteContent(partialNote);
	return { ...partialNote, fullContent };
}

/**
 * Deduplicates `safeFileName` values case-insensitively (`tr-TR`) within the same batch.
 */
function deduplicateBatchFileNames(notes: ParsedNote[]): void {
	const seenCounts = new Map<string, number>();

	for (const note of notes) {
		const baseKey = note.safeFileName.toLocaleLowerCase("tr-TR");
		const existingCount = seenCounts.get(baseKey);
		if (existingCount === undefined) {
			seenCounts.set(baseKey, 1);
		} else {
			let suffix = existingCount + 1;
			let candidate = `${note.safeFileName} (${suffix})`;
			while (seenCounts.has(candidate.toLocaleLowerCase("tr-TR"))) {
				suffix++;
				candidate = `${note.safeFileName} (${suffix})`;
			}
			seenCounts.set(baseKey, suffix);
			seenCounts.set(candidate.toLocaleLowerCase("tr-TR"), 1);
			note.safeFileName = candidate;
		}
	}
}

const STUDY_QUIZ_TERMS = [
	"short-answer quiz",
	"short answer quiz",
	"short-answer questions",
	"short answer questions",
	"practice questions",
	"kısa sınav",
	"sınav soruları",
	"kısa yanıtlı sorular",
	"kısa cevaplı sorular",
	"çalışma soruları",
	"alıştırma soruları",
	"quiz",
	"sınav",
];

const STUDY_ANSWER_TERMS = [
	"answer key",
	"cevap anahtarı",
	"yanıt anahtarı",
	"soru cevapları",
	"answers",
	"cevaplar",
	"yanıtlar",
	"solutions",
	"çözümler",
];

const STUDY_GLOSSARY_TERMS = [
	"glossary of key terms",
	"terimler sözlüğü",
	"temel kavramlar",
	"anahtar terimler",
	"key terms",
	"vocabulary",
	"glossary",
	"sözlük",
];

const STUDY_ESSAY_TERMS = [
	"essay format questions",
	"essay questions",
	"open-ended questions",
	"open ended questions",
	"discussion questions",
	"açık uçlu sorular",
	"kompozisyon soruları",
	"tartışma soruları",
];

const BRIEFING_HEADER_TERMS = [
	"briefing doc",
	"briefing document",
	"executive summary",
	"yönetici özeti",
	"özet rapor",
	"brifing belgesi",
	"brifing dokümanı",
	"brifing",
];

const BRIEFING_WRAPPER_TERMS = [
	"main themes",
	"key themes",
	"core themes",
	"key topics",
	"ana temalar",
	"temel temalar",
	"ana başlıklar",
	"temel konular",
];

const FAQ_HEADER_TERMS = [
	"frequently asked questions",
	"sıkça sorulan sorular",
	"sık sorulan sorular",
	"faq",
	"sss",
];

const TIMELINE_HEADER_TERMS = [
	"timeline",
	"chronology",
	"zaman çizelgesi",
	"kronoloji",
	"tarihçe",
];

const TIMELINE_DATE_RE =
	/^(?:((?:M\.?\s*Ö\.?|M\.?\s*S\.?|BC|BCE|AD|CE)\s*\d{1,4}|\d{1,4}\s*(?:M\.?\s*Ö\.?|M\.?\s*S\.?|BC|BCE|AD|CE)|\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|Ocak|Şubat|Mart|Nisan|Mayıs|Haziran|Temmuz|Ağustos|Eylül|Ekim|Kasım|Aralık)\s+\d{3,4}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|Ocak|Şubat|Mart|Nisan|Mayıs|Haziran|Temmuz|Ağustos|Eylül|Ekim|Kasım|Aralık)\s+(?:\d{1,2},?\s+)?\d{3,4}|\d{3,4}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|Ocak|Şubat|Mart|Nisan|Mayıs|Haziran|Temmuz|Ağustos|Eylül|Ekim|Kasım|Aralık)|\d{3,4}(?:s|'ler|'lar)?(?:\s*[-–—]\s*(?:\d{3,4}|present|günümüz))?))(?:(?:\s*[:–—-]\s*|\s+)(.*)|$)/i;

const CHAT_USER_TURN_RE =
	/^\s*(?:#{1,4}\s+)?(?:\*{1,2})?(User|Me|Prompt|You|Question|Kullanıcı|Soru|Ben)(?:\*{1,2})?\s*:\s*(.*)$/i;

const CHAT_ASSISTANT_TURN_RE =
	/^\s*(?:#{1,4}\s+)?(?:\*{1,2})?(NotebookLM|Assistant|AI|Model|Answer|Response|Asistan|Cevap|Yanıt)(?:\*{1,2})?\s*:\s*(.*)$/i;

const FAQ_Q_LABEL_RE =
	/^\s*(?:#{1,4}\s+)?(?:\*{1,2})?(?:(?:Q|S)\s*\d*|Soru\s*\d*|Question\s*\d*)(?:\*{1,2})?\s*[:.)]\s*(?:\*{1,2})?\s*(.+?)(?:\*{1,2})?\s*$/i;

const FAQ_A_LABEL_RE =
	/^\s*(?:\*{1,2})?(?:(?:A|C)\s*\d*|Cevap\s*\d*|Yanıt\s*\d*|Answer\s*\d*)(?:\*{1,2})?\s*[:.)]\s*(?:\*{1,2})?\s*(.*)$/i;

function lowerTr(text: string): string {
	return text.normalize("NFC").toLocaleLowerCase("tr-TR").trim();
}

function matchesAnyTerm(headingText: string, terms: string[]): boolean {
	const norm = lowerTr(cleanNoteTitle(headingText));
	return terms.some((term) => norm === term || norm.includes(term));
}

function getStandaloneSectionHeading(sl: ScannedLine): { level: number; text: string } | null {
	if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) {
		return null;
	}
	if (sl.headingLevel >= 1 && sl.headingLevel <= 4) {
		return { level: sl.headingLevel, text: sl.headingText };
	}
	// Recognize standalone bold section headers like `**Kısa Sınav**` or `**Answer Key:**`
	const boldMatch = sl.trimmed.match(/^\*\*([^*\n]{2,80})\*\*:?$/);
	if (boldMatch) {
		return { level: 2, text: boldMatch[1].replace(/:$/, "").trim() };
	}
	return null;
}

function formatCalloutLines(answer: string): string {
	const lines = answer.trim().split("\n");
	return lines.map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");
}

function formatSingleQaPair(
	question: string,
	answer: string,
	format: StudyOutputFormat,
	itemNumber?: number
): string {
	const cleanQ = question.trim();
	const cleanA = answer.trim() || "(Cevap bulunamadı / Answer pending)";

	if (format === "srs") {
		if (cleanA.includes("\n")) {
			return `${cleanQ}\n?\n${cleanA}`;
		}
		return `${cleanQ} :: ${cleanA}`;
	}

	if (format === "plain") {
		const prefix = itemNumber !== undefined ? `### ${itemNumber}. ${cleanQ}\n\n` : "";
		return `${prefix}${cleanA}`;
	}

	// Default: "callouts"
	const label = itemNumber !== undefined ? `${itemNumber}. ${cleanQ}` : cleanQ;
	return `> [!question]- ${label}\n${formatCalloutLines(cleanA)}`;
}

type StudySectionKind = "quiz" | "answer_key" | "glossary" | "essay" | "other";

function classifyStudySection(title: string): StudySectionKind {
	if (matchesAnyTerm(title, STUDY_ANSWER_TERMS)) return "answer_key";
	if (matchesAnyTerm(title, STUDY_QUIZ_TERMS)) return "quiz";
	if (matchesAnyTerm(title, STUDY_GLOSSARY_TERMS)) return "glossary";
	if (matchesAnyTerm(title, STUDY_ESSAY_TERMS)) return "essay";
	return "other";
}

function parseNumberedItems(lines: string[]): Array<{ num: number; text: string }> {
	const items: Array<{ num: number; text: string }> = [];
	const itemStartRe =
		/^\s*(?:[-*+]\s+)?(?:\*{1,2})?(?:(?:Q|S|A|C|Soru|Cevap|Yanıt)\s*)?(\d+)[.):-]\s*(?:\*{1,2})?\s*(.+)$/i;

	let current: { num: number; lines: string[] } | null = null;

	for (const line of lines) {
		const m = line.match(itemStartRe);
		if (m) {
			if (current) {
				items.push({
					num: current.num,
					text: current.lines.join("\n").trim(),
				});
			}
			const cleanedFirst = m[2].replace(/^\*{1,2}|\*{1,2}$/g, "").trim();
			current = { num: Number(m[1]), lines: [cleanedFirst] };
		} else if (current) {
			if (line.trim().length > 0 || current.lines.length > 0) {
				current.lines.push(line.trim());
			}
		}
	}

	if (current) {
		items.push({
			num: current.num,
			text: current.lines.join("\n").trim(),
		});
	}

	return items;
}

function parseGlossaryEntries(
	lines: string[]
): Array<{ term: string; definition: string }> {
	const entries: Array<{ term: string; definition: string }> = [];
	const bulletBoldRe =
		/^\s*[-*+]\s+\*\*([^*\n]+?)(?::)?\*\*\s*(?:[:–—-]\s*)?(.+)$/;
	const plainBoldRe =
		/^\s*\*\*([^*\n]+?)(?::)?\*\*\s*(?:[:–—-]\s*)?(.+)$/;
	const subHeadingRe = /^\s*#{3,5}\s+(.+)$/;

	let current: { term: string; lines: string[] } | null = null;

	for (const line of lines) {
		const bm = line.match(bulletBoldRe);
		const pm = !bm ? line.match(plainBoldRe) : null;
		const hm = !bm && !pm ? line.match(subHeadingRe) : null;

		if (bm) {
			if (current) {
				entries.push({
					term: current.term,
					definition: current.lines.join("\n").trim(),
				});
			}
			current = {
				term: bm[1].replace(/:$/, "").trim(),
				lines: [bm[2].trim()],
			};
		} else if (pm) {
			if (current) {
				entries.push({
					term: current.term,
					definition: current.lines.join("\n").trim(),
				});
			}
			current = {
				term: pm[1].replace(/:$/, "").trim(),
				lines: [pm[2].trim()],
			};
		} else if (hm) {
			if (current) {
				entries.push({
					term: current.term,
					definition: current.lines.join("\n").trim(),
				});
			}
			current = {
				term: cleanNoteTitle(hm[1]),
				lines: [],
			};
		} else if (current && line.trim().length > 0) {
			current.lines.push(line.trim());
		}
	}

	if (current && current.lines.join("\n").trim().length > 0) {
		entries.push({
			term: current.term,
			definition: current.lines.join("\n").trim(),
		});
	}

	return entries;
}

function splitStudyGuide(
	scanned: ScannedLine[],
	studyOutputFormat: StudyOutputFormat
): PresetSplitOutput | null {
	let parentTitle: string | undefined;
	let startIdx = 0;

	const firstH1 = scanned.find((s) => s.headingLevel === 1);
	if (firstH1) {
		parentTitle = cleanNoteTitle(firstH1.headingText);
		startIdx = firstH1.index + 1;
	}

	interface StudySection {
		kind: StudySectionKind;
		title: string;
		startIndex: number;
		lines: string[];
	}

	const sections: StudySection[] = [];
	const preambleLines: string[] = [];

	for (let i = startIdx; i < scanned.length; i++) {
		const sl = scanned[i];
		if (sl.inFrontmatter) continue;

		const header = getStandaloneSectionHeading(sl);
		if (header && header.level <= 2) {
			const kind = classifyStudySection(header.text);
			// Treat all H2 headings or recognized bold study headers as section starts
			if (sl.headingLevel === 2 || kind !== "other") {
				sections.push({
					kind,
					title: cleanNoteTitle(header.text),
					startIndex: i,
					lines: [],
				});
				continue;
			}
		}

		if (sections.length === 0) {
			preambleLines.push(sl.raw);
		} else {
			sections[sections.length - 1].lines.push(sl.raw);
		}
	}

	if (sections.length === 0) {
		return null;
	}

	const quizSection = sections.find((s) => s.kind === "quiz");
	const answerSection = sections.find((s) => s.kind === "answer_key");
	const chunks: RawChunk[] = [];
	let answerConsumed = false;

	for (const sec of sections) {
		if (sec.kind === "answer_key" && answerConsumed) {
			continue;
		}

		if (sec.kind === "quiz") {
			const questions = parseNumberedItems(sec.lines);
			const answers = answerSection
				? parseNumberedItems(answerSection.lines)
				: [];
			const answerMap = new Map<number, string>();
			for (const a of answers) {
				answerMap.set(a.num, a.text);
			}

			if (questions.length > 0) {
				if (answerSection && answers.length > 0) {
					answerConsumed = true;
				}
				const formattedPairs = questions.map((q) =>
					formatSingleQaPair(
						q.text,
						answerMap.get(q.num) ?? "",
						studyOutputFormat,
						q.num
					)
				);
				let body = formattedPairs.join("\n\n");
				if (studyOutputFormat === "srs") {
					body = `${body}\n\n#flashcards`;
				}
				const quizTitle = parentTitle
					? `${parentTitle} - ${sec.title}`
					: sec.title;
				chunks.push({
					lines: [`# ${quizTitle}`, "", ...body.split("\n")],
					meta: {
						type: "quiz",
						parent: parentTitle,
						extraTags:
							studyOutputFormat === "srs" ? ["flashcards"] : undefined,
					},
				});
				continue;
			}
		}

		if (sec.kind === "glossary") {
			const entries = parseGlossaryEntries(sec.lines);
			if (entries.length >= 1) {
				for (const entry of entries) {
					chunks.push({
						lines: [`# ${entry.term}`, "", ...entry.definition.split("\n")],
						meta: {
							type: "glossary",
							parent: parentTitle ?? sec.title,
						},
					});
				}
				continue;
			}
		}

		const nonEmptyBody = sec.lines.join("\n").trim();
		if (nonEmptyBody.length > 0) {
			const promoted = promoteChunkHeadings(
				[`## ${sec.title}`, ...sec.lines],
				1
			);
			chunks.push({
				lines: promoted,
				meta: {
					type: sec.kind === "other" ? undefined : sec.kind,
					parent: parentTitle,
				},
			});
		}
	}

	if (chunks.length === 0) {
		return null;
	}

	const preamble = preambleLines.join("\n").trim() || undefined;
	return {
		chunks,
		parentTitle,
		preamble,
		detectedSourceType: "study_guide",
	};
}

function splitBriefingDoc(scanned: ScannedLine[]): PresetSplitOutput | null {
	const firstH1 = scanned.find((s) => s.headingLevel === 1);
	const parentTitle = firstH1 ? cleanNoteTitle(firstH1.headingText) : undefined;

	const h2Indices: number[] = [];
	for (const sl of scanned) {
		if (sl.headingLevel === 2) {
			h2Indices.push(sl.index);
		}
	}

	if (h2Indices.length === 0) {
		const fallback = splitByHeadings(scanned);
		return {
			chunks: fallback.chunks,
			parentTitle: fallback.parentTitle ?? parentTitle,
			preamble: fallback.preamble,
			detectedSourceType: "briefing",
		};
	}

	const preStart = firstH1 ? firstH1.index + 1 : 0;
	let preamble =
		scanned
			.slice(preStart, h2Indices[0])
			.filter((s) => !s.inFrontmatter)
			.map((s) => s.raw)
			.join("\n")
			.trim() || undefined;

	const chunks: RawChunk[] = [];

	for (let i = 0; i < h2Indices.length; i++) {
		const start = h2Indices[i];
		const end = i + 1 < h2Indices.length ? h2Indices[i + 1] : scanned.length;
		const sectionScanned = scanned.slice(start, end);
		const sectionHeading = cleanNoteTitle(sectionScanned[0].headingText);

		// Check for wrapper sections (e.g., `## Main Themes` / `## Ana Temalar`) containing `###` themes
		const h3RelIndices: number[] = [];
		for (let j = 1; j < sectionScanned.length; j++) {
			if (sectionScanned[j].headingLevel === 3) {
				h3RelIndices.push(j);
			}
		}

		const directProse =
			h3RelIndices.length > 0
				? sectionScanned
						.slice(1, h3RelIndices[0])
						.map((s) => s.raw)
						.join("\n")
						.trim()
				: "";

		const shouldUnwrapH3 =
			h3RelIndices.length >= 2 &&
			(directProse.length < 100 ||
				matchesAnyTerm(sectionHeading, BRIEFING_WRAPPER_TERMS));

		if (shouldUnwrapH3) {
			for (let k = 0; k < h3RelIndices.length; k++) {
				const subStart = h3RelIndices[k];
				const subEnd =
					k + 1 < h3RelIndices.length
						? h3RelIndices[k + 1]
						: sectionScanned.length;
				const subLines = sectionScanned.slice(subStart, subEnd).map((s) => s.raw);
				chunks.push({
					lines: promoteChunkHeadings(subLines, 2),
					meta: {
						type: "theme",
						parent: parentTitle ?? sectionHeading,
					},
				});
			}
		} else {
			const secBody = sectionScanned
				.slice(1)
				.map((s) => s.raw)
				.join("\n")
				.trim();

			// If Executive Summary / Yönetici Özeti and preamble is empty, also seed preamble for MOC
			if (
				!preamble &&
				secBody &&
				matchesAnyTerm(sectionHeading, [
					"executive summary",
					"overview",
					"yönetici özeti",
					"genel bakış",
				])
			) {
				preamble = secBody;
			}

			chunks.push({
				lines: promoteChunkHeadings(
					sectionScanned.map((s) => s.raw),
					1
				),
				meta: {
					parent: parentTitle,
				},
			});
		}
	}

	return {
		chunks,
		parentTitle,
		preamble,
		detectedSourceType: "briefing",
	};
}

function isQuestionLine(sl: ScannedLine): string | null {
	if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) {
		return null;
	}
	const qLabel = sl.raw.match(FAQ_Q_LABEL_RE);
	if (qLabel) {
		return cleanNoteTitle(qLabel[1]);
	}
	if (sl.headingLevel >= 2 && sl.headingLevel <= 4 && sl.headingText.trim().endsWith("?")) {
		return cleanNoteTitle(sl.headingText);
	}
	// Bold or numbered bold question ending with `?`
	const boldQ = sl.trimmed.match(
		/^(?:\d+[.)]\s*)?\*\*([^*\n]+?\?)\*\*\s*$/
	);
	if (boldQ) {
		return cleanNoteTitle(boldQ[1].replace(/^\d+[.)]\s*/, ""));
	}
	return null;
}

function splitFaq(
	scanned: ScannedLine[],
	studyOutputFormat: StudyOutputFormat
): PresetSplitOutput | null {
	const firstH1 = scanned.find((s) => s.headingLevel === 1);
	const parentTitle = firstH1 ? cleanNoteTitle(firstH1.headingText) : undefined;
	const startIdx = firstH1 ? firstH1.index + 1 : 0;

	const pairs: Array<{ question: string; answerLines: string[] }> = [];
	const preambleLines: string[] = [];

	for (let i = startIdx; i < scanned.length; i++) {
		const sl = scanned[i];
		if (sl.inFrontmatter) continue;

		const q = isQuestionLine(sl);
		if (q) {
			pairs.push({ question: q, answerLines: [] });
			continue;
		}

		if (pairs.length === 0) {
			// Skip standalone FAQ/SSS wrapper H2
			if (
				sl.headingLevel === 2 &&
				matchesAnyTerm(sl.headingText, FAQ_HEADER_TERMS)
			) {
				continue;
			}
			preambleLines.push(sl.raw);
		} else {
			const aLabel = !sl.inCodeFence ? sl.raw.match(FAQ_A_LABEL_RE) : null;
			if (aLabel) {
				if (aLabel[1].trim().length > 0) {
					pairs[pairs.length - 1].answerLines.push(aLabel[1].trim());
				}
			} else {
				pairs[pairs.length - 1].answerLines.push(sl.raw);
			}
		}
	}

	if (pairs.length < 2) {
		return null;
	}

	const chunks: RawChunk[] = pairs.map((p) => {
		const answerText = p.answerLines.join("\n").trim();
		let formattedBody = formatSingleQaPair(
			p.question,
			answerText,
			studyOutputFormat
		);
		if (studyOutputFormat === "srs") {
			formattedBody = `${formattedBody}\n\n#flashcards`;
		}
		return {
			lines: [`# ${p.question}`, "", ...formattedBody.split("\n")],
			meta: {
				type: "faq",
				parent: parentTitle,
				question: p.question,
				extraTags: studyOutputFormat === "srs" ? ["flashcards"] : undefined,
			},
		};
	});

	return {
		chunks,
		parentTitle,
		preamble: preambleLines.join("\n").trim() || undefined,
		detectedSourceType: "faq",
	};
}

function parseTimelineEntryStart(
	sl: ScannedLine
): { dateToken: string; titleRest: string; isBullet: boolean } | null {
	if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) {
		return null;
	}
	if (!sl.trimmed) {
		return null;
	}

	let candidate = "";
	let isBullet = false;

	if (sl.headingLevel >= 2 && sl.headingLevel <= 4) {
		candidate = sl.headingText;
	} else if (/^\s*[-*+]\s+/.test(sl.raw)) {
		isBullet = true;
		candidate = sl.raw.replace(/^\s*[-*+]\s+/, "").trim();
	} else if (/^\s*\*\*/.test(sl.raw)) {
		candidate = sl.trimmed;
	} else {
		return null;
	}

	// Unwrap leading bold around date or entire title, e.g. `**1995:** Event` or `**15 Mart 2023 - Olay**`
	const unwrapped = candidate
		.replace(/^\*\*([^*\n]+?)\*\*(\s*[:–—-]\s*|\s+|$)/, "$1$2")
		.trim();

	const m = unwrapped.match(TIMELINE_DATE_RE);
	if (!m) {
		return null;
	}

	const dateToken = m[1].trim();
	const rest = (m[2] ?? "").replace(/^\*\*|\*\*$/g, "").trim();
	return { dateToken, titleRest: rest, isBullet };
}

function splitTimeline(scanned: ScannedLine[]): PresetSplitOutput | null {
	const firstH1 = scanned.find((s) => s.headingLevel === 1);
	const parentTitle = firstH1 ? cleanNoteTitle(firstH1.headingText) : undefined;
	const startIdx = firstH1 ? firstH1.index + 1 : 0;

	interface TimelineItem {
		dateToken: string;
		title: string;
		bodyLines: string[];
	}

	const items: TimelineItem[] = [];
	const preambleLines: string[] = [];

	for (let i = startIdx; i < scanned.length; i++) {
		const sl = scanned[i];
		if (sl.inFrontmatter) continue;

		const parsed = parseTimelineEntryStart(sl);
		if (parsed) {
			let title: string;
			const bodyLines: string[] = [];

			if (parsed.titleRest) {
				// If bullet has long sentence description, split first short phrase or keep clean title
				const colonSplit = parsed.titleRest.match(/^([^.:!?]{3,70}):\s+(.+)$/);
				if (colonSplit) {
					title = `${parsed.dateToken} - ${cleanNoteTitle(colonSplit[1])}`;
					bodyLines.push(colonSplit[2].trim());
				} else if (parsed.isBullet && parsed.titleRest.length > 75) {
					const cut = parsed.titleRest.slice(0, 65);
					const sp = cut.lastIndexOf(" ");
					const shortTitle = (sp > 20 ? cut.slice(0, sp) : cut).trim();
					title = `${parsed.dateToken} - ${cleanNoteTitle(shortTitle)}`;
					bodyLines.push(parsed.titleRest);
				} else {
					title = `${parsed.dateToken} - ${cleanNoteTitle(parsed.titleRest)}`;
				}
			} else {
				title = parsed.dateToken;
			}

			items.push({
				dateToken: parsed.dateToken,
				title,
				bodyLines,
			});
			continue;
		}

		if (items.length === 0) {
			if (
				sl.headingLevel === 2 &&
				matchesAnyTerm(sl.headingText, TIMELINE_HEADER_TERMS)
			) {
				continue;
			}
			preambleLines.push(sl.raw);
		} else {
			items[items.length - 1].bodyLines.push(sl.raw);
		}
	}

	if (items.length < 2) {
		return null;
	}

	const chunks: RawChunk[] = items.map((item) => ({
		lines: [`# ${item.title}`, "", ...item.bodyLines],
		meta: {
			type: "timeline",
			parent: parentTitle,
			timelineDate: item.dateToken,
		},
	}));

	return {
		chunks,
		parentTitle,
		preamble: preambleLines.join("\n").trim() || undefined,
		detectedSourceType: "timeline",
		linkSequentialPrevNext: true,
	};
}

function splitChatQA(scanned: ScannedLine[]): PresetSplitOutput | null {
	const turns: Array<{ questionLines: string[]; answerLines: string[]; inAnswer: boolean }> =
		[];
	let parentTitle: string | undefined;

	for (const sl of scanned) {
		if (sl.inFrontmatter) continue;

		if (!sl.inCodeFence && !sl.inDisplayMath) {
			if (turns.length === 0 && sl.headingLevel === 1 && !CHAT_USER_TURN_RE.test(sl.raw)) {
				parentTitle = cleanNoteTitle(sl.headingText);
				continue;
			}

			const userMatch = sl.raw.match(CHAT_USER_TURN_RE);
			if (userMatch) {
				const qFirst = userMatch[2].trim();
				turns.push({
					questionLines: qFirst ? [qFirst] : [],
					answerLines: [],
					inAnswer: false,
				});
				continue;
			}

			const assistantMatch = sl.raw.match(CHAT_ASSISTANT_TURN_RE);
			if (assistantMatch && turns.length > 0) {
				const current = turns[turns.length - 1];
				current.inAnswer = true;
				if (assistantMatch[2].trim()) {
					current.answerLines.push(assistantMatch[2].trim());
				}
				continue;
			}
		}

		if (turns.length > 0) {
			const current = turns[turns.length - 1];
			if (!current.inAnswer) {
				// Blank line after a non-empty user prompt transitions implicitly to response
				if (sl.trimmed === "" && current.questionLines.length > 0) {
					current.inAnswer = true;
				} else if (sl.trimmed.length > 0) {
					current.questionLines.push(sl.raw.trim());
				}
			} else {
				current.answerLines.push(sl.raw);
			}
		}
	}

	const validTurns = turns.filter(
		(t) =>
			t.questionLines.join(" ").trim().length > 0 &&
			t.answerLines.join("\n").trim().length > 0
	);

	if (validTurns.length === 0) {
		return null;
	}

	const chunks: RawChunk[] = validTurns.map((turn) => {
		const fullQuestion = turn.questionLines.join(" ").replace(/\s+/g, " ").trim();
		let title = cleanNoteTitle(fullQuestion);
		if (title.length > 80) {
			const cut = title.slice(0, 80);
			const sp = cut.lastIndexOf(" ");
			title = (sp > 25 ? cut.slice(0, sp) : cut).trim();
		}
		return {
			lines: [`# ${title}`, "", ...turn.answerLines],
			meta: {
				type: "chat",
				parent: parentTitle,
				question: fullQuestion,
			},
		};
	});

	return {
		chunks,
		parentTitle,
		detectedSourceType: "chat",
	};
}

/**
 * High-confidence bilingual EN+TR structural preset auto-detector used in `auto` mode.
 * Intentionally conservative so generic `# H1` + `## H2` notes still resolve to `heading`.
 */
function detectFormatPreset(
	scanned: ScannedLine[],
	hintType: ArtifactType,
	studyOutputFormat: StudyOutputFormat
): { mode: Exclude<SplitMode, "auto">; output: PresetSplitOutput } | null {
	// 1. Study Guide: explicit hint OR >= 2 distinct study guide sections (e.g., Quiz + Answer Key / Glossary)
	const sectionKinds = new Set<StudySectionKind>();
	for (const sl of scanned) {
		const hdr = getStandaloneSectionHeading(sl);
		if (hdr && hdr.level <= 2) {
			const kind = classifyStudySection(hdr.text);
			if (kind !== "other") {
				sectionKinds.add(kind);
			}
		}
	}
	if (hintType === "study_guide" || sectionKinds.size >= 2) {
		const res = splitStudyGuide(scanned, studyOutputFormat);
		if (res && res.chunks.length >= 1) {
			return { mode: "study_guide", output: res };
		}
	}

	// 2. Chat Q&A: explicit hint OR >= 2 explicit User:/Soru: turn markers
	let chatTurnCount = 0;
	for (const sl of scanned) {
		if (!sl.inCodeFence && !sl.inDisplayMath && !sl.inFrontmatter) {
			if (CHAT_USER_TURN_RE.test(sl.raw)) {
				chatTurnCount++;
			}
		}
	}
	if (
		(hintType === "chat" && chatTurnCount >= 1) ||
		chatTurnCount >= 2
	) {
		const res = splitChatQA(scanned);
		if (res && res.chunks.length >= 1) {
			return { mode: "chat", output: res };
		}
	}

	// 3. FAQ / SSS: explicit hint, FAQ/SSS heading, >= 2 explicit Q/A labels, or >= 3 question headings
	let hasFaqHeader = false;
	let explicitQLabelCount = 0;
	let questionLineCount = 0;
	for (const sl of scanned) {
		if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) continue;
		if (sl.headingLevel >= 1 && sl.headingLevel <= 2 && matchesAnyTerm(sl.headingText, FAQ_HEADER_TERMS)) {
			hasFaqHeader = true;
		}
		if (FAQ_Q_LABEL_RE.test(sl.raw)) {
			explicitQLabelCount++;
		}
		if (isQuestionLine(sl)) {
			questionLineCount++;
		}
	}
	if (
		hintType === "faq" ||
		(hasFaqHeader && questionLineCount >= 2) ||
		explicitQLabelCount >= 2 ||
		questionLineCount >= 3
	) {
		const res = splitFaq(scanned, studyOutputFormat);
		if (res && res.chunks.length >= 2) {
			return { mode: "faq", output: res };
		}
	}

	// 4. Timeline: explicit hint, Timeline/Zaman Çizelgesi header + >= 2 dated entries, or >= 3 dated entries
	let hasTimelineHeader = false;
	let datedEntryCount = 0;
	for (const sl of scanned) {
		if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) continue;
		if (sl.headingLevel >= 1 && sl.headingLevel <= 2 && matchesAnyTerm(sl.headingText, TIMELINE_HEADER_TERMS)) {
			hasTimelineHeader = true;
		}
		if (parseTimelineEntryStart(sl)) {
			datedEntryCount++;
		}
	}
	if (
		hintType === "timeline" ||
		(hasTimelineHeader && datedEntryCount >= 2) ||
		datedEntryCount >= 3
	) {
		const res = splitTimeline(scanned);
		if (res && res.chunks.length >= 2) {
			return { mode: "timeline", output: res };
		}
	}

	// 5. Briefing Doc: explicit hint OR explicit Briefing/Executive Summary header + >= 2 sections
	let hasBriefingHeader = false;
	for (const sl of scanned) {
		if (sl.inCodeFence || sl.inDisplayMath || sl.inFrontmatter) continue;
		if (sl.headingLevel >= 1 && sl.headingLevel <= 2 && matchesAnyTerm(sl.headingText, BRIEFING_HEADER_TERMS)) {
			hasBriefingHeader = true;
			break;
		}
	}
	if (hintType === "briefing" || hasBriefingHeader) {
		const res = splitBriefingDoc(scanned);
		if (res && res.chunks.length >= 2) {
			return { mode: "briefing", output: res };
		}
	}

	return null;
}

/**
 * Main entry point: parses an `IngestPayload` into a `SplitResult` with full
 * lexical safety, multi-mode splitting, Bilingual EN+TR Format Presets,
 * Turkish-safe normalization, citations, and `nlm_hash` generation.
 */
export function parseIngestPayload(
	payload: IngestPayload,
	settings: NotebookLMImporterSettings,
	overrides?: ParseOverrides
): SplitResult {
	const date = overrides?.date ?? getFormattedDate();
	const batchId = overrides?.batchId ?? generateBatchId();
	let sourceType: ArtifactType = payload.artifactType ?? "unknown";
	const sourceNotebook =
		(overrides?.notebookTitle ?? payload.notebookTitle)?.trim() || undefined;
	const sourceUrl = payload.sourceUrl?.trim() || undefined;
	const requestedMode: SplitMode =
		overrides?.splitMode ?? payload.splitMode ?? settings.splitMode ?? "auto";
	const citationMode: CitationMode =
		overrides?.citationMode ?? settings.citationMode ?? "footnotes";
	const studyOutputFormat: StudyOutputFormat =
		overrides?.studyOutputFormat ?? settings.studyOutputFormat ?? "callouts";

	const rawInput = payload.rawMarkdown ?? "";
	const normalizedText = preNormalizeText(rawInput, {
		normalizeLatex: settings.normalizeLatexDelimiters,
	});

	if (!normalizedText.trim()) {
		return {
			batchId,
			date,
			strategyUsed: "heading",
			confidence: "low",
			sourceNotebook,
			sourceUrl,
			sourceType,
			notes: [],
		};
	}

	const scanned = scanMarkdownLines(normalizedText);
	const delimiter = (settings.noteDelimiter || "---").trim() || "---";

	let chunks: RawChunk[] = [];
	let strategyUsed: Exclude<SplitMode, "auto"> = "heading";
	let confidence: SplitConfidence = "medium";
	let parentTitle: string | undefined;
	let preamble: string | undefined;
	let linkSequentialPrevNext = false;

	const resolvePreset = (
		mode: Exclude<SplitMode, "auto">,
		output: PresetSplitOutput | null,
		heuristicAuto = false
	): {
		chunks: RawChunk[];
		strategyUsed: Exclude<SplitMode, "auto">;
		confidence: SplitConfidence;
		parentTitle?: string;
		preamble?: string;
		sourceType: ArtifactType;
		linkSequentialPrevNext: boolean;
	} => {
		if (output && output.chunks.length > 0) {
			let conf: SplitConfidence = output.chunks.length >= 2 ? "high" : "medium";
			if (heuristicAuto && conf === "high" && payload.artifactType === undefined) {
				conf = "medium";
			}
			return {
				chunks: output.chunks,
				strategyUsed: mode,
				confidence: conf,
				parentTitle: output.parentTitle,
				preamble: output.preamble,
				sourceType:
					sourceType === "unknown" && output.detectedSourceType
						? output.detectedSourceType
						: sourceType,
				linkSequentialPrevNext: Boolean(output.linkSequentialPrevNext),
			};
		}
		return {
			chunks: [{ lines: scanned.map((s) => s.raw) }],
			strategyUsed: mode,
			confidence: "low",
			sourceType,
			linkSequentialPrevNext: false,
		};
	};

	if (requestedMode === "sentinel") {
		const sentinelChunks = splitBySentinels(scanned);
		if (sentinelChunks) {
			chunks = sentinelChunks;
			strategyUsed = "sentinel";
			confidence = "high";
		} else {
			chunks = [{ lines: scanned.map((s) => s.raw) }];
			strategyUsed = "sentinel";
			confidence = "low";
		}
	} else if (requestedMode === "heading") {
		const headingRes = splitByHeadings(scanned);
		chunks = headingRes.chunks;
		parentTitle = headingRes.parentTitle;
		preamble = headingRes.preamble;
		strategyUsed = "heading";
		confidence = chunks.length === 1 ? "high" : "medium";
	} else if (requestedMode === "delimiter") {
		chunks = splitByDelimiter(
			scanned,
			delimiter,
			settings.requireHeadingAfterDelimiter
		);
		strategyUsed = "delimiter";
		confidence = delimiter !== "---" || chunks.length === 1 ? "high" : "medium";
	} else if (
		requestedMode === "briefing" ||
		requestedMode === "study_guide" ||
		requestedMode === "faq" ||
		requestedMode === "timeline" ||
		requestedMode === "chat"
	) {
		const presetOut =
			requestedMode === "briefing"
				? splitBriefingDoc(scanned)
				: requestedMode === "study_guide"
				? splitStudyGuide(scanned, studyOutputFormat)
				: requestedMode === "faq"
				? splitFaq(scanned, studyOutputFormat)
				: requestedMode === "timeline"
				? splitTimeline(scanned)
				: splitChatQA(scanned);
		const resolved = resolvePreset(requestedMode, presetOut, false);
		chunks = resolved.chunks;
		strategyUsed = resolved.strategyUsed;
		confidence = resolved.confidence;
		parentTitle = resolved.parentTitle;
		preamble = resolved.preamble;
		sourceType = resolved.sourceType;
		linkSequentialPrevNext = resolved.linkSequentialPrevNext;
	} else {
		// Auto-detect priority:
		// 1. Sentinel (`===NOTE===` or `<!-- NLM_NOTE_START -->`)
		const sentinelChunks = splitBySentinels(scanned);
		if (sentinelChunks) {
			chunks = sentinelChunks;
			strategyUsed = "sentinel";
			confidence = "high";
		} else {
			const delimChunks = splitByDelimiter(
				scanned,
				delimiter,
				settings.requireHeadingAfterDelimiter
			);

			if (delimiter !== "---" && delimChunks.length >= 2) {
				chunks = delimChunks;
				strategyUsed = "delimiter";
				confidence = "high";
			} else {
				// 2. Bilingual EN+TR Format-Aware Presets (high-confidence structural match)
				const detectedPreset = detectFormatPreset(
					scanned,
					sourceType,
					studyOutputFormat
				);
				if (detectedPreset) {
					const resolved = resolvePreset(
						detectedPreset.mode,
						detectedPreset.output,
						true
					);
					chunks = resolved.chunks;
					strategyUsed = resolved.strategyUsed;
					confidence = resolved.confidence;
					parentTitle = resolved.parentTitle;
					preamble = resolved.preamble;
					sourceType = resolved.sourceType;
					linkSequentialPrevNext = resolved.linkSequentialPrevNext;
				} else {
					const headingRes = splitByHeadings(scanned);
					if (headingRes.chunks.length >= 2) {
						chunks = headingRes.chunks;
						parentTitle = headingRes.parentTitle;
						preamble = headingRes.preamble;
						strategyUsed = "heading";
						confidence = "medium";
					} else if (delimChunks.length >= 2) {
						chunks = delimChunks;
						strategyUsed = "delimiter";
						confidence = "medium";
					} else {
						chunks = [{ lines: scanned.map((s) => s.raw) }];
						strategyUsed = "heading";
						confidence = "high";
					}
				}
			}
		}
	}

	const baseTags = parseBaseDefaultTags(settings.defaultTags);
	const notes: ParsedNote[] = [];

	for (const chunk of chunks) {
		const parsed = finalizeNoteFromChunk(chunk, notes.length, {
			date,
			batchId,
			sourceNotebook,
			sourceUrl,
			sourceType,
			parentTitle,
			mocLink: overrides?.mocLink,
			baseTags,
			autoExtractWikiLinks: settings.autoExtractWikiLinks,
			wikiLinkTagPrefix: settings.wikiLinkTagPrefix,
			citationMode,
			citations: payload.citations,
			delimiter,
		});
		if (parsed) {
			notes.push(parsed);
		}
	}

	// Lower confidence if any note in a heuristic multi-note split has tiny body
	if (
		strategyUsed !== "sentinel" &&
		strategyUsed !== "study_guide" &&
		strategyUsed !== "timeline" &&
		notes.length > 1 &&
		settings.minNoteBodyLength > 0 &&
		notes.some((n) => n.noteBody.trim().length < settings.minNoteBodyLength)
	) {
		confidence = "low";
	}

	deduplicateBatchFileNames(notes);

	// Link sequential prev/next notes for Timeline after final deduplicated filenames are settled
	if (linkSequentialPrevNext && notes.length >= 2) {
		for (let i = 0; i < notes.length; i++) {
			if (i > 0) {
				notes[i].prevNote = `[[${notes[i - 1].safeFileName}]]`;
			}
			if (i < notes.length - 1) {
				notes[i].nextNote = `[[${notes[i + 1].safeFileName}]]`;
			}
			notes[i].fullContent = buildNoteContent(notes[i]);
		}
	}

	return {
		batchId,
		date,
		strategyUsed,
		confidence,
		parentTitle,
		sourceNotebook,
		sourceUrl,
		sourceType,
		preamble,
		notes,
	};
}

/**
 * Updates a `ParsedNote`'s body (e.g. after VaultLinker enrichment), recomputing
 * `nlmHash` and `fullContent` so SmartUpdate idempotency stays consistent.
 */
export function updateParsedNoteBody(
	note: ParsedNote,
	newBody: string
): ParsedNote {
	const updated: Omit<ParsedNote, "fullContent"> = {
		...note,
		noteBody: newBody,
		nlmHash: computeNlmHash(newBody),
	};
	return {
		...updated,
		fullContent: buildNoteContent(updated),
	};
}

/**
 * Rebuilds a `ParsedNote` after user inline title/filename edits or MOC link assignment.
 */
export function rebuildNoteWithEdits(
	note: ParsedNote,
	editedTitle: string,
	editedFileName: string,
	mocLink?: string
): ParsedNote {
	const cleanTitle = editedTitle.trim() || note.cleanTitle;
	const safeFileName = sanitizeFileName(editedFileName || cleanTitle);
	const updated: Omit<ParsedNote, "fullContent"> = {
		...note,
		cleanTitle,
		safeFileName,
		mocLink: mocLink !== undefined ? mocLink : note.mocLink,
	};
	return {
		...updated,
		fullContent: buildNoteContent(updated),
	};
}

/**
 * Merges two adjacent `ParsedNote` items (for Preview Modal "Merge with Prev").
 */
export function mergeParsedNotes(
	first: ParsedNote,
	second: ParsedNote
): ParsedNote {
	const mergedBody = [
		first.noteBody,
		`## ${second.cleanTitle}`,
		second.noteBody,
	]
		.filter((part) => part.trim().length > 0)
		.join("\n\n");

	const tags = Array.from(new Set([...first.tags, ...second.tags]));
	const citedIndices = Array.from(
		new Set([...first.citedIndices, ...second.citedIndices])
	).sort((a, b) => a - b);
	const sources = Array.from(new Set([...first.sources, ...second.sources]));
	const nlmHash = computeNlmHash(mergedBody);

	const merged: Omit<ParsedNote, "fullContent"> = {
		...first,
		noteBody: mergedBody,
		tags,
		citedIndices,
		sources,
		nlmHash,
	};

	return {
		...merged,
		fullContent: buildNoteContent(merged),
	};
}

let splitIdCounter = 0;

/**
 * Splits a `ParsedNote` into two notes at a 0-based line index of `note.noteBody`
 * (for Preview Modal "Split Here").
 */
export function splitParsedNoteAtLine(
	note: ParsedNote,
	bodyLineIndex: number
): [ParsedNote, ParsedNote] | null {
	const lines = note.noteBody.split("\n");
	if (bodyLineIndex <= 0 || bodyLineIndex >= lines.length) {
		return null;
	}

	const firstBody = lines.slice(0, bodyLineIndex).join("\n").trim();
	const secondLines = lines.slice(bodyLineIndex);

	while (secondLines.length > 0 && secondLines[0].trim() === "") {
		secondLines.shift();
	}
	if (secondLines.length === 0) {
		return null;
	}

	const secondRawTitle = secondLines[0];
	const secondBody = secondLines.slice(1).join("\n").trim();
	const secondTitle = cleanNoteTitle(secondRawTitle, secondBody);
	const secondFileName = sanitizeFileName(secondTitle);

	const firstUpdated: Omit<ParsedNote, "fullContent"> = {
		...note,
		noteBody: firstBody,
		nlmHash: computeNlmHash(firstBody),
	};

	const secondUpdated: Omit<ParsedNote, "fullContent"> = {
		...note,
		id: `${note.id}-split-${++splitIdCounter}`,
		cleanTitle: secondTitle,
		safeFileName: secondFileName,
		noteBody: secondBody,
		nlmHash: computeNlmHash(secondBody),
		orderIndex: note.orderIndex + 1,
	};

	return [
		{ ...firstUpdated, fullContent: buildNoteContent(firstUpdated) },
		{ ...secondUpdated, fullContent: buildNoteContent(secondUpdated) },
	];
}
