import {
  openDB,
  addBook,
  getAllBooks,
  getBookBlob,
  updateBookFields,
  deleteBook,
  addBookmark,
  getBookmarksByBook,
  updateBookmarkName,
  deleteBookmark
} from './db.js?v=8';

const STORAGE_KEY = 'tom_playback_state';
const DIAL_CIRCUMFERENCE = 2 * Math.PI * 112; // 703.71675...
const LS_SAVE_INTERVAL_MS = 1000;
const IDB_SAVE_INTERVAL_MS = 3000;
const SEEK_STEP_SECONDS = 15;

const state = {
  books: [],
  activeBook: null,
  bookmarks: [],
  audioObjectUrl: null,
  isRestoring: false,
  isScrubbing: false,
  isImporting: false,
  pendingSeekTime: null,
  lastLsSaveAt: 0,
  lastIdbSaveAt: 0,
  confirmDeleteBookId: null,
  confirmDeleteTimer: null,
  dockOpen: false,
  dockCloseTimer: null,
  openSheetId: null,
  lastSheetOpener: null,
  modalMode: null, // 'create' | 'rename'
  modalCapturedTime: 0,
  modalBookmarkId: null,
  lastModalOpener: null,
  deferredInstallPrompt: null,
  toastTimer: null
};

const els = {
  audio: document.getElementById('audio-player'),

  openLibraryBtn: document.getElementById('open-library-btn'),
  libraryCount: document.getElementById('library-count'),
  openBookmarksBtn: document.getElementById('open-bookmarks-btn'),
  bookmarksCount: document.getElementById('bookmarks-count'),

  installBanner: document.getElementById('install-banner'),
  installBtn: document.getElementById('install-btn'),
  dismissInstallBtn: document.getElementById('dismiss-install-btn'),
  globalImportBanner: document.getElementById('global-import-banner'),

  emptyState: document.getElementById('empty-state'),
  emptyUploadBtn: document.getElementById('empty-upload-btn'),

  playerView: document.getElementById('player-view'),
  playStage: document.getElementById('play-stage'),
  bookTitle: document.getElementById('book-title'),
  dialProgress: document.getElementById('dial-progress'),
  currentTime: document.getElementById('current-time'),
  totalDuration: document.getElementById('total-duration'),
  progressPercent: document.getElementById('progress-percent'),

  dockToggleBtn: document.getElementById('dock-toggle-btn'),
  dockCloseBtn: document.getElementById('dock-close-btn'),
  bottomDockPanel: document.getElementById('bottom-dock-panel'),
  scrubber: document.getElementById('progress-scrubber'),
  addBookmarkBtn: document.getElementById('add-bookmark-btn'),
  lastBookmarkPill: document.getElementById('last-bookmark-pill'),
  lastBookmarkPillText: document.getElementById('last-bookmark-pill-text'),

  backdrop: document.getElementById('sheet-backdrop'),

  librarySheet: document.getElementById('library-sheet'),
  libraryUploadBtn: document.getElementById('library-upload-btn'),
  importStatus: document.getElementById('import-status'),
  booksList: document.getElementById('books-list'),

  bookmarksSheet: document.getElementById('bookmarks-sheet'),
  deltaValue: document.getElementById('delta-value'),
  deltaDetail: document.getElementById('delta-detail'),
  sheetAddBookmarkBtn: document.getElementById('sheet-add-bookmark-btn'),
  bookmarksList: document.getElementById('bookmarks-list'),

  bookmarkModal: document.getElementById('bookmark-modal'),
  bookmarkForm: document.getElementById('bookmark-form'),
  bookmarkModalTitle: document.getElementById('bookmark-modal-title'),
  modalTimestamp: document.getElementById('modal-timestamp'),
  bookmarkNameInput: document.getElementById('bookmark-name-input'),
  bookmarkCancelBtn: document.getElementById('bookmark-cancel-btn'),

  toast: document.getElementById('toast')
};

/* ---------- Utilities ---------- */

function generateId(prefix) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function cleanTitleFromFilename(fileName) {
  const withoutExt = String(fileName || 'Аудиокнига')
    .replace(/\.(mp3|mpeg|mpga|m4a|m4b|aac|ogg|wav|flac)$/i, '');
  const cleaned = withoutExt
    .replace(/[_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || 'Аудиокнига';
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

function formatBulgarianDuration(absSeconds) {
  const total = Math.max(0, Math.floor(absSeconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  const parts = [];
  if (h > 0) parts.push(`${h} ч`);
  if (m > 0 || h > 0) parts.push(`${m} мин`);
  parts.push(`${s} сек`);
  return parts.join(' ');
}

function formatFileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function getLatestSavedBookmark() {
  if (!state.bookmarks.length) return null;
  let latest = state.bookmarks[0];
  for (let i = 1; i < state.bookmarks.length; i++) {
    if ((state.bookmarks[i].createdAt || 0) > (latest.createdAt || 0)) {
      latest = state.bookmarks[i];
    }
  }
  return latest;
}

function getEffectiveDuration() {
  const audioDur = els.audio.duration;
  if (Number.isFinite(audioDur) && audioDur > 0) return audioDur;
  const bookDur = state.activeBook?.duration || 0;
  return Number.isFinite(bookDur) && bookDur > 0 ? bookDur : 0;
}

function getEffectiveCurrentTime() {
  if (state.isRestoring && state.activeBook) {
    return Math.max(0, Number(state.activeBook.currentTime) || 0);
  }
  const t = els.audio.currentTime;
  if (Number.isFinite(t) && t >= 0) return t;
  return Math.max(0, Number(state.activeBook?.currentTime) || 0);
}

function showToast(message) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.hidden = false;
  requestAnimationFrame(() => {
    els.toast.classList.add('is-visible');
  });
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
    setTimeout(() => {
      if (!els.toast.classList.contains('is-visible')) {
        els.toast.hidden = true;
      }
    }, 200);
  }, 2400);
}

function createIconSvg(paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

const ICON_PATHS = {
  trash: [
    'M3 6h18',
    'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
    'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
    'M10 11v6',
    'M14 11v6'
  ],
  edit: [
    'M12 20h9',
    'M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z'
  ]
};

/* ---------- Dual-Layer Persistence ---------- */

function readLocalState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { activeBookId: null, positions: {} };
    const parsed = JSON.parse(raw);
    return {
      activeBookId: typeof parsed?.activeBookId === 'string' ? parsed.activeBookId : null,
      positions: parsed?.positions && typeof parsed.positions === 'object' ? parsed.positions : {}
    };
  } catch {
    return { activeBookId: null, positions: {} };
  }
}

function writeLocalState(nextState) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
  } catch {
    // Ignore quota/storage errors in private contexts
  }
}

