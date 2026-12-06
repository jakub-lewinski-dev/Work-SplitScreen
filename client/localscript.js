//----------------------------------------------------------------------------------------//
// STAN APLIKACJI I DRZEWO UKŁADU ORAZ SOCKET.IO
//----------------------------------------------------------------------------------------//

const PAINT_WIDTH = 2000;
const PAINT_HEIGHT = 1400;
const MAX_IMPORT_TEXT_LENGTH = 5 * 1024 * 1024;

const fileContents = {};   // text: zawartość, graph: JSON widoku
const fileTypes = {};      // 'text' | 'paint' | 'graph'
const textSync = {};       // fileName -> { base, ver, inflight, token } (stan synchronizacji OT)
const paintData = {};      // fileName -> { strokes: [], background: '' }
const paintViews = {};     // fileName -> widok otwartego rysunku (rejestruje initPaint)
let layoutTree = null;
let focusRenameHint = null;
const mainContentEl = document.getElementById('main-content');
const filesListEl = document.getElementById('files-list');

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Te same reguły co na serwerze.
function isValidFileName(name) {
    return (
        typeof name === 'string' &&
        name === name.trim() &&
        name.length > 0 &&
        name.length <= 100 &&
        !/[\u0000-\u001f<>:"/\\|?*]/.test(name) &&
        name !== '.' &&
        name !== '..'
    );
}

function sanitizeFileName(name) {
    const cleaned = String(name).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim().slice(0, 100);
    return cleaned || 'plik';
}

function freeFileName(base, extension) {
    let index = 1;
    while (Object.prototype.hasOwnProperty.call(fileTypes, `${base}_${index}${extension}`)) index++;
    return `${base}_${index}${extension}`;
}

// ---- adres serwera ----------------------------------------------------------------------

// Strona otwarta przez http(s) (aplikacja desktopowa albo przeglądarka wpisana na IP hosta)
// łączy się z serwerem, z którego została pobrana.
const ownOrigin = /^https?:$/.test(location.protocol) ? location.origin : 'http://localhost:3000';

function isLocalAddress(url) {
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(url);
}

function getInitialSocketUrl() {
    const stored = localStorage.getItem('lan_socket_url');
    // Stary zapis "localhost" nie ma sensu w przeglądarce otwartej na innym komputerze.
    if (stored && !isLocalAddress(stored)) return stored;
    return ownOrigin;
}

let currentSocketUrl = getInitialSocketUrl();
let socket = null;

function setConnectionStatus(text, color) {
    const statusEl = document.getElementById('connection-status');
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.style.color = color;
}

function initSocketConnection(targetUrl) {
    if (socket) {
        socket.disconnect();
    }

    currentSocketUrl = targetUrl;

    socket = io(targetUrl, {
        reconnectionAttempts: 10,
        timeout: 5000,
        auth: { pin: localStorage.getItem('lan_pin') || '' }
    });

    socket.on('connect', () => {
        if (isLocalAddress(targetUrl)) {
            setConnectionStatus('🟢 Tryb: Host (Lokalny)', '#43b581');
        } else {
            setConnectionStatus(`🌐 Połączono z: ${targetUrl.replace(/^https?:\/\//, '')}`, '#00b0f4');
        }
    });

    socket.on('disconnect', () => {
        // Anulujemy wiadomości zakolejkowane w czasie rozłączenia i unieważniamy
        // oczekujące potwierdzenia; po powrocie serwer wyśle aktualny stan plików.
        socket.sendBuffer = [];
        Object.values(textSync).forEach((state) => {
            state.inflight = null;
            state.token++;
        });
        setConnectionStatus('🟠 Rozłączono, łączenie…', '#faa61a');
    });

    socket.on('connect_error', (error) => {
        if (error && error.message === 'bad-pin') {
            const pin = prompt('Ten serwer wymaga PIN-u. Podaj PIN sesji:');
            if (pin !== null) {
                localStorage.setItem('lan_pin', pin);
                socket.auth = { pin };
                socket.connect();
                return;
            }
            setConnectionStatus('🔒 Wymagany PIN', '#f04747');
            return;
        }
        setConnectionStatus('🔴 Błąd połączenia!', '#f04747');
    });

    socket.on('files-state', applyFilesState);
    socket.on('file-added', (entry) => addSyncedEntry(entry));
    socket.on('text-op', onRemoteTextOp);
    socket.on('text-state', ({ fileName, content, version }) => resetTextState(fileName, content, version));
    socket.on('paint-part', onRemotePaintPart);
    socket.on('paint-stroke', onRemotePaintStroke);

    socket.on('graph-content-change', ({ fileName, content }) => {
        fileContents[fileName] = content;
    });

    socket.on('file-renamed', ({ oldName, newName }) => applyFileRename(oldName, newName));
    socket.on('file-deleted', removeFileEverywhere);
}

// Inicjalizacja połączenia przy starcie
initSocketConnection(currentSocketUrl);

// Podpięcie zdarzeń pod przyciski Host / Join w UI po załadowaniu DOM
document.addEventListener('DOMContentLoaded', () => {
    const btnHost = document.getElementById('btn-mode-host');
    const btnJoin = document.getElementById('btn-mode-join');
    const ipInput = document.getElementById('join-ip-input');

    if (ipInput) {
        ipInput.value = localStorage.getItem('last_joined_ip') || '';
    }

    if (btnHost) {
        btnHost.addEventListener('click', () => {
            localStorage.removeItem('lan_socket_url');
            location.reload(); // panele są związane z poprzednim połączeniem
        });
    }

    if (btnJoin && ipInput) {
        btnJoin.addEventListener('click', () => {
            let rawIp = ipInput.value.trim();
            if (!rawIp) {
                alert('Wpisz IP Hosta (np. 192.168.1.15:3000)');
                return;
            }

            if (!rawIp.startsWith('http://') && !rawIp.startsWith('https://')) {
                rawIp = 'http://' + rawIp;
            }

            if (!rawIp.includes(':', 7)) {
                rawIp += ':3000';
            }

            localStorage.setItem('last_joined_ip', ipInput.value.trim());
            localStorage.setItem('lan_socket_url', rawIp);
            location.reload(); // Odświeżenie aplikacji z nowym połączeniem
        });
    }
});

//----------------------------------------------------------------------------------------//
// ROZWIJANIE MENU NOWEGO ELEMENTU
//----------------------------------------------------------------------------------------//

function toggleNewItemMenu() {
    const menu = document.getElementById('new-item-menu');
    if (menu) menu.classList.toggle('show');
}

function closeNewItemMenu() {
    const menu = document.getElementById('new-item-menu');
    if (menu) menu.classList.remove('show');
}

window.addEventListener('click', (e) => {
    const btn = document.getElementById('new-item-btn');
    const menu = document.getElementById('new-item-menu');
    if (btn && menu && !btn.contains(e.target) && !menu.contains(e.target)) {
        menu.classList.remove('show');
    }
});

//----------------------------------------------------------------------------------------//
// SYNCHRONIZACJA TEKSTU (OT)
//----------------------------------------------------------------------------------------//

function getTextareas(fileName) {
    return Array.from(document.querySelectorAll('.pane-textarea'))
        .filter((textarea) => textarea.dataset.filename === fileName);
}

// Podmienia tekst w otwartych edytorach, zachowując kursor i przewinięcie.
// `op` (opcjonalnie) opisuje zmianę, według której przesuwamy kursor.
function applyTextToEditors(fileName, newText, op) {
    fileContents[fileName] = newText;

    getTextareas(fileName).forEach((textarea) => {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const scrollTop = textarea.scrollTop;
        const scrollLeft = textarea.scrollLeft;

        textarea.value = newText;

        const newStart = op ? OT.mapPos(start, op, 'before') : start;
        const newEnd = op ? OT.mapPos(end, op, 'before') : end;
        textarea.setSelectionRange(Math.min(newStart, newText.length), Math.min(newEnd, newText.length));
        textarea.scrollTop = scrollTop;
        textarea.scrollLeft = scrollLeft;

        if (typeof textarea.refreshHighlighting === 'function') {
            textarea.refreshHighlighting();
        }
    });
}

function initTextSync(fileName, content, version) {
    const previous = textSync[fileName];
    textSync[fileName] = {
        base: content,
        ver: version,
        inflight: null,
        token: previous ? previous.token + 1 : 0
    };
}

// Zastępuje stan pliku wersją z serwera (start, reconnect, wykryta luka w wersjach).
function resetTextState(fileName, content, version) {
    if (fileTypes[fileName] !== 'text') return;

    const previousText = fileContents[fileName] || '';
    initTextSync(fileName, content, version);

    if (previousText !== content) {
        applyTextToEditors(fileName, content, OT.diffOp(previousText, content));
    }
}

function onLocalTextChange(fileName, newValue) {
    fileContents[fileName] = newValue;
    flushText(fileName);
}

// Wysyła zmiany zebrane od ostatniego potwierdzenia. Naraz leci tylko jedna operacja.
function flushText(fileName) {
    const state = textSync[fileName];
    if (!state || state.inflight || !socket || !socket.connected) return;

    const current = fileContents[fileName] || '';
    const op = OT.diffOp(state.base, current);
    if (!op) return;

    state.inflight = op;
    const token = state.token;

    socket.emit('text-op', { fileName, baseVersion: state.ver, op }, (result) => {
        const live = textSync[fileName];
        if (!live || live.token !== token) return; // nieaktualne potwierdzenie

        if (result && result.ok) {
            live.base = OT.applyOp(live.base, live.inflight);
            live.ver = result.version;
            live.inflight = null;
            flushText(fileName);
        } else if (result && result.resync) {
            resetTextState(fileName, result.content, result.version);
        } else {
            live.inflight = null;
            socket.emit('text-state-request', fileName);
        }
    });
}

function onRemoteTextOp({ fileName, op, version }) {
    const state = textSync[fileName];
    if (!state || fileTypes[fileName] !== 'text') return;

    if (version <= state.ver) return;
    if (version !== state.ver + 1) {
        socket.emit('text-state-request', fileName); // przegapiliśmy operację
        return;
    }

    const current = fileContents[fileName] || '';
    const inflight = state.inflight;

    // Stan "potwierdzony + nasza wysłana operacja" i niewysłane jeszcze zmiany lokalne.
    const confirmedPlusInflight = inflight ? OT.applyOp(state.base, inflight) : state.base;
    const unsent = OT.diffOp(confirmedPlusInflight, current);

    state.base = OT.applyOp(state.base, op);
    state.ver = version;

    let remote = op;
    if (inflight) {
        const remoteOverInflight = OT.transformOp(op, inflight, false);
        state.inflight = OT.transformOp(inflight, op, true);
        remote = remoteOverInflight;
    }
    if (unsent) {
        remote = OT.transformOp(remote, unsent, false);
    }

    if (!OT.isValidOp(remote, current.length)) {
        socket.emit('text-state-request', fileName);
        return;
    }

    applyTextToEditors(fileName, OT.applyOp(current, remote), remote);
}

//----------------------------------------------------------------------------------------//
// SYNCHRONIZACJA PAINTA (POCIĄGNIĘCIA)
//----------------------------------------------------------------------------------------//

function onRemotePaintPart(part) {
    const view = paintViews[part.fileName];
    if (view) view.drawRemotePart(part);
}

function onRemotePaintStroke(stroke) {
    const data = paintData[stroke.fileName];
    if (!data) return;

    const { fileName, ...cleanStroke } = stroke;
    data.strokes.push(cleanStroke);

    const view = paintViews[fileName];
    if (view) view.finishRemoteStroke(cleanStroke);
}

function sendPaintPart(fileName, stroke) {
    if (socket && socket.connected) socket.emit('paint-part', { fileName, ...stroke });
}

function sendPaintStroke(fileName, stroke) {
    if (paintData[fileName]) paintData[fileName].strokes.push(stroke);
    if (socket) socket.emit('paint-stroke', { fileName, ...stroke });
}

//----------------------------------------------------------------------------------------//
// TWORZENIE PLIKÓW (LISTA BOCZNA)
//----------------------------------------------------------------------------------------//

function requestCreateFile(fileName, extra = {}) {
    if (!socket) return;

    socket.emit('open-file', { fileName, ...extra }, (entry) => {
        if (!entry) {
            alert('Nie udało się utworzyć pliku (zła nazwa albo osiągnięto limit plików).');
            return;
        }
        addSyncedEntry(entry);
    });
}

function createTextEditorFile() {
    requestCreateFile(freeFileName('Notatka', '.txt'));
    closeNewItemMenu();
}

function createPaintFile() {
    requestCreateFile(freeFileName('Rysunek', '.png'));
    closeNewItemMenu();
}

function createGraphFile() {
    requestCreateFile(freeFileName('Wykres', '.graph'));
    closeNewItemMenu();
}

//----------------------------------------------------------------------------------------//
// OTWIERANIE PLIKÓW Z DYSKU
//----------------------------------------------------------------------------------------//

function imageFileToBackground(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const image = new Image();

        image.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = PAINT_WIDTH;
            canvas.height = PAINT_HEIGHT;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, PAINT_WIDTH, PAINT_HEIGHT);

            const scale = Math.min(1, PAINT_WIDTH / image.width, PAINT_HEIGHT / image.height);
            const width = image.width * scale;
            const height = image.height * scale;
            ctx.drawImage(image, (PAINT_WIDTH - width) / 2, (PAINT_HEIGHT - height) / 2, width, height);

            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/jpeg', 0.9));
        };

        image.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Nie udało się wczytać obrazu'));
        };

        image.src = url;
    });
}

