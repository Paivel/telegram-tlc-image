'use strict';
// Values kept in this computer's local storage (Obsidian's application data, outside the vault). Secrets are encrypted
// with Electron safeStorage where the system offers it (Windows: DPAPI, macOS: Keychain, Linux: libsecret / kwallet)
// and stored as "enc1:<base64>"; otherwise as "plain1:<text>". A value without a prefix was stored before encryption
// and is read as plain text. NMR Downloader (not built from this repository) carries the same class in its main.js.

class SecretStore {
  constructor(prefix, opts) {
    this.prefix = prefix;
    this.opts = opts || {};
  }

  storage() {
    return this.opts.storage || window.localStorage;
  }

  safeStorage() {
    if ('safeStorage' in this.opts) return this.opts.safeStorage;
    try {
      const electron = require('electron');
      const ss = (electron.remote && electron.remote.safeStorage) || electron.safeStorage;
      return ss && ss.isEncryptionAvailable() ? ss : null;
    } catch {
      return null;
    }
  }

  key(name) {
    return this.prefix + ':' + name;
  }

  /** Plain value (not secret): '' when missing or when storage is unavailable */
  get(name) {
    try {
      return this.storage().getItem(this.key(name)) || '';
    } catch {
      return '';
    }
  }

  /** Stores a plain value ('' removes it); true when it was stored */
  set(name, value) {
    try {
      if (value) this.storage().setItem(this.key(name), String(value));
      else this.storage().removeItem(this.key(name));
      return this.get(name) === String(value || '');
    } catch {
      return false;
    }
  }

  /** { value, state }: state 'none' | 'encrypted' | 'plain' | 'unreadable' (cannot be decrypted on this computer) */
  readSecret(name) {
    const raw = this.get(name);
    if (!raw) return { value: '', state: 'none' };
    if (raw.startsWith('enc1:')) {
      try {
        const ss = this.safeStorage();
        if (!ss) return { value: '', state: 'unreadable' };
        const value = ss.decryptString(Buffer.from(raw.slice(5), 'base64'));
        return value ? { value, state: 'encrypted' } : { value: '', state: 'unreadable' };
      } catch {
        return { value: '', state: 'unreadable' };
      }
    }
    if (raw.startsWith('plain1:')) return { value: raw.slice(7), state: 'plain' };
    return { value: raw, state: 'plain' }; // stored before encryption was used
  }

  /** Stores a secret ('' removes it). Returns 'encrypted' | 'plain' | 'removed' | 'failed' (read back to check). */
  writeSecret(name, value) {
    if (!value) return this.set(name, '') ? 'removed' : 'failed';
    let stored = null;
    let state = 'plain';
    try {
      const ss = this.safeStorage();
      if (ss) {
        stored = 'enc1:' + Buffer.from(ss.encryptString(String(value))).toString('base64');
        state = 'encrypted';
      }
    } catch {
      stored = null;
      state = 'plain';
    }
    if (!stored) stored = 'plain1:' + value;
    if (!this.set(name, stored)) return 'failed';
    const back = this.readSecret(name);
    return back.value === String(value) ? state : 'failed';
  }
}

module.exports = { SecretStore };