function savePositionSync(bookId, time, setAsActive = true) {
  if (!bookId) return;
  const safeTime = Math.max(0, Number(time) || 0);
  const ls = readLocalState();
  if (setAsActive) {
    ls.activeBookId = bookId;
  }
  ls.positions[bookId] = {
    time: safeTime,
    updatedAt: Date.now()
  };
  writeLocalState(ls);
  state.lastLsSaveAt = Date.now();
}

function removeBookFromLocalState(bookId) {
  const ls = readLocalState();
  delete ls.positions[bookId];
  if (ls.activeBookId === bookId) {
    ls.activeBookId = state.activeBook ? state.activeBook.id : null;
  }
  writeLocalState(ls);
}

function persistCurrentProgress({ forceIdb = false, overrideTime = null } = {}) {
  if (!state.activeBook || state.isRestoring) return;

  const bookId = state.activeBook.id;
  const duration = getEffectiveDuration();
  let time = overrideTime !== null ? Number(overrideTime) : els.audio.currentTime;
  if (!Number.isFinite(time) || time < 0) return;
  if (duration > 0) {
    time = Math.min(time, duration);
  }

  const now = Date.now();
  state.activeBook.currentTime = time;
  state.activeBook.lastPlayedAt = now;
  const idx = state.books.findIndex((b) => b.id === bookId);
  if (idx !== -1) {
    state.books[idx].currentTime = time;
    state.books[idx].lastPlayedAt = now;
  }

  if (forceIdb || now - state.lastLsSaveAt >= LS_SAVE_INTERVAL_MS) {
    savePositionSync(bookId, time, true);
  }

  if (forceIdb || now - state.lastIdbSaveAt >= IDB_SAVE_INTERVAL_MS) {
    state.lastIdbSaveAt = now;
    const patch = { currentTime: time, lastPlayedAt: now };
    if (duration > 0 && state.activeBook.duration !== duration) {
      state.activeBook.duration = duration;
      patch.duration = duration;
    }
    updateBookFields(bookId, patch).catch(() => {});
  }
}

async function reconcileStoredPositions() {
  const ls = readLocalState();
  const books = await getAllBooks();

  for (const book of books) {
    const localPos = ls.positions[book.id];
    if (
      localPos &&
      Number.isFinite(localPos.time) &&
      localPos.time >= 0 &&
      (localPos.updatedAt || 0) > (book.lastPlayedAt || 0)
    ) {
      book.currentTime = localPos.time;
      book.lastPlayedAt = localPos.updatedAt;
      await updateBookFields(book.id, {
        currentTime: localPos.time,
        lastPlayedAt: localPos.updatedAt
      }).catch(() => {});
    }
  }

  books.sort((a, b) => {
    const lastDiff = (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0);
    if (lastDiff !== 0) return lastDiff;
    return (b.addedAt || 0) - (a.addedAt || 0);
  });

  state.books = books;
  return ls.activeBookId;
}

/* ---------- Media Session ---------- */

function updateMediaSessionMetadata() {
  if (!('mediaSession' in navigator) || !state.activeBook) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: state.activeBook.title,
      artist: 'Том · Аудиокнига',
      album: 'Лична библиотека',
      artwork: [
        { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }
      ]
    });
  } catch {
    // Some browsers throw if Metadata constructor options differ
  }
}

function updateMediaSessionPlaybackState() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = els.audio.paused ? 'paused' : 'playing';
  } catch {
    // Ignore
  }
}

function updateMediaSessionPositionState() {
  if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') {
    return;
  }
  const duration = getEffectiveDuration();
  if (!Number.isFinite(duration) || duration <= 0) return;

  const position = Math.min(Math.max(0, getEffectiveCurrentTime()), duration);
  try {
    navigator.mediaSession.setPositionState({
      duration,
      playbackRate: els.audio.playbackRate || 1,
      position
    });
  } catch {
    // Ignore invalid position state errors
  }
}

function setupMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) return;

  const safeSet = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported action on this browser
    }
  };

  safeSet('play', () => {
    playAudio();
  });

  safeSet('pause', () => {
    pauseAudio();
  });

  safeSet('stop', () => {
    pauseAudio();
  });

  safeSet('seekbackward', (details) => {
    const offset = details?.seekOffset || SEEK_STEP_SECONDS;
    seekTo(getEffectiveCurrentTime() - offset);
  });

  safeSet('seekforward', (details) => {
    const offset = details?.seekOffset || SEEK_STEP_SECONDS;
    seekTo(getEffectiveCurrentTime() + offset);
  });

  safeSet('seekto', (details) => {
    if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) {
      seekTo(details.seekTime);
    }
  });
}

