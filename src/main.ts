import {
	Menu,
	Notice,
	ObsidianProtocolData,
	Platform,
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	stringifyYaml,
} from "obsidian";
import { BundleExporter } from "./bundler";
import {
	buildClipboardIngestPayload,
	convertHtmlToMarkdown,
	parseProtocolParams,
	readClipboardContent,
	shouldPreferHtml,
} from "./clipboard";
import { DropFolderWatcher } from "./dropWatcher";
import { LocalIngestServer, generateAuthToken } from "./ingestServer";
import {
	computeNlmHash,
	mergeParsedNotes,
	parseIngestPayload,
	rebuildNoteWithEdits,
	setYamlSerializer,
	splitParsedNoteAtLine,
	updateParsedNoteBody,
} from "./parser";
import {
	BatchUndoRecord,
	BundleOptions,
	BundleResult,
	DEFAULT_SETTINGS,
	DropScanResult,
	ImportMode,
	IngestHttpResponse,
	IngestPayload,
	NotebookLMImporterSettings,
	ParsedNote,
	SplitResult,
} from "./types";
import {
	NotebookLMBundleModal,
	NotebookLMImportModal,
	NotebookLMPluginHost,
	NotebookLMPromptModal,
	NotebookLMSettingTab,
} from "./ui";
import { VaultLinker } from "./vaultLinker";
import {
	inspectCollisions,
	showImportSummaryNotice,
	undoLastImportBatch,
	writeImportBatch,
} from "./vaultWriter";

