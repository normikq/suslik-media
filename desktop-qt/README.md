# Suslik Media для Windows (C++/Qt)

ПК-версия Suslik Media. С 3.0.0 заменила прежнюю Kotlin-версию (Compose Desktop, удалена из репозитория 03.11).
Подробно об устройстве, плеере, установщике и отладке — [docs/DESKTOP.md](../docs/DESKTOP.md).

| Папка | Что |
|---|---|
| `core/` | Ядро без интерфейса (только Qt Core/Network): запас `BurstProxy`, медиатека, вход, синхронизация, комнаты, поиск, трекеры, адрес сервера… Перенос ядра Android `android/core/` и сетевой части ПК |
| `app/` | Программа на Qt Quick (QML): медиатека, поиск, «Вместе», плеер на libmpv |
| `resources/` | Шрифты, значки, `icon.ico`, строки `strings/ru.json`, «Что нового» `changelog.json`, версия libmpv `libmpv.properties` |
| `installer/` | MSI (WiX 3) и `setup/` — стилизованный установщик и окно удаления (WPF) |
| `tests/` | Тесты ядра (Qt Test) — те же случаи, что в `android/core/src/test` |
| `third_party/mpv/` | Заголовки libmpv |

## Локальная сборка Suslik Debug Qt для Windows

В корне репозитория запустите `install-desktop-debug.bat`. Нужны Visual Studio Build Tools с компонентами C++ x64 и Windows SDK, CMake 3.21+, Ninja и Qt 6.5+ MSVC x64. Для Qt вне `C:\Qt` укажите `QTDIR` или передайте `-QtDir`.

Скрипт берёт адрес сервера из переменной среды `site_url` (в Windows регистр не важен). Если в текущем процессе переменной нет, скрипт проверяет переменные пользователя, затем системные переменные Windows. Ключ `-SiteUrl` имеет приоритет.

```powershell
.\install-desktop-debug.bat -Run
.\install-desktop-debug.bat -NativeDebug -Jobs 4
.\install-desktop-debug.bat -BuildOnly -QtDir C:\Qt\6.5.3\msvc2019_64
```

По умолчанию используется конфигурация проекта для диагностики (`Release` с `SM_DIAG=ON`, подробный журнал mpv, F8 для метки). Ключ `-NativeDebug` включает также CMake Debug и копирует PDB. Для него нужны отладочные DLL Qt. Ключ `-BuildOnly` пропускает установку, `-Run` запускает приложение после установки, `-NoShortcut` пропускает создание ярлыка в меню «Пуск». Адрес сервера можно задать ключом `-SiteUrl`.

Скрипт собирает проект в `%LOCALAPPDATA%\SuslikBuild` и устанавливает файлы в `%LOCALAPPDATA%\Programs\Suslik Debug Qt Local` без MSI. При повторном запуске заменяет содержимое этой папки. Перед обновлением закройте локальную сборку. Локальная версия и установленная через MSI Suslik Debug Qt используют один профиль `%APPDATA%\SuslikMediaQtDebug`, поэтому перед запуском закройте и другую Debug-версию. Основная Suslik Media использует собственный профиль.

## Сборка

Нужны CMake 3.21+, Qt 6.5+ (на Linux для тестов хватает 6.4 из apt), Ninja.

```
cmake -S desktop-qt -B build -G Ninja -DSM_SITE_URL=https://домен[/путь]
cmake --build build
ctest --test-dir build --output-on-failure
```

Адрес сервера в репозиторий не пишем: `SITE_URL` из окружения или `-DSM_SITE_URL`. Для отладки его можно переопределить переменной `SUSLIK_SITE` при запуске.
Только тесты, без Qt Quick: `-DSM_BUILD_APP=OFF`. Отладочная «Suslik Debug Qt»: `-DSM_DIAG=ON`. Версия — `project(SuslikMediaQt VERSION …)` в `CMakeLists.txt`.

CI — `.github/workflows/desktop-qt.yml`: тесты на каждый пуш в `desktop-qt/`, сборка для Windows вручную: папка программы `suslik-media-qt-windows`, установщик `suslik-media-qt-msi`,
с `debug` — отладочный `suslik-media-qt-debug-msi`. MSI собирает `installer/build-msi.sh` (WiX 3).
Файл для людей — `Suslik Media Setup-<V>.exe` (артефакт `suslik-media-qt-setup`): мастер с MSI внутри; удаляет Kotlin-версию, если она стоит
(её данные остаются, программа переносит их при первом запуске), ставит в `%LOCALAPPDATA%\Programs\Suslik Media Qt`,
качает видеодвижок в `%APPDATA%\SuslikMediaQt\mpv`, кладёт рядом с программой `SuslikUninstall.exe` (окно удаления с очисткой данных).

Выпуск: `gh api -X POST repos/normikq/suslik-media/actions/workflows/desktop-qt.yml/dispatches -f ref=main -f 'inputs[publish]=true' -f 'inputs[channel]=beta'` —
на сайт идёт только этот exe (платформа `desktop`) и «Что нового»; всем — `promote.yml` с `desktop`. Снимки окон мастера — `setup-preview.yml` (артефакт `setup-preview-qt`).