/* ---------- Playback Engine ---------- */

function revokeCurrentAudioUrl() {
  if (state.audioObjectUrl) {
    URL.revokeObjectURL(state.audioObjectUrl);
    state.audioObjectUrl = null;
  }
}

function applyPendingRestoreSeek() {
  if (!state.activeBook) {
    state.isRestoring = false;
    return;
  }

  const audioDur = els.audio.duration;
  if (Number.isFinite(audioDur) && audioDur > 0) {
    if (state.activeBook.duration !== audioDur) {
      state.activeBook.duration = audioDur;
      const idx = state.books.findIndex((b) => b.id === state.activeBook.id);
      if (idx !== -1) state.books[idx].duration = audioDur;
      updateBookFields(state.activeBook.id, { duration: audioDur }).catch(() => {});
    }
  }

  const target = state.pendingSeekTime;
  if (target !== null && Number.isFinite(target) && target > 0) {
    const maxTime = Number.isFinite(audioDur) && audioDur > 0 ? Math.max(0, audioDur - 0.25) : target;
    const clamped = Math.min(Math.max(0, target), maxTime);
    try {
      els.audio.currentTime = clamped;
    } catch {
      // Ignore if seek isn't ready yet
    }
    state.activeBook.currentTime = clamped;
  }

  state.pendingSeekTime = null;
  state.isRestoring = false;
  updatePlaybackUI();
  updateMediaSessionPositionState();
}

async function loadBook(book, { autoPlay = false } = {}) {
  if (!book) return;

  // Flush progress for previously active book before switching
  if (state.activeBook && state.activeBook.id !== book.id && !state.isRestoring) {
    persistCurrentProgress({ forceIdb: true });
  }

  closeBottomDock({ immediate: true });

  state.isRestoring = true;
  state.activeBook = book;
  state.pendingSeekTime = Math.max(0, Number(book.currentTime) || 0);

  // Immediately persist activeBookId synchronously without clobbering saved time
  const ls = readLocalState();
  ls.activeBookId = book.id;
  if (!ls.positions[book.id]) {
    ls.positions[book.id] = { time: state.pendingSeekTime, updatedAt: book.lastPlayedAt || Date.now() };
  }
  writeLocalState(ls);

  els.audio.pause();
  revokeCurrentAudioUrl();

  // Render UI right away with saved timestamp
  state.bookmarks = await getBookmarksByBook(book.id);
  updateViewVisibility();
  updateHeaderBadges();
  els.bookTitle.textContent = book.title;
  updatePlaybackUI();
  updateBookmarksUI();

  const blob = await getBookBlob(book.id);
  if (!blob) {
    state.isRestoring = false;
    state.pendingSeekTime = null;
    showToast('Аудио файлът не беше намерен.');
    return;
  }

  // If user switched book while awaiting blob, abort
  if (!state.activeBook || state.activeBook.id !== book.id) {
    return;
  }

  state.audioObjectUrl = URL.createObjectURL(blob);
  els.audio.src = state.audioObjectUrl;
  els.audio.load();
  updateMediaSessionMetadata();

  if (els.audio.readyState >= 1) {
    applyPendingRestoreSeek();
  }

  if (autoPlay) {
    await playAudio();
  }
}

async function playAudio() {
  if (!state.activeBook) return;
  try {
    await els.audio.play();
    updatePlaybackUI();
    updateMediaSessionMetadata();
    updateMediaSessionPlaybackState();
    updateMediaSessionPositionState();
  } catch (err) {
    if (err && err.name !== 'AbortError') {
      showToast('Докосни екрана още веднъж, за да пуснеш.');
    }
    updatePlaybackUI();
  }
}

function pauseAudio() {
  els.audio.pause();
  persistCurrentProgress({ forceIdb: true });
  updatePlaybackUI();
  updateMediaSessionPlaybackState();
  updateMediaSessionPositionState();
}

function togglePlayPause() {
  if (!state.activeBook) return;
  triggerTapRipple();
  if (els.audio.paused) {
    playAudio();
  } else {
    pauseAudio();
  }
}

function seekTo(seconds) {
  if (!state.activeBook) return;
  const duration = getEffectiveDuration();
  let target = Math.max(0, Number(seconds) || 0);
  if (duration > 0) {
    target = Math.min(target, duration);
  }
  state.pendingSeekTime = null;
  if (state.isRestoring) {
    state.activeBook.currentTime = target;
    state.pendingSeekTime = target;
  } else {
    try {
      els.audio.currentTime = target;
    } catch {
      state.pendingSeekTime = target;
    }
  }
  persistCurrentProgress({ forceIdb: true, overrideTime: target });
  updatePlaybackUI();
  updateMediaSessionPositionState();
}

function triggerTapRipple() {
  els.playStage.classList.remove('is-rippling');
  // Force reflow to restart animation cleanly
  void els.playStage.offsetWidth;
  els.playStage.classList.add('is-rippling');
}

/* ---------- UI Rendering ---------- */

function updateViewVisibility() {
  const hasBook = Boolean(state.activeBook);
  els.emptyState.hidden = hasBook;
  els.playerView.hidden = !hasBook;
  els.openBookmarksBtn.disabled = !hasBook;
}

