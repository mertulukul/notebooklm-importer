import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

async function loadPhase2Modules() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nlm-importer-p2-"));
	const entryPath = path.join(tmpDir, "entry.ts");
	const outPath = path.join(tmpDir, "bundle.mjs");

	fs.writeFileSync(
		entryPath,
		[
			`export * as types from ${JSON.stringify(path.join(ROOT_DIR, "src/types.ts"))};`,
			`export * as parser from ${JSON.stringify(path.join(ROOT_DIR, "src/parser.ts"))};`,
			`export * as clipboard from ${JSON.stringify(path.join(ROOT_DIR, "src/clipboard.ts"))};`,
			`export * as ingestServer from ${JSON.stringify(path.join(ROOT_DIR, "src/ingestServer.ts"))};`,
			`export * as dropWatcher from ${JSON.stringify(path.join(ROOT_DIR, "src/dropWatcher.ts"))};`,
			`export * as vaultLinker from ${JSON.stringify(path.join(ROOT_DIR, "src/vaultLinker.ts"))};`,
			`export * as bundler from ${JSON.stringify(path.join(ROOT_DIR, "src/bundler.ts"))};`,
			`export * as prompts from ${JSON.stringify(path.join(ROOT_DIR, "src/prompts.ts"))};`,
			`export * as vaultWriter from ${JSON.stringify(path.join(ROOT_DIR, "src/vaultWriter.ts"))};`,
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
		const dot = this.name.lastIndexOf(".");
		this.extension = dot === -1 ? "" : this.name.slice(dot + 1);
		this.basename = dot === -1 ? this.name : this.name.slice(0, dot);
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
	return String(html || "").replace(/<[^>]+>/g, "").trim();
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
 * Rich in-memory Obsidian App/Vault/MetadataCache mock supporting VaultLinker,
 * BundleExporter, and DropFolderWatcher events.
 */
function createRichMockApp(obsidianMock) {
	const { TFile, TFolder, normalizePath, parseYaml } = obsidianMock;
	const files = new Map(); // path -> { file: TFile, content: string }
	const folders = new Map();
	const vaultListeners = new Map(); // event -> Set<cb>
	const cacheListeners = new Map();
	const customCaches = new Map(); // path -> FileCache override

	const emitVault = (event, ...args) => {
		const set = vaultListeners.get(event);
		if (set) {
			for (const fn of Array.from(set)) fn(...args);
		}
	};

	const buildFileCache = (file) => {
		if (customCaches.has(file.path)) return customCaches.get(file.path);
		const entry = files.get(file.path);
		if (!entry) return null;
		const content = entry.content;
		let frontmatter;
		const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
		if (fmMatch) {
			try {
				frontmatter = parseYaml(fmMatch[1]);
			} catch {
				frontmatter = undefined;
			}
		}
		const body = fmMatch ? content.slice(fmMatch[0].length) : content;
		const links = [];
		const embeds = [];
		const linkRe = /(!)?\[\[([^|\]#^]+)(?:[#^][^|\]]*)?(?:\|[^\]]+)?\]\]/g;
		let m;
		while ((m = linkRe.exec(body)) !== null) {
			if (m[1] === "!") embeds.push({ link: m[2].trim() });
			else links.push({ link: m[2].trim() });
		}
		const tags = [];
		const tagRe = /(?:^|\s)(#[\p{L}\p{N}_/-]+)/gu;
		while ((m = tagRe.exec(body)) !== null) {
			tags.push({ tag: m[1] });
		}
		return { frontmatter, links, embeds, tags };
	};

	const app = {
		vault: {
			getAbstractFileByPath(p) {
				const np = normalizePath(p);
				if (files.has(np)) return files.get(np).file;
				if (folders.has(np)) return folders.get(np);
				return null;
			},
			getFiles() {
				return Array.from(files.values()).map((e) => e.file);
			},
			getMarkdownFiles() {
				return Array.from(files.values())
					.map((e) => e.file)
					.filter((f) => f.extension === "md");
			},
			async createFolder(p) {
				const np = normalizePath(p);
				if (!folders.has(np)) folders.set(np, new TFolder(np));
			},
			async create(p, content) {
				const np = normalizePath(p);
				const file = new TFile(np);
				files.set(np, { file, content });
				emitVault("create", file);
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
				emitVault("modify", file);
			},
			async rename(file, newPath) {
				const oldPath = file.path;
				const np = normalizePath(newPath);
				const entry = files.get(oldPath);
				if (!entry) throw new Error(`File not found: ${oldPath}`);
				files.delete(oldPath);
				const moved = new TFile(np);
				files.set(np, { file: moved, content: entry.content });
				file.path = moved.path;
				file.name = moved.name;
				file.basename = moved.basename;
				file.extension = moved.extension;
				emitVault("rename", moved, oldPath);
			},
			async delete(file) {
				files.delete(file.path);
				emitVault("delete", file);
			},
			async trash(file) {
				files.delete(file.path);
				emitVault("delete", file);
			},
			on(event, cb) {
				if (!vaultListeners.has(event)) vaultListeners.set(event, new Set());
				vaultListeners.get(event).add(cb);
				return { source: "vault", event, cb };
			},
			offref(ref) {
				if (ref?.source === "vault") {
					vaultListeners.get(ref.event)?.delete(ref.cb);
				}
			},
		},
		metadataCache: {
			resolvedLinks: {},
			getFileCache(file) {
				return buildFileCache(file);
			},
			getFirstLinkpathDest(linkpath, _sourcePath) {
				const clean = normalizePath(linkpath).replace(/\.md$/i, "").toLocaleLowerCase("tr-TR");
				for (const { file } of files.values()) {
					const pathNoExt = file.path.replace(/\.md$/i, "").toLocaleLowerCase("tr-TR");
					if (
						pathNoExt === clean ||
						file.basename.toLocaleLowerCase("tr-TR") === clean
					) {
						return file;
					}
				}
				return null;
			},
			on(event, cb) {
				if (!cacheListeners.has(event)) cacheListeners.set(event, new Set());
				cacheListeners.get(event).add(cb);
				return { source: "cache", event, cb };
			},
			offref(ref) {
				if (ref?.source === "cache") {
					cacheListeners.get(ref.event)?.delete(ref.cb);
				}
			},
		},
		_files: files,
		_folders: folders,
		_customCaches: customCaches,
	};

	return app;
}

function sendRawHttpRequest({ port, method = "GET", path: reqPath = "/", headers = {}, body = null }) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ hostname: "127.0.0.1", port, method, path: reqPath, headers },
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						// ignore
					}
					resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
				});
			}
		);
		req.on("error", reject);
		if (body !== null) req.write(body);
		req.end();
	});
}

