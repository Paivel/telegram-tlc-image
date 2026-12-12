'use strict';
// Telegram bot of TLC Photo Inbox: lists the latest reaction notes as buttons, takes the photos sent for the chosen
// note (or with the reaction code as caption), saves them as <code>x<n>.jpg in the Telegram inbox folder, deletes the
// photo from the chat and hands it to the plugin, which asks and moves it into the note's TLC table, with the rest of
// the caption under the photo in the same cell. Updates that came
// while Obsidian was closed (Telegram keeps them for 24 h) are processed when it opens.
// Security: the bot token and the allowed Telegram users are kept in this computer's local storage (never in data.json,
// so never in git or a vault archive); only private chats of allowed users are answered; only images are accepted;
// file names are built by the plugin; the only note change is the TLC-table insert.

const API = 'api.telegram.org';
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_BYTES = 20 * 1024 * 1024; // Bot API download limit
const LIST_BUTTON = '📋 Reactions';
const REFRESH = { text: '🔄 Update list', callback_data: 'list' };

/** Reaction code at the start of a note name: "A_122 Suzuki" -> "A_122" (letters, "_", digits) */
function codeOf(basename) {
  const m = String(basename || '').match(/^([A-Za-z]+_\d+)(?![\d])/);
  return m ? m[1] : null;
}

/**
 * Reaction code written in a caption: "A_122" as written; a number alone ("122") with the default project
 * ("PAS" -> "PAS_122"), or null when no default project is set. Returns { code } or { error } or null (no code).
 * A photo for a chosen reaction does not read its caption as a code (onPhoto).
 */
function captionCode(caption, defaultProject, { whole = false } = {}) {
  const words = String(caption || '').trim().split(/\s+/);
  const t = (words[0] || '').replace(/[.,:;]+$/, '');
  if (/^[A-Za-z]+_\d+$/.test(t)) return { code: t };
  // a photo caption starting with a number ("122", "122 after column") means that reaction; a text message only
  // when it is the number alone (whole), so "2 grams" stays a note
  if (/^\d+$/.test(t) && (!whole || words.length === 1)) {
    const p = String(defaultProject || '').trim().replace(/_+$/, '');
    if (!/^[A-Za-z]+$/.test(p)) return { error: `Write the full code, e.g. A_${t} (no default project is set).` };
    return { code: `${p}_${t}` };
  }
  return null;
}

/**
 * The text of a TLC photo's caption that goes under the photo in its table cell: the caption without its first word
 * when that word is the reaction code ("A_122 Rf 0.3" -> "Rf 0.3", also "122 …" with or without a default project),
 * otherwise the whole caption ("after the column").
 */
function captionText(caption, cap) {
  const t = String(caption || '').trim();
  return (cap ? t.replace(/^\S+\s*/, '') : t).trim();
}

/** Journal note whose code is `code` (case-insensitive) */
function noteForCode(code, files) {
  return files.find((f) => (codeOf(f.basename) || '').toLowerCase() === String(code).toLowerCase()) || null;
}

/** HTTPS request to the Bot API; resolves { ok, result, description, error_code } or a Buffer for file downloads */
function request(https, { path, body, timeoutMs = 40000, raw = false, signal }) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = https.request({
      host: API, path, method: data ? 'POST' : 'GET',
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > MAX_BYTES + 1024) { req.destroy(new Error('file too large')); return; } chunks.push(c); });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (raw) { if (res.statusCode === 200) resolve(buf); else reject(new Error(`download failed (${res.statusCode})`)); return; }
        try { resolve(JSON.parse(buf.toString('utf8'))); } catch { reject(new Error(`bad answer from Telegram (${res.statusCode})`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (signal) signal.onabort = () => req.destroy(new Error('stopped'));
    if (data) req.write(data);
    req.end();
  });
}