function updateHeaderBadges() {
  const bookCount = state.books.length;
  els.libraryCount.textContent = String(bookCount);
  els.libraryCount.hidden = bookCount === 0;

  const bmCount = state.activeBook ? state.bookmarks.length : 0;
  els.bookmarksCount.textContent = String(bmCount);
  els.bookmarksCount.hidden = bmCount === 0;
}

function updatePlaybackUI(previewTime = null) {
  if (!state.activeBook) return;

  const duration = getEffectiveDuration();
  const time = previewTime !== null
    ? Math.max(0, previewTime)
    : getEffectiveCurrentTime();

  const ratio = duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0;
  const percent = Math.round(ratio * 100);
  const offset = DIAL_CIRCUMFERENCE * (1 - ratio);

  els.dialProgress.style.strokeDashoffset = offset.toFixed(2);
  els.currentTime.textContent = formatClock(time);
  els.totalDuration.textContent = duration > 0 ? formatClock(duration) : '--:--';
  els.progressPercent.textContent = `${percent}%`;

  if (!state.isScrubbing || previewTime !== null) {
    els.scrubber.value = duration > 0 ? (ratio * 100).toFixed(2) : '0';
  }
  els.scrubber.disabled = duration <= 0;

  const isPlaying = !els.audio.paused && !els.audio.ended;
  els.playStage.classList.toggle('is-playing', isPlaying);
  els.playStage.setAttribute('aria-pressed', String(isPlaying));
  els.playStage.setAttribute('aria-label', isPlaying ? 'Пауза' : 'Пусни');

  updateDeltaReadout(time);
}

function updateDeltaReadout(currentTimeOverride = null) {
  const latest = getLatestSavedBookmark();
  const time = currentTimeOverride !== null ? currentTimeOverride : getEffectiveCurrentTime();

  if (!latest) {
    els.lastBookmarkPill.hidden = true;
    els.deltaValue.textContent = '—';
    els.deltaDetail.textContent = 'Все още нямаш отметки за тази книга.';
    return;
  }

  const delta = time - (latest.timestamp || 0);
  const absDelta = Math.abs(delta);
  const bmClock = formatClock(latest.timestamp || 0);

  let signedText = '0 сек';
  let relationText = 'точно на';

  if (absDelta >= 1) {
    const formatted = formatBulgarianDuration(absDelta);
    if (delta > 0) {
      signedText = `+${formatted}`;
      relationText = 'след';
    } else {
      signedText = `-${formatted}`;
      relationText = 'преди';
    }
  }

  els.deltaValue.textContent = signedText;
  els.deltaDetail.replaceChildren();
  els.deltaDetail.append(`${relationText} „`);
  const strong = document.createElement('strong');
  strong.textContent = latest.name;
  els.deltaDetail.append(strong);
  els.deltaDetail.append(`“ (${bmClock})`);

  els.lastBookmarkPill.hidden = false;
  els.lastBookmarkPillText.textContent = `${signedText} ${relationText} „${latest.name}“`;
}

function renderBooksList() {
  els.booksList.replaceChildren();

  if (!state.books.length) {
    const empty = document.createElement('li');
    empty.className = 'list-empty';
    empty.textContent = 'Нямаш качени книги. Избери MP3 файл от устройството си.';
    els.booksList.appendChild(empty);
    return;
  }

  for (const book of state.books) {
    const isActive = state.activeBook?.id === book.id;
    const isConfirming = state.confirmDeleteBookId === book.id;
    const duration = Number(book.duration) || 0;
    const time = Math.max(0, Number(book.currentTime) || 0);
    const ratio = duration > 0 ? Math.min(1, time / duration) : 0;

    const li = document.createElement('li');
    li.className = `book-item${isActive ? ' is-active' : ''}`;

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'book-select-btn';
    selectBtn.addEventListener('click', () => {
      if (isActive) {
        closeAllSheets();
        return;
      }
      loadBook(book, { autoPlay: false }).then(() => {
        renderBooksList();
        closeAllSheets();
      });
    });

    const header = document.createElement('div');
    header.className = 'book-item-header';

    const title = document.createElement('span');
    title.className = 'book-item-title';
    title.textContent = book.title;
    header.appendChild(title);

    if (isActive) {
      const tag = document.createElement('span');
      tag.className = 'active-tag';
      tag.textContent = 'Активна';
      header.appendChild(tag);
    }

    const meta = document.createElement('span');
    meta.className = 'book-item-meta';
    const durText = duration > 0 ? formatClock(duration) : '--:--';
    meta.textContent = `${formatClock(time)} / ${durText} · ${formatFileSize(book.fileSize)}`;

    const bar = document.createElement('div');
    bar.className = 'mini-progress';
    const fill = document.createElement('div');
    fill.className = 'mini-progress-fill';
    fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    bar.appendChild(fill);

    selectBtn.append(header, meta, bar);

    const deleteControl = document.createElement('button');
    deleteControl.type = 'button';
    if (isConfirming) {
      deleteControl.className = 'btn-delete-confirm';
      deleteControl.textContent = 'Сигурен ли си?';
      deleteControl.setAttribute('aria-label', `Потвърди изтриване на ${book.title}`);
      deleteControl.addEventListener('click', () => handleDeleteBook(book.id));
    } else {
      deleteControl.className = 'icon-btn icon-btn--danger';
      deleteControl.setAttribute('aria-label', `Изтрий ${book.title}`);
      deleteControl.appendChild(createIconSvg(ICON_PATHS.trash));
      deleteControl.addEventListener('click', () => {
        clearTimeout(state.confirmDeleteTimer);
        state.confirmDeleteBookId = book.id;
        renderBooksList();
        state.confirmDeleteTimer = setTimeout(() => {
          state.confirmDeleteBookId = null;
          if (state.openSheetId === 'library-sheet') {
            renderBooksList();
          }
        }, 4500);
      });
    }

    li.append(selectBtn, deleteControl);
    els.booksList.appendChild(li);
  }
}

