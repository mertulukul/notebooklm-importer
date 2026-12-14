export type IngestTransport =
	| "clipboard"
	| "modal"
	| "uri"
	| "extension"
	| "http-api"
	| "drop-folder";

export type ArtifactType =
	| "chat"
	| "studio_note"
	| "study_guide"
	| "briefing"
	| "faq"
	| "timeline"
	| "mind_map"
	| "audio"
	| "unknown";

export type SplitMode =
	| "auto"
	| "sentinel"
	| "heading"
	| "delimiter"
	| "briefing"
	| "study_guide"
	| "faq"
	| "timeline"
	| "chat";

export type StudyOutputFormat = "callouts" | "srs" | "plain";

export type CitationMode = "footnotes" | "preserve" | "strip";

export type ImportMode = "auto" | "preview";

export type SplitConfidence = "high" | "medium" | "low";

export type DuplicateBehavior = "SmartUpdate" | "Rename" | "Overwrite" | "Skip";

export type PromptLanguage = "tr" | "en";

export type PromptPresetId =
	| "atomic-zettels"
	| "study-guide"
	| "briefing"
	| "audio-summary";

export interface CitationMeta {
	index: number;
	sourceTitle: string;
	snippet?: string;
	url?: string;
}

export interface IngestPayload {
	schemaVersion: 1;
	transport: IngestTransport;
	importMode?: ImportMode;
	notebookTitle?: string;
	sourceUrl?: string;
	artifactType?: ArtifactType;
	rawMarkdown?: string;
	rawHtml?: string;
	citations?: CitationMeta[];
	mindMapTree?: unknown;
	targetFolder?: string;
	splitMode?: SplitMode;
}

export interface NotebookLMImporterSettings {
	targetFolder: string;
	splitMode: SplitMode;
	noteDelimiter: string;
	requireHeadingAfterDelimiter: boolean;
	minNoteBodyLength: number;
	normalizeLatexDelimiters: boolean;
	duplicateBehavior: DuplicateBehavior;

	defaultTags: string;
	autoExtractWikiLinks: boolean;
	wikiLinkTagPrefix: string;
	citationMode: CitationMode;
	generateBatchMoc: boolean;
	mocPrefix: string;
	promptLanguage: PromptLanguage;

	clipboardDefaultMode: ImportMode;
	httpServerEnabled: boolean;
	httpServerPort: number;
	httpAuthToken: string;

	// Phase 2: Active Study, Drop-Folder Watcher, Vault-Aware Linking, Two-Way Bundler
	studyOutputFormat: StudyOutputFormat;
	enableDropWatcher: boolean;
	dropFolderPath: string;
	archiveProcessedDrops: boolean;
	enableVaultLinking: boolean;
	enableRelatedNotesSection: boolean;
	relatedNotesHeading: string;
	enableInlineAutoLink: boolean;
	enablePromptVocabInjection: boolean;
	promptVocabLimit: number;
	bundleExportFolder: string;
	bundleMaxWordsPerPart: number;

	settingsVersion?: number;
}

export const DEFAULT_SETTINGS: NotebookLMImporterSettings = {
	targetFolder: "01_Inbox/NotebookLM",
	splitMode: "auto",
	noteDelimiter: "---",
	requireHeadingAfterDelimiter: true,
	minNoteBodyLength: 30,
	normalizeLatexDelimiters: true,
	duplicateBehavior: "SmartUpdate",

	defaultTags: "notebooklm",
	autoExtractWikiLinks: false,
	wikiLinkTagPrefix: "",
	citationMode: "footnotes",
	generateBatchMoc: true,
	mocPrefix: "_MOC - ",
	promptLanguage: "tr",

	clipboardDefaultMode: "preview",
	httpServerEnabled: false,
	httpServerPort: 27124,
	httpAuthToken: "",

	studyOutputFormat: "callouts",
	enableDropWatcher: false,
	dropFolderPath: "01_Inbox/NotebookLM/_drop",
	archiveProcessedDrops: true,
	enableVaultLinking: true,
	enableRelatedNotesSection: true,
	relatedNotesHeading: "İlgili Kasa Notları",
	enableInlineAutoLink: false,
	enablePromptVocabInjection: true,
	promptVocabLimit: 40,
	bundleExportFolder: "01_Inbox/NotebookLM/_exports",
	bundleMaxWordsPerPart: 400000,

	settingsVersion: 3,
};

