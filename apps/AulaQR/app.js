/**
 * AulaQR v1.0.0 — Offline-First PWA for Teachers
 * Handles rear-camera QR scanning (jsQR), strict active-group validation,
 * hybrid student identification (number + optional names), local attendance tracking,
 * Excel (.xlsx) daily & date-range export (SheetJS), QR generation, PDF export (jsPDF),
 * and local storage status.
 */

(() => {
  'use strict';

  const APP_VERSION = '1.1.0';
  const STORAGE_KEY_GROUPS = 'pase_lista_groups_v1';
  const STORAGE_KEY_ATTENDANCE = 'pase_lista_attendance_v1';
  const STORAGE_KEY_THEME = 'pase_lista_theme_v1';
  const STORAGE_KEY_INSTALL_DISMISSED = 'aulaqr_install_dismissed_v1';
  const SCAN_COOLDOWN_MS = 1800;
  const SCAN_INTERVAL_MS = 110;
  const MAX_RANGE_DAYS = 62;

  /** @typedef {{ id: string, name: string, start: number, end: number, names?: Record<string, string>, createdAt: string }} Group */
  /** @typedef {{ present: boolean, time: string }} AttendanceEntry */

  /* -------------------------------------------------------------------------- */
  /* Pure Helper Functions (Testable in Node & Browser)                         */
  /* -------------------------------------------------------------------------- */

  /**
   * Parses scanned QR text. Supports `PASE|<group>|<number>` and `<group>|<number>`.
   * @param {string} raw
   * @returns {{ groupName: string, num: number } | null}
   */
  function parseQrPayload(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    const parts = trimmed.split('|');

    if (parts.length === 3 && parts[0] === 'PASE') {
      const num = Number.parseInt(parts[2], 10);
      if (parts[1] && Number.isInteger(num) && num > 0 && String(num) === parts[2].trim()) {
        return { groupName: parts[1].trim(), num };
      }
    }

    if (parts.length === 2) {
      const num = Number.parseInt(parts[1], 10);
      if (parts[0] && Number.isInteger(num) && num > 0 && String(num) === parts[1].trim()) {
        return { groupName: parts[0].trim(), num };
      }
    }

    return null;
  }

  /**
   * Validates that a parsed QR belongs strictly to the active group and its range.
   * @param {{ groupName: string, num: number }} parsed
   * @param {Group | null} activeGroup
   * @returns {{ ok: true } | { ok: false, reason: 'no-group' | 'wrong-group' | 'out-of-range', message: string }}
   */
  function validateScanForActiveGroup(parsed, activeGroup) {
    if (!activeGroup) {
      return {
        ok: false,
        reason: 'no-group',
        message: 'Crea o selecciona un grupo antes de escanear códigos QR.'
      };
    }

    if (parsed.groupName.toLowerCase() !== activeGroup.name.toLowerCase()) {
      return {
        ok: false,
        reason: 'wrong-group',
        message: `QR de "${parsed.groupName}" rechazado. El grupo activo es "${activeGroup.name}".`
      };
    }

    if (parsed.num < activeGroup.start || parsed.num > activeGroup.end) {
      return {
        ok: false,
        reason: 'out-of-range',
        message: `Número #${parsed.num} fuera del rango del grupo (${activeGroup.start}–${activeGroup.end}).`
      };
    }

    return { ok: true };
  }

  /**
   * Parses newline-separated optional student names mapped to list numbers [start..end].
   * @param {string} text
   * @param {number} start
   * @param {number} end
   * @returns {Record<string, string>}
   */
  function parseNamesTextarea(text, start, end) {
    const map = {};
    if (!text) return map;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const num = start + i;
      if (num > end) break;
      const clean = lines[i].trim();
      if (clean) {
        map[String(num)] = clean.slice(0, 60);
      }
    }
    return map;
  }

  /**
   * Returns display label for a student (optional name if present, else `Group-Num`).
   * @param {Group} group
   * @param {number} num
   * @returns {string}
   */
  function getStudentLabel(group, num) {
    const customName = group.names && group.names[String(num)];
    return customName || `${group.name}-${num}`;
  }

  /**
   * Generates an inclusive array of YYYY-MM-DD strings between startISO and endISO.
   * @param {string} startISO
   * @param {string} endISO
   * @returns {string[]}
   */
  function getDateRangeList(startISO, endISO) {
    const dates = [];
    const current = new Date(`${startISO}T00:00:00`);
    const end = new Date(`${endISO}T00:00:00`);
    if (Number.isNaN(current.getTime()) || Number.isNaN(end.getTime()) || current > end) {
      return dates;
    }

    while (current <= end && dates.length <= MAX_RANGE_DAYS) {
      const y = current.getFullYear();
      const m = String(current.getMonth() + 1).padStart(2, '0');
      const d = String(current.getDate()).padStart(2, '0');
      dates.push(`${y}-${m}-${d}`);
      current.setDate(current.getDate() + 1);
    }
    return dates;
  }

  /**
   * Detects whether an install prompt/guide should be shown ('ios' | 'android' | null).
   * @param {string} userAgent
   * @param {number} maxTouchPoints
   * @param {boolean} isStandalone
   * @returns {'ios' | 'android' | null}
   */
  function detectInstallPlatform(userAgent, maxTouchPoints, isStandalone) {
    if (isStandalone) return null;
    const ua = userAgent || '';
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
    if (isIOS) return 'ios';
    if (/Android/i.test(ua)) return 'android';
    return null;
  }

  /**
   * Increments a group's range by +1 for a newly enrolled student and sets optional name.
   * @param {Group} group
   * @param {string} [optionalName]
   * @returns {{ newNum: number, group: Group }}
   */
  function addStudentToGroupObj(group, optionalName = '') {
    const newNum = group.end + 1;
    group.end = newNum;
    if (!group.names || typeof group.names !== 'object') {
      group.names = {};
    }
    const clean = typeof optionalName === 'string' ? optionalName.trim().slice(0, 60) : '';
    if (clean) {
      group.names[String(newNum)] = clean;
    }
    return { newNum, group };
  }

  /**
   * Neutralizes spreadsheet formula injection (CSV/Excel Injection) on untrusted strings.
   * @param {string} value
   * @returns {string}
   */
  function sanitizeExcelText(value) {
    const str = String(value ?? '');
    return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  }

  // Export pure helpers when loaded in Node.js for unit tests
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      APP_VERSION,
      parseQrPayload,
      validateScanForActiveGroup,
      parseNamesTextarea,
      getStudentLabel,
      getDateRangeList,
      detectInstallPlatform,
      addStudentToGroupObj,
      sanitizeExcelText
    };
  }

  // Stop here if running outside the browser DOM (e.g. Node unit tests)
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  /* -------------------------------------------------------------------------- */
  /* Browser State & DOM References                                             */
  /* -------------------------------------------------------------------------- */

  const state = {
    /** @type {Group[]} */
    groups: [],
    /** @type {Record<string, Record<string, Record<string, AttendanceEntry>>>} */
    attendance: {},
    activeGroupId: '',
    activeDate: getTodayISO(),
    filter: 'all',
    searchQuery: '',
    cameraActive: false,
    /** @type {MediaStream | null} */
    mediaStream: null,
    rafId: 0,
    lastScanTime: 0,
    lastScannedPayload: '',
    lastScannedAt: 0,
    /** @type {AudioContext | null} */
    audioCtx: null,
    /** @type {{ groupName: string, start: number, end: number, items: Array<{ num: number, label: string, customName: string, payload: string, dataUrl: string }> } | null} */
    generatedBatch: null,
    editingGroupId: ''
  };

  const dom = {
    switchDarkMode: document.getElementById('switch-dark-mode'),
    metaThemeColor: document.getElementById('meta-theme-color'),
    navTabs: document.querySelectorAll('.nav-tab'),
    viewSections: document.querySelectorAll('.view-section'),

    // Scanner & Attendance
    scanGroupSelect: document.getElementById('scan-group-select'),
    scanDateInput: document.getElementById('scan-date-input'),
    reportsGroupSelect: document.getElementById('reports-group-select'),
    reportsDateInput: document.getElementById('reports-date-input'),
    reportsSearchInput: document.getElementById('reports-search-input'),
    noGroupsHint: document.getElementById('no-groups-hint'),
    scannerVideo: document.getElementById('scanner-video'),
    scannerViewport: document.getElementById('scanner-viewport'),
    scannerCanvas: document.getElementById('scanner-canvas'),
    scannerPlaceholder: document.getElementById('scanner-placeholder'),
    btnToggleCamera: document.getElementById('btn-toggle-camera'),
    scanFeedback: document.getElementById('scan-feedback'),

    kpiTotal: document.getElementById('kpi-total'),
    kpiPresent: document.getElementById('kpi-present'),
    kpiAbsent: document.getElementById('kpi-absent'),
    kpiRate: document.getElementById('kpi-rate'),
    kpiProgressBar: document.getElementById('kpi-progress-bar'),
    reportsContext: document.getElementById('reports-context'),
    reportsFeedback: document.getElementById('reports-feedback'),
    filterPills: document.querySelectorAll('.pill-btn'),
    btnExportExcel: document.getElementById('btn-export-excel'),
    exportRangeStart: document.getElementById('export-range-start'),
    exportRangeEnd: document.getElementById('export-range-end'),
    btnExportRangeExcel: document.getElementById('btn-export-range-excel'),
    attendanceTbody: document.getElementById('attendance-tbody'),

    // Generator & PDF
    qrGeneratorForm: document.getElementById('qr-generator-form'),
    genGroupName: document.getElementById('gen-group-name'),
    genRangeStart: document.getElementById('gen-range-start'),
    genRangeEnd: document.getElementById('gen-range-end'),
    genGroupNames: document.getElementById('gen-group-names'),
    btnDownloadPdf: document.getElementById('btn-download-pdf'),
    genFeedback: document.getElementById('gen-feedback'),
    savedGroupsList: document.getElementById('saved-groups-list'),
    qrPreviewCard: document.getElementById('qr-preview-card'),
    previewTitle: document.getElementById('preview-title'),
    previewCount: document.getElementById('preview-count'),
    qrPreviewGrid: document.getElementById('qr-preview-grid'),

    // Settings
    statGroupsCount: document.getElementById('stat-groups-count'),
    statRecordsCount: document.getElementById('stat-records-count'),
    statStorageSize: document.getElementById('stat-storage-size'),

    // Names Modal
    namesModal: document.getElementById('names-modal'),
    namesModalTitle: document.getElementById('names-modal-title'),
    modalNamesLabel: document.getElementById('modal-names-label'),
    modalNamesTextarea: document.getElementById('modal-names-textarea'),
    btnCloseNamesModal: document.getElementById('btn-close-names-modal'),
    btnSaveNamesModal: document.getElementById('btn-save-names-modal'),

    // Install Popup
    installModal: document.getElementById('install-modal'),
    installAndroidBody: document.getElementById('install-android-body'),
    installIosBody: document.getElementById('install-ios-body'),
    btnInstallAndroid: document.getElementById('btn-install-android'),
    btnDismissInstall: document.getElementById('btn-dismiss-install'),

    // Add Student Modal
    addStudentModal: document.getElementById('add-student-modal'),
    addStudentSubtitle: document.getElementById('add-student-subtitle'),
    addStudentName: document.getElementById('add-student-name'),
    btnCloseAddStudent: document.getElementById('btn-close-add-student'),
    btnAddStudentPdf: document.getElementById('btn-add-student-pdf'),
    btnAddStudentOnly: document.getElementById('btn-add-student-only')
  };

  /* -------------------------------------------------------------------------- */
  /* Initialization, Theme & Persistence                                        */
  /* -------------------------------------------------------------------------- */

  function getTodayISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function getMonthStartISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    return `${y}-${m}-01`;
  }

  function getNowTime() {
    return new Date().toLocaleTimeString('es-MX', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
  }

  function sanitizeFilename(value) {
    return value.trim().replace(/[^a-zA-Z0-9_-]+/g, '_') || 'Grupo';
  }

  const IDB_NAME = 'aulaqr_db';
  const IDB_VERSION = 1;
  const IDB_STORE = 'kv';
  /** @type {IDBDatabase | null} */
  let dbInstance = null;

  /**
   * Opens (or reuses) the IndexedDB database `aulaqr_db`.
   * @returns {Promise<IDBDatabase>}
   */
  function openAppDb() {
    if (dbInstance) return Promise.resolve(dbInstance);
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB not supported'));
        return;
      }
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => {
        dbInstance = req.result;
        resolve(dbInstance);
      };
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
  }

  function idbGet(db, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbSet(db, key, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function loadFromLocalStorageFallback() {
    try {
      const rawGroups = localStorage.getItem(STORAGE_KEY_GROUPS);
      const rawAttendance = localStorage.getItem(STORAGE_KEY_ATTENDANCE);
      state.groups = rawGroups ? JSON.parse(rawGroups) : [];
      state.attendance = rawAttendance ? JSON.parse(rawAttendance) : {};
    } catch {
      state.groups = [];
      state.attendance = {};
    }
  }

  async function loadState() {
    try {
      const db = await openAppDb();
      const [idbGroups, idbAttendance] = await Promise.all([
        idbGet(db, 'groups'),
        idbGet(db, 'attendance')
      ]);

      if (idbGroups !== undefined || idbAttendance !== undefined) {
        state.groups = Array.isArray(idbGroups) ? idbGroups : [];
        state.attendance = idbAttendance && typeof idbAttendance === 'object' ? idbAttendance : {};
      } else {
        // Seamless one-time migration from localStorage if present
        loadFromLocalStorageFallback();
        if (state.groups.length > 0 || Object.keys(state.attendance).length > 0) {
          await Promise.all([
            idbSet(db, 'groups', state.groups),
            idbSet(db, 'attendance', state.attendance)
          ]);
        }
      }
    } catch {
      loadFromLocalStorageFallback();
    }

    if (state.groups.length > 0) {
      state.activeGroupId = state.groups[0].id;
    }
  }

  function persistToIdb(key, value, lsFallbackKey) {
    openAppDb()
      .then((db) => idbSet(db, key, value))
      .catch(() => {
        try {
          localStorage.setItem(lsFallbackKey, JSON.stringify(value));
        } catch {
          // Ignore storage quota errors
        }
      });
  }

  function saveGroups() {
    persistToIdb('groups', state.groups, STORAGE_KEY_GROUPS);
    renderSettingsInfo();
  }

  function saveAttendance() {
    persistToIdb('attendance', state.attendance, STORAGE_KEY_ATTENDANCE);
    renderSettingsInfo();
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const register = () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => {
        console.warn('No se pudo registrar el Service Worker:', err);
      });
    };
    if (document.readyState === 'complete') {
      register();
    } else {
      window.addEventListener('load', register, { once: true });
    }
  }

  function applyTheme(theme) {
    const isDark = theme === 'dark';
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    if (dom.switchDarkMode) {
      dom.switchDarkMode.checked = isDark;
    }
    if (dom.metaThemeColor) {
      dom.metaThemeColor.setAttribute('content', isDark ? '#12161f' : '#f4f6fb');
    }
    try {
      localStorage.setItem(STORAGE_KEY_THEME, isDark ? 'dark' : 'light');
    } catch {
      // Ignore storage errors
    }
  }

  function loadTheme() {
    let saved = 'light';
    try {
      const stored = localStorage.getItem(STORAGE_KEY_THEME);
      if (stored === 'dark' || stored === 'light') saved = stored;
    } catch {
      saved = 'light';
    }
    applyTheme(saved);
  }

  /* -------------------------------------------------------------------------- */
  /* Navigation & Settings Info                                                 */
  /* -------------------------------------------------------------------------- */

  function switchView(targetId) {
    if (targetId !== 'view-scan' && state.cameraActive) {
      stopCamera();
    }

    dom.viewSections.forEach((section) => {
      section.classList.toggle('active', section.id === targetId);
    });

    dom.navTabs.forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.target === targetId);
    });

    if (targetId === 'view-settings') {
      renderSettingsInfo();
    }
  }

  function renderSettingsInfo() {
    if (!dom.statGroupsCount) return;

    let totalRecords = 0;
    Object.values(state.attendance).forEach((datesMap) => {
      Object.values(datesMap).forEach((studentsMap) => {
        Object.values(studentsMap).forEach((entry) => {
          if (entry && entry.present) totalRecords += 1;
        });
      });
    });

    let totalBytes = 0;
    try {
      const gStr = JSON.stringify(state.groups);
      const aStr = JSON.stringify(state.attendance);
      totalBytes = new Blob([gStr, aStr]).size;
    } catch {
      totalBytes = 0;
    }

    const kb = (totalBytes / 1024).toFixed(1);
    dom.statGroupsCount.textContent = String(state.groups.length);
    dom.statRecordsCount.textContent = String(totalRecords);
    dom.statStorageSize.textContent = `${kb} KB`;
  }

  /* -------------------------------------------------------------------------- */
  /* Audio & Visual Feedback                                                    */
  /* -------------------------------------------------------------------------- */

  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) {
        state.audioCtx = new AudioCtx();
      }
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume();
      }
    } catch {
      // Ignore audio restrictions
    }
  }

  function playBeep(type) {
    try {
      if (!state.audioCtx) return;
      const osc = state.audioCtx.createOscillator();
      const gain = state.audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = type === 'success' ? 880 : 340;
      gain.gain.setValueAtTime(0.12, state.audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, state.audioCtx.currentTime + 0.14);
      osc.connect(gain);
      gain.connect(state.audioCtx.destination);
      osc.start();
      osc.stop(state.audioCtx.currentTime + 0.15);
    } catch {
      // Ignore audio errors
    }
  }

  function showFeedback(el, message, variant) {
    el.textContent = message;
    el.className = `scan-feedback is-${variant}`;
    el.classList.remove('hidden');
  }

  /* -------------------------------------------------------------------------- */
  /* Rear-Camera QR Scanner (jsQR)                                              */
  /* -------------------------------------------------------------------------- */

  async function startRearCamera() {
    unlockAudio();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showFeedback(
        dom.scanFeedback,
        'Tu navegador no permite acceso a la cámara. Usa HTTPS o abre la app instalada.',
        'error'
      );
      return;
    }

    if (typeof window.jsQR !== 'function') {
      showFeedback(dom.scanFeedback, 'Escaneo QR aún no cargó.', 'error');
      return;
    }

    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { exact: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          },
          audio: false
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          },
          audio: false
        });
      }

      state.mediaStream = stream;
      dom.scannerVideo.srcObject = stream;
      dom.scannerVideo.setAttribute('playsinline', 'true');
      dom.scannerVideo.muted = true;
      await dom.scannerVideo.play();

      state.cameraActive = true;
      dom.scannerViewport.classList.add('is-scanning');
      dom.scannerPlaceholder.classList.add('hidden');
      dom.btnToggleCamera.textContent = 'Detener cámara';
      dom.btnToggleCamera.classList.remove('btn-primary');
      dom.btnToggleCamera.classList.add('btn-danger');
      showFeedback(dom.scanFeedback, 'Cámara trasera activa. Apunta al código QR.', 'warn');

      state.lastScanTime = 0;
      state.rafId = requestAnimationFrame(scanFrameLoop);
    } catch (err) {
      const msg =
        err && err.name === 'NotAllowedError'
          ? 'Permiso de cámara denegado. Habilítalo en los ajustes del navegador.'
          : 'No se pudo iniciar la cámara trasera en este dispositivo.';
      showFeedback(dom.scanFeedback, msg, 'error');
      stopCamera();
    }
  }

  function stopCamera() {
    state.cameraActive = false;
    dom.scannerViewport.classList.remove('is-scanning');
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    if (state.mediaStream) {
      state.mediaStream.getTracks().forEach((track) => track.stop());
      state.mediaStream = null;
    }
    dom.scannerVideo.srcObject = null;
    dom.scannerPlaceholder.classList.remove('hidden');
    dom.btnToggleCamera.textContent = 'Iniciar cámara trasera';
    dom.btnToggleCamera.classList.remove('btn-danger');
    dom.btnToggleCamera.classList.add('btn-primary');
  }

  function scanFrameLoop(timestamp) {
    if (!state.cameraActive) return;

    if (
      timestamp - state.lastScanTime >= SCAN_INTERVAL_MS &&
      dom.scannerVideo.readyState === dom.scannerVideo.HAVE_ENOUGH_DATA
    ) {
      state.lastScanTime = timestamp;
      const width = dom.scannerVideo.videoWidth;
      const height = dom.scannerVideo.videoHeight;

      if (width > 0 && height > 0) {
        dom.scannerCanvas.width = width;
        dom.scannerCanvas.height = height;
        const ctx = dom.scannerCanvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(dom.scannerVideo, 0, 0, width, height);
          const imageData = ctx.getImageData(0, 0, width, height);
          const code = window.jsQR(imageData.data, width, height, {
            inversionAttempts: 'dontInvert'
          });
          if (code && code.data) {
            handleScannedPayload(code.data);
          }
        }
      }
    }

    state.rafId = requestAnimationFrame(scanFrameLoop);
  }

  function handleScannedPayload(payload) {
    const now = Date.now();
    if (payload === state.lastScannedPayload && now - state.lastScannedAt < SCAN_COOLDOWN_MS) {
      return;
    }

    state.lastScannedPayload = payload;
    state.lastScannedAt = now;

    const parsed = parseQrPayload(payload);
    if (!parsed) {
      playBeep('warn');
      showFeedback(dom.scanFeedback, `QR no reconocido: "${payload.slice(0, 32)}"`, 'error');
      return;
    }

    const activeGroup = getActiveGroup();
    const validation = validateScanForActiveGroup(parsed, activeGroup);
    if (!validation.ok) {
      playBeep('warn');
      showFeedback(dom.scanFeedback, validation.message, 'error');
      return;
    }

    const dateKey = state.activeDate;
    if (!state.attendance[activeGroup.id]) state.attendance[activeGroup.id] = {};
    if (!state.attendance[activeGroup.id][dateKey]) state.attendance[activeGroup.id][dateKey] = {};

    const numKey = String(parsed.num);
    const existing = state.attendance[activeGroup.id][dateKey][numKey];
    const studentLabel = getStudentLabel(activeGroup, parsed.num);

    if (existing && existing.present) {
      playBeep('warn');
      showFeedback(
        dom.scanFeedback,
        `#${parsed.num} (${studentLabel}) ya tenía asistencia a las ${existing.time}.`,
        'warn'
      );
    } else {
      const time = getNowTime();
      state.attendance[activeGroup.id][dateKey][numKey] = { present: true, time };
      saveAttendance();
      playBeep('success');
      if (navigator.vibrate) navigator.vibrate(70);
      showFeedback(
        dom.scanFeedback,
        `Asistencia registrada: #${parsed.num} (${studentLabel}) — ${time}`,
        'success'
      );
    }

    renderAttendanceTable();
  }

  /* -------------------------------------------------------------------------- */
  /* Groups & Attendance Table                                                  */
  /* -------------------------------------------------------------------------- */

  function upsertGroup(name, start, end, names) {
    const cleanName = name.trim();
    let group = state.groups.find((g) => g.name.toLowerCase() === cleanName.toLowerCase());
    if (group) {
      group.name = cleanName;
      group.start = start;
      group.end = end;
      if (names && Object.keys(names).length > 0) {
        group.names = names;
      }
    } else {
      group = {
        id: `grp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: cleanName,
        start,
        end,
        names: names || {},
        createdAt: new Date().toISOString()
      };
      state.groups.unshift(group);
    }
    saveGroups();
    return group;
  }

  function getActiveGroup() {
    return state.groups.find((g) => g.id === state.activeGroupId) || null;
  }

  function renderGroupSelector() {
    const selects = [dom.scanGroupSelect, dom.reportsGroupSelect].filter(Boolean);
    selects.forEach((sel) => {
      sel.innerHTML = '';
      if (state.groups.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Sin grupos';
        sel.appendChild(opt);
        return;
      }
      state.groups.forEach((group) => {
        const opt = document.createElement('option');
        opt.value = group.id;
        opt.textContent = `${group.name} (${group.start}–${group.end})`;
        if (group.id === state.activeGroupId) opt.selected = true;
        sel.appendChild(opt);
      });
    });

    if (state.groups.length === 0) {
      dom.noGroupsHint.classList.remove('hidden');
    } else {
      dom.noGroupsHint.classList.add('hidden');
    }
  }

  function getAttendanceRows() {
    const group = getActiveGroup();
    if (!group) return [];

    const dayMap = state.attendance[group.id]?.[state.activeDate] || {};
    const rows = [];

    for (let num = group.start; num <= group.end; num++) {
      const entry = dayMap[String(num)];
      rows.push({
        num,
        label: getStudentLabel(group, num),
        present: Boolean(entry && entry.present),
        time: entry && entry.present ? entry.time : '—'
      });
    }

    return rows;
  }

  function renderAttendanceTable() {
    const group = getActiveGroup();
    if (dom.reportsContext) {
      dom.reportsContext.textContent = group
        ? `Grupo: ${group.name} · Fecha: ${state.activeDate}`
        : 'Sin grupo seleccionado';
    }

    const rows = getAttendanceRows();
    const total = rows.length;
    const presentCount = rows.filter((r) => r.present).length;
    const absentCount = total - presentCount;
    const rate = total > 0 ? Math.round((presentCount / total) * 100) : 0;

    dom.kpiTotal.textContent = String(total);
    dom.kpiPresent.textContent = String(presentCount);
    dom.kpiAbsent.textContent = String(absentCount);
    dom.kpiRate.textContent = `${rate}%`;
    if (dom.kpiProgressBar) dom.kpiProgressBar.style.width = `${rate}%`;

    dom.btnExportExcel.disabled = total === 0;
    dom.btnExportRangeExcel.disabled = total === 0;

    dom.attendanceTbody.innerHTML = '';

    if (total === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'empty-cell';
      td.textContent = 'Selecciona o genera un grupo para ver la tabla de asistencias.';
      tr.appendChild(td);
      dom.attendanceTbody.appendChild(tr);
      return;
    }

    const query = state.searchQuery.trim().toLowerCase();
    const filtered = rows.filter((row) => {
      if (state.filter === 'present' && !row.present) return false;
      if (state.filter === 'absent' && row.present) return false;
      if (query) {
        const matchNum = String(row.num).includes(query);
        const matchLabel = row.label.toLowerCase().includes(query);
        if (!matchNum && !matchLabel) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'empty-cell';
      td.textContent = 'No hay alumnos que coincidan con la búsqueda o filtro.';
      tr.appendChild(td);
      dom.attendanceTbody.appendChild(tr);
      return;
    }

    const fragment = document.createDocumentFragment();
    filtered.forEach((row) => {
      const tr = document.createElement('tr');

      const tdNum = document.createElement('td');
      const numBadge = document.createElement('span');
      numBadge.className = 'row-num-badge';
      numBadge.textContent = String(row.num);
      tdNum.appendChild(numBadge);

      const tdLabel = document.createElement('td');
      const nameSpan = document.createElement('span');
      nameSpan.className = 'row-student-name';
      nameSpan.textContent = row.label;
      const mobileTimeSpan = document.createElement('span');
      mobileTimeSpan.className = 'row-time-mobile';
      mobileTimeSpan.textContent = row.present ? `Hora: ${row.time}` : 'Sin registro';
      tdLabel.append(nameSpan, mobileTimeSpan);

      const tdStatus = document.createElement('td');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `status-toggle ${row.present ? 'present' : 'absent'}`;
      btn.textContent = row.present ? 'Asistió' : 'Falta';
      btn.setAttribute('aria-label', `Cambiar estado de lista ${row.num}`);
      btn.addEventListener('click', () => toggleManualAttendance(row.num));
      tdStatus.appendChild(btn);

      const tdTime = document.createElement('td');
      tdTime.className = 'col-time';
      tdTime.textContent = row.time;

      tr.append(tdNum, tdLabel, tdStatus, tdTime);
      fragment.appendChild(tr);
    });

    dom.attendanceTbody.appendChild(fragment);
  }

  function toggleManualAttendance(num) {
    const group = getActiveGroup();
    if (!group) return;

    if (!state.attendance[group.id]) state.attendance[group.id] = {};
    if (!state.attendance[group.id][state.activeDate]) {
      state.attendance[group.id][state.activeDate] = {};
    }

    const numKey = String(num);
    const current = state.attendance[group.id][state.activeDate][numKey];
    if (current && current.present) {
      delete state.attendance[group.id][state.activeDate][numKey];
    } else {
      state.attendance[group.id][state.activeDate][numKey] = {
        present: true,
        time: getNowTime()
      };
    }

    saveAttendance();
    renderAttendanceTable();
  }

  /* -------------------------------------------------------------------------- */
  /* Excel Export ONLY (.xlsx via SheetJS) — Daily & Date Range                 */
  /* -------------------------------------------------------------------------- */

  /**
   * Formats YYYY-MM-DD as a compact readable column header (e.g. "Mar 01/12").
   * @param {string} dateISO
   * @returns {string}
   */
  function formatShortDateHeader(dateISO) {
    const dt = new Date(`${dateISO}T00:00:00`);
    if (Number.isNaN(dt.getTime())) return dateISO;
    const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const dayName = days[dt.getDay()];
    const [, m, d] = dateISO.split('-');
    return `${dayName} ${d}/${m}`;
  }

  function exportAttendanceToExcel() {
    const group = getActiveGroup();
    if (!group) return;

    const feedbackEl = dom.reportsFeedback || dom.scanFeedback;
    if (typeof window.XLSX === 'undefined') {
      showFeedback(feedbackEl, 'La librería de Excel aún no está disponible.', 'error');
      return;
    }

    const rows = getAttendanceRows();
    const presentCount = rows.filter((r) => r.present).length;
    const absentCount = rows.length - presentCount;
    const rate = rows.length > 0 ? Math.round((presentCount / rows.length) * 100) : 0;

    const aoa = [
      ['AulaQR — Reporte Diario de Asistencia'],
      [`Grupo: ${group.name}`, `Fecha: ${state.activeDate}`, `Generado: ${getNowTime()}`],
      [`Total: ${rows.length}`, `Asistieron: ${presentCount}`, `Faltaron: ${absentCount}`, `Asistencia: ${rate}%`],
      [],
      ['No. Lista', 'Alumno / Nombre', 'Código QR', 'Estado', 'Hora de registro']
    ];

    let maxNameLen = 18;
    rows.forEach((row) => {
      if (row.label.length > maxNameLen) maxNameLen = row.label.length;
      aoa.push([
        row.num,
        sanitizeExcelText(row.label),
        sanitizeExcelText(`${group.name}-${row.num}`),
        row.present ? 'Asistió' : 'Falta',
        row.present ? row.time : '—'
      ]);
    });

    const headerRowIdx = 4; // 0-based (Excel row 5)
    const firstDataRow = 6; // 1-based Excel row
    const lastDataRow = firstDataRow + rows.length - 1;
    aoa.push([]);
    aoa.push([
      'Totales',
      `${rows.length} alumnos`,
      '',
      { f: `COUNTIF(D${firstDataRow}:D${lastDataRow},"Asistió")&" Asistieron / "&COUNTIF(D${firstDataRow}:D${lastDataRow},"Falta")&" Faltaron"` },
      `${rate}%`
    ]);

    const wb = window.XLSX.utils.book_new();
    const wsList = window.XLSX.utils.aoa_to_sheet(aoa);
    wsList['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }
    ];
    wsList['!autofilter'] = {
      ref: `A${headerRowIdx + 1}:E${lastDataRow}`
    };
    wsList['!cols'] = [
      { wch: 11 },
      { wch: Math.min(maxNameLen + 4, 42) },
      { wch: 14 },
      { wch: 24 },
      { wch: 16 }
    ];

    const summaryData = [
      { 'Concepto': 'Grupo', 'Valor': sanitizeExcelText(group.name) },
      { 'Concepto': 'Fecha', 'Valor': state.activeDate },
      { 'Concepto': 'Total de alumnos', 'Valor': rows.length },
      { 'Concepto': 'Asistieron', 'Valor': presentCount },
      { 'Concepto': 'Faltaron', 'Valor': absentCount },
      { 'Concepto': 'Porcentaje de asistencia', 'Valor': `${rate}%` }
    ];
    const wsSummary = window.XLSX.utils.json_to_sheet(summaryData);
    wsSummary['!cols'] = [{ wch: 26 }, { wch: 18 }];

    window.XLSX.utils.book_append_sheet(wb, wsList, 'Asistencias');
    window.XLSX.utils.book_append_sheet(wb, wsSummary, 'Resumen');

    const fileName = `Asistencia_${sanitizeFilename(group.name)}_${state.activeDate}.xlsx`;
    window.XLSX.writeFile(wb, fileName);
    showFeedback(feedbackEl, `Excel exportado: ${fileName}`, 'success');
  }

  function exportRangeToExcel() {
    const group = getActiveGroup();
    if (!group) return;

    const feedbackEl = dom.reportsFeedback || dom.scanFeedback;
    if (typeof window.XLSX === 'undefined') {
      showFeedback(feedbackEl, 'La librería de Excel aún no está disponible.', 'error');
      return;
    }

    const startISO = dom.exportRangeStart.value;
    const endISO = dom.exportRangeEnd.value;
    const dates = getDateRangeList(startISO, endISO);

    if (dates.length === 0) {
      showFeedback(feedbackEl, 'Selecciona un rango de fechas válido (Desde <= Hasta).', 'error');
      return;
    }

    if (dates.length > MAX_RANGE_DAYS) {
      showFeedback(feedbackEl, `El rango máximo por reporte es de ${MAX_RANGE_DAYS} días.`, 'error');
      return;
    }

    const groupAttendance = state.attendance[group.id] || {};
    const totalStudents = group.end - group.start + 1;
    const dateHeaders = dates.map(formatShortDateHeader);
    const tableHeaders = ['No. Lista', 'Alumno / Nombre', ...dateHeaders, 'Asistencias', 'Faltas', '% Asistencia'];

    const aoa = [
      ['AulaQR — Reporte de Asistencia por Rango'],
      [`Grupo: ${group.name}`, `Periodo: ${startISO} al ${endISO}`, `Días: ${dates.length}`, `Alumnos: ${totalStudents}`],
      [],
      tableHeaders
    ];

    const headerRow1Based = 4;
    const firstDataRow = 5;
    const lastDataRow = firstDataRow + totalStudents - 1;
    const firstDateColLetter = window.XLSX.utils.encode_col(2);
    const lastDateColLetter = window.XLSX.utils.encode_col(2 + dates.length - 1);

    let maxNameLen = 18;
    let totalPresentMarks = 0;

    for (let num = group.start; num <= group.end; num++) {
      const excelRowNum = firstDataRow + (num - group.start);
      const label = getStudentLabel(group, num);
      if (label.length > maxNameLen) maxNameLen = label.length;

      const dateValues = dates.map((dateKey) => {
        const entry = groupAttendance[dateKey]?.[String(num)];
        const isPresent = Boolean(entry && entry.present);
        if (isPresent) totalPresentMarks += 1;
        return isPresent ? 'Asistió' : 'Falta';
      });

      const dateRangeRef = `${firstDateColLetter}${excelRowNum}:${lastDateColLetter}${excelRowNum}`;
      const presentColLetter = window.XLSX.utils.encode_col(2 + dates.length);
      const absentColLetter = window.XLSX.utils.encode_col(2 + dates.length + 1);

      aoa.push([
        num,
        sanitizeExcelText(label),
        ...dateValues,
        { f: `COUNTIF(${dateRangeRef},"Asistió")` },
        { f: `COUNTIF(${dateRangeRef},"Falta")` },
        { f: `IF((${presentColLetter}${excelRowNum}+${absentColLetter}${excelRowNum})>0,ROUND(${presentColLetter}${excelRowNum}/(${presentColLetter}${excelRowNum}+${absentColLetter}${excelRowNum})*100,0)&"%","0%")` }
      ]);
    }

    // Daily totals footer row
    const footerRow = ['Total Asistieron', ''];
    for (let dIdx = 0; dIdx < dates.length; dIdx++) {
      const colLetter = window.XLSX.utils.encode_col(2 + dIdx);
      footerRow.push({ f: `COUNTIF(${colLetter}${firstDataRow}:${colLetter}${lastDataRow},"Asistió")` });
    }
    const totalPossible = totalStudents * dates.length;
    const avgRate = totalPossible > 0 ? Math.round((totalPresentMarks / totalPossible) * 100) : 0;
    footerRow.push(totalPresentMarks, totalPossible - totalPresentMarks, `${avgRate}%`);
    aoa.push(footerRow);

    const summaryData = [
      { 'Concepto': 'Grupo', 'Valor': group.name },
      { 'Concepto': 'Desde', 'Valor': startISO },
      { 'Concepto': 'Hasta', 'Valor': endISO },
      { 'Concepto': 'Días incluidos', 'Valor': dates.length },
      { 'Concepto': 'Total de alumnos', 'Valor': totalStudents },
      { 'Concepto': 'Asistencia promedio del periodo', 'Valor': `${avgRate}%` }
    ];

    const wb = window.XLSX.utils.book_new();
    const wsMatrix = window.XLSX.utils.aoa_to_sheet(aoa);
    const totalCols = tableHeaders.length;
    wsMatrix['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: Math.min(totalCols - 1, 5) } }];
    wsMatrix['!autofilter'] = {
      ref: `A${headerRow1Based}:${window.XLSX.utils.encode_col(totalCols - 1)}${lastDataRow}`
    };
    wsMatrix['!cols'] = [
      { wch: 10 },
      { wch: Math.min(maxNameLen + 4, 42) },
      ...dates.map(() => ({ wch: 11 })),
      { wch: 13 },
      { wch: 11 },
      { wch: 13 }
    ];

    const wsSummary = window.XLSX.utils.json_to_sheet(summaryData);
    wsSummary['!cols'] = [{ wch: 30 }, { wch: 18 }];

    window.XLSX.utils.book_append_sheet(wb, wsMatrix, 'Reporte Rango');
    window.XLSX.utils.book_append_sheet(wb, wsSummary, 'Resumen');

    const fileName = `Reporte_${sanitizeFilename(group.name)}_${startISO}_a_${endISO}.xlsx`;
    window.XLSX.writeFile(wb, fileName);
    showFeedback(feedbackEl, `Reporte Excel exportado: ${fileName}`, 'success');
  }

  /* -------------------------------------------------------------------------- */
  /* QR Code Generation, Optional Names Modal & PDF Export (3x4 Letter)         */
  /* -------------------------------------------------------------------------- */

  function createQrDataUrl(payload, sizePx = 320) {
    const qr = window.qrcode(0, 'M');
    qr.addData(payload);
    qr.make();

    const moduleCount = qr.getModuleCount();
    const quietZone = 2;
    const totalModules = moduleCount + quietZone * 2;
    const cellSize = Math.floor(sizePx / totalModules);
    const actualSize = cellSize * totalModules;

    const canvas = document.createElement('canvas');
    canvas.width = actualSize;
    canvas.height = actualSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, actualSize, actualSize);

    ctx.fillStyle = '#0f172a';
    for (let row = 0; row < moduleCount; row++) {
      for (let col = 0; col < moduleCount; col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect(
            (col + quietZone) * cellSize,
            (row + quietZone) * cellSize,
            cellSize,
            cellSize
          );
        }
      }
    }

    return canvas.toDataURL('image/png');
  }

  function buildBatchForGroup(group) {
    const items = [];
    for (let num = group.start; num <= group.end; num++) {
      const payload = `PASE|${group.name}|${num}`;
      const customName = (group.names && group.names[String(num)]) || '';
      const dataUrl = createQrDataUrl(payload, 320);
      items.push({
        num,
        label: getStudentLabel(group, num),
        customName,
        payload,
        dataUrl
      });
    }
    return { groupName: group.name, start: group.start, end: group.end, items };
  }

  function handleGenerateQrSubmit(event) {
    event.preventDefault();

    if (typeof window.qrcode !== 'function') {
      showFeedback(dom.genFeedback, 'La librería generadora de QR aún no cargó.', 'error');
      return;
    }

    const groupName = dom.genGroupName.value.trim();
    const start = Number.parseInt(dom.genRangeStart.value, 10);
    const end = Number.parseInt(dom.genRangeEnd.value, 10);

    if (!groupName) {
      showFeedback(dom.genFeedback, 'Ingresa el nombre del grupo (ej. 2B).', 'error');
      return;
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      showFeedback(dom.genFeedback, 'El rango debe ser válido (desde >= 1 y hasta >= desde).', 'error');
      return;
    }

    if (end - start + 1 > 300) {
      showFeedback(dom.genFeedback, 'El máximo por lote es de 300 códigos QR.', 'error');
      return;
    }

    const namesMap = parseNamesTextarea(dom.genGroupNames.value, start, end);
    const group = upsertGroup(groupName, start, end, namesMap);
    state.activeGroupId = group.id;

    renderGroupSelector();
    renderAttendanceTable();
    renderSavedGroups();

    state.generatedBatch = buildBatchForGroup(group);
    renderQrPreview();
    dom.btnDownloadPdf.disabled = false;
    showFeedback(
      dom.genFeedback,
      `Se generaron ${state.generatedBatch.items.length} códigos QR para "${group.name}". Ya puedes guardarlos en PDF.`,
      'success'
    );
  }

  function renderQrPreview() {
    const batch = state.generatedBatch;
    if (!batch) {
      dom.qrPreviewCard.classList.add('hidden');
      return;
    }

    dom.qrPreviewCard.classList.remove('hidden');
    dom.previewTitle.textContent = `Grupo ${batch.groupName}`;
    dom.previewCount.textContent = `${batch.items.length} códigos`;
    dom.qrPreviewGrid.innerHTML = '';

    const fragment = document.createDocumentFragment();
    batch.items.forEach((item) => {
      const card = document.createElement('div');
      card.className = 'qr-card-item';

      const img = document.createElement('img');
      img.src = item.dataUrl;
      img.alt = `QR ${batch.groupName} #${item.num}`;

      const label = document.createElement('span');
      label.className = 'qr-card-label';
      label.textContent = `#${item.num}`;

      const sub = document.createElement('span');
      sub.className = 'qr-card-sub';
      sub.textContent = item.customName || batch.groupName;

      card.append(img, label, sub);
      fragment.appendChild(card);
    });

    dom.qrPreviewGrid.appendChild(fragment);
  }

  function exportQrBatchToPdf() {
    const batch = state.generatedBatch;
    if (!batch || batch.items.length === 0) return;

    if (!window.jspdf || typeof window.jspdf.jsPDF !== 'function') {
      showFeedback(dom.genFeedback, 'La librería PDF aún no está disponible.', 'error');
      return;
    }

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });

    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const marginX = 12;
    const marginTop = 20;
    const marginBottom = 12;
    const cols = 3;
    const rowsPerPage = 4;
    const perPage = cols * rowsPerPage;

    const gapX = 6;
    const gapY = 6;
    const cardW = (pageW - marginX * 2 - gapX * (cols - 1)) / cols;
    const cardH = (pageH - marginTop - marginBottom - gapY * (rowsPerPage - 1)) / rowsPerPage;

    const drawPageHeader = (pageNum, totalPages) => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.setTextColor(15, 23, 42);
      doc.text(`AulaQR — Grupo: ${batch.groupName} (${batch.start} al ${batch.end})`, marginX, 12);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139);
      doc.text(`Página ${pageNum} de ${totalPages}`, pageW - marginX, 12, { align: 'right' });
    };

    const totalPages = Math.ceil(batch.items.length / perPage);

    batch.items.forEach((item, index) => {
      const pageIndex = Math.floor(index / perPage);
      const posInPage = index % perPage;

      if (index > 0 && posInPage === 0) {
        doc.addPage();
      }
      if (posInPage === 0) {
        drawPageHeader(pageIndex + 1, totalPages);
      }

      const col = posInPage % cols;
      const row = Math.floor(posInPage / cols);
      const x = marginX + col * (cardW + gapX);
      const y = marginTop + row * (cardH + gapY);

      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.3);
      doc.roundedRect(x, y, cardW, cardH, 2.5, 2.5);

      const qrSize = Math.min(cardW - 10, cardH - 18);
      const qrX = x + (cardW - qrSize) / 2;
      const qrY = y + 3;
      doc.addImage(item.dataUrl, 'PNG', qrX, qrY, qrSize, qrSize);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(15, 23, 42);
      doc.text(`#${item.num}`, x + cardW / 2, qrY + qrSize + 5, { align: 'center' });

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(71, 85, 105);
      const subText = item.customName
        ? item.customName.slice(0, 24)
        : `Grupo ${batch.groupName}`;
      doc.text(subText, x + cardW / 2, qrY + qrSize + 9.5, { align: 'center' });
    });

    const fileName = `QR_${sanitizeFilename(batch.groupName)}_${batch.start}-${batch.end}.pdf`;
    doc.save(fileName);
    showFeedback(dom.genFeedback, `PDF guardado: ${fileName}`, 'success');
  }

  /**
   * Exports a single QR card PDF for a newly added student.
   * @param {Group} group
   * @param {number} num
   */
  function exportSingleQrToPdf(group, num) {
    if (!window.jspdf || typeof window.jspdf.jsPDF !== 'function' || typeof window.qrcode !== 'function') {
      showFeedback(dom.genFeedback, 'Las librerías QR/PDF no están disponibles.', 'error');
      return;
    }

    const payload = `PASE|${group.name}|${num}`;
    const dataUrl = createQrDataUrl(payload, 320);
    const customName = (group.names && group.names[String(num)]) || '';

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
    const cardW = 60;
    const cardH = 68;
    const x = 14;
    const y = 20;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(15, 23, 42);
    doc.text(`AulaQR — Nuevo alumno (${group.name})`, x, 13);

    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.3);
    doc.roundedRect(x, y, cardW, cardH, 2.5, 2.5);

    const qrSize = 48;
    const qrX = x + (cardW - qrSize) / 2;
    const qrY = y + 4;
    doc.addImage(dataUrl, 'PNG', qrX, qrY, qrSize, qrSize);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(15, 23, 42);
    doc.text(`#${num}`, x + cardW / 2, qrY + qrSize + 5.5, { align: 'center' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(customName ? customName.slice(0, 24) : `Grupo ${group.name}`, x + cardW / 2, qrY + qrSize + 10.5, {
      align: 'center'
    });

    const fileName = `QR_${sanitizeFilename(group.name)}_${num}.pdf`;
    doc.save(fileName);
  }

  function openNamesModal(groupId) {
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) return;

    state.editingGroupId = group.id;
    dom.namesModalTitle.textContent = `Nombres — ${group.name}`;
    dom.modalNamesLabel.textContent = `Un nombre por línea (del #${group.start} al #${group.end})`;

    const lines = [];
    for (let num = group.start; num <= group.end; num++) {
      lines.push((group.names && group.names[String(num)]) || '');
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    dom.modalNamesTextarea.value = lines.join('\n');
    dom.namesModal.classList.remove('hidden');
  }

  function closeNamesModal() {
    state.editingGroupId = '';
    dom.namesModal.classList.add('hidden');
  }

  function saveNamesFromModal() {
    const group = state.groups.find((g) => g.id === state.editingGroupId);
    if (!group) return;

    group.names = parseNamesTextarea(dom.modalNamesTextarea.value, group.start, group.end);
    saveGroups();
    renderAttendanceTable();
    renderSavedGroups();

    if (state.generatedBatch && state.generatedBatch.groupName === group.name) {
      state.generatedBatch = buildBatchForGroup(group);
      renderQrPreview();
    }

    closeNamesModal();
    showFeedback(dom.genFeedback, `Nombres actualizados para el grupo "${group.name}".`, 'success');
  }

  function renderSavedGroups() {
    dom.savedGroupsList.innerHTML = '';

    if (state.groups.length === 0) {
      const p = document.createElement('p');
      p.className = 'empty-muted';
      p.textContent = 'No hay grupos guardados todavía.';
      dom.savedGroupsList.appendChild(p);
      return;
    }

    const fragment = document.createDocumentFragment();
    state.groups.forEach((group) => {
      const item = document.createElement('div');
      item.className = 'saved-group-item';

      const header = document.createElement('div');
      header.className = 'saved-group-header';

      const info = document.createElement('div');
      info.className = 'saved-group-info';
      const strong = document.createElement('strong');
      strong.textContent = group.name;

      const meta = document.createElement('div');
      meta.className = 'saved-group-meta';

      const totalCount = group.end - group.start + 1;
      const chipRange = document.createElement('span');
      chipRange.className = 'saved-group-chip';
      chipRange.textContent = `${totalCount} alumnos · #${group.start}–${group.end}`;
      meta.appendChild(chipRange);

      const namedCount = group.names ? Object.keys(group.names).length : 0;
      if (namedCount > 0) {
        const chipNames = document.createElement('span');
        chipNames.className = 'saved-group-chip';
        chipNames.textContent = `${namedCount} nombres`;
        meta.appendChild(chipNames);
      }

      info.append(strong, meta);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn-icon-danger';
      btnDel.setAttribute('aria-label', `Eliminar grupo ${group.name}`);
      btnDel.title = `Eliminar ${group.name}`;
      btnDel.innerHTML =
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
      btnDel.addEventListener('click', () => deleteGroup(group.id));

      header.append(info, btnDel);

      const actions = document.createElement('div');
      actions.className = 'saved-group-actions';

      const btnUse = document.createElement('button');
      btnUse.type = 'button';
      btnUse.className = 'btn btn-primary btn-sm saved-group-primary';
      btnUse.textContent = 'Pasar lista';
      btnUse.addEventListener('click', () => {
        state.activeGroupId = group.id;
        renderGroupSelector();
        renderAttendanceTable();
        switchView('view-scan');
      });

      const btnAddStudent = document.createElement('button');
      btnAddStudent.type = 'button';
      btnAddStudent.className = 'btn btn-secondary btn-sm';
      btnAddStudent.textContent = '+ Alumno';
      btnAddStudent.addEventListener('click', () => openAddStudentModal(group.id));

      const btnNames = document.createElement('button');
      btnNames.type = 'button';
      btnNames.className = 'btn btn-secondary btn-sm';
      btnNames.textContent = 'Nombres';
      btnNames.addEventListener('click', () => openNamesModal(group.id));

      actions.append(btnUse, btnAddStudent, btnNames);
      item.append(header, actions);
      fragment.appendChild(item);
    });

    dom.savedGroupsList.appendChild(fragment);
  }

  function openAddStudentModal(groupId) {
    const group = state.groups.find((g) => g.id === groupId);
    if (!group || !dom.addStudentModal) return;

    state.editingGroupId = group.id;
    const nextNum = group.end + 1;
    dom.addStudentSubtitle.textContent = `Se agregará el número #${nextNum} al grupo "${group.name}".`;
    dom.addStudentName.value = '';
    dom.addStudentModal.classList.remove('hidden');
    dom.addStudentName.focus();
  }

  function closeAddStudentModal() {
    state.editingGroupId = '';
    if (dom.addStudentModal) dom.addStudentModal.classList.add('hidden');
  }

  function confirmAddStudent(downloadPdf) {
    const group = state.groups.find((g) => g.id === state.editingGroupId);
    if (!group) return;

    const { newNum } = addStudentToGroupObj(group, dom.addStudentName.value);
    saveGroups();
    renderGroupSelector();
    renderAttendanceTable();
    renderSavedGroups();

    if (state.generatedBatch && state.generatedBatch.groupName === group.name) {
      state.generatedBatch = buildBatchForGroup(group);
      renderQrPreview();
    }

    closeAddStudentModal();

    if (downloadPdf) {
      exportSingleQrToPdf(group, newNum);
    }

    showFeedback(
      dom.genFeedback,
      `Alumno #${newNum} agregado al grupo "${group.name}"${downloadPdf ? ' y QR descargado en PDF' : ''}.`,
      'success'
    );
  }

  function deleteGroup(groupId) {
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) return;
    if (!window.confirm(`¿Eliminar el grupo "${group.name}" y su historial de asistencias?`)) {
      return;
    }
    state.groups = state.groups.filter((g) => g.id !== groupId);
    delete state.attendance[groupId];
    if (state.activeGroupId === groupId) {
      state.activeGroupId = state.groups[0]?.id || '';
    }
    saveGroups();
    saveAttendance();
    renderGroupSelector();
    renderAttendanceTable();
    renderSavedGroups();
  }

  /* -------------------------------------------------------------------------- */
  /* Event Bindings & Boot                                                      */
  /* -------------------------------------------------------------------------- */

  function bindEvents() {
    if (dom.switchDarkMode) {
      dom.switchDarkMode.addEventListener('change', (e) => {
        applyTheme(e.target.checked ? 'dark' : 'light');
      });
    }

    dom.navTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.target;
        if (target) switchView(target);
      });
    });

    const onGroupChange = (e) => {
      state.activeGroupId = e.target.value;
      renderGroupSelector();
      renderAttendanceTable();
    };

    const onDateChange = (e) => {
      state.activeDate = e.target.value || getTodayISO();
      dom.scanDateInput.value = state.activeDate;
      if (dom.reportsDateInput) dom.reportsDateInput.value = state.activeDate;
      renderAttendanceTable();
    };

    dom.scanGroupSelect.addEventListener('change', onGroupChange);
    dom.scanDateInput.addEventListener('change', onDateChange);
    if (dom.reportsGroupSelect) dom.reportsGroupSelect.addEventListener('change', onGroupChange);
    if (dom.reportsDateInput) dom.reportsDateInput.addEventListener('change', onDateChange);

    if (dom.reportsSearchInput) {
      dom.reportsSearchInput.addEventListener('input', (e) => {
        state.searchQuery = e.target.value || '';
        renderAttendanceTable();
      });
    }

    dom.btnToggleCamera.addEventListener('click', () => {
      if (state.cameraActive) {
        stopCamera();
      } else {
        startRearCamera();
      }
    });

    dom.filterPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        state.filter = pill.dataset.filter || 'all';
        dom.filterPills.forEach((p) => p.classList.toggle('active', p === pill));
        renderAttendanceTable();
      });
    });

    dom.btnExportExcel.addEventListener('click', exportAttendanceToExcel);
    dom.btnExportRangeExcel.addEventListener('click', exportRangeToExcel);

    dom.qrGeneratorForm.addEventListener('submit', handleGenerateQrSubmit);
    dom.btnDownloadPdf.addEventListener('click', exportQrBatchToPdf);

    dom.btnCloseNamesModal.addEventListener('click', closeNamesModal);
    dom.btnSaveNamesModal.addEventListener('click', saveNamesFromModal);
    dom.namesModal.addEventListener('click', (e) => {
      if (e.target === dom.namesModal) closeNamesModal();
    });

    if (dom.btnCloseAddStudent) dom.btnCloseAddStudent.addEventListener('click', closeAddStudentModal);
    if (dom.btnAddStudentPdf) dom.btnAddStudentPdf.addEventListener('click', () => confirmAddStudent(true));
    if (dom.btnAddStudentOnly) dom.btnAddStudentOnly.addEventListener('click', () => confirmAddStudent(false));
    if (dom.addStudentModal) {
      dom.addStudentModal.addEventListener('click', (e) => {
        if (e.target === dom.addStudentModal) closeAddStudentModal();
      });
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.cameraActive) {
        stopCamera();
      }
    });
  }

  /* -------------------------------------------------------------------------- */
  /* Android / iOS PWA Install Popup                                            */
  /* -------------------------------------------------------------------------- */

  let deferredInstallPrompt = null;

  function isAppInstalledStandalone() {
    return (
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true
    );
  }

  function wasInstallDismissed() {
    try {
      return localStorage.getItem(STORAGE_KEY_INSTALL_DISMISSED) === '1';
    } catch {
      return false;
    }
  }

  function dismissInstallModal() {
    if (dom.installModal) dom.installModal.classList.add('hidden');
    try {
      localStorage.setItem(STORAGE_KEY_INSTALL_DISMISSED, '1');
    } catch {
      // Ignore storage errors
    }
  }

  function showInstallModal(platform) {
    if (!dom.installModal || isAppInstalledStandalone() || wasInstallDismissed()) return;
    if (platform === 'android' && dom.installAndroidBody && dom.installIosBody) {
      dom.installAndroidBody.classList.remove('hidden');
      dom.installIosBody.classList.add('hidden');
      dom.installModal.classList.remove('hidden');
    } else if (platform === 'ios' && dom.installIosBody && dom.installAndroidBody) {
      dom.installIosBody.classList.remove('hidden');
      dom.installAndroidBody.classList.add('hidden');
      dom.installModal.classList.remove('hidden');
    }
  }

  function initInstallPrompt() {
    if (!dom.installModal || isAppInstalledStandalone() || wasInstallDismissed()) return;

    const platform = detectInstallPlatform(
      navigator.userAgent,
      navigator.maxTouchPoints || 0,
      isAppInstalledStandalone()
    );

    if (platform === 'ios') {
      setTimeout(() => showInstallModal('ios'), 900);
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      showInstallModal('android');
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      if (dom.installModal) dom.installModal.classList.add('hidden');
    });

    if (dom.btnInstallAndroid) {
      dom.btnInstallAndroid.addEventListener('click', async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        if (dom.installModal) dom.installModal.classList.add('hidden');
      });
    }

    if (dom.btnDismissInstall) {
      dom.btnDismissInstall.addEventListener('click', dismissInstallModal);
    }

    dom.installModal.addEventListener('click', (e) => {
      if (e.target === dom.installModal) dismissInstallModal();
    });
  }

  async function init() {
    registerServiceWorker();
    loadTheme();
    await loadState();
    dom.scanDateInput.value = state.activeDate;
    if (dom.reportsDateInput) dom.reportsDateInput.value = state.activeDate;
    dom.exportRangeStart.value = getMonthStartISO();
    dom.exportRangeEnd.value = state.activeDate;
    renderGroupSelector();
    renderAttendanceTable();
    renderSavedGroups();
    renderSettingsInfo();
    bindEvents();
    initInstallPrompt();
  }

  init();
})();
