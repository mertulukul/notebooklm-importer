import { Notice } from "obsidian";
import { PromptLanguage, PromptPreset, PromptPresetId } from "./types";

export const PROMPT_PRESETS: PromptPreset[] = [
	{
		id: "atomic-zettels",
		label: {
			tr: "Atomik Notlar (Zettelkasten)",
			en: "Atomic Notes (Zettelkasten)",
		},
		description: {
			tr: "Kaynakları tek kavramlı, [[Wiki-link]] bağlantılı atomik Obsidian notlarına böler.",
			en: "Splits sources into single-concept atomic Obsidian notes with [[Wiki-links]].",
		},
		template: {
			tr: [
				"Kaynaklardaki temel kavramları, ilkeleri ve bulguları Obsidian Zettelkasten kasam için bağımsız, atomik notlara ayır.",
				"",
				"KESİN FORMAT KURALLARI:",
				"1. Her yeni notun arasına kendi satırında YALNIZCA şu ayırıcıyı koy: ===NOTE===",
				"2. Her not tam olarak tek bir `# Başlık` satırıyla başlasın (başlıkta kalın yazı, numara veya [1] atfı kullanma).",
				"3. Başlığın hemen altındaki satıra isteğe bağlı şu meta satırını ekle: [meta: type=concept]",
				"4. Her not yalnızca TEK bir ana fikri açıklasın (150–300 kelime), kendi başına anlaşılır olsun.",
				"5. Diğer önemli kavramlara doğal akış içinde [[Kavram Adı]] biçiminde Wiki-link ver.",
				"6. Matematiksel ifadelerde Obsidian uyumlu `$...$` ve `$$...$$` LaTeX sözdizimini kullan.",
				"7. Yalnızca yüklü kaynaklara dayan ve kaynak atıflarını satır içinde [1], [2] şeklinde koru.",
				"8. Giriş veya kapanış sohbet cümlesi yazma; doğrudan ilk notla başla.",
			].join("\n"),
			en: [
				"Break down the key concepts, principles, and findings from the sources into standalone atomic notes for my Obsidian Zettelkasten vault.",
				"",
				"STRICT FORMAT RULES:",
				"1. Separate every note with ONLY this delimiter on its own line: ===NOTE===",
				"2. Start each note with a clean `# Title` heading (no bolding, numbering, or [1] citations in the heading).",
				"3. Optionally add this metadata line right below the heading: [meta: type=concept]",
				"4. Keep each note focused on ONE atomic idea (150–300 words) and self-contained.",
				"5. Link related key concepts naturally using Obsidian [[Concept Name]] Wiki-links.",
				"6. Format math expressions with Obsidian-compatible `$...$` and `$$...$$` LaTeX syntax.",
				"7. Stay strictly grounded in the sources and preserve inline citations like [1], [2].",
				"8. Do not include intro or outro chatter; start directly with the first note.",
			].join("\n"),
		},
	},
	{
		id: "study-guide",
		label: {
			tr: "Çalışma Rehberi & Soru-Cevap",
			en: "Study Guide & Q&A Cards",
		},
		description: {
			tr: "Aktif tekrar için soru-cevap callout'ları ve kavram sözlüğü notları üretir.",
			en: "Generates active-recall Q&A callouts and key-term notes for studying.",
		},
		template: {
			tr: [
				"Kaynaklardan sınav ve aktif tekrar (active recall) odaklı, Obsidian uyumlu atomik çalışma notları oluştur.",
				"",
				"KESİN FORMAT KURALLARI:",
				"1. Her ayrı konu veya soru-cevap kartının arasına kendi satırında YALNIZCA şu ayırıcıyı koy: ===NOTE===",
				"2. Her not temiz bir `# Konu veya Kavram Başlığı` ile başlasın (başlıkta numara, kalın yazı veya [1] olmasın).",
				"3. Başlığın hemen altına `[meta: type=study_guide]` ekle.",
				"4. Her not şu yapıyı izlesin:",
				"   - Kısa özet (2–3 madde)",
				"   - Obsidian katlanabilir soru-cevap kutusu:",
				"     > [!question]- Soru metni?",
				"     > Net ve kaynak temelli cevap [1].",
				"   - İlgili kavramlar: [[Kavram 1]], [[Kavram 2]]",
				"5. Formüllerde `$...$` / `$$...$$` kullan, satır içi [1] atıflarını koru.",
				"6. Sadece notları üret; giriş/kapanış açıklaması yazma.",
			].join("\n"),
			en: [
				"Create Obsidian-ready atomic study notes focused on exam preparation and active recall from the sources.",
				"",
				"STRICT FORMAT RULES:",
				"1. Separate every topic or Q&A note with ONLY this delimiter on its own line: ===NOTE===",
				"2. Start each note with a clean `# Topic or Concept Title` (no numbering, bolding, or [1] citations in the heading).",
				"3. Add `[meta: type=study_guide]` right below the heading.",
				"4. Structure each note as:",
				"   - Brief summary (2–3 bullets)",
				"   - Collapsible Obsidian Q&A callout:",
				"     > [!question]- Question text?",
				"     > Concise source-grounded answer [1].",
				"   - Related concepts: [[Concept 1]], [[Concept 2]]",
				"5. Use `$...$` / `$$...$$` for math and preserve inline citations like [1].",
				"6. Output only the notes with no intro or outro commentary.",
			].join("\n"),
		},
	},
	{
		id: "briefing",
		label: {
			tr: "Özet Brifing & Kavram Haritası",
			en: "Briefing Doc & Concept Map",
		},
		description: {
			tr: "Üst özet + alt tema notları üreterek otomatik MOC indeksine hazırlar.",
			en: "Creates an overview plus thematic child notes ready for an auto-generated MOC.",
		},
		template: {
			tr: [
				"Kaynakları yönetici özeti (Briefing) ve bağlantılı tema notları halinde sentezle.",
				"",
				"KESİN FORMAT KURALLARI:",
				"1. Her notu kendi satırında YALNIZCA `===NOTE===` satırıyla ayır.",
				"2. İlk not genel özet olsun (`# Genel Bakış - <Ana Konu>` ve `[meta: type=briefing]`), diğer tüm alt tema notlarına [[Tema Başlığı]] ile bağlantı versin.",
				"3. Sonraki her not tek bir ana temayı, kanıtları, karşıt görüşleri ve çıkarımları işlesin (`[meta: type=concept | parent=Genel Bakış]`).",
				"4. Başlıklarda kalın yazı, numara veya [1] atfı kullanma.",
				"5. Karşılaştırmalar için temiz Markdown tabloları, önemli kavramlar için [[Wiki-link]] kullan.",
				"6. Kaynak atıflarını [1], [2] biçiminde koru; giriş veya kapanış cümlesi ekleme.",
			].join("\n"),
			en: [
				"Synthesize the sources into an executive briefing overview plus linked thematic notes.",
				"",
				"STRICT FORMAT RULES:",
				"1. Separate every note with ONLY `===NOTE===` on its own line.",
				"2. Make the first note an overview (`# Overview - <Main Topic>` with `[meta: type=briefing]`) linking to every thematic note via [[Theme Title]].",
				"3. Make each subsequent note cover one major theme, evidence, tensions, and takeaways (`[meta: type=concept | parent=Overview]`).",
				"4. Keep `# Headings` clean (no bolding, numbering, or [1] citations inside headings).",
				"5. Use clean Markdown tables for comparisons and [[Wiki-links]] for key concepts.",
				"6. Preserve inline citations like [1], [2]; omit any intro or outro chatter.",
			].join("\n"),
		},
	},
	{
		id: "audio-summary",
		label: {
			tr: "Sesli Özet & Bölüm Notları",
			en: "Audio Overview & Chapter Notes",
		},
		description: {
			tr: "Sesli özet veya transkriptleri [DD:SS] zaman damgalı bölüm notlarına dönüştürür.",
			en: "Turns audio overviews or transcripts into [MM:SS] timestamped chapter notes.",
		},
		template: {
			tr: [
				"Bu kaynaklardaki tartışmayı veya transkripti bölüm bazlı, zaman damgalı Obsidian notlarına dönüştür.",
				"",
				"KESİN FORMAT KURALLARI:",
				"1. Her bölüm notunu kendi satırında YALNIZCA `===NOTE===` ile ayır.",
				"2. Her not temiz bir `# Bölüm Başlığı` ile başlasın ve hemen altında `[meta: type=audio]` satırı yer alsın.",
				"3. Önemli noktaları zaman damgası varsa `- **03:45** — Temel fikir...` formatında, yoksa tematik maddeler halinde özetle.",
				"4. Öne çıkan kavramları [[Kavram]] olarak bağla ve kritik alıntıları `>` blok alıntısı içine al.",
				"5. Kaynak atıflarını [1] biçiminde koru; yalnızca notları yaz.",
			].join("\n"),
			en: [
				"Turn this discussion or transcript into structured chapter notes for Obsidian.",
				"",
				"STRICT FORMAT RULES:",
				"1. Separate every chapter note with ONLY `===NOTE===` on its own line.",
				"2. Start each note with a clean `# Chapter Title` followed immediately by `[meta: type=audio]`.",
				"3. Summarize key points using `- **03:45** — Key insight...` when timestamps are available, or concise bullets otherwise.",
				"4. Link notable concepts with [[Concept]] and highlight key quotes using `>` blockquotes.",
				"5. Preserve inline citations like [1]; output only the notes.",
			].join("\n"),
		},
	},
];

