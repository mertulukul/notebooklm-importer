import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

/**
 * Bundles TypeScript source modules with a lightweight Obsidian mock so we can
 * execute the real TypeScript code directly under Node's test runner without
 * touching any `src/*` files.
 */
async function loadPluginModules() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nlm-importer-test-"));
	const entryPath = path.join(tmpDir, "entry.ts");
	const outPath = path.join(tmpDir, "bundle.mjs");

	fs.writeFileSync(
		entryPath,
		[
			`export * as types from ${JSON.stringify(path.join(ROOT_DIR, "src/types.ts"))};`,
			`export * as parser from ${JSON.stringify(path.join(ROOT_DIR, "src/parser.ts"))};`,
			`export * as clipboard from ${JSON.stringify(path.join(ROOT_DIR, "src/clipboard.ts"))};`,
			`export * as ingestServer from ${JSON.stringify(path.join(ROOT_DIR, "src/ingestServer.ts"))};`,
			`export * as vaultWriter from ${JSON.stringify(path.join(ROOT_DIR, "src/vaultWriter.ts"))};`,
			`export * as prompts from ${JSON.stringify(path.join(ROOT_DIR, "src/prompts.ts"))};`,
			`export * as obsidianMock from "obsidian";`,
		].join("\n"),
		"utf8"
	);

	const obsidianMockSource = `
export const Platform = { isDesktopApp: true, isMobile: false };

export class TAbstractFile {
	constructor(p) {
		this.path = p;
		const idx = p.lastIndexOf("/");
		this.name = idx === -1 ? p : p.slice(idx + 1);
	}
}

export class TFolder extends TAbstractFile {
	constructor(p) {
		super(p);
		this.children = [];
	}
}

export class TFile extends TAbstractFile {
	constructor(p) {
		super(p);
		this.extension = p.endsWith(".md") ? "md" : "";
		this.basename = this.name.endsWith(".md") ? this.name.slice(0, -3) : this.name;
	}
}

export class Notice {
	constructor(message, timeout) {
		this.message = message;
		this.timeout = timeout;
	}
}

export function normalizePath(p) {
	return String(p || "")
		.replace(/\\\\/g, "/")
		.replace(/\\/+/g, "/")
		.replace(/^\\/+|\\/+$/g, "");
}

export function htmlToMarkdown(html) {
	// Lightweight deterministic HTML -> Markdown mock for unit tests
	return String(html || "")
		.replace(/<h1[^>]*>([\\s\\S]*?)<\\/h1>/gi, "# $1\\n\\n")
		.replace(/<h2[^>]*>([\\s\\S]*?)<\\/h2>/gi, "## $1\\n\\n")
		.replace(/<strong[^>]*>([\\s\\S]*?)<\\/strong>/gi, "**$1**")
		.replace(/<em[^>]*>([\\s\\S]*?)<\\/em>/gi, "*$1*")
		.replace(/<p[^>]*>([\\s\\S]*?)<\\/p>/gi, "$1\\n\\n")
		.replace(/<br\\s*\\/?>/gi, "\\n")
		.replace(/<[^>]+>/g, "")
		.trim();
}

export function stringifyYaml(obj) {
	const lines = [];
	const fmt = (v) => {
		if (typeof v === "number" || typeof v === "boolean") return String(v);
		const s = String(v);
		if (
			s === "" ||
			/^(true|false|null|yes|no|on|off|~)$/i.test(s) ||
			/[:#[\\]{},&*!?|>'"%@\`\\n\\r\\\\]/.test(s) ||
			/^\\s|\\s$/.test(s)
		) {
			return JSON.stringify(s);
		}
		return s;
	};
	for (const [k, v] of Object.entries(obj || {})) {
		if (v === undefined || v === null) continue;
		if (Array.isArray(v)) {
			lines.push(k + ":");
			for (const item of v) {
				lines.push("  - " + fmt(item));
			}
		} else {
			lines.push(k + ": " + fmt(v));
		}
	}
	return lines.join("\\n") + "\\n";
}

export function parseYaml(yamlStr) {
	const result = {};
	const lines = String(yamlStr || "").split(/\\r?\\n/);
	let currentArrayKey = null;
	const parseScalar = (raw) => {
		const s = raw.trim();
		if (s === "true") return true;
		if (s === "false") return false;
		if (s === "null") return null;
		if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
			try {
				if (s.startsWith('"')) return JSON.parse(s);
				return s.slice(1, -1);
			} catch {
				return s.slice(1, -1);
			}
		}
		if (s.startsWith("[") && s.endsWith("]")) {
			const inner = s.slice(1, -1).trim();
			if (!inner) return [];
			return inner.split(",").map((p) => parseScalar(p));
		}
		return s;
	};

	for (const line of lines) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const listMatch = line.match(/^\\s+-\\s+(.*)$/);
		if (listMatch && currentArrayKey) {
			result[currentArrayKey].push(parseScalar(listMatch[1]));
			continue;
		}
		const kvMatch = line.match(/^([a-zA-Z0-9_.-]+):(.*)$/);
		if (kvMatch) {
			const key = kvMatch[1];
			const rest = kvMatch[2].trim();
			if (rest === "") {
				result[key] = [];
				currentArrayKey = key;
			} else {
				currentArrayKey = null;
				result[key] = parseScalar(rest);
			}
		}
	}
	return result;
}
`;

	await esbuild.build({
		entryPoints: [entryPath],
		bundle: true,
		format: "esm",
		platform: "node",
		target: "es2022",
		outfile: outPath,
		plugins: [
			{
				name: "mock-obsidian",
				setup(build) {
					build.onResolve({ filter: /^obsidian$/ }, () => ({
						path: "obsidian",
						namespace: "obsidian-mock",
					}));
					build.onLoad({ filter: /.*/, namespace: "obsidian-mock" }, () => ({
						contents: obsidianMockSource,
						loader: "js",
					}));
				},
			},
		],
	});

	const mod = await import(pathToFileURL(outPath).href);
	return { mod, tmpDir };
}

