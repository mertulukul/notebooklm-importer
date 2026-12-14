"use strict";

const DEFAULT_CONFIG = {
	port: 27124,
	authToken: "",
	importMode: "auto",
	splitMode: "auto",
	targetFolder: "",
};

const CONTEXT_MENU_ID = "nlm-send-selection-to-obsidian";

async function loadConfig() {
	return new Promise((resolve) => {
		chrome.storage.local.get(DEFAULT_CONFIG, (items) => {
			resolve({
				port: normalizePort(items.port),
				authToken: typeof items.authToken === "string" ? items.authToken.trim() : "",
				importMode: items.importMode === "preview" ? "preview" : "auto",
				splitMode: typeof items.splitMode === "string" && items.splitMode ? items.splitMode : "auto",
				targetFolder: typeof items.targetFolder === "string" ? items.targetFolder.trim() : "",
			});
		});
	});
}

async function saveConfig(partial) {
	const current = await loadConfig();
	const next = {
		port: partial.port !== undefined ? normalizePort(partial.port) : current.port,
		authToken:
			typeof partial.authToken === "string"
				? partial.authToken.trim()
				: current.authToken,
		importMode:
			partial.importMode === "preview" || partial.importMode === "auto"
				? partial.importMode
				: current.importMode,
		splitMode:
			typeof partial.splitMode === "string" && partial.splitMode.trim()
				? partial.splitMode.trim()
				: current.splitMode,
		targetFolder:
			typeof partial.targetFolder === "string"
				? partial.targetFolder.trim()
				: current.targetFolder,
	};

	return new Promise((resolve) => {
		chrome.storage.local.set(next, () => resolve(next));
	});
}

function normalizePort(raw) {
	const parsed = Number.parseInt(String(raw ?? ""), 10);
	if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
		return parsed;
	}
	return DEFAULT_CONFIG.port;
}

async function checkHealth(overridePort, overrideToken) {
	const cfg = await loadConfig();
	const port = overridePort !== undefined ? normalizePort(overridePort) : cfg.port;
	const token =
		typeof overrideToken === "string" ? overrideToken.trim() : cfg.authToken;

	const headers = {};
	if (token) {
		headers["Authorization"] = `Bearer ${token}`;
	}

	try {
		const res = await fetch(`http://127.0.0.1:${port}/health`, {
			method: "GET",
			headers,
		});
		const data = await res.json().catch(() => ({}));
		return {
			ok: res.ok,
			statusCode: res.status,
			version: data.version || null,
			authenticated: Boolean(data.authenticated),
			error: res.ok ? null : data.error || `HTTP ${res.status}`,
		};
	} catch (_err) {
		return {
			ok: false,
			statusCode: 0,
			version: null,
			authenticated: false,
			error: `Cannot reach Obsidian on 127.0.0.1:${port}. Ensure Obsidian is open and Local HTTP Server is enabled.`,
		};
	}
}

