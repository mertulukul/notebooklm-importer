"use strict";

const portInput = document.getElementById("portInput");
const tokenInput = document.getElementById("tokenInput");
const toggleTokenBtn = document.getElementById("toggleTokenBtn");
const importModeSelect = document.getElementById("importModeSelect");
const splitModeSelect = document.getElementById("splitModeSelect");
const folderInput = document.getElementById("folderInput");
const saveBtn = document.getElementById("saveBtn");
const testBtn = document.getElementById("testBtn");
const sendNowBtn = document.getElementById("sendNowBtn");
const statusBox = document.getElementById("statusBox");
const connBadge = document.getElementById("connBadge");

function setStatus(message, variant) {
	statusBox.textContent = message;
	statusBox.className = variant || "";
}

function setBadge(label, variant) {
	connBadge.textContent = label;
	connBadge.className = `badge ${variant || ""}`.trim();
}

function readFormConfig() {
	return {
		port: Number.parseInt(portInput.value, 10) || 27124,
		authToken: tokenInput.value.trim(),
		importMode: importModeSelect.value === "preview" ? "preview" : "auto",
		splitMode: splitModeSelect.value || "auto",
		targetFolder: folderInput.value.trim(),
	};
}

async function loadInitialConfig() {
	const res = await chrome.runtime.sendMessage({ type: "NLM_GET_CONFIG" });
	if (res && res.ok && res.config) {
		const cfg = res.config;
		portInput.value = String(cfg.port || 27124);
		tokenInput.value = cfg.authToken || "";
		importModeSelect.value = cfg.importMode || "auto";
		splitModeSelect.value = cfg.splitMode || "auto";
		folderInput.value = cfg.targetFolder || "";
	}
}

async function handleSave() {
	const cfg = readFormConfig();
	await chrome.runtime.sendMessage({ type: "NLM_SAVE_CONFIG", config: cfg });
	setStatus("Settings saved.", "ok");
}

async function handleTestConnection() {
	const cfg = readFormConfig();
	await chrome.runtime.sendMessage({ type: "NLM_SAVE_CONFIG", config: cfg });
	setStatus("Testing connection to Obsidian...", "");

	const res = await chrome.runtime.sendMessage({
		type: "NLM_HEALTH_CHECK",
		port: cfg.port,
		authToken: cfg.authToken,
	});

	if (res && res.ok) {
		if (res.authenticated) {
			setBadge(`v${res.version || "2.1"} OK`, "ok");
			setStatus(
				`Connected to Obsidian (v${res.version || "2.1.0"}) — Bearer token verified.`,
				"ok"
			);
		} else {
			setBadge("Auth Error", "warn");
			setStatus(
				`Reached Obsidian (v${res.version || "2.1.0"}), but Bearer token is missing or invalid.`,
				"warn"
			);
		}
	} else {
		setBadge("Offline", "err");
		setStatus(
			(res && res.error) || "Could not connect to Obsidian localhost server.",
			"err"
		);
	}
}

async function readPopupClipboard() {
	let rawHtml;
	let rawMarkdown = "";

	if (navigator.clipboard && typeof navigator.clipboard.read === "function") {
		try {
			const items = await navigator.clipboard.read();
			for (const item of items) {
				if (!rawHtml && item.types.includes("text/html")) {
					rawHtml = await (await item.getType("text/html")).text();
				}
				if (!rawMarkdown && item.types.includes("text/plain")) {
					rawMarkdown = await (await item.getType("text/plain")).text();
				}
			}
		} catch (_err) {
			// Fallback to readText
		}
	}

	if (!rawMarkdown && navigator.clipboard && typeof navigator.clipboard.readText === "function") {
		try {
			rawMarkdown = await navigator.clipboard.readText();
		} catch (_err) {
			// Ignore
		}
	}

	return {
		rawHtml: rawHtml && rawHtml.trim() ? rawHtml : undefined,
		rawMarkdown: rawMarkdown.trim(),
	};
}

async function handleSendNow() {
	const cfg = readFormConfig();
	await chrome.runtime.sendMessage({ type: "NLM_SAVE_CONFIG", config: cfg });
	setStatus("Capturing content and sending to Obsidian...", "");

	const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
	const activeTab = tabs[0];

	// If active tab is NotebookLM, trigger the content script capture first
	if (
		activeTab &&
		typeof activeTab.id === "number" &&
		typeof activeTab.url === "string" &&
		activeTab.url.startsWith("https://notebooklm.google.com/")
	) {
		try {
			const res = await chrome.tabs.sendMessage(activeTab.id, {
				type: "NLM_TRIGGER_SEND",
			});
			if (res && res.ok) {
				const data = res.data || {};
				if (res.statusCode === 202 || data.status === "preview_opened") {
					setStatus(
						`Opened Preview in Obsidian (${data.noteCount || 0} notes).`,
						"ok"
					);
				} else {
					setStatus(
						`Imported: ${data.created || 0} created, ${data.updated || 0} updated, ${data.skipped || 0} skipped${data.mocPath ? " (+MOC)" : ""}.`,
						"ok"
					);
				}
				return;
			}
			if (res && res.error) {
				setStatus(res.error, "err");
				return;
			}
		} catch (_err) {
			// Fall back to clipboard capture below if tab wasn't reloaded after extension install
		}
	}

	// Fallback: send directly from clipboard
	const clip = await readPopupClipboard();
	if (!clip.rawMarkdown && !clip.rawHtml) {
		setStatus(
			"Clipboard is empty. Open NotebookLM or copy content first.",
			"warn"
		);
		return;
	}

	const notebookTitle =
		activeTab && activeTab.title
			? activeTab.title.replace(/\s*[-–—|]\s*NotebookLM\s*$/i, "").trim()
			: undefined;

	const res = await chrome.runtime.sendMessage({
		type: "NLM_SEND_TO_OBSIDIAN",
		payload: {
			notebookTitle,
			sourceUrl: activeTab ? activeTab.url : undefined,
			rawMarkdown: clip.rawMarkdown,
			rawHtml: clip.rawHtml,
			importMode: cfg.importMode,
			splitMode: cfg.splitMode,
			targetFolder: cfg.targetFolder || undefined,
		},
	});

	if (res && res.ok) {
		const data = res.data || {};
		if (res.statusCode === 202 || data.status === "preview_opened") {
			setStatus(
				`Opened Preview in Obsidian (${data.noteCount || 0} notes).`,
				"ok"
			);
		} else {
			setStatus(
				`Imported from clipboard: ${data.created || 0} created, ${data.updated || 0} updated${data.mocPath ? " (+MOC)" : ""}.`,
				"ok"
			);
		}
	} else {
		setStatus((res && res.error) || "Failed to send to Obsidian.", "err");
	}
}

toggleTokenBtn.addEventListener("click", () => {
	const isPassword = tokenInput.type === "password";
	tokenInput.type = isPassword ? "text" : "password";
	toggleTokenBtn.textContent = isPassword ? "Hide" : "Show";
});

saveBtn.addEventListener("click", () => {
	void handleSave();
});

testBtn.addEventListener("click", () => {
	void handleTestConnection();
});

sendNowBtn.addEventListener("click", () => {
	void handleSendNow();
});

void loadInitialConfig();
