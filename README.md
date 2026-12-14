# NotebookLM Importer for Obsidian (`v2.1.0`)

**Google NotebookLM çıktılarını tek seferde temiz, bağlantılı ve atomik Obsidian notlarına dönüştüren iki yönlü bilgi yönetim (PKM) eklentisi + Chrome/Edge yardımcı tarayıcı uzantısı.**

*(English documentation follows below — [Jump to English](#english-guide))*

---

## Ön Yazı: Bu Proje Neden Var?

Google NotebookLM uzun araştırmalardan, PDF'lerden ve ders notlarından harika **Çalışma Rehberleri (Study Guide)**, **Özetler (Briefing Doc)**, **Sıkça Sorulan Sorular (FAQ/SSS)** ve **sohbet yanıtları** üretir; ancak bu çıktıları Obsidian kasanıza taşımak istediğinizde hepsi tek bir dev metin yığını olarak gelir. Tek tek dosya açmak, başlıkları ayıklamak, LaTeX formüllerini düzeltmek ve mevcut kasa notlarınızla bağlantı kurmak ciddi zaman kaybıdır.

**NotebookLM Importer** bu sürtünmeyi ortadan kaldırmak için tasarlandı:
1. **NotebookLM → Obsidian:** İster tarayıcı uzantısından tek tıkla (`Alt+Shift+O`), ister HTML/LaTeX farkındalıklı panodan, ister `obsidian://` bağlantısıyla veya `_drop/` klasörüne dosya bırakarak veriyi içeri alın.
2. **Hatasız Atomik Bölme:** Çıktıyı kod bloklarını veya formülleri bozmadan bağımsız `.md` notlarına ayırın, kaydetmeden önce **Canlı Önizleme (Dry-Run)** ekranında düzenleyin.
3. **Yaşayan Kasa Entegrasyonu:** Otomatik **İçerik Haritası (`_MOC`)**, akıllı `nlm_hash` tekrar-içe-aktarma koruması (düzenlediğiniz notların asla üzerine yazılmaz), mevcut kasa notlarınıza otomatik **`## İlgili Kasa Notları`** önerileri ve tek tıkla **Geri Al (Undo)**.
4. **Obsidian → NotebookLM (İki Yönlü Döngü):** Kasadaki bir klasörü, MOC ağını veya etiketi tek tıkla NotebookLM'in 500 bin kelimelik kaynak sınırına uygun temiz Markdown paketlerine dönüştürüp geri besleyin.

---

## Öne Çıkan Özellikler

- **4 Farklı Doğrudan Veri Çekme Yolu:**
  - **Chrome / Edge MV3 Uzantısı (`extension/`):** NotebookLM sayfasında sağ altta beliren **"Send to Obsidian"** butonu, `Alt+Shift+O` kısayolu ve sağ tık menüsü.
  - **Güvenli Lokal HTTP API (Sadece Masaüstü, Opsiyonel):** `127.0.0.1:27124` üzerinde çalışan `GET /health` ve `POST /ingest` uçları (harici script'ler, CLI/MCP araçları ve tarayıcı uzantısı için).
  - **HTML & KaTeX Farkındalıklı Pano + `obsidian://` URI:** Kopyalanan HTML içindeki KaTeX `<annotation>` formüllerini (`$...$` / `$$...$$`), tabloları ve `[1]` alıntılarını kurtarır; `obsidian://notebooklm-import?source=clipboard` ile çalışır.
  - **`_drop/` Klasör İzleyici (Mobil Uyumlu):** `01_Inbox/NotebookLM/_drop` içine düşen `.nlm.json` ve `.md` dosyalarını otomatik işler, başarılıları `_processed/`, hatalıları `_failed/` altına taşır.
- **Çok Modlu, Çift Dilli (TR + EN) Akıllı Bölme:**
  - `===NOTE===` (+ opsiyonel `[meta: type=... | parent=... | sources=1,2]`) birincil ayırıcısı.
  - **Format Şablonları:** *Study Guide / Çalışma Rehberi* (`Quiz / Sınav` ile `Answer Key / Cevap Anahtarı` sorularını numarayla eşleştirip açılır `> [!question]-` kutuları veya `#flashcards` `Q :: A` üretir; `Glossary / Sözlük` terimlerini ayırır), *Briefing Doc*, *FAQ / SSS*, *Timeline* (`timeline_date`, `prev`/`next`), *Chat Q&A*.
  - **Akıllı Başlık (`H1`/`H2`/`H3`)** ve kod/matematik/YAML bloklarından asla bölmeyen **Güvenli `---`** modu.
- **Canlı Önizleme, `nlm_hash` Koruması & Undo:**
  - Kaydetmeden önce kart kart inceleme, başlık düzenleme, **Öncekiyle Birleştir / Buradan Böl**.
  - Aynı not tekrar gelirse sessizce atlar (`Unchanged`); Obsidian'da düzenlemediyseniz güvenle günceller; **siz düzenlediyseniz asla üzerine yazmaz**.
  - Yanlış aktarımlara karşı **Undo Last NotebookLM Import Batch** komutu.
- **Kasa Farkındalıklı Bağlantı & İki Yönlü Paketleyici:**
  - Mevcut `[[Wiki-link]]`'leri kasadaki gerçek not/alias adlarına hizalar; Türkçe ek/kesme işareti (`[[Obsidian]]'da`) ve durak kelime korumalı `## İlgili Kasa Notları` ekler.
  - Kopyalanabilir **TR + EN Prompt Şablonları** içine kasadaki en bağlantılı kavramları otomatik enjekte eder (*Vault Vocab Injection*).
  - **Bundle for NotebookLM:** Klasör, MOC (1-hop bağlı notlar) veya Etiketi yorumlardan ve Dataview bloklarından arındırıp 400k kelimelik parçalara bölerek dışa aktarır.
- **Güvenlik & Gizlilik:**
  - `isDesktopOnly: false` (tam mobil uyumlu — Node/Electron modülleri yalnızca masaüstünde çalışma zamanında yüklenir).
  - Lokal HTTP sunucusu sadece `127.0.0.1`'e bağlıdır; DNS-rebinding (`Host`) kontrolü, web CSRF (`Origin`/`OPTIONS` engeli, wildcard CORS yok), sabit zamanlı 256-bit `Bearer` token, 10 MB / 15 sn zaman aşımı koruması ve `targetFolder` path-traversal / `.obsidian` yazma engeli içerir.

---

## Kurulum

### 1. Obsidian Eklentisini Kurma
1. Bu repodaki `main.js`, `manifest.json` ve `styles.css` dosyalarını alın (veya *Releases* bölümünden indirin).
2. Obsidian kasanızın içindeki `<KasaYolunuz>/.obsidian/plugins/notebooklm-importer/` klasörüne kopyalayın.
3. Obsidian'da **Ayarlar → Topluluk Eklentileri (Community Plugins)** bölümünden **NotebookLM Importer**'ı etkinleştirin.

### 2. Chrome / Edge Yardımcı Uzantısını Kurma *(İsteğe Bağlı — Tek Tık Gönderim İçin)*
1. Obsidian'da **Ayarlar → NotebookLM Importer → Localhost HTTP Ingest Server** bölümüne gidin, sunucuyu açın ve **Bearer Auth Token** değerini kopyalayın (varsayılan port: `27124`).
2. Tarayıcınızda `chrome://extensions` (veya `edge://extensions`) adresini açın.
3. Sağ üstten **Geliştirici Modu (Developer Mode)** anahtarını açın.
4. **Paketi açılmış öğe yükle (Load unpacked)** butonuna tıklayın ve bu repodaki [`extension/`](./extension) klasörünü seçin.
5. Tarayıcı araç çubuğundaki **NotebookLM to Obsidian** ikonuna tıklayın, **Port** ve **Bearer Auth Token** alanlarını doldurup **Test Connection** ile bağlantıyı doğrulayın.

---

## Nasıl Kullanılır?

### Yöntem A: Hazır Prompt + Kopyala/Yapıştır *(Sıfır Kurulum)*
1. Obsidian sol şeritteki **kitap ikonuna** tıklayın (veya `Ctrl+P` → `Copy NotebookLM Prompt Preset`).
2. Üstteki **TR / EN Prompt** butonlarından ihtiyacınıza uygun şablonu (*Atomik Zettel*, *Çalışma Rehberi*, *Özet*, *Sesli Özet*) kopyalayın. *(Kasa kavramlarını ekle seçeneği açıksa mevcut not adlarınız da prompta dahil edilir.)*
3. Promptu NotebookLM'e yapıştırın, gelen yanıtı kopyalayın.
4. Modalda **Paste from Clipboard** diyerek önizleyin, gerekiyorsa kartları birleştirip/bölüp **Process & Import**'a basın.

### Yöntem B: Tarayıcıdan Tek Tıkla Gönderim *(Chrome/Edge Uzantısı)*
1. NotebookLM'de bir sohbet yanıtı açıkken veya Studio notunu görüntülerken (ya da bir metin seçiliyken) sağ alttaki **"Send to Obsidian"** butonuna tıklayın (veya **`Alt+Shift+O`** basın).
2. Kesin ayırıcı (`===NOTE===`) veya seçili mod varsa notlar Obsidian'a sessizce yazılır ve tarayıcıda özet bildirim görünür; belirsiz yapılarda Obsidian'da Önizleme Modalı açılır.

### Yöntem C: `_drop/` Klasörü ile Otomatik Aktarım *(Mobil / Google Drive / Script)*
1. Ayarlardan **Enable Drop-Folder Watcher** seçeneğini açın (varsayılan: `01_Inbox/NotebookLM/_drop`).
2. Bu klasöre `.md` veya `.nlm.json` dosyası bıraktığınızda eklenti dosyayı otomatik bölüp işler ve `_processed/` klasörüne arşivler.

### Yöntem D: Obsidian'dan NotebookLM'e İki Yönlü Paketleme
1. Dosya gezgininde herhangi bir **klasöre** veya **MOC/not dosyasına** sağ tıklayıp **"Bundle folder / note for NotebookLM"** seçin (veya `Ctrl+P` → `Bundle for NotebookLM`).
2. İster **Panoya Kopyala**, ister kasaya kaydet deyip oluşan temiz Markdown dosyasını doğrudan NotebookLM'e kaynak olarak yükleyin.

### Yöntem E: Harici Script / CLI / MCP ile `POST /ingest`
```bash
curl -X POST http://127.0.0.1:27124/ingest \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "schemaVersion": 1,
    "transport": "http-api",
    "importMode": "auto",
    "notebookTitle": "Distributed Systems",
    "artifactType": "studio_note",
    "rawMarkdown": "# Raft\nConsensus overview.\n===NOTE===\n# Paxos\nClassic consensus."
  }'
```

---

<a id="english-guide"></a>
## English Guide

**NotebookLM Importer** turns bulk Google NotebookLM outputs (Chat replies, Studio notes, Study Guides, Briefing Docs, FAQs, Timelines) into clean, fence-safe atomic Markdown notes in Obsidian—while closing the two-way **Obsidian ↔ NotebookLM** knowledge loop.

### Core Highlights
- **Direct Ingestion Options:**
  - **Copy-First Chrome/Edge MV3 Extension (`extension/`):** One-click **"Send to Obsidian"** button (`Alt+Shift+O` or context menu) preserving KaTeX HTML, tables, notebook title, URL, and visible source titles.
  - **Hardened Desktop Localhost HTTP API:** Opt-in `127.0.0.1:<port>` (`GET /health`, `POST /ingest`) strictly guarded against DNS rebinding (`Host`), web CSRF (`Origin`/`OPTIONS`), path traversal (`targetFolder` validation), and stalled bodies (`408`), authenticated via 256-bit constant-time Bearer token.
  - **HTML-Aware Clipboard & `obsidian://` URI:** Recovers KaTeX `<annotation encoding="application/x-tex">` into `$...$` / `$$...$$` and citation superscripts into `[n]`; supports `obsidian://notebooklm-import?source=clipboard`.
  - **Mobile-Safe `_drop/` Watcher:** Automatically processes `.nlm.json` and `.md` files dropped into your configured inbox drop folder via Obsidian Vault APIs.
- **Smart Splitting & PKM Automation:**
  - Priority splitting: `===NOTE===` sentinel → Bilingual EN/TR Format Presets (`study_guide` Quiz + Answer Key matching & Glossary, `briefing`, `faq`/`SSS`, `timeline`, `chat`) → Smart `H1`/`H2` → Safe `---` (never splits inside code blocks, `$$` math, or YAML).
  - Live **Dry-Run Preview Modal** (inline rename, Merge/Split, collision badges) + **Undo Last Import Batch**.
  - **`nlm_hash` Idempotent Updates:** Skips unchanged notes, safely updates unmodified imports while preserving custom frontmatter, and **never overwrites user-edited notes**.
  - **Living Batch MOC** (`_MOC - <Notebook>.md`), **Vault-Aware Linking** (`## Related Vault Notes`), **Prompt Vocab Injection**, and **Bundle for NotebookLM** two-way exporter (400k-word auto-chunking).

### Installation & Development
1. Copy `main.js`, `manifest.json`, and `styles.css` into `<YourVault>/.obsidian/plugins/notebooklm-importer/` and enable the plugin in Obsidian.
2. *(Optional)* Load `extension/` as an unpacked extension in `chrome://extensions` or `edge://extensions`, enable the Localhost HTTP Server in Obsidian settings, and paste your Bearer token into the extension popup.
3. To build and run the automated test suite from source:
   ```bash
   npm install
   npm run build
   node --test tests/phase1.test.mjs tests/phase2.test.mjs
   ```

## License
[MIT](./LICENSE)