let loaded;
test.before(async () => {
	loaded = await loadPhase2Modules();
	loaded.mod.parser.setYamlSerializer(loaded.mod.obsidianMock.stringifyYaml);
});

test.after(() => {
	if (loaded?.tmpDir) {
		fs.rmSync(loaded.tmpDir, { recursive: true, force: true });
	}
});

// ============================================================================
// 1. Bilingual EN + TR Format Presets (Briefing, Study Guide, FAQ, Timeline, Chat)
// ============================================================================
test("Format Preset: Study Guide (TR + EN) Quiz+Answer Key number pairing, Glossary, callouts vs srs", () => {
	const { parseIngestPayload } = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const trStudyGuide = [
		"# Dağıtık Sistemler Çalışma Rehberi",
		"Bu rehber uzlaşı protokollerini kapsar.",
		"",
		"## Kısa Sınav",
		"1. CAP teoremi hangi üç özelliği tanımlar?",
		"2. Raft protokolünde lider seçimi nasıl tetiklenir?",
		"",
		"## Cevap Anahtarı",
		"1. Tutarlılık, erişilebilirlik ve bölünme toleransı.",
		"2. Takipçi düğümün seçim zaman aşımı (election timeout) dolduğunda aday olur.",
		"",
		"## Terimler Sözlüğü",
		"- **Quorum**: Bir kararın onaylanması için gereken minimum düğüm çoğunluğu.",
		"- **Split Brain**: Ağ bölünmesinde iki ayrı liderin aynı anda oluşması durumu.",
	].join("\n");

	// Auto-detect + Callouts mode
	const calloutRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: trStudyGuide },
		{ ...DEFAULT_SETTINGS, studyOutputFormat: "callouts" }
	);
	assert.equal(calloutRes.strategyUsed, "study_guide");
	assert.equal(calloutRes.sourceType, "study_guide");
	assert.equal(calloutRes.parentTitle, "Dağıtık Sistemler Çalışma Rehberi");
	// 1 paired Quiz note + 2 atomic Glossary notes = 3 notes (Answer Key consumed!)
	assert.equal(calloutRes.notes.length, 3);
	const quizNote = calloutRes.notes[0];
	assert.ok(quizNote.noteBody.includes("> [!question]- 1. CAP teoremi"));
	assert.ok(quizNote.noteBody.includes("> Tutarlılık, erişilebilirlik ve bölünme toleransı."));
	assert.ok(quizNote.noteBody.includes("> [!question]- 2. Raft protokolünde"));
	assert.equal(calloutRes.notes[1].cleanTitle, "Quorum");
	assert.equal(calloutRes.notes[2].cleanTitle, "Split Brain");

	// SRS Flashcards mode
	const srsRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: trStudyGuide, splitMode: "study_guide" },
		{ ...DEFAULT_SETTINGS, studyOutputFormat: "srs" }
	);
	assert.ok(srsRes.notes[0].noteBody.includes("CAP teoremi hangi üç özelliği tanımlar? :: Tutarlılık"));
	assert.ok(srsRes.notes[0].noteBody.includes("#flashcards"));
	assert.ok(srsRes.notes[0].tags.includes("flashcards"));
});