function updateBookmarksUI() {
  updateHeaderBadges();
  updateDeltaReadout();
  renderBookmarksList();
}

function renderBookmarksList() {
  els.bookmarksList.replaceChildren();

  if (!state.bookmarks.length) {
    const empty = document.createElement('li');
    empty.className = 'list-empty';
    empty.textContent = 'Добави отметка, за да бележиш важни части и да следиш времето от нея.';
    els.bookmarksList.appendChild(empty);
    return;
  }

  const latest = getLatestSavedBookmark();

  for (const bm of state.bookmarks) {
    const isLatest = latest && latest.id === bm.id;

    const li = document.createElement('li');
    li.className = `bookmark-item${isLatest ? ' is-latest' : ''}`;

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'bookmark-jump-btn';
    jumpBtn.addEventListener('click', () => {
      seekTo(bm.timestamp);
      closeAllSheets();
      playAudio();
      showToast(`Отметка „${bm.name}“`);
    });

    const nameRow = document.createElement('div');
    nameRow.className = 'bookmark-name-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'bookmark-name';
    nameEl.textContent = bm.name;
    nameRow.appendChild(nameEl);

    if (isLatest) {
      const badge = document.createElement('span');
      badge.className = 'latest-tag';
      badge.textContent = 'последна';
      nameRow.appendChild(badge);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'bookmark-time';
    timeEl.textContent = formatClock(bm.timestamp);

    jumpBtn.append(nameRow, timeEl);

    const actions = document.createElement('div');
    actions.className = 'bookmark-actions';

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'icon-btn';
    renameBtn.setAttribute('aria-label', `Преименувай ${bm.name}`);
    renameBtn.appendChild(createIconSvg(ICON_PATHS.edit));
    renameBtn.addEventListener('click', () => openBookmarkModal('rename', bm, renameBtn));

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'icon-btn icon-btn--danger';
    deleteBtn.setAttribute('aria-label', `Изтрий ${bm.name}`);
    deleteBtn.appendChild(createIconSvg(ICON_PATHS.trash));
    deleteBtn.addEventListener('click', () => handleDeleteBookmark(bm.id));

    actions.append(renameBtn, deleteBtn);
    li.append(jumpBtn, actions);
    els.bookmarksList.appendChild(li);
  }
}

/* ---------- Collapsible Bottom Dock ---------- */

function openBottomDock() {
  if (!state.activeBook || state.dockOpen) return;
  clearTimeout(state.dockCloseTimer);
  state.dockOpen = true;
  els.bottomDockPanel.hidden = false;
  els.bottomDockPanel.setAttribute('aria-hidden', 'false');
  els.dockToggleBtn.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => {
    if (state.dockOpen) {
      els.bottomDockPanel.classList.add('is-open');
    }
  });
}

function closeBottomDock({ immediate = false } = {}) {
  clearTimeout(state.dockCloseTimer);
  state.dockOpen = false;
  els.bottomDockPanel.classList.remove('is-open');
  els.bottomDockPanel.setAttribute('aria-hidden', 'true');
  els.dockToggleBtn.setAttribute('aria-expanded', 'false');
  if (immediate) {
    els.bottomDockPanel.hidden = true;
    return;
  }
  state.dockCloseTimer = setTimeout(() => {
    if (!state.dockOpen) {
      els.bottomDockPanel.hidden = true;
    }
  }, 240);
}

/* ---------- Sheets & Modal ---------- */

function syncBackdrop() {
  const active = Boolean(state.openSheetId || !els.bookmarkModal.hidden);
  if (active) {
    els.backdrop.hidden = false;
    requestAnimationFrame(() => els.backdrop.classList.add('is-open'));
  } else {
    els.backdrop.classList.remove('is-open');
    setTimeout(() => {
      if (!state.openSheetId && els.bookmarkModal.hidden) {
        els.backdrop.hidden = true;
      }
    }, 220);
  }
}

function openSheet(sheetId, openerEl = null) {
  if (sheetId === 'bookmarks-sheet' && !state.activeBook) {
    openSheet('library-sheet', els.openLibraryBtn);
    return;
  }

  closeBottomDock({ immediate: true });
  closeAllSheets({ restoreFocus: false });

  state.openSheetId = sheetId;
  state.lastSheetOpener = openerEl;

  if (sheetId === 'library-sheet') {
    state.confirmDeleteBookId = null;
    renderBooksList();
    els.openLibraryBtn.setAttribute('aria-expanded', 'true');
  } else if (sheetId === 'bookmarks-sheet') {
    updateBookmarksUI();
    els.openBookmarksBtn.setAttribute('aria-expanded', 'true');
  }

  const sheet = document.getElementById(sheetId);
  sheet.hidden = false;
  sheet.setAttribute('aria-hidden', 'false');
  syncBackdrop();

  requestAnimationFrame(() => {
    sheet.classList.add('is-open');
  });
}

