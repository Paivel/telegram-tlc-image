const { Plugin, Notice, Modal, Setting, TFile, PluginSettingTab, FuzzySuggestModal, Platform } = require("obsidian");
const { TlcBot, inert } = require('./bot.js');
const { SecretStore } = require('../shared/secrets/secret-store.js');

const DEFAULT_SETTINGS = {
  telegramFolder: "Telegram",
  journalFolder: "Journal",
  imageWidth: 150,
  askBeforeInsert: true,
  botEnabled: false,       // Telegram bot of this plugin (desktop only)
  imageFolder: "Files",    // photos added to a TLC table are moved here
  inboxFolder: "Files/telegram", // photos from the bot wait here until they are added
  defaultProject: "",      // a caption "122" means <defaultProject>_122; empty = the full code is required
};

// The bot token and the allowed Telegram users are kept on this computer: in local storage, per vault, never in
// data.json (which is part of the vault and its git repository). The token is encrypted by the operating system where
// available (SecretStore); the other values (allowed user IDs, chosen reaction, waiting photos) are plain.
const stores = new WeakMap();
function storeOf(app) {
  if (!stores.has(app)) stores.set(app, new SecretStore(`telegram-tlc-image:${app.vault.getName()}`, app.__secretsForTests));
  return stores.get(app);
}
function readSecret(app, name) {
  const st = storeOf(app);
  if (name !== "token") return st.get(name);
  const r = st.readSecret("token");
  // a token saved by 1.2.2 or earlier (no prefix) is encrypted now
  if (r.state === "plain" && r.value && !st.get("token").startsWith("plain1:")) st.writeSecret("token", r.value);
  return r.value;
}
function writeSecret(app, name, value) {
  const st = storeOf(app);
  if (name !== "token") { st.set(name, value); return; }
  const state = st.writeSecret("token", value);
  if (state === "plain" && !st.get("plainWarned")) { st.set("plainWarned", "1"); new Notice("TLC Photo Inbox: the bot token is kept on this computer only, outside the vault, but this system offers no encryption.", 12000); }
  if (state === "failed") new Notice("TLC Photo Inbox: the bot token could not be saved on this computer.", 12000);
}
const tokenUnreadable = (app) => storeOf(app).readSecret("token").state === "unreadable";
const parseIds = (text) => new Set(String(text || "").split(/[\s,;]+/).filter((x) => /^\d{1,15}$/.test(x)).map(Number));