test("Format Preset: Briefing Doc (H3 wrapper unwrapping + preamble) & FAQ / SSS", () => {
	const { parseIngestPayload } = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const briefing = [
		"# Yönetici Özeti: Yapay Zeka Güvenliği",
		"Temel bulgular ve stratejik özet.",
		"",
		"## Ana Temalar",
		"### Hizalama Problemi",
		"Modellerin insan değerleriyle uyumlu hale getirilmesi kritik önem taşır.",
		"### Yorumlanabilirlik",
		"Mekanistik yorumlanabilirlik iç temsilleri incelemeyi hedefler.",
	].join("\n");

	const briefRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: briefing },
		DEFAULT_SETTINGS
	);
	assert.equal(briefRes.strategyUsed, "briefing");
	assert.equal(briefRes.parentTitle, "Yönetici Özeti: Yapay Zeka Güvenliği");
	assert.ok(briefRes.preamble?.includes("Temel bulgular"));
	assert.equal(briefRes.notes.length, 2);
	assert.equal(briefRes.notes[0].cleanTitle, "Hizalama Problemi");
	assert.equal(briefRes.notes[1].cleanTitle, "Yorumlanabilirlik");

	const faqTr = [
		"# Sıkça Sorulan Sorular",
		"**S1:** NotebookLM nedir?",
		"**C1:** Google'ın kaynak temelli araştırma asistanıdır.",
		"**S2:** Obsidian ile nasıl entegre edilir?",
		"**C2:** Yerel HTTP sunucusu, pano veya Drop Folder ile.",
	].join("\n");

	const faqRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: faqTr },
		{ ...DEFAULT_SETTINGS, studyOutputFormat: "callouts" }
	);
	assert.equal(faqRes.strategyUsed, "faq");
	assert.equal(faqRes.notes.length, 2);
	assert.equal(faqRes.notes[0].question, "NotebookLM nedir?");
	assert.ok(faqRes.notes[0].noteBody.includes("> [!question]- NotebookLM nedir?"));
	assert.ok(faqRes.notes[0].fullContent.includes("question:"));
});

test("Format Preset: Timeline (EN+TR dates, timeline_date, prev/next links) & Chat Q&A", () => {
	const { parseIngestPayload } = loaded.mod.parser;
	const { DEFAULT_SETTINGS } = loaded.mod.types;

	const timeline = [
		"# Bilgisayar Tarihi Zaman Çizelgesi",
		"- **1936**: Alan Turing evrensel Turing makinesini tanımladı.",
		"- **15 Mart 1989**: Tim Berners-Lee World Wide Web önerisini sundu.",
		"- **2017**: Transformer mimarisi Attention Is All You Need ile tanıtıldı.",
	].join("\n");

	const tlRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: timeline },
		DEFAULT_SETTINGS
	);
	assert.equal(tlRes.strategyUsed, "timeline");
	assert.equal(tlRes.notes.length, 3);
	assert.equal(tlRes.notes[0].timelineDate, "1936");
	assert.equal(tlRes.notes[1].timelineDate, "15 Mart 1989");
	assert.equal(tlRes.notes[2].timelineDate, "2017");
	assert.equal(tlRes.notes[0].prevNote, undefined);
	assert.equal(tlRes.notes[0].nextNote, `[[${tlRes.notes[1].safeFileName}]]`);
	assert.equal(tlRes.notes[1].prevNote, `[[${tlRes.notes[0].safeFileName}]]`);
	assert.equal(tlRes.notes[1].nextNote, `[[${tlRes.notes[2].safeFileName}]]`);
	assert.ok(tlRes.notes[1].fullContent.includes("timeline_date:"));
	assert.ok(tlRes.notes[1].fullContent.includes("prev:"));
	assert.ok(tlRes.notes[1].fullContent.includes("next:"));

	const chat = [
		"# Araştırma Sohbeti",
		"Kullanıcı: RAG mimarisinin temel avantajı nedir?",
		"NotebookLM: Dış bilgi tabanından gerçek zamanlı veri çekerek halüsinasyonu azaltır.",
		"Kullanıcı: Vektör veritabanı şart mıdır?",
		"NotebookLM: Hayır, BM25 gibi sözcüksel arama veya hibrit arama da kullanılabilir.",
	].join("\n");

	const chatRes = parseIngestPayload(
		{ schemaVersion: 1, transport: "modal", rawMarkdown: chat },
		DEFAULT_SETTINGS
	);
	assert.equal(chatRes.strategyUsed, "chat");
	assert.equal(chatRes.notes.length, 2);
	assert.equal(chatRes.notes[0].question, "RAG mimarisinin temel avantajı nedir?");
	assert.ok(chatRes.notes[0].fullContent.includes("question:"));
	assert.ok(chatRes.notes[1].noteBody.includes("BM25"));
});