class TlcBot {
  /**
   * host: { https, token, allowed: Set<number>, pairingCode(): string|null, addAllowed(id), listNotes(n) -> [TFile],
   *         allNotes() -> [TFile], loadSelection()/saveSelection(obj), saveImage(code, msgId, ext, buffer) -> name,
   *         queueInsert(file, name), notice(text), log(e) }
   */
  constructor(host) {
    this.h = host; this.offset = 0; this.running = false; this.abort = null;
    // chosen note per chat: kept on this computer, so photos sent after a restart still go to it
    this.selection = new Map(Object.entries(this.h.loadSelection ? this.h.loadSelection() || {} : {}));
  }

  api(method, body, opts = {}) {
    return request(this.h.https, { path: `/bot${this.h.token}/${method}`, body, ...opts });
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const me = await this.api('getMe').catch((e) => ({ ok: false, description: e.message }));
    if (!me.ok) { this.running = false; this.h.notice(`TLC bot: cannot connect (${safe(me.description, this.h.token)})`); return; }
    this.h.notice(`TLC bot @${me.result.username} is running`);
    this.loop();
  }

  stop() { this.running = false; if (this.abort) this.abort.abort(); }

  select(chat, value) {
    if (value) this.selection.set(String(chat), value); else this.selection.delete(String(chat));
    if (this.h.saveSelection) this.h.saveSelection(Object.fromEntries(this.selection));
  }