/**
 * In-memory Obsidian App/Vault mock for testing vaultWriter end-to-end.
 */
function createMockApp(obsidianMock) {
	const { TFile, TFolder, normalizePath } = obsidianMock;
	const files = new Map(); // path -> { file: TFile, content: string }
	const folders = new Map(); // path -> TFolder
	const trashed = [];

	const app = {
		vault: {
			getAbstractFileByPath(p) {
				const np = normalizePath(p);
				if (files.has(np)) return files.get(np).file;
				if (folders.has(np)) return folders.get(np);
				return null;
			},
			getFiles() {
				return Array.from(files.values()).map((entry) => entry.file);
			},
			async createFolder(p) {
				const np = normalizePath(p);
				if (!folders.has(np)) {
					folders.set(np, new TFolder(np));
				}
			},
			async create(p, content) {
				const np = normalizePath(p);
				const file = new TFile(np);
				files.set(np, { file, content });
				return file;
			},
			async read(file) {
				const entry = files.get(file.path);
				if (!entry) throw new Error(`File not found: ${file.path}`);
				return entry.content;
			},
			async cachedRead(file) {
				return this.read(file);
			},
			async modify(file, content) {
				const entry = files.get(file.path);
				if (!entry) throw new Error(`File not found: ${file.path}`);
				entry.content = content;
			},
			async trash(file) {
				files.delete(file.path);
				trashed.push(file.path);
			},
		},
		workspace: {
			getLeaf: () => ({ openFile: async () => {} }),
			openLinkText: async () => {},
		},
		_files: files,
		_folders: folders,
		_trashed: trashed,
	};

	return app;
}

/**
 * Raw HTTP helper allowing custom Host / Origin / Content-Type / chunked bodies.
 */
function sendRawHttpRequest({
	port,
	method = "GET",
	path: reqPath = "/",
	headers = {},
	body = null,
	chunked = false,
}) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port,
				method,
				path: reqPath,
				headers,
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						// non-json
					}
					resolve({
						statusCode: res.statusCode,
						headers: res.headers,
						text,
						json,
					});
				});
			}
		);
		req.on("error", reject);
		if (body !== null) {
			if (chunked) {
				const buf = Buffer.from(body, "utf8");
				const mid = Math.floor(buf.length / 2);
				req.write(buf.subarray(0, mid));
				req.write(buf.subarray(mid));
			} else {
				req.write(body);
			}
		}
		req.end();
	});
}

let loaded;
test.before(async () => {
	loaded = await loadPluginModules();
	loaded.mod.parser.setYamlSerializer(loaded.mod.obsidianMock.stringifyYaml);
});

test.after(() => {
	if (loaded?.tmpDir) {
		fs.rmSync(loaded.tmpDir, { recursive: true, force: true });
	}
});