// ============================================================================
// 2. VaultLinker & Prompt Vocab Injection
// ============================================================================
test("VaultLinker: canonicalize links, Turkish apostrophe/suffix & stopword guards, masking, cap 6, vocab injection", () => {
	const { VaultLinker } = loaded.mod.vaultLinker;
	const { getPromptText } = loaded.mod.prompts;

	const entries = [
		{ path: "Concepts/Makine Öğrenmesi.md", basename: "Makine Öğrenmesi", aliases: ["Machine Learning"], normalizedTerms: ["makine öğrenmesi", "machine learning"], score: 12, isMoc: false },
		{ path: "Concepts/Obsidian.md", basename: "Obsidian", aliases: [], normalizedTerms: ["obsidian"], score: 10, isMoc: false },
		{ path: "Concepts/LLM.md", basename: "LLM", aliases: [], normalizedTerms: ["llm"], score: 9, isMoc: false },
		{ path: "Concepts/RAG.md", basename: "RAG", aliases: [], normalizedTerms: ["rag"], score: 8, isMoc: false },
		{ path: "Concepts/AI.md", basename: "AI", aliases: [], normalizedTerms: ["ai"], score: 7, isMoc: false }, // too short (<3 acronym)
		{ path: "Concepts/bilgi.md", basename: "bilgi", aliases: [], normalizedTerms: ["bilgi"], score: 7, isMoc: false }, // TR stopword
		{ path: "Concepts/note.md", basename: "note", aliases: [], normalizedTerms: ["note"], score: 7, isMoc: false }, // EN stopword
		{ path: "Concepts/İstanbul.md", basename: "İstanbul", aliases: [], normalizedTerms: ["istanbul"], score: 6, isMoc: false },
		{ path: "Concepts/Kubernetes.md", basename: "Kubernetes", aliases: [], normalizedTerms: ["kubernetes"], score: 5, isMoc: false },
		{ path: "Concepts/GraphQL.md", basename: "GraphQL", aliases: [], normalizedTerms: ["graphql"], score: 4, isMoc: false },
		{ path: "Concepts/Terraform.md", basename: "Terraform", aliases: [], normalizedTerms: ["terraform"], score: 3, isMoc: false },
		{ path: "Concepts/PostgreSQL.md", basename: "PostgreSQL", aliases: [], normalizedTerms: ["postgresql"], score: 2, isMoc: false },
		{ path: "Concepts/Kafka.md", basename: "Kafka", aliases: [], normalizedTerms: ["kafka"], score: 1, isMoc: false },
	];

	const linker = VaultLinker.fromEntries(entries);

	const body = [
		"Bu notta [[machine learning]] ve Obsidian'da çalışan LLM sistemleri incelenir.",
		"İstanbul'da kurulan Kubernetes, GraphQL, Terraform, PostgreSQL, Kafka ve RAG servisleri kullanılır.",
		"Ayrıca AI, bilgi, note ve küçük harfli rag kelimesi eşleşmemelidir.",
		"Kod bloğu ve matematik korunmalı: `[[machine learning]]` ve $RAG + LLM$.",
		"```ts",
		"const x = 'Obsidian';",
		"```",
		"",
		"[^1]: Kaynak 1",
	].join("\n");

	const enriched = linker.enrichNoteLinks(body, "Self Note", {
		enableCanonicalize: true,
		enableRelatedNotesSection: true,
		relatedNotesHeading: "İlgili Kasa Notları",
		enableInlineAutoLink: true,
		maxRelatedNotes: 6,
	});

	// 1. Canonicalized [[machine learning]] outside code, preserved inside inline code
	assert.ok(enriched.body.includes("[[Makine Öğrenmesi|machine learning]]"));
	assert.ok(enriched.body.includes("`[[machine learning]]`"));
	assert.ok(enriched.body.includes("$RAG + LLM$"));

	// 2. Turkish apostrophe inline linking produces [[Obsidian]]'da
	assert.ok(enriched.body.includes("[[Obsidian]]'da"), "Expected idiomatic Turkish [[Obsidian]]'da");

	// 3. Anti-noise guards: AI, bilgi, note excluded; relatedNotes capped at 6
	assert.equal(enriched.relatedNotes.length, 6, "Related notes must be capped at 6");
	assert.ok(!enriched.relatedNotes.includes("AI"));
	assert.ok(!enriched.relatedNotes.includes("bilgi"));
	assert.ok(!enriched.relatedNotes.includes("note"));
	assert.ok(!enriched.relatedNotes.includes("Makine Öğrenmesi"), "Already linked target must not repeat in Related Notes");

	// 4. Related notes section inserted BEFORE trailing footnote block
	const relIdx = enriched.body.indexOf("## İlgili Kasa Notları");
	const fnIdx = enriched.body.indexOf("[^1]: Kaynak 1");
	assert.ok(relIdx > 0 && fnIdx > relIdx, "Related Notes section must appear before trailing footnotes");

	// 5. Lowercase `rag` alone should NOT match uppercase acronym `RAG`
	const lowercaseOnly = linker.enrichNoteLinks("A dirty rag was on the table.", "Cleaning");
	assert.deepEqual(lowercaseOnly.relatedNotes, []);

	// 6. Prompt Vocab Injection (TR + EN)
	const topConcepts = linker.getTopVaultConcepts(5);
	assert.ok(topConcepts.includes("Makine Öğrenmesi"));
	const trPrompt = getPromptText("atomic-zettels", "tr", topConcepts);
	assert.ok(trPrompt.includes("MEVCUT KASA KAVRAMLARI"));
	assert.ok(trPrompt.includes("[[Makine Öğrenmesi]]"));
	const enPrompt = getPromptText("atomic-zettels", "en", topConcepts);
	assert.ok(enPrompt.includes("EXISTING VAULT CONCEPTS"));
});

