import {
	App,
	Modal,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
} from "obsidian";
import { PROMPT_PRESETS, copyPromptPreset } from "./prompts";
import {
	BatchUndoRecord,
	BundleOptions,
	BundleResult,
	BundleSourceType,
	CitationMode,
	DEFAULT_SETTINGS,
	DropScanResult,
	DuplicateBehavior,
	ImportMode,
	IngestPayload,
	NotebookLMImporterSettings,
	NoteCollisionStatus,
	ParsedNote,
	PreviewNoteItem,
	PromptLanguage,
	PromptPresetId,
	SplitMode,
	SplitResult,
	StudyOutputFormat,
} from "./types";
import {
	inspectCollisions,
	resolveBatchMocTitle,
	sanitizeVaultFileName,
	showImportSummaryNotice,
	writeImportBatch,
} from "./vaultWriter";

export interface NotebookLMPluginHost {
	app: App;
	settings: NotebookLMImporterSettings;
	saveSettings: () => Promise<void>;
	parsePayload: (
		payload: IngestPayload,
		settingsOverride?: Partial<NotebookLMImporterSettings>
	) => SplitResult;
	rebuildNote: (
		note: ParsedNote,
		editedTitle: string,
		editedFileName: string
	) => ParsedNote;
	mergeNotes: (notes: ParsedNote[], index: number) => ParsedNote[];
	splitNoteAtLine: (
		note: ParsedNote,
		lineIndex: number
	) => [ParsedNote, ParsedNote] | null;
	computeBodyHash: (body: string) => string;
	readClipboardPayload: () => Promise<IngestPayload | null>;
	recordUndoBatch: (record: BatchUndoRecord) => void;
	undoLastImport: () => Promise<void>;
	hasUndoBatch: () => boolean;
	getHttpServerStatus: () => { running: boolean; port: number; url: string };
	syncHttpServer: () => Promise<void>;
	regenerateHttpAuthToken: () => Promise<string>;

	// Phase 2 Power Feature hooks
	getPromptVaultConcepts?: () => string[];
	enrichNotesWithVaultLinks?: (
		notes: ParsedNote[],
		options?: { enableVaultLinking?: boolean }
	) => ParsedNote[];
	syncDropWatcher?: () => Promise<void>;
	scanDropFolderNow?: () => Promise<DropScanResult>;
	buildVaultBundle?: (options: BundleOptions) => Promise<BundleResult>;
	saveVaultBundle?: (
		result: BundleResult,
		exportFolder: string
	) => Promise<string[]>;
	listBundleTargets?: () => {
		folders: string[];
		notes: string[];
		tags: string[];
	};
}

const SPLIT_MODE_OPTIONS: Array<{ value: SplitMode; label: string }> = [
	{ value: "auto", label: "Auto (===NOTE=== -> Presets -> Headings -> ---)" },
	{ value: "sentinel", label: "Sentinel Only (===NOTE===)" },
	{ value: "briefing", label: "Briefing Doc (Overview + Themes)" },
	{ value: "study_guide", label: "Study Guide / Çalışma Rehberi (Quiz + Glossary)" },
	{ value: "faq", label: "FAQ / SSS (Q&A Pairs)" },
	{ value: "timeline", label: "Timeline / Zaman Çizelgesi" },
	{ value: "chat", label: "Chat Q&A (Multi-turn)" },
	{ value: "heading", label: "Smart Headings (H1 / H2)" },
	{ value: "delimiter", label: "Safe Legacy Delimiter" },
];

const STUDY_FORMAT_OPTIONS: Array<{ value: StudyOutputFormat; label: string }> = [
	{ value: "callouts", label: "Collapsible Callouts (> [!question]-)" },
	{ value: "srs", label: "Spaced Repetition (Q :: A + #flashcards)" },
	{ value: "plain", label: "Plain Markdown" },
];

function getCollisionBadgeClass(status: NoteCollisionStatus): string {
	switch (status) {
		case "New":
			return "nlm-badge nlm-badge-new";
		case "Unchanged":
			return "nlm-badge nlm-badge-unchanged";
		case "Safe Update":
			return "nlm-badge nlm-badge-safe-update";
		case "User Edited":
			return "nlm-badge nlm-badge-user-edited";
		case "Rename":
			return "nlm-badge nlm-badge-rename";
		case "Overwrite":
			return "nlm-badge nlm-badge-overwrite";
		case "Skip":
			return "nlm-badge nlm-badge-skip";
	}
}

async function copyTextSafe(text: string): Promise<boolean> {
	if (
		typeof navigator !== "undefined" &&
		navigator.clipboard &&
		typeof navigator.clipboard.writeText === "function"
	) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// fall through
		}
	}
	if (typeof document !== "undefined" && document.body) {
		try {
			const ta = document.createElement("textarea");
			ta.value = text;
			ta.setAttribute("readonly", "");
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.select();
			const ok = document.execCommand("copy");
			document.body.removeChild(ta);
			return ok;
		} catch {
			return false;
		}
	}
	return false;
}

/**
 * Upgraded Interactive Import + Dry-Run Preview Modal for NotebookLM Importer v2.1.
 */
export class NotebookLMImportModal extends Modal {
	private host: NotebookLMPluginHost;
	private initialPayload?: IngestPayload;

	private rawInputText = "";
	private rawHtmlInput?: string;
	private targetFolderOverride: string;
	private notebookTitleOverride: string;
	private splitModeOverride: SplitMode;
	private studyFormatOverride: StudyOutputFormat;
	private citationModeOverride: CitationMode;
	private generateMocOverride: boolean;
	private vaultLinkingOverride: boolean;
	private injectVocabOverride: boolean;

	private selectedPromptId: PromptPresetId = "atomic-zettels";
	private selectedPromptLang: PromptLanguage;

	private currentSplitResult: SplitResult | null = null;
	private previewItems: PreviewNoteItem[] = [];
	private expandedBodyIds = new Set<string>();
	private splitPickerNoteId: string | null = null;

	private parseDebounceTimer: number | null = null;
	private previewContainerEl: HTMLElement | null = null;
	private footerLeftEl: HTMLElement | null = null;
	private importBtnEl: HTMLButtonElement | null = null;
	private textareaEl: HTMLTextAreaElement | null = null;

	constructor(
		app: App,
		host: NotebookLMPluginHost,
		initialPayload?: IngestPayload
	) {
		super(app);
		this.host = host;
		this.initialPayload = initialPayload;

		this.targetFolderOverride =
			initialPayload?.targetFolder || host.settings.targetFolder;
		this.notebookTitleOverride = initialPayload?.notebookTitle || "";
		this.splitModeOverride =
			initialPayload?.splitMode || host.settings.splitMode;
		this.studyFormatOverride = host.settings.studyOutputFormat;
		this.citationModeOverride = host.settings.citationMode;
		this.generateMocOverride = host.settings.generateBatchMoc;
		this.vaultLinkingOverride = host.settings.enableVaultLinking;
		this.injectVocabOverride = host.settings.enablePromptVocabInjection;
		this.selectedPromptLang = host.settings.promptLanguage;

		if (initialPayload?.rawMarkdown) {
			this.rawInputText = initialPayload.rawMarkdown;
		}
		if (initialPayload?.rawHtml) {
			this.rawHtmlInput = initialPayload.rawHtml;
		}
	}

	onOpen(): void {
		const { contentEl, modalEl } = this;
		modalEl.addClass("notebooklm-modal");
		contentEl.empty();

		contentEl.createEl("h2", {
			text: "Import NotebookLM Notes",
			cls: "notebooklm-modal-header",
		});

		contentEl.createEl("p", {
			text: "Paste NotebookLM output (or copy a ready-to-use prompt with your vault vocabulary). Inspect the live dry-run preview before writing notes and Living MOC.",
			cls: "notebooklm-modal-description",
		});

		this.renderPromptBar(contentEl);
		this.renderConfigControls(contentEl);
		this.renderTextareaSection(contentEl);

		// Live Dry-Run Preview container
		this.previewContainerEl = contentEl.createDiv({
			cls: "notebooklm-preview-section",
		});

		this.renderFooter(contentEl);

		if (this.rawInputText.trim() || this.rawHtmlInput) {
			void this.refreshPreviewFromRaw();
		} else {
			this.renderPreviewList();
			setTimeout(() => this.textareaEl?.focus(), 50);
		}
	}

	onClose(): void {
		if (this.parseDebounceTimer !== null) {
			window.clearTimeout(this.parseDebounceTimer);
			this.parseDebounceTimer = null;
		}
		this.contentEl.empty();
	}