  async loop() {
    while (this.running) {
      this.abort = new AbortController();
      let res;
      try {
        res = await this.api('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, { signal: this.abort.signal });
      } catch {
        if (!this.running) return;
        await sleep(5000); continue;
      }
      if (!res.ok) {
        if (res.error_code === 409) { this.running = false; this.h.notice('TLC bot stopped: another program or another computer reads this bot. Run the bot in one Obsidian only, or give it its own bot from @BotFather.'); return; }
        if (res.error_code === 401) { this.running = false; this.h.notice('TLC bot stopped: the bot token is not valid.'); return; }
        await sleep(5000); continue;
      }
      for (const u of res.result) {
        this.offset = u.update_id + 1;
        try { await this.handle(u); } catch (e) { this.h.log(e); }
      }
    }
  }

  // ------------------------------------------------------------ updates
  async handle(u) {
    const msg = u.message || (u.callback_query && u.callback_query.message);
    const from = u.message ? u.message.from : u.callback_query && u.callback_query.from;
    if (!msg || !from || msg.chat.type !== 'private') return; // private chats only
    const chat = msg.chat.id;
    // pairing: "/start 123456" with the code shown in the plugin settings adds this Telegram user
    if (u.message && typeof u.message.text === 'string') {
      const m = u.message.text.trim().match(/^\/start\s+(\d{6})$/);
      const code = this.h.pairingCode();
      if (m && code && m[1] === code) {
        this.h.addAllowed(from.id);
        await this.send(chat, 'Paired. Press “📋 Reactions” to choose a reaction.', { reply_markup: this.keyboard() });
        return;
      }
      if (m && code && !this.h.allowed.has(from.id) && this.h.pairingFailed) { this.h.pairingFailed(); return; }
    }
    if (!this.h.allowed.has(from.id)) return; // everyone else: no answer at all
    if (u.callback_query) return this.onButton(u.callback_query, chat);
    // forwarded messages are always content: a note in the Telegram folder (photos too, unless a reaction code is in the caption)
    const forwarded = Boolean(msg.forward_origin || msg.forward_date);
    const image = msg.photo || (msg.document && IMAGE_TYPES[msg.document.mime_type]);
    if (image && !(forwarded && !captionCode(msg.caption, this.h.defaultProject && this.h.defaultProject()))) return this.onPhoto(msg, chat);
    if (typeof msg.text === 'string' && !forwarded) {
      const t = msg.text.trim();
      if (t === LIST_BUTTON || /^\/(start|list|reactions)\b/i.test(t)) return this.sendList(chat);
      if (captionCode(t, this.h.defaultProject && this.h.defaultProject(), { whole: true })) return this.onText(msg, chat);
    }
    return this.onContent(msg, chat);
  }

  async onButton(q, chat) {
    await this.api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    const data = String(q.data || '');
    if (data === 'list') return this.sendList(chat);
    if (data === 'done') {
      this.select(chat, null);
      if (q.message && q.message.message_id) await this.api('deleteMessage', { chat_id: chat, message_id: q.message.message_id }).catch(() => {});
      return;
    }
    if (data === 'pick:@telegram') {
      this.select(chat, null); // no reaction: photos are notes in the Telegram folder (the default)
      const waiting = this.pendingOf(chat).splice(0); this.savePending();
      if (waiting.length) { await this.contentNote(chat, { items: waiting, text: '', stamp: new Date() }); return null; }
      return this.send(chat, `No reaction chosen: photos go to the ${this.h.telegramFolder()} folder as notes.`);
    }
    // the button carries the reaction code itself, so it still works after Obsidian was restarted
    const m = data.match(/^pick:([A-Za-z]+_\d+)$/);
    const file = m && noteForCode(m[1], this.h.allNotes());
    if (!file) return this.sendList(chat, 'That note is gone — here is a new list:');
    const code = codeOf(file.basename);
    this.select(chat, { path: file.path, code, name: file.basename });
    if (await this.release(chat, file)) { this.select(chat, null); return null; } // photos that were waiting for a reaction
    return this.send(chat, `${file.basename}\nSend the photo — or several as one album — for ${code}.`, { reply_markup: this.doneButtons() });
  }

  async onPhoto(msg, chat) {
    // what to download: the largest photo size, or an image sent as a file
    let item;
    if (msg.photo) { const p = msg.photo[msg.photo.length - 1]; if (p.file_size > MAX_BYTES) return this.send(chat, 'The photo is too large.'); item = { msgId: msg.message_id, fileId: p.file_id, ext: 'jpg' }; }
    else {
      const ext = IMAGE_TYPES[msg.document.mime_type];
      if (!ext) return this.send(chat, 'Only images (JPEG, PNG, WebP) are accepted. On iPhone, send it as a photo, not as a file.');
      if (msg.document.file_size > MAX_BYTES) return this.send(chat, 'The file is too large (Telegram bots can download up to 20 MB).');
      item = { msgId: msg.message_id, fileId: msg.document.file_id, ext };
    }
    // an album carries its caption on one photo only: the others follow the target of the album
    this.albums = capped(this.albums);
    const albumKey = msg.media_group_id ? `${chat}:${msg.media_group_id}` : null;
    const sel = this.selection.get(String(chat));
    const known = albumKey && this.albums.get(albumKey);
    const replied = this.repliedNote(msg); // a reply to the bot's "Send the photo … for A_122." names that reaction
    // the caption names the reaction ("A_122", or "122" with the default project) only when none is chosen: for a chosen
    // reaction, a reply to its message or the rest of an album, the whole caption ("2 SM", "A_124 spot") is text under the photo
    const chosen = Boolean(replied || (sel && !sel.telegram) || known);
    const cap = chosen ? null : captionCode(msg.caption, this.h.defaultProject && this.h.defaultProject());
    // the rest of the caption goes under the photo in its TLC cell (kept with a photo that waits for its reaction)
    const text = captionText(msg.caption, cap);
    if (text) item.text = text;
    let target = null; let problem = null;
    if (cap && cap.error) problem = cap.error;
    else if (cap) { target = noteForCode(cap.code, this.h.allNotes()); if (!target) problem = `No note ${cap.code} in the journal.`; }
    if (cap) {
      if (albumKey) this.albums.set(albumKey, target ? target.path : '@hold');
    } else {
      // a chosen reaction is used once: for the next photo, or all photos of the next album; then it is forgotten
      if (known === '@hold') return this.hold(chat, item, null);
      if (known === '@note') return this.onContent(msg, chat);
      if (known) target = this.h.fileAt(known);
      else if (replied) {
        target = replied;
        if (albumKey) this.albums.set(albumKey, target.path);
        if (sel && sel.path === replied.path) this.select(chat, null);
      } else if (sel && !sel.telegram) {
        target = this.h.fileAt(sel.path);
        if (albumKey && target) this.albums.set(albumKey, target.path);
        this.select(chat, null);
      } else {
        if (sel) this.select(chat, null);
        if (albumKey) this.albums.set(albumKey, '@note');
        return this.onContent(msg, chat); // no reaction chosen: a note with the photo in the Telegram folder
      }
    }
    if (!target) return this.hold(chat, item, problem);
    return this.store(chat, target, item);
  }

  /** Journal note named by the bot's message this message replies to ("<note>\nSend the photo … for A_122."), or null */
  repliedNote(msg) {
    const r = msg.reply_to_message;
    if (!r || !r.from || !r.from.is_bot || typeof r.text !== 'string') return null;
    const m = r.text.match(/for ([A-Za-z]+_\d+)\.\s*$/);
    return (m && noteForCode(m[1], this.h.allNotes())) || null;
  }

  /** Photo without a usable reaction: kept (on this computer) until a code or a button names the reaction */
  async hold(chat, item, problem) {
    const list = this.pendingOf(chat);
    const first = !list.length;
    list.push(item); this.savePending();
    if (!first && !problem) return null; // an album: one question is enough
    const example = this.h.defaultProject && this.h.defaultProject() ? '122' : 'A_122';
    return this.send(chat, `${problem ? `${problem} ` : ''}Which reaction is this for? Reply with its code (e.g. ${example}) or choose below.`,
      { reply_markup: { inline_keyboard: this.listRows() } });
  }

  /** Downloads one photo, saves it for `note`, deletes it from the chat and hands it to the plugin */
  async store(chat, note, item) {
    const info = await this.api('getFile', { file_id: item.fileId });
    if (!info.ok || !info.result.file_path || !/^[\w./-]+$/.test(info.result.file_path)) { await this.send(chat, 'Telegram did not give the file.'); return false; }
    const buf = await request(this.h.https, { path: `/file/bot${this.h.token}/${info.result.file_path}`, raw: true, timeoutMs: 60000 });
    if (!isImage(buf)) { await this.send(chat, 'This is not an image file.'); return false; }
    const name = await this.h.saveImage(codeOf(note.basename), item.msgId, item.ext, buf);
    // saved: the photo is removed from the chat (bots may delete incoming messages of a private chat for 48 h)
    await this.api('deleteMessage', { chat_id: chat, message_id: item.msgId }).catch(() => {});
    this.h.queueInsert(note, name, item.text || '');
    return true;
  }

  pendingOf(chat) {
    if (!this.pending) this.pending = (this.h.loadPending && this.h.loadPending()) || {};
    return (this.pending[String(chat)] = this.pending[String(chat)] || []);
  }

  savePending() {
    for (const k of Object.keys(this.pending)) if (!this.pending[k].length) delete this.pending[k];
    if (this.h.savePending) this.h.savePending(this.pending);
  }

  /** Waiting photos of this chat go to `note` */
  async release(chat, note) {
    const list = this.pendingOf(chat).splice(0);
    this.savePending();
    for (const item of list) { try { await this.store(chat, note, item); } catch (e) { this.h.log(e); } }
    return list.length;
  }

  /** A text message: a reaction code chooses the reaction (and files waiting photos); anything else shows the list */
  async onText(msg, chat) {
    const cap = captionCode(msg.text, this.h.defaultProject && this.h.defaultProject(), { whole: true });
    if (!cap) return this.sendList(chat);
    if (cap.error) return this.send(chat, cap.error);
    const note = noteForCode(cap.code, this.h.allNotes());
    if (!note) return this.send(chat, `No note ${cap.code} in the journal.`);
    const code = codeOf(note.basename);
    this.select(chat, { path: note.path, code, name: note.basename });
    if (await this.release(chat, note)) { this.select(chat, null); return null; }
    return this.send(chat, `${note.basename}\nSend the photo — or several as one album — for ${code}.`, { reply_markup: this.doneButtons() });
  }

  // ------------------------------------------------------------ notes in the Telegram folder
  /**
   * Any other message (text, link, PDF or other file, forwarded post): a note <YYYY-MM-DD-n>.md in the Telegram
   * folder with the text and ![[…]] links to the attachments, which are saved in the image folder. The messages of
   * one album go into one note.
   */
  async onContent(msg, chat) {
    const items = []; let refused = null;
    const add = (fileId, size, name, ext) => {
      if (size > MAX_BYTES) { refused = 'A file is larger than 20 MB (the limit of Telegram bots) and was not saved.'; return; }
      items.push({ msgId: msg.message_id, fileId, name, ext });
    };
    if (msg.photo) { const p = msg.photo[msg.photo.length - 1]; add(p.file_id, p.file_size, '', 'jpg'); }
    for (const k of ['document', 'video', 'audio', 'voice', 'video_note', 'animation']) {
      const f = msg[k]; if (!f) continue;
      let name = safeName(f.file_name || '');
      let ext = (name.match(/\.([A-Za-z0-9]{1,8})$/) || [])[1] || EXT_OF_MIME[f.mime_type] || EXT_OF_KIND[k] || 'bin';
      if (BLOCKED_EXT.has(ext.toLowerCase())) { refused = `.${ext} files are not saved (programs and scripts are refused).`; continue; }
      // a note or canvas file would be opened by Obsidian as part of the vault (and could run DataviewJS): kept as text
      if (TEXT_ONLY_EXT.has(ext.toLowerCase())) { name = name ? `${name}.txt` : ''; ext = 'txt'; }
      add(f.file_id, f.file_size, name, ext.toLowerCase());
    }
    const text = textWithLinks(msg.text != null ? msg.text : msg.caption || '', msg.text != null ? msg.entities : msg.caption_entities);
    if (!items.length && !text.trim()) return refused ? this.send(chat, refused) : null;
    await this.contentNote(chat, { items, text, stamp: new Date((msg.date || Date.now() / 1000) * 1000), msgId: msg.message_id, group: msg.media_group_id, origin: originOf(msg) });
    if (refused) await this.send(chat, refused);
    return null;
  }

  async contentNote(chat, { items, text, stamp, msgId, group, origin }) {
    // note name: the day of the message and the next free number of that day, e.g. 2026-10-16-3 (an album shares one)
    this.groupNames = capped(this.groupNames);
    const key = group ? `${chat}:${group}` : null;
    let base = key && this.groupNames.get(key);
    if (!base) { base = await this.h.reserveNote(dayOf(stamp)); if (key) this.groupNames.set(key, base); }
    const saved = [];
    for (const item of items) {
      const info = await this.api('getFile', { file_id: item.fileId });
      if (!info.ok || !info.result.file_path || !/^[\w./-]+$/.test(info.result.file_path)) continue;
      const buf = await request(this.h.https, { path: `/file/bot${this.h.token}/${info.result.file_path}`, raw: true, timeoutMs: 120000 });
      const fileBase = item.name ? item.name.replace(/\.[^.]+$/, '') : base; // photos and unnamed files: the note's name
      saved.push(await this.h.saveAttachment(`${fileBase}.${item.ext}`, buf));
    }
    const body = [inert(origin), inert(text.trim()), ...saved.map((n) => `![[${n}]]`)].filter(Boolean).join('\n\n');
    await this.h.writeNote(base, body, key);
    for (const id of new Set([msgId, ...items.map((i) => i.msgId)].filter(Boolean))) await this.api('deleteMessage', { chat_id: chat, message_id: id }).catch(() => {});
  }

  // ------------------------------------------------------------ messages
  keyboard() { return { keyboard: [[{ text: LIST_BUTTON }]], resize_keyboard: true, is_persistent: true }; }

  doneButtons() { return { inline_keyboard: [[{ text: '✅ Done', callback_data: 'done' }, { text: '↩ Other reaction', callback_data: 'list' }]] }; }

  listRows() {
    return [[{ text: `📁 No reaction — ${this.h.telegramFolder ? this.h.telegramFolder() : 'Telegram'} folder`, callback_data: 'pick:@telegram' }],
      ...this.h.listNotes(10).filter((f) => codeOf(f.basename)).slice(0, 10)
        .map((f) => [{ text: f.basename.length > 60 ? `${f.basename.slice(0, 57)}…` : f.basename, callback_data: `pick:${codeOf(f.basename)}` }])];
  }

  async sendList(chat, title = 'Latest reactions:') {
    const rows = this.listRows();
    return this.send(chat, title, { reply_markup: { inline_keyboard: rows } });
  }

  async send(chat, text, extra = {}) {
    // every message ends with "🔄 Update list": whichever message is the last in the chat, a fresh list is one tap away
    // (a message with the reply keyboard, i.e. the pairing answer, cannot carry inline buttons as well)
    const markup = extra.reply_markup;
    if (!markup) extra = { ...extra, reply_markup: { inline_keyboard: [[REFRESH]] } };
    else if (markup.inline_keyboard) extra = { ...extra, reply_markup: { inline_keyboard: [...markup.inline_keyboard, [REFRESH]] } };
    const res = await this.api('sendMessage', { chat_id: chat, text, ...extra });
    if (!res.ok) this.h.log(new Error(`sendMessage: ${res.description}`));
    return res;
  }
}

const EXT_OF_MIME = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'text/plain': 'txt' };
const EXT_OF_KIND = { video: 'mp4', voice: 'ogg', video_note: 'mp4', animation: 'mp4', audio: 'mp3' };
// notes and canvases are saved with ".txt" added, so Obsidian does not open them as part of the vault
const TEXT_ONLY_EXT = new Set(['md', 'markdown', 'canvas', 'base']);
// programs and scripts are never written into the vault
const BLOCKED_EXT = new Set(['exe', 'msi', 'msix', 'appx', 'bat', 'cmd', 'com', 'scr', 'pif', 'cpl', 'msc', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'mjs', 'cjs',
  'wsf', 'wsh', 'hta', 'jar', 'sh', 'bash', 'command', 'app', 'dll', 'sys', 'lnk', 'url', 'scf', 'inf', 'reg', 'apk', 'dmg', 'pkg', 'deb', 'rpm',
  'html', 'htm', 'xhtml', 'shtml', 'mht', 'mhtml', 'svg', 'xml', 'xsl', 'chm', 'iso', 'img', 'vhd', 'vhdx', 'application', 'appref-ms', 'library-ms',
  'settingcontent-ms', 'gadget', 'xll', 'xlam', 'docm', 'dotm', 'xlsm', 'xltm', 'pptm', 'potm', 'ppsm', 'py', 'pyw', 'pyc', 'rb', 'pl', 'php',
  'desktop', 'run', 'workflow', 'action', 'terminal', 'webloc', 'css']);