// ============================================================================
// 3. BundleExporter: Folder / MOC (1-hop) / Tag, Cycle Guard, Stripping, Chunking
// ============================================================================
test("BundleExporter: Folder/MOC/Tag, circular embed protection, comment/dataview strip, multi-part chunking", async () => {
	const { BundleExporter } = loaded.mod.bundler;
	const app = createRichMockApp(loaded.mod.obsidianMock);

	await app.vault.create(
		"Notes/MOC.md",
		[
			"---",
			"tags: [research, moc]",
			"nlm_hash: abc123456789",
			"import_batch: 2026-12-07T10-00",
			"---",
			"# Research MOC",
			"Links to [[Alpha]] and [[Beta]].",
			"%%secret private comment%%",
			"```dataview",
			"TABLE status FROM #research",
			"```",
			"```js",
			"const keepMe = 42;",
			"```",
		].join("\n")
	);
	await app.vault.create(
		"Notes/Alpha.md",
		"---\ntags: [research/ai]\n---\n# Alpha\nAlpha embeds Beta:\n![[Beta]]\n" + "word ".repeat(350)
	);
	await app.vault.create(
		"Notes/Beta.md",
		"# Beta\nBeta circularly embeds Alpha:\n![[Alpha]]\n" + "term ".repeat(350)
	);
	await app.vault.create("Notes/_drop/IgnoreMe.md", "# Should be excluded from folder bundle");
	await app.vault.create("Notes/_exports/OldBundle.md", "# Also excluded");

	const exporter = new BundleExporter(app);

	// 1. Folder bundle excludes _drop and _exports, expands embeds with circular guard, strips comments/dataview/noisy YAML
	const folderRes = await exporter.buildBundle({
		sourceType: "folder",
		target: "Notes",
		maxWordsPerPart: 500, // forces multi-part split!
	});
	assert.equal(folderRes.totalNotes, 3);
	assert.equal(folderRes.skippedPaths.length, 2);
	assert.ok(folderRes.parts.length >= 2, `Expected multi-part chunking, got ${folderRes.parts.length} part(s)`);
	const allContent = folderRes.parts.map((p) => p.content).join("\n");
	assert.ok(allContent.includes("# Source Note: MOC"));
	assert.ok(!allContent.includes("secret private comment"), "%%comments%% must be stripped");
	assert.ok(!allContent.includes("TABLE status FROM"), "dataview blocks must be stripped");
	assert.ok(!allContent.includes("nlm_hash"), "Noisy frontmatter keys must be stripped");
	assert.ok(allContent.includes("const keepMe = 42;"), "Normal code fences must be preserved");
	assert.ok(
		allContent.includes("*[Circular embed skipped: Alpha]*"),
		"Circular ![[Alpha]] -> ![[Beta]] -> ![[Alpha]] must be caught safely"
	);

	// 2. MOC 1-hop bundle
	const mocRes = await exporter.buildBundle({
		sourceType: "moc",
		target: "Notes/MOC.md",
	});
	assert.equal(mocRes.totalNotes, 3);

	// 3. Tag bundle (matches nested #research/ai too!)
	const tagRes = await exporter.buildBundle({
		sourceType: "tag",
		target: "#research",
	});
	assert.equal(tagRes.totalNotes, 2);

	// 4. Save bundle to vault
	const saved = await exporter.saveBundleToVault(folderRes, "01_Inbox/NotebookLM/_exports");
	assert.equal(saved.length, folderRes.parts.length);
	assert.ok(app._files.has(saved[0]));
});

