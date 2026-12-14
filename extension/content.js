"use strict";

(() => {
	if (window.__nlmObsidianInjected) {
		return;
	}
	window.__nlmObsidianInjected = true;

	const FAB_ID = "nlm-obsidian-fab";
	const TOAST_ID = "nlm-obsidian-toast";
	let toastTimer = null;

	function extractNotebookTitle() {
		const titleSelectors = [
			'input[aria-label*="title" i]',
			'input[aria-label*="başlık" i]',
			'header h1',
			'[class*="notebook-title"]',
			'[data-testid*="notebook-title"]',
		];

		for (const selector of titleSelectors) {
			const el = document.querySelector(selector);
			if (!el) continue;
			const val =
				el.tagName === "INPUT" || el.tagName === "TEXTAREA"
					? el.value
					: el.textContent;
			if (val && val.trim().length > 0 && val.trim().length < 180) {
				const cleaned = val
					.trim()
					.replace(/\s*[-–—|]\s*NotebookLM\s*$/i, "")
					.trim();
				if (cleaned) return cleaned;
			}
		}

		const docTitle = (document.title || "")
			.replace(/\s*[-–—|]\s*NotebookLM\s*$/i, "")
			.trim();
		if (docTitle && docTitle.toLowerCase() !== "notebooklm") {
			return docTitle;
		}
		return undefined;
	}

	function extractVisibleSources() {
		const seen = new Set();
		const sources = [];
		const candidates = document.querySelectorAll(
			'[class*="source-title"], [class*="source-item"] [class*="title"], [aria-label*="source" i] [class*="title"], [data-testid*="source"]'
		);

		for (const el of candidates) {
			if (!isElementVisible(el)) continue;
			const text = (el.textContent || "").replace(/\s+/g, " ").trim();
			if (!text || text.length < 2 || text.length > 200) continue;
			const key = text.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			sources.push({
				index: sources.length + 1,
				sourceTitle: text,
			});
			if (sources.length >= 50) break;
		}

		return sources;
	}

	function isElementVisible(el) {
		if (!el || !(el instanceof HTMLElement)) return false;
		const style = window.getComputedStyle(el);
		if (
			style.display === "none" ||
			style.visibility === "hidden" ||
			style.opacity === "0"
		) {
			return false;
		}
		const rect = el.getBoundingClientRect();
		return rect.width > 10 && rect.height > 10;
	}

	function cloneElementCleanHtml(el) {
		const clone = el.cloneNode(true);
		const stripSelectors = [
			"button",
			"svg",
			"script",
			"style",
			`#${FAB_ID}`,
			`#${TOAST_ID}`,
			'[class*="action-bar"]',
			'[class*="feedback"]',
			'[class*="toolbar"]',
		];
		for (const sel of stripSelectors) {
			const nodes = clone.querySelectorAll(sel);
			for (const node of nodes) {
				// Keep numeric citation buttons intact as <sup> chips for the Obsidian pre-normalizer
				if (
					node.tagName === "BUTTON" &&
					/^\s*\[?\d+(?:\s*,\s*\d+)*\]?\s*$/.test(node.textContent || "")
				) {
					const sup = document.createElement("sup");
					sup.setAttribute("data-citation", "true");
					sup.textContent = (node.textContent || "").trim();
					node.replaceWith(sup);
					continue;
				}
				node.remove();
			}
		}
		return {
			rawHtml: clone.innerHTML.trim(),
			rawMarkdown: (clone.textContent || "").trim(),
		};
	}

	function captureActiveSelection() {
		const sel = window.getSelection();
		if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
			return null;
		}
		const text = sel.toString().trim();
		if (!text) {
			return null;
		}

		const wrapper = document.createElement("div");
		for (let i = 0; i < sel.rangeCount; i++) {
			wrapper.appendChild(sel.getRangeAt(i).cloneContents());
		}
		const cleaned = cloneElementCleanHtml(wrapper);
		return {
			rawHtml: cleaned.rawHtml || undefined,
			rawMarkdown: text,
			captureSource: "selection",
		};
	}

	function captureStudioOrChatContainer() {
		// 1. Open Studio Note / Study Guide / Briefing dialog or editor panel
		const studioSelectors = [
			'[role="dialog"] [class*="markdown"]',
			'[role="dialog"] [class*="note"]',
			'[class*="note-editor"] [contenteditable="true"]',
			'[class*="studio"] [class*="markdown"]',
			'[class*="note-content"]',
			'[class*="report-content"]',
		];

		for (const sel of studioSelectors) {
			const matches = Array.from(document.querySelectorAll(sel)).filter(
				(el) => isElementVisible(el) && (el.textContent || "").trim().length > 40
			);
			if (matches.length > 0) {
				const target = matches[matches.length - 1];
				const captured = cloneElementCleanHtml(target);
				if (captured.rawHtml || captured.rawMarkdown) {
					return {
						rawHtml: captured.rawHtml || undefined,
						rawMarkdown: captured.rawMarkdown,
						captureSource: "studio_note",
					};
				}
			}
		}

		// 2. Latest NotebookLM chat answer container
		const chatSelectors = [
			'[class*="to-user-message-card-content"]',
			'[class*="chat-message"] [class*="markdown"]',
			'[class*="response-container"]',
			'[class*="model-response"]',
			'article',
		];

		for (const sel of chatSelectors) {
			const matches = Array.from(document.querySelectorAll(sel)).filter(
				(el) => isElementVisible(el) && (el.textContent || "").trim().length > 30
			);
			if (matches.length > 0) {
				const latest = matches[matches.length - 1];
				const captured = cloneElementCleanHtml(latest);
				if (captured.rawHtml || captured.rawMarkdown) {
					return {
						rawHtml: captured.rawHtml || undefined,
						rawMarkdown: captured.rawMarkdown,
						captureSource: "chat",
					};
				}
			}
		}

		return null;
	}

	async function captureClipboardFallback() {
		if (!navigator.clipboard) {
			return null;
		}
		let rawHtml;
		let rawMarkdown = "";

		if (typeof navigator.clipboard.read === "function") {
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
				// Fall through to readText
			}
		}

		if (!rawMarkdown && typeof navigator.clipboard.readText === "function") {
			try {
				rawMarkdown = await navigator.clipboard.readText();
			} catch (_err) {
				// Ignore clipboard permission errors
			}
		}

		if ((rawHtml && rawHtml.trim()) || (rawMarkdown && rawMarkdown.trim())) {
			return {
				rawHtml: rawHtml && rawHtml.trim() ? rawHtml : undefined,
				rawMarkdown: rawMarkdown.trim(),
				captureSource: "clipboard",
			};
		}
		return null;
	}

	function detectArtifactType(text, captureSource) {
		const sample = (text || "").slice(0, 4000);
		if (
			/(?:^|\n)#*\s*(?:Study Guide|Çalışma Rehberi|Answer Key|Cevap Anahtarı|Glossary|Sözlük|Terimler Sözlüğü)/i.test(
				sample
			)
		) {
			return "study_guide";
		}
		if (
			/(?:^|\n)#*\s*(?:FAQ|Frequently Asked Questions|Sıkça Sorulan Sorular|SSS)\b/i.test(
				sample
			)
		) {
			return "faq";
		}
		if (
			/(?:^|\n)#*\s*(?:Timeline|Zaman Çizelgesi)\b/i.test(sample)
		) {
			return "timeline";
		}
		if (
			/(?:^|\n)#*\s*(?:Briefing Doc|Özet Belgesi|Executive Summary|Yönetici Özeti)\b/i.test(
				sample
			)
		) {
			return "briefing";
		}
		if (/(?:Audio Overview|Sesli Özet|\[\d{1,2}:\d{2}\])/i.test(sample)) {
			return "audio";
		}
		if (captureSource === "studio_note") {
			return "studio_note";
		}
		if (captureSource === "chat") {
			return "chat";
		}
		return "unknown";
	}

	async function captureAndSend(preferSelectionOnly) {
		const fab = document.getElementById(FAB_ID);
		if (fab) {
			fab.classList.add("nlm-obsidian-loading");
		}

		try {
			let captured = captureActiveSelection();
			if (!captured && !preferSelectionOnly) {
				captured = captureStudioOrChatContainer();
			}
			if (!captured) {
				captured = await captureClipboardFallback();
			}

			if (!captured) {
				showToast(
					"Nothing selected or copied. Highlight text or click Copy in NotebookLM first.",
					"warn"
				);
				return { ok: false, error: "No content captured." };
			}

			const notebookTitle = extractNotebookTitle();
			const citations = extractVisibleSources();
			const artifactType = detectArtifactType(
				captured.rawMarkdown,
				captured.captureSource
			);

			const payload = {
				notebookTitle,
				sourceUrl: window.location.href,
				artifactType,
				rawMarkdown: captured.rawMarkdown,
				rawHtml: captured.rawHtml,
				citations: citations.length > 0 ? citations : undefined,
			};

			const response = await chrome.runtime.sendMessage({
				type: "NLM_SEND_TO_OBSIDIAN",
				payload,
			});

			if (!response || !response.ok) {
				showToast(
					(response && response.error) ||
						"Failed to send to Obsidian. Check connection in extension popup.",
					"error"
				);
				return response || { ok: false, error: "Unknown error" };
			}

			const data = response.data || {};
			if (response.statusCode === 202 || data.status === "preview_opened") {
				const count = data.noteCount || 0;
				showToast(
					`Opened Preview in Obsidian${count ? ` (${count} notes)` : ""}`,
					"info"
				);
			} else {
				const created = data.created || 0;
				const updated = data.updated || 0;
				const skipped = data.skipped || 0;
				const parts = [];
				if (created > 0) parts.push(`${created} created`);
				if (updated > 0) parts.push(`${updated} updated`);
				if (skipped > 0) parts.push(`${skipped} skipped`);
				const mocTag = data.mocPath ? " (+MOC)" : "";
				showToast(
					`Obsidian: ${parts.join(", ") || "imported"}${mocTag}`,
					"success"
				);
			}

			return response;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			showToast(`Obsidian sync error: ${msg}`, "error");
			return { ok: false, error: msg };
		} finally {
			if (fab) {
				fab.classList.remove("nlm-obsidian-loading");
			}
		}
	}

	function showToast(message, variant) {
		let toast = document.getElementById(TOAST_ID);
		if (!toast) {
			toast = document.createElement("div");
			toast.id = TOAST_ID;
			toast.setAttribute("role", "status");
			toast.setAttribute("aria-live", "polite");
			document.body.appendChild(toast);
		}

		toast.textContent = message;
		toast.className = `nlm-obsidian-toast nlm-obsidian-toast-${variant || "info"} nlm-obsidian-toast-visible`;

		if (toastTimer) {
			clearTimeout(toastTimer);
		}
		toastTimer = setTimeout(() => {
			if (toast) {
				toast.classList.remove("nlm-obsidian-toast-visible");
			}
		}, 4500);
	}

	function injectFloatingButton() {
		if (document.getElementById(FAB_ID)) {
			return;
		}

		const btn = document.createElement("button");
		btn.id = FAB_ID;
		btn.type = "button";
		btn.title = "Send selection, Studio note, or latest chat answer to Obsidian (Alt+Shift+O)";
		btn.textContent = "Send to Obsidian";
		btn.addEventListener("click", () => {
			void captureAndSend(false);
		});

		document.body.appendChild(btn);
	}

	// Keyboard shortcut inside page (Alt+Shift+O)
	document.addEventListener("keydown", (e) => {
		if (e.altKey && e.shiftKey && (e.key === "O" || e.key === "o")) {
			e.preventDefault();
			void captureAndSend(false);
		}
	});

	// Listen for commands from popup or background service worker
	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		if (!message || typeof message !== "object") {
			return false;
		}
		if (message.type === "NLM_TRIGGER_SEND") {
			captureAndSend(false).then((res) => sendResponse(res));
			return true;
		}
		if (message.type === "NLM_CAPTURE_SELECTION") {
			captureAndSend(true).then((res) => sendResponse(res));
			return true;
		}
		return false;
	});

	if (document.body) {
		injectFloatingButton();
	} else {
		document.addEventListener("DOMContentLoaded", injectFloatingButton);
	}
})();