// ============================================================================
// 1. Mobile Safety & Build Artifact Audit
// ============================================================================
test("Mobile safety audit: manifest.json & main.js bundle have zero top-level Node requires", () => {
	const manifest = JSON.parse(
		fs.readFileSync(path.join(ROOT_DIR, "manifest.json"), "utf8")
	);
	assert.match(manifest.version, /^2\.\d+\.\d+$/);
	assert.equal(manifest.isDesktopOnly, false);

	const bundle = fs.readFileSync(path.join(ROOT_DIR, "main.js"), "utf8");
	assert.ok(bundle.length > 5000, "main.js should be freshly built");

	// All direct `require("...")` calls (excluding `win.require(...)`) must ONLY be `"obsidian"`
	const directRequires = [];
	const re = /(^|[^.\w])require\(\s*["']([^"']+)["']\s*\)/g;
	let m;
	while ((m = re.exec(bundle)) !== null) {
		directRequires.push(m[2]);
	}
	assert.ok(directRequires.length > 0, "Expected obsidian require in main.js");
	for (const modName of directRequires) {
		assert.equal(
			modName,
			"obsidian",
			`Unexpected top-level/direct require("${modName}") breaks mobile safety!`
		);
	}

	assert.equal(/\bprocess\./.test(bundle), false, "main.js must not reference process.*");
	assert.equal(/\bBuffer\./.test(bundle), false, "main.js must not reference Buffer.*");
});

// ============================================================================
// 2. Parser: PreNormalizer, LexicalScanner, Splitting, Turkish, Tags, Citations
// ============================================================================
test("PreNormalizer: Turkish NFC, invisible chars, and LaTeX conversion outside code", () => {
	const { preNormalizeText } = loaded.mod.parser;
	const nfdTurkish = "I\u0307stanbul\u200B\u00A0o\u0308zel";
	const input = [
		nfdTurkish,
		"Inline math: \\(E = mc^2\\) and adjacent \\(a\\)\\(b\\).",
		"Display math: \\[\\int_0^1 x^2 dx\\]",
		"Inline code: `\\(not math\\)`",
		"```latex",
		"\\(also not converted\\)",
		"\\[stay literal\\]",
		"```",
	].join("\r\n");

	const out = preNormalizeText(input, { normalizeLatex: true });
	assert.ok(out.includes("İstanbul özel"), "Expected NFC Turkish + NBSP/ZWSP cleanup");
	assert.ok(!out.includes("\u200B"), "ZWSP must be removed");
	assert.ok(out.includes("$E = mc^2$"), "Inline \\(...\\) should convert to $...$");
	assert.ok(out.includes("$a$$b$"), "Adjacent \\(a\\)\\(b\\) should both convert");
	assert.ok(out.includes("$$\\int_0^1 x^2 dx$$"), "Display \\[...\\] should convert to $$...$$");
	assert.ok(out.includes("`\\(not math\\)`"), "Inline code must remain untouched");
	assert.ok(
		out.includes("\\(also not converted\\)\n\\[stay literal\\]"),
		"Fenced code block must remain untouched"
	);
});

test("LexicalScanner & Safe Legacy ---: ignores delimiters inside code, math, YAML, and mid-note HR", () => {
	const { parseIngestPayload } = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const raw = [
		"---",
		"existing_key: value",
		"---",
		"# First Note",
		"Intro paragraph with a mid-note rule below.",
		"",
		"---",
		"This is still part of First Note (prose after HR, not a heading).",
		"",
		"```yaml",
		"---",
		"# Not a heading",
		"---",
		"```",
		"",
		"$$",
		"---",
		"x = 1",
		"$$",
		"",
		"---   ",
		"",
		"# Second Note",
		"Second note body with enough characters to stay high quality.",
	].join("\n");

	const res = parseIngestPayload(
		{
			schemaVersion: 1,
			transport: "modal",
			rawMarkdown: raw,
			splitMode: "delimiter",
		},
		{ ...DEFAULT_SETTINGS, requireHeadingAfterDelimiter: true }
	);

	assert.equal(res.notes.length, 2, "Should split into exactly 2 notes");
	assert.equal(res.notes[0].cleanTitle, "First Note");
	assert.ok(
		res.notes[0].noteBody.includes("still part of First Note"),
		"Mid-note HR followed by prose must NOT split"
	);
	assert.ok(
		res.notes[0].noteBody.includes("# Not a heading"),
		"Code fence contents must stay intact"
	);
	assert.equal(res.notes[1].cleanTitle, "Second Note");
});