export function getPromptPreset(id: PromptPresetId): PromptPreset {
	const found = PROMPT_PRESETS.find((preset) => preset.id === id);
	return found ?? PROMPT_PRESETS[0];
}

export function getPromptText(
	id: PromptPresetId,
	lang: PromptLanguage,
	vaultConcepts?: string[]
): string {
	const preset = getPromptPreset(id);
	const base = preset.template[lang] || preset.template.en;

	if (!vaultConcepts || vaultConcepts.length === 0) {
		return base;
	}

	const uniqueConcepts: string[] = [];
	const seen = new Set<string>();
	for (const raw of vaultConcepts) {
		const cleaned = raw.normalize("NFC").trim();
		const key = cleaned.toLocaleLowerCase("tr-TR");
		if (cleaned && !seen.has(key)) {
			seen.add(key);
			uniqueConcepts.push(`[[${cleaned}]]`);
		}
	}

	if (uniqueConcepts.length === 0) {
		return base;
	}

	const vocabHeader =
		lang === "tr"
			? "MEVCUT KASA KAVRAMLARI (ilgili olduğunda tam olarak şu [[Kavram]] adlarını kullan):"
			: "EXISTING VAULT CONCEPTS (use these exact [[Concept]] names when relevant):";

	return `${base}\n\n${vocabHeader}\n${uniqueConcepts.join(", ")}`;
}

