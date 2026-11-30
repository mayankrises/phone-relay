(function () {
  'use strict';

  const QUICK_ACTIONS = [
    { id: 'info', label: 'Device Information', command: 'info', icon: 'ℹ️', desc: 'Read device specs and status', gated: false },
    { id: 'photo', label: 'Capture Rear Photo', command: 'photo', icon: '📷', desc: 'Snap photo with rear camera', gated: false },
    { id: 'photo-front', label: 'Capture Front Photo', command: 'photo/front', icon: '🤳', desc: 'Snap photo with front camera', gated: false },
    { id: 'video-start', label: 'Start Video Recording', command: 'video/start', icon: '🎥', desc: 'Start video capture on phone', keyClass: 'rec-start', gated: false },
    { id: 'video-stop', label: 'Stop Video Recording', command: 'video/stop', icon: '⏹️', desc: 'Stop video capture on phone', keyClass: 'rec-stop', gated: false },
    { id: 'location', label: 'Get Location', command: 'location', icon: '📍', desc: 'Retrieve GPS coordinates & Maps link', gated: false },
    { id: 'files', label: 'Show All Files', command: 'files', icon: '🗂️', desc: 'List files stored on device', gated: false },
    { id: 'ping', label: 'Ping Device', command: 'ping', icon: '📡', desc: 'Gated until Android handler is verified', gated: true }
  ];

  const VERIFIED_COMMANDS = new Set([
    'info',
    'photo',
    'photo/front',
    'video/start',
    'video/stop',
    'location',
    'files'
  ]);

  const RESPONSE_TIMEOUT_MS = 20000;

  class RelayDeck {
    constructor() {
      this.ws = null;
      this.authenticated = false;
      this.connecting = false;
      this.pendingAction = null;
      this.pendingDownloadFile = null;
      this.pendingTimer = null;
      this.files = [];
      this.downloadStates = new Map();

      this.bindElements();
      this.renderQuickActions();
      this.bindEvents();
      this.updateControls();
    }

    bindElements() {
      this.connLed = document.getElementById('connLed');
      this.connLedText = document.getElementById('connLedText');
      this.authForm = document.getElementById('authForm');
      this.passwordInput = document.getElementById('passwordInput');
      this.deviceIdInput = document.getElementById('deviceIdInput');
      this.connectBtn = document.getElementById('connectBtn');
      this.disconnectBtn = document.getElementById('disconnectBtn');
      this.authFeedback = document.getElementById('authFeedback');

      this.getLocationBtn = document.getElementById('getLocationBtn');
      this.latVal = document.getElementById('latVal');
      this.lngVal = document.getElementById('lngVal');
      this.openMapsBtn = document.getElementById('openMapsBtn');
      this.locStamp = document.getElementById('locStamp');
      this.locFeedback = document.getElementById('locFeedback');

      this.showFilesBtn = document.getElementById('showFilesBtn');
      this.fileFeedback = document.getElementById('fileFeedback');
      this.fileListHost = document.getElementById('fileListHost');

      this.quickActionsHost = document.getElementById('quickActionsHost');
      this.actionFeedback = document.getElementById('actionFeedback');
      this.deviceInfoSection = document.getElementById('deviceInfoSection');
      this.deviceInfoGrid = document.getElementById('deviceInfoGrid');

      this.consoleForm = document.getElementById('consoleForm');
      this.consoleInput = document.getElementById('consoleInput');
      this.consoleSendBtn = document.getElementById('consoleSendBtn');
      this.consoleLog = document.getElementById('consoleLog');
    }

    bindEvents() {
      this.authForm.addEventListener('submit', (e) => {
        e.preventDefault();
        this.connect();
      });

      this.deviceIdInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const id = this.deviceIdInput.value.trim();
          if (id) {
            this.setLcd(this.authFeedback, 'info', `Target Device ID set to "${id}".`);
          }
          if (!this.authenticated && !this.connecting) {
            this.connect();
          }
        }
      });

      this.disconnectBtn.addEventListener('click', () => {
        this.disconnect('Disconnected from relay.');
      });

      this.getLocationBtn.addEventListener('click', () => this.requestLocation());
      this.showFilesBtn.addEventListener('click', () => this.requestFiles());

      this.fileListHost.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-file]');
        if (!btn) return;
        const filename = btn.getAttribute('data-file');
        if (filename) this.requestDownload(filename);
      });

      this.quickActionsHost.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-cmd]');
        if (!btn) return;
        this.handleQuickAction(btn.getAttribute('data-id'), btn.getAttribute('data-cmd'));
      });

      this.consoleForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const cmd = this.consoleInput.value.trim();
        if (!cmd) return;
        if (this.sendPhoneCommand(cmd, { action: cmd })) {
          this.consoleInput.value = '';
        }
      });
    }

    getDashWsUrl() {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${window.location.host}/dash`;
    }

    clearPendingTimer() {
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer);
        this.pendingTimer = null;
      }
    }

    clearPendingState() {
      this.clearPendingTimer();
      this.pendingAction = null;
      this.pendingDownloadFile = null;
      this.resetBusyLabels();
      this.updateControls();
    }

    armPendingTimer(actionType, filename = null) {
      this.clearPendingTimer();
      this.pendingTimer = setTimeout(() => {
        if (this.pendingAction !== actionType && (!filename || this.pendingDownloadFile !== filename)) {
          return;
        }
        const msg = 'No response received from device within timeout.';
        if (actionType === 'location') {
          this.setLcd(this.locFeedback, 'err', msg);
        } else if (actionType === 'files') {
          this.setLcd(this.fileFeedback, 'err', msg);
        } else if (filename) {
          this.downloadStates.set(filename, { status: 'error', msg: 'Timeout' });
          this.setLcd(this.fileFeedback, 'err', `${filename}: ${msg}`);
        } else {
          this.setLcd(this.actionFeedback, 'err', msg);
        }
        this.logLine('line-err', `[timeout] ${actionType}${filename ? ` (${filename})` : ''}`);
        this.clearPendingState();
      }, RESPONSE_TIMEOUT_MS);
    }

    connect() {
      if (this.connecting) return;
      const password = this.passwordInput.value;

      if (!password) {
        this.setLed('error', 'Password Required');
        this.setLcd(this.authFeedback, 'err', 'Please enter your dashboard password.');
        this.passwordInput.focus();
        return;
      }

      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        try { this.ws.close(1000, 'Reconnecting'); } catch (_) {}
      }

      this.connecting = true;
      this.authenticated = false;
      this.setLed('connecting', 'Authenticating…');
      this.setLcd(this.authFeedback, 'info', 'Opening /dash WebSocket and authenticating…');
      this.updateControls();

      let socket;
      try {
        socket = new WebSocket(this.getDashWsUrl());
      } catch (err) {
        this.connecting = false;
        this.setLed('error', 'Connection Error');
        this.setLcd(this.authFeedback, 'err', `WebSocket error: ${err.message}`);
        this.updateControls();
        return;
      }

      this.ws = socket;

      socket.addEventListener('open', () => {
        if (this.ws !== socket) return;
        socket.send(JSON.stringify({ type: 'auth', password }));
        this.passwordInput.value = '';
        this.logLine('line-sys', '[auth] Sent credentials over /dash');
      });

      socket.addEventListener('message', (event) => {
        if (this.ws !== socket) return;
        this.onMessage(event.data);
      });

      socket.addEventListener('close', (event) => {
        if (this.ws !== socket) return;
        const wasAuth = this.authenticated;
        this.ws = null;
        this.connecting = false;
        this.authenticated = false;
        this.clearPendingState();

        if (!wasAuth) {
          this.setLed('error', 'Auth Failed');
          const reason = event.reason ? ` (${event.reason})` : '';
          this.setLcd(this.authFeedback, 'err', `Authentication failed${reason}. Check password or lockout status.`);
        } else {
          this.setLed('disconnected', 'Disconnected');
          this.setLcd(this.authFeedback, 'info', 'Socket closed.');
        }
        this.updateControls();
      });

      socket.addEventListener('error', () => {
        if (this.ws !== socket) return;
        this.logLine('line-err', '[ws] Transport error');
      });
    }

    disconnect(reason = 'Disconnected') {
      if (this.ws) {
        try { this.ws.close(1000, reason); } catch (_) {}
        this.ws = null;
      }
      this.connecting = false;
      this.authenticated = false;
      this.clearPendingState();
      this.setLed('disconnected', 'Disconnected');
      this.setLcd(this.authFeedback, 'info', reason);
      this.updateControls();
    }

    setLed(state, label) {
      this.connLed.setAttribute('data-state', state);
      this.connLedText.textContent = label;
    }

    setLcd(el, kind, text) {
      if (!el) return;
      if (!text) {
        el.textContent = '';
        el.className = 'lcd-box';
        return;
      }
      el.textContent = text;
      el.className = `lcd-box show ${kind}`;
    }

    updateControls() {
      const ready = this.authenticated && !this.connecting && this.ws && this.ws.readyState === WebSocket.OPEN;
      this.connectBtn.disabled = this.connecting;
      this.connectBtn.textContent = this.connecting ? 'Connecting…' : 'Connect';
      this.disconnectBtn.disabled = !this.authenticated && !this.connecting;

      this.getLocationBtn.disabled = !ready || this.pendingAction === 'location';
      this.showFilesBtn.disabled = !ready || this.pendingAction === 'files';
      this.consoleSendBtn.disabled = !ready;

      this.quickActionsHost.querySelectorAll('button[data-cmd]').forEach((btn) => {
        const cmd = btn.getAttribute('data-cmd');
        btn.disabled = !ready || this.pendingAction === cmd;
      });

      this.fileListHost.querySelectorAll('button[data-file]').forEach((btn) => {
        const fn = btn.getAttribute('data-file');
        const st = this.downloadStates.get(fn);
        btn.disabled = !ready || (st && st.status === 'loading');
      });
    }

    resetBusyLabels() {
      this.getLocationBtn.textContent = 'Get Location';
      this.showFilesBtn.textContent = 'Show All Files';
      this.renderQuickActions();
      this.renderFiles();
    }

    sendPhoneCommand(command, meta = {}) {
      if (!this.authenticated || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.setLcd(this.actionFeedback, 'err', 'Connect and authenticate before sending commands.');
        return false;
      }

      const targetDeviceId = this.deviceIdInput.value.trim();
      if (!targetDeviceId) {
        this.setLcd(this.actionFeedback, 'err', 'Please enter a Target Device ID (e.g. Phone_A).');
        this.deviceIdInput.focus();
        return false;
      }

      const trimmedCmd = String(command).trim();
      if (!trimmedCmd) return false;

      this.ws.send(JSON.stringify({ targetDeviceId, command: trimmedCmd }));
      this.logLine('line-out', `> [${targetDeviceId}] ${trimmedCmd}`);

      if (meta.action) {
        this.pendingAction = meta.action;
        this.armPendingTimer(meta.action, meta.filename || null);
      }
      this.updateControls();
      return true;
    }

    /* ---------------- LOCATION ---------------- */
    requestLocation() {
      this.setLcd(this.locFeedback, 'info', 'Requesting location from device…');
      this.getLocationBtn.textContent = 'Locating…';
      if (!this.sendPhoneCommand('location', { action: 'location' })) {
        this.clearPendingState();
        this.setLcd(this.locFeedback, 'err', 'Check connection and Target Device ID.');
      }
    }

    extractCoordinates(input) {
      if (!input) return null;

      if (typeof input === 'object') {
        const unwrap = input.location || input.coords || input.coordinate || input.gps || input.data || input;
        const src = typeof unwrap === 'object' && unwrap !== null ? unwrap : input;

        const lat = Number(src.latitude ?? src.lat ?? src.y ?? input.latitude ?? input.lat);
        const lng = Number(src.longitude ?? src.lng ?? src.lon ?? src.long ?? src.x ?? input.longitude ?? input.lng ?? input.lon);
        const mapsUrl = typeof src.maps_url === 'string'
          ? src.maps_url
          : (typeof input.maps_url === 'string' ? input.maps_url : '');

        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
          return { lat, lng, mapsUrl };
        }
        return null;
      }

      if (typeof input === 'string') {
        const labeledLat = input.match(/(?:lat(?:itude)?)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
        const labeledLng = input.match(/(?:l(?:o|on|ng|ongitude))\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
        if (labeledLat && labeledLng) {
          const lat = Number(labeledLat[1]);
          const lng = Number(labeledLng[1]);
          if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
            return { lat, lng, mapsUrl: '' };
          }
        }

        const pair = input.match(/(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)/);
        if (pair) {
          const lat = Number(pair[1]);
          const lng = Number(pair[2]);
          if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
            return { lat, lng, mapsUrl: '' };
          }
        }
      }

      return null;
    }

    applyLocation(payload) {
      const coords = this.extractCoordinates(payload);
      this.clearPendingState();

      if (!coords) {
        this.resetMapsLink();
        this.setLcd(this.locFeedback, 'err', 'Could not parse valid latitude and longitude from device response.');
        return;
      }

      const { lat, lng, mapsUrl } = coords;
      const candidateUrl = mapsUrl && mapsUrl.trim()
        ? mapsUrl.trim()
        : `https://www.google.com/maps?q=${encodeURIComponent(lat)},${encodeURIComponent(lng)}`;

      let safeUrl = null;
      try {
        const parsed = new URL(candidateUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          safeUrl = parsed.toString();
        }
      } catch (_) {
        safeUrl = null;
      }

      this.latVal.textContent = lat.toFixed(6);
      this.lngVal.textContent = lng.toFixed(6);
      this.locStamp.textContent = `Updated ${new Date().toLocaleTimeString()}`;

      if (safeUrl) {
        this.openMapsBtn.href = safeUrl;
        this.openMapsBtn.removeAttribute('aria-disabled');
        this.openMapsBtn.removeAttribute('tabindex');
        this.setLcd(this.locFeedback, 'ok', 'Location acquired. Maps link ready.');
      } else {
        this.resetMapsLink();
        this.setLcd(this.locFeedback, 'err', 'Coordinates received, but maps_url is invalid.');
      }
      this.updateControls();
    }

    resetMapsLink() {
      this.openMapsBtn.href = '#';
      this.openMapsBtn.setAttribute('aria-disabled', 'true');
      this.openMapsBtn.setAttribute('tabindex', '-1');
    }

    /* ---------------- FILE MANAGER ---------------- */
    requestFiles() {
      this.setLcd(this.fileFeedback, 'info', 'Requesting file list…');
      this.showFilesBtn.textContent = 'Loading…';
      if (!this.sendPhoneCommand('files', { action: 'files' })) {
        this.clearPendingState();
        this.setLcd(this.fileFeedback, 'err', 'Check connection and Target Device ID.');
      }
    }

    extractFileNames(raw) {
      if (!raw) return [];

      if (Array.isArray(raw)) {
        return raw
          .map((x) => (typeof x === 'string' ? x : x && (x.name || x.filename || x.file)))
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean);
      }

      if (typeof raw === 'object') {
        const candidate = raw.files ?? raw.fileList ?? raw.items ?? raw.list ?? raw.data;
        if (candidate && candidate !== raw) {
          return this.extractFileNames(candidate);
        }
        return [];
      }

      if (typeof raw === 'string') {
        const cleaned = raw.replace(/^\s*(files|file\s*list)\s*:\s*/i, '').trim();
        if (!cleaned) return [];

        const parts = cleaned.includes('\n') ? cleaned.split(/\r?\n/) : cleaned.split(',');
        return parts
          .map((line) => line.replace(/^\s*[-*•\d.)]+\s*/, '').replace(/^["']|["']$/g, '').trim())
          .filter((line) => line && !/^(files|file\s*list):?$/i.test(line));
      }

      return [];
    }

    applyFiles(raw) {
      const names = this.extractFileNames(raw);
      this.files = names.map((filename) => this.describeFile(filename));
      this.clearPendingState();
      this.setLcd(
        this.fileFeedback,
        'ok',
        this.files.length ? `Found ${this.files.length} file(s).` : 'No files returned.'
      );
    }

    describeFile(filename) {
      const m = filename.toLowerCase().match(/\.([a-z0-9]+)$/);
      const ext = m ? m[1] : '';
      if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp'].includes(ext)) {
        return { filename, icon: '📷', kind: `Image (${ext.toUpperCase()})` };
      }
      if (['mp4', 'mov', 'mkv', 'avi', 'webm', '3gp'].includes(ext)) {
        return { filename, icon: '🎥', kind: `Video (${ext.toUpperCase()})` };
      }
      if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(ext)) {
        return { filename, icon: '🎵', kind: `Audio (${ext.toUpperCase()})` };
      }
      if (['pdf', 'doc', 'docx', 'txt', 'csv', 'json', 'log'].includes(ext)) {
        return { filename, icon: '📄', kind: `Document (${ext.toUpperCase()})` };
      }
      if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
        return { filename, icon: '🗜️', kind: `Archive (${ext.toUpperCase()})` };
      }
      return { filename, icon: '📁', kind: ext ? `${ext.toUpperCase()} File` : 'File' };
    }

    requestDownload(filename) {
      if (/[\r\n]/.test(filename)) {
        this.downloadStates.set(filename, { status: 'error', msg: 'Invalid filename' });
        this.renderFiles();
        this.setLcd(this.fileFeedback, 'err', `Unsupported characters in filename: ${filename}`);
        return;
      }

      const cmd = `download/${filename}`;
      this.pendingDownloadFile = filename;
      this.downloadStates.set(filename, { status: 'loading' });
      this.renderFiles();
      this.setLcd(this.fileFeedback, 'info', `Requesting upload for ${filename}…`);

      const ok = this.sendPhoneCommand(cmd, { action: 'download', filename });
      if (!ok) {
        this.downloadStates.set(filename, { status: 'error', msg: 'Send failed' });
        this.clearPendingState();
      }
    }

    tryHandleUploadResponse(text) {
      const match = text.match(/File uploaded:\s*(\S+)/i);
      if (!match) return false;

      const url = match[1].trim();
      const target = this.pendingDownloadFile || '';
      if (target) {
        this.downloadStates.set(target, { status: 'ready', url });
      }
      this.clearPendingState();
      this.setLcd(this.fileFeedback, 'ok', `Uploaded ${target || 'file'} — download link ready.`);
      return true;
    }

    renderFiles() {
      if (!this.files.length) {
        this.fileListHost.innerHTML =
          '<div class="well-label" style="text-align:center;padding:18px;">No files listed yet. Click <strong>Show All Files</strong>.</div>';
        return;
      }

      const ready = this.authenticated && !this.connecting && this.ws && this.ws.readyState === WebSocket.OPEN;

      this.fileListHost.innerHTML = this.files
        .map((f) => {
          const st = this.downloadStates.get(f.filename);
          const loading = st && st.status === 'loading';
          const linkHtml =
            st && st.status === 'ready' && st.url
              ? `<a class="uploaded-pill" href="${this.esc(st.url)}" target="_blank" rel="noopener noreferrer" download>Download</a>`
              : '';
          const errHtml =
            st && st.status === 'error'
              ? `<span class="cmd-tag" style="color:#fca5a5;">${this.esc(st.msg || 'Failed')}</span>`
              : '';

          return `
            <div class="file-item">
              <div class="file-left">
                <span aria-hidden="true" style="font-size:1.1rem;">${f.icon}</span>
                <div style="min-width:0;">
                  <div class="file-name" title="${this.esc(f.filename)}">${this.esc(f.filename)}</div>
                  <div class="file-kind">${this.esc(f.kind)}</div>
                </div>
              </div>
              <div class="file-right">
                ${linkHtml}
                ${errHtml}
                <button
                  type="button"
                  class="key-btn key-sm"
                  data-file="${this.esc(f.filename)}"
                  aria-label="Download ${this.esc(f.filename)}"
                  title="Download ${this.esc(f.filename)}"
                  ${!ready || loading ? 'disabled' : ''}
                >
                  ${loading ? '…' : '↓'}
                </button>
              </div>
            </div>
          `;
        })
        .join('');
    }

    /* ---------------- QUICK ACTIONS ---------------- */
    renderQuickActions() {
      const ready = this.authenticated && !this.connecting && this.ws && this.ws.readyState === WebSocket.OPEN;
      this.quickActionsHost.innerHTML = QUICK_ACTIONS.map((a) => {
        const busy = this.pendingAction === a.command;
        const extra = a.keyClass ? ` ${a.keyClass}` : '';
        const tag = a.gated ? 'Unverified' : a.command;
        return `
          <button
            type="button"
            class="pad-key${extra}"
            data-id="${this.esc(a.id)}"
            data-cmd="${this.esc(a.command)}"
            ${!ready || busy ? 'disabled' : ''}
          >
            <div class="pad-top">
              <span aria-hidden="true">${a.icon}</span>
              <span class="cmd-tag">${busy ? 'Working…' : this.esc(tag)}</span>
            </div>
            <div class="pad-title">${this.esc(a.label)}</div>
            <div class="pad-desc">${this.esc(a.desc)}</div>
          </button>
        `;
      }).join('');
    }

    handleQuickAction(id, cmd) {
      const spec = QUICK_ACTIONS.find((x) => x.id === id || x.command === cmd);
      if (spec && spec.gated && !VERIFIED_COMMANDS.has(cmd)) {
        this.setLcd(
          this.actionFeedback,
          'err',
          `"${cmd}" is not confirmed in the verified Android command set. Test via Advanced Command Console only if supported.`
        );
        return;
      }
      if (cmd === 'location') return this.requestLocation();
      if (cmd === 'files') return this.requestFiles();

      this.setLcd(this.actionFeedback, 'info', `Sending "${cmd}"…`);
      this.sendPhoneCommand(cmd, { action: cmd });
    }

    renderDeviceInfo(obj) {
      const entries = Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
      if (!entries.length) return;
      this.deviceInfoGrid.innerHTML = entries
        .map(
          ([k, v]) => `
            <div class="well">
              <div class="well-label">${this.esc(String(k))}</div>
              <div class="well-val">${this.esc(String(v))}</div>
            </div>
          `
        )
        .join('');
      this.deviceInfoSection.style.display = 'block';
    }

    /* ---------------- INCOMING MESSAGES ---------------- */
    onMessage(raw) {
      const text = typeof raw === 'string' ? raw : String(raw);
      let msg;
      try {
        msg = JSON.parse(text);
      } catch (_) {
        this.logLine('line-in', `< ${this.clip(text)}`);
        return;
      }

      if (msg && msg.type === 'auth_result') {
        this.connecting = false;
        if (msg.ok) {
          this.authenticated = true;
          this.setLed('connected', 'Connected');
          this.setLcd(this.authFeedback, 'ok', 'Authenticated with Phone Relay.');
          this.logLine('line-sys', '[auth] Authenticated');
        } else {
          this.authenticated = false;
          this.setLed('error', 'Auth Rejected');
          this.setLcd(this.authFeedback, 'err', 'Incorrect password.');
          this.logLine('line-err', '[auth] Rejected');
        }
        this.updateControls();
        return;
      }

      if (msg && msg.type === 'error') {
        const errText = msg.msg || 'Relay error';
        this.logLine('line-err', `< [error] ${errText}`);
        this.setLcd(this.actionFeedback, 'err', errText);
        if (this.pendingAction === 'location') this.setLcd(this.locFeedback, 'err', errText);
        if (this.pendingAction === 'files') this.setLcd(this.fileFeedback, 'err', errText);
        if (this.pendingDownloadFile) {
          this.downloadStates.set(this.pendingDownloadFile, { status: 'error', msg: errText });
        }
        this.clearPendingState();
        return;
      }

      if (msg && msg.type === 'phone_response') {
        if (!this.deviceIdInput.value.trim() && msg.deviceId) {
          this.deviceIdInput.value = String(msg.deviceId);
        }
        this.handlePhonePayload(msg.deviceId, msg.data);
        return;
      }

      this.logLine('line-in', `< ${this.clip(text)}`);
    }

    handlePhonePayload(deviceId, data) {
      if (typeof data === 'string') {
        this.logLine('line-in', `< [${deviceId}] ${this.clip(data)}`);

        if (/File uploaded:\s*/i.test(data) && this.tryHandleUploadResponse(data)) {
          return;
        }

        try {
          const inner = JSON.parse(data);
          this.handlePhonePayload(deviceId, inner);
          return;
        } catch (_) {}

        if (this.pendingAction === 'location') {
          this.applyLocation(data);
          return;
        }

        if (this.pendingAction === 'files') {
          this.applyFiles(data);
          return;
        }

        // Even if pendingAction wasn't matched, still detect obvious location or file list payloads
        if (this.extractCoordinates(data)) {
          this.applyLocation(data);
          return;
        }

        this.clearPendingState();
        this.setLcd(this.actionFeedback, 'ok', data.trim() || 'Response received');
        return;
      }

      if (data && typeof data === 'object') {
        this.logLine('line-in', `< [${deviceId}] ${this.clip(JSON.stringify(data))}`);

        if (this.pendingAction === 'location' || this.extractCoordinates(data)) {
          this.applyLocation(data);
          return;
        }

        const extractedNames = this.extractFileNames(data);
        if (this.pendingAction === 'files' || Array.isArray(data.files) || extractedNames.length > 0) {
          this.applyFiles(data);
          return;
        }

        if (data.type === 'device_info' || data.model || data.batteryLevel !== undefined || data.osVersion) {
          this.renderDeviceInfo(data.data && typeof data.data === 'object' ? data.data : data);
          this.clearPendingState();
          this.setLcd(this.actionFeedback, 'ok', 'Device info updated.');
          return;
        }

        this.clearPendingState();
        this.setLcd(this.actionFeedback, 'ok', 'Structured response received.');
      }
    }

    logLine(cls, text) {
      if (!this.consoleLog) return;
      const div = document.createElement('div');
      div.className = cls;
      div.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
      this.consoleLog.appendChild(div);
      this.consoleLog.scrollTop = this.consoleLog.scrollHeight;
    }

    clip(str) {
      return str.length > 350 ? `${str.slice(0, 350)}… (${str.length} chars)` : str;
    }

    esc(s) {
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    window.relayDeck = new RelayDeck();
  });
})();