test("Sentinel ===NOTE=== + [meta: ...] + HTML comment fallback", () => {
	const { parseIngestPayload } = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const raw = [
		"# **1. Kuantum Dolanıklık:** [1][2]",
		"[meta: type=concept | parent=Kuantum Mekaniği | sources=1,2]",
		"İki parçacığın durumu [[Kuantum Fiziği]] kapsamında incelenir [1].",
		"",
		"**===NOTE===**",
		"",
		"# İkinci Kavram",
		"Bağımsız bir atomik not içeriği burada yer alır [2].",
		"",
		"===END===",
	].join("\n");

	const res = parseIngestPayload(
		{
			schemaVersion: 1,
			transport: "clipboard",
			notebookTitle: "Fizik Defteri",
			rawMarkdown: raw,
			citations: [
				{ index: 1, sourceTitle: "EPR Paper", snippet: "Spooky action" },
				{ index: 2, sourceTitle: "Bell Theorem", url: "https://example.com/bell" },
			],
		},
		{ ...DEFAULT_SETTINGS, citationMode: "footnotes" }
	);

	assert.equal(res.strategyUsed, "sentinel");
	assert.equal(res.confidence, "high");
	assert.equal(res.notes.length, 2);
	assert.equal(res.notes[0].cleanTitle, "1. Kuantum Dolanıklık");
	assert.equal(res.notes[0].noteType, "concept");
	assert.equal(res.notes[0].parentTitle, "Kuantum Mekaniği");
	assert.deepEqual(res.notes[0].citedIndices, [1, 2]);
	assert.deepEqual(res.notes[0].sources, ["EPR Paper", "Bell Theorem"]);
	assert.ok(res.notes[0].noteBody.includes("[^1]"));
	assert.ok(res.notes[0].noteBody.includes("[^1]: EPR Paper — \"Spooky action\""));
	assert.ok(!res.notes[1].noteBody.includes("EPR Paper"), "Note 2 must only include its own cited source");
	assert.ok(res.notes[1].noteBody.includes("[^2]: Bell Theorem ([source](https://example.com/bell))"));
	assert.ok(res.notes[0].fullContent.includes("date: "));

	// HTML comment fallback for CLI/API payloads
	const htmlCommentRaw = [
		'<!-- NLM_NOTE_START {"type":"briefing","parent":"Root"} -->',
		"# Alpha",
		"Body alpha with enough text for a note.",
		"<!-- NLM_NOTE_END -->",
		"<!-- NLM_NOTE_START -->",
		"# Beta",
		"Body beta with enough text for a note.",
		"<!-- NLM_NOTE_END -->",
	].join("\n");

	const res2 = parseIngestPayload(
		{ schemaVersion: 1, transport: "http-api", rawMarkdown: htmlCommentRaw },
		DEFAULT_SETTINGS
	);
	assert.equal(res2.strategyUsed, "sentinel");
	assert.equal(res2.confidence, "high");
	assert.equal(res2.notes.length, 2);
	assert.equal(res2.notes[0].noteType, "briefing");
	assert.equal(res2.notes[0].parentTitle, "Root");
});

test("Smart H1/H2 splitting: parentTitle, preamble, heading promotion & auto priority over mid-note HR", () => {
	const { parseIngestPayload } = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const briefing = [
		"# Distributed Systems Overview",
		"High-level executive preamble about consensus and replication.",
		"",
		"## Consensus Algorithms",
		"### Raft Details",
		"Raft separates leader election and log replication cleanly.",
		"",
		"---",
		"",
		"## Replication Strategies",
		"Leader-follower and multi-leader trade-offs explained in depth.",
	].join("\n");

	const res = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: briefing },
		DEFAULT_SETTINGS
	);

	assert.equal(res.strategyUsed, "heading", "Auto mode should prioritize Smart Headings over a mid-note ---");
	assert.equal(res.parentTitle, "Distributed Systems Overview");
	assert.ok(res.preamble?.includes("High-level executive preamble"));
	assert.equal(res.notes.length, 2);
	assert.equal(res.notes[0].cleanTitle, "Consensus Algorithms");
	assert.ok(res.notes[0].noteBody.includes("## Raft Details"), "### should be promoted to ##");
	assert.equal(res.notes[1].cleanTitle, "Replication Strategies");
});