module.exports = class TelegramTlcImagePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    readSecret(this.app, "token"); // a token saved by 1.2.2 or earlier is encrypted now

    this.addSettingTab(new TelegramTlcImageSettingTab(this.app, this));


    this.addCommand({
      id: "review-telegram-inbox",
      name: "Add photos from the Telegram inbox",
      callback: () => this.reviewInbox(),
    });

    this.app.workspace.onLayoutReady(() => this.startBot());
  }

  onunload() {
    if (this.bot) this.bot.stop();
  }

  // ------------------------------------------------------------ Telegram bot
  botStatus() {
    if (!Platform.isDesktopApp) return "The bot runs only in the desktop app.";
    if (!this.settings.botEnabled) return "Off.";
    if (tokenUnreadable(this.app)) return "The saved bot token cannot be read on this computer: paste it again.";
    if (!readSecret(this.app, "token")) return "No bot token.";
    if (!parseIds(readSecret(this.app, "allowed")).size && !this.pairing) return "No allowed Telegram user: pair your account below.";
    return this.bot && this.bot.running ? "Running." : "Not running.";
  }

  startBot() {
    if (this.bot) { this.bot.stop(); this.bot = null; }
    if (!Platform.isDesktopApp || !this.settings.botEnabled) return;
    const token = readSecret(this.app, "token");
    if (!token && tokenUnreadable(this.app)) { new Notice("TLC bot: the saved bot token cannot be read on this computer: paste it again in the settings.", 12000); return; }
    if (!/^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(token)) { if (token) new Notice("TLC bot: the token does not look like a Telegram bot token."); return; }
    const allowed = parseIds(readSecret(this.app, "allowed"));
    this.bot = new TlcBot({
      https: require("https"),
      token,
      allowed,
      pairingCode: () => (this.pairing && this.pairing.until > Date.now() ? this.pairing.code : null),
      // wrong codes end the pairing: a code of 6 digits cannot be guessed in 5 tries
      pairingFailed: () => {
        if (!this.pairing) return;
        this.pairing.failures = (this.pairing.failures || 0) + 1;
        if (this.pairing.failures >= 5) { this.pairing = null; new Notice("TLC bot: pairing stopped after 5 wrong codes. Show a new code to pair again.", 10000); }
      },
      addAllowed: (id) => {
        allowed.add(id);
        writeSecret(this.app, "allowed", [...allowed].join(", "));
        this.pairing = null;
        new Notice(`TLC bot: Telegram user ${id} paired.`);
        if (this.settingTab && this.settingTab.containerEl.isShown()) this.settingTab.display();
      },
      defaultProject: () => this.settings.defaultProject,
      telegramFolder: () => this.settings.telegramFolder || "Telegram",
      saveAttachment: (name, buffer) => this.saveAttachment(name, buffer),
      reserveNote: (day) => this.reserveTelegramNote(day),
      writeNote: (base, body, group) => this.writeTelegramNote(base, body, group),
      allNotes: () => this.app.vault.getMarkdownFiles().filter((f) => this.isInFolder(f, this.settings.journalFolder)),
      loadSelection: () => { try { return JSON.parse(readSecret(this.app, "selection") || "{}"); } catch { return {}; } },
      saveSelection: (obj) => writeSecret(this.app, "selection", Object.keys(obj).length ? JSON.stringify(obj) : ""),
      loadPending: () => { try { return JSON.parse(readSecret(this.app, "pending") || "{}"); } catch { return {}; } },
      savePending: (obj) => writeSecret(this.app, "pending", Object.keys(obj).length ? JSON.stringify(obj) : ""),
      queueInsert: (file, name, text) => this.queueInboxPhoto(file, name, text),
      listNotes: (n) => this.app.vault.getMarkdownFiles()
        .filter((f) => this.isInFolder(f, this.settings.journalFolder))
        .sort((a, b) => Math.max(b.stat.ctime, b.stat.mtime) - Math.max(a.stat.ctime, a.stat.mtime))
        .slice(0, n * 3),
      fileAt: (path) => { const f = this.app.vault.getAbstractFileByPath(path); return f instanceof TFile ? f : null; },
      saveImage: (code, msgId, ext, buffer) => this.saveBotImage(code, msgId, ext, buffer),
      notice: (text) => new Notice(text, 8000),
      log: (e) => console.error("[telegram-tlc-image]", e && e.message ? e.message.split(token).join("<token>") : e),
    });
    this.bot.start();
  }

  /**
   * Photos from the bot, one after another: asks (setting "Ask before inserting"), puts the photo into the note's TLC
   * table and moves it from the inbox folder to the image folder. A photo that is skipped or cannot be added stays in
   * the inbox (command "Add photos from the Telegram inbox" asks again).
   */
  queueInboxPhoto(file, name, text) {
    if (text) this.setCaption(name, text); // kept until the photo is in the table (also if it is skipped now)
    this.inboxQueue = (this.inboxQueue || Promise.resolve()).then(() => this.addInboxPhoto(file, name)).catch((e) => console.error("[telegram-tlc-image]", e));
    return this.inboxQueue;
  }

  /** Caption text of a photo waiting in the inbox (local storage of this computer, like the waiting photos) */
  captions() {
    try { return JSON.parse(readSecret(this.app, "captions") || "{}"); } catch { return {}; }
  }

  captionOf(name) {
    return this.captions()[name] || "";
  }

  setCaption(name, text) {
    const all = this.captions();
    if (text) all[name] = String(text); else delete all[name];
    writeSecret(this.app, "captions", Object.keys(all).length ? JSON.stringify(all) : "");
  }

  async addInboxPhoto(file, name) {
    const inbox = String(this.settings.inboxFolder || "").replace(/^\/+|\/+$/g, "");
    const target = String(this.settings.imageFolder || "").replace(/^\/+|\/+$/g, "");
    const from = inbox ? `${inbox}/${name}` : name;
    const photo = this.app.vault.getAbstractFileByPath(from);
    if (!photo) return false;
    const text = this.captionOf(name);
    if (this.settings.askBeforeInsert && !(await this.askUserConfirmation(name, file.path, text))) return false;
    if (!(await this.insertImageIntoTlcTable(file, name, { quiet: true, text }))) {
      new Notice(`${file.basename} has no TLC table: ${name} stays in ${inbox || "the vault root"}.`, 8000);
      return false;
    }
    if (target !== inbox && !this.app.vault.getAbstractFileByPath(target ? `${target}/${name}` : name)) {
      if (target && !this.app.vault.getAbstractFileByPath(target)) await this.app.vault.createFolder(target);
      await this.app.vault.rename(photo, target ? `${target}/${name}` : name);
    }
    this.setCaption(name, null);
    new Notice(`Added ${name} to ${file.basename}`);
    return true;
  }

  /** Command: asks again for every photo in the inbox folder whose name starts with a journal note's code */
  async reviewInbox() {
    const inbox = String(this.settings.inboxFolder || "").replace(/^\/+|\/+$/g, "");
    const photos = this.app.vault.getFiles().filter((f) => inbox && f.path.startsWith(`${inbox}/`) && /\.(jpe?g|png|webp)$/i.test(f.name));
    const notes = this.app.vault.getMarkdownFiles().filter((f) => this.isInFolder(f, this.settings.journalFolder));
    let n = 0;
    for (const p of photos) {
      const m = p.name.match(/^([A-Za-z]+_\d+)x/);
      const note = m && notes.find((f) => f.basename === m[1] || f.basename.startsWith(`${m[1]} `));
      if (note && (await this.addInboxPhoto(note, p.name))) n++;
    }
    // captions of photos that are no longer in the inbox (moved or deleted by hand) are forgotten
    const all = this.captions();
    const left = new Set(this.app.vault.getFiles().filter((f) => inbox && f.path.startsWith(`${inbox}/`)).map((f) => f.name));
    for (const name of Object.keys(all)) if (!left.has(name)) this.setCaption(name, null);
    new Notice(photos.length ? `${n} of ${photos.length} photo(s) from the Telegram inbox added.` : "The Telegram inbox is empty.");
  }

  /** Attachment of a Telegram note: saved in the image folder under a free name; returns the file name */
  async saveAttachment(name, buffer) {
    const folder = String(this.settings.imageFolder || "").replace(/^\/+|\/+$/g, "");
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name; const ext = dot > 0 ? name.slice(dot) : "";
    let n = name; let i = 2;
    while (this.app.vault.getAbstractFileByPath(folder ? `${folder}/${n}` : n)) n = `${base}-${i++}${ext}`;
    await this.app.vault.createBinary(folder ? `${folder}/${n}` : n, buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
    return n;
  }

  /** Next free note name of a day in the Telegram folder: 2026-10-16-1, 2026-10-16-2, … */
  reserveTelegramNote(day) {
    const folder = String(this.settings.telegramFolder || "Telegram").replace(/^\/+|\/+$/g, "");
    this.reservedNotes = this.reservedNotes || new Set();
    const re = new RegExp(`^${day}-(\\d+)$`);
    let max = 0;
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (folder && !f.path.startsWith(`${folder}/`)) continue;
      const m = f.basename.match(re); if (m) max = Math.max(max, Number(m[1]));
    }
    for (const r of this.reservedNotes) { const m = r.match(re); if (m) max = Math.max(max, Number(m[1])); }
    const name = `${day}-${max + 1}`;
    this.reservedNotes.add(name);
    return name;
  }

  /** Note <name>.md in the Telegram folder; messages of one album are appended to the same note */
  async writeTelegramNote(name, body, group) {
    const folder = String(this.settings.telegramFolder || "Telegram").replace(/^\/+|\/+$/g, "");
    const path = `${folder ? `${folder}/` : ""}${name}.md`;
    const prev = this.app.vault.getAbstractFileByPath(path);
    if (prev instanceof TFile) { await this.app.vault.modify(prev, `${(await this.app.vault.read(prev)).trimEnd()}\n\n${body}\n`); return path; }
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    await this.app.vault.create(path, `${body}\n`);
    return path;
  }

  /** Saves a photo from the bot as <inbox>/<code>x<message id>.<ext> (a free name) and returns the file name */
  async saveBotImage(code, msgId, ext, buffer) {
    const folder = String(this.settings.inboxFolder || "").replace(/^\/+|\/+$/g, "");
    const target = String(this.settings.imageFolder || "").replace(/^\/+|\/+$/g, "");
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const base = `${code}x${Number(msgId) || Date.now()}`;
    let name = `${base}.${ext}`; let i = 2;
    const taken = (n) => this.app.vault.getAbstractFileByPath(folder ? `${folder}/${n}` : n) || this.app.vault.getAbstractFileByPath(target ? `${target}/${n}` : n);
    while (taken(name)) name = `${base}-${i++}.${ext}`;
    const data = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    await this.app.vault.createBinary(folder ? `${folder}/${name}` : name, data);
    return name;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  isInFolder(file, folderPath) {
    const f = folderPath.replace(/^\/+|\/+$/g, "");
    return file.path.startsWith(f + "/");
  }

  askUserConfirmation(imageName, path, caption) {
    return new Promise((resolve) => {
      new ConfirmImageInsertModal(this.app, imageName, path, resolve, caption).open();
    });
  }

  async insertImageIntoTlcTable(file, imageName, { quiet = false, text: caption = "" } = {}) {
    const text = await this.app.vault.read(file);
    const lines = text.split("\n");
    // the photo, and under it in the same cell the text of its caption
    const image = `![[${imageName}\\|${this.settings.imageWidth}]]${cellText(caption)}`;

    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes("|") || !lines[i].includes("TLC")) continue;

      const start = i + 2;
      let tableEndIndex = start;

      while (tableEndIndex < lines.length && lines[tableEndIndex].includes("|")) {
        tableEndIndex++;
      }

      for (let j = start; j < tableEndIndex; j++) {
        const cells = splitRow(lines[j]);

        for (let k = 0; k < cells.length; k++) {
          if (!cells[k].trim()) {
            cells[k] = " " + image + " ";
            lines[j] = joinRow(cells);

            await this.app.vault.modify(file, lines.join("\n"));
            return true;
          }
        }
      }

      const headerCells = splitRow(lines[i]);
const currentCols = headerCells.length;

if (currentCols < 4) {
  // добавляем новый столбец
  for (let k = i; k < tableEndIndex; k++) {
    if (!lines[k].includes("|")) continue;

    const rowCells = splitRow(lines[k]);

    if (k === i + 1) {
      rowCells.push(" --- ");
    } else {
      rowCells.push(" ");
    }

    lines[k] = joinRow(rowCells);
  }

  // вставляем картинку в новую колонку первой строки
  const firstRowCells = splitRow(lines[i + 2]);
  firstRowCells[currentCols] = " " + image + " ";
  lines[i + 2] = joinRow(firstRowCells);

} else {
  // создаём новую строку
  const newRow = Array(currentCols).fill(" ");
  newRow[0] = " " + image + " ";
  lines.splice(tableEndIndex, 0, joinRow(newRow));
}

      await this.app.vault.modify(file, lines.join("\n"));
      return true;
    }