async function importLocalFile(file) {
    const originalName = sanitizeFileName(file.name);
    const dotIndex = originalName.lastIndexOf('.');
    const baseName = dotIndex > 0 ? originalName.slice(0, dotIndex) : originalName;
    const extension = dotIndex > 0 ? originalName.slice(dotIndex).toLowerCase() : '';

    if (file.type.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(extension)) {
        try {
            const background = await imageFileToBackground(file);
            requestCreateFile(`${baseName}.png`, { background });
        } catch (error) {
            alert(`${file.name}: ${error.message}`);
        }
        return;
    }

    if (file.size > MAX_IMPORT_TEXT_LENGTH) {
        alert(`${file.name}: plik jest za duży (maks. 5 MB).`);
        return;
    }

    const content = await file.text();

    if (extension === '.graph') {
        try {
            JSON.parse(content);
        } catch (error) {
            alert(`${file.name}: to nie jest poprawny plik wykresu.`);
            return;
        }
    }

    requestCreateFile(originalName, { content });
}

function openFileFromDisk() {
    closeNewItemMenu();

    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'text/*,image/*,.txt,.md,.js,.json,.html,.css,.csv,.graph';
    input.addEventListener('change', () => {
        Array.from(input.files).forEach((file) => {
            importLocalFile(file).catch((error) => alert(`${file.name}: ${error.message}`));
        });
    });
    input.click();
}

//----------------------------------------------------------------------------------------//
// STAN PLIKÓW OTRZYMANY Z SERWERA
//----------------------------------------------------------------------------------------//

function addSyncedEntry(entry) {
    if (!entry || typeof entry.fileName !== 'string') return;

    const { fileName, type } = entry;
    const existed = Object.prototype.hasOwnProperty.call(fileTypes, fileName);
    fileTypes[fileName] = type;

    if (type === 'text') {
        initTextSync(fileName, entry.content, entry.version);
        if (!existed || fileContents[fileName] !== entry.content) {
            applyTextToEditors(fileName, entry.content, existed ? OT.diffOp(fileContents[fileName] || '', entry.content) : null);
        }
    } else if (type === 'paint') {
        paintData[fileName] = { strokes: entry.strokes || [], background: entry.background || '' };
        fileContents[fileName] = '';
        if (existed && paintViews[fileName]) paintViews[fileName].rebuild();
    } else if (type === 'graph') {
        fileContents[fileName] = entry.content || '';
    }

    addOpenFile(fileName);
}

// Po (ponownym) połączeniu serwer jest źródłem prawdy.
function applyFilesState(entries) {
    const serverNames = new Set(entries.map((entry) => entry.fileName));

    Object.keys(fileTypes).forEach((fileName) => {
        if (!serverNames.has(fileName)) removeFileEverywhere(fileName);
    });

    entries.forEach(addSyncedEntry);
}

function layoutHasFile(fileName) {
    return Boolean(findNodeAndParent(layoutTree, fileName));
}

function moveKey(map, oldName, newName) {
    if (Object.prototype.hasOwnProperty.call(map, oldName)) {
        map[newName] = map[oldName];
        delete map[oldName];
    }
}

function renameFileLocally(oldName, newName) {
    [fileContents, fileTypes, textSync, paintData].forEach((map) => moveKey(map, oldName, newName));

    const fileItem = Array.from(document.querySelectorAll('.file-item'))
        .find((item) => item.dataset.filename === oldName);
    if (fileItem) {
        fileItem.dataset.filename = newName;
        fileItem.querySelector('.file-name').textContent = newName;
    }

    function renameInTree(node) {
        if (!node) return;
        if (node.type === 'leaf' && node.content === oldName) {
            node.content = newName;
        } else if (node.type === 'container') {
            node.children.forEach(renameInTree);
        }
    }

    const wasVisible = layoutHasFile(oldName);
    renameInTree(layoutTree);

    // Odświeżamy ekran tylko wtedy, gdy zmieniony plik jest właśnie wyświetlany.
    if (wasVisible) {
        focusRenameHint = { oldName, newName };
        renderWorkspace();
        focusRenameHint = null;
    }
}

function applyFileRename(oldName, newName) {
    if (!Object.prototype.hasOwnProperty.call(fileTypes, oldName)) return;
    renameFileLocally(oldName, newName);
}

function removeFileEverywhere(fileName) {
    const wasVisible = layoutHasFile(fileName);

    delete fileContents[fileName];
    delete fileTypes[fileName];
    delete textSync[fileName];
    delete paintData[fileName];

    removeFileFromLayout(fileName);

    const fileItem = Array.from(document.querySelectorAll('.file-item'))
        .find((item) => item.dataset.filename === fileName);
    if (fileItem) fileItem.remove();

    if (wasVisible) renderWorkspace();
}

function addOpenFile(fileName) {
    const filesList = document.getElementById('files-list');
    if (!filesList) return;
    if (Array.from(filesList.children).some((item) => item.dataset.filename === fileName)) return;

    const li = document.createElement('li');
    li.className = 'file-item';
    li.dataset.filename = fileName;
    li.draggable = true;
    li.innerHTML = `
        <span class="file-name" title="Kliknij dwukrotnie, aby zmienić nazwę"></span>
        <div class="file-actions">
            <button class="rename-file" title="Zmień nazwę">✏️</button>
            <button class="save-file" title="Zapisz na dysku">💾</button>
            <button class="close-file" title="Usuń plik (dla wszystkich)">🗑️</button>
        </div>
    `;
    li.querySelector('.file-name').textContent = fileName;

    li.addEventListener('dragstart', (e) => {
        if (li.querySelector('.file-name').isContentEditable) {
            e.preventDefault();
            return;
        }
        e.dataTransfer.setData('text/plain', li.dataset.filename);
    });

    filesList.appendChild(li);
    updateActiveHighlights();
}

//----------------------------------------------------------------------------------------//
// LOGIKA ZARZĄDZANIA DRZEWEM I LIMITAMI SIATKI (MAX 2x2)
//----------------------------------------------------------------------------------------//

function findNodeAndParent(tree, fileName, parent = null, childIndex = -1) {
    if (!tree) return null;

    if (tree.type === 'leaf' && tree.content === fileName) {
        return { node: tree, parent, childIndex };
    }

    if (tree.type === 'container') {
        for (let i = 0; i < tree.children.length; i++) {
            const result = findNodeAndParent(tree.children[i], fileName, tree, i);
            if (result) return result;
        }
    }

    return null;
}

function canSplit(targetFileName, position) {
    if (!layoutTree) return false;
    if (layoutTree.type === 'leaf') return true;

    const found = findNodeAndParent(layoutTree, targetFileName);
    if (!found) return false;

    const { parent } = found;

    if (layoutTree.direction === 'row') {
        if (position === 'left' || position === 'right') return false;
        if (position === 'top' || position === 'bottom') return parent === layoutTree;
    }

    if (layoutTree.direction === 'column') {
        if (position === 'top' || position === 'bottom') return false;
        if (position === 'left' || position === 'right') return parent === layoutTree;
    }

    return false;
}

function removeFileFromLayout(fileName) {
    const found = findNodeAndParent(layoutTree, fileName);
    if (!found) return;

    const { node, parent, childIndex } = found;

    if (!parent) {
        layoutTree = null;
    } else {
        const siblingIndex = childIndex === 0 ? 1 : 0;
        const siblingNode = parent.children[siblingIndex];

        parent.type = siblingNode.type;
        parent.content = siblingNode.content;
        parent.direction = siblingNode.direction;
        parent.children = siblingNode.children;
        parent.splitRatio = 0.5;
    }
}