test("Turkish filename sanitization, reserved names, 120-char clamp, and mask-aware tags", () => {
	const {
		sanitizeFileName,
		normalizeTag,
		extractWikiLinkTags,
		parseIngestPayload,
		processCitations,
	} = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	// Reserved Windows names & link-breaking chars
	assert.equal(sanitizeFileName("CON"), "CON Note");
	assert.equal(sanitizeFileName("nul"), "nul Note");
	assert.equal(sanitizeFileName("A/B:C#D^E[F]G|H"), "ABCDEFGH");

	const longTitle = "Çok uzun bir Türkçe not başlığı ".repeat(10).trim();
	const clamped = sanitizeFileName(longTitle, 120);
	assert.ok(clamped.length <= 120, `Clamped length was ${clamped.length}`);

	// Turkish tag normalization (İ -> i, â/î/û preserved, nested/hyphen preserved, pure numeric dropped)
	assert.equal(normalizeTag("İstanbul'da Kâr & Millî-Ekonomi"), "istanbulda_kâr_millî-ekonomi");
	assert.equal(normalizeTag("source/notebook-lm", "topic/"), "topic/source/notebook-lm");
	assert.equal(normalizeTag("2024"), "");
	assert.equal(normalizeTag("123/456"), "");

	// Mask-aware Wiki-link extraction
	const body = [
		"Normal [[Makine Öğrenmesi|ML]] and [[Kavram#Alt Başlık]] and [[2025]].",
		"Embed ![[diagram.png]] must be ignored.",
		"Inline code `[[IgnoredCode]]` and math $[[IgnoredMath]]$ must be ignored.",
		"```ts",
		"const x = '[[IgnoredFence]]';",
		"```",
	].join("\n");
	const tags = extractWikiLinkTags(body, "topic/");
	assert.deepEqual(tags, ["topic/makine_öğrenmesi", "topic/kavram"]);

	// Case-insensitive Turkish batch filename dedup
	const dupRaw = [
		"# İstanbul",
		"Birinci not içeriği burada yer alır.",
		"===NOTE===",
		"# istanbul",
		"İkinci not içeriği burada yer alır.",
	].join("\n");
	const dupRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: dupRaw },
		DEFAULT_SETTINGS
	);
	assert.equal(dupRes.notes[0].safeFileName, "İstanbul");
	assert.equal(dupRes.notes[1].safeFileName, "istanbul (2)");

	// Citation modes: strip & preserve & ignore markdown links / code
	const citeBody = "Fact [1, 2] and [link](https://x.com) and `[3]` and $x[4]$.";
	const stripped = processCitations(citeBody, "strip");
	assert.equal(stripped.body, "Fact and [link](https://x.com) and `[3]` and $x[4]$.");
	assert.deepEqual(stripped.citedIndices, [1, 2]);
	const preserved = processCitations(citeBody, "preserve");
	assert.equal(preserved.body, citeBody);
});

test("computeNlmHash determinism + mergeParsedNotes + splitParsedNoteAtLine", () => {
	const { computeNlmHash, parseIngestPayload, mergeParsedNotes, splitParsedNoteAtLine } =
		loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const h1 = computeNlmHash("I\u0307stanbul\r\nLine 2  \r\n");
	const h2 = computeNlmHash("İstanbul\nLine 2");
	const h3 = computeNlmHash("İstanbul\nLine 2 edited");
	assert.equal(h1.length, 12);
	assert.equal(h1, h2);
	assert.notEqual(h1, h3);

	const res = parseIngestPayload(
		{
			schemaVersion: 1,
			transport: "modal",
			rawMarkdown: "# One\nLine A\nLine B\n===NOTE===\n# Two\nLine C\nLine D",
		},
		DEFAULT_SETTINGS
	);
	const merged = mergeParsedNotes(res.notes[0], res.notes[1]);
	assert.ok(merged.noteBody.includes("## Two"));
	assert.ok(merged.noteBody.includes("Line C"));

	const split = splitParsedNoteAtLine(merged, 2);
	assert.ok(split !== null);
	assert.equal(split[0].cleanTitle, "One");
	assert.equal(split[1].cleanTitle, "Two");

	// Repeated split on the same note produces unique IDs (no Preview Modal key collision)
	const splitAgain = splitParsedNoteAtLine(split[0], 1);
	assert.ok(splitAgain !== null);
	assert.notEqual(splitAgain[1].id, split[1].id);
});

// ============================================================================
// 3. Clipboard HTML/KaTeX & Protocol Params
// ============================================================================
test("Clipboard heuristics & obsidian:// protocol parser", () => {
	const { shouldPreferHtml, parseProtocolParams } = loaded.mod.clipboard;

	assert.equal(
		shouldPreferHtml('<span class="katex"><annotation encoding="application/x-tex">x^2</annotation></span>', "x2"),
		true
	);
	assert.equal(
		shouldPreferHtml("<p># Heading</p>", "# Heading\n\nBody with [[Link]]"),
		false
	);

	const parsed = parseProtocolParams({
		source: "clipboard",
		folder: "02_Notes/AI",
		notebook: "LLM Research",
		mode: "auto",
		splitMode: "sentinel",
		artifactType: "briefing",
		rawMarkdown: "SHOULD_BE_IGNORED",
	});
	assert.deepEqual(parsed, {
		source: "clipboard",
		folder: "02_Notes/AI",
		notebook: "LLM Research",
		mode: "auto",
		splitMode: "sentinel",
		artifactType: "briefing",
	});
	assert.equal("rawMarkdown" in parsed, false);
});

