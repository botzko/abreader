const DB_NAME = 'tom_audiobooks_db';
const DB_VERSION = 1;

const STORE_BOOKS = 'books';
const STORE_AUDIO = 'audioFiles';
const STORE_BOOKMARKS = 'bookmarks';
const OPFS_DIR_NAME = 'audiobooks';
const OPFS_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB chunks for smooth mobile writes
const OPFS_OP_TIMEOUT_MS = 15000;

let dbPromise = null;

function withTimeout(promise, ms, label = 'TimeoutError') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`Операцията отне твърде дълго (${label}).`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function getOPFSAudioDir(create = false) {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create });
  } catch {
    return null;
  }
}

async function saveAudioToOPFS(id, blob, onProgress) {
  if (!id || !blob) return false;
  let writable = null;
  try {
    const dir = await withTimeout(getOPFSAudioDir(true), OPFS_OP_TIMEOUT_MS, 'opfs-dir');
    if (!dir) return false;
    const handle = await withTimeout(dir.getFileHandle(id, { create: true }), OPFS_OP_TIMEOUT_MS, 'opfs-handle');
    if (typeof handle.createWritable !== 'function') return false;
    writable = await withTimeout(handle.createWritable(), OPFS_OP_TIMEOUT_MS, 'opfs-writable');

    const totalSize = Number(blob.size) || 0;
    if (totalSize === 0) {
      await writable.abort().catch(() => {});
      writable = null;
      await deleteAudioFromOPFS(id);
      return false;
    }

    let offset = 0;
    while (offset < totalSize) {
      const end = Math.min(offset + OPFS_CHUNK_BYTES, totalSize);
      const chunkBuf = await withTimeout(
        blob.slice(offset, end).arrayBuffer(),
        OPFS_OP_TIMEOUT_MS,
        'read-chunk'
      );
      await withTimeout(writable.write(chunkBuf), OPFS_OP_TIMEOUT_MS, 'write-chunk');
      offset = end;
      if (typeof onProgress === 'function') {
        onProgress(offset, totalSize);
      }
      // Yield to UI thread after each chunk so Android/Samsung never freezes
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    await withTimeout(writable.close(), OPFS_OP_TIMEOUT_MS, 'opfs-close');
    writable = null;
    return true;
  } catch (err) {
    console.warn('OPFS save unavailable, falling back to IndexedDB:', err);
    if (writable && typeof writable.abort === 'function') {
      await writable.abort().catch(() => {});
    }
    await deleteAudioFromOPFS(id);
    return false;
  }
}

async function getAudioFromOPFS(id) {
  if (!id) return null;
  try {
    const dir = await getOPFSAudioDir(false);
    if (!dir) return null;
    const handle = await dir.getFileHandle(id, { create: false });
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function deleteAudioFromOPFS(id) {
  if (!id) return;
  try {
    const dir = await getOPFSAudioDir(false);
    if (!dir) return;
    await dir.removeEntry(id);
  } catch {
    // Entry missing or OPFS unavailable
  }
}

export function openDB() {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB не се поддържа от този браузър.'));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORE_BOOKS)) {
        db.createObjectStore(STORE_BOOKS, { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains(STORE_AUDIO)) {
        db.createObjectStore(STORE_AUDIO, { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains(STORE_BOOKMARKS)) {
        const bookmarkStore = db.createObjectStore(STORE_BOOKMARKS, { keyPath: 'id' });
        bookmarkStore.createIndex('by_bookId', 'bookId', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Неуспешно отваряне на локалната база данни.'));
    };

    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('Базата данни е блокирана от друг прозорец.'));
    };
  });

  return dbPromise;
}

function waitForTransaction(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Грешка при транзакция в базата данни.'));
    tx.onabort = () => reject(tx.error || new Error('Транзакцията беше прекъсната.'));
  });
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Грешка при четене от базата данни.'));
  });
}