/** The text with each control character (U+0000–U+001F, U+007F) replaced by `by` */
function replaceControls(text, by) {
  let out = '';
  for (const c of String(text)) {
    const k = c.charCodeAt(0);
    out += k < 0x20 || k === 0x7f ? by : c;
  }
  return out;
}

/** File name from Telegram made safe: no folders, no characters Windows or Obsidian links refuse */
function safeName(name) {
  let n = replaceControls(String(name || '').split(/[\\/]/).pop(), '_').replace(/[<>:"|?*#^[\]%`$]/g, '_').replace(/^[.\s]+/, '').trim().slice(0, 120);
  n = n.replace(/[.\s]+$/, ''); // Windows drops trailing dots and spaces ("evil.exe." would become evil.exe)
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i.test(n)) n = `_${n}`; // reserved device names on Windows
  return n;
}

/** YYYY-MM-DD of the message time (local) */
function dayOf(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Message text with hidden links (text_link entities) written as Markdown links */
function textWithLinks(text, entities) {
  const t = String(text || '');
  // web links only; a URL with spaces, angle brackets, quotes or control characters is left out (the text stays);
  // brackets are encoded and escaped so the link cannot end early and start another one
  const links = (entities || []).filter((e) => e.type === 'text_link' && typeof e.url === 'string' && /^https?:\/\/[^\s<>"`\\]+$/i.test(e.url) && replaceControls(e.url, '') === e.url
    && Number.isInteger(e.offset) && Number.isInteger(e.length) && e.offset >= 0 && e.length > 0 && e.offset + e.length <= t.length)
    .sort((a, b) => b.offset - a.offset);
  let out = t; let end = Infinity;
  for (const e of links) {
    if (e.offset + e.length > end) continue; // overlapping entities: the first (rightmost) one wins
    const label = out.slice(e.offset, e.offset + e.length).replace(/([\\[\]])/g, '\\$1');
    const url = e.url.replace(/\(/g, '%28').replace(/\)/g, '%29');
    out = `${out.slice(0, e.offset)}[${label}](${url})${out.slice(e.offset + e.length)}`;
    end = e.offset;
  }
  return out;
}

/**
 * Text from Telegram made inert in a note of this vault (DataviewJS and inline JS queries are on; Templater, Meta Bind
 * and QuickAdd are installed). The text looks the same in reading view, but nothing in it can run or load:
 * - every backtick is escaped: no code span and no ``` fence, so no ```dataviewjs, `$= …`, `BUTTON[…]`, `INPUT[…]`;
 *   a tilde fence (~~~) at a line start is escaped too;
 * - "<%" becomes "<\%": no Templater command, even if Templater is set to run on new files;
 * - "<" before a tag name is escaped: no HTML (iframes, remote images, links);
 * - "![" is escaped: no embedded remote image or transcluded note;
 * - links to obsidian:, file:, javascript:, data: and other local or script schemes get an invisible zero-width
 *   space before the colon, so they are not links (clicking file:/// would open a program, obsidian:// a plugin action);
 * - "---" at the very start is escaped: no frontmatter.
 * Backslashes already before an escaped character are doubled, so "\`" in the text cannot cancel the escape.
 */
const SCHEMES = /\b(obsidian|file|javascript|vbscript|data|search-ms|search|shell|ms-[a-z0-9-]+|smb|steam|zoommtg|vscode|x-[a-z0-9-]+)(?=:\S)/gi;
function inert(text) {
  let t = String(text || '').replace(/\r\n?/g, '\n');
  const lit = (re) => { t = t.replace(re, (m, bs, ch) => `${bs}${bs}\\${ch}`); };
  lit(/(\\*)(`)/g);
  t = t.replace(/^( {0,3})(\\*)~(?=~~)/gm, (m, sp, bs) => `${sp}${bs}${bs}\\~`);
  t = t.replace(/<(\\*)%/g, (m, bs) => `<${bs}${bs}\\%`);
  lit(/(\\*)(<)(?=[A-Za-z!/?])/g);
  lit(/(\\*)(!)(?=\[)/g);
  t = t.replace(SCHEMES, '$1\u200b');
  t = t.replace(/^(\\*)(-{3,})/, (m, bs, d) => `${bs}${bs}\\${d}`);
  return t;
}

/** "Forwarded from …" line for forwarded messages */
function originOf(msg) {
  const o = msg.forward_origin;
  if (!o && !msg.forward_date) return '';
  const who = o ? (o.chat && (o.chat.title || o.chat.username)) || (o.sender_user && [o.sender_user.first_name, o.sender_user.last_name].filter(Boolean).join(' ')) || o.sender_user_name || (o.sender_chat && o.sender_chat.title) || '' : '';
  return who ? `Forwarded from ${who}` : 'Forwarded message';
}

function isImage(b) {
  if (!b || b.length < 12) return false;
  return (b[0] === 0xff && b[1] === 0xd8) // JPEG
    || (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG')
    || (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP');
}
/** A Map kept small: albums and their notes are only needed for a few minutes */
function capped(map, max = 500) {
  const m = map || new Map();
  while (m.size > max) m.delete(m.keys().next().value);
  return m;
}
const sleep = (ms) => new Promise((r) => window.setTimeout(r, ms));
const safe = (text, token) => String(text || '').split(token || '\u0000').join('<token>');

module.exports = { TlcBot, codeOf, captionCode, captionText, noteForCode, isImage, safeName, dayOf, textWithLinks, inert, LIST_BUTTON };