// ============================================================================
// 4. Localhost HTTP Server Security & Contract Tests (real 127.0.0.1:0)
// ============================================================================
test("LocalIngestServer security: Host, Origin, OPTIONS, Bearer, Content-Type, 413, 200/202, stop()", async () => {
	const { LocalIngestServer, generateAuthToken, constantTimeEqual } =
		loaded.mod.ingestServer;

	const token = generateAuthToken(32);
	assert.match(token, /^[0-9a-f]{64}$/);
	assert.equal(constantTimeEqual(token, token), true);
	const altChar = token.endsWith("0") ? "1" : "0";
	assert.equal(constantTimeEqual(token, token.slice(0, -1) + altChar), false);
	assert.equal(constantTimeEqual("abc", "abcd"), false);

	// Desktop-only enforcement
	const mobileServer = new LocalIngestServer(
		{
			onIngest: async () => ({ statusCode: 200, body: { status: "imported" } }),
			getVersion: () => "2.0.0",
			getAuthToken: () => token,
		},
		{ httpModule: http, isDesktop: false }
	);
	assert.equal(await mobileServer.start(0), false);

	const server = new LocalIngestServer(
		{
			onIngest: async (payload) => {
				if (payload.importMode === "preview") {
					return {
						statusCode: 202,
						body: { status: "preview_opened", noteCount: 2 },
					};
				}
				return {
					statusCode: 200,
					body: {
						status: "imported",
						batchId: "b1",
						created: 2,
						updated: 0,
						skipped: 0,
					},
				};
			},
			getVersion: () => "2.0.0",
			getAuthToken: () => token,
		},
		{ httpModule: http, isDesktop: true, maxBodyBytes: 512 }
	);

	assert.equal(await server.start(0), true);
	const port = server.getPort();
	assert.ok(port && port > 0);

	try {
		// 1. GET /health unauthenticated & authenticated, NO wildcard CORS
		const healthUnauth = await sendRawHttpRequest({
			port,
			method: "GET",
			path: "/health",
		});
		assert.equal(healthUnauth.statusCode, 200);
		assert.equal(healthUnauth.json.authenticated, false);
		assert.equal(healthUnauth.headers["access-control-allow-origin"], undefined);

		const healthAuth = await sendRawHttpRequest({
			port,
			method: "GET",
			path: "/health",
			headers: { Authorization: `Bearer ${token}` },
		});
		assert.equal(healthAuth.statusCode, 200);
		assert.equal(healthAuth.json.authenticated, true);

		// 2. DNS-rebinding Host header rejected (403)
		const badHost = await sendRawHttpRequest({
			port,
			method: "GET",
			path: "/health",
			headers: { Host: `evil.com:${port}` },
		});
		assert.equal(badHost.statusCode, 403);

		// 3. Web Origin CSRF rejected (403) & OPTIONS blocked (403)
		const webOrigin = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Origin: "https://evil.example",
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ schemaVersion: 1, rawMarkdown: "# Hi" }),
		});
		assert.equal(webOrigin.statusCode, 403);
		assert.equal(webOrigin.headers["access-control-allow-origin"], undefined);

		const optionsReq = await sendRawHttpRequest({
			port,
			method: "OPTIONS",
			path: "/ingest",
		});
		assert.equal(optionsReq.statusCode, 403);

		// 4. Missing / wrong Bearer token rejected (401)
		const noAuth = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ schemaVersion: 1, rawMarkdown: "# Hi" }),
		});
		assert.equal(noAuth.statusCode, 401);

		const wrongAuth = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: "Bearer deadbeef",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ schemaVersion: 1, rawMarkdown: "# Hi" }),
		});
		assert.equal(wrongAuth.statusCode, 401);

		// 5. Non-JSON Content-Type rejected (400)
		const badCt = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "text/plain",
			},
			body: "hello",
		});
		assert.equal(badCt.statusCode, 400);

		// 6. Oversized payload (Content-Length & chunked) rejected (413)
		const huge = JSON.stringify({
			schemaVersion: 1,
			rawMarkdown: "A".repeat(1024),
		});
		const tooBigCL = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"Content-Length": String(Buffer.byteLength(huge)),
			},
			body: huge,
		});
		assert.equal(tooBigCL.statusCode, 413);

		const tooBigChunked = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"Transfer-Encoding": "chunked",
			},
			body: huge,
			chunked: true,
		});
		assert.equal(tooBigChunked.statusCode, 413);

		// 7. Malformed JSON & invalid schema rejected (400)
		const badJson = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: "{not json",
		});
		assert.equal(badJson.statusCode, 400);

		const emptyPayload = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ schemaVersion: 1 }),
		});
		assert.equal(emptyPayload.statusCode, 400);

		// 8. Valid POST /ingest with chrome-extension origin -> 200 (auto) & 202 (preview)
		const okAuto = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Origin: "chrome-extension://abcdefghijklmnop",
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				schemaVersion: 1,
				transport: "extension",
				importMode: "auto",
				notebookTitle: "Test NB",
				rawMarkdown: "# Note 1\nBody 1\n===NOTE===\n# Note 2\nBody 2",
			}),
		});
		assert.equal(okAuto.statusCode, 200);
		assert.equal(okAuto.json.status, "imported");

		const okPreview = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				schemaVersion: 1,
				importMode: "preview",
				rawMarkdown: "# Note 1\nBody 1",
			}),
		});
		assert.equal(okPreview.statusCode, 202);
		assert.equal(okPreview.json.status, "preview_opened");
	} finally {
		await server.stop();
		assert.equal(server.isRunning(), false);
	}
});