function closeAllSheets({ restoreFocus = true } = {}) {
  clearTimeout(state.confirmDeleteTimer);
  state.confirmDeleteBookId = null;

  for (const sheet of [els.librarySheet, els.bookmarksSheet]) {
    if (!sheet.hidden) {
      sheet.classList.remove('is-open');
      sheet.setAttribute('aria-hidden', 'true');
      setTimeout(() => {
        if (!sheet.classList.contains('is-open')) {
          sheet.hidden = true;
        }
      }, 280);
    }
  }

  els.openLibraryBtn.setAttribute('aria-expanded', 'false');
  els.openBookmarksBtn.setAttribute('aria-expanded', 'false');

  const opener = state.lastSheetOpener;
  state.openSheetId = null;
  state.lastSheetOpener = null;
  syncBackdrop();

  if (restoreFocus && opener && typeof opener.focus === 'function') {
    opener.focus();
  }
}

function openBookmarkModal(mode, existingBookmark = null, openerEl = null) {
  if (!state.activeBook) return;

  state.modalMode = mode;
  state.lastModalOpener = openerEl;

  if (mode === 'create') {
    state.modalCapturedTime = getEffectiveCurrentTime();
    state.modalBookmarkId = null;
    els.bookmarkModalTitle.textContent = 'Нова отметка';
    els.modalTimestamp.textContent = formatClock(state.modalCapturedTime);
    els.bookmarkNameInput.value = '';
    els.bookmarkNameInput.placeholder = `Отметка ${state.bookmarks.length + 1}`;
  } else {
    state.modalBookmarkId = existingBookmark.id;
    state.modalCapturedTime = existingBookmark.timestamp || 0;
    els.bookmarkModalTitle.textContent = 'Преименувай отметка';
    els.modalTimestamp.textContent = formatClock(state.modalCapturedTime);
    els.bookmarkNameInput.value = existingBookmark.name || '';
    els.bookmarkNameInput.placeholder = 'Име на отметката';
  }

  els.bookmarkModal.hidden = false;
  els.bookmarkModal.setAttribute('aria-hidden', 'false');
  syncBackdrop();

  requestAnimationFrame(() => {
    els.bookmarkNameInput.focus();
    els.bookmarkNameInput.select();
  });
}

function closeBookmarkModal() {
  if (els.bookmarkModal.hidden) return;
  els.bookmarkModal.hidden = true;
  els.bookmarkModal.setAttribute('aria-hidden', 'true');
  const opener = state.lastModalOpener;
  state.modalMode = null;
  state.modalBookmarkId = null;
  state.lastModalOpener = null;
  syncBackdrop();

  if (opener && typeof opener.focus === 'function') {
    opener.focus();
  }
}

/* ---------- Book & Bookmark Actions ---------- */

const AUDIO_EXT_REGEX = /\.(mp3|m4a|m4b|aac|ogg|wav|flac|opus|mpga|mp4)$/i;

function isAudioCandidate(file) {
  const name = String(file?.name || '').toLowerCase();
  const type = String(file?.type || '').toLowerCase();
  if (type.startsWith('image/') || type.startsWith('text/') || type === 'application/pdf') {
    return false;
  }
  if (type.startsWith('video/') && !AUDIO_EXT_REGEX.test(name)) {
    return false;
  }
  return (
    type.startsWith('audio/') ||
    type === '' ||
    type === 'application/octet-stream' ||
    AUDIO_EXT_REGEX.test(name)
  );
}

function setImportProgress(text) {
  const visible = Boolean(text);
  els.importStatus.hidden = !visible;
  els.importStatus.textContent = text || '';
  els.globalImportBanner.hidden = !visible;
  els.globalImportBanner.textContent = text || '';
}

function replaceFileInputNode(oldInput) {
  const parent = oldInput?.parentNode;
  if (!parent) return;
  const fresh = document.createElement('input');
  fresh.type = 'file';
  fresh.className = 'file-input-overlay';
  fresh.multiple = true;
  const ariaLabel = oldInput.getAttribute('aria-label');
  if (ariaLabel) fresh.setAttribute('aria-label', ariaLabel);
  if (!/Android/i.test(navigator.userAgent)) {
    const accept = oldInput.getAttribute('accept');
    if (accept) fresh.setAttribute('accept', accept);
  }
  parent.replaceChild(fresh, oldInput);
  setupFileInput(fresh);
}

function setupFileInput(input) {
  if (!input) return;

  // On Android / Samsung One UI, removing `accept` forces the full My Files picker
  // instead of the restricted Sound Picker that grays out MP3 files or returns 0-byte URIs.
  if (/Android/i.test(navigator.userAgent)) {
    input.removeAttribute('accept');
  }

  input.addEventListener('change', () => {
    const picked = Array.from(input.files || []);
    if (!picked.length) {
      replaceFileInputNode(input);
      return;
    }

    // Keep `input` attached in DOM while reading its files so Android's File bridge
    // is never severed mid-read; replace it with a pristine input AFTER saving completes.
    handleFilesSelected(picked).finally(() => {
      replaceFileInputNode(input);
    });
  });
}

async function handleFilesSelected(fileList) {
  if (state.isImporting) {
    showToast('Изчакай да завърши текущото запазване…');
    return;
  }

  const rawFiles = Array.from(fileList || []);
  const files = rawFiles.filter(isAudioCandidate);

  if (!files.length) {
    showToast('Моля, избери MP3 аудио файл.');
    return;
  }

  const nonEmptyFiles = files.filter((f) => (Number(f.size) || 0) > 0);
  if (!nonEmptyFiles.length) {
    showToast('Файлът е празен (0 B). Опитай да го избереш през „Моите файлове“.');
    return;
  }

  // Ask browser for persistent storage silently
  if (navigator.storage?.persist) {
    navigator.storage.persist().catch(() => {});
  }

  let firstImported = null;
  let importedCount = 0;
  state.isImporting = true;

  try {
    for (let i = 0; i < nonEmptyFiles.length; i++) {
      const file = nonEmptyFiles[i];
      const sizeText = formatFileSize(file.size);
      const prefix = nonEmptyFiles.length > 1
        ? `Запазване ${i + 1}/${nonEmptyFiles.length}: ${file.name}`
        : `Запазване: ${file.name}`;
      setImportProgress(`${prefix} (${sizeText})…`);

      const record = await addBook({
        id: generateId('book'),
        title: cleanTitleFromFilename(file.name),
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || 'audio/mpeg',
        duration: 0,
        blob: file,
        onProgress: (written, total) => {
          const pct = total > 0 ? Math.min(100, Math.round((written / total) * 100)) : 0;
          setImportProgress(
            `${prefix} — ${pct}% (${formatFileSize(written)} / ${formatFileSize(total)})`
          );
        }
      });

      if (!firstImported) firstImported = record;
      importedCount++;
    }

    state.books = await getAllBooks();
    updateHeaderBadges();
    renderBooksList();
    closeAllSheets({ restoreFocus: false });

    if (firstImported) {
      await loadBook(firstImported, { autoPlay: false });
      showToast(importedCount === 1
        ? `Добавена: „${firstImported.title}“`
        : `Добавени ${importedCount} книги`);
    }
  } catch (err) {
    console.error('Import error:', err);
    const reason = err?.name || 'грешка';
    showToast(`Неуспешно запазване (${reason}). Провери свободното място.`);
  } finally {
    state.isImporting = false;
    setImportProgress('');
  }
}

async function handleDeleteBook(bookId) {
  clearTimeout(state.confirmDeleteTimer);
  state.confirmDeleteBookId = null;

  const wasActive = state.activeBook?.id === bookId;
  try {
    await deleteBook(bookId);
    state.books = state.books.filter((b) => b.id !== bookId);

    if (wasActive) {
      closeBottomDock({ immediate: true });
      els.audio.pause();
      els.audio.removeAttribute('src');
      els.audio.load();
      revokeCurrentAudioUrl();
      state.activeBook = null;
      state.bookmarks = [];
      state.isRestoring = false;
      state.pendingSeekTime = null;
      updateMediaSessionPlaybackState();
    }

    removeBookFromLocalState(bookId);

    if (wasActive && state.books.length > 0) {
      await loadBook(state.books[0], { autoPlay: false });
    } else {
      updateViewVisibility();
      updateHeaderBadges();
    }

    renderBooksList();
    showToast('Книгата е изтрита.');
  } catch (err) {
    console.error(err);
    showToast('Грешка при изтриване на книгата.');
  }
}

async function handleBookmarkFormSubmit(event) {
  event.preventDefault();
  if (!state.activeBook) return;

  const rawName = els.bookmarkNameInput.value.trim();

  try {
    if (state.modalMode === 'create') {
      const name = rawName || `Отметка ${state.bookmarks.length + 1}`;
      await addBookmark({
        id: generateId('bm'),
        bookId: state.activeBook.id,
        name,
        timestamp: state.modalCapturedTime,
        createdAt: Date.now()
      });
      state.bookmarks = await getBookmarksByBook(state.activeBook.id);
      updateBookmarksUI();
      closeBookmarkModal();
      showToast(`Запазена: „${name}“`);
    } else if (state.modalMode === 'rename' && state.modalBookmarkId) {
      const name = rawName || 'Отметка';
      await updateBookmarkName(state.modalBookmarkId, name);
      state.bookmarks = await getBookmarksByBook(state.activeBook.id);
      updateBookmarksUI();
      closeBookmarkModal();
      showToast('Името е обновено.');
    }
  } catch (err) {
    console.error(err);
    showToast('Грешка при запазване на отметката.');
  }
}

async function handleDeleteBookmark(bookmarkId) {
  if (!state.activeBook) return;
  try {
    await deleteBookmark(bookmarkId);
    state.bookmarks = await getBookmarksByBook(state.activeBook.id);
    updateBookmarksUI();
    showToast('Отметката е изтрита.');
  } catch (err) {
    console.error(err);
    showToast('Грешка при изтриване на отметката.');
  }
}

/* ---------- Events ---------- */

