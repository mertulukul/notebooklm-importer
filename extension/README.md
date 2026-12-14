# NotebookLM to Obsidian — Chrome / Edge Companion Extension (MV3)

Send NotebookLM chat answers, Studio notes, Study Guides, FAQs, and selected passages directly into your Obsidian vault with 1 click—preserving KaTeX math, tables, citations, and notebook provenance.

---

## Kurulum (Türkçe)

1. **Obsidian eklentisinde yerel HTTP sunucusunu açın:**
   - Obsidian → **Ayarlar (Settings)** → **NotebookLM Importer** → **Local HTTP Ingest Server** seçeneğini açın.
   - **Port** (varsayılan `27124`) ve **Bearer Auth Token** değerini kopyalayın.
2. **Tarayıcı uzantısını yükleyin (Chrome / Edge / Brave):**
   - Adres çubuğuna `chrome://extensions` (Edge için `edge://extensions`) yazın.
   - Sağ üstten **Geliştirici Modu (Developer Mode)** anahtarını açın.
   - **Paketlenmemiş öğe yükle (Load Unpacked)** butonuna tıklayıp bu `extension/` klasörünü seçin.
3. **Bağlantıyı doğrulayın:**
   - Tarayıcı araç çubuğundaki **NotebookLM to Obsidian** simgesine tıklayın.
   - Port ve Bearer Token bilgilerini yapıştırıp **Test Connection** butonuna basın (`v2.1.0 OK` görmelisiniz).
4. **Kullanım:**
   - `https://notebooklm.google.com` sayfasında herhangi bir metni seçin (veya bir Studio notunu / sohbet yanıtını açık tutun).
   - Sağ alttaki **Send to Obsidian** butonuna tıklayın, sağ tıklayıp **Send Selection to Obsidian (NotebookLM)** seçin veya **`Alt+Shift+O`** kısayolunu kullanın.

---

## Installation (English)

1. **Enable the Local HTTP Server in Obsidian:**
   - Open Obsidian → **Settings** → **NotebookLM Importer** → enable **Local HTTP Ingest Server**.
   - Note your **Port** (default `27124`) and copy the generated **Bearer Auth Token**.
2. **Load the Extension in Chrome / Edge / Brave:**
   - Navigate to `chrome://extensions` (or `edge://extensions`).
   - Enable **Developer Mode**.
   - Click **Load Unpacked** and select this `extension/` directory.
3. **Configure & Test:**
   - Click the **NotebookLM to Obsidian** toolbar icon, paste your Bearer Token, and click **Test Connection**.
4. **Usage:**
   - On `https://notebooklm.google.com`, highlight any passage (or open a Studio note / Chat reply) and click **Send to Obsidian**, right-click → **Send Selection to Obsidian (NotebookLM)**, or press **`Alt+Shift+O`**.
   - Works copy-first with safe DOM cloning: preserves KaTeX `<annotation>` formulas, tables, citation chips, notebook title, and source URL without scraping fragile internal RPCs.

## Security Notes
- The extension only communicates with `http://127.0.0.1:<port>` using your private Bearer token.
- No Google cookies are extracted and no undocumented NotebookLM internal APIs are called.