// ============================================================================
// 5. VaultWriter: SmartUpdate (nlm_hash), Living Batch MOC & Undo
// ============================================================================
test("VaultWriter: SmartUpdate idempotency, user-edit protection, Living MOC upsert & Undo", async () => {
	const { parseIngestPayload, computeNlmHash, rebuildNoteWithEdits } =
		loaded.mod.parser;
	const { inspectCollisions, writeImportBatch, undoLastImportBatch } =
		loaded.mod.vaultWriter;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const app = createMockApp(loaded.mod.obsidianMock);
	const settings = { ...DEFAULT_SETTINGS, duplicateBehavior: "SmartUpdate" };
	const folder = "01_Inbox/NotebookLM";

	// Batch 1: Import 2 notes with notebookTitle -> creates 2 notes + Living MOC
	const split1 = parseIngestPayload(
		{
			schemaVersion: 1,
			transport: "clipboard",
			notebookTitle: "AI Systems",
			rawMarkdown: "# Raft\nRaft consensus algorithm overview.\n===NOTE===\n# Paxos\nPaxos consensus algorithm overview.",
		},
		settings,
		{ date: "2026-12-07", batchId: "2026-12-07T10-00-00" }
	);

	const preview1 = await inspectCollisions(
		app,
		split1.notes,
		folder,
		settings.duplicateBehavior,
		computeNlmHash
	);
	assert.deepEqual(
		preview1.map((p) => p.collisionStatus),
		["New", "New"]
	);

	const res1 = await writeImportBatch(app, {
		items: preview1,
		splitResult: split1,
		targetFolder: folder,
		settings,
		generateMoc: true,
		computeBodyHash: computeNlmHash,
		rebuildNote: rebuildNoteWithEdits,
	});
	assert.equal(res1.summary.created, 2);
	assert.equal(res1.summary.mocPath, `${folder}/_MOC - AI Systems.md`);
	assert.equal(res1.summary.mocCreated, true);
	assert.ok(app._files.get(`${folder}/Raft.md`).content.includes("moc: \"[[_MOC - AI Systems]]\""));

	// Batch 2: Re-import exact same batch -> Unchanged (skipped, zero duplicates!)
	const preview2 = await inspectCollisions(
		app,
		split1.notes,
		folder,
		settings.duplicateBehavior,
		computeNlmHash
	);
	assert.deepEqual(
		preview2.map((p) => p.collisionStatus),
		["Unchanged", "Unchanged"]
	);
	assert.deepEqual(
		preview2.map((p) => p.selected),
		[false, false]
	);

	// Simulate user adding custom YAML + triaged status to Raft (body UNEDITED)
	// AND editing Paxos body directly (body EDITED)
	const raftEntry = app._files.get(`${folder}/Raft.md`);
	raftEntry.content = raftEntry.content
		.replace("status: inbox", "status: evergreen\ncustom_owner: alice");

	const paxosEntry = app._files.get(`${folder}/Paxos.md`);
	paxosEntry.content = paxosEntry.content + "\nMy hand-written personal insight!";

	// Batch 3: Updated content for Raft & Paxos + brand new note "Zab"
	const split3 = parseIngestPayload(
		{
			schemaVersion: 1,
			transport: "clipboard",
			notebookTitle: "AI Systems",
			rawMarkdown:
				"# Raft\nRaft consensus algorithm UPDATED details.\n===NOTE===\n# Paxos\nPaxos UPDATED details.\n===NOTE===\n# Zab\nZooKeeper Atomic Broadcast overview.",
		},
		settings,
		{ date: "2026-12-08", batchId: "2026-12-08T10-00-00" }
	);

	const preview3 = await inspectCollisions(
		app,
		split3.notes,
		folder,
		settings.duplicateBehavior,
		computeNlmHash
	);
	assert.deepEqual(
		preview3.map((p) => p.collisionStatus),
		["Safe Update", "User Edited", "New"]
	);

	const res3 = await writeImportBatch(app, {
		items: preview3,
		splitResult: split3,
		targetFolder: folder,
		settings,
		generateMoc: true,
		computeBodyHash: computeNlmHash,
		rebuildNote: rebuildNoteWithEdits,
	});
	assert.equal(res3.summary.updated, 1, "Raft should be Safe Updated");
	assert.equal(res3.summary.created, 2, "Paxos (1) safe-rename + Zab created");

	// Verify Raft preserved custom_owner + status: evergreen while updating body
	const raftAfter = app._files.get(`${folder}/Raft.md`).content;
	assert.ok(raftAfter.includes("UPDATED details"));
	assert.ok(raftAfter.includes("custom_owner: alice"));
	assert.ok(raftAfter.includes("status: evergreen"));

	// Verify original Paxos was NEVER overwritten and safe-renamed copy exists
	assert.ok(
		app._files.get(`${folder}/Paxos.md`).content.includes("My hand-written personal insight!"),
		"User-edited note must NEVER be silently overwritten!"
	);
	assert.ok(app._files.has(`${folder}/Paxos (1).md`));

	// Verify Living MOC was appended with deduplicated links (Raft not duplicated)
	const mocAfter = app._files.get(`${folder}/_MOC - AI Systems.md`).content;
	assert.equal((mocAfter.match(/\[\[Raft\]\]/g) || []).length, 1, "MOC must deduplicate Raft");
	assert.ok(mocAfter.includes("[[Zab]]"), "MOC must include new note Zab");
	assert.ok(mocAfter.includes("## Import 2026-12-08"), "MOC must append new date section");

	// Undo Batch 3 -> restores Raft & MOC, trashes Zab & Paxos (1)
	const undoRes = await undoLastImportBatch(app, res3.undoRecord);
	assert.equal(undoRes.errors, 0);
	assert.equal(app._files.has(`${folder}/Zab.md`), false);
	assert.equal(app._files.has(`${folder}/Paxos (1).md`), false);
	assert.ok(!app._files.get(`${folder}/Raft.md`).content.includes("UPDATED details"));
	assert.ok(!app._files.get(`${folder}/_MOC - AI Systems.md`).content.includes("[[Zab]]"));

	// Batch 4: Clipboard paste without notebookTitle, user enters mocTitleOverride in Modal -> child notes receive source_notebook
	const split4 = parseIngestPayload(
		{
			schemaVersion: 1,
			transport: "modal",
			rawMarkdown: "# Note Alpha\nAlpha body content.\n===NOTE===\n# Note Beta\nBeta body content.",
		},
		settings,
		{ date: "2026-12-09", batchId: "2026-12-09T10-00-00" }
	);
	assert.equal(split4.sourceNotebook, undefined);
	const preview4 = await inspectCollisions(
		app,
		split4.notes,
		folder,
		settings.duplicateBehavior,
		computeNlmHash
	);
	const res4 = await writeImportBatch(app, {
		items: preview4,
		splitResult: split4,
		targetFolder: folder,
		settings,
		generateMoc: true,
		mocTitleOverride: "Modal Typed Notebook",
		computeBodyHash: computeNlmHash,
		rebuildNote: rebuildNoteWithEdits,
	});
	assert.equal(res4.summary.mocPath, `${folder}/_MOC - Modal Typed Notebook.md`);
	assert.ok(
		app._files.get(`${folder}/Note Alpha.md`).content.includes("source_notebook: Modal Typed Notebook"),
		"Child notes must receive source_notebook when typed via mocTitleOverride"
	);
	assert.ok(
		app._files.get(`${folder}/Note Beta.md`).content.includes("source_notebook: Modal Typed Notebook")
	);
});

// ============================================================================
// 6. Bundled TR + EN Prompt Presets
// ============================================================================
test("Prompt presets: all 4 presets exist in TR and EN targeting ===NOTE===", () => {
	const { PROMPT_PRESETS, getPromptText } = loaded.mod.prompts;
	assert.equal(PROMPT_PRESETS.length, 4);
	for (const preset of PROMPT_PRESETS) {
		for (const lang of ["tr", "en"]) {
			const text = getPromptText(preset.id, lang);
			assert.ok(text.includes("===NOTE==="), `${preset.id}/${lang} must use ===NOTE===`);
			assert.ok(text.includes("[meta:"), `${preset.id}/${lang} must include [meta: ...]`);
		}
	}
});
