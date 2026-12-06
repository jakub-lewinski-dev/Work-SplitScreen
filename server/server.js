const express = require('express');
const http = require('http');
const fs = require('fs');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const OT = require('../client/ot.js');

//----------------------------------------------------------------------------------------//
// KONFIGURACJA
//----------------------------------------------------------------------------------------//

const PORT = Number(process.env.PORT) || 3000;
// Opcjonalny PIN sesji. Gdy ustawiony, każdy klient musi go podać przy łączeniu.
const ACCESS_PIN = process.env.ACCESS_PIN ? String(process.env.ACCESS_PIN) : '';
// Folder z zapisanym stanem (Electron ustawia go na katalog danych użytkownika).
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'workspace.json');

const MAX_FILES = 200;
const MAX_NAME_LENGTH = 100;
const MAX_TEXT_LENGTH = 5 * 1024 * 1024;
const MAX_GRAPH_LENGTH = 200 * 1024;
const MAX_IMAGE_LENGTH = 15 * 1024 * 1024;
const MAX_STROKE_POINTS = 20000;
const MAX_STROKES_PER_FILE = 20000;
const MAX_OP_LOG = 500;
const MAX_MESSAGE_BYTES = 20 * 1024 * 1024; // domyślny limit Socket.io to 1 MB

//----------------------------------------------------------------------------------------//
// SERWER HTTP + SOCKET.IO
//----------------------------------------------------------------------------------------//

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, '../client')));

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: MAX_MESSAGE_BYTES,
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

if (ACCESS_PIN) {
  io.use((socket, next) => {
    const pin = socket.handshake.auth && socket.handshake.auth.pin;
    if (pin === ACCESS_PIN) return next();
    next(new Error('bad-pin'));
  });
}

//----------------------------------------------------------------------------------------//
// STAN PLIKÓW
//----------------------------------------------------------------------------------------//
// files: nazwa -> {
//   type: 'text' | 'paint' | 'graph',
//   content, version, log   (text; graph ma tylko content)
//   strokes, background     (paint)
// }

const files = new Map();

function typeFromName(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.png') return 'paint';
  if (ext === '.graph') return 'graph';
  return 'text';
}

function isValidName(name) {
  return (
    typeof name === 'string' &&
    name === name.trim() &&
    name.length > 0 &&
    name.length <= MAX_NAME_LENGTH &&
    !/[\u0000-\u001f<>:"/\\|?*]/.test(name) &&
    name !== '.' &&
    name !== '..'
  );
}

function makeEntry(fileName, initial = {}) {
  const type = typeFromName(fileName);
  const entry = { type };

  if (type === 'paint') {
    entry.strokes = Array.isArray(initial.strokes) ? initial.strokes : [];
    entry.background = typeof initial.background === 'string' ? initial.background : '';
  } else {
    entry.content = typeof initial.content === 'string' ? initial.content : '';
    entry.version = Number.isInteger(initial.version) ? initial.version : 0;
    entry.log = [];
  }

  return entry;
}

function publicEntry(fileName, entry) {
  const result = { fileName, type: entry.type };
  if (entry.type === 'paint') {
    result.strokes = entry.strokes;
    result.background = entry.background;
  } else {
    result.content = entry.content;
    result.version = entry.version;
  }
  return result;
}

function uniqueName(requestedName) {
  if (!files.has(requestedName)) return requestedName;

  const ext = path.extname(requestedName);
  const base = ext ? requestedName.slice(0, -ext.length) : requestedName;
  let suffix = 2;
  let candidate;

  do {
    candidate = `${base} (${suffix})${ext}`;
    suffix++;
  } while (files.has(candidate));

  return candidate;
}

//----------------------------------------------------------------------------------------//
// ZAPIS NA DYSK
//----------------------------------------------------------------------------------------//

let saveTimer = null;

function loadFromDisk() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;

    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!data || !Array.isArray(data.files)) return;

    for (const item of data.files) {
      if (!item || !isValidName(item.fileName) || files.has(item.fileName)) continue;
      files.set(item.fileName, makeEntry(item.fileName, item));
    }

    console.log(`Wczytano ${files.size} plik(ów) z ${DATA_FILE}`);
  } catch (error) {
    console.error('Nie udało się wczytać zapisanego stanu:', error.message);
  }
}

function saveToDiskNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const data = {
      version: 1,
      files: Array.from(files, ([fileName, entry]) => {
        const item = { fileName };
        if (entry.type === 'paint') {
          item.strokes = entry.strokes;
          item.background = entry.background;
        } else {
          item.content = entry.content;
          item.version = entry.version;
        }
        return item;
      })
    };

    const tmpFile = DATA_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(data));
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (error) {
    console.error('Nie udało się zapisać stanu:', error.message);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveToDiskNow, 1000);
}

loadFromDisk();

//----------------------------------------------------------------------------------------//
// WALIDACJA PAINTA
//----------------------------------------------------------------------------------------//

function cleanStroke(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || raw.id.length > 64) return null;
  if (raw.tool !== 'brush' && raw.tool !== 'eraser') return null;
  if (typeof raw.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(raw.color)) return null;
  if (!Number.isFinite(raw.size) || raw.size < 1 || raw.size > 50) return null;
  if (!Array.isArray(raw.points) || raw.points.length === 0 || raw.points.length > MAX_STROKE_POINTS) return null;

  const points = [];
  for (const point of raw.points) {
    if (
      !Array.isArray(point) ||
      point.length !== 2 ||
      !Number.isFinite(point[0]) ||
      !Number.isFinite(point[1])
    ) {
      return null;
    }
    points.push([point[0], point[1]]);
  }

  return { id: raw.id, tool: raw.tool, color: raw.color, size: raw.size, points };
}

//----------------------------------------------------------------------------------------//
// OBSŁUGA POŁĄCZEŃ
//----------------------------------------------------------------------------------------//

// Każdy handler jest opakowany, aby błędny komunikat nie mógł zatrzymać serwera.
function safe(name, handler) {
  return (...args) => {
    try {
      handler(...args);
    } catch (error) {
      console.error(`Błąd w obsłudze "${name}":`, error.message);
      const maybeAck = args[args.length - 1];
      if (typeof maybeAck === 'function') {
        try { maybeAck(false); } catch (_) { /* ignorujemy */ }
      }
    }
  };
}

function reply(acknowledge, value) {
  if (typeof acknowledge === 'function') acknowledge(value);
}