function handleDropOnPane(targetFileName, draggedFileName, position) {
    if (targetFileName === draggedFileName) return;

    removeFileFromLayout(draggedFileName);

    const found = findNodeAndParent(layoutTree, targetFileName);
    if (!found) return;

    const { node } = found;

    if (position === 'center') {
        node.content = draggedFileName;
    } else {
        if (!canSplit(targetFileName, position)) return;

        const originalContent = node.content;
        node.type = 'container';
        node.content = null;
        node.splitRatio = 0.5;

        const draggedLeaf = { type: 'leaf', content: draggedFileName };
        const originalLeaf = { type: 'leaf', content: originalContent };

        if (position === 'left') {
            node.direction = 'row';
            node.children = [draggedLeaf, originalLeaf];
        } else if (position === 'right') {
            node.direction = 'row';
            node.children = [originalLeaf, draggedLeaf];
        } else if (position === 'top') {
            node.direction = 'column';
            node.children = [draggedLeaf, originalLeaf];
        } else if (position === 'bottom') {
            node.direction = 'column';
            node.children = [originalLeaf, draggedLeaf];
        }
    }

    renderWorkspace();
}

//----------------------------------------------------------------------------------------//
// RENDEROWANIE OBSZARU ROBOCZEGO Z SUWAKAMI
//----------------------------------------------------------------------------------------//

function registerPaneCleanup(pane, fn) {
    if (!pane._cleanups) pane._cleanups = [];
    pane._cleanups.push(fn);
}

// Zwalnia nasłuchiwacze, obserwatory i animacje paneli, zanim zostaną usunięte z DOM.
function cleanupPanes(root) {
    root.querySelectorAll('.editor-pane').forEach((pane) => {
        (pane._cleanups || []).forEach((fn) => {
            try { fn(); } catch (error) { console.error(error); }
        });
        pane._cleanups = [];
    });
}

function captureEditorFocus() {
    const el = document.activeElement;
    if (!el || !el.classList || !el.classList.contains('pane-textarea')) return null;

    return {
        fileName: el.dataset.filename,
        start: el.selectionStart,
        end: el.selectionEnd,
        scrollTop: el.scrollTop,
        scrollLeft: el.scrollLeft
    };
}

function restoreEditorFocus(saved) {
    if (!saved) return;

    const fileName = focusRenameHint && focusRenameHint.oldName === saved.fileName
        ? focusRenameHint.newName
        : saved.fileName;
    const textarea = getTextareas(fileName)[0];
    if (!textarea) return;

    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(saved.start, saved.end);
    textarea.scrollTop = saved.scrollTop;
    textarea.scrollLeft = saved.scrollLeft;
}

function renderWorkspace() {
    const mainContent = document.getElementById('main-content');
    if (!mainContent) return;

    const savedFocus = captureEditorFocus();
    cleanupPanes(mainContent);
    mainContent.innerHTML = '';

    if (!layoutTree) {
        mainContent.innerHTML = `
            <div class="empty-state" style="margin: auto; color: #8e9297; text-align: center; height: 100%; display: flex; align-items: center; justify-content: center;">
                <p>Przeciągnij plik z bocznej listy na ekran, aby rozpocząć pracę.</p>
            </div>
        `;
        updateActiveHighlights();
        return;
    }

    const workspaceElement = renderNode(layoutTree);
    mainContent.appendChild(workspaceElement);
    updateActiveHighlights();
    restoreEditorFocus(savedFocus);
}

function renderNode(node) {
    if (node.type === 'leaf') {
        return createPaneElement(node.content);
    }

    if (node.type === 'container') {
        const container = document.createElement('div');
        container.style.display = 'flex';
        container.style.flex = '1';
        container.style.width = '100%';
        container.style.height = '100%';
        container.style.position = 'relative';
        container.style.overflow = 'hidden';

        const isRow = node.direction === 'row';
        container.style.flexDirection = isRow ? 'row' : 'column';

        if (node.splitRatio === undefined) node.splitRatio = 0.5;

        const child1El = renderNode(node.children[0]);
        const child2El = renderNode(node.children[1]);

        const p1 = (node.splitRatio * 100).toFixed(2) + '%';
        const p2 = ((1 - node.splitRatio) * 100).toFixed(2) + '%';

        child1El.style.flex = `0 0 ${p1}`;
        child2El.style.flex = `0 0 ${p2}`;

        const splitter = document.createElement('div');
        splitter.className = 'workspace-splitter';
        splitter.style.zIndex = '10';

        if (isRow) {
            splitter.style.width = '8px';
            splitter.style.height = '100%';
            splitter.style.cursor = 'col-resize';
            splitter.style.marginLeft = '-4px';
            splitter.style.marginRight = '-4px';
        } else {
            splitter.style.width = '100%';
            splitter.style.height = '8px';
            splitter.style.cursor = 'row-resize';
            splitter.style.marginTop = '-4px';
            splitter.style.marginBottom = '-4px';
        }

        splitter.addEventListener('mousedown', (e) => {
            e.preventDefault();

            const rect = container.getBoundingClientRect();
            const totalWidth = rect.width;
            const totalHeight = rect.height;

            function onMouseMove(moveEvent) {
                let newRatio = node.splitRatio;

                if (isRow) {
                    let currentX = moveEvent.clientX - rect.left;
                    newRatio = currentX / totalWidth;
                } else {
                    let currentY = moveEvent.clientY - rect.top;
                    newRatio = currentY / totalHeight;
                }

                if (newRatio < 0.15) newRatio = 0.15;
                if (newRatio > 0.85) newRatio = 0.85;

                node.splitRatio = newRatio;

                const newP1 = (node.splitRatio * 100).toFixed(2) + '%';
                const newP2 = ((1 - node.splitRatio) * 100).toFixed(2) + '%';

                child1El.style.flex = `0 0 ${newP1}`;
                child2El.style.flex = `0 0 ${newP2}`;
            }

            function onMouseUp() {
                window.removeEventListener('mousemove', onMouseMove);
                window.removeEventListener('mouseup', onMouseUp);
            }

            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        });

        container.appendChild(child1El);
        container.appendChild(splitter);
        container.appendChild(child2El);

        return container;
    }
}

function createPaneElement(fileName) {
    const type = fileTypes[fileName] || 'text';

    const pane = document.createElement('div');
    pane.className = 'editor-pane';
    pane.style.display = 'flex';
    pane.style.flexDirection = 'column';
    pane.style.height = '100%';
    pane.style.border = '1px solid #202225';
    pane.style.overflow = 'hidden';
    pane.style.boxSizing = 'border-box';

    let innerContent = '';
    let icon = '🗂️';

    if (type === 'paint') {
        icon = '🎨';
    } else if (type === 'graph') {
        icon = '📈';
    }
    if (type === 'text') {
        innerContent = `<textarea class="pane-textarea" spellcheck="false"></textarea>`;
    } else if (type === 'paint') {
        innerContent = `
            <div class="paint-canvas-container" style="flex: 1; display: flex; align-items: center; justify-content: center; background-color: #36393f; overflow: auto; position: relative;">
                <!-- Tutaj JavaScript wstrzyknie canvas -->
            </div>
        `;
    } else if (type === 'graph') {
        innerContent = `
            <div class="graph-container"
                style="flex: 1; min-height: 0; overflow: hidden;">
            </div>
        `;
    }

    pane.innerHTML = `
        <div class="editor-top-bar" style="display: flex; justify-content: space-between; align-items: center; padding: 10px 16px; background-color: #2f3136; border-bottom: 1px solid #202225; font-size: 14px; font-weight: bold; color: #dcddde;">
            <span class="pane-title"></span>
            <div style="display: flex; gap: 6px; align-items: center;">
                <button class="maximize-pane-btn" title="Ustaw na pełny ekran" style="background: transparent; border: none; color: #8e9297; cursor: pointer; font-size: 13px; padding: 2px 6px; border-radius: 4px;">▢</button>
                <button class="close-pane-btn" title="Zamknij ten panel" style="background: transparent; border: none; color: #8e9297; cursor: pointer; font-size: 14px; padding: 2px 6px; border-radius: 4px;">✕</button>
            </div>
        </div>
        ${innerContent}
    `;
    pane.querySelector('.pane-title').textContent = `${icon} ${fileName}`;

    if (type === 'text') {
        const textarea = pane.querySelector('.pane-textarea');
        textarea.dataset.filename = fileName;
        textarea.value = fileContents[fileName] || "";
        initHighlighting(pane, textarea);

        textarea.addEventListener('input', (e) => {
            onLocalTextChange(fileName, e.target.value);
        });
    } else if (type === 'paint') {
        initPaint(pane, fileName);
    } else if (type === 'graph') {
        initGraph(pane, fileName);
    }

    pane.querySelector('.maximize-pane-btn').addEventListener('click', () => {
        layoutTree = { type: 'leaf', content: fileName };
        renderWorkspace();
    });

    pane.querySelector('.close-pane-btn').addEventListener('click', () => {
        removeFileFromLayout(fileName);
        renderWorkspace();
    });

    pane.addEventListener('dragover', (e) => e.preventDefault());
    pane.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const draggedFileName = e.dataTransfer.getData('text/plain');
        if (!draggedFileName) return;

        const rect = pane.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const w = rect.width;
        const h = rect.height;
        const edgeRatio = 0.25;

        let position = 'center';

        if (x < w * edgeRatio) position = 'left';
        else if (x > w * (1 - edgeRatio)) position = 'right';
        else if (y < h * edgeRatio) position = 'top';
        else if (y > h * (1 - edgeRatio)) position = 'bottom';

        handleDropOnPane(fileName, draggedFileName, position);
    });

    return pane;
}

if (mainContentEl) {
    mainContentEl.addEventListener('dragover', (e) => e.preventDefault());
    mainContentEl.addEventListener('drop', (e) => {
        e.preventDefault();

        if (!layoutTree) {
            const draggedFileName = e.dataTransfer.getData('text/plain');

            if (draggedFileName) {
                layoutTree = { type: 'leaf', content: draggedFileName };
                renderWorkspace();
            }
        }
    });
}

//----------------------------------------------------------------------------------------//
// OBSŁUGA KLIKNIĘĆ NA LIŚCIE PLIKÓW
//----------------------------------------------------------------------------------------//

if (filesListEl) {
    filesListEl.addEventListener('dblclick', (e) => {
        if (e.target.classList.contains('file-name')) {
            const fileItem = e.target.closest('.file-item');
            startRenaming(fileItem);
        }
    });

    filesListEl.addEventListener('click', (e) => {
        if (e.target.isContentEditable) return;

        const fileItem = e.target.closest('.file-item');
        if (!fileItem) return;

        const fileName = fileItem.dataset.filename;

        if (e.target.classList.contains('rename-file') || e.target.closest('.rename-file')) {
            startRenaming(fileItem);
            return;
        }

        if (e.target.classList.contains('save-file') || e.target.closest('.save-file')) {
            saveFileToDisk(fileName);
            return;
        }

        if (e.target.classList.contains('close-file') || e.target.closest('.close-file')) {
            if (!confirm(`Usunąć plik "${fileName}" dla wszystkich uczestników?\nTej operacji nie można cofnąć.`)) {
                return;
            }

            removeFileEverywhere(fileName);
            if (socket) {
                socket.emit('delete-file', fileName);
            }
            return;
        }
    });
}

