<div align="center">

# 🖥️ Splitscreen Workspace

**Kafelkowe środowisko pracy zespołowej w sieci lokalnej.**
Notatnik, Paint, wykresy i kalkulator w jednym oknie, a zmiany widać u wszystkich w czasie rzeczywistym.

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-desktop-47848F?logo=electron&logoColor=white)
![Socket.io](https://img.shields.io/badge/Socket.io-realtime-010101?logo=socket.io&logoColor=white)
![Platform](https://img.shields.io/badge/platforma-Windows-0078D6?logo=windows&logoColor=white)

</div>

---

## Spis treści

- [Funkcje](#-funkcje)
- [Szybki start](#-szybki-start)
- [Praca w sieci LAN](#-praca-w-sieci-lan)
- [Konfiguracja](#-konfiguracja)
- [Budowanie paczki](#-budowanie-paczki-windows)
- [Jak to działa](#-jak-to-działa)
- [Bezpieczeństwo i ograniczenia](#-bezpieczeństwo-i-ograniczenia)
- [Struktura projektu](#-struktura-projektu)
- [Rozwiązywanie problemów](#-rozwiązywanie-problemów)

---

## ✨ Funkcje

| | Funkcja | Opis |
|---|---|---|
| 🪟 | **Podział ekranu** | Przeciągnij plik na panel, aby podzielić widok (siatka do 2×2). Suwaki zmieniają rozmiar, panele można maksymalizować i zamykać. |
| 📝 | **Notatnik** | Pliki `.txt`, `.js`, `.html` i inne z podświetlaniem składni. Gdy dwie osoby piszą jednocześnie, **obie zmiany zostają**, a kursor nie skacze. |
| 🎨 | **Paint** | Pędzel, gumka, kolory, zoom i przesuwanie płótna 2000×1400. Kilka osób może rysować naraz bez gubienia kresek. Zapis do PNG, wczytanie obrazu jako tła. |
| 📈 | **Wykresy** | Wyrażenia z `x`, funkcje `sin` `cos` `tan` `sqrt` `abs` `ln` `log` `exp`, stałe `pi` i `e`. Zoom i przesuwanie są wspólne dla wszystkich. |
| 🧮 | **Kalkulator** | Pływające okienko z czterema działaniami. |
| 💾 | **Zapis i odczyt** | Pliki hosta przetrwają restart. Przycisk 💾 zapisuje plik na dysk, a 📂 *Otwórz plik z dysku* wczytuje tekst, obrazy i wykresy. |
| 🌐 | **Praca zespołowa** | Tworzenie, zmiana nazwy i usuwanie plików widać u wszystkich od razu. |

### Składnia wykresów

```text
x^2 + 2x + 1       mnożenie domyślne: 2x, 2(x+1), 3sin(x)
-x^2               minus działa po potędze, czyli -(x^2)
sin(x) / x         funkcje i dzielenie
2^-x               ujemny wykładnik
```

---

## 🚀 Szybki start

Wymagany jest [Node.js](https://nodejs.org/) w wersji 18 lub nowszej.

```bash
git clone https://github.com/jakub-lewinski-dev/Work-SplitScreen.git
cd Work-SplitScreen
npm install
npm start
```

`npm start` uruchamia aplikację desktopową (Electron) razem z serwerem.

Same serwer, bez okna Electrona (np. do pracy w przeglądarce):

```bash
npm run server        # http://localhost:3000
```

---

## 🌐 Praca w sieci LAN

1. **Host** uruchamia aplikację i podaje pozostałym swój adres IP w sieci lokalnej (np. `192.168.1.15`).
2. **Uczestnicy** wybierają jedną z opcji:
   - w aplikacji wpisują `192.168.1.15:3000` w polu **Dołącz**,
   - albo otwierają w przeglądarce `http://192.168.1.15:3000/`. Strona sama połączy się z hostem.
3. Przycisk **Hostuj** wraca do własnego serwera.

> Host musi zezwolić na połączenia przychodzące na porcie `3000` w zaporze systemu (Windows zapyta przy pierwszym uruchomieniu).

---

## ⚙️ Konfiguracja

Serwer czyta zmienne środowiskowe:

| Zmienna | Domyślnie | Opis |
|---|---|---|
| `PORT` | `3000` | Port serwera. |
| `ACCESS_PIN` | brak | Jeśli ustawiony, uczestnicy muszą podać ten PIN przy dołączaniu. |
| `DATA_DIR` | `./data` (Electron: katalog danych użytkownika) | Folder, w którym zapisywany jest stan (`workspace.json`). |

Przykład (PowerShell):

```powershell
$env:ACCESS_PIN = "4821"; npm run server
```

### Testy

```bash
npm test
```

Uruchamia losowy test zbieżności synchronizacji tekstu: tysiące sesji dwóch osób piszących jednocześnie, po których wszystkie kopie muszą być identyczne.

---

## 📦 Budowanie paczki Windows

```bash
npm install
npm run build
```

Gotowa paczka ZIP pojawi się w folderze `dist/`. Rozpakuj ją i uruchom `Splitscreen Workspace.exe`.

Konfiguracja buildu oczekuje ikony `Work-Splitscreen-icon.ico` w głównym folderze projektu. Pliki `*.ico` są w `.gitignore`, więc trzeba ją dodać lokalnie albo usunąć wpis `build.win.icon` z `package.json`.

---

## 🔧 Jak to działa

```text
 ┌──────────────┐      Socket.io       ┌──────────────────────────┐
 │  Klient A    │ ◄──────────────────► │         Serwer           │
 │ (Electron /  │                      │  Express + Socket.io     │
 │  przeglądarka)│                     │                          │
 └──────────────┘                      │  • stan plików w pamięci │
 ┌──────────────┐                      │  • zapis do workspace.json│
 │  Klient B    │ ◄──────────────────► │  • walidacja wiadomości  │
 └──────────────┘                      └──────────────────────────┘
```

- **Tekst:** klient wysyła małe operacje „zamień fragment”. Serwer przekształca je względem zmian, które zdążyły przyjść od innych (transformacja operacyjna, `client/ot.js`), i rozsyła wynik. Dzięki temu równoczesne edycje się scalają.
- **Paint:** rysunek to opcjonalne tło plus lista pociągnięć. Linie są przesyłane na żywo w małych porcjach, a po puszczeniu przycisku zapisywane na serwerze.
- **Wykres:** wspólny widok, w którym wygrywa ostatni zapis.
- **Trwałość:** serwer zapisuje stan na dysk z krótkim opóźnieniem i wczytuje go przy starcie.

---

## 🔒 Bezpieczeństwo i ograniczenia

- Aplikacja jest przeznaczona do **zaufanej sieci lokalnej**. Nie wystawiaj jej do internetu. `ACCESS_PIN` to prosta bariera, a ruch nie jest szyfrowany.
- Serwer waliduje nazwy plików i wszystkie wiadomości, a nazwy są wyświetlane jako zwykły tekst.
- Usunięcie pliku (🗑️) usuwa go **dla wszystkich**. Przed usunięciem pojawia się potwierdzenie.
- Po utracie połączenia niewysłane zmiany lokalne są zastępowane stanem z serwera po ponownym połączeniu.
- Rysunki przechowują wszystkie pociągnięcia, więc bardzo długie sesje powiększają plik stanu.

---

## 🗂️ Struktura projektu

```text
Work-SplitScreen/
├── main.js              # proces główny Electrona
├── package.json
├── client/
│   ├── index.html
│   ├── style.css
│   ├── localscript.js   # interfejs, układ okien, Paint, wykresy, kalkulator
│   └── ot.js            # transformacja operacyjna (wspólna dla klienta i serwera)
├── server/
│   └── server.js        # Express + Socket.io, walidacja, zapis stanu
└── test/
    └── ot.test.js       # test zbieżności synchronizacji tekstu
```

---

## 🩺 Rozwiązywanie problemów

| Problem | Rozwiązanie |
|---|---|
| Czerwony status „Błąd połączenia” | Sprawdź adres IP hosta, port `3000` i zaporę systemową. |
| Pytanie o PIN | Host uruchomił serwer z `ACCESS_PIN`. Poproś go o kod. |
| `npm run build` zgłasza błąd ikony | Dodaj `Work-Splitscreen-icon.ico` do głównego folderu albo usuń `build.win.icon` z `package.json`. |
| Zmiany nie zapisują się po restarcie | Sprawdź, czy folder z `DATA_DIR` jest zapisywalny. |

---

## 🧰 Technologie

**Frontend:** czysty JavaScript (ES6+), HTML5 Canvas, CSS3, Socket.io Client
**Backend:** Node.js, Express, Socket.io, Cors
**Desktop:** Electron, electron-builder