async function writeTextToClipboard(text: string): Promise<boolean> {
	if (
		typeof navigator !== "undefined" &&
		navigator.clipboard &&
		typeof navigator.clipboard.writeText === "function"
	) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// Fall through to legacy textarea copy
		}
	}

	if (typeof document !== "undefined" && document.body) {
		try {
			const textarea = document.createElement("textarea");
			textarea.value = text;
			textarea.setAttribute("readonly", "");
			textarea.style.position = "fixed";
			textarea.style.opacity = "0";
			document.body.appendChild(textarea);
			textarea.select();
			const ok = document.execCommand("copy");
			document.body.removeChild(textarea);
			return ok;
		} catch {
			return false;
		}
	}

	return false;
}

export async function copyPromptPreset(
	id: PromptPresetId,
	lang: PromptLanguage,
	vaultConcepts?: string[]
): Promise<boolean> {
	const preset = getPromptPreset(id);
	const text = getPromptText(id, lang, vaultConcepts);
	const copied = await writeTextToClipboard(text);
	const injectedCount = vaultConcepts?.filter((c) => c.trim().length > 0).length ?? 0;

	if (copied) {
		const vocabSuffix =
			injectedCount > 0
				? lang === "tr"
					? ` + ${injectedCount} kasa kavramı`
					: ` + ${injectedCount} vault concepts`
				: "";
		const message =
			lang === "tr"
				? `NotebookLM istemi kopyalandı: "${preset.label.tr}" (===NOTE===${vocabSuffix})`
				: `Copied NotebookLM prompt: "${preset.label.en}" (===NOTE===${vocabSuffix})`;
		new Notice(message, 4000);
	} else {
		const errMsg =
			lang === "tr"
				? "NotebookLM istemi panoya kopyalanamadı."
				: "Failed to copy NotebookLM prompt to clipboard.";
		new Notice(errMsg, 4000);
	}

	return copied;
}