	private renderPromptBar(parent: HTMLElement): void {
		const bar = parent.createDiv({ cls: "notebooklm-prompt-bar" });
		bar.createSpan({
			text: "NotebookLM Prompt:",
			cls: "notebooklm-prompt-bar-label",
		});

		const select = bar.createEl("select", {
			cls: "dropdown notebooklm-prompt-select",
		});

		const populateOptions = (): void => {
			select.empty();
			for (const preset of PROMPT_PRESETS) {
				const opt = select.createEl("option", {
					value: preset.id,
					text: preset.label[this.selectedPromptLang],
				});
				if (preset.id === this.selectedPromptId) {
					opt.selected = true;
				}
			}
		};
		populateOptions();

		select.addEventListener("change", () => {
			this.selectedPromptId = select.value as PromptPresetId;
		});

		const langToggle = bar.createDiv({ cls: "notebooklm-lang-toggle" });
		const trBtn = langToggle.createEl("button", {
			text: "TR",
			cls: `notebooklm-lang-btn ${
				this.selectedPromptLang === "tr" ? "is-active" : ""
			}`,
		});
		const enBtn = langToggle.createEl("button", {
			text: "EN",
			cls: `notebooklm-lang-btn ${
				this.selectedPromptLang === "en" ? "is-active" : ""
			}`,
		});

		const setLang = (lang: PromptLanguage): void => {
			this.selectedPromptLang = lang;
			trBtn.toggleClass("is-active", lang === "tr");
			enBtn.toggleClass("is-active", lang === "en");
			populateOptions();
		};

		trBtn.addEventListener("click", () => setLang("tr"));
		enBtn.addEventListener("click", () => setLang("en"));

		const vocabLabel = bar.createEl("label", {
			cls: "notebooklm-checkbox-label notebooklm-vocab-toggle",
		});
		const vocabCheck = vocabLabel.createEl("input", { type: "checkbox" });
		vocabCheck.checked = this.injectVocabOverride;
		vocabCheck.addEventListener("change", () => {
			this.injectVocabOverride = vocabCheck.checked;
		});
		vocabLabel.createSpan({ text: "+ Vault Vocab" });

		const copyBtn = bar.createEl("button", {
			text: "Copy Prompt",
		});
		copyBtn.addEventListener("click", async () => {
			const concepts = this.injectVocabOverride
				? this.host.getPromptVaultConcepts?.()
				: undefined;
			await copyPromptPreset(
				this.selectedPromptId,
				this.selectedPromptLang,
				concepts
			);
		});
	}

	private renderConfigControls(parent: HTMLElement): void {
		const grid = parent.createDiv({ cls: "notebooklm-config-grid" });

		// Target Folder
		const folderField = grid.createDiv({ cls: "notebooklm-field" });
		folderField.createEl("label", { text: "Target Folder" });
		const folderInput = folderField.createEl("input", {
			type: "text",
			value: this.targetFolderOverride,
			placeholder: DEFAULT_SETTINGS.targetFolder,
		});
		folderInput.addEventListener("input", () => {
			this.targetFolderOverride = folderInput.value;
			this.scheduleCollisionRefresh();
		});

		// Notebook / Batch Title
		const notebookField = grid.createDiv({ cls: "notebooklm-field" });
		notebookField.createEl("label", {
			text: "Notebook / Batch Title (optional, for Living MOC)",
		});
		const notebookInput = notebookField.createEl("input", {
			type: "text",
			value: this.notebookTitleOverride,
			placeholder: "e.g., Distributed Systems Notes",
		});
		notebookInput.addEventListener("input", () => {
			this.notebookTitleOverride = notebookInput.value;
			if (this.currentSplitResult) {
				this.currentSplitResult.sourceNotebook =
					this.notebookTitleOverride.trim() ||
					this.initialPayload?.notebookTitle;
			}
			this.renderPreviewList();
		});

		// Split Mode (all Phase 2 modes)
		const splitField = grid.createDiv({ cls: "notebooklm-field" });
		splitField.createEl("label", { text: "Split Mode / Format Preset" });
		const splitSelect = splitField.createEl("select", { cls: "dropdown" });
		for (const opt of SPLIT_MODE_OPTIONS) {
			const label =
				opt.value === "delimiter"
					? `${opt.label} (${this.host.settings.noteDelimiter})`
					: opt.label;
			const el = splitSelect.createEl("option", {
				value: opt.value,
				text: label,
			});
			if (opt.value === this.splitModeOverride) el.selected = true;
		}
		splitSelect.addEventListener("change", () => {
			this.splitModeOverride = splitSelect.value as SplitMode;
			void this.refreshPreviewFromRaw();
		});

		// Study Output Format
		const studyField = grid.createDiv({ cls: "notebooklm-field" });
		studyField.createEl("label", { text: "Study Guide / FAQ Output" });
		const studySelect = studyField.createEl("select", { cls: "dropdown" });
		for (const opt of STUDY_FORMAT_OPTIONS) {
			const el = studySelect.createEl("option", {
				value: opt.value,
				text: opt.label,
			});
			if (opt.value === this.studyFormatOverride) el.selected = true;
		}
		studySelect.addEventListener("change", () => {
			this.studyFormatOverride = studySelect.value as StudyOutputFormat;
			void this.refreshPreviewFromRaw();
		});

		// Citation Mode
		const citationField = grid.createDiv({ cls: "notebooklm-field" });
		citationField.createEl("label", { text: "Citations [1]" });
		const citationSelect = citationField.createEl("select", {
			cls: "dropdown",
		});
		const citationOptions: Array<{ value: CitationMode; label: string }> = [
			{ value: "footnotes", label: "Obsidian Footnotes [^1]" },
			{ value: "preserve", label: "Preserve [1] as-is" },
			{ value: "strip", label: "Strip bare [1] markers" },
		];
		for (const opt of citationOptions) {
			const el = citationSelect.createEl("option", {
				value: opt.value,
				text: opt.label,
			});
			if (opt.value === this.citationModeOverride) el.selected = true;
		}
		citationSelect.addEventListener("change", () => {
			this.citationModeOverride = citationSelect.value as CitationMode;
			void this.refreshPreviewFromRaw();
		});

		// Inline Toggles Row
		const inlineRow = parent.createDiv({ cls: "notebooklm-inline-options" });

		const mocLabel = inlineRow.createEl("label", {
			cls: "notebooklm-checkbox-label",
		});
		const mocCheck = mocLabel.createEl("input", { type: "checkbox" });
		mocCheck.checked = this.generateMocOverride;
		mocCheck.addEventListener("change", () => {
			this.generateMocOverride = mocCheck.checked;
			this.renderPreviewList();
		});
		mocLabel.createSpan({
			text: "Living Batch MOC (>= 2 notes)",
		});

		const linkLabel = inlineRow.createEl("label", {
			cls: "notebooklm-checkbox-label",
		});
		const linkCheck = linkLabel.createEl("input", { type: "checkbox" });
		linkCheck.checked = this.vaultLinkingOverride;
		linkCheck.addEventListener("change", () => {
			this.vaultLinkingOverride = linkCheck.checked;
			void this.refreshPreviewFromRaw();
		});
		linkLabel.createSpan({
			text: "Vault-Aware Linking & Related Notes",
		});
	}