// ============================================================================
// 4. DropFolderWatcher: .nlm.json & .md, _processed/, _failed/, loop guard
// ============================================================================
test("DropFolderWatcher: .nlm.json/.md ingest, _processed/ archival, _failed/ errors & loop guard", async () => {
	const { DropFolderWatcher, isEligibleDropFile } = loaded.mod.dropWatcher;
	const app = createRichMockApp(loaded.mod.obsidianMock);
	const dropDir = "01_Inbox/NotebookLM/_drop";

	// Eligibility & loop-prevention checks
	assert.equal(isEligibleDropFile(`${dropDir}/batch.nlm.json`, dropDir), true);
	assert.equal(isEligibleDropFile(`${dropDir}/notes.md`, dropDir), true);
	assert.equal(isEligibleDropFile(`${dropDir}/_processed/2026_notes.md`, dropDir), false);
	assert.equal(isEligibleDropFile(`${dropDir}/_failed/bad.nlm.json`, dropDir), false);
	assert.equal(isEligibleDropFile(`${dropDir}/.DS_Store`, dropDir), false);
	assert.equal(isEligibleDropFile(`${dropDir}/image.png`, dropDir), false);

	const ingestedPayloads = [];
	const notices = [];

	const watcher = new DropFolderWatcher(
		app,
		{
			onIngest: async (payload) => {
				ingestedPayloads.push(payload);
				return { statusCode: 200, body: { status: "imported", created: 1 } };
			},
		},
		{
			debounceMs: 25,
			notify: (msg) => notices.push(msg),
		}
	);

	await app.vault.create(
		`${dropDir}/valid.nlm.json`,
		JSON.stringify({
			schemaVersion: 1,
			notebookTitle: "JSON Notebook",
			rawMarkdown: "# From JSON\nContent here.",
		})
	);
	await app.vault.create(
		`${dropDir}/Research_Summary.md`,
		"---\nsource_notebook: MD Notebook\nsource_type: briefing\n---\n# Title\nBody text."
	);
	await app.vault.create(`${dropDir}/broken.nlm.json`, "{ malformed json");

	watcher.start({
		enableDropWatcher: true,
		dropFolderPath: dropDir,
		archiveProcessedDrops: true,
	});

	const scan = await watcher.scanExistingFiles();
	assert.equal(scan.processed, 2);
	assert.equal(scan.failed, 1);
	assert.equal(ingestedPayloads.length, 2);
	assert.equal(ingestedPayloads[0].transport, "drop-folder");
	assert.equal(ingestedPayloads[1].notebookTitle, "JSON Notebook");

	const allPaths = Array.from(app._files.keys());
	assert.equal(
		allPaths.filter((p) => p.startsWith(`${dropDir}/_processed/`)).length,
		2,
		"Processed files should be archived to _processed/"
	);
	assert.equal(
		allPaths.filter((p) => p.startsWith(`${dropDir}/_failed/`)).length,
		1,
		"Malformed JSON should be moved to _failed/"
	);
	assert.ok(notices.length >= 1, "Failed drop file must trigger a Notice");

	// Re-scanning after archival must NOT re-ingest anything (zero loops!)
	const rescan = await watcher.scanExistingFiles();
	assert.deepEqual(rescan, { processed: 0, failed: 0, skipped: 0 });

	// Test delete mode (`archiveProcessedDrops: false`) via debounced create event
	watcher.updateSettings({
		enableDropWatcher: true,
		dropFolderPath: dropDir,
		archiveProcessedDrops: false,
	});
	await app.vault.create(`${dropDir}/ephemeral.md`, "# Ephemeral\nAuto deleted after ingest.");
	await new Promise((r) => setTimeout(r, 90));
	assert.equal(app._files.has(`${dropDir}/ephemeral.md`), false);
	assert.equal(ingestedPayloads.length, 3);

	watcher.stop();
});