export default class NotebookLMImporterPlugin
	extends Plugin
	implements NotebookLMPluginHost
{
	settings: NotebookLMImporterSettings = { ...DEFAULT_SETTINGS };
	private lastUndoBatch: BatchUndoRecord | null = null;
	private ingestServer: LocalIngestServer | null = null;
	private vaultLinker: VaultLinker | null = null;
	private dropWatcher: DropFolderWatcher | null = null;
	private bundleExporter: BundleExporter | null = null;

	async onload(): Promise<void> {
		setYamlSerializer(stringifyYaml);
		await this.loadSettings();

		// Initialize Phase 2 services (all 100% mobile-safe)
		this.vaultLinker = new VaultLinker(this.app, {
			mocPrefix: this.settings.mocPrefix,
			excludeFolders: [
				this.settings.dropFolderPath,
				this.settings.bundleExportFolder,
			],
		});
		this.vaultLinker.start();

		this.bundleExporter = new BundleExporter(this.app);

		this.dropWatcher = new DropFolderWatcher(this.app, {
			onIngest: async (payload: IngestPayload) =>
				this.executeIngest(payload, true),
		});

		// Ribbon icon opens the interactive Import & Dry-Run Preview Modal
		this.addRibbonIcon(
			"book-open",
			"Open NotebookLM Import Modal",
			() => {
				new NotebookLMImportModal(this.app, this).open();
			}
		);

		// Command 1: HTML-aware Clipboard Import
		this.addCommand({
			id: "import-notebooklm-from-clipboard",
			name: "Import NotebookLM Notes from Clipboard",
			callback: async () => {
				await this.importFromClipboard();
			},
		});

		// Command 2: Open Import & Dry-Run Preview Modal
		this.addCommand({
			id: "open-notebooklm-import-modal",
			name: "Open NotebookLM Import Modal",
			callback: () => {
				new NotebookLMImportModal(this.app, this).open();
			},
		});

		// Command 3: Copy NotebookLM Prompt Preset (TR / EN + Vault Vocab)
		this.addCommand({
			id: "copy-notebooklm-prompt-preset",
			name: "Copy NotebookLM Prompt Preset",
			callback: () => {
				new NotebookLMPromptModal(this.app, this).open();
			},
		});

		// Command 4: Undo Last Import Batch
		this.addCommand({
			id: "undo-last-notebooklm-import",
			name: "Undo Last NotebookLM Import Batch",
			callback: async () => {
				await this.undoLastImport();
			},
		});

		// Command 5: Two-Way Bundle Exporter ("Bundle for NotebookLM")
		this.addCommand({
			id: "bundle-for-notebooklm",
			name: "Bundle for NotebookLM (Export Folder / MOC / Tag)",
			callback: () => {
				new NotebookLMBundleModal(this.app, this).open();
			},
		});

		// Command 6: Manual Drop-Folder Scan
		this.addCommand({
			id: "scan-notebooklm-drop-folder",
			name: "Scan NotebookLM Drop Folder Now",
			callback: async () => {
				const result = await this.scanDropFolderNow();
				new Notice(
					`NotebookLM Drop Scan: ${result.processed} processed, ${result.skipped} skipped, ${result.failed} failed.`,
					5000
				);
			},
		});

		// File Explorer context menu: Bundle folder or MOC/note for NotebookLM
		this.registerEvent(
			this.app.workspace.on(
				"file-menu",
				(menu: Menu, file: TAbstractFile) => {
					if (file instanceof TFolder) {
						menu.addItem((item) =>
							item
								.setTitle("Bundle folder for NotebookLM")
								.setIcon("book-open")
								.onClick(() => {
									new NotebookLMBundleModal(this.app, this, {
										sourceType: "folder",
										target: file.path,
									}).open();
								})
						);
					} else if (
						file instanceof TFile &&
						file.extension.toLowerCase() === "md"
					) {
						menu.addItem((item) =>
							item
								.setTitle("Bundle note / MOC for NotebookLM")
								.setIcon("book-open")
								.onClick(() => {
									new NotebookLMBundleModal(this.app, this, {
										sourceType: "moc",
										target: file.path,
									}).open();
								})
						);
					}
				}
			)
		);

		// Protocol Handler: obsidian://notebooklm-import?source=clipboard&...
		this.registerObsidianProtocolHandler(
			"notebooklm-import",
			async (params: ObsidianProtocolData) => {
				await this.handleProtocolImport(params);
			}
		);

		// Settings Tab
		this.addSettingTab(new NotebookLMSettingTab(this.app, this));

		// Desktop-only opt-in Localhost HTTP Ingest Server
		this.ingestServer = new LocalIngestServer({
			onIngest: async (payload: IngestPayload) =>
				this.handleHttpIngest(payload),
			getVersion: () => this.manifest.version,
			getAuthToken: () => this.settings.httpAuthToken,
		});

		if (Platform.isDesktopApp && this.settings.httpServerEnabled) {
			await this.syncHttpServer();
		}

		// Start Drop-Folder Watcher when enabled (mobile-safe, vault API only)
		if (this.settings.enableDropWatcher) {
			this.dropWatcher.start(this.settings);
			this.app.workspace.onLayoutReady(() => {
				if (this.settings.enableDropWatcher && this.dropWatcher) {
					void this.dropWatcher.scanExistingFiles();
				}
			});
		}
	}

	onunload(): void {
		setYamlSerializer(null);
		if (this.vaultLinker) {
			this.vaultLinker.stop();
			this.vaultLinker = null;
		}
		if (this.dropWatcher) {
			this.dropWatcher.stop();
			this.dropWatcher = null;
		}
		this.bundleExporter = null;
		if (this.ingestServer) {
			void this.ingestServer.stop();
			this.ingestServer = null;
		}
	}

	async loadSettings(): Promise<void> {
		const loaded = (await this.loadData()) as Partial<
			NotebookLMImporterSettings
		> | null;

		if (!loaded || Object.keys(loaded).length === 0) {
			// Fresh install: use v2.1 defaults (autoExtractWikiLinks: false)
			this.settings = { ...DEFAULT_SETTINGS };
		} else if (!loaded.settingsVersion || loaded.settingsVersion < 2) {
			// Migrate v1.0.0 user settings, preserving existing autoExtractWikiLinks preference
			const preservedWikiLinks =
				typeof loaded.autoExtractWikiLinks === "boolean"
					? loaded.autoExtractWikiLinks
					: true;

			this.settings = {
				...DEFAULT_SETTINGS,
				...loaded,
				autoExtractWikiLinks: preservedWikiLinks,
				settingsVersion: 3,
			};
			await this.saveData(this.settings);
		} else if (loaded.settingsVersion < 3) {
			// Migrate v2.0.0 -> v2.1.0 preserving all existing preferences
			this.settings = {
				...DEFAULT_SETTINGS,
				...loaded,
				settingsVersion: 3,
			};
			await this.saveData(this.settings);
		} else {
			this.settings = {
				...DEFAULT_SETTINGS,
				...loaded,
			};
		}

		// Ensure a secure Bearer token exists when HTTP server is enabled
		if (this.settings.httpServerEnabled && !this.settings.httpAuthToken) {
			try {
				this.settings.httpAuthToken = generateAuthToken();
				await this.saveData(this.settings);
			} catch (err) {
				console.error(
					"NotebookLM Importer - Token generation error:",
					err
				);
			}
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		if (this.dropWatcher) {
			this.dropWatcher.updateSettings(this.settings);
		}
	}

	/**
	 * Normalizes an incoming IngestPayload (converting HTML -> Markdown with KaTeX
	 * recovery when needed) and clears rawHtml after conversion to prevent duplicate work.
	 */
	private normalizePayloadMarkdown(payload: IngestPayload): IngestPayload {
		const rawMd = payload.rawMarkdown ?? "";
		const rawHtml = payload.rawHtml;

		if (
			rawHtml &&
			(!rawMd.trim() || shouldPreferHtml(rawHtml, rawMd))
		) {
			const converted = convertHtmlToMarkdown(rawHtml);
			if (converted.trim().length > 0) {
				return {
					...payload,
					rawMarkdown: converted,
					rawHtml: undefined,
				};
			}
		}

		return payload;
	}

	parsePayload(
		payload: IngestPayload,
		settingsOverride?: Partial<NotebookLMImporterSettings>
	): SplitResult {
		const normalizedPayload = this.normalizePayloadMarkdown(payload);
		const effectiveSettings: NotebookLMImporterSettings = settingsOverride
			? { ...this.settings, ...settingsOverride }
			: this.settings;

		return parseIngestPayload(normalizedPayload, effectiveSettings);
	}

	rebuildNote(
		note: ParsedNote,
		editedTitle: string,
		editedFileName: string
	): ParsedNote {
		return rebuildNoteWithEdits(note, editedTitle, editedFileName);
	}

	mergeNotes(notes: ParsedNote[], index: number): ParsedNote[] {
		if (index <= 0 || index >= notes.length) {
			return notes;
		}
		const merged = mergeParsedNotes(notes[index - 1], notes[index]);
		const next: ParsedNote[] = [
			...notes.slice(0, index - 1),
			merged,
			...notes.slice(index + 1),
		];
		return next.map((n, idx) => ({ ...n, orderIndex: idx }));
	}

	splitNoteAtLine(
		note: ParsedNote,
		lineIndex: number
	): [ParsedNote, ParsedNote] | null {
		return splitParsedNoteAtLine(note, lineIndex);
	}

	computeBodyHash(body: string): string {
		return computeNlmHash(body);
	}

	async readClipboardPayload(): Promise<IngestPayload | null> {
		const clip = await readClipboardContent();
		if (!clip.markdown.trim() && !clip.rawText.trim()) {
			return null;
		}
		return buildClipboardIngestPayload(clip);
	}

	recordUndoBatch(record: BatchUndoRecord): void {
		this.lastUndoBatch = record;
	}

	hasUndoBatch(): boolean {
		return this.lastUndoBatch !== null;
	}

	async undoLastImport(): Promise<void> {
		if (!this.lastUndoBatch) {
			new Notice("NotebookLM Importer: No recent import batch to undo.");
			return;
		}

		const record = this.lastUndoBatch;
		try {
			const result = await undoLastImportBatch(this.app, record);
			this.lastUndoBatch = null;
			const parts: string[] = [];
			if (result.deleted > 0) parts.push(`${result.deleted} deleted`);
			if (result.restored > 0) parts.push(`${result.restored} restored`);
			if (result.errors > 0) parts.push(`${result.errors} errors`);

			new Notice(
				`NotebookLM Importer: Undid batch ${record.batchId} (${
					parts.join(", ") || "no changes"
				}).`,
				5000
			);
		} catch (err) {
			console.error("NotebookLM Importer - Undo error:", err);
			new Notice(
				`NotebookLM Importer: Undo failed (${
					err instanceof Error ? err.message : String(err)
				}).`
			);
		}
	}

	getHttpServerStatus(): { running: boolean; port: number; url: string } {
		const running = this.ingestServer?.isRunning() ?? false;
		const port =
			this.ingestServer?.getPort() ?? this.settings.httpServerPort;
		return {
			running,
			port,
			url: `http://127.0.0.1:${port}`,
		};
	}

	async syncHttpServer(): Promise<void> {
		if (!Platform.isDesktopApp || !this.ingestServer) {
			return;
		}

		if (!this.settings.httpServerEnabled) {
			if (this.ingestServer.isRunning()) {
				await this.ingestServer.stop();
			}
			return;
		}

		if (!this.settings.httpAuthToken) {
			await this.regenerateHttpAuthToken();
		}

		if (
			this.ingestServer.isRunning() &&
			this.ingestServer.getPort() !== this.settings.httpServerPort
		) {
			await this.ingestServer.stop();
		}

		if (!this.ingestServer.isRunning()) {
			const started = await this.ingestServer.start(
				this.settings.httpServerPort
			);
			if (!started) {
				const reason =
					this.ingestServer.getLastError() ?? "Unknown bind error";
				new Notice(
					`NotebookLM Importer: Could not start localhost server on 127.0.0.1:${this.settings.httpServerPort} (${reason}).`,
					6000
				);
			}
		}
	}

	async regenerateHttpAuthToken(): Promise<string> {
		const token = generateAuthToken();
		this.settings.httpAuthToken = token;
		await this.saveSettings();
		return token;
	}

	// --- Phase 2 Power Feature Host Hooks ---

	getPromptVaultConcepts(): string[] {
		if (!this.vaultLinker || !this.settings.enablePromptVocabInjection) {
			return [];
		}
		return this.vaultLinker.getTopVaultConcepts(
			this.settings.promptVocabLimit
		);
	}

	enrichNotesWithVaultLinks(
		notes: ParsedNote[],
		options?: { enableVaultLinking?: boolean }
	): ParsedNote[] {
		const enabled =
			options?.enableVaultLinking ?? this.settings.enableVaultLinking;
		if (!enabled || !this.vaultLinker || notes.length === 0) {
			return notes;
		}

		return notes.map((note) => {
			const enriched = this.vaultLinker!.enrichNoteLinks(
				note.noteBody,
				note.cleanTitle,
				{
					enableCanonicalize: true,
					enableRelatedNotesSection:
						this.settings.enableRelatedNotesSection,
					relatedNotesHeading: this.settings.relatedNotesHeading,
					enableInlineAutoLink: this.settings.enableInlineAutoLink,
				}
			);
			if (enriched.body === note.noteBody) {
				return note;
			}
			return updateParsedNoteBody(note, enriched.body);
		});
	}

	async syncDropWatcher(): Promise<void> {
		if (!this.dropWatcher) {
			return;
		}
		if (this.settings.enableDropWatcher) {
			this.dropWatcher.start(this.settings);
			await this.dropWatcher.scanExistingFiles();
		} else {
			this.dropWatcher.stop();
		}
	}

	async scanDropFolderNow(): Promise<DropScanResult> {
		if (!this.dropWatcher) {
			return { processed: 0, failed: 0, skipped: 0 };
		}
		this.dropWatcher.updateSettings(this.settings);
		return await this.dropWatcher.scanExistingFiles();
	}

	async buildVaultBundle(options: BundleOptions): Promise<BundleResult> {
		if (!this.bundleExporter) {
			this.bundleExporter = new BundleExporter(this.app);
		}
		return await this.bundleExporter.buildBundle({
			...options,
			maxWordsPerPart:
				options.maxWordsPerPart ?? this.settings.bundleMaxWordsPerPart,
		});
	}

	async saveVaultBundle(
		result: BundleResult,
		exportFolder: string
	): Promise<string[]> {
		if (!this.bundleExporter) {
			this.bundleExporter = new BundleExporter(this.app);
		}
		return await this.bundleExporter.saveBundleToVault(
			result,
			exportFolder || this.settings.bundleExportFolder
		);
	}

	listBundleTargets(): {
		folders: string[];
		notes: string[];
		tags: string[];
	} {
		if (!this.bundleExporter) {
			this.bundleExporter = new BundleExporter(this.app);
		}
		return this.bundleExporter.listTargets();
	}

	/**
	 * Reads clipboard content (HTML-aware) and routes through confidence-gated
	 * auto-import or the interactive Dry-Run Preview Modal.
	 */
	async importFromClipboard(
		overrides?: Partial<IngestPayload>
	): Promise<void> {
		try {
			const clip = await readClipboardContent();
			if (!clip.markdown.trim() && !clip.rawText.trim()) {
				new Notice("NotebookLM Importer: Clipboard is empty.");
				return;
			}

			const payload = buildClipboardIngestPayload(clip, {
				...overrides,
				importMode:
					overrides?.importMode ?? this.settings.clipboardDefaultMode,
			});

			await this.executeIngest(payload, false);
		} catch (error) {
			console.error("NotebookLM Importer - Clipboard Error:", error);
			new Notice(
				`NotebookLM Importer: Failed to read clipboard (${
					error instanceof Error ? error.message : String(error)
				}).`
			);
		}
	}

	/**
	 * Handles `obsidian://notebooklm-import?source=clipboard&...` URIs.
	 */
	private async handleProtocolImport(
		params: ObsidianProtocolData
	): Promise<void> {
		const parsed = parseProtocolParams(
			params as Record<string, string | undefined>
		);
		await this.importFromClipboard({
			transport: "uri",
			targetFolder: parsed.folder,
			notebookTitle: parsed.notebook,
			importMode: parsed.mode ?? this.settings.clipboardDefaultMode,
			splitMode: parsed.splitMode,
			artifactType: parsed.artifactType,
		});
	}

	/**
	 * Handles authenticated `POST /ingest` requests from the desktop localhost server.
	 */
	private async handleHttpIngest(
		payload: IngestPayload
	): Promise<IngestHttpResponse> {
		try {
			return await this.executeIngest(payload, true);
		} catch (err) {
			console.error("NotebookLM Importer - HTTP Ingest Error:", err);
			return {
				statusCode: 500,
				body: {
					status: "error",
					error: err instanceof Error ? err.message : String(err),
				},
			};
		}
	}

	/**
	 * Unified ingestion pipeline shared by Clipboard, URI, Drop-Folder Watcher,
	 * and Localhost HTTP. Enforces confidence-gated silent `auto` import vs.
	 * interactive Dry-Run Preview Modal and applies Vault-Aware Linking.
	 */
	private async executeIngest(
		payload: IngestPayload,
		fromExternalTrigger: boolean
	): Promise<IngestHttpResponse> {
		const normalizedPayload = this.normalizePayloadMarkdown(payload);
		const splitResult = this.parsePayload(normalizedPayload);

		if (splitResult.notes.length === 0) {
			if (!fromExternalTrigger) {
				new Notice(
					"NotebookLM Importer: No valid notes found to import."
				);
			}
			return {
				statusCode: 400,
				body: {
					status: "error",
					error: "No valid notes found in payload.",
				},
			};
		}

		const effectiveMode: ImportMode =
			normalizedPayload.importMode ??
			(fromExternalTrigger ? "auto" : this.settings.clipboardDefaultMode);

		const explicitSplitStrategy =
			normalizedPayload.splitMode !== undefined &&
			normalizedPayload.splitMode !== "auto";

		const canAutoImport =
			effectiveMode === "auto" &&
			(splitResult.confidence === "high" || explicitSplitStrategy);

		if (!canAutoImport) {
			new NotebookLMImportModal(
				this.app,
				this,
				normalizedPayload
			).open();
			return {
				statusCode: 202,
				body: {
					status: "preview_opened",
					batchId: splitResult.batchId,
					noteCount: splitResult.notes.length,
				},
			};
		}

		// Apply Vault-Aware Linking before collision inspection & writing
		const enrichedNotes = this.enrichNotesWithVaultLinks(splitResult.notes);
		const enrichedSplitResult: SplitResult = {
			...splitResult,
			notes: enrichedNotes,
		};

		const targetFolder =
			normalizedPayload.targetFolder?.trim() ||
			this.settings.targetFolder ||
			DEFAULT_SETTINGS.targetFolder;

		const previewItems = await inspectCollisions(
			this.app,
			enrichedNotes,
			targetFolder,
			this.settings.duplicateBehavior,
			computeNlmHash
		);

		const { summary, undoRecord } = await writeImportBatch(this.app, {
			items: previewItems,
			splitResult: enrichedSplitResult,
			targetFolder,
			settings: this.settings,
			generateMoc: this.settings.generateBatchMoc,
			mocTitleOverride: normalizedPayload.notebookTitle,
			computeBodyHash: computeNlmHash,
			rebuildNote: (note, title, fileName) =>
				rebuildNoteWithEdits(note, title, fileName),
		});

		this.recordUndoBatch(undoRecord);
		showImportSummaryNotice(this.app, summary, targetFolder);

		return {
			statusCode: 200,
			body: {
				status: "imported",
				batchId: summary.batchId,
				created: summary.created,
				updated: summary.updated,
				skipped: summary.skipped,
				mocPath: summary.mocPath,
				noteCount: enrichedNotes.length,
			},
		};
	}
}