	private renderTextareaSection(parent: HTMLElement): void {
		const wrapper = parent.createDiv({ cls: "notebooklm-textarea-wrapper" });
		const header = wrapper.createDiv({ cls: "notebooklm-textarea-header" });
		header.createEl("label", {
			text: "NotebookLM Content",
			cls: "notebooklm-textarea-label",
		});

		const actions = header.createDiv({ cls: "notebooklm-textarea-actions" });

		const pasteBtn = actions.createEl("button", {
			text: "Paste Clipboard (HTML-aware)",
			cls: "notebooklm-mini-btn",
		});
		pasteBtn.addEventListener("click", async () => {
			try {
				const clip = await this.host.readClipboardPayload();
				if (!clip || (!clip.rawMarkdown?.trim() && !clip.rawHtml?.trim())) {
					new Notice("NotebookLM Importer: Clipboard is empty.");
					return;
				}
				this.rawInputText = clip.rawMarkdown || "";
				this.rawHtmlInput = clip.rawHtml;
				if (clip.notebookTitle && !this.notebookTitleOverride) {
					this.notebookTitleOverride = clip.notebookTitle;
				}
				if (this.textareaEl) {
					this.textareaEl.value = this.rawInputText;
				}
				await this.refreshPreviewFromRaw();
			} catch (err) {
				new Notice(
					`NotebookLM Importer: Clipboard read failed (${
						err instanceof Error ? err.message : String(err)
					}).`
				);
			}
		});

		const clearBtn = actions.createEl("button", {
			text: "Clear",
			cls: "notebooklm-mini-btn",
		});
		clearBtn.addEventListener("click", () => {
			this.rawInputText = "";
			this.rawHtmlInput = undefined;
			this.currentSplitResult = null;
			this.previewItems = [];
			this.expandedBodyIds.clear();
			this.splitPickerNoteId = null;
			if (this.textareaEl) {
				this.textareaEl.value = "";
			}
			this.renderPreviewList();
		});

		const textarea = wrapper.createEl("textarea", {
			cls: "notebooklm-textarea",
			placeholder:
				"# First Atomic Note\n[meta: type=concept]\nContent with [[Concept One]] and $E = mc^2$ [1]...\n\n===NOTE===\n\n# Second Atomic Note\nMore content with [[Kavram İki]]...",
		});
		textarea.value = this.rawInputText;
		this.textareaEl = textarea;

		textarea.addEventListener("input", () => {
			this.rawInputText = textarea.value;
			this.rawHtmlInput = undefined;
			this.scheduleParseRefresh();
		});
	}

	private renderFooter(parent: HTMLElement): void {
		const footer = parent.createDiv({ cls: "notebooklm-modal-footer" });
		this.footerLeftEl = footer.createDiv({
			cls: "notebooklm-modal-footer-left",
		});

		const right = footer.createDiv({ cls: "notebooklm-modal-footer-right" });
		const cancelBtn = right.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		const importBtn = right.createEl("button", {
			text: "Import Selected",
			cls: "mod-cta",
		});
		this.importBtnEl = importBtn;

		importBtn.addEventListener("click", async () => {
			await this.handleImportSubmit();
		});
	}

	private scheduleParseRefresh(): void {
		if (this.parseDebounceTimer !== null) {
			window.clearTimeout(this.parseDebounceTimer);
		}
		this.parseDebounceTimer = window.setTimeout(() => {
			this.parseDebounceTimer = null;
			void this.refreshPreviewFromRaw();
		}, 180);
	}

	private scheduleCollisionRefresh(): void {
		if (this.parseDebounceTimer !== null) {
			window.clearTimeout(this.parseDebounceTimer);
		}
		this.parseDebounceTimer = window.setTimeout(() => {
			this.parseDebounceTimer = null;
			void this.refreshCollisionsOnly();
		}, 180);
	}

	private async refreshPreviewFromRaw(): Promise<void> {
		if (!this.rawInputText.trim() && !this.rawHtmlInput) {
			this.currentSplitResult = null;
			this.previewItems = [];
			this.renderPreviewList();
			return;
		}

		const payload: IngestPayload = {
			schemaVersion: 1,
			transport: this.initialPayload?.transport ?? "modal",
			notebookTitle:
				this.notebookTitleOverride.trim() ||
				this.initialPayload?.notebookTitle,
			sourceUrl: this.initialPayload?.sourceUrl,
			artifactType: this.initialPayload?.artifactType ?? "unknown",
			rawMarkdown: this.rawInputText,
			rawHtml: this.rawHtmlInput,
			citations: this.initialPayload?.citations,
			targetFolder:
				this.targetFolderOverride.trim() || this.host.settings.targetFolder,
			splitMode: this.splitModeOverride,
		};

		const parsed = this.host.parsePayload(payload, {
			splitMode: this.splitModeOverride,
			studyOutputFormat: this.studyFormatOverride,
			citationMode: this.citationModeOverride,
		});

		if (this.vaultLinkingOverride && this.host.enrichNotesWithVaultLinks) {
			parsed.notes = this.host.enrichNotesWithVaultLinks(parsed.notes, {
				enableVaultLinking: true,
			});
		}

		this.currentSplitResult = parsed;
		await this.refreshCollisionsOnly(false);
	}

	private async refreshCollisionsOnly(
		preserveOverrides = true
	): Promise<void> {
		if (!this.currentSplitResult) {
			this.previewItems = [];
			this.renderPreviewList();
			return;
		}

		const folder =
			this.targetFolderOverride.trim() || this.host.settings.targetFolder;
		const overrides = preserveOverrides
			? this.previewItems.map((it) => ({
					selected: it.selected,
					editedTitle: it.editedTitle,
					editedFileName: it.editedFileName,
			  }))
			: undefined;

		this.previewItems = await inspectCollisions(
			this.app,
			this.currentSplitResult.notes,
			folder,
			this.host.settings.duplicateBehavior,
			(body) => this.host.computeBodyHash(body),
			overrides
		);

		this.renderPreviewList();
	}