// ============================================================================
// 5. LocalIngestServer Extension Origins + Phase 2 Split Modes + Protocol Params
// ============================================================================
test("LocalIngestServer accepts chrome-extension/moz-extension & Phase 2 splitModes, rejects web CSRF", async () => {
	const { LocalIngestServer, generateAuthToken } = loaded.mod.ingestServer;
	const { parseProtocolParams } = loaded.mod.clipboard;
	const token = generateAuthToken(32);

	const server = new LocalIngestServer(
		{
			onIngest: async (payload) => ({
				statusCode: 200,
				body: { status: "imported", noteCount: 1, batchId: payload.splitMode },
			}),
			getVersion: () => "2.1.0",
			getAuthToken: () => token,
		},
		{ httpModule: http, isDesktop: true }
	);

	assert.equal(await server.start(0), true);
	const port = server.getPort();

	try {
		// Chrome & Firefox extension origins accepted with zero wildcard CORS
		const chromeOk = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				schemaVersion: 1,
				transport: "extension",
				splitMode: "study_guide",
				rawMarkdown: "# Study Guide\n## Quiz\n1. Q?\n## Answer Key\n1. A.",
			}),
		});
		assert.equal(chromeOk.statusCode, 200);
		assert.equal(chromeOk.headers["access-control-allow-origin"], undefined);

		const mozOk = await sendRawHttpRequest({
			port,
			method: "GET",
			path: "/health",
			headers: {
				Origin: "moz-extension://12345678-1234-1234-1234-123456789abc",
				Authorization: `Bearer ${token}`,
			},
		});
		assert.equal(mozOk.statusCode, 200);

		// Web CSRF origins blocked with 403
		for (const evilOrigin of ["https://evil.example", "http://evil.example", "null"]) {
			const blocked = await sendRawHttpRequest({
				port,
				method: "POST",
				path: "/ingest",
				headers: {
					Origin: evilOrigin,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1, rawMarkdown: "# X" }),
			});
			assert.equal(blocked.statusCode, 403, `Origin ${evilOrigin} must be rejected`);
		}
	} finally {
		await server.stop();
	}

	// Protocol URI parser should accept Phase 2 splitMode presets too
	const proto = parseProtocolParams({
		source: "clipboard",
		splitMode: "study_guide",
	});
	assert.equal(proto.splitMode, "study_guide", "obsidian:// protocol handler must accept Phase 2 splitMode values");
});

// ============================================================================
// 6. MV3 Companion Extension Audit + v2.1.0 Metadata & Mobile Safety Audit
// ============================================================================
test("MV3 Extension schema, JS syntax, popup DOM bindings, and v2.1.0 mobile-safe main.js audit", () => {
	const pluginManifest = JSON.parse(
		fs.readFileSync(path.join(ROOT_DIR, "manifest.json"), "utf8")
	);
	const pkg = JSON.parse(
		fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")
	);
	assert.equal(pluginManifest.version, "2.1.0");
	assert.equal(pluginManifest.isDesktopOnly, false);
	assert.equal(pkg.version, "2.1.0");

	const extDir = path.join(ROOT_DIR, "extension");
	const extManifest = JSON.parse(
		fs.readFileSync(path.join(extDir, "manifest.json"), "utf8")
	);
	assert.equal(extManifest.manifest_version, 3);
	assert.equal(extManifest.version, "2.1.0");
	assert.equal(extManifest.background?.service_worker, "background.js");
	assert.equal(extManifest.action?.default_popup, "popup.html");
	assert.ok(extManifest.host_permissions.includes("http://127.0.0.1/*"));
	assert.ok(extManifest.host_permissions.includes("https://notebooklm.google.com/*"));

	for (const rel of [
		"manifest.json",
		"background.js",
		"content.js",
		"content.css",
		"popup.html",
		"popup.js",
		"README.md",
	]) {
		assert.ok(fs.existsSync(path.join(extDir, rel)), `Missing extension/${rel}`);
	}

	// Verify zero syntax errors in extension JS files via `node --check`
	for (const jsFile of ["background.js", "content.js", "popup.js"]) {
		execFileSync(process.execPath, ["--check", path.join(extDir, jsFile)], {
			stdio: "pipe",
		});
	}

	// Verify all DOM IDs queried by popup.js exist in popup.html
	const popupHtml = fs.readFileSync(path.join(extDir, "popup.html"), "utf8");
	const popupJs = fs.readFileSync(path.join(extDir, "popup.js"), "utf8");
	const idRe = /getElementById\(\s*["']([^"']+)["']\s*\)/g;
	let m;
	while ((m = idRe.exec(popupJs)) !== null) {
		assert.ok(
			popupHtml.includes(`id="${m[1]}"`) || popupHtml.includes(`id='${m[1]}'`),
			`popup.html is missing id="${m[1]}" referenced by popup.js`
		);
	}

	// Security least-privilege & sender-context checks for MV3 extension
	assert.equal(extManifest.permissions.includes("scripting"), false);
	assert.equal(extManifest.permissions.includes("clipboardWrite"), false);
	const backgroundJs = fs.readFileSync(path.join(extDir, "background.js"), "utf8");
	assert.ok(backgroundJs.includes("sender.id !== chrome.runtime.id"));
	assert.ok(backgroundJs.includes("!sender.tab"));
});