async function sendToObsidian(incomingPayload) {
	const cfg = await loadConfig();

	if (!cfg.authToken) {
		return {
			ok: false,
			statusCode: 401,
			error:
				"Bearer token is not configured. Open the extension popup and paste your token from Obsidian settings.",
		};
	}

	const payload = {
		schemaVersion: 1,
		transport: "extension",
		importMode: incomingPayload.importMode || cfg.importMode,
		splitMode: incomingPayload.splitMode || cfg.splitMode,
		artifactType: incomingPayload.artifactType || "unknown",
		notebookTitle: incomingPayload.notebookTitle || undefined,
		sourceUrl: incomingPayload.sourceUrl || undefined,
		rawMarkdown: incomingPayload.rawMarkdown || undefined,
		rawHtml: incomingPayload.rawHtml || undefined,
		citations:
			Array.isArray(incomingPayload.citations) &&
			incomingPayload.citations.length > 0
				? incomingPayload.citations
				: undefined,
		targetFolder: incomingPayload.targetFolder || cfg.targetFolder || undefined,
	};

	if (
		(!payload.rawMarkdown || !payload.rawMarkdown.trim()) &&
		(!payload.rawHtml || !payload.rawHtml.trim())
	) {
		return {
			ok: false,
			statusCode: 400,
			error: "No content captured to send to Obsidian.",
		};
	}

	try {
		const res = await fetch(`http://127.0.0.1:${cfg.port}/ingest`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${cfg.authToken}`,
			},
			body: JSON.stringify(payload),
		});

		const data = await res.json().catch(() => ({}));
		if (res.status === 401) {
			return {
				ok: false,
				statusCode: 401,
				data,
				error: "Unauthorized: Bearer token does not match Obsidian settings.",
			};
		}

		return {
			ok: res.status === 200 || res.status === 202,
			statusCode: res.status,
			data,
			error:
				res.status === 200 || res.status === 202
					? null
					: data.error || `HTTP ${res.status}`,
		};
	} catch (_err) {
		return {
			ok: false,
			statusCode: 0,
			error: `Cannot reach Obsidian on 127.0.0.1:${cfg.port}. Enable Local HTTP Server in Obsidian settings.`,
		};
	}
}

function registerContextMenu() {
	chrome.contextMenus.removeAll(() => {
		chrome.contextMenus.create({
			id: CONTEXT_MENU_ID,
			title: "Send Selection to Obsidian (NotebookLM)",
			contexts: ["selection"],
			documentUrlPatterns: ["https://notebooklm.google.com/*"],
		});
	});
}

chrome.runtime.onInstalled.addListener(() => {
	registerContextMenu();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
	if (info.menuItemId !== CONTEXT_MENU_ID) {
		return;
	}

	if (tab && typeof tab.id === "number") {
		try {
			await chrome.tabs.sendMessage(tab.id, { type: "NLM_CAPTURE_SELECTION" });
			return;
		} catch (_err) {
			// Fall back to raw selectionText below if content script is unavailable
		}
	}

	if (info.selectionText && info.selectionText.trim()) {
		await sendToObsidian({
			rawMarkdown: info.selectionText.trim(),
			sourceUrl: tab && tab.url ? tab.url : info.pageUrl,
			notebookTitle:
				tab && tab.title
					? tab.title.replace(/\s*[-–—|]\s*NotebookLM\s*$/i, "").trim()
					: undefined,
			artifactType: "chat",
		});
	}
});

chrome.commands.onCommand.addListener(async (command) => {
	if (command !== "send-to-obsidian") {
		return;
	}

	const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
	const activeTab = tabs[0];
	if (
		activeTab &&
		typeof activeTab.id === "number" &&
		typeof activeTab.url === "string" &&
		activeTab.url.startsWith("https://notebooklm.google.com/")
	) {
		try {
			await chrome.tabs.sendMessage(activeTab.id, { type: "NLM_TRIGGER_SEND" });
		} catch (_err) {
			// Ignore if content script is not yet injected
		}
	}
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!sender || sender.id !== chrome.runtime.id) {
		return false;
	}
	if (!message || typeof message !== "object") {
		return false;
	}

	const isExtensionPage = !sender.tab;

	if (message.type === "NLM_SEND_TO_OBSIDIAN") {
		sendToObsidian(message.payload || {})
			.then((res) => sendResponse(res))
			.catch((err) =>
				sendResponse({
					ok: false,
					statusCode: 500,
					error: err instanceof Error ? err.message : String(err),
				})
			);
		return true;
	}

	if (
		message.type === "NLM_HEALTH_CHECK" ||
		message.type === "NLM_GET_CONFIG" ||
		message.type === "NLM_SAVE_CONFIG"
	) {
		if (!isExtensionPage) {
			sendResponse({
				ok: false,
				statusCode: 403,
				error: "Forbidden sender context.",
			});
			return false;
		}
	}

	if (message.type === "NLM_HEALTH_CHECK") {
		checkHealth(message.port, message.authToken)
			.then((res) => sendResponse(res))
			.catch((err) =>
				sendResponse({
					ok: false,
					statusCode: 0,
					error: err instanceof Error ? err.message : String(err),
				})
			);
		return true;
	}

	if (message.type === "NLM_GET_CONFIG") {
		loadConfig().then((cfg) => sendResponse({ ok: true, config: cfg }));
		return true;
	}

	if (message.type === "NLM_SAVE_CONFIG") {
		saveConfig(message.config || {}).then((cfg) =>
			sendResponse({ ok: true, config: cfg })
		);
		return true;
	}

	return false;
});