function bindEvents() {
  // Direct full-cover <input type="file"> overlays inside each upload button
  document.querySelectorAll('.file-input-overlay').forEach(setupFileInput);

  // Header navigation
  els.openLibraryBtn.addEventListener('click', () => openSheet('library-sheet', els.openLibraryBtn));
  els.openBookmarksBtn.addEventListener('click', () => openSheet('bookmarks-sheet', els.openBookmarksBtn));

  // Close sheet buttons
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => closeAllSheets());
  });

  // Backdrop click
  els.backdrop.addEventListener('click', () => {
    if (!els.bookmarkModal.hidden) {
      closeBookmarkModal();
    } else {
      closeAllSheets();
    }
  });

  // Full-stage Play/Pause tap target
  els.playStage.addEventListener('click', togglePlayPause);

  // Collapsible bottom dock arrow controls
  els.dockToggleBtn.addEventListener('click', openBottomDock);
  els.dockCloseBtn.addEventListener('click', () => closeBottomDock());

  // Scrubber seeking
  els.scrubber.addEventListener('input', () => {
    if (!state.activeBook) return;
    const duration = getEffectiveDuration();
    if (duration <= 0) return;
    state.isScrubbing = true;
    const previewTime = (Number(els.scrubber.value) / 100) * duration;
    updatePlaybackUI(previewTime);
  });

  els.scrubber.addEventListener('change', () => {
    if (!state.activeBook) return;
    const duration = getEffectiveDuration();
    if (duration <= 0) {
      state.isScrubbing = false;
      return;
    }
    const target = (Number(els.scrubber.value) / 100) * duration;
    state.isScrubbing = false;
    seekTo(target);
  });

  // Bookmarks
  els.addBookmarkBtn.addEventListener('click', () => openBookmarkModal('create', null, els.addBookmarkBtn));
  els.sheetAddBookmarkBtn.addEventListener('click', () => openBookmarkModal('create', null, els.sheetAddBookmarkBtn));
  els.lastBookmarkPill.addEventListener('click', () => openSheet('bookmarks-sheet', els.lastBookmarkPill));

  els.bookmarkForm.addEventListener('submit', handleBookmarkFormSubmit);
  els.bookmarkCancelBtn.addEventListener('click', closeBookmarkModal);

  // Audio events
  els.audio.addEventListener('loadedmetadata', () => {
    if (state.isRestoring || state.pendingSeekTime !== null) {
      applyPendingRestoreSeek();
    } else {
      updatePlaybackUI();
      updateMediaSessionPositionState();
    }
  });

  els.audio.addEventListener('timeupdate', () => {
    if (state.isRestoring || state.isScrubbing) return;
    persistCurrentProgress({ forceIdb: false });
    updatePlaybackUI();
    updateMediaSessionPositionState();
  });

  els.audio.addEventListener('play', () => {
    updatePlaybackUI();
    updateMediaSessionPlaybackState();
    updateMediaSessionPositionState();
  });

  els.audio.addEventListener('pause', () => {
    if (!state.isRestoring) {
      persistCurrentProgress({ forceIdb: true });
    }
    updatePlaybackUI();
    updateMediaSessionPlaybackState();
    updateMediaSessionPositionState();
  });

  els.audio.addEventListener('seeked', () => {
    if (!state.isRestoring) {
      persistCurrentProgress({ forceIdb: true });
    }
    updatePlaybackUI();
    updateMediaSessionPositionState();
  });

  els.audio.addEventListener('ended', () => {
    const duration = getEffectiveDuration();
    persistCurrentProgress({ forceIdb: true, overrideTime: duration });
    updatePlaybackUI();
    updateMediaSessionPlaybackState();
    updateMediaSessionPositionState();
  });

  els.audio.addEventListener('error', () => {
    if (!state.activeBook) return;
    state.isRestoring = false;
    state.pendingSeekTime = null;
    updatePlaybackUI();
    showToast('Аудио файлът не може да бъде прочетен. Опитай да го добавиш отново.');
  });

  // Background / lifecycle persistence (NEVER pause audio here!)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      persistCurrentProgress({ forceIdb: true });
    } else {
      updatePlaybackUI();
      updateMediaSessionPlaybackState();
      updateMediaSessionPositionState();
    }
  });

  window.addEventListener('pagehide', () => persistCurrentProgress({ forceIdb: true }));
  window.addEventListener('beforeunload', () => persistCurrentProgress({ forceIdb: true }));
  document.addEventListener('freeze', () => persistCurrentProgress({ forceIdb: true }));

  // Prevent pinch-zoom and trackpad zoom while allowing single-finger taps and vertical sheet scrolling
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  document.addEventListener('wheel', (e) => {
    if (e.ctrlKey) e.preventDefault();
  }, { passive: false });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!els.bookmarkModal.hidden) {
        closeBookmarkModal();
      } else if (state.openSheetId) {
        closeAllSheets();
      } else if (state.dockOpen) {
        closeBottomDock();
      }
      return;
    }

    if (e.code === 'Space') {
      const tag = document.activeElement?.tagName;
      const inOverlay = !els.bookmarkModal.hidden || Boolean(state.openSheetId);
      if (!inOverlay && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'BUTTON' && state.activeBook) {
        e.preventDefault();
        togglePlayPause();
      }
    }
  });

  // PWA Install Prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    els.installBanner.hidden = false;
  });

  els.installBtn.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    try {
      await state.deferredInstallPrompt.userChoice;
    } catch {
      // Ignore
    }
    state.deferredInstallPrompt = null;
    els.installBanner.hidden = true;
  });

  els.dismissInstallBtn.addEventListener('click', () => {
    els.installBanner.hidden = true;
  });

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    els.installBanner.hidden = true;
    showToast('Том е инсталирано на устройството.');
  });
}

/* ---------- Service Worker & Init ---------- */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {});
  });
}

async function init() {
  els.dialProgress.style.strokeDasharray = DIAL_CIRCUMFERENCE.toFixed(2);
  els.dialProgress.style.strokeDashoffset = DIAL_CIRCUMFERENCE.toFixed(2);

  bindEvents();
  setupMediaSessionHandlers();
  registerServiceWorker();

  try {
    await openDB();
    const savedActiveBookId = await reconcileStoredPositions();
    updateHeaderBadges();

    if (state.books.length > 0) {
      const targetBook =
        state.books.find((b) => b.id === savedActiveBookId) || state.books[0];
      try {
        await loadBook(targetBook, { autoPlay: false });
      } catch (loadErr) {
        console.error('Load book error:', loadErr);
        state.isRestoring = false;
        state.pendingSeekTime = null;
        updateViewVisibility();
        showToast('Проблем при зареждане на книгата. Отвори библиотеката.');
      }
    } else {
      updateViewVisibility();
    }
  } catch (err) {
    console.error('Init error:', err);
    updateViewVisibility();
    const reason = err?.name ? ` (${err.name})` : '';
    showToast(`Възникна проблем при зареждане на библиотеката${reason}.`);
  }
}

init();