function startRenaming(fileItem) {
    const nameSpan = fileItem.querySelector('.file-name');
    const oldName = fileItem.dataset.filename;

    if (nameSpan.isContentEditable) return;

    nameSpan.contentEditable = true;
    nameSpan.focus();

    const range = document.createRange();
    range.selectNodeContents(nameSpan);

    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    function onKeyDown(e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            nameSpan.blur();
        } else if (e.key === 'Escape') {
            cancelRenaming();
        }
    }

    function finishRenaming() {
        cleanup();

        const newName = nameSpan.textContent.trim();

        if (newName && newName !== oldName) {
            if (fileContents.hasOwnProperty(newName)) {
                alert('Plik o takiej nazwie już istnieje!');
                nameSpan.textContent = oldName;
            } else {
                // Jeśli jesteśmy połączeni z serwerem, wysyłamy żądanie zmiany nazwy
                if (socket) {
                    socket.emit('rename-file', { oldName, newName }, (success) => {
                        if (success) {
                            // Jeśli serwer zatwierdził zmianę, aktualizujemy stan lokalny
                            applyFileRenameLocal(oldName, newName);
                        } else {
                            alert('Serwer odrzucił zmianę nazwy (plik o tej nazwie już istnieje).');
                            nameSpan.textContent = oldName;
                        }
                    });
                } else {
                    // Tryb offline / bez socketa
                    applyFileRenameLocal(oldName, newName);
                }
            }
        } else {
            nameSpan.textContent = oldName;
        }
    }

    function applyFileRenameLocal(oldName, newName) {
        fileContents[newName] = fileContents[oldName];
        delete fileContents[oldName];

        fileTypes[newName] = fileTypes[oldName];
        delete fileTypes[oldName];

        fileItem.dataset.filename = newName;

        function renameInTree(node) {
            if (!node) return;

            if (node.type === 'leaf' && node.content === oldName) {
                node.content = newName;
            } else if (node.type === 'container') {
                renameInTree(node.children[0]);
                renameInTree(node.children[1]);
            }
        }

        renameInTree(layoutTree);
        renderWorkspace();
    }

    function cancelRenaming() {
        cleanup();
        nameSpan.textContent = oldName;
    }

    function cleanup() {
        nameSpan.contentEditable = false;
        nameSpan.removeEventListener('keydown', onKeyDown);
        nameSpan.removeEventListener('blur', finishRenaming);
        window.getSelection().removeAllRanges();
    }

    nameSpan.addEventListener('keydown', onKeyDown);
    nameSpan.addEventListener('blur', finishRenaming);

    function cancelRenaming() {
        cleanup();
        nameSpan.textContent = oldName;
    }

    function cleanup() {
        nameSpan.contentEditable = false;
        nameSpan.removeEventListener('keydown', onKeyDown);
        nameSpan.removeEventListener('blur', finishRenaming);
        window.getSelection().removeAllRanges();
    }

    nameSpan.addEventListener('keydown', onKeyDown);
    nameSpan.addEventListener('blur', finishRenaming);
}

function updateActiveHighlights() {
    function getActiveFiles(node, set = new Set()) {
        if (!node) return set;

        if (node.type === 'leaf') set.add(node.content);

        if (node.type === 'container') {
            getActiveFiles(node.children[0], set);
            getActiveFiles(node.children[1], set);
        }

        return set;
    }

    const activeFiles = getActiveFiles(layoutTree);

    document.querySelectorAll('.file-item').forEach(item => {
        const name = item.dataset.filename;

        if (activeFiles.has(name)) {
            item.classList.add('active');
        } else {
            item.classList.remove('active');
        }
    });
}

//----------------------------------------------------------------------------------------//
// RYSUNKI: RYSOWANIE POCIĄGNIĘĆ I EKSPORT DO PNG
//----------------------------------------------------------------------------------------//