export interface ParsedNote {
	id: string;
	cleanTitle: string;
	safeFileName: string;
	noteBody: string;
	tags: string[];
	date: string;
	sourceNotebook?: string;
	sourceUrl?: string;
	sourceType: ArtifactType;
	importBatch: string;
	mocLink?: string;
	parentTitle?: string;
	noteType?: string;
	timelineDate?: string;
	question?: string;
	prevNote?: string;
	nextNote?: string;
	citedIndices: number[];
	sources: string[];
	nlmHash: string;
	orderIndex: number;
	fullContent: string;
}

export interface SplitResult {
	batchId: string;
	date: string;
	strategyUsed: Exclude<SplitMode, "auto">;
	confidence: SplitConfidence;
	parentTitle?: string;
	sourceNotebook?: string;
	sourceUrl?: string;
	sourceType: ArtifactType;
	preamble?: string;
	notes: ParsedNote[];
}

export type NoteCollisionStatus =
	| "New"
	| "Unchanged"
	| "Safe Update"
	| "User Edited"
	| "Rename"
	| "Overwrite"
	| "Skip";

export interface PreviewNoteItem {
	note: ParsedNote;
	selected: boolean;
	editedTitle: string;
	editedFileName: string;
	collisionStatus: NoteCollisionStatus;
	existingPath?: string;
	resolvedPath: string;
}

export interface ImportSummary {
	batchId: string;
	created: number;
	updated: number;
	overwritten: number;
	skipped: number;
	failed: number;
	mocPath?: string;
	mocCreated?: boolean;
	createdPaths: string[];
	updatedPaths: string[];
}

export interface BatchUndoModifiedFile {
	path: string;
	previousContent: string;
}

export interface BatchUndoRecord {
	batchId: string;
	timestamp: number;
	targetFolder: string;
	createdPaths: string[];
	modifiedFiles: BatchUndoModifiedFile[];
	mocPath?: string;
	mocWasCreated?: boolean;
	mocPreviousContent?: string;
}

export interface IngestHttpResponse {
	statusCode: 200 | 202 | 400 | 401 | 403 | 413 | 500;
	body: {
		status: "imported" | "preview_opened" | "error";
		batchId?: string;
		created?: number;
		updated?: number;
		skipped?: number;
		mocPath?: string;
		noteCount?: number;
		error?: string;
	};
}

export interface IngestServerCallbacks {
	onIngest: (payload: IngestPayload) => Promise<IngestHttpResponse>;
	getVersion: () => string;
	getAuthToken: () => string;
}

export interface PromptPreset {
	id: PromptPresetId;
	label: Record<PromptLanguage, string>;
	description: Record<PromptLanguage, string>;
	template: Record<PromptLanguage, string>;
}

export interface ProtocolImportParams {
	source?: "clipboard";
	folder?: string;
	notebook?: string;
	mode?: ImportMode;
	splitMode?: SplitMode;
	artifactType?: ArtifactType;
}

export interface VaultConceptEntry {
	path: string;
	basename: string;
	aliases: string[];
	normalizedTerms: string[];
	score: number;
	isMoc: boolean;
}

export interface VaultLinkEnrichmentOptions {
	enableCanonicalize?: boolean;
	enableRelatedNotesSection?: boolean;
	relatedNotesHeading?: string;
	enableInlineAutoLink?: boolean;
	maxRelatedNotes?: number;
}

export interface VaultLinkEnrichment {
	body: string;
	canonicalizedCount: number;
	inlineLinkedCount: number;
	relatedNotes: string[];
}

export type BundleSourceType = "folder" | "moc" | "tag";

export interface BundleOptions {
	sourceType: BundleSourceType;
	target: string;
	bundleName?: string;
	maxWordsPerPart?: number;
	maxEmbedDepth?: number;
	excludeFolders?: string[];
	stripNoisyFrontmatter?: boolean;
	stripCommentsAndQueries?: boolean;
}

export interface BundlePart {
	partNumber: number;
	totalParts: number;
	fileName: string;
	content: string;
	wordCount: number;
	noteCount: number;
	includedPaths: string[];
}

export interface BundleResult {
	bundleName: string;
	sourceType: BundleSourceType;
	target: string;
	totalNotes: number;
	totalWords: number;
	exceedsSingleSourceCap: boolean;
	skippedPaths: string[];
	parts: BundlePart[];
}

export interface DropScanResult {
	processed: number;
	failed: number;
	skipped: number;
}

export interface DropWatcherCallbacks {
	onIngest: (payload: IngestPayload) => Promise<IngestHttpResponse>;
}

export type YamlSerializer = (obj: Record<string, unknown>) => string;
