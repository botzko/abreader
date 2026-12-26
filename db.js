const DB_NAME = 'tom_audiobooks_db';
const DB_VERSION = 1;

const STORE_BOOKS = 'books';
const STORE_AUDIO = 'audioFiles';
const STORE_BOOKMARKS = 'bookmarks';

let dbPromise = null;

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

export async function addBook({ id, title, fileName, fileSize, mimeType, duration, blob }) {
  const db = await openDB();
  const now = Date.now();
  const bookRecord = {
    id,
    title,
    fileName,
    fileSize,
    mimeType: mimeType || 'audio/mpeg',
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    currentTime: 0,
    addedAt: now,
    lastPlayedAt: now
  };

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