export async function addBook({ id, title, fileName, fileSize, mimeType, duration, blob, onProgress }) {
  const db = await openDB();
  const now = Date.now();
  const savedInOPFS = await saveAudioToOPFS(id, blob, onProgress);

  const bookRecord = {
    id,
    title,
    fileName,
    fileSize,
    mimeType: mimeType || 'audio/mpeg',
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    currentTime: 0,
    addedAt: now,
    lastPlayedAt: now,
    storage: savedInOPFS ? 'opfs' : 'idb'
  };

  if (savedInOPFS) {
    const tx = db.transaction([STORE_BOOKS], 'readwrite');
    tx.objectStore(STORE_BOOKS).put(bookRecord);
    await waitForTransaction(tx);
    return bookRecord;
  }

  const tx = db.transaction([STORE_BOOKS, STORE_AUDIO], 'readwrite');
  tx.objectStore(STORE_BOOKS).put(bookRecord);
  tx.objectStore(STORE_AUDIO).put({ id, blob });
  await waitForTransaction(tx);
  return bookRecord;
}

export async function getAllBooks() {
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKS, 'readonly');
  const books = await requestToPromise(tx.objectStore(STORE_BOOKS).getAll());
  books.sort((a, b) => {
    const lastDiff = (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0);
    if (lastDiff !== 0) return lastDiff;
    return (b.addedAt || 0) - (a.addedAt || 0);
  });
  return books;
}

export async function getBook(id) {
  if (!id) return null;
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKS, 'readonly');
  const book = await requestToPromise(tx.objectStore(STORE_BOOKS).get(id));
  return book || null;
}

export async function getBookBlob(id) {
  if (!id) return null;
  const opfsFile = await getAudioFromOPFS(id);
  if (opfsFile) return opfsFile;

  const db = await openDB();
  const tx = db.transaction(STORE_AUDIO, 'readonly');
  const record = await requestToPromise(tx.objectStore(STORE_AUDIO).get(id));
  return record ? record.blob : null;
}

export async function updateBookFields(id, patch) {
  if (!id || !patch) return null;
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKS, 'readwrite');
  const store = tx.objectStore(STORE_BOOKS);
  const existing = await requestToPromise(store.get(id));
  if (!existing) {
    await waitForTransaction(tx);
    return null;
  }
  const updated = { ...existing, ...patch, id };
  store.put(updated);
  await waitForTransaction(tx);
  return updated;
}

export async function deleteBook(id) {
  if (!id) return;
  await deleteAudioFromOPFS(id);

  const db = await openDB();
  const tx = db.transaction([STORE_BOOKS, STORE_AUDIO, STORE_BOOKMARKS], 'readwrite');
  tx.objectStore(STORE_BOOKS).delete(id);
  tx.objectStore(STORE_AUDIO).delete(id);

  const bookmarkIndex = tx.objectStore(STORE_BOOKMARKS).index('by_bookId');
  const cursorReq = bookmarkIndex.openKeyCursor(IDBKeyRange.only(id));
  cursorReq.onsuccess = (event) => {
    const cursor = event.target.result;
    if (cursor) {
      tx.objectStore(STORE_BOOKMARKS).delete(cursor.primaryKey);
      cursor.continue();
    }
  };

  await waitForTransaction(tx);
}

export async function addBookmark({ id, bookId, name, timestamp, createdAt }) {
  const db = await openDB();
  const record = {
    id,
    bookId,
    name: String(name || '').trim() || 'Отметка',
    timestamp: Math.max(0, Number(timestamp) || 0),
    createdAt: createdAt || Date.now()
  };

  const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
  tx.objectStore(STORE_BOOKMARKS).put(record);
  await waitForTransaction(tx);
  return record;
}

export async function getBookmarksByBook(bookId) {
  if (!bookId) return [];
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKMARKS, 'readonly');
  const index = tx.objectStore(STORE_BOOKMARKS).index('by_bookId');
  const bookmarks = await requestToPromise(index.getAll(IDBKeyRange.only(bookId)));
  bookmarks.sort((a, b) => {
    const timeDiff = (a.timestamp || 0) - (b.timestamp || 0);
    if (timeDiff !== 0) return timeDiff;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
  return bookmarks;
}

export async function updateBookmarkName(id, name) {
  if (!id) return null;
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
  const store = tx.objectStore(STORE_BOOKMARKS);
  const existing = await requestToPromise(store.get(id));
  if (!existing) {
    await waitForTransaction(tx);
    return null;
  }
  const updated = {
    ...existing,
    name: String(name || '').trim() || existing.name
  };
  store.put(updated);
  await waitForTransaction(tx);
  return updated;
}

export async function deleteBookmark(id) {
  if (!id) return;
  const db = await openDB();
  const tx = db.transaction(STORE_BOOKMARKS, 'readwrite');
  tx.objectStore(STORE_BOOKMARKS).delete(id);
  await waitForTransaction(tx);
}