	private renderPreviewList(): void {
		if (!this.previewContainerEl) return;
		this.previewContainerEl.empty();

		const notes = this.previewItems;
		const splitResult = this.currentSplitResult;

		const header = this.previewContainerEl.createDiv({
			cls: "notebooklm-preview-header",
		});

		const titleWrap = header.createDiv({ cls: "notebooklm-preview-title" });
		if (!splitResult || notes.length === 0) {
			titleWrap.createSpan({ text: "Dry-Run Preview" });
			this.previewContainerEl.createDiv({
				cls: "notebooklm-preview-empty",
				text: "Paste NotebookLM content above to preview split notes, collision status, vault links, tags, and Living MOC before writing.",
			});
			this.updateFooterCounts();
			return;
		}

		const mocTitle = resolveBatchMocTitle(
			splitResult,
			this.notebookTitleOverride
		);
		const activeCount = notes.filter(
			(it) => it.selected || it.collisionStatus === "Unchanged"
		).length;
		const willWriteMoc =
			this.generateMocOverride && activeCount >= 2 && Boolean(mocTitle);

		titleWrap.createSpan({
			text: `Dry-Run Preview: ${notes.length} note${notes.length === 1 ? "" : "s"}${
				willWriteMoc ? " (+1 Living MOC)" : ""
			}`,
		});

		titleWrap.createSpan({
			text: `${splitResult.strategyUsed} · ${splitResult.confidence} confidence`,
			cls: `nlm-badge nlm-badge-confidence-${splitResult.confidence}`,
		});

		if (this.generateMocOverride && activeCount >= 2 && !mocTitle) {
			titleWrap.createSpan({
				text: "Enter Notebook Title to enable MOC",
				cls: "notebooklm-meta-chip",
			});
		}

		const controls = header.createDiv({ cls: "notebooklm-preview-controls" });
		const selectAllBtn = controls.createEl("button", {
			text: "Select All",
			cls: "notebooklm-mini-btn",
		});
		selectAllBtn.addEventListener("click", () => {
			for (const item of this.previewItems) item.selected = true;
			this.renderPreviewList();
		});

		const deselectAllBtn = controls.createEl("button", {
			text: "Deselect All",
			cls: "notebooklm-mini-btn",
		});
		deselectAllBtn.addEventListener("click", () => {
			for (const item of this.previewItems) item.selected = false;
			this.renderPreviewList();
		});

		const listEl = this.previewContainerEl.createDiv({
			cls: "notebooklm-preview-list",
		});

		for (let i = 0; i < notes.length; i++) {
			const item = notes[i];
			const card = listEl.createDiv({
				cls: `notebooklm-preview-card ${item.selected ? "" : "is-deselected"}`,
			});

			// Top row: checkbox + inline title editor + collision badge
			const topRow = card.createDiv({ cls: "notebooklm-preview-card-top" });
			const checkbox = topRow.createEl("input", { type: "checkbox" });
			checkbox.checked = item.selected;
			checkbox.addEventListener("change", () => {
				item.selected = checkbox.checked;
				card.toggleClass("is-deselected", !item.selected);
				this.updateFooterCounts();
			});

			const titleInput = topRow.createEl("input", {
				type: "text",
				value: item.editedTitle,
				cls: "notebooklm-preview-title-input",
			});
			titleInput.addEventListener("input", () => {
				const nextTitle = titleInput.value.trim() || item.note.cleanTitle;
				item.editedTitle = nextTitle;
				item.editedFileName = sanitizeVaultFileName(nextTitle);
			});
			titleInput.addEventListener("change", async () => {
				const nextTitle = titleInput.value.trim() || item.note.cleanTitle;
				const nextFileName = sanitizeVaultFileName(nextTitle);
				item.editedTitle = nextTitle;
				item.editedFileName = nextFileName;
				if (this.currentSplitResult) {
					this.currentSplitResult.notes[i] = this.host.rebuildNote(
						item.note,
						nextTitle,
						nextFileName
					);
				}
				await this.refreshCollisionsOnly(true);
			});

			topRow.createSpan({
				text: item.collisionStatus,
				cls: getCollisionBadgeClass(item.collisionStatus),
			});

			// Metadata chips row
			const metaRow = card.createDiv({ cls: "notebooklm-preview-meta" });
			const resolvedFile =
				item.resolvedPath.slice(item.resolvedPath.lastIndexOf("/") + 1);
			metaRow.createSpan({
				text: resolvedFile,
				cls: "notebooklm-meta-chip",
			});
			metaRow.createSpan({
				text: `${item.note.tags.length} tag${item.note.tags.length === 1 ? "" : "s"}`,
				cls: "notebooklm-meta-chip",
			});
			if (item.note.citedIndices.length > 0) {
				metaRow.createSpan({
					text: `${item.note.citedIndices.length} citation${
						item.note.citedIndices.length === 1 ? "" : "s"
					}`,
					cls: "notebooklm-meta-chip",
				});
			}
			if (item.note.timelineDate) {
				metaRow.createSpan({
					text: item.note.timelineDate,
					cls: "notebooklm-meta-chip",
				});
			}
			metaRow.createSpan({
				text: `${item.note.noteBody.length} chars`,
				cls: "notebooklm-meta-chip",
			});

			// Card Actions: Preview Body, Merge with Prev, Split Here
			const actionsRow = card.createDiv({
				cls: "notebooklm-preview-card-actions",
			});

			const isExpanded = this.expandedBodyIds.has(item.note.id);
			const toggleBodyBtn = actionsRow.createEl("button", {
				text: isExpanded ? "Hide Body" : "Preview Body",
				cls: "notebooklm-mini-btn",
			});
			toggleBodyBtn.addEventListener("click", () => {
				if (this.expandedBodyIds.has(item.note.id)) {
					this.expandedBodyIds.delete(item.note.id);
				} else {
					this.expandedBodyIds.add(item.note.id);
				}
				this.renderPreviewList();
			});

			if (i > 0) {
				const mergeBtn = actionsRow.createEl("button", {
					text: "Merge with Prev",
					cls: "notebooklm-mini-btn",
				});
				mergeBtn.addEventListener("click", async () => {
					if (!this.currentSplitResult) return;
					this.currentSplitResult.notes = this.host.mergeNotes(
						this.currentSplitResult.notes,
						i
					);
					this.splitPickerNoteId = null;
					await this.refreshCollisionsOnly(false);
				});
			}

			const bodyLines = item.note.noteBody.split(/\r?\n/);
			if (bodyLines.length >= 2) {
				const splitBtn = actionsRow.createEl("button", {
					text:
						this.splitPickerNoteId === item.note.id
							? "Cancel Split"
							: "Split Here",
					cls: "notebooklm-mini-btn",
				});
				splitBtn.addEventListener("click", () => {
					this.splitPickerNoteId =
						this.splitPickerNoteId === item.note.id ? null : item.note.id;
					this.renderPreviewList();
				});
			}

			// Inline Split-Here line picker
			if (this.splitPickerNoteId === item.note.id) {
				const picker = card.createDiv({ cls: "notebooklm-split-picker" });
				picker.createSpan({ text: "Split starting at line:" });
				const lineSelect = picker.createEl("select", { cls: "dropdown" });

				let defaultSplitLine = -1;
				for (let lineIdx = 1; lineIdx < bodyLines.length; lineIdx++) {
					const trimmed = bodyLines[lineIdx].trim();
					if (!trimmed) continue;
					const previewText =
						trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed;
					const opt = lineSelect.createEl("option", {
						value: String(lineIdx),
						text: `L${lineIdx + 1}: ${previewText}`,
					});
					if (defaultSplitLine === -1 && /^#{1,4}\s+/.test(trimmed)) {
						defaultSplitLine = lineIdx;
						opt.selected = true;
					}
				}

				const confirmSplitBtn = picker.createEl("button", {
					text: "Confirm Split",
					cls: "mod-cta notebooklm-mini-btn",
				});
				confirmSplitBtn.addEventListener("click", async () => {
					if (!this.currentSplitResult) return;
					const splitIdx = parseInt(lineSelect.value, 10);
					if (Number.isNaN(splitIdx) || splitIdx < 1) return;

					const pair = this.host.splitNoteAtLine(item.note, splitIdx);
					if (!pair) {
						new Notice(
							"NotebookLM Importer: Could not split at the selected line."
						);
						return;
					}

					const updatedNotes = [...this.currentSplitResult.notes];
					updatedNotes.splice(i, 1, pair[0], pair[1]);
					this.currentSplitResult.notes = updatedNotes;
					this.splitPickerNoteId = null;
					await this.refreshCollisionsOnly(false);
				});
			}

			// Collapsible body preview
			if (isExpanded) {
				const bodyBox = card.createDiv({ cls: "notebooklm-preview-body" });
				bodyBox.textContent = item.note.noteBody || "(empty body)";
			}
		}

		this.updateFooterCounts();
	}

	private updateFooterCounts(): void {
		const total = this.previewItems.length;
		const selected = this.previewItems.filter((it) => it.selected).length;

		if (this.footerLeftEl) {
			this.footerLeftEl.textContent =
				total > 0
					? `${selected} of ${total} note(s) selected to write`
					: "Ready for NotebookLM content";
		}
		if (this.importBtnEl) {
			this.importBtnEl.disabled = selected === 0;
			this.importBtnEl.setText(
				selected > 0 ? `Import Selected (${selected})` : "Import Selected"
			);
		}
	}

	private async handleImportSubmit(): Promise<void> {
		if (!this.currentSplitResult || this.previewItems.length === 0) {
			new Notice("NotebookLM Importer: Please paste some content first.");
			return;
		}

		const selectedCount = this.previewItems.filter((it) => it.selected).length;
		if (selectedCount === 0) {
			new Notice("NotebookLM Importer: No notes selected to import.");
			return;
		}

		if (this.importBtnEl) {
			this.importBtnEl.disabled = true;
			this.importBtnEl.setText("Importing...");
		}

		try {
			const folder =
				this.targetFolderOverride.trim() || this.host.settings.targetFolder;
			const { summary, undoRecord } = await writeImportBatch(this.app, {
				items: this.previewItems,
				splitResult: this.currentSplitResult,
				targetFolder: folder,
				settings: this.host.settings,
				generateMoc: this.generateMocOverride,
				mocTitleOverride: this.notebookTitleOverride.trim() || undefined,
				computeBodyHash: (body) => this.host.computeBodyHash(body),
				rebuildNote: (note, editedTitle, editedFileName) =>
					this.host.rebuildNote(note, editedTitle, editedFileName),
			});

			if (
				undoRecord.createdPaths.length > 0 ||
				undoRecord.modifiedFiles.length > 0 ||
				undoRecord.mocPath
			) {
				this.host.recordUndoBatch(undoRecord);
			}

			showImportSummaryNotice(this.app, summary, folder);
			this.close();
		} catch (err) {
			console.error("NotebookLM Importer - Modal import error:", err);
			new Notice(
				`NotebookLM Importer: Error during import (${
					err instanceof Error ? err.message : String(err)
				}).`
			);
			this.updateFooterCounts();
		}
	}
}

/**
 * Quick picker modal for copying a NotebookLM System/Chat Prompt Preset from the Command Palette.
 */
export class NotebookLMPromptModal extends Modal {
	private host: NotebookLMPluginHost;
	private lang: PromptLanguage;
	private injectVocab: boolean;