function paintDrawPoints(ctx, stroke, points) {
    if (!points || points.length === 0) return;

    const color = stroke.tool === 'eraser' ? '#ffffff' : stroke.color;

    if (points.length === 1) {
        ctx.beginPath();
        ctx.arc(points[0][0], points[0][1], stroke.size / 2, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        return;
    }

    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) {
        ctx.lineTo(points[i][0], points[i][1]);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = stroke.size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
}

// Składa gotowy obraz z tła i pociągnięć (działa także dla rysunków, które nie są otwarte).
async function renderPaintToBlob(fileName) {
    const data = paintData[fileName] || { strokes: [], background: '' };

    const canvas = document.createElement('canvas');
    canvas.width = PAINT_WIDTH;
    canvas.height = PAINT_HEIGHT;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (data.background) {
        await new Promise((resolve) => {
            const image = new Image();
            image.onload = () => {
                ctx.drawImage(image, 0, 0);
                resolve();
            };
            image.onerror = resolve;
            image.src = data.background;
        });
    }

    data.strokes.forEach((stroke) => paintDrawPoints(ctx, stroke, stroke.points));

    return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

//----------------------------------------------------------------------------------------//
// FUNKCJA ZAPISU PLIKU NA DYSK (Tekst + Paint + Wykres)
//----------------------------------------------------------------------------------------//

async function saveFileToDisk(fileName) {
    const type = fileTypes[fileName];
    const isPaint = type === 'paint';

    const suggestedName = isPaint && !fileName.toLowerCase().endsWith('.png')
        ? fileName + '.png'
        : fileName;

    const blob = isPaint
        ? await renderPaintToBlob(fileName)
        : new Blob([fileContents[fileName] || ''], { type: 'text/plain;charset=utf-8' });

    if (!blob) {
        alert('Nie udało się przygotować pliku do zapisu.');
        return;
    }

    if ('showSaveFilePicker' in window) {
        try {
            const options = isPaint
                ? {
                    suggestedName,
                    types: [{
                        description: 'Obraz PNG',
                        accept: { 'image/png': ['.png'] }
                    }]
                }
                : {
                    suggestedName,
                    types: [{
                        description: 'Pliki tekstowe',
                        accept: {
                            'text/plain': ['.txt', '.js', '.html', '.md', '.graph']
                        }
                    }]
                };

            const handle = await window.showSaveFilePicker(options);
            const writable = await handle.createWritable();

            await writable.write(blob);
            await writable.close();

            return;
        } catch (err) {
            if (err.name === 'AbortError') return;

            console.error('Błąd zapisu pliku:', err);
        }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');

    a.href = url;
    a.download = suggestedName;

    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

//----------------------------------------------------------------------------------------//
// INICJALIZACJA EDYTORA GRAFICZNEGO (ZOOM + PAN + RYSOWANIE)
//----------------------------------------------------------------------------------------//

function initPaint(pane, fileName) {
    const container = pane.querySelector('.paint-canvas-container');
    if (!container) return;

    container.style.position = 'relative';
    container.style.overflow = 'hidden';

    container.innerHTML = `
        <canvas class="pane-canvas" style="
            background: #36393f;
            cursor: crosshair;
            width: 100%;
            height: 100%;
            display: block;
            position: absolute;
            inset: 0;
            touch-action: none;
            -webkit-touch-callout: none;
            -webkit-user-select: none;
            user-select: none;
        "></canvas>

        <div class="paint-toolbar" style="
            position: absolute;
            bottom: 10px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 10;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-wrap: wrap;
            gap: 8px;
            max-width: calc(100% - 20px);
            padding: 10px 12px;
            background: #202225;
            border: 1px solid #484b52;
            border-radius: 10px;
            color: #ffffff;
            font: 13px Arial, sans-serif;
            box-sizing: border-box;
        ">
            <div class="paint-colors" style="
                display: flex;
                align-items: center;
                justify-content: center;
                flex-wrap: wrap;
                gap: 5px;
            ">
                <button type="button" data-color="#000000" title="Czarny"></button>
                <button type="button" data-color="#ffffff" title="Biały"></button>
                <button type="button" data-color="#ff0000" title="Czerwony"></button>
                <button type="button" data-color="#ff8800" title="Pomarańczowy"></button>
                <button type="button" data-color="#ffff00" title="Żółty"></button>
                <button type="button" data-color="#00cc44" title="Zielony"></button>
                <button type="button" data-color="#00ccff" title="Błękitny"></button>
                <button type="button" data-color="#0066ff" title="Niebieski"></button>
                <button type="button" data-color="#8800ff" title="Fioletowy"></button>
                <button type="button" data-color="#ff66cc" title="Różowy"></button>
                <button type="button" data-color="#964b00" title="Brązowy"></button>
                <button type="button" data-color="#808080" title="Szary"></button>
            </div>

            <input type="color" class="paint-color-picker"
                value="#000000" title="Wybierz dowolny kolor"
                style="
                    width: 30px;
                    height: 30px;
                    padding: 2px;
                    cursor: pointer;
                    border: 1px solid #666;
                    border-radius: 5px;
                    background: #36393f;
                ">

            <div style="width: 1px; height: 25px; background: #484b52;"></div>

            <button type="button" class="paint-tool-brush"
                title="Pędzel" style="
                    padding: 7px 10px;
                    cursor: pointer;
                    border: 1px solid #5865f2;
                    border-radius: 5px;
                    background: #5865f2;
                    color: white;
                ">✎ Pędzel</button>

            <button type="button" class="paint-tool-eraser"
                title="Gumka" style="
                    padding: 7px 10px;
                    cursor: pointer;
                    border: 1px solid #484b52;
                    border-radius: 5px;
                    background: #36393f;
                    color: white;
                ">▱ Gumka</button>

            <div style="width: 1px; height: 25px; background: #484b52;"></div>

            <button type="button" class="paint-size-minus"
                title="Zmniejsz pędzel" style="
                    width: 28px;
                    height: 28px;
                    cursor: pointer;
                    border: 1px solid #484b52;
                    border-radius: 5px;
                    background: #36393f;
                    color: white;
                    font-size: 18px;
                ">−</button>

            <input type="range" class="paint-size-slider"
                min="1" max="50" value="2" step="1"
                title="Rozmiar narzędzia"
                style="width: 85px; cursor: pointer;">

            <button type="button" class="paint-size-plus"
                title="Zwiększ pędzel" style="
                    width: 28px;
                    height: 28px;
                    cursor: pointer;
                    border: 1px solid #484b52;
                    border-radius: 5px;
                    background: #36393f;
                    color: white;
                    font-size: 18px;
                ">+</button>

            <span class="paint-size-label"
                style="min-width: 35px; text-align: center;">2 px</span>
        </div>
    `;

    const canvas = container.querySelector('.pane-canvas');
    const ctx = canvas.getContext('2d');

    const toolbar = container.querySelector('.paint-toolbar');
    const colorButtons = toolbar.querySelectorAll('[data-color]');
    const colorPicker = toolbar.querySelector('.paint-color-picker');
    const brushButton = toolbar.querySelector('.paint-tool-brush');
    const eraserButton = toolbar.querySelector('.paint-tool-eraser');
    const sizeSlider = toolbar.querySelector('.paint-size-slider');
    const sizeMinus = toolbar.querySelector('.paint-size-minus');
    const sizePlus = toolbar.querySelector('.paint-size-plus');
    const sizeLabel = toolbar.querySelector('.paint-size-label');

    canvas.width = container.clientWidth || 800;
    canvas.height = container.clientHeight || 600;

    const bufferCanvas = document.createElement('canvas');
    bufferCanvas.width = PAINT_WIDTH;
    bufferCanvas.height = PAINT_HEIGHT;

    const bufferCtx = bufferCanvas.getContext('2d');

    bufferCtx.fillStyle = '#ffffff';
    bufferCtx.fillRect(0, 0, bufferCanvas.width, bufferCanvas.height);

    // Rysunek = obraz tła (opcjonalny) + lista pociągnięć. Dzięki temu równoczesne rysowanie
    // przez kilka osób nie nadpisuje cudzych linii, a wiadomości są małe.
    let backgroundImage = null;
    let backgroundSrc = '';

    function rebuild() {
        const data = paintData[fileName] || { strokes: [], background: '' };

        function paintAll() {
            bufferCtx.fillStyle = '#ffffff';
            bufferCtx.fillRect(0, 0, bufferCanvas.width, bufferCanvas.height);

            if (backgroundImage && backgroundSrc === data.background) {
                bufferCtx.drawImage(backgroundImage, 0, 0);
            }

            data.strokes.forEach((stroke) => paintDrawPoints(bufferCtx, stroke, stroke.points));
            redraw();
        }

        if (data.background && backgroundSrc !== data.background) {
            const image = new Image();
            image.onload = () => {
                backgroundImage = image;
                backgroundSrc = data.background;
                paintAll();
            };
            image.src = data.background;
        }

        paintAll();
    }

    // Cudze pociągnięcia: najpierw częściowe (na żywo), na końcu kompletne.
    const remoteLiveStrokes = new Set();

    const paintView = {
        rebuild,
        drawRemotePart(part) {
            remoteLiveStrokes.add(part.id);
            paintDrawPoints(bufferCtx, part, part.points);
            redraw();
        },
        finishRemoteStroke(stroke) {
            if (remoteLiveStrokes.delete(stroke.id)) return; // już narysowane na żywo
            paintDrawPoints(bufferCtx, stroke, stroke.points);
            redraw();
        }
    };

    paintViews[fileName] = paintView;

    let scale = 1;
    let offsetX = (canvas.width - bufferCanvas.width) / 2;
    let offsetY = (canvas.height - bufferCanvas.height) / 2;

    let isDrawing = false;
    let isPanning = false;

    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;

    let brushColor = '#000000';
    let brushSize = 2;
    let activeTool = 'brush';

    function updateToolbar() {
        colorButtons.forEach(button => {
            const selected = button.dataset.color === brushColor;

            button.style.width = '21px';
            button.style.height = '21px';
            button.style.padding = '0';
            button.style.cursor = 'pointer';
            button.style.borderRadius = '50%';
            button.style.background = button.dataset.color;
            button.style.border = selected
                ? '3px solid #5865f2'
                : '2px solid #777';
            button.style.boxShadow = selected
                ? '0 0 0 1px white'
                : 'none';
        });

        colorPicker.value = brushColor;

        brushButton.style.background =
            activeTool === 'brush' ? '#5865f2' : '#36393f';

        brushButton.style.borderColor =
            activeTool === 'brush' ? '#5865f2' : '#484b52';

        eraserButton.style.background =
            activeTool === 'eraser' ? '#5865f2' : '#36393f';

        eraserButton.style.borderColor =
            activeTool === 'eraser' ? '#5865f2' : '#484b52';

        sizeSlider.value = brushSize;
        sizeLabel.textContent = `${brushSize} px`;
    }

    const MAX_POINTS_PER_STROKE = 5000;
    const PART_INTERVAL_MS = 50;

    let currentStroke = null;
    let sentPointCount = 0;
    let lastPartTime = 0;

    function newStrokeId() {
        return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    }

    function beginStroke() {
        currentStroke = {
            id: newStrokeId(),
            tool: activeTool,
            color: brushColor,
            size: brushSize,
            points: []
        };
        sentPointCount = 0;
        lastPartTime = 0;
    }

    function sendStrokePart() {
        if (!currentStroke || currentStroke.points.length <= sentPointCount) return;

        const from = Math.max(0, sentPointCount - 1); // nakładamy jeden punkt dla ciągłości linii
        sendPaintPart(fileName, {
            id: currentStroke.id,
            tool: currentStroke.tool,
            color: currentStroke.color,
            size: currentStroke.size,
            points: currentStroke.points.slice(from)
        });
        sentPointCount = currentStroke.points.length;
        lastPartTime = performance.now();
    }

    function endStroke() {
        if (!currentStroke) return;

        const stroke = currentStroke;
        currentStroke = null;

        if (stroke.points.length > 0) {
            sendPaintStroke(fileName, stroke);
        }
    }

    function redraw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        ctx.save();
        ctx.translate(offsetX, offsetY);
        ctx.scale(scale, scale);
        ctx.drawImage(bufferCanvas, 0, 0);
        ctx.restore();
    }

    colorButtons.forEach(button => {
        button.addEventListener('click', () => {
            brushColor = button.dataset.color;
            activeTool = 'brush';
            updateToolbar();
        });
    });

    colorPicker.addEventListener('input', () => {
        brushColor = colorPicker.value;
        activeTool = 'brush';
        updateToolbar();
    });

    brushButton.addEventListener('click', () => {
        activeTool = 'brush';
        updateToolbar();
    });

    eraserButton.addEventListener('click', () => {
        activeTool = 'eraser';
        updateToolbar();
    });

    function setBrushSize(size) {
        brushSize = Math.max(1, Math.min(50, size));
        updateToolbar();
    }

    sizeMinus.addEventListener('click', () => {
        setBrushSize(brushSize - 1);
    });

    sizePlus.addEventListener('click', () => {
        setBrushSize(brushSize + 1);
    });

    sizeSlider.addEventListener('input', () => {
        setBrushSize(Number(sizeSlider.value));
    });

    updateToolbar();

    const resizeObserver = new ResizeObserver(() => {
        if (!container.clientWidth || !container.clientHeight) return;

        const oldWidth = canvas.width;
        const oldHeight = canvas.height;

        const centerX = (oldWidth / 2 - offsetX) / scale;
        const centerY = (oldHeight / 2 - offsetY) / scale;

        canvas.width = container.clientWidth;
        canvas.height = container.clientHeight;

        offsetX = canvas.width / 2 - centerX * scale;
        offsetY = canvas.height / 2 - centerY * scale;

        redraw();
    });

    resizeObserver.observe(container);

    rebuild();

    registerPaneCleanup(pane, () => {
        resizeObserver.disconnect();
        if (paintViews[fileName] === paintView) delete paintViews[fileName];
    });

    canvas.addEventListener('contextmenu', e => {
        e.preventDefault();
    });

    let activePointerId = null;
    let pointerToolBeforeTemporaryEraser = null;

    function getCanvasPoint(e) {
        const rect = canvas.getBoundingClientRect();
        return {
            canvasX: (e.clientX - rect.left) * (canvas.width / rect.width),
            canvasY: (e.clientY - rect.top) * (canvas.height / rect.height)
        };
    }

    function drawPointerPoint(e) {
        const { canvasX, canvasY } = getCanvasPoint(e);
        const bufferX = (canvasX - offsetX) / scale;
        const bufferY = (canvasY - offsetY) / scale;

        if (
            bufferX < 0 ||
            bufferY < 0 ||
            bufferX >= bufferCanvas.width ||
            bufferY >= bufferCanvas.height
        ) {
            return;
        }

        if (!currentStroke) beginStroke();

        const point = [Math.round(bufferX * 10) / 10, Math.round(bufferY * 10) / 10];
        const previous = currentStroke.points[currentStroke.points.length - 1];

        if (!previous) {
            paintDrawPoints(bufferCtx, currentStroke, [point]);
        } else if (previous[0] !== point[0] || previous[1] !== point[1]) {
            paintDrawPoints(bufferCtx, currentStroke, [previous, point]);
        } else {
            return;
        }

        currentStroke.points.push(point);
        redraw();

        if (currentStroke.points.length >= MAX_POINTS_PER_STROKE) {
            // Bardzo długą linię dzielimy na kilka pociągnięć.
            const last = point;
            sendStrokePart();
            endStroke();
            beginStroke();
            currentStroke.points.push(last);
            sentPointCount = 1;
        } else if (performance.now() - lastPartTime > PART_INTERVAL_MS) {
            sendStrokePart();
        }
    }

    canvas.addEventListener('pointerdown', e => {
        if (activePointerId !== null) return;

        const { canvasX, canvasY } = getCanvasPoint(e);

        if (e.button === 2 || e.button === 1) {
            isPanning = true;
            activePointerId = e.pointerId;
            startX = canvasX - offsetX;
            startY = canvasY - offsetY;
            canvas.style.cursor = 'grabbing';
            canvas.setPointerCapture(e.pointerId);
            e.preventDefault();
            return;
        }

        if (e.button !== 0) return;

        const isPenEraser =
            e.pointerType === 'pen' &&
            (e.button === 5 || (typeof e.buttons === 'number' && (e.buttons & 32) !== 0));

        if (isPenEraser) {
            pointerToolBeforeTemporaryEraser = activeTool;
            activeTool = 'eraser';
            updateToolbar();
        }

        const bufferX = (canvasX - offsetX) / scale;
        const bufferY = (canvasY - offsetY) / scale;

        if (
            bufferX < 0 ||
            bufferY < 0 ||
            bufferX >= bufferCanvas.width ||
            bufferY >= bufferCanvas.height
        ) {
            return;
        }

        isDrawing = true;
        activePointerId = e.pointerId;
        lastX = bufferX;
        lastY = bufferY;
        canvas.setPointerCapture(e.pointerId);

        drawPointerPoint(e);
        e.preventDefault();
    });

    canvas.addEventListener('pointermove', e => {
        if (e.pointerId !== activePointerId) return;

        if (isPanning) {
            const { canvasX, canvasY } = getCanvasPoint(e);
            offsetX = canvasX - startX;
            offsetY = canvasY - startY;
            redraw();
            e.preventDefault();
            return;
        }

        if (!isDrawing) return;

        const events = typeof e.getCoalescedEvents === 'function'
            ? e.getCoalescedEvents()
            : [e];

        for (const pointerEvent of events) {
            drawPointerPoint(pointerEvent);
        }
        e.preventDefault();
    });

    function stopPointerDrawing(e) {
        if (e.pointerId !== activePointerId) return;

        if (isDrawing) {
            isDrawing = false;
            endStroke();
        }

        if (pointerToolBeforeTemporaryEraser !== null) {
            activeTool = pointerToolBeforeTemporaryEraser;
            pointerToolBeforeTemporaryEraser = null;
            updateToolbar();
        }

        isPanning = false;
        activePointerId = null;
        canvas.style.cursor = 'crosshair';

        if (canvas.hasPointerCapture(e.pointerId)) {
            canvas.releasePointerCapture(e.pointerId);
        }
    }

    canvas.addEventListener('pointerup', stopPointerDrawing);
    canvas.addEventListener('pointercancel', stopPointerDrawing);
    canvas.addEventListener('lostpointercapture', e => {
        if (e.pointerId === activePointerId) {
            stopPointerDrawing(e);
        }
    });

    canvas.addEventListener('wheel', e => {
        e.preventDefault();

        const rect = canvas.getBoundingClientRect();

        const mouseX = (e.clientX - rect.left) * (canvas.width / rect.width);
        const mouseY = (e.clientY - rect.top) * (canvas.height / rect.height);

        const zoomFactor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        let newScale = scale * zoomFactor;

        newScale = Math.max(0.1, Math.min(10, newScale));

        offsetX = mouseX - (mouseX - offsetX) * (newScale / scale);
        offsetY = mouseY - (mouseY - offsetY) * (newScale / scale);

        scale = newScale;

        redraw();
    }, { passive: false });
}

//----------------------------------------------------------------------------------------//
// FUNKCJA PODŚWIETLANIA HASEŁ I SYMBOLI (SYNTAX HIGHLIGHTER)
//----------------------------------------------------------------------------------------//

function applySyntaxHighlighting(textarea, highlightDiv) {
    let text = textarea.value;

    text = text.replace(/&/g, "&amp;")
               .replace(/</g, "&lt;")
               .replace(/>/g, "&gt;");

    const keywords = {
        'function': '#e04a56',
        'let': '#e04a56',
        'const': '#e04a56',
        'false': '#61afef',
        'true': '#61afef',
        'return': '#9355a7',
        'for': '#c678dd',
        'if': '#c678dd',
        'while': '#c678dd'
    };

    const symbols = {
        '(': '#ffd900',
        ')': '#ffd900',
        '{': '#c678dd',
        '}': '#c678dd',
        '&lt;': '#61afef',
        '&gt;': '#61afef',
        '=': '#61afef'
    };

    const stringColor = '#61afef';

    const kwKeys = Object.keys(keywords).join('|');
    const symKeys = Object.keys(symbols).map(s => s.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|');

    const combinedRegex = new RegExp(`(\\b(?:${kwKeys})\\b)|("[^"]*?")|(${symKeys})`, 'g');

    text = text.replace(combinedRegex, (match, kw, str, sym) => {
        if (kw) {
            return `<span style="color: ${keywords[kw]}; font-weight: bold;">${kw}</span>`;
        }
        if (str) {
            return `<span style="color: ${stringColor}; font-weight: bold;">${str}</span>`;
        }
        if (sym) {
            const displaySym = sym === '&lt;' ? '<' : (sym === '&gt;' ? '>' : sym);
            return `<span style="color: ${symbols[sym]}; font-weight: bold;">${displaySym}</span>`;
        }
        return match;
    });

    highlightDiv.innerHTML = text + '\n';
}

function initHighlighting(pane, textarea) {
    const highlightDiv = document.createElement('div');
    highlightDiv.className = 'code-highlight';

    const wrapper = document.createElement('div');
    wrapper.className = 'editor-container';

    textarea.parentNode.replaceChild(wrapper, textarea);
    wrapper.appendChild(highlightDiv);
    wrapper.appendChild(textarea);

    textarea.refreshHighlighting = () => applySyntaxHighlighting(textarea, highlightDiv);
    textarea.addEventListener('input', textarea.refreshHighlighting);

    textarea.addEventListener('scroll', () => {
        highlightDiv.scrollTop = textarea.scrollTop;
        highlightDiv.scrollLeft = textarea.scrollLeft;
    });

    textarea.refreshHighlighting();
}

/*-----------------------------------Kalkulator-----------------------------------*/

// Warstwa na pływające okienka — niezależna od drzewa układu
let floatingWindowsLayer = null;

function getFloatingWindowsLayer() {
    if (floatingWindowsLayer) return floatingWindowsLayer;

    floatingWindowsLayer = document.createElement('div');
    floatingWindowsLayer.id = 'floating-windows-layer';

    Object.assign(floatingWindowsLayer.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '1000',
        pointerEvents: 'none'
    });

    document.body.appendChild(floatingWindowsLayer);

    return floatingWindowsLayer;
}


// Tworzenie okienka kalkulatora
function createCalculatorWindow() {
    const layer = getFloatingWindowsLayer();

    const calculatorWindow = document.createElement('div');
    calculatorWindow.className = 'floating-calculator-window';

    Object.assign(calculatorWindow.style, {
        position: 'fixed',
        width: '320px',
        height: '300px',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        display: 'flex',
        flexDirection: 'column',
        background: '#36393f',
        border: '1px solid #202225',
        borderRadius: '8px',
        boxShadow: '0 5px 20px rgba(0, 0, 0, 0.4)',
        overflow: 'hidden',
        pointerEvents: 'auto',
        color: '#dcddde',
        fontFamily: 'Arial, sans-serif'
    });

    calculatorWindow.innerHTML = `
        <div class="calculator-title-bar" style="
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 10px 12px;
            background: #2f3136;
            border-bottom: 1px solid #202225;
            cursor: grab;
            user-select: none;
            font-size: 14px;
            font-weight: bold;
        ">
            <span>🧮 Kalkulator</span>

            <button class="close-calculator-btn" title="Zamknij okienko" style="
                background: transparent;
                border: none;
                color: #8e9297;
                cursor: pointer;
                font-size: 16px;
                padding: 2px 6px;
            ">✕</button>
        </div>

        <div class="calculator-content" style="
            flex: 1;
            min-height: 0;
            padding: 12px;
            overflow: auto;
        "></div>
    `;

    layer.appendChild(calculatorWindow);

    // Zamknięcie okienka bez zmiany układu innych elementów
    calculatorWindow.querySelector('.close-calculator-btn')
        .addEventListener('click', () => {
            calculatorWindow.remove();
        });

    // Przesuwanie okienka za górny pasek
    const titleBar = calculatorWindow.querySelector('.calculator-title-bar');

    titleBar.addEventListener('mousedown', (event) => {
        if (event.target.closest('.close-calculator-btn')) return;

        event.preventDefault();

        const rect = calculatorWindow.getBoundingClientRect();
        const startX = event.clientX;
        const startY = event.clientY;
        const startLeft = rect.left;
        const startTop = rect.top;

        titleBar.style.cursor = 'grabbing';

        function moveWindow(moveEvent) {
            const canvasRect = mainContentEl.getBoundingClientRect();

            let newLeft = startLeft + moveEvent.clientX - startX;
            let newTop = startTop + moveEvent.clientY - startY;

            // Okienko pozostaje w granicach kanwy
            newLeft = Math.max(
                canvasRect.left,
                Math.min(newLeft, canvasRect.right - rect.width)
            );

            newTop = Math.max(
                canvasRect.top,
                Math.min(newTop, canvasRect.bottom - rect.height)
            );

            calculatorWindow.style.left = `${newLeft}px`;
            calculatorWindow.style.top = `${newTop}px`;
            calculatorWindow.style.transform = 'none';
        }

        function stopMoving() {
            window.removeEventListener('mousemove', moveWindow);
            window.removeEventListener('mouseup', stopMoving);
            titleBar.style.cursor = 'grab';
        }

        window.addEventListener('mousemove', moveWindow);
        window.addEventListener('mouseup', stopMoving);
    });

    // Tutaj później uruchomimy właściwy kalkulator
    initCalculator(calculatorWindow);
}


function openCalc(){
    createCalculatorWindow();
    document.getElementById('new-item-menu').classList.remove('show');
}


function initCalculator(windowElement) {
    const content = windowElement.querySelector('.calculator-content');

    //----------------Zmienne kalkulatora----------------//

    let currentInput = '0';
    let previousInput = null;
    let operator = null;
    let shouldResetDisplay = false;

    //----------------Wygląd kalkulatora----------------//

    content.innerHTML = `
        <div class="calculator-display" style="
            background: #202225;
            padding: 15px;
            margin: 10px;
            border-radius: 5px;
            text-align: right;
            font-size: 28px;
            min-height: 35px;
            overflow: hidden;
            overflow-wrap: anywhere;
        ">0</div>

        <div class="calculator-buttons" style="
            display: grid;
            grid-template-columns: repeat(4, 1fr);
            gap: 6px;
            padding: 0 10px 10px;
            flex: 1;
        ">
            <button data-action="clear">C</button>
            <button data-action="backspace">⌫</button>
            <button data-operator="/">÷</button>
            <button data-operator="*">×</button>

            <button data-number="7">7</button>
            <button data-number="8">8</button>
            <button data-number="9">9</button>
            <button data-operator="-">−</button>

            <button data-number="4">4</button>
            <button data-number="5">5</button>
            <button data-number="6">6</button>
            <button data-operator="+">+</button>

            <button data-number="1">1</button>
            <button data-number="2">2</button>
            <button data-number="3">3</button>
            <button data-action="equals" style="
                grid-row: span 2;
                background: #5865f2;
            ">=</button>

            <button data-action="sign">±</button>
            <button data-number="0">0</button>
            <button data-action="decimal">.</button>
        </div>
    `;

    const display = content.querySelector('.calculator-display');
    const buttons = content.querySelectorAll('button');

    buttons.forEach(button => {
        Object.assign(button.style, {
            border: 'none',
            borderRadius: '5px',
            background: '#4f545c',
            color: '#ffffff',
            fontSize: '18px',
            cursor: 'pointer'
        });

        button.addEventListener('mouseenter', () => {
            button.style.filter = 'brightness(1.2)';
        });

        button.addEventListener('mouseleave', () => {
            button.style.filter = 'none';
        });
    });

    //----------------Wyświetlanie----------------//

    function updateDisplay() {
        display.textContent = currentInput;
    }

    //----------------Obliczenia----------------//

    function calculate(a, b, op) {
        if (op === '+') return a + b;
        if (op === '-') return a - b;
        if (op === '*') return a * b;
        if (op === '/') return b === 0 ? null : a / b;
        return b;
    }

    //----------------Obsługa przycisków----------------//

    buttons.forEach(button => {
        button.addEventListener('click', () => {
            const number = button.dataset.number;
            const action = button.dataset.action;
            const newOperator = button.dataset.operator;

            if (number !== undefined) {
                if (currentInput === 'Błąd') currentInput = '0';

                if (currentInput === '0' || shouldResetDisplay) {
                    currentInput = number;
                    shouldResetDisplay = false;
                } else if (currentInput.length < 15) {
                    currentInput += number;
                }

                updateDisplay();
                return;
            }

            if (action === 'clear') {
                currentInput = '0';
                previousInput = null;
                operator = null;
                shouldResetDisplay = false;
                updateDisplay();
                return;
            }

            if (action === 'backspace') {
                if (shouldResetDisplay || currentInput === 'Błąd') {
                    currentInput = '0';
                    shouldResetDisplay = false;
                } else {
                    currentInput = currentInput.length > 1
                        ? currentInput.slice(0, -1)
                        : '0';
                }

                updateDisplay();
                return;
            }

            if (action === 'decimal') {
                if (shouldResetDisplay || currentInput === 'Błąd') {
                    currentInput = '0';
                    shouldResetDisplay = false;
                }

                if (!currentInput.includes('.')) {
                    currentInput += '.';
                }

                updateDisplay();
                return;
            }

            if (action === 'sign') {
                if (currentInput !== '0' && currentInput !== 'Błąd') {
                    currentInput = String(-Number(currentInput));
                }

                updateDisplay();
                return;
            }

            if (newOperator) {
                if (currentInput === 'Błąd') return;

                if (operator && !shouldResetDisplay) {
                    const result = calculate(
                        previousInput,
                        Number(currentInput),
                        operator
                    );

                    if (result === null || !Number.isFinite(result)) {
                        currentInput = 'Błąd';
                        previousInput = null;
                        operator = null;
                        shouldResetDisplay = true;
                        updateDisplay();
                        return;
                    }

                    currentInput = String(Number(result.toPrecision(12)));
                }

                previousInput = Number(currentInput);
                operator = newOperator;
                shouldResetDisplay = true;
                updateDisplay();
                return;
            }

            if (action === 'equals' && operator && previousInput !== null) {
                const result = calculate(
                    previousInput,
                    Number(currentInput),
                    operator
                );

                if (result === null || !Number.isFinite(result)) {
                    currentInput = 'Błąd';
                } else {
                    currentInput = String(Number(result.toPrecision(12)));
                }

                previousInput = null;
                operator = null;
                shouldResetDisplay = true;
                updateDisplay();
            }
        });
    });
}


/*-----------------------------------Wykresy funkcji-----------------------------------*/

// Inicjalizacja edytora wykresów
function initGraph(pane, fileName) {
    const container = pane.querySelector('.graph-container');
    if (!container) return;

    //----------------Zmienne wykresu----------------//

    const colors = [
        '#5865f2',
        '#ed4245',
        '#3ba55d',
        '#faa61a',
        '#eb459e',
        '#00b0f4'
    ];

    let functions = [];
    let nextFunctionId = 1;

    let scale = 50; // Liczba pikseli na jedną jednostkę
    let offsetX = 0;
    let offsetY = 0;

    let isPanning = false;
    let panStartX = 0;
    let panStartY = 0;
    let startOffsetX = 0;
    let startOffsetY = 0;

    //----------------Interfejs----------------//

    container.style.position = 'relative';
    container.style.display = 'flex';
    container.style.flexDirection = 'column';
    container.style.background = '#202225';
    container.style.color = '#dcddde';
    container.style.minHeight = '0';

    container.innerHTML = `
        <div class="graph-toolbar" style="
            display:flex;
            align-items:center;
            gap:8px;
            padding:10px;
            background:#2f3136;
            border-bottom:1px solid #484b52;
            flex-wrap:wrap;
        ">
            <input class="graph-expression"
                type="text"
                placeholder="Np. x^2 albo sin(x)"
                style="
                    flex:1;
                    min-width:130px;
                    padding:9px;
                    background:#202225;
                    color:white;
                    border:1px solid #484b52;
                    border-radius:5px;
                ">

            <button class="graph-add">+ Dodaj</button>
            <button class="graph-reset">Wyśrodkuj</button>
        </div>

        <div class="graph-function-list" style="
            display:flex;
            flex-direction:column;
            gap:5px;
            padding:8px 10px;
            background:#2f3136;
            max-height:115px;
            overflow-y:auto;
        "></div>

        <div class="graph-canvas-wrapper" style="
            flex:1;
            min-height:0;
            position:relative;
            overflow:hidden;
        ">
            <canvas class="graph-canvas" style="
                position:absolute;
                inset:0;
                width:100%;
                height:100%;
                display:block;
                cursor:crosshair;
                touch-action:none;
            "></canvas>
        </div>
    `;

    const input = container.querySelector('.graph-expression');
    const addButton = container.querySelector('.graph-add');
    const resetButton = container.querySelector('.graph-reset');
    const functionList = container.querySelector('.graph-function-list');
    const canvas = container.querySelector('.graph-canvas');
    const ctx = canvas.getContext('2d');

    //----------------Wczytywanie zapisanych danych----------------//

    function loadGraphData(content) {
        if (!content) {
            functions = [];
            nextFunctionId = 1;
            scale = 50;
            offsetX = 0;
            offsetY = 0;
            return true;
        }

        try {
            const data = JSON.parse(content);

            if (data.version !== 1 || !Array.isArray(data.functions)) {
                return false;
            }

            scale = 50;
            offsetX = 0;
            offsetY = 0;
            functions = data.functions
                .filter(f =>
                    typeof f.expression === 'string' &&
                    typeof f.color === 'string'
                )
                .map(f => ({
                    id: nextFunctionId++,
                    expression: f.expression,
                    color: f.color
                }));

            if (data.view) {
                if (Number.isFinite(data.view.scale)) {
                    scale = Math.max(5, Math.min(300, data.view.scale));
                }

                if (Number.isFinite(data.view.offsetX)) {
                    offsetX = data.view.offsetX;
                }

                if (Number.isFinite(data.view.offsetY)) {
                    offsetY = data.view.offsetY;
                }
            }
            return true;
        } catch (error) {
            return false;
        }
    }

    loadGraphData(fileContents[fileName] || '');

    //----------------Zapis i synchronizacja----------------//

    function saveGraphData() {
        const data = {
            version: 1,
            functions: functions.map(f => ({
                expression: f.expression,
                color: f.color
            })),
            view: {
                scale,
                offsetX,
                offsetY
            }
        };

        const content = JSON.stringify(data);

        fileContents[fileName] = content;

        if (socket) {
            socket.emit('graph-content-change', {
                fileName,
                content
            });
        }
    }

    //----------------Parser wyrażeń matematycznych----------------//

    // Obsługiwane operatory: + - * / ^
    // Obsługiwane funkcje: sin, cos, tan, sqrt, abs, ln, log, exp
    // Stałe: pi, e
    // Zmienna: x
    //
    // Parser nie wykonuje kodu JavaScript z pola tekstowego.

    function compileExpression(expression) {
        const tokens = [];
        const tokenRegex =
            /\s*(\d+(?:\.\d*)?(?:e[+-]?\d+)?|[a-zA-Z]+|[()+\-*/^])/gy;

        let position = 0;

        while (position < expression.length) {
            tokenRegex.lastIndex = position;
            const match = tokenRegex.exec(expression);

            if (!match) {
                throw new Error('Nieprawidłowy znak: ' + expression[position]);
            }

            tokens.push(match[1]);
            position = tokenRegex.lastIndex;
        }

        let index = 0;

        function peek() {
            return tokens[index];
        }

        function consume() {
            return tokens[index++];
        }

        function parsePrimary() {
            const token = consume();

            if (token === undefined) {
                throw new Error('Niepełne wyrażenie');
            }

            if (token === '(') {
                const value = parseSum();

                if (consume() !== ')') {
                    throw new Error('Brak zamykającego nawiasu');
                }

                return value;
            }

            if (/^\d/.test(token)) {
                const number = Number(token);
                return () => number;
            }

            if (/^[a-zA-Z]+$/.test(token)) {
                const name = token.toLowerCase();

                if (name === 'x') return x => x;
                if (name === 'pi') return () => Math.PI;
                if (name === 'e') return () => Math.E;

                const mathFunctions = {
                    sin: Math.sin,
                    cos: Math.cos,
                    tan: Math.tan,
                    sqrt: Math.sqrt,
                    abs: Math.abs,
                    ln: Math.log,
                    log: Math.log10,
                    exp: Math.exp
                };

                if (!(name in mathFunctions)) {
                    throw new Error('Nieznana funkcja: ' + name);
                }

                if (consume() !== '(') {
                    throw new Error('Po ' + name + ' wpisz nawias, np. sin(x)');
                }

                const argument = parseSum();

                if (consume() !== ')') {
                    throw new Error('Brak zamykającego nawiasu');
                }

                const fn = mathFunctions[name];

                return x => fn(argument(x));
            }

            throw new Error('Nieoczekiwany element: ' + token);
        }

        // Minus jednoargumentowy ma niższy priorytet niż potęga: -x^2 = -(x^2).
        function parseUnary() {
            if (peek() === '-') {
                consume();
                const value = parseUnary();
                return x => -value(x);
            }

            if (peek() === '+') {
                consume();
                return parseUnary();
            }

            return parsePower();
        }

        // Potęgowanie jest prawostronne; wykładnik może mieć minus (2^-x).
        function parsePower() {
            const base = parsePrimary();

            if (peek() === '^') {
                consume();
                const exponent = parseUnary();
                return x => Math.pow(base(x), exponent(x));
            }

            return base;
        }

        // Mnożenie jawne (*, /) oraz domyślne: 2x, 2(x+1), x(x+1), 3sin(x).
        function startsImplicitFactor(token) {
            return token === '(' || (token !== undefined && /^[a-zA-Z]+$/.test(token));
        }

        function parseProduct() {
            let left = parseUnary();

            while (peek() === '*' || peek() === '/' || startsImplicitFactor(peek())) {
                const previous = left;

                if (peek() === '*' || peek() === '/') {
                    const operator = consume();
                    const right = parseUnary();
                    left = operator === '*'
                        ? x => previous(x) * right(x)
                        : x => previous(x) / right(x);
                } else {
                    const right = parseUnary();
                    left = x => previous(x) * right(x);
                }
            }

            return left;
        }

        function parseSum() {
            let left = parseProduct();

            while (peek() === '+' || peek() === '-') {
                const operator = consume();
                const right = parseProduct();
                const previous = left;

                left = operator === '+'
                    ? x => previous(x) + right(x)
                    : x => previous(x) - right(x);
            }

            return left;
        }

        if (tokens.length === 0) {
            throw new Error('Wpisz funkcję');
        }

        const result = parseSum();

        if (index !== tokens.length) {
            throw new Error('Nieoczekiwany element: ' + peek());
        }

        return result;
    }

    //----------------Rysowanie siatki i osi----------------//

    function drawGraph() {
        const width = canvas.width;
        const height = canvas.height;

        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = '#202225';
        ctx.fillRect(0, 0, width, height);

        const centerX = width / 2 + offsetX;
        const centerY = height / 2 + offsetY;

        // Dobór odstępów siatki zależnie od przybliżenia.
        const rawStep = 50 / scale;
        const power = Math.pow(10, Math.floor(Math.log10(rawStep)));

        const normalized = rawStep / power;
        const niceStep = normalized <= 1 ? 1
            : normalized <= 2 ? 2
            : normalized <= 5 ? 5
            : 10;

        const step = niceStep * power;
        const pixelStep = step * scale;

        ctx.lineWidth = 1;
        ctx.strokeStyle = '#30343b';
        ctx.beginPath();

        const startGridX =
            ((centerX % pixelStep) + pixelStep) % pixelStep;
        const startGridY =
            ((centerY % pixelStep) + pixelStep) % pixelStep;

        for (let x = startGridX; x < width; x += pixelStep) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x, height);
        }

        for (let y = startGridY; y < height; y += pixelStep) {
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
        }

        ctx.stroke();

        // Osie współrzędnych.
        ctx.strokeStyle = '#aeb4be';
        ctx.lineWidth = 1.5;
        ctx.beginPath();

        if (centerY >= 0 && centerY <= height) {
            ctx.moveTo(0, centerY);
            ctx.lineTo(width, centerY);
        }

        if (centerX >= 0 && centerX <= width) {
            ctx.moveTo(centerX, 0);
            ctx.lineTo(centerX, height);
        }

        ctx.stroke();

        // Opisy wartości na osiach.
        ctx.fillStyle = '#aeb4be';
        ctx.font = '12px Arial';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        for (let x = startGridX; x < width; x += pixelStep) {
            const value = (x - centerX) / scale;
            if (Math.abs(value) < step * 0.01) continue;

            if (centerY >= -5 && centerY < height - 15) {
                ctx.fillText(
                    Number(value.toPrecision(5)),
                    x,
                    centerY + 5
                );
            }
        }

        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        for (let y = startGridY; y < height; y += pixelStep) {
            const value = (centerY - y) / scale;
            if (Math.abs(value) < step * 0.01) continue;

            if (centerX >= 0 && centerX < width - 35) {
                ctx.fillText(
                    Number(value.toPrecision(5)),
                    centerX + 5,
                    y
                );
            }
        }

        // Rysowanie wszystkich dodanych funkcji.
        functions.forEach(f => {
            let evaluate;

            try {
                evaluate = compileExpression(f.expression);
            } catch (error) {
                return;
            }

            ctx.beginPath();
            ctx.strokeStyle = f.color;
            ctx.lineWidth = 2;
            ctx.lineJoin = 'round';

            let drawing = false;
            let previousY = null;

            for (let px = 0; px < width; px++) {
                const x = (px - centerX) / scale;
                let y;

                try {
                    y = evaluate(x);
                } catch (error) {
                    drawing = false;
                    previousY = null;
                    continue;
                }

                const py = centerY - y * scale;

                if (
                    !Number.isFinite(py) ||
                    Math.abs(py) > height * 10
                ) {
                    drawing = false;
                    previousY = null;
                    continue;
                }

                // Nie łączymy odległych punktów, np. przy asymptotach.
                if (
                    !drawing ||
                    (previousY !== null &&
                    Math.abs(py - previousY) > height * 0.5)
                ) {
                    ctx.moveTo(px, py);
                } else {
                    ctx.lineTo(px, py);
                }

                drawing = true;
                previousY = py;
            }

            ctx.stroke();
        });
    }

    //----------------Lista funkcji----------------//

    function renderFunctionList() {
        functionList.innerHTML = '';

        if (functions.length === 0) {
            const empty = document.createElement('span');
            empty.textContent = 'Dodaj funkcję, aby wyświetlić wykres.';
            empty.style.color = '#8e9297';
            empty.style.fontSize = '13px';
            functionList.appendChild(empty);
            return;
        }

        functions.forEach(f => {
            const row = document.createElement('div');

            Object.assign(row.style, {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                minHeight: '28px'
            });

            const colorMark = document.createElement('span');
            colorMark.style.background = f.color;
            colorMark.style.width = '12px';
            colorMark.style.height = '12px';
            colorMark.style.borderRadius = '50%';
            colorMark.style.flexShrink = '0';

            const expression = document.createElement('span');
            expression.textContent = 'y = ' + f.expression;
            expression.style.flex = '1';
            expression.style.fontSize = '13px';
            expression.style.overflowWrap = 'anywhere';

            const removeButton = document.createElement('button');
            removeButton.textContent = '✕';
            removeButton.title = 'Usuń funkcję';
            removeButton.style.cssText =
                'background:#4f545c;color:white;border:0;' +
                'border-radius:4px;padding:4px 8px;cursor:pointer;';

            removeButton.addEventListener('click', () => {
                functions = functions.filter(item => item.id !== f.id);
                renderFunctionList();
                drawGraph();
                saveGraphData();
            });

            row.append(colorMark, expression, removeButton);
            functionList.appendChild(row);
        });
    }

    //----------------Dodawanie funkcji----------------//

    function addFunction(expression, shouldSave = true) {
        expression = expression.trim();

        if (!expression) return;

        try {
            // Sprawdź wyrażenie, zanim trafi na listę.
            compileExpression(expression);

            functions.push({
                id: nextFunctionId++,
                expression,
                color: colors[(nextFunctionId - 2) % colors.length]
            });

            input.value = '';
            renderFunctionList();
            drawGraph();

            if (shouldSave) saveGraphData();
        } catch (error) {
            alert('Nieprawidłowa funkcja: ' + error.message);
        }
    }

    addButton.addEventListener('click', () => {
        addFunction(input.value);
    });

    input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            addFunction(input.value);
        }
    });

    //----------------Przybliżanie i przesuwanie----------------//

    resetButton.addEventListener('click', () => {
        scale = 50;
        offsetX = 0;
        offsetY = 0;
        drawGraph();
        saveGraphData();
    });

    canvas.addEventListener('contextmenu', event => {
        event.preventDefault();
    });

    canvas.addEventListener('pointerdown', event => {
        if (event.button !== 2 && event.button !== 1) return;

        isPanning = true;
        panStartX = event.clientX;
        panStartY = event.clientY;
        startOffsetX = offsetX;
        startOffsetY = offsetY;

        canvas.style.cursor = 'grabbing';
        canvas.setPointerCapture(event.pointerId);
        event.preventDefault();
    });

    canvas.addEventListener('pointermove', event => {
        if (!isPanning) return;

        const rect = canvas.getBoundingClientRect();

        offsetX = startOffsetX +
            (event.clientX - panStartX) * (canvas.width / rect.width);

        offsetY = startOffsetY +
            (event.clientY - panStartY) * (canvas.height / rect.height);

        drawGraph();
    });

    function stopPanning() {
        if (!isPanning) return;

        isPanning = false;
        canvas.style.cursor = 'crosshair';
        saveGraphData();
    }

    canvas.addEventListener('pointerup', stopPanning);
    canvas.addEventListener('pointercancel', stopPanning);
    canvas.addEventListener('lostpointercapture', stopPanning);

    canvas.addEventListener('wheel', event => {
        event.preventDefault();

        const rect = canvas.getBoundingClientRect();

        const mouseX =
            (event.clientX - rect.left) * (canvas.width / rect.width);

        const mouseY =
            (event.clientY - rect.top) * (canvas.height / rect.height);

        const oldScale = scale;
        const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;

        scale = Math.max(5, Math.min(300, scale * factor));

        // Punkt pod kursorem pozostaje na swoim miejscu.
        offsetX = mouseX -
            (mouseX - canvas.width / 2 - offsetX) * (scale / oldScale)
            - canvas.width / 2;

        offsetY = mouseY -
            (mouseY - canvas.height / 2 - offsetY) * (scale / oldScale)
            - canvas.height / 2;

        drawGraph();
        saveGraphData();
    }, { passive: false });

    //----------------Dopasowanie do rozmiaru panelu----------------//

    function resizeCanvas() {
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;

        const dpr = window.devicePixelRatio || 1;

        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);

        drawGraph();
    }

    const resizeObserver = new ResizeObserver(resizeCanvas);
    resizeObserver.observe(container);

    //----------------Synchronizacja z innymi użytkownikami----------------//

    let lastAppliedRemoteContent = fileContents[fileName] || '';

    function handleRemoteGraphChange({ fileName: changedFile, content }) {
        if (
            changedFile !== fileName ||
            typeof content !== 'string' ||
            content === lastAppliedRemoteContent
        ) {
            return;
        }

        lastAppliedRemoteContent = content;
        loadRemoteGraph(content);
    }

    function loadRemoteGraph(content) {
        const oldFunctions = functions;
        const oldNextFunctionId = nextFunctionId;
        const oldScale = scale;
        const oldOffsetX = offsetX;
        const oldOffsetY = offsetY;

        functions = [];
        nextFunctionId = 1;

        if (!loadGraphData(content)) {
            functions = oldFunctions;
            nextFunctionId = oldNextFunctionId;
            scale = oldScale;
            offsetX = oldOffsetX;
            offsetY = oldOffsetY;
        }

        renderFunctionList();
        drawGraph();
    }

    if (socket) {
        socket.on('graph-content-change', handleRemoteGraphChange);
    }

    registerPaneCleanup(pane, () => {
        if (socket) socket.off('graph-content-change', handleRemoteGraphChange);
        resizeObserver.disconnect();
    });

    //----------------Start----------------//

    renderFunctionList();

    // Początkowe ustawienie rozmiaru po utworzeniu panelu.
    requestAnimationFrame(resizeCanvas);
}