// ============================================================================
// 7. Security Hardening Regression Tests (Path Traversal & Body Read Timeout)
// ============================================================================
test("Security hardening: rejects path traversal, .obsidian targets, and stalled HTTP bodies (408)", async () => {
	const { LocalIngestServer, generateAuthToken, isSafeVaultFolderPath } = loaded.mod.ingestServer;
	const { parseProtocolParams } = loaded.mod.clipboard;
	const { ensureFolderExists } = loaded.mod.vaultWriter;

	assert.equal(isSafeVaultFolderPath("01_Inbox/NotebookLM"), true);
	assert.equal(isSafeVaultFolderPath("01_Inbox/NotebookLM/_drop"), true);
	assert.equal(isSafeVaultFolderPath("../outside"), false);
	assert.equal(isSafeVaultFolderPath("a/../.obsidian"), false);
	assert.equal(isSafeVaultFolderPath(".obsidian/plugins/notebooklm-importer"), false);
	assert.equal(isSafeVaultFolderPath("C:\\Users\\test"), false);

	assert.equal(parseProtocolParams({ folder: "../../.obsidian" }).folder, undefined);
	assert.equal(parseProtocolParams({ folder: "01_Inbox/Study" }).folder, "01_Inbox/Study");

	const app = createRichMockApp(loaded.mod.obsidianMock);
	await assert.rejects(() => ensureFolderExists(app, "../escape"), /traversal|forbidden/i);
	await assert.rejects(() => ensureFolderExists(app, ".obsidian/plugins"), /traversal|forbidden/i);

	const token = generateAuthToken(32);
	const server = new LocalIngestServer(
		{
			onIngest: async () => ({ statusCode: 200, body: { status: "imported" } }),
			getVersion: () => "2.1.0",
			getAuthToken: () => token,
		},
		{ httpModule: http, isDesktop: true, bodyReadTimeoutMs: 50 }
	);
	assert.equal(await server.start(0), true);
	const port = server.getPort();

	try {
		for (const badFolder of ["../outside", ".obsidian/plugins/notebooklm-importer"]) {
			const res = await sendRawHttpRequest({
				port,
				method: "POST",
				path: "/ingest",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					schemaVersion: 1,
					rawMarkdown: "# Safe\nBody",
					targetFolder: badFolder,
				}),
			});
			assert.equal(res.statusCode, 400, `targetFolder "${badFolder}" must be rejected with 400`);
		}

		// Valid targetFolder succeeds
		const okRes = await sendRawHttpRequest({
			port,
			method: "POST",
			path: "/ingest",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				schemaVersion: 1,
				rawMarkdown: "# Safe\nBody",
				targetFolder: "01_Inbox/NotebookLM",
			}),
		});
		assert.equal(okRes.statusCode, 200);

		// Stalled body without completion returns 408 Request Timeout
		const timeoutStatus = await new Promise((resolve, reject) => {
			const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
				socket.write(
					`POST /ingest HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"schemaVersion":1`
				);
			});
			let raw = "";
			socket.on("data", (chunk) => {
				raw += chunk.toString("utf8");
				const line = raw.split("\r\n")[0] || "";
				const match = line.match(/HTTP\/\d\.\d\s+(\d+)/);
				if (match) {
					socket.destroy();
					resolve(Number.parseInt(match[1], 10));
				}
			});
			socket.on("error", reject);
		});
		assert.equal(timeoutStatus, 408);
	} finally {
		await server.stop();
	}
});