	constructor(app: App, host: NotebookLMPluginHost) {
		super(app);
		this.host = host;
		this.lang = host.settings.promptLanguage;
		this.injectVocab = host.settings.enablePromptVocabInjection;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Copy NotebookLM Prompt for Obsidian" });

		const langRow = contentEl.createDiv({ cls: "notebooklm-prompt-bar" });
		langRow.createSpan({
			text: "Language:",
			cls: "notebooklm-prompt-bar-label",
		});

		const toggle = langRow.createDiv({ cls: "notebooklm-lang-toggle" });
		const trBtn = toggle.createEl("button", {
			text: "TR",
			cls: `notebooklm-lang-btn ${this.lang === "tr" ? "is-active" : ""}`,
		});
		const enBtn = toggle.createEl("button", {
			text: "EN",
			cls: `notebooklm-lang-btn ${this.lang === "en" ? "is-active" : ""}`,
		});

		const availableConcepts = this.host.getPromptVaultConcepts?.() ?? [];
		const vocabLabel = langRow.createEl("label", {
			cls: "notebooklm-checkbox-label",
		});
		const vocabCheck = vocabLabel.createEl("input", { type: "checkbox" });
		vocabCheck.checked = this.injectVocab;
		vocabCheck.addEventListener("change", () => {
			this.injectVocab = vocabCheck.checked;
		});
		vocabLabel.createSpan({
			text: `Inject Vault Concepts (${availableConcepts.length})`,
		});

		const listContainer = contentEl.createDiv();

		const renderList = (): void => {
			listContainer.empty();
			for (const preset of PROMPT_PRESETS) {
				new Setting(listContainer)
					.setName(preset.label[this.lang])
					.setDesc(preset.description[this.lang])
					.addButton((btn) =>
						btn
							.setButtonText("Copy")
							.setCta()
							.onClick(async () => {
								const concepts = this.injectVocab
									? availableConcepts
									: undefined;
								await copyPromptPreset(preset.id, this.lang, concepts);
								this.close();
							})
					);
			}
		};

		trBtn.addEventListener("click", () => {
			this.lang = "tr";
			trBtn.addClass("is-active");
			enBtn.removeClass("is-active");
			renderList();
		});
		enBtn.addEventListener("click", () => {
			this.lang = "en";
			enBtn.addClass("is-active");
			trBtn.removeClass("is-active");
			renderList();
		});

		renderList();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/**
 * Two-Way Synergy Modal: Bundle an Obsidian Folder, MOC (1-hop), or Tag for NotebookLM.
 */
export class NotebookLMBundleModal extends Modal {
	private host: NotebookLMPluginHost;
	private sourceType: BundleSourceType;
	private target: string;
	private bundleName = "";
	private maxWordsPerPart: number;
	private selectedPartIndex = 0;

	private currentResult: BundleResult | null = null;
	private targetsCache: { folders: string[]; notes: string[]; tags: string[] } = {
		folders: [],
		notes: [],
		tags: [],
	};

	private targetSectionEl: HTMLElement | null = null;
	private previewEl: HTMLElement | null = null;
	private copyBtnEl: HTMLButtonElement | null = null;
	private saveBtnEl: HTMLButtonElement | null = null;

	constructor(
		app: App,
		host: NotebookLMPluginHost,
		initial?: { sourceType?: BundleSourceType; target?: string }
	) {
		super(app);
		this.host = host;
		this.sourceType = initial?.sourceType ?? "folder";
		this.target = initial?.target ?? "";
		this.maxWordsPerPart = host.settings.bundleMaxWordsPerPart || 400000;
	}

	onOpen(): void {
		const { contentEl, modalEl } = this;
		modalEl.addClass("notebooklm-modal");
		contentEl.empty();

		this.targetsCache = this.host.listBundleTargets?.() ?? {
			folders: [],
			notes: [],
			tags: [],
		};

		contentEl.createEl("h2", {
			text: "Bundle Vault Notes for NotebookLM",
			cls: "notebooklm-modal-header",
		});

		contentEl.createEl("p", {
			text: "Export a curated Obsidian Folder, MOC (seed note + 1-hop links), or Tag into clean, cycle-safe Markdown ready to upload as a NotebookLM source.",
			cls: "notebooklm-modal-description",
		});

		// Source Type Tabs
		const tabRow = contentEl.createDiv({ cls: "notebooklm-bundle-tabs" });
		const tabs: Array<{ type: BundleSourceType; label: string }> = [
			{ type: "folder", label: "Folder" },
			{ type: "moc", label: "MOC / Note (1-hop)" },
			{ type: "tag", label: "Tag (#)" },
		];
		const tabBtns: Record<BundleSourceType, HTMLButtonElement> = {} as Record<
			BundleSourceType,
			HTMLButtonElement
		>;

		for (const tab of tabs) {
			const btn = tabRow.createEl("button", {
				text: tab.label,
				cls: `notebooklm-bundle-tab ${
					this.sourceType === tab.type ? "is-active" : ""
				}`,
			});
			tabBtns[tab.type] = btn;
			btn.addEventListener("click", () => {
				this.sourceType = tab.type;
				this.target = "";
				this.currentResult = null;
				for (const t of tabs) {
					tabBtns[t.type].toggleClass("is-active", t.type === this.sourceType);
				}
				this.renderTargetPicker();
				this.renderBundlePreview();
			});
		}

		// Target & Options container
		this.targetSectionEl = contentEl.createDiv({
			cls: "notebooklm-config-grid",
		});
		this.renderTargetPicker();

		// Preview container
		this.previewEl = contentEl.createDiv({
			cls: "notebooklm-preview-section",
		});

		// Footer
		const footer = contentEl.createDiv({ cls: "notebooklm-modal-footer" });
		const left = footer.createDiv({ cls: "notebooklm-modal-footer-left" });
		left.textContent = `Export folder: ${this.host.settings.bundleExportFolder}`;

		const right = footer.createDiv({ cls: "notebooklm-modal-footer-right" });
		const cancelBtn = right.createEl("button", { text: "Close" });
		cancelBtn.addEventListener("click", () => this.close());

		const copyBtn = right.createEl("button", { text: "Copy to Clipboard" });
		this.copyBtnEl = copyBtn;
		copyBtn.disabled = true;
		copyBtn.addEventListener("click", async () => {
			await this.handleCopySelectedPart();
		});

		const saveBtn = right.createEl("button", {
			text: "Save Bundle File(s)",
			cls: "mod-cta",
		});
		this.saveBtnEl = saveBtn;
		saveBtn.disabled = true;
		saveBtn.addEventListener("click", async () => {
			await this.handleSaveBundle();
		});

		if (this.target.trim()) {
			void this.runBundlePreview();
		} else {
			this.renderBundlePreview();
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private getOptionsForSourceType(): string[] {
		if (this.sourceType === "folder") return this.targetsCache.folders;
		if (this.sourceType === "moc") return this.targetsCache.notes;
		return this.targetsCache.tags;
	}

	private renderTargetPicker(): void {
		if (!this.targetSectionEl) return;
		this.targetSectionEl.empty();

		const items = this.getOptionsForSourceType();

		// Quick dropdown picker
		const pickField = this.targetSectionEl.createDiv({
			cls: "notebooklm-field",
		});
		const labelText =
			this.sourceType === "folder"
				? "Select Vault Folder"
				: this.sourceType === "moc"
					? "Select MOC / Seed Note"
					: "Select Tag";
		pickField.createEl("label", { text: labelText });

		const select = pickField.createEl("select", { cls: "dropdown" });
		select.createEl("option", {
			value: "",
			text:
				items.length > 0
					? `— Choose (${items.length} available) —`
					: "— No items found —",
		});
		for (const item of items) {
			const opt = select.createEl("option", {
				value: item,
				text: this.sourceType === "tag" ? `#${item}` : item,
			});
			if (item === this.target) opt.selected = true;
		}
		select.addEventListener("change", () => {
			this.target = select.value;
			if (targetInput) targetInput.value = this.target;
			if (this.target) {
				void this.runBundlePreview();
			}
		});

		// Manual path / tag input + Build Preview button
		const customField = this.targetSectionEl.createDiv({
			cls: "notebooklm-field",
		});
		customField.createEl("label", {
			text:
				this.sourceType === "folder"
					? "Or Type Folder Path"
					: this.sourceType === "moc"
						? "Or Type Note Path / Title"
						: "Or Type Tag Name",
		});
		const targetInput = customField.createEl("input", {
			type: "text",
			value: this.target,
			placeholder:
				this.sourceType === "folder"
					? "01_Inbox/NotebookLM"
					: this.sourceType === "moc"
						? "01_Inbox/NotebookLM/_MOC - Topic.md"
						: "notebooklm",
		});
		targetInput.addEventListener("input", () => {
			this.target = targetInput.value;
		});

		// Bundle Name
		const nameField = this.targetSectionEl.createDiv({
			cls: "notebooklm-field",
		});
		nameField.createEl("label", { text: "Bundle Name (optional)" });
		const nameInput = nameField.createEl("input", {
			type: "text",
			value: this.bundleName,
			placeholder: "Auto-derived from selection",
		});
		nameInput.addEventListener("input", () => {
			this.bundleName = nameInput.value;
		});

		// Max words per part + Preview button
		const capField = this.targetSectionEl.createDiv({
			cls: "notebooklm-field",
		});
		capField.createEl("label", { text: "Max Words per Part (NotebookLM cap: 500k)" });
		const capRow = capField.createDiv({ cls: "notebooklm-bundle-cap-row" });
		const capInput = capRow.createEl("input", {
			type: "text",
			value: String(this.maxWordsPerPart),
		});
		capInput.addEventListener("input", () => {
			const parsed = parseInt(capInput.value, 10);
			if (!Number.isNaN(parsed) && parsed >= 500) {
				this.maxWordsPerPart = parsed;
			}
		});

		const previewBtn = capRow.createEl("button", {
			text: "Preview Bundle",
		});
		previewBtn.addEventListener("click", () => {
			void this.runBundlePreview();
		});
	}

	private async runBundlePreview(): Promise<void> {
		if (!this.host.buildVaultBundle) {
			new Notice("NotebookLM Importer: Bundle exporter is not initialized.");
			return;
		}
		if (!this.target.trim()) {
			new Notice("NotebookLM Importer: Select or enter a bundle target first.");
			return;
		}

		try {
			this.currentResult = await this.host.buildVaultBundle({
				sourceType: this.sourceType,
				target: this.target.trim(),
				bundleName: this.bundleName.trim() || undefined,
				maxWordsPerPart: this.maxWordsPerPart,
			});
			this.selectedPartIndex = 0;
			this.renderBundlePreview();
		} catch (err) {
			new Notice(
				`NotebookLM Importer: Failed to build bundle (${
					err instanceof Error ? err.message : String(err)
				}).`
			);
		}
	}

	private renderBundlePreview(): void {
		if (!this.previewEl) return;
		this.previewEl.empty();

		const result = this.currentResult;
		if (!result) {
			this.previewEl.createDiv({
				cls: "notebooklm-preview-empty",
				text: "Choose a Folder, MOC note, or Tag above and click Preview Bundle to calculate note count and word budget.",
			});
			if (this.copyBtnEl) this.copyBtnEl.disabled = true;
			if (this.saveBtnEl) this.saveBtnEl.disabled = true;
			return;
		}

		const hasNotes = result.totalNotes > 0 && result.parts.length > 0;
		if (this.copyBtnEl) this.copyBtnEl.disabled = !hasNotes;
		if (this.saveBtnEl) this.saveBtnEl.disabled = !hasNotes;

		if (!hasNotes) {
			this.previewEl.createDiv({
				cls: "notebooklm-preview-empty",
				text: `No matching Markdown notes found for ${result.sourceType} "${result.target}".`,
			});
			return;
		}

		const header = this.previewEl.createDiv({
			cls: "notebooklm-preview-header",
		});
		const titleEl = header.createDiv({ cls: "notebooklm-preview-title" });
		titleEl.createSpan({ text: `Bundle: ${result.bundleName}` });
		titleEl.createSpan({
			text: `${result.totalNotes} note${result.totalNotes === 1 ? "" : "s"}`,
			cls: "notebooklm-meta-chip",
		});
		titleEl.createSpan({
			text: `${result.totalWords.toLocaleString()} words`,
			cls: "notebooklm-meta-chip",
		});
		titleEl.createSpan({
			text: `${result.parts.length} part${result.parts.length === 1 ? "" : "s"}`,
			cls:
				result.parts.length > 1
					? "nlm-badge nlm-badge-user-edited"
					: "nlm-badge nlm-badge-new",
		});

		// NotebookLM 500k single-source word budget bar
		const pct = Math.min(100, Math.round((result.totalWords / 500000) * 100));
		const barWrap = this.previewEl.createDiv({ cls: "notebooklm-progress-wrap" });
		const barLabel = barWrap.createDiv({ cls: "notebooklm-progress-label" });
		barLabel.createSpan({
			text: result.exceedsSingleSourceCap
				? `Auto-chunked into ${result.parts.length} NotebookLM source files (under ${this.maxWordsPerPart.toLocaleString()} words/part)`
				: `NotebookLM Single-Source Budget: ${pct}% of 500,000 words`,
		});

		const track = barWrap.createDiv({ cls: "notebooklm-progress-track" });
		const fill = track.createDiv({
			cls: `notebooklm-progress-fill ${
				result.exceedsSingleSourceCap
					? "is-chunked"
					: pct >= 80
						? "is-warn"
						: "is-ok"
			}`,
		});
		fill.style.width = `${Math.max(2, pct)}%`;

		if (result.parts.length > 1) {
			const partRow = this.previewEl.createDiv({
				cls: "notebooklm-bundle-part-row",
			});
			partRow.createSpan({ text: "Part to copy:" });
			const partSelect = partRow.createEl("select", { cls: "dropdown" });
			result.parts.forEach((p, idx) => {
				const opt = partSelect.createEl("option", {
					value: String(idx),
					text: `Part ${p.partNumber}/${p.totalParts} — ${p.noteCount} notes (~${p.wordCount.toLocaleString()} words)`,
				});
				if (idx === this.selectedPartIndex) opt.selected = true;
			});
			partSelect.addEventListener("change", () => {
				this.selectedPartIndex = parseInt(partSelect.value, 10) || 0;
			});
		}

		// Compact included file list preview (first 12 paths)
		const listBox = this.previewEl.createDiv({
			cls: "notebooklm-bundle-files",
		});
		const allPaths = result.parts.reduce<string[]>(
			(acc, part) => acc.concat(part.includedPaths),
			[]
		);
		const visible = allPaths.slice(0, 12);
		for (const p of visible) {
			listBox.createSpan({ text: p, cls: "notebooklm-meta-chip" });
		}
		if (allPaths.length > visible.length) {
			listBox.createSpan({
				text: `+${allPaths.length - visible.length} more`,
				cls: "notebooklm-meta-chip",
			});
		}
	}

	private async handleCopySelectedPart(): Promise<void> {
		const result = this.currentResult;
		if (!result || result.parts.length === 0) return;

		const part = result.parts[this.selectedPartIndex] ?? result.parts[0];
		const ok = await copyTextSafe(part.content);
		if (ok) {
			const extra =
				result.parts.length > 1
					? ` (Part ${part.partNumber} of ${result.parts.length} — use dropdown for remaining parts)`
					: "";
			new Notice(
				`NotebookLM Bundle copied: ${part.noteCount} notes (~${part.wordCount.toLocaleString()} words)${extra}.`,
				5500
			);
		} else {
			new Notice("NotebookLM Importer: Failed to copy bundle to clipboard.");
		}
	}

	private async handleSaveBundle(): Promise<void> {
		const result = this.currentResult;
		if (!result || result.parts.length === 0 || !this.host.saveVaultBundle) {
			return;
		}

		try {
			const savedPaths = await this.host.saveVaultBundle(
				result,
				this.host.settings.bundleExportFolder
			);
			const firstPath = savedPaths[0];
			const summaryMsg = `Saved ${savedPaths.length} NotebookLM bundle file(s) (${result.totalNotes} notes, ~${result.totalWords.toLocaleString()} words) to "${this.host.settings.bundleExportFolder}".`;

			if (!firstPath) {
				new Notice(summaryMsg, 6000);
				this.close();
				return;
			}

			const frag = document.createDocumentFragment();
			const wrap = document.createElement("div");
			wrap.className = "notebooklm-notice-row";
			const msg = document.createElement("div");
			msg.textContent = summaryMsg;
			wrap.appendChild(msg);

			const openBtn = document.createElement("button");
			openBtn.className = "mod-cta notebooklm-notice-link";
			openBtn.textContent = "Open Bundle";
			openBtn.addEventListener("click", async () => {
				const file = this.app.vault.getAbstractFileByPath(firstPath);
				if (file instanceof TFile) {
					await this.app.workspace.getLeaf(false).openFile(file);
				} else {
					await this.app.workspace.openLinkText(firstPath, "", false);
				}
			});
			wrap.appendChild(openBtn);
			frag.appendChild(wrap);
			new Notice(frag, 8000);
			this.close();
		} catch (err) {
			new Notice(
				`NotebookLM Importer: Failed saving bundle (${
					err instanceof Error ? err.message : String(err)
				}).`
			);
		}
	}
}

/**
 * Upgraded Plugin Settings Tab (`PluginSettingTab`) for v2.1.
 */
export class NotebookLMSettingTab extends PluginSettingTab {
	private host: Plugin & NotebookLMPluginHost;

	constructor(app: App, plugin: Plugin & NotebookLMPluginHost) {
		super(app, plugin);
		this.host = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "NotebookLM Importer Settings" });

		// --- Section 1: General & Splitting ---
		containerEl.createEl("h3", { text: "General & Note Splitting" });

		new Setting(containerEl)
			.setName("Target Folder Path")
			.setDesc(
				"Vault folder where imported atomic notes and MOCs are saved (created automatically if missing)."
			)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.targetFolder)
					.setValue(this.host.settings.targetFolder)
					.onChange(async (value) => {
						this.host.settings.targetFolder =
							value.trim() || DEFAULT_SETTINGS.targetFolder;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Default Split Mode")
			.setDesc(
				"Auto prioritizes ===NOTE=== sentinels, then bilingual NotebookLM presets, then smart H1/H2 headings, then safe legacy delimiters."
			)
			.addDropdown((dd) => {
				for (const opt of SPLIT_MODE_OPTIONS) {
					dd.addOption(opt.value, opt.label);
				}
				dd.setValue(this.host.settings.splitMode).onChange(async (value) => {
					this.host.settings.splitMode = value as SplitMode;
					await this.host.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("Active Study Output Format (Study Guide / FAQ)")
			.setDesc(
				"Format paired Quiz + Answer Key and FAQ Q&A items as collapsible Obsidian callouts, Spaced Repetition cards (Q :: A + #flashcards), or plain Markdown."
			)
			.addDropdown((dd) => {
				for (const opt of STUDY_FORMAT_OPTIONS) {
					dd.addOption(opt.value, opt.label);
				}
				dd.setValue(this.host.settings.studyOutputFormat).onChange(
					async (value) => {
						this.host.settings.studyOutputFormat = value as StudyOutputFormat;
						await this.host.saveSettings();
					}
				);
			});

		new Setting(containerEl)
			.setName("Legacy Note Delimiter")
			.setDesc("Horizontal delimiter line used in legacy split mode (default: ---).")
			.addText((text) =>
				text
					.setPlaceholder("---")
					.setValue(this.host.settings.noteDelimiter)
					.onChange(async (value) => {
						this.host.settings.noteDelimiter =
							value.trim() || DEFAULT_SETTINGS.noteDelimiter;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Require Heading After Legacy Delimiter")
			.setDesc(
				"Prevents mid-note horizontal rules (---) from splitting a note unless followed by a Markdown heading."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.requireHeadingAfterDelimiter)
					.onChange(async (value) => {
						this.host.settings.requireHeadingAfterDelimiter = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Minimum Note Body Length")
			.setDesc(
				"Minimum characters required before a heading triggers a new note (avoids empty stub notes)."
			)
			.addText((text) =>
				text
					.setPlaceholder("30")
					.setValue(String(this.host.settings.minNoteBodyLength))
					.onChange(async (value) => {
						const parsed = parseInt(value, 10);
						if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 1000) {
							this.host.settings.minNoteBodyLength = parsed;
							await this.host.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Normalize LaTeX Delimiters")
			.setDesc(
				"Converts NotebookLM \\(...\\) and \\[...\\] math syntax into Obsidian-compatible $...$ and $$...$$ outside code blocks."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.normalizeLatexDelimiters)
					.onChange(async (value) => {
						this.host.settings.normalizeLatexDelimiters = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Duplicate File Behavior")
			.setDesc(
				"Smart Update skips unchanged re-imports, safely updates unedited notes while preserving custom YAML, and never overwrites user edits."
			)
			.addDropdown((dd) =>
				dd
					.addOption("SmartUpdate", "Smart Update (Recommended, nlm_hash)")
					.addOption("Rename", "Rename (e.g., Title (1).md)")
					.addOption("Overwrite", "Overwrite existing file")
					.addOption("Skip", "Skip existing file")
					.setValue(this.host.settings.duplicateBehavior)
					.onChange(async (value) => {
						this.host.settings.duplicateBehavior = value as DuplicateBehavior;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Clipboard Import Mode")
			.setDesc(
				"Open the interactive Dry-Run Preview Modal by default, or silently auto-import high-confidence splits."
			)
			.addDropdown((dd) =>
				dd
					.addOption("preview", "Preview Modal (Recommended)")
					.addOption("auto", "Silent Auto-Import (High Confidence)")
					.setValue(this.host.settings.clipboardDefaultMode)
					.onChange(async (value) => {
						this.host.settings.clipboardDefaultMode = value as ImportMode;
						await this.host.saveSettings();
					})
			);

		// --- Section 2: Metadata, Citations, Tags & MOC ---
		containerEl.createEl("h3", { text: "Metadata, Citations, Tags & MOC" });

		new Setting(containerEl)
			.setName("Default Tags")
			.setDesc("Comma-separated base YAML tags applied to every imported note.")
			.addText((text) =>
				text
					.setPlaceholder("notebooklm")
					.setValue(this.host.settings.defaultTags)
					.onChange(async (value) => {
						this.host.settings.defaultTags =
							value.trim() || DEFAULT_SETTINGS.defaultTags;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Auto-extract [[Wiki-links]] as Tags")
			.setDesc(
				"Opt-in: copies [[Wiki-links]] into normalized YAML tags (Turkish locale-aware). Off by default to avoid tag pane clutter."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.autoExtractWikiLinks)
					.onChange(async (value) => {
						this.host.settings.autoExtractWikiLinks = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Wiki-link Tag Prefix")
			.setDesc(
				'Optional namespace prefix for extracted Wiki-link tags (e.g., "topic/" produces topic/kavram).'
			)
			.addText((text) =>
				text
					.setPlaceholder("topic/")
					.setValue(this.host.settings.wikiLinkTagPrefix)
					.onChange(async (value) => {
						this.host.settings.wikiLinkTagPrefix = value.trim();
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Citation Handling [1]")
			.setDesc(
				"Convert inline NotebookLM [1] citations to Obsidian [^1] footnotes, preserve them, or strip bare numbers."
			)
			.addDropdown((dd) =>
				dd
					.addOption("footnotes", "Obsidian Footnotes [^1] (Recommended)")
					.addOption("preserve", "Preserve [1] as-is")
					.addOption("strip", "Strip bare [1] markers")
					.setValue(this.host.settings.citationMode)
					.onChange(async (value) => {
						this.host.settings.citationMode = value as CitationMode;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Auto-generate Living Batch MOC")
			.setDesc(
				"Automatically creates or appends deduplicated links to a Living MOC when importing >= 2 notes with a notebook/batch title."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.generateBatchMoc)
					.onChange(async (value) => {
						this.host.settings.generateBatchMoc = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("MOC Filename Prefix")
			.setDesc('Prefix used for generated MOC notes (default: "_MOC - ").')
			.addText((text) =>
				text
					.setPlaceholder("_MOC - ")
					.setValue(this.host.settings.mocPrefix)
					.onChange(async (value) => {
						this.host.settings.mocPrefix = value || DEFAULT_SETTINGS.mocPrefix;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Default Prompt Preset Language")
			.setDesc("Preferred language for the bundled NotebookLM prompt templates.")
			.addDropdown((dd) =>
				dd
					.addOption("tr", "Türkçe (TR)")
					.addOption("en", "English (EN)")
					.setValue(this.host.settings.promptLanguage)
					.onChange(async (value) => {
						this.host.settings.promptLanguage = value as PromptLanguage;
						await this.host.saveSettings();
					})
			);

		// --- Section 3: Vault-Aware Linking & Prompt Vocab ---
		containerEl.createEl("h3", {
			text: "Vault-Aware Linking & Prompt Vocabulary",
		});

		new Setting(containerEl)
			.setName("Enable Vault-Aware Linking")
			.setDesc(
				"Canonicalizes [[Wiki-links]] against your existing vault notes/aliases and suggests related vault notes."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.enableVaultLinking)
					.onChange(async (value) => {
						this.host.settings.enableVaultLinking = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Append Related Vault Notes Section")
			.setDesc(
				"Adds up to 6 high-confidence unlinked vault concepts in a clean bottom section (Turkish apostrophe/stopword guarded)."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.enableRelatedNotesSection)
					.onChange(async (value) => {
						this.host.settings.enableRelatedNotesSection = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Related Notes Heading")
			.setDesc('Heading title for the appended related notes section (default: "İlgili Kasa Notları").')
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.relatedNotesHeading)
					.setValue(this.host.settings.relatedNotesHeading)
					.onChange(async (value) => {
						this.host.settings.relatedNotesHeading =
							value.trim() || DEFAULT_SETTINGS.relatedNotesHeading;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Inline Auto-Linking (Opt-in)")
			.setDesc(
				"Links the first occurrence of matched vault concepts directly inside prose (off by default to keep prose clean)."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.enableInlineAutoLink)
					.onChange(async (value) => {
						this.host.settings.enableInlineAutoLink = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Inject Vault Vocabulary into Copied Prompts")
			.setDesc(
				"Appends your top hub/concept note titles to copied NotebookLM prompts so NotebookLM reuses your exact [[Wiki-links]]."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.enablePromptVocabInjection)
					.onChange(async (value) => {
						this.host.settings.enablePromptVocabInjection = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Prompt Vocabulary Concept Limit")
			.setDesc("Maximum number of vault concept titles appended to copied prompts (default: 40).")
			.addText((text) =>
				text
					.setPlaceholder("40")
					.setValue(String(this.host.settings.promptVocabLimit))
					.onChange(async (value) => {
						const parsed = parseInt(value, 10);
						if (!Number.isNaN(parsed) && parsed >= 5 && parsed <= 150) {
							this.host.settings.promptVocabLimit = parsed;
							await this.host.saveSettings();
						}
					})
			);

		// --- Section 4: Two-Way Synergy (Bundle for NotebookLM) ---
		containerEl.createEl("h3", {
			text: "Two-Way Synergy: Bundle for NotebookLM",
		});

		new Setting(containerEl)
			.setName("Bundle Export Folder")
			.setDesc("Vault folder where exported NotebookLM bundle Markdown files are saved.")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.bundleExportFolder)
					.setValue(this.host.settings.bundleExportFolder)
					.onChange(async (value) => {
						this.host.settings.bundleExportFolder =
							value.trim() || DEFAULT_SETTINGS.bundleExportFolder;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Max Words per Bundle Part")
			.setDesc(
				"Auto-chunks large bundles into Part 1..N under NotebookLM's 500,000-word source limit (default: 400000)."
			)
			.addText((text) =>
				text
					.setPlaceholder("400000")
					.setValue(String(this.host.settings.bundleMaxWordsPerPart))
					.onChange(async (value) => {
						const parsed = parseInt(value, 10);
						if (!Number.isNaN(parsed) && parsed >= 1000 && parsed <= 500000) {
							this.host.settings.bundleMaxWordsPerPart = parsed;
							await this.host.saveSettings();
						}
					})
			);

		// --- Section 5: Vault Drop-Folder Watcher (Desktop & Mobile Sync) ---
		containerEl.createEl("h3", {
			text: "Vault Drop-Folder Watcher (Desktop & Mobile Sync)",
		});

		new Setting(containerEl)
			.setName("Enable Drop-Folder Watcher")
			.setDesc(
				"Automatically ingests new .nlm.json and .md files dropped into the watched vault folder (works across Obsidian Sync & Drive/Apps Script)."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.enableDropWatcher)
					.onChange(async (value) => {
						this.host.settings.enableDropWatcher = value;
						await this.host.saveSettings();
						await this.host.syncDropWatcher?.();
					})
			);

		new Setting(containerEl)
			.setName("Drop Folder Path")
			.setDesc('Watched folder path (default: "01_Inbox/NotebookLM/_drop").')
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_SETTINGS.dropFolderPath)
					.setValue(this.host.settings.dropFolderPath)
					.onChange(async (value) => {
						this.host.settings.dropFolderPath =
							value.trim() || DEFAULT_SETTINGS.dropFolderPath;
						await this.host.saveSettings();
						await this.host.syncDropWatcher?.();
					})
			);

		new Setting(containerEl)
			.setName("Archive Processed Drop Files")
			.setDesc(
				"Moves ingested drop files into _drop/_processed/ (and invalid files into _drop/_failed/) to prevent re-import loops."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.archiveProcessedDrops)
					.onChange(async (value) => {
						this.host.settings.archiveProcessedDrops = value;
						await this.host.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Manual Drop Folder Scan")
			.setDesc("Immediately scan the drop folder for any pending .nlm.json or .md files.")
			.addButton((btn) =>
				btn.setButtonText("Scan Drop Folder Now").onClick(async () => {
					if (!this.host.scanDropFolderNow) {
						new Notice("NotebookLM Importer: Drop watcher not initialized.");
						return;
					}
					const res = await this.host.scanDropFolderNow();
					new Notice(
						`Drop folder scan complete: ${res.processed} processed, ${res.skipped} skipped, ${res.failed} failed.`,
						5000
					);
				})
			);

		// --- Section 6: Direct Ingestion — Localhost HTTP Server & Chrome/Edge Extension ---
		containerEl.createEl("h3", {
			text: "Direct Ingestion: Localhost HTTP Server & Companion Extension (Desktop Only)",
		});

		if (!Platform.isDesktopApp) {
			containerEl.createEl("p", {
				text: "Localhost HTTP server is available on Obsidian Desktop only. On mobile, use HTML-aware Clipboard Import, the Import Modal, Vault Drop-Folder Watcher (via Sync), or obsidian://notebooklm-import?source=clipboard.",
				cls: "setting-item-description",
			});
			return;
		}

		const status = this.host.getHttpServerStatus();
		const statusEl = containerEl.createDiv({
			cls: "notebooklm-settings-status",
		});
		statusEl.createSpan({
			cls: `notebooklm-settings-dot ${status.running ? "is-running" : ""}`,
		});
		statusEl.createSpan({
			text: status.running
				? `Running on ${status.url} (GET /health, POST /ingest)`
				: "Stopped (opt-in — strictly bound to 127.0.0.1 with Bearer token)",
		});

		new Setting(containerEl)
			.setName("Enable Localhost HTTP Ingest Server")
			.setDesc(
				"Accepts authenticated JSON pushes from the Chrome/Edge Companion Extension, CLI scripts, or MCP bridges on 127.0.0.1."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.host.settings.httpServerEnabled)
					.onChange(async (value) => {
						this.host.settings.httpServerEnabled = value;
						await this.host.saveSettings();
						await this.host.syncHttpServer();
						this.display();
					})
			);

		new Setting(containerEl)
			.setName("Localhost Server Port")
			.setDesc("Loopback port (1024–65535, default: 27124).")
			.addText((text) =>
				text
					.setPlaceholder("27124")
					.setValue(String(this.host.settings.httpServerPort))
					.onChange(async (value) => {
						const port = parseInt(value, 10);
						if (!Number.isNaN(port) && port >= 1024 && port <= 65535) {
							this.host.settings.httpServerPort = port;
							await this.host.saveSettings();
							if (this.host.settings.httpServerEnabled) {
								await this.host.syncHttpServer();
							}
						}
					})
			);

		new Setting(containerEl)
			.setName("Bearer Auth Token")
			.setDesc(
				"Required in the Authorization: Bearer <token> header for POST /ingest and the Companion Extension."
			)
			.addText((text) => {
				text
					.setValue(this.host.settings.httpAuthToken || "(not generated yet)")
					.setDisabled(true);
				text.inputEl.addClass("notebooklm-token-input");
			})
			.addButton((btn) =>
				btn.setButtonText("Copy").onClick(async () => {
					const token = this.host.settings.httpAuthToken;
					if (!token) {
						new Notice("NotebookLM Importer: Generate a token first.");
						return;
					}
					const ok = await copyTextSafe(token);
					new Notice(
						ok
							? "NotebookLM Importer: Bearer token copied."
							: "NotebookLM Importer: Failed to copy token."
					);
				})
			)
			.addButton((btn) =>
				btn.setButtonText("Regenerate").onClick(async () => {
					await this.host.regenerateHttpAuthToken();
					new Notice("NotebookLM Importer: Generated new Bearer token.");
					this.display();
				})
			);

		// Companion Chrome/Edge Extension Quick Setup Box
		const extGuide = containerEl.createDiv({ cls: "notebooklm-ext-guide" });
		extGuide.createEl("strong", {
			text: "Chrome / Edge 1-Click Companion Extension Setup",
		});
		const steps = extGuide.createEl("ol");
		steps.createEl("li", {
			text: "Enable the Localhost HTTP Ingest Server above and copy your Bearer Auth Token.",
		});
		steps.createEl("li", {
			text: "Open chrome://extensions (or edge://extensions), turn on Developer Mode, and click Load Unpacked -> select the plugin's extension/ folder.",
		});
		steps.createEl("li", {
			text: "Click the extension icon, paste the Port & Bearer Token, verify Connected, then click Send to Obsidian directly on NotebookLM!",
		});
	}
}
