const { app, BrowserWindow } = require('electron');
const path = require('path');

// Zapisany stan plików trafia do katalogu danych użytkownika
// (folder aplikacji w paczce Electrona jest tylko do odczytu).
process.env.DATA_DIR = process.env.DATA_DIR || path.join(app.getPath('userData'), 'data');

// Uruchamiamy Twój serwer z folderu server
const { server } = require('./server/server.js');

// Ikona okna i paska zadań (plik musi być też na liście "files" w package.json)
const ICON_PATH = path.join(__dirname, 'Work-Splitscreen-icon.ico');

// Windows: dzięki temu pasek zadań poprawnie wiąże ikonę z aplikacją
app.setAppUserModelId('com.example.splitscreen');

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: ICON_PATH,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    },
    autoHideMenuBar: true
  });

  // Ładujemy stronę dopiero, gdy serwer zacznie nasłuchiwać
  const load = () => mainWindow && mainWindow.loadURL('http://localhost:3000');
  if (server.listening) {
    load();
  } else {
    server.once('listening', load);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});