if (!quiet) new SimpleAlertModal(
  this.app,
  file.basename,
  imageName
).open();
    return false;
  }
};

class SimpleAlertModal extends Modal {
  constructor(app, noteName, imageName) {
    super(app);
    this.noteName = noteName;
    this.imageName = imageName;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "TLC Table Not Found" });

    contentEl.createEl("p", { text: "Add \"TLC \" to the first row of the table" });

    contentEl.createEl("p", { text: "Note:" });
    contentEl.createEl("p", { text: this.noteName });

    contentEl.createEl("p", { text: "Image:" });
    contentEl.createEl("p", { text: this.imageName });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("OK").setCta().onClick(() => this.close())
      );
  }
}
class FolderSuggestModal extends FuzzySuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.onChoose = onChoose;
    this.folders = getAllFolders(app);
    this.setPlaceholder("Type folder name...");
  }

  getItems() {
    return this.folders;
  }

  getItemText(folder) {
    return folder;
  }

  onChooseItem(folder) {
    this.onChoose(folder);
  }
}

class ConfirmImageInsertModal extends Modal {
  constructor(app, imageName, journalPath, resolve, caption) {
    super(app);
    this.imageName = imageName;
    this.journalPath = journalPath;
    this.caption = caption || "";
    this.resolve = resolve;
    this.resolved = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "Add TLC image?" });
    contentEl.createEl("p", { text: `Image: ${this.imageName}` });
    contentEl.createEl("p", { text: `Target note: ${this.journalPath}` });
    if (this.caption) contentEl.createEl("p", { text: `Text under the photo: ${this.caption}` });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText("Add image").setCta().onClick(() => this.finish(true));
      })
      .addButton((button) => {
        button.setButtonText("Skip").onClick(() => this.finish(false));
      });
  }

  onClose() {
    if (!this.resolved) this.finish(false);
  }

  finish(value) {
    if (this.resolved) return;
    this.resolved = true;
    this.resolve(value);
    this.close();
  }
}

class TelegramTlcImageSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const el = this.containerEl;
    el.empty();
    this.plugin.settingTab = this;

    new Setting(el)
      .setName("Telegram folder")
      .addText(t => {
        t.setValue(this.plugin.settings.telegramFolder)
          .onChange(async v => {
            this.plugin.settings.telegramFolder = v;
            await this.plugin.saveSettings();
          });
        this.telegramInput = t;
      })
      .addButton(b => b.setButtonText("Choose").onClick(() => {
        new FolderSuggestModal(this.app, async folder => {
          this.plugin.settings.telegramFolder = folder;
          this.telegramInput.setValue(folder);
          await this.plugin.saveSettings();
        }).open();
      }));

    new Setting(el)
      .setName("Journal folder")
      .addText(t => {
        t.setValue(this.plugin.settings.journalFolder)
          .onChange(async v => {
            this.plugin.settings.journalFolder = v;
            await this.plugin.saveSettings();
          });
        this.journalInput = t;
      })
      .addButton(b => b.setButtonText("Choose").onClick(() => {
        new FolderSuggestModal(this.app, async folder => {
          this.plugin.settings.journalFolder = folder;
          this.journalInput.setValue(folder);
          await this.plugin.saveSettings();
        }).open();
      }));

    new Setting(el)
      .setName("Image width")
      .addText(t => t.setValue(String(this.plugin.settings.imageWidth))
        .onChange(async v => {
          this.plugin.settings.imageWidth = parseInt(v) || 150;
          await this.plugin.saveSettings();
        }));

    new Setting(el)
      .setName("Ask before inserting")
      .addToggle(t => t.setValue(this.plugin.settings.askBeforeInsert)
        .onChange(async v => {
          this.plugin.settings.askBeforeInsert = v;
          await this.plugin.saveSettings();
        }));

    // ---------------- Telegram bot
    new Setting(el).setName("Telegram bot").setHeading();
    el.createEl("p", { cls: "setting-item-description", text: "A bot of your own, created with @BotFather. TLC photos: the button 📋 Reactions lists the 10 latest notes of the journal folder; choose one and send one photo or one album (or write the code as the caption: A_122, or a caption starting with a number, e.g. 122 after column, with a default project, when no reaction is chosen; the rest of the caption, or with a chosen reaction the whole caption, is written under the photo in the same cell). The photo is saved in the inbox folder and removed from the chat; the plugin asks (Ask before inserting), adds it to the note's TLC table and moves it to the image folder; then the reaction is forgotten. Everything else sent or forwarded (photos without a reaction, text, links, PDF and other files) becomes a note YYYY-MM-DD-n.md in the Telegram folder with embedded links to the files, which are saved in the image folder. Messages sent while Obsidian was closed are handled when it opens (Telegram keeps them for 24 hours). The token and the allowed users are stored only on this computer, not in the vault; the token is encrypted by the operating system where available. Text from Telegram is written so that it cannot run as code in the vault (code blocks and inline code are shown as plain text), and programs, scripts and notes (.md) are not saved as such." });
    el.createEl("p", { cls: "setting-item-description", text: `Status: ${this.plugin.botStatus()}` });
    new Setting(el).setName("Enable the bot")
      .addToggle((t) => t.setValue(Boolean(this.plugin.settings.botEnabled)).onChange(async (v) => {
        this.plugin.settings.botEnabled = v; await this.plugin.saveSettings(); this.plugin.startBot(); this.display();
      }));
    new Setting(el).setName("Bot token").setDesc("From @BotFather (/newbot). Use a new bot only for this plugin.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("123456:ABC…").setValue(readSecret(this.app, "token"))
          .onChange((v) => writeSecret(this.app, "token", v.trim()));
      })
      .addButton((b) => b.setButtonText("Apply").onClick(() => { this.plugin.startBot(); window.setTimeout(() => this.display(), 1500); }));
    const pairing = this.plugin.pairing && this.plugin.pairing.until > Date.now() ? this.plugin.pairing : null;
    new Setting(el).setName("Pair your Telegram account")
      .setDesc(pairing ? `Send to your bot within 10 minutes:  /start ${pairing.code}` : "Shows a one-time code; sending it to the bot adds your Telegram account to the allowed users.")
      .addButton((b) => b.setButtonText(pairing ? "New code" : "Show code").onClick(() => {
        const n = new Uint32Array(1); window.crypto.getRandomValues(n);
        this.plugin.pairing = { code: String(100000 + (n[0] % 900000)), until: Date.now() + 10 * 60 * 1000 };
        if (!this.plugin.bot || !this.plugin.bot.running) this.plugin.startBot();
        this.display();
      }));
    new Setting(el).setName("Allowed Telegram users").setDesc("Numeric user IDs, separated by commas. Messages from anyone else are ignored without an answer.")
      .addText((t) => t.setValue(readSecret(this.app, "allowed")).onChange((v) => writeSecret(this.app, "allowed", [...parseIds(v)].join(", "))))
      .addButton((b) => b.setButtonText("Apply").onClick(() => this.plugin.startBot()));
    new Setting(el).setName("Default project").setDesc("A caption with only a number (122) goes to <project>_122, e.g. PAS → PAS_122. Empty: write the full code as the caption (A_122).")
      .addText((t) => t.setPlaceholder("PAS").setValue(this.plugin.settings.defaultProject || "").onChange(async (v) => { this.plugin.settings.defaultProject = v.trim().replace(/_+$/, ""); await this.plugin.saveSettings(); }));
    new Setting(el).setName("Inbox folder").setDesc("Photos from the bot wait here until they are added to a TLC table.")
      .addText((t) => t.setPlaceholder("Files/telegram").setValue(this.plugin.settings.inboxFolder || "").onChange(async (v) => { this.plugin.settings.inboxFolder = v.trim(); await this.plugin.saveSettings(); }));
    new Setting(el).setName("Image folder").setDesc("Photos added to a TLC table are moved here.")
      .addText((t) => t.setPlaceholder("Files").setValue(this.plugin.settings.imageFolder || "").onChange(async (v) => { this.plugin.settings.imageFolder = v.trim(); await this.plugin.saveSettings(); }));
  }
}