io.on('connection', (socket) => {
  console.log(`New client connected: ${socket.id}`);

  socket.emit(
    'files-state',
    Array.from(files, ([fileName, entry]) => publicEntry(fileName, entry))
  );

  // --- tworzenie pliku (opcjonalnie z zawartością wczytaną z dysku) ---
  socket.on('open-file', safe('open-file', (payload, acknowledge) => {
    const request = typeof payload === 'string' ? { fileName: payload } : payload;

    if (!request || !isValidName(request.fileName) || files.size >= MAX_FILES) {
      return reply(acknowledge, null);
    }

    const fileName = uniqueName(request.fileName);
    const type = typeFromName(fileName);
    const initial = {};

    if (type === 'text' && typeof request.content === 'string' && request.content.length <= MAX_TEXT_LENGTH) {
      initial.content = request.content;
    } else if (type === 'graph' && typeof request.content === 'string' && request.content.length <= MAX_GRAPH_LENGTH) {
      initial.content = request.content;
    } else if (
      type === 'paint' &&
      typeof request.background === 'string' &&
      request.background.length <= MAX_IMAGE_LENGTH &&
      request.background.startsWith('data:image/')
    ) {
      initial.background = request.background;
    }

    const entry = makeEntry(fileName, initial);
    files.set(fileName, entry);
    scheduleSave();

    const info = publicEntry(fileName, entry);
    socket.broadcast.emit('file-added', info);
    reply(acknowledge, info);
  }));

  // --- tekst: operacje OT ---
  socket.on('text-op', safe('text-op', (message, acknowledge) => {
    if (!message || typeof message.fileName !== 'string') return reply(acknowledge, { error: true });

    const entry = files.get(message.fileName);
    if (!entry || entry.type !== 'text') return reply(acknowledge, { error: true });

    const baseVersion = message.baseVersion;
    const missed = entry.version - baseVersion;

    if (!Number.isInteger(baseVersion) || missed < 0 || missed > entry.log.length) {
      return reply(acknowledge, { resync: true, content: entry.content, version: entry.version });
    }

    let op = message.op;
    if (!op || typeof op.text !== 'string' || !Number.isInteger(op.from) || !Number.isInteger(op.to)) {
      return reply(acknowledge, { error: true });
    }
    op = { from: op.from, to: op.to, text: op.text };

    const concurrent = missed === 0 ? [] : entry.log.slice(entry.log.length - missed);
    for (const earlier of concurrent) {
      op = OT.transformOp(op, earlier, true);
    }

    if (!OT.isValidOp(op, entry.content.length)) {
      return reply(acknowledge, { resync: true, content: entry.content, version: entry.version });
    }

    const newLength = entry.content.length - (op.to - op.from) + op.text.length;
    if (newLength > MAX_TEXT_LENGTH) return reply(acknowledge, { error: true });

    entry.content = OT.applyOp(entry.content, op);
    entry.version++;
    entry.log.push(op);
    if (entry.log.length > MAX_OP_LOG) entry.log.shift();

    socket.broadcast.emit('text-op', { fileName: message.fileName, op, version: entry.version });
    scheduleSave();
    reply(acknowledge, { ok: true, version: entry.version });
  }));

  socket.on('text-state-request', safe('text-state-request', (fileName) => {
    const entry = typeof fileName === 'string' ? files.get(fileName) : null;
    if (!entry || entry.type !== 'text') return;
    socket.emit('text-state', { fileName, content: entry.content, version: entry.version });
  }));

  // --- paint: pociągnięcia pędzla ---
  socket.on('paint-part', safe('paint-part', (message) => {
    if (!message || typeof message.fileName !== 'string') return;
    const entry = files.get(message.fileName);
    if (!entry || entry.type !== 'paint') return;

    const stroke = cleanStroke(message);
    if (!stroke) return;

    socket.broadcast.emit('paint-part', { fileName: message.fileName, ...stroke });
  }));

  socket.on('paint-stroke', safe('paint-stroke', (message) => {
    if (!message || typeof message.fileName !== 'string') return;
    const entry = files.get(message.fileName);
    if (!entry || entry.type !== 'paint') return;
    if (entry.strokes.length >= MAX_STROKES_PER_FILE) return;

    const stroke = cleanStroke(message);
    if (!stroke) return;

    entry.strokes.push(stroke);
    socket.broadcast.emit('paint-stroke', { fileName: message.fileName, ...stroke });
    scheduleSave();
  }));

  // --- wykres: ostatni zapis wygrywa (widok jest wspólny) ---
  socket.on('graph-content-change', safe('graph-content-change', (message) => {
    if (!message || typeof message.fileName !== 'string' || typeof message.content !== 'string') return;
    if (message.content.length > MAX_GRAPH_LENGTH) return;

    const entry = files.get(message.fileName);
    if (!entry || entry.type !== 'graph') return;

    entry.content = message.content;
    socket.broadcast.emit('graph-content-change', { fileName: message.fileName, content: message.content });
    scheduleSave();
  }));

  // --- zmiana nazwy i usuwanie ---
  socket.on('rename-file', safe('rename-file', (message, acknowledge) => {
    if (!message || typeof message !== 'object') return reply(acknowledge, false);

    const { oldName, newName } = message;
    if (
      !isValidName(newName) ||
      typeof oldName !== 'string' ||
      !files.has(oldName) ||
      files.has(newName) ||
      typeFromName(newName) !== typeFromName(oldName)
    ) {
      return reply(acknowledge, false);
    }

    files.set(newName, files.get(oldName));
    files.delete(oldName);
    scheduleSave();

    socket.broadcast.emit('file-renamed', { oldName, newName });
    reply(acknowledge, true);
  }));

  socket.on('delete-file', safe('delete-file', (fileName) => {
    if (typeof fileName !== 'string' || !files.delete(fileName)) return;
    scheduleSave();
    socket.broadcast.emit('file-deleted', fileName);
  }));

  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`);
  });
});

//----------------------------------------------------------------------------------------//
// START / ZAMYKANIE
//----------------------------------------------------------------------------------------//

server.on('error', (error) => {
  console.error('Błąd serwera:', error.message);
});

function start(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      console.log(`LAN Server running on port ${port}${ACCESS_PIN ? ' (wymagany PIN)' : ''}`);
      resolve(server);
    });
  });
}

if (require.main === module || process.versions.electron) {
  start();
}

process.on('exit', saveToDiskNow);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

module.exports = { server, io, files, start, saveToDiskNow };