function splitRow(row) {
  let t = row.trim().slice(1, -1);
  const cells = [];
  let cur = "";

  for (let i = 0; i < t.length; i++) {
    if (t[i] === "|" && t[i - 1] !== "\\") {
      cells.push(cur);
      cur = "";
    } else {
      cur += t[i];
    }
  }

  cells.push(cur);
  return cells;
}

/**
 * A caption for a TLC table cell: "<br>" + the text, kept on the table's one line and inert — line breaks become
 * <br>, every | is escaped (one backslash), and the text cannot form an embed, HTML, Templater or DataviewJS code
 * (inert), a Dataview field ("::"), a tag ("#tag") or a comment ("%%") that would hide the rest of the note.
 * Empty text: nothing.
 */
function cellText(text) {
  const t = inert(String(text || "").trim())
    .split(/\n+/).map((l) => l.trim()).filter(Boolean).join("<br>")
    .replace(/\\*\|/g, "\\|")
    .replace(/(\\*)#(?=[^\s#])/g, (m, bs) => `${bs}${bs}\\#`)
    .replace(/::/g, ":\\:")
    .replace(/%%/g, "%\\%");
  return t ? `<br>${t}` : "";
}

function joinRow(cells) {
  return "|" + cells.join("|") + "|";
}

function getAllFolders(app) {
  const folders = new Set();

  for (const file of app.vault.getMarkdownFiles()) {
    const parts = file.path.split("/");
    parts.pop();

    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (current) folders.add(current);
    }
  }

  return [...folders].sort();
}
