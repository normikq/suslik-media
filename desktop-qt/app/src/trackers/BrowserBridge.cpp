// Перенос desktop/.../trackers/BrowserDetector.kt и EdgeBrowserBridge.kt.
#include "BrowserBridge.h"

#include "../AppDir.h"
#include "../player/PlayerLog.h"

#include "suslik/core/Safety.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"

#include <QDeadlineTimer>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMutex>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QCoreApplication>
#include <QPointer>
#include <QProcess>
#include <QSettings>
#include <QTcpServer>
#include <QThread>
#include <QTimer>
#include <QWebSocket>
#include <algorithm>
#include <atomic>
#include <deque>

#ifdef Q_OS_WIN
#include <windows.h>
#include <shellapi.h>
#include <tlhelp32.h>
#endif

namespace suslik::app {

using namespace suslik::core;
#define S QStringLiteral

namespace {

Store &trackerStore() { return Store::of(S("local_trackers")); }

QString envDir(const char *name) { return qEnvironmentVariable(name); }

QMutex g_exeLock;
QHash<int, QString> g_exeCache;

QString findInRegistry(const QString &exeName) {
#ifdef Q_OS_WIN
    for (const QString root : {S("HKEY_LOCAL_MACHINE"), S("HKEY_CURRENT_USER")}) {
        QSettings reg(root + S("\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\") + exeName, QSettings::NativeFormat);
        QString p = reg.value(S("Default")).toString().trimmed();
        if (p.startsWith(QLatin1Char('"')) && p.endsWith(QLatin1Char('"')) && p.size() > 1) p = p.mid(1, p.size() - 2);
        if (!p.isEmpty() && QFileInfo(p).isFile()) return p;
    }
#else
    Q_UNUSED(exeName)
#endif
    return {};
}

} // namespace

// ---- браузеры ----

QList<BrowserType> Browsers::all() {
    return {BrowserType::FIREFOX, BrowserType::EDGE, BrowserType::CHROME, BrowserType::YANDEX,
            BrowserType::OPERA, BrowserType::OPERA_GX, BrowserType::BRAVE, BrowserType::VIVALDI};
}

QString Browsers::key(BrowserType t) {
    switch (t) {
    case BrowserType::FIREFOX: return S("FIREFOX");
    case BrowserType::EDGE: return S("EDGE");
    case BrowserType::CHROME: return S("CHROME");
    case BrowserType::YANDEX: return S("YANDEX");
    case BrowserType::OPERA: return S("OPERA");
    case BrowserType::OPERA_GX: return S("OPERA_GX");
    case BrowserType::BRAVE: return S("BRAVE");
    case BrowserType::VIVALDI: return S("VIVALDI");
    }
    return {};
}

std::optional<BrowserType> Browsers::fromKey(const QString &k) {
    for (const auto t : all())
        if (key(t) == k) return t;
    return std::nullopt;
}

QString Browsers::displayName(BrowserType t) {
    switch (t) {
    case BrowserType::FIREFOX: return S("Mozilla Firefox");
    case BrowserType::EDGE: return S("Microsoft Edge");
    case BrowserType::CHROME: return S("Google Chrome");
    case BrowserType::YANDEX: return S("Яндекс Браузер");
    case BrowserType::OPERA: return S("Opera");
    case BrowserType::OPERA_GX: return S("Opera GX");
    case BrowserType::BRAVE: return S("Brave");
    case BrowserType::VIVALDI: return S("Vivaldi");
    }
    return {};
}

QString Browsers::icon(BrowserType t) {
    switch (t) {
    case BrowserType::FIREFOX: return S("🦊");
    case BrowserType::YANDEX: return S("🔴");
    case BrowserType::OPERA: return S("⭕");
    case BrowserType::OPERA_GX: return S("🎮");
    case BrowserType::BRAVE: return S("🦁");
    case BrowserType::VIVALDI: return S("⚡");
    default: return S("🌐");
    }
}

QString Browsers::executable(BrowserType t) {
    {
        QMutexLocker l(&g_exeLock);
        if (g_exeCache.contains(int(t))) return g_exeCache.value(int(t));
    }
    const QString local = envDir("LOCALAPPDATA");
    const QString pf = qEnvironmentVariableIsSet("ProgramFiles") ? envDir("ProgramFiles") : S("C:\\Program Files");
    const QString pf86 = qEnvironmentVariableIsSet("ProgramFiles(x86)") ? envDir("ProgramFiles(x86)") : S("C:\\Program Files (x86)");
    QStringList c;
    QString exeName;
    switch (t) {
    case BrowserType::EDGE:
        c = {pf86 + S("\\Microsoft\\Edge\\Application\\msedge.exe"), pf + S("\\Microsoft\\Edge\\Application\\msedge.exe"),
             local + S("\\Microsoft\\Edge\\Application\\msedge.exe")};
        exeName = S("msedge.exe");
        break;
    case BrowserType::CHROME:
        c = {pf + S("\\Google\\Chrome\\Application\\chrome.exe"), pf86 + S("\\Google\\Chrome\\Application\\chrome.exe"),
             local + S("\\Google\\Chrome\\Application\\chrome.exe")};
        exeName = S("chrome.exe");
        break;
    case BrowserType::YANDEX:
        c = {local + S("\\Yandex\\YandexBrowser\\Application\\browser.exe"), pf + S("\\Yandex\\YandexBrowser\\Application\\browser.exe"),
             pf86 + S("\\Yandex\\YandexBrowser\\Application\\browser.exe")};
        exeName = S("browser.exe");
        break;
    case BrowserType::BRAVE:
        c = {pf + S("\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"), pf86 + S("\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
             local + S("\\BraveSoftware\\Brave-Browser\\Application\\brave.exe")};
        exeName = S("brave.exe");
        break;
    case BrowserType::OPERA:
        c = {local + S("\\Programs\\Opera\\opera.exe"), pf + S("\\Opera\\launcher.exe"), pf86 + S("\\Opera\\launcher.exe")};
        exeName = S("opera.exe");
        break;
    case BrowserType::OPERA_GX:
        c = {local + S("\\Programs\\Opera GX\\opera.exe"), pf + S("\\Opera GX\\launcher.exe")};
        exeName = S("opera.exe");
        break;
    case BrowserType::VIVALDI:
        c = {local + S("\\Vivaldi\\Application\\vivaldi.exe"), pf + S("\\Vivaldi\\Application\\vivaldi.exe")};
        exeName = S("vivaldi.exe");
        break;
    case BrowserType::FIREFOX:
        c = {pf + S("\\Mozilla Firefox\\firefox.exe"), pf86 + S("\\Mozilla Firefox\\firefox.exe")};
        exeName = S("firefox.exe");
        break;
    }
    QString found;
#ifdef Q_OS_WIN
    for (const auto &p : c)
        if (!p.startsWith(QLatin1Char('\\')) && QFileInfo(p).isFile()) { found = p; break; }
    if (found.isEmpty()) found = findInRegistry(exeName);
#else
    // Проверка на Linux (разработка): Chromium из системы под видом Edge/Chrome
    Q_UNUSED(c)
    Q_UNUSED(exeName)
    if (t == BrowserType::EDGE || t == BrowserType::CHROME) {
        for (const auto &p : {S("/usr/bin/chromium"), S("/usr/bin/chromium-browser"), S("/usr/bin/google-chrome")})
            if (QFileInfo(p).isFile()) { found = p; break; }
        if (found.isEmpty() && qEnvironmentVariableIsSet("SM_CHROMIUM")) found = qEnvironmentVariable("SM_CHROMIUM");
    }
#endif
    QMutexLocker l(&g_exeLock);
    g_exeCache.insert(int(t), found);
    return found;
}

QString DetectedBrowser::title() const {
    return Browsers::icon(type) + QLatin1Char(' ') + Browsers::displayName(type) +
           (!profileName.isEmpty() && profileName != S("Default") ? S(" (%1)").arg(profileName) : QString());
}

QList<DetectedBrowser> detectBrowsers() {
    {
        QMutexLocker l(&g_exeLock);
        g_exeCache.clear(); // окно «Трекеры» открыли: браузер могли поставить только что
    }
    QList<DetectedBrowser> out;
    const QString local = envDir("LOCALAPPDATA"), roaming = envDir("APPDATA");

    // 1. Firefox
    if (!roaming.isEmpty()) {
        const QDir ff(roaming + S("/Mozilla/Firefox/Profiles"));
        for (const auto &p : ff.entryInfoList(QDir::Dirs | QDir::NoDotAndDotDot)) {
            const QString db = p.absoluteFilePath() + S("/cookies.sqlite");
            if (QFile::exists(db)) out.append({BrowserType::FIREFOX, p.fileName(), db, {}});
        }
    }

    auto checkChromium = [&](BrowserType type, const QString &userData) {
        const QDir dir(userData);
        if (userData.isEmpty() || !dir.exists()) return false;
        const QString localState = dir.exists(S("Local State")) ? dir.filePath(S("Local State")) : QString();
        QStringList profiles;
        if (dir.exists(S("Default"))) profiles << S("Default");
        for (const auto &e : dir.entryList(QDir::Dirs | QDir::NoDotAndDotDot))
            if ((e.startsWith(S("Profile ")) || e == S("Default")) && !profiles.contains(e)) profiles << e;
        bool any = false;
        for (const auto &p : profiles) {
            const QString c1 = dir.filePath(p + S("/Network/Cookies")), c2 = dir.filePath(p + S("/Cookies"));
            const QString cookie = QFile::exists(c1) ? c1 : QFile::exists(c2) ? c2 : QString();
            if (!cookie.isEmpty()) { out.append({type, p, cookie, localState}); any = true; }
        }
        return any;
    };
    auto withFallback = [&](BrowserType type, const QString &userData) {
        const bool found = !userData.isEmpty() && checkChromium(type, userData);
        if (!found && !Browsers::executable(type).isEmpty()) {
            const QDir prof(BrowserBridge::profileDir(type));
            out.append({type, S("Default"), prof.filePath(S("Default/Network/Cookies")),
                        prof.exists(S("Local State")) ? prof.filePath(S("Local State")) : QString()});
        }
    };
    const auto at = [](const QString &base, const char *rel) { return base.isEmpty() ? QString() : base + QLatin1Char('/') + QString::fromUtf8(rel); };
    withFallback(BrowserType::EDGE, at(local, "Microsoft/Edge/User Data"));
    withFallback(BrowserType::CHROME, at(local, "Google/Chrome/User Data"));
    withFallback(BrowserType::YANDEX, at(local, "Yandex/YandexBrowser/User Data"));
    withFallback(BrowserType::OPERA, at(roaming, "Opera Software/Opera Stable"));
    withFallback(BrowserType::OPERA_GX, at(roaming, "Opera Software/Opera GX Stable"));
    withFallback(BrowserType::BRAVE, at(local, "BraveSoftware/Brave-Browser/User Data"));
    withFallback(BrowserType::VIVALDI, at(local, "Vivaldi/User Data"));
    return out;
}

// ---- процесс браузера ----

namespace {

#ifdef Q_OS_WIN
static std::atomic<DWORD> s_activeVisiblePid{0};

struct SM_UNICODE_STRING {
    USHORT Length;
    USHORT MaximumLength;
    PWSTR Buffer;
};

using pfnNtQueryInformationProcess = NTSTATUS(NTAPI *)(
    HANDLE ProcessHandle,
    ULONG ProcessInformationClass,
    PVOID ProcessInformation,
    ULONG ProcessInformationLength,
    PULONG ReturnLength
);

QString getProcessCommandLine(HANDLE process) {
    static auto pNtQuery = []() -> pfnNtQueryInformationProcess {
        HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
        if (!ntdll) ntdll = LoadLibraryW(L"ntdll.dll");
        return ntdll ? reinterpret_cast<pfnNtQueryInformationProcess>(GetProcAddress(ntdll, "NtQueryInformationProcess")) : nullptr;
    }();
    if (!pNtQuery) return {};

    ULONG retLen = 0;
    // ProcessCommandLineInformation = 60
    pNtQuery(process, 60, nullptr, 0, &retLen);
    if (retLen == 0) return {};

    QByteArray buf(int(retLen), 0);
    NTSTATUS status = pNtQuery(process, 60, buf.data(), retLen, &retLen);

    if (status != 0) return {};
    auto *uStr = reinterpret_cast<SM_UNICODE_STRING *>(buf.data());
    if (!uStr->Buffer || uStr->Length == 0) return {};
    return QString::fromWCharArray(uStr->Buffer, int(uStr->Length / sizeof(wchar_t)));
}

bool usesTrackerProfile(const QString &commandLine, const QString &appDir, const QString &onlyProfile) {
    if (commandLine.isEmpty()) return false;
    int argc = 0;
    auto argv = CommandLineToArgvW(reinterpret_cast<LPCWSTR>(commandLine.utf16()), &argc);
    if (!argv) return false;

    const auto flag = S("--user-data-dir=");
    QString profile;
    for (int i = 1; i < argc; ++i) {
        const auto arg = QString::fromWCharArray(argv[i]);
        if (arg.startsWith(flag)) profile = arg.mid(flag.size());
    }
    LocalFree(argv);
    if (profile.isEmpty() || QDir::isRelativePath(profile)) return false;

    const QString path = QDir::cleanPath(QDir::fromNativeSeparators(profile));
    if (!onlyProfile.isEmpty()) return path.compare(onlyProfile, Qt::CaseInsensitive) == 0;
    const QFileInfo dir(path);
    return dir.fileName().endsWith(S("_tracker_profile"), Qt::CaseInsensitive)
        && dir.absolutePath().compare(appDir, Qt::CaseInsensitive) == 0;
}

void cleanOrphanTrackerProcesses(const QString &profile = {}) {
    // У обычной и Debug-сборок разные каталоги данных, но одинаковые имена профилей.
    const QString appDir = QDir(AppDir::dir()).absolutePath();
    const QString onlyProfile = profile.isEmpty() ? QString() : QDir(profile).absolutePath();
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return;

    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof pe;
    const DWORD myPid = GetCurrentProcessId();
    const DWORD activeVis = s_activeVisiblePid.load();

    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID == 0 || pe.th32ProcessID == myPid) continue;
            if (activeVis != 0 && (pe.th32ProcessID == activeVis || pe.th32ParentProcessID == activeVis)) continue;
            HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                                         FALSE, pe.th32ProcessID);
            if (!process) continue;
            if (usesTrackerProfile(getProcessCommandLine(process), appDir, onlyProfile)) {
                PlayerLog::write(S("[trackers] cleanOrphanTrackerProcesses: terminating orphan pid %1").arg(pe.th32ProcessID));
                TerminateProcess(process, 0);
            }
            CloseHandle(process);
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
}
#else
void cleanOrphanTrackerProcesses() {}
#endif

/// Процесс браузера и всё, что его держит: Job Object (закрыть — и все процессы браузера закрыты), скрытый рабочий стол.
struct Proc {
    qint64 pid = 0;
#ifdef Q_OS_WIN
    QString profile;
    HANDLE process = nullptr, thread = nullptr, job = nullptr;
    HDESK desk = nullptr;
#endif
    QProcess *qp = nullptr;

    bool running() const {
#ifdef Q_OS_WIN
        if (process) return WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
#endif
        return qp && qp->state() != QProcess::NotRunning;
    }
    bool waitExit(int ms) {
#ifdef Q_OS_WIN
        if (process) return WaitForSingleObject(process, DWORD(ms)) == WAIT_OBJECT_0;
#endif
        return !qp || qp->waitForFinished(ms);
    }
    void kill() {
#ifdef Q_OS_WIN
        // 1. Собираем всё дерево дочерних процессов (GPU, renderers, utility, crashpad)
        QSet<DWORD> toKill;
        if (pid > 0) {
            toKill.insert(DWORD(pid));
            HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap != INVALID_HANDLE_VALUE) {
                PROCESSENTRY32W pe{};
                pe.dwSize = sizeof pe;
                QHash<DWORD, QList<DWORD>> children;
                if (Process32FirstW(snap, &pe)) {
                    do {
                        children[pe.th32ParentProcessID].append(pe.th32ProcessID);
                    } while (Process32NextW(snap, &pe));
                }
                CloseHandle(snap);

                QList<DWORD> q;
                q.append(DWORD(pid));
                while (!q.isEmpty()) {
                    DWORD parent = q.takeFirst();
                    for (DWORD child : children.value(parent)) {
                        if (!toKill.contains(child)) {
                            toKill.insert(child);
                            q.append(child);
                        }
                    }
                }
            }
        }
        if (job) { TerminateJobObject(job, 0); CloseHandle(job); job = nullptr; }
        for (DWORD p : toKill) {
            HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, p);
            if (h) {
                TerminateProcess(h, 0);
                CloseHandle(h);
            }
        }
        if (process) {
            TerminateProcess(process, 0);
            CloseHandle(process);
            process = nullptr;
        }
        if (thread) { CloseHandle(thread); thread = nullptr; }
        if (desk) { CloseDesktop(desk); desk = nullptr; }
#endif
        if (qp) {
            qp->kill();
            qp->waitForFinished(1000);
            delete qp; qp = nullptr;
        }
#ifdef Q_OS_WIN
        if (pid && !profile.isEmpty()) cleanOrphanTrackerProcesses(profile);
        profile.clear();
#endif
        pid = 0;
    }
};

enum class Launch { Hidden, Headless, Visible };

#ifdef Q_OS_WIN
/// По правилам CommandLineToArgvW: путь профиля с «\» в конце иначе съедал закрывающую кавычку.
QString quoteArg(const QString &a) { return core::Safety::quoteWindowsArg(a); }

HANDLE killOnCloseJob(HANDLE process) {
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return nullptr;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info, sizeof info);
    if (!AssignProcessToJobObject(job, process)) { CloseHandle(job); return nullptr; }
    return job;
}
#endif

/// Запуск браузера. Hidden — на скрытом рабочем столе (не вышло создать его — без окна, --headless=new).
bool launch(Proc &p, const QString &exe, const QString &profile, QStringList args, Launch mode) {
    args.prepend(S("--user-data-dir=") + QDir::toNativeSeparators(profile));
#ifdef Q_OS_WIN
    HDESK desk = nullptr;
    if (mode == Launch::Hidden) {
        desk = CreateDesktopW(L"SuslikHiddenDesktop", nullptr, nullptr, 0, GENERIC_ALL, nullptr);
        if (!desk) mode = Launch::Headless; // иначе окно браузера выскочило бы поверх всего
    }
    if (mode == Launch::Headless) args.prepend(S("--headless=new"));
    QString cmd = quoteArg(QDir::toNativeSeparators(exe));
    for (const auto &a : args) cmd += QLatin1Char(' ') + quoteArg(a);
    std::wstring wcmd = cmd.toStdWString();
    wchar_t deskName[] = L"SuslikHiddenDesktop";
    STARTUPINFOW si{};
    si.cb = sizeof si;
    if (desk) si.lpDesktop = deskName;
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(nullptr, wcmd.data(), nullptr, nullptr, FALSE, CREATE_SUSPENDED, nullptr, nullptr, &si, &pi)) {
        if (desk) CloseDesktop(desk);
        return false;
    }
    p.process = pi.hProcess;
    p.profile = profile;
    p.thread = pi.hThread;
    p.pid = pi.dwProcessId;
    p.desk = desk;
    // в Job Object — только для фонового/безголового запуска, чтобы не ломать песочницу и жизненный цикл видимого Edge
    if (mode != Launch::Visible) {
        p.job = killOnCloseJob(pi.hProcess);
    }
    ResumeThread(pi.hThread);
    return true;
#else
    if (mode != Launch::Visible) args.prepend(S("--headless=new"));
    p.qp = new QProcess;
    p.qp->setProcessChannelMode(QProcess::ForwardedErrorChannel);
    p.qp->setStandardOutputFile(QProcess::nullDevice());
    p.qp->start(exe, args);
    if (!p.qp->waitForStarted(5000)) { delete p.qp; p.qp = nullptr; return false; }
    p.pid = p.qp->processId();
    return true;
#endif
}

int freePort() {
    QTcpServer s;
    s.listen(QHostAddress::LocalHost, 0);
    const int port = s.serverPort();
    s.close();
    return port;
}

QStringList browserArgs(int port, bool visible = false) {
    QStringList args = {
        S("--remote-debugging-port=%1").arg(port),
        S("--disable-blink-features=AutomationControlled"),
        S("--no-first-run"),
        S("--no-default-browser-check")
    };
    if (!visible) {
        args << S("--disable-background-mode")
             << S("--no-service-autorun")
             << S("--disable-breakpad")
             << S("--password-store=basic");
    }
    return args;
}

/// Строка JS из значения: «"текст"» с экранированием.
QString jsQuote(const QString &s) {
    const QByteArray a = QJsonDocument(QJsonArray{s}).toJson(QJsonDocument::Compact);
    return QString::fromUtf8(a.mid(1, a.size() - 2));
}

int timeoutWithin(const QDeadlineTimer &deadline, int timeoutMs) {
    return deadline.isForever() ? timeoutMs : int(std::min<qint64>(deadline.remainingTime(), timeoutMs));
}

} // namespace

// ---- рабочий поток ----

/// Всё, что делает браузер, — в одном потоке и по одному (как mutex у Kotlin-версии): запросы пишутся «сверху вниз»,
/// ожидания крутят события потока (сокет CDP, ответы HTTP).
class BrowserBridge::Worker : public QObject {
public:
    static constexpr int IDLE_SHUTDOWN_MS = 15000;

    std::atomic<bool> aborting{false};

    Worker() {
        m_idle.setParent(this);
        m_idle.setSingleShot(true);
        connect(&m_idle, &QTimer::timeout, this, [this] { if (!m_running) pump(); });
    }

    void enqueue(std::function<void()> job) {
        m_queue.push_back(std::move(job));
        if (!m_running) pump();
    }

    void shutdownNow() {
        aborting = true;
        if (!m_running) pump();
    }

    // ---- задания (поток браузера) ----

    struct SearchOut { std::optional<QString> json; QString error; };
    SearchOut search(const QString &baseUrl, const QString &query, const CookieList &cookies) {
        QElapsedTimer clock; clock.start();
        const auto over = [&] { return clock.elapsed() > 25000 || aborting; };
        QString err;
        const int port = ensureRunning(&err);
        if (!port) {
            PlayerLog::write(S("[trackers] rutracker search: browser unavailable: %1").arg(err));
            return {std::nullopt, {}};
        }
        Tab tab(this, port);
        if (!tab.ok) {
            PlayerLog::write(S("[trackers] rutracker search: failed to open CDP tab (port %1, http=%2)").arg(port).arg(tab.httpCode));
            return {std::nullopt, {}};
        }
        setCookies(tab, baseUrl, cookies, false);

        const QString base = trimSlash(baseUrl);
        // Поиск напрямую по tracker.php?nm=... без длинного списка f=... (200+ разделов в GET
        // вешают/таймаутят навигацию); не-видео разделы отсеиваются при разборе результатов.
        const QString encodedQuery = QString::fromLatin1(Cp1251::urlEncode(query));
        const QString target = base + S("/forum/tracker.php?nm=") + encodedQuery;
        const auto nr = tab.cdp.send(S("Page.navigate"), {{S("url"), target}}, 10000);
        QString navNote = nr ? nr->value(S("result")).toObject().value(S("errorText")).toString() : S("nav-timeout");
        if (navNote.isEmpty()) navNote = S("ok");

        static const QString js = S(R"js((() => {
  const table = document.getElementById('tor-tbl');
  if (!table) {
    if (location.protocol === 'chrome-error:') return '__NETERR__';
    if (document.querySelector('input[name="login_username"]')) return '__LOGIN__';
    if (document.body && (document.body.innerText.includes('Не найдено') || document.body.innerText.includes('Результатов поиска: 0'))) return '[]';
    if (/just a moment|один момент|attention required|access denied|sorry, you have been blocked|подождите/i.test(document.title) || document.querySelector('#challenge-form, .cf-turnstile, #cf-wrapper, #cf-error-details, iframe[src*="challenges.cloudflare.com"]')) return '__CF__';
    return '';
  }
  const rows = table.querySelectorAll('tr.hl-tr, tr.tCenter, tr[id^="trs-tr-"]');
  if (!rows || rows.length === 0) return '[]';
  const items = [];
  for (const r of rows) {
    const link = r.querySelector('a.tLink, a[href*="viewtopic.php?t="]');
    if (!link) continue;
    const href = link.getAttribute('href') || '';
    const tMatch = href.match(/viewtopic\.php\?t=(\d+)/);
    const topicId = tMatch ? tMatch[1] : '';
    if (!topicId) continue;
    const title = link.textContent.trim();
    if (!title) continue;
    const forumEl = r.querySelector('a.f, a[href*="tracker.php?f="], a[href*="viewforum.php?f="]');
    const forum = forumEl ? forumEl.textContent.trim() : '';
    const sizeEl = r.querySelector('td.tor-size');
    const sizeBytes = sizeEl ? (parseInt(sizeEl.getAttribute('data-ts_text') || '0', 10) || 0) : 0;
    const seedEl = r.querySelector('.seedmed');
    const seeds = seedEl ? (parseInt(seedEl.textContent.replace(/\D/g, ''), 10) || 0) : 0;
    const leechEl = r.querySelector('.leechmed');
    const leeches = leechEl ? (parseInt(leechEl.textContent.replace(/\D/g, ''), 10) || 0) : 0;
    const magnetEl = r.querySelector('a[href^="magnet:"]');
    const magnet = magnetEl ? magnetEl.getAttribute('href') : '';
    items.push({ topicId, title, forum, sizeBytes, seeds, leeches, magnet });
  }
  return JSON.stringify(items);
})())js");
        QString last;
        for (int attempt = 0; attempt < 28 && !over(); ++attempt) {
            if (tab.cdp.ws.state() != QAbstractSocket::ConnectedState) break;
            sleepMs(400);
            const QString v = evalString(tab.cdp, js);
            if (v == S("__LOGIN__")) return {std::nullopt, S("куки не приняты — обновите bb_session в «Трекеры»")};
            if (v == S("__NETERR__")) {
                PlayerLog::write(S("[trackers] rutracker search: browser network error (%1)").arg(pageSummary(tab.cdp)));
                return {std::nullopt, {}};
            }
            if (v.startsWith(QLatin1Char('[')) && v.endsWith(QLatin1Char(']'))) {
                const QJsonArray initial = QJsonDocument::fromJson(v.toUtf8()).array();
                const int rawCount = initial.size();
                const int videoCount = RuTracker::parseJsonResults(v).size();
                // Страница близка к лимиту 50, и фильтр снял хотя бы 40% выдачи. Ищем ещё в видео-разделах.
                if (rawCount >= 40 && videoCount * 5 <= rawCount * 3 && clock.elapsed() < 20000 && !over()) {
                    const int rem = int(std::min<qint64>(10000, 25000 - clock.elapsed()));
                    const QString refined = searchVideoForums(tab.cdp, encodedQuery, rem);
                    const QJsonArray extra = QJsonDocument::fromJson(refined.toUtf8()).array();
                    if (!extra.isEmpty()) {
                        // Отдельный список видео-разделов может не включать все разделы исходной выдачи.
                        QJsonArray merged = initial;
                        QSet<QString> seen;
                        for (const auto &row : initial) seen.insert(row.toObject().value(S("topicId")).toString());
                        for (const auto &row : extra) {
                            const QString id = row.toObject().value(S("topicId")).toString();
                            if (id.isEmpty() || seen.contains(id)) continue;
                            seen.insert(id);
                            merged.append(row);
                        }
                        const QString mergedJson = QString::fromUtf8(QJsonDocument(merged).toJson(QJsonDocument::Compact));
                        const int mergedVideoCount = RuTracker::parseJsonResults(mergedJson).size();
                        if (mergedVideoCount > videoCount) {
                            PlayerLog::write(S("[trackers] rutracker search: video-forum POST refined %1 -> %2 video hits (raw %3)")
                                                 .arg(videoCount).arg(mergedVideoCount).arg(rawCount));
                            return {mergedJson, {}};
                        }
                    }
                }
                return {v, {}};
            }
            if (!v.isEmpty()) last = v;
        }
        PlayerLog::write(S("[trackers] rutracker search: no results after %1ms (nav=%2, last=%3, %4)")
                             .arg(clock.elapsed()).arg(navNote, last.isEmpty() ? S("empty") : last, pageSummary(tab.cdp)));
        if (last == S("__CF__")) return {std::nullopt, S("Cloudflare не пропустил проверку — повторите поиск позже")};
        return {std::nullopt, {}};
    }

    QByteArray torrent(const QString &baseUrl, const QString &topicId, const CookieList &cookies) {
        QString err;
        const int port = ensureRunning(&err);
        if (!port) return {};
        Tab tab(this, port);
        if (!tab.ok) return {};
        setCookies(tab, baseUrl, cookies, false);
        tab.cdp.send(S("Page.navigate"), {{S("url"), trimSlash(baseUrl) + S("/forum/viewtopic.php?t=") + topicId}});
        for (int i = 0; i < 16 && !aborting; ++i) {
            sleepMs(400);
            const auto r = tab.cdp.send(S("Runtime.evaluate"), {{S("expression"), S("document.readyState === 'complete'")}, {S("returnByValue"), true}});
            if (r && r->value(S("result")).toObject().value(S("result")).toObject().value(S("value")).toBool()) break;
        }
        const QString js = S(R"js(new Promise((resolve) => {
  fetch('/forum/dl.php?t=%1', { credentials: 'include' })
    .then(r => r.blob())
    .then(blob => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.readAsDataURL(blob); })
    .catch(() => resolve(''));
}))js").arg(topicId);
        const auto r = tab.cdp.send(S("Runtime.evaluate"), {{S("expression"), js}, {S("awaitPromise"), true}, {S("returnByValue"), true}}, 12000);
        const QString b64 = r ? r->value(S("result")).toObject().value(S("result")).toObject().value(S("value")).toString() : QString();
        return b64.isEmpty() ? QByteArray() : QByteArray::fromBase64(b64.toLatin1());
    }

    struct CheckOut { bool ok = false; QString message, cookie; };
    CheckOut check(const QString &baseUrl, const CookieList &cookies) {
        QString err;
        const int port = ensureRunning(&err);
        if (!port) return {false, err.isEmpty() ? S("Ошибка проверки подключения") : err, {}};
        Tab tab(this, port);
        if (!tab.ok) return {false, S("Не удалось подключиться к браузеру"), {}};
        setCookies(tab, baseUrl, cookies, true);
        const auto nr = tab.cdp.send(S("Page.navigate"), {{S("url"), trimSlash(baseUrl) + S("/forum/index.php")}}, 10000);
        QString navNote = nr ? nr->value(S("result")).toObject().value(S("errorText")).toString() : S("nav-timeout");
        if (navNote.isEmpty()) navNote = S("ok");
        static const QString js = S("(() => { "
            "if (location.protocol === 'chrome-error:') return '__NETERR__'; "
            "const u = document.querySelector('#logged-in-username, .logged-in-username, a[href*=\"mode=viewprofile\"] b'); "
            "if (u && u.innerText.trim()) return 'USER:' + u.innerText.trim(); "
            "if (document.querySelector('input[name=\"login_username\"]')) return '__LOGIN__'; "
            "if (/just a moment|один момент|attention required|access denied|sorry, you have been blocked|подождите/i.test(document.title) || document.querySelector('#challenge-form, .cf-turnstile, #cf-wrapper, #cf-error-details, iframe[src*=\"challenges.cloudflare.com\"]')) return '__CF__'; "
            "return ''; })()");
        QString last;
        for (int i = 0; i < 28 && !aborting; ++i) {
            if (tab.cdp.ws.state() != QAbstractSocket::ConnectedState) break;
            sleepMs(500);
            const QString v = evalString(tab.cdp, js);
            if (v.startsWith(S("USER:"))) {
                QString updated;
                if (const auto r = tab.cdp.send(S("Storage.getCookies"), {}))
                    updated = RuTracker::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl).value_or(QString());
                return {true, v.mid(5).trimmed(), updated};
            }
            if (v == S("__LOGIN__")) {
                PlayerLog::write(S("[trackers] rutracker check: session rejected (%1)").arg(pageSummary(tab.cdp)));
                return {false, S("Сессия не принята (обновите bb_session в %1)").arg(BrowserBridge::activeBrowserName()), {}};
            }
            if (v == S("__NETERR__")) {
                PlayerLog::write(S("[trackers] rutracker check: browser network error (%1)").arg(pageSummary(tab.cdp)));
                return {false, S("Не удалось открыть сайт через браузер (таймаут/ошибка сети)"), {}};
            }
            if (!v.isEmpty()) last = v;
        }
        PlayerLog::write(S("[trackers] rutracker check: failed (nav=%1, last=%2, %3)")
                             .arg(navNote, last.isEmpty() ? S("empty") : last, pageSummary(tab.cdp)));
        if (last == S("__CF__")) return {false, S("Cloudflare не пропустил проверку — попробуйте позже"), {}};
        return {false, S("Не удалось проверить авторизацию (таймаут ответа)"), {}};
    }

    std::optional<QString> existing(BrowserType type, const QString &baseUrl) {
        const QString exe = Browsers::executable(type);
        if (exe.isEmpty()) return std::nullopt;
        const QString prof = BrowserBridge::profileDir(type);
        const QFileInfo db(prof + S("/Default/Network/Cookies"));
        if (!db.exists() || db.size() == 0) return std::nullopt;

        if (runningFor(type)) {
            // Фоновый браузер уже работает с этим профилем: второй на том же профиле не открыл бы порт CDP
            Cdp cdp;
            if (openBrowserSession(cdp, m_port))
                if (const auto r = cdp.send(S("Storage.getCookies"), {}))
                    return RuTracker::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl);
            return std::nullopt;
        }
        Proc tmp;
        const int port = freePort();
        QStringList args = browserArgs(port);
        args << S("about:blank");
        if (!launch(tmp, exe, prof, args, Launch::Headless)) return std::nullopt;
        std::optional<QString> res;
        for (int i = 0; i < 25 && !aborting; ++i) {
            sleepMs(150);
            Cdp cdp;
            if (!openBrowserSession(cdp, port)) continue;
            if (const auto r = cdp.send(S("Storage.getCookies"), {}))
                res = RuTracker::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl);
            break;
        }
        tmp.kill();
        return res;
    }

    std::pair<bool, QString> login(BrowserType type, const QString &baseUrl, const std::function<void(QString)> &status) {
        PlayerLog::write(S("[trackers] login() started for %1, baseUrl=%2").arg(Browsers::displayName(type)).arg(baseUrl));
        const QString exe = Browsers::executable(type);
        const QString name = Browsers::displayName(type);
        if (exe.isEmpty()) return {false, tx(S("trackers.browser_not_found"), {{"browser", name}})};
        auto sessionOf = [](const QString &cookieHeader) -> QString {
            for (const auto &[k, v] : RuTracker::parseCookieMap(cookieHeader))
                if (k == S("bb_session")) return v;
            return {};
        };
        QString revokedSession;
        if (const auto have = existing(type, baseUrl); have && !sessionOf(*have).isEmpty()) {
            const BrowserType prevType = BrowserBridge::preferredType();
            BrowserBridge::setPreferredType(type);
            const auto chk = check(baseUrl, RuTracker::parseCookieMap(*have));
            if (chk.ok) {
                PlayerLog::write(S("[trackers] login() verified existing cookies in profile"));
                return {true, chk.cookie.isEmpty() ? *have : chk.cookie};
            }
            BrowserBridge::setPreferredType(prevType);
            revokedSession = sessionOf(*have);
            PlayerLog::write(S("[trackers] login() existing cookies rejected by server, opening login page"));
        }
        stopInternal(S("visible login")); // фоновый браузер держит профиль
        sleepMs(300);   // даём ОС гарантированно освободить файловые блокировки SingletonLock профиля

        Proc proc;
        const int port = freePort();
        QStringList args = browserArgs(port, true);
        args << trimSlash(baseUrl) + S("/forum/login.php");
        PlayerLog::write(S("[trackers] launching visible %1 on port %2").arg(name).arg(port));
        status(tx(S("trackers.browser_opening"), {{"browser", name}}));
        if (!launch(proc, exe, BrowserBridge::profileDir(type), args, Launch::Visible)) {
            PlayerLog::write(S("[trackers] launch visible %1 failed").arg(name));
            return {false, tx(S("trackers.browser_connect_failed"), {{"browser", name}})};
        }
#ifdef Q_OS_WIN
        s_activeVisiblePid = DWORD(proc.pid);
#endif
        PlayerLog::write(S("[trackers] visible %1 launched (pid %2), connecting to CDP...").arg(name).arg(proc.pid));
        Cdp cdp;
        bool connected = false;
        for (int i = 0; i < 30 && !connected && !aborting; ++i) { sleepMs(200); connected = openBrowserSession(cdp, port); }
        if (!connected) {
            PlayerLog::write(S("[trackers] visible %1 failed to connect to CDP on port %2").arg(name).arg(port));
#ifdef Q_OS_WIN
            s_activeVisiblePid = 0;
#endif
            proc.kill();
            return {false, tx(S("trackers.browser_connect_failed"), {{"browser", name}})};
        }
        PlayerLog::write(S("[trackers] visible %1 CDP connected, waiting for user login...").arg(name));
        status(tx(S("trackers.browser_login_prompt"), {{"browser", name}}));
        int consecutiveClosed = 0;
        for (int i = 0; i < 360 && !aborting; ++i) { // до 3 минут
            sleepMs(500);
            const bool running = proc.running();
            const bool wsConnected = (cdp.ws.state() == QAbstractSocket::ConnectedState);
            if (!running && !wsConnected) {
                // И процесс корня завершён, и веб-сокет CDP отключился
                ++consecutiveClosed;
                if (consecutiveClosed >= 2) {
                    PlayerLog::write(S("[trackers] visible %1 closed by user (proc dead and CDP disconnected)").arg(name));
#ifdef Q_OS_WIN
                    s_activeVisiblePid = 0;
#endif
                    proc.kill();
                    return {false, tx(S("trackers.browser_window_closed"))};
                }
            } else {
                consecutiveClosed = 0;
            }
            const auto r = cdp.send(S("Storage.getCookies"), {});
            if (!r) continue;
            const auto header = RuTracker::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl);
            const QString newSession = header ? sessionOf(*header) : QString();
            if (header && !newSession.isEmpty() && newSession != revokedSession) {
                PlayerLog::write(S("[trackers] visible %1 login successful (cookie %2 chars)").arg(name).arg(header->size())); // сами cookie в журнал не пишем
                status(tx(S("trackers.browser_login_success")));
                BrowserBridge::setPreferredType(type);
                cdp.send(S("Browser.close"), {}, 1500);
                proc.waitExit(1500);
#ifdef Q_OS_WIN
                s_activeVisiblePid = 0;
#endif
                proc.kill();
                return {true, *header};
            }
        }
        PlayerLog::write(S("[trackers] visible %1 login loop ended (timeout or aborting=%2)").arg(name).arg(aborting.load()));
#ifdef Q_OS_WIN
        s_activeVisiblePid = 0;
#endif
        proc.kill();
        return {false, tx(S("trackers.browser_timeout"))};
    }

    // ---- Kinozal ----

    SearchOut searchKinozal(const QString &baseUrl, const QString &query, const CookieList &cookies) {
        QElapsedTimer clock; clock.start();
        const QDeadlineTimer deadline(25000);
        QString err;
        const int port = ensureRunning(&err, deadline);
        if (!port) {
            PlayerLog::write(S("[trackers] kinozal search: browser unavailable after %1ms: %2").arg(clock.elapsed()).arg(err));
            return {std::nullopt, {}};
        }
        Tab tab(this, port, deadline);
        if (!tab.ok) {
            PlayerLog::write(S("[trackers] kinozal search: failed to open CDP tab after %1ms (port %2, http=%3)")
                                 .arg(clock.elapsed()).arg(port).arg(tab.httpCode));
            return {std::nullopt, {}};
        }
        setCookies(tab, baseUrl, cookies, false, deadline);

        const QString base = trimSlash(baseUrl);
        const QString target = base + S("/browse.php?s=") + QString::fromLatin1(Cp1251::urlEncode(query)) +
                               S("&g=0&c=0&v=0&d=0&w=0&t=0&f=0");
        const QUrl browseUrl(target);

        static const QString js = S(R"js((() => {
  if (location.protocol === 'chrome-error:') return '__NETERR__';
  if (/just a moment|один момент|attention required|access denied|sorry, you have been blocked|подождите/i.test(document.title) || document.querySelector('#challenge-form, .cf-turnstile, #cf-wrapper, #cf-error-details, iframe[src*="challenges.cloudflare.com"]')) return '__CF__';
  const login = document.readyState === 'complete' && document.querySelector('input[name="password"]') && !document.querySelector('a[href*="userdetails.php"], a[href*="logout"]');
  if (!location.pathname.endsWith('/browse.php')) return login ? '__LOGIN__' : '';
  if (document.readyState !== 'complete' && !document.querySelector('table.t_peer, tr.bg')) return '';
  const rows = document.querySelectorAll('table.t_peer tr.bg, table.t_peer tr.first, tr.bg');
  if (rows && rows.length > 0) {
    const items = [];
    for (const r of rows) {
      const link = r.querySelector('a[href*="details.php?id="]');
      if (!link) continue;
      const href = link.getAttribute('href') || '';
      const m = href.match(/details\.php\?id=(\d+)/);
      const topicId = m ? m[1] : '';
      if (!topicId) continue;
      const title = link.textContent.trim();
      if (!title) continue;
      const cells = [...r.querySelectorAll('td')].map(td => td.textContent.trim());
      const seedEl = r.querySelector('.sl_s');
      const leechEl = r.querySelector('.sl_p');
      const seeds = seedEl ? (parseInt(seedEl.textContent.replace(/\D/g, ''), 10) || 0) : (parseInt((cells[4] || '').replace(/\D/g, ''), 10) || 0);
      const leeches = leechEl ? (parseInt(leechEl.textContent.replace(/\D/g, ''), 10) || 0) : (parseInt((cells[5] || '').replace(/\D/g, ''), 10) || 0);
      const sizeText = cells[3] || cells.find(c => /\d[\d.,]*\s*(?:ТБ|ГБ|МБ|КБ|[KMGT]B)/i.test(c)) || '';
      const date = cells.find(c => /\b\d{2}\.\d{2}\.\d{4}\b/.test(c)) || '';
      const category = r.querySelector('td.bt img');
      const categoryId = category ? Number((category.getAttribute('onclick') || '').replace(/\D/g, '')) : 0;
      const forum = category ? (category.getAttribute('title') || category.getAttribute('alt') || '').trim() : '';
      items.push({ topicId, title, sizeText, seeds, leeches, date, categoryId, forum });
    }
    return JSON.stringify(items);
  }
  const body = document.body ? document.body.innerText : '';
  if (login) return '__LOGIN__';
  if (body.includes('Нет активных раздач') || body.includes('Ничего не найдено') || document.querySelector('table.t_peer, form[action*="browse.php"]')) return '[]';
  return '';
})())js");
        // Один бюджет для обоих переходов на browse.php и прогрева между ними.
        const auto remaining = [&](int limit) { return timeoutWithin(deadline, limit); };
        const auto connected = [&] {
            return !aborting && !deadline.hasExpired() && tab.cdp.ws.state() == QAbstractSocket::ConnectedState;
        };
        const auto navigate = [&](const QString &url, int timeoutMs) {
            if (connected()) tab.cdp.send(S("Page.navigate"), {{S("url"), url}}, remaining(timeoutMs));
        };
        bool sawChallenge = false;
        bool challengeOnPage = false;
        bool warmedUp = false;
        const auto initialCookies = connected() ? kinozalChallengeCookies(tab.cdp, browseUrl, remaining(400)) : std::nullopt;
        const QDeadlineTimer initialCleanup(600);
        const int pruned = initialCookies
            ? removeKinozalCookies(tab.cdp, *initialCookies, CookieCleanup::Invalid, (std::min)(deadline, initialCleanup))
            : 0;
        int reset = 0;
        const auto finish = [&](const QString &status, SearchOut result = {}, bool resetAfterTimeout = false) -> SearchOut {
            const QDeadlineTimer cleanup(900);
            if (resetAfterTimeout && !aborting) {
                // Уходим со страницы проверки, чтобы она не записала куку снова после очистки.
                tab.cdp.send(S("Page.navigate"), {{S("url"), S("about:blank")}}, timeoutWithin(cleanup, 250));
            }
            const auto finalCookies = aborting ? std::nullopt : kinozalChallengeCookies(tab.cdp, browseUrl, timeoutWithin(cleanup, 400));
            if (resetAfterTimeout && finalCookies &&
                std::any_of(finalCookies->cbegin(), finalCookies->cend(), [](const auto &cookie) { return cookie.isClearance(); })) {
                reset += removeKinozalCookies(tab.cdp, *finalCookies, CookieCleanup::All, cleanup);
            }
            if (pruned || reset || (finalCookies && std::any_of(finalCookies->cbegin(), finalCookies->cend(),
                                                                [](const auto &cookie) { return cookie.isClearance(); })))
                m_saveKinozalClearance = true;
            const auto count = result.json ? QJsonDocument::fromJson(result.json->toUtf8()).array().size() : 0;
            PlayerLog::write(S("[trackers] kinozal search: %1 after %2ms, challenge=%3, warmup=%4, hits=%5, "
                               "cf_clearance_before=%6, cf_clearance_last=%7, pruned_scopes=%8, reset_scopes=%9")
                                 .arg(status).arg(clock.elapsed()).arg(sawChallenge).arg(warmedUp).arg(count)
                                 .arg(clearanceSummary(initialCookies), clearanceSummary(finalCookies)).arg(pruned).arg(reset));
            return result;
        };

        const QDeadlineTimer initialPage(11500);
        navigate(target, 5000);
        QElapsedTimer challengeClock;
        while (connected()) {
            const QString v = evalString(tab.cdp, js, remaining(1000));
            if (v == S("__LOGIN__"))
                return finish(S("session rejected"), {std::nullopt, S("куки не приняты — обновите вход Kinozal в «Трекеры»")});
            if (v == S("__NETERR__")) return finish(S("browser network error"));
            if (v.startsWith(QLatin1Char('[')) && v.endsWith(QLatin1Char(']'))) return finish(S("ok"), {v, {}});
            if (v == S("__CF__")) {
                sawChallenge = true;
                challengeOnPage = true;
                m_saveKinozalClearance = true;
                if (!challengeClock.isValid()) challengeClock.start();
                if (!warmedUp && challengeClock.elapsed() >= 5000 && connected()) {
                    warmedUp = true;
                    navigate(base + S("/my.php"), 2000);
                    const QDeadlineTimer warmup(1500);
                    while (connected() && !warmup.hasExpired()) {
                        static const QString ready = S(R"js(
                            document.readyState === 'complete' && /\/(my|login)\.php$/.test(location.pathname) ? 'ready' : ''
                        )js");
                        if (evalString(tab.cdp, ready, remaining(250)) == S("ready")) break;
                        if (connected()) sleepMs(remaining(150));
                    }
                    // Дубликаты с одинаковым ключом CDP сбрасываем только после зависшей проверки.
                    if (connected()) {
                        const QDeadlineTimer retryCleanup(600);
                        if (const auto current = kinozalChallengeCookies(tab.cdp, browseUrl, remaining(300)))
                            reset = removeKinozalCookies(tab.cdp, *current, CookieCleanup::Mixed, (std::min)(deadline, retryCleanup));
                    }
                    challengeOnPage = false;
                    navigate(target, 5000);
                    continue;
                }
            }
            if (!sawChallenge && initialPage.hasExpired()) break;
            if (connected()) sleepMs(remaining(400));
        }
        if (aborting) return finish(S("cancelled"));
        if (tab.cdp.ws.state() != QAbstractSocket::ConnectedState) return finish(S("CDP disconnected"));
        if (sawChallenge)
            return finish(S("challenge timeout"),
                          {std::nullopt, S("Cloudflare не завершил проверку Kinozal в фоновом браузере — повторите поиск позже")},
                          challengeOnPage);
        return finish(S("page timeout"));
    }

    QString resolveKinozalHash(const QString &baseUrl, const QString &topicId, const CookieList &cookies) {
        QString err;
        const int port = ensureRunning(&err);
        if (!port) return {};
        Tab tab(this, port);
        if (!tab.ok) return {};
        setCookies(tab, baseUrl, cookies, false);
        tab.cdp.send(S("Page.navigate"), {{S("url"), trimSlash(baseUrl) + S("/details.php?id=") + topicId}});
        for (int i = 0; i < 16 && !aborting; ++i) {
            sleepMs(400);
            const auto r = tab.cdp.send(S("Runtime.evaluate"), {{S("expression"), S("document.readyState === 'complete'")}, {S("returnByValue"), true}});
            if (r && r->value(S("result")).toObject().value(S("result")).toObject().value(S("value")).toBool()) break;
        }
        const QString js = S(R"js(new Promise((resolve) => {
  const pick = (html) => {
    const s = String(html || '');
    const m = /Инфо\s*хеш[\s\S]{0,200}?\b([0-9a-f]{40})\b/i.exec(s)
      || /<li\b[^>]*>[^<]{0,40}:\s*([0-9a-f]{40})\s*<\/li>/i.exec(s)
      || /btih:([0-9a-f]{40})/i.exec(s);
    return m ? m[1].toLowerCase() : '';
  };
  fetch('/get_srv_details.php?id=%1&action=2', { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } })
    .then(r => r.text())
    .then(t => resolve(pick(t) || pick(document.documentElement.innerHTML)))
    .catch(() => resolve(pick(document.documentElement.innerHTML)));
}))js").arg(topicId);
        const auto r = tab.cdp.send(S("Runtime.evaluate"), {{S("expression"), js}, {S("awaitPromise"), true}, {S("returnByValue"), true}}, 12000);
        return r ? r->value(S("result")).toObject().value(S("result")).toObject().value(S("value")).toString().trimmed().toLower() : QString();
    }

    CheckOut checkKinozal(const QString &baseUrl, const CookieList &cookies) {
        QString err;
        const int port = ensureRunning(&err);
        if (!port) return {false, err.isEmpty() ? S("Ошибка проверки подключения") : err, {}};
        Tab tab(this, port);
        if (!tab.ok) return {false, S("Не удалось подключиться к браузеру"), {}};
        setCookies(tab, baseUrl, cookies, true);
        QString uid;
        for (const auto &[k, v] : cookies)
            if (k == S("uid")) { uid = v; break; }
        tab.cdp.send(S("Page.navigate"), {{S("url"), trimSlash(baseUrl) + S("/my.php")}});
        // /my.php проверяет сессию Kinozal. Доступ к /browse.php проверяется при поиске.
        const QString js = S(R"js((() => {
  if (location.protocol === 'chrome-error:') return '__NETERR__';
  if (/just a moment|один момент/i.test(document.title) || document.querySelector('#challenge-form, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')) return '__CF__';
  if (document.readyState !== 'complete') return '';
  if (document.querySelector('input[name="password"], form[action*="takelogin"]')) return '__LOGIN__';
  if (!location.pathname.endsWith('/my.php')) return '';
  const uid = %1;
  if (uid) {
    const selfLink = document.querySelector('a[href*="userdetails.php?id=' + uid + '"]');
    if (selfLink && selfLink.innerText.trim()) return 'USER:' + selfLink.innerText.trim();
  }
  const menuLink = document.querySelector('.menu a[href*="userdetails.php"], .mn_wrap a[href*="userdetails.php"], #main .menu a[href*="userdetails.php"]');
  if (menuLink && menuLink.innerText.trim()) return 'USER:' + menuLink.innerText.trim();
  if (document.querySelector('a[href*="logout"], a[href*="exit.php"]')) {
    const anyUser = document.querySelector('a[href*="userdetails.php"]');
    return 'USER:' + (anyUser && anyUser.innerText.trim() ? anyUser.innerText.trim() : 'Kinozal');
  }
  return '';
})())js").arg(jsQuote(uid));
        bool challenged = false;
        for (int i = 0; i < 28 && !aborting && tab.cdp.ws.state() == QAbstractSocket::ConnectedState; ++i) {
            sleepMs(500);
            const QString v = evalString(tab.cdp, js);
            if (v.startsWith(S("USER:"))) {
                QString updated;
                if (const auto r = tab.cdp.send(S("Storage.getCookies"), {}))
                    updated = Kinozal::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl).value_or(QString());
                return {true, v.mid(5).trimmed(), updated};
            }
            if (v == S("__LOGIN__")) return {false, S("Сессия не принята (обновите вход Kinozal в %1)").arg(BrowserBridge::activeBrowserName()), {}};
            if (v == S("__NETERR__")) break;
            if (v == S("__CF__")) challenged = true;
        }
        if (challenged) return {false, S("Cloudflare не завершил проверку страницы авторизации Kinozal"), {}};
        return {false, S("Не удалось проверить авторизацию (таймаут ответа)"), {}};
    }

    std::optional<QString> existingKinozal(BrowserType type, const QString &baseUrl) {
        const QString exe = Browsers::executable(type);
        if (exe.isEmpty()) return std::nullopt;
        const QString prof = BrowserBridge::profileDir(type);
        const QFileInfo db(prof + S("/Default/Network/Cookies"));
        if (!db.exists() || db.size() == 0) return std::nullopt;

        if (runningFor(type)) {
            Cdp cdp;
            if (openBrowserSession(cdp, m_port))
                if (const auto r = cdp.send(S("Storage.getCookies"), {}))
                    return Kinozal::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl);
            return std::nullopt;
        }
        Proc tmp;
        const int port = freePort();
        QStringList args = browserArgs(port);
        args << S("about:blank");
        if (!launch(tmp, exe, prof, args, Launch::Headless)) return std::nullopt;
        std::optional<QString> res;
        for (int i = 0; i < 25 && !aborting; ++i) {
            sleepMs(150);
            Cdp cdp;
            if (!openBrowserSession(cdp, port)) continue;
            if (const auto r = cdp.send(S("Storage.getCookies"), {}))
                res = Kinozal::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl);
            closeBrowser(cdp, tmp, 1500);
            break;
        }
        tmp.kill();
        return res;
    }

    std::pair<bool, QString> loginKinozal(BrowserType type, const QString &baseUrl, const std::function<void(QString)> &status) {
        PlayerLog::write(S("[trackers] loginKinozal() started for %1, baseUrl=%2").arg(Browsers::displayName(type)).arg(baseUrl));
        const QString exe = Browsers::executable(type);
        const QString name = Browsers::displayName(type);
        if (exe.isEmpty()) return {false, tx(S("trackers.browser_not_found"), {{"browser", name}})};
        auto passOf = [](const QString &cookieHeader) -> QString {
            for (const auto &[k, v] : Kinozal::parseCookieMap(cookieHeader))
                if (k == S("pass")) return v;
            return {};
        };
        QString revokedPass;
        if (const auto have = existingKinozal(type, baseUrl); have && !passOf(*have).isEmpty()) {
            const BrowserType prevType = BrowserBridge::preferredType();
            BrowserBridge::setPreferredType(type);
            const auto chk = checkKinozal(baseUrl, Kinozal::parseCookieMap(*have));
            if (chk.ok) {
                PlayerLog::write(S("[trackers] loginKinozal() verified existing cookies in profile"));
                return {true, chk.cookie.isEmpty() ? *have : chk.cookie};
            }
            BrowserBridge::setPreferredType(prevType);
            revokedPass = passOf(*have);
            PlayerLog::write(S("[trackers] loginKinozal() existing cookies rejected by server, opening login page"));
        }
        stopInternal(S("visible Kinozal login"));
        sleepMs(300);

        Proc proc;
        const int port = freePort();
        QStringList args = browserArgs(port, true);
        args << trimSlash(baseUrl) + S("/login.php");
        PlayerLog::write(S("[trackers] launching visible %1 for Kinozal on port %2").arg(name).arg(port));
        status(tx(S("trackers.browser_opening"), {{"browser", name}}));
        if (!launch(proc, exe, BrowserBridge::profileDir(type), args, Launch::Visible)) {
            PlayerLog::write(S("[trackers] launch visible %1 failed").arg(name));
            return {false, tx(S("trackers.browser_connect_failed"), {{"browser", name}})};
        }
#ifdef Q_OS_WIN
        s_activeVisiblePid = DWORD(proc.pid);
#endif
        Cdp cdp;
        bool connected = false;
        for (int i = 0; i < 30 && !connected && !aborting; ++i) { sleepMs(200); connected = openBrowserSession(cdp, port); }
        if (!connected) {
#ifdef Q_OS_WIN
            s_activeVisiblePid = 0;
#endif
            proc.kill();
            return {false, tx(S("trackers.browser_connect_failed"), {{"browser", name}})};
        }
        status(tx(S("trackers.browser_login_prompt"), {{"browser", name}}));
        int consecutiveClosed = 0;
        for (int i = 0; i < 360 && !aborting; ++i) {
            sleepMs(500);
            const bool running = proc.running();
            const bool wsConnected = (cdp.ws.state() == QAbstractSocket::ConnectedState);
            if (!running && !wsConnected) {
                ++consecutiveClosed;
                if (consecutiveClosed >= 2) {
#ifdef Q_OS_WIN
                    s_activeVisiblePid = 0;
#endif
                    proc.kill();
                    return {false, tx(S("trackers.browser_window_closed"))};
                }
            } else {
                consecutiveClosed = 0;
            }
            const auto r = cdp.send(S("Storage.getCookies"), {});
            if (!r) continue;
            const auto header = Kinozal::formatTrackerCookies(r->value(S("result")).toObject().value(S("cookies")).toArray(), baseUrl);
            const QString newPass = header ? passOf(*header) : QString();
            if (header && !newPass.isEmpty() && newPass != revokedPass) {
                PlayerLog::write(S("[trackers] visible %1 Kinozal login successful (cookie %2 chars)").arg(name).arg(header->size()));
                status(tx(S("trackers.browser_login_success")));
                BrowserBridge::setPreferredType(type);
                cdp.send(S("Browser.close"), {}, 1500);
                proc.waitExit(1500);
#ifdef Q_OS_WIN
                s_activeVisiblePid = 0;
#endif
                proc.kill();
                return {true, *header};
            }
        }
#ifdef Q_OS_WIN
        s_activeVisiblePid = 0;
#endif
        proc.kill();
        return {false, tx(S("trackers.browser_timeout"))};
    }

private:
    // ---- HTTP и CDP ----

    QNetworkAccessManager &nam() {
        if (!m_nam) m_nam = new QNetworkAccessManager(this);
        return *m_nam;
    }

    struct Http { bool ok = false; int code = 0; QByteArray body; };
    Http http(const QString &url, const QByteArray &verb = "GET", int timeoutMs = 2000) {
        QNetworkRequest req{QUrl(url)};
        req.setTransferTimeout(timeoutMs);
        QNetworkReply *r = nam().sendCustomRequest(req, verb);
        QEventLoop loop;
        QObject::connect(r, &QNetworkReply::finished, &loop, &QEventLoop::quit);
        QTimer::singleShot(timeoutMs + 200, &loop, &QEventLoop::quit);
        loop.exec();
        Http h;
        if (r->isFinished() && r->error() == QNetworkReply::NoError) {
            h.ok = true;
            h.code = r->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
            h.body = r->readAll();
        } else {
            r->abort();
        }
        r->deleteLater();
        return h;
    }

    static void sleepMs(int ms) {
        QEventLoop loop;
        QTimer::singleShot(ms, &loop, &QEventLoop::quit);
        loop.exec();
    }

    /// Сессия CDP: команды по одной, ответ — по id.
    class Cdp {
    public:
        bool open(const QString &url, int timeoutMs = 5000) {
            QEventLoop loop;
            QObject::connect(&ws, &QWebSocket::connected, &loop, &QEventLoop::quit);
            QObject::connect(&ws, &QWebSocket::disconnected, &loop, &QEventLoop::quit);
            QObject::connect(&ws, &QWebSocket::textMessageReceived, &ws, [this](const QString &m) {
                const auto o = QJsonDocument::fromJson(m.toUtf8()).object();
                const int id = o.value(S("id")).toInt(-1);
                if (id >= 0 && m_waiting.contains(id)) m_replies.insert(id, o);
            });
            QTimer::singleShot(timeoutMs, &loop, &QEventLoop::quit);
            ws.open(QUrl(url));
            loop.exec();
            return ws.state() == QAbstractSocket::ConnectedState;
        }
        std::optional<QJsonObject> send(const QString &method, const QJsonObject &params, int timeoutMs = 7000) {
            if (ws.state() != QAbstractSocket::ConnectedState) return std::nullopt;
            const int id = m_next++;
            m_waiting.insert(id);
            ws.sendTextMessage(QString::fromUtf8(QJsonDocument(QJsonObject{{S("id"), id}, {S("method"), method}, {S("params"), params}})
                                                      .toJson(QJsonDocument::Compact)));
            QElapsedTimer t; t.start();
            while (!m_replies.contains(id) && t.elapsed() < timeoutMs && ws.state() == QAbstractSocket::ConnectedState) {
                QEventLoop loop;
                QObject::connect(&ws, &QWebSocket::textMessageReceived, &loop, &QEventLoop::quit);
                QObject::connect(&ws, &QWebSocket::disconnected, &loop, &QEventLoop::quit);
                QTimer::singleShot(int(std::max<qint64>(1, timeoutMs - t.elapsed())), &loop, &QEventLoop::quit);
                if (!m_replies.contains(id)) loop.exec();
            }
            m_waiting.remove(id);
            if (!m_replies.contains(id)) return std::nullopt;
            return m_replies.take(id);
        }
        void close() { if (ws.state() != QAbstractSocket::UnconnectedState) ws.close(); }
        ~Cdp() { close(); }
        QWebSocket ws;
    private:
        int m_next = 1;
        QSet<int> m_waiting;
        QHash<int, QJsonObject> m_replies;
    };

    struct KinozalChallengeCookie {
        QJsonObject key;
        bool httpOnly;
        bool secure;
        bool persistent;

        bool isClearance() const { return key.value(S("name")).toString() == S("cf_clearance"); }
        bool looksValid() const { return httpOnly && secure && persistent; }
    };

    static std::optional<QList<KinozalChallengeCookie>> kinozalChallengeCookies(Cdp &cdp, const QUrl &url, int timeoutMs) {
        if (timeoutMs <= 0) return std::nullopt;
        // Network.getCookies может объединить записи с одним именем, доменом и путём.
        const auto response = cdp.send(S("Storage.getCookies"), {}, timeoutMs);
        const auto cookies = response ? response->value(S("result")).toObject().value(S("cookies")) : QJsonValue();
        if (!cookies.isArray()) return std::nullopt;
        const QString host = url.host().toLower();
        const QString path = url.path();
        const QString site = Kinozal::cookieDomain(url.toString());
        QList<KinozalChallengeCookie> result;
        for (const auto &entry : cookies.toArray()) {
            const auto cookie = entry.toObject();
            const auto name = cookie.value(S("name")).toString();
            if (name != S("cf_clearance") && name != S("__cf_bm")) continue;
            const auto domain = cookie.value(S("domain")).toString();
            const bool domainCookie = domain.startsWith(QLatin1Char('.'));
            const QString domainHost = (domainCookie ? domain.mid(1) : domain).toLower();
            if (domainHost != host &&
                (!domainCookie || !host.endsWith(S(".") + domainHost) ||
                 (domainHost != site && !domainHost.endsWith(S(".") + site)))) continue;
            const auto cookiePath = cookie.value(S("path")).toString();
            if (cookiePath.isEmpty() || (path != cookiePath &&
                !path.startsWith(cookiePath.endsWith(QLatin1Char('/')) ? cookiePath : cookiePath + QLatin1Char('/')))) continue;
            if (cookie.value(S("partitionKeyOpaque")).toBool()) continue;

            QJsonObject key{{S("name"), name}, {S("domain"), domain}, {S("path"), cookiePath}};
            if (cookie.contains(S("partitionKey"))) {
                const auto partition = cookie.value(S("partitionKey")).toObject();
                const QUrl topLevel(partition.value(S("topLevelSite")).toString());
                if (topLevel.scheme() != url.scheme() || (topLevel.host() != site && topLevel.host() != host) ||
                    !partition.value(S("hasCrossSiteAncestor")).isBool() || partition.value(S("hasCrossSiteAncestor")).toBool())
                    continue;
                key.insert(S("partitionKey"), partition);
            }
            result.append({key, cookie.value(S("httpOnly")).toBool(), cookie.value(S("secure")).toBool(),
                           cookie.value(S("expires")).toDouble(-1) > 0});
        }
        return result;
    }

    enum class CookieCleanup { Invalid, Mixed, All };

    int removeKinozalCookies(Cdp &cdp, const QList<KinozalChallengeCookie> &cookies, CookieCleanup cleanup, QDeadlineTimer deadline) {
        QList<QJsonObject> seen;
        int removed = 0;
        for (const auto &cookie : cookies) {
            if (aborting || deadline.hasExpired()) break;
            if (cleanup != CookieCleanup::All && (!cookie.isClearance() || cookie.looksValid())) continue;
            if (seen.contains(cookie.key)) continue;
            seen.append(cookie.key);
            if (cleanup != CookieCleanup::All) {
                // deleteCookies удаляет весь ключ, даже если исходные схема или порт у записей разные.
                const bool validInScope = std::any_of(cookies.cbegin(), cookies.cend(), [&](const auto &other) {
                    return other.key == cookie.key && other.looksValid();
                });
                if (validInScope != (cleanup == CookieCleanup::Mixed)) continue;
            }
            const auto r = cdp.send(S("Network.deleteCookies"), cookie.key, timeoutWithin(deadline, 200));
            if (r && r->value(S("result")).isObject()) ++removed;
        }
        return removed;
    }

    static QString clearanceSummary(const std::optional<QList<KinozalChallengeCookie>> &cookies) {
        if (!cookies) return S("unknown");
        QStringList flags;
        for (const auto &cookie : *cookies) {
            if (cookie.isClearance())
                flags << S("httpOnly=%1/secure=%2/persistent=%3").arg(cookie.httpOnly).arg(cookie.secure).arg(cookie.persistent);
        }
        return S("%1[%2]").arg(flags.size()).arg(flags.join(QLatin1Char(',')));
    }

    /// Новая вкладка (закрывается сама).
    struct Tab {
        Tab(Worker *w, int port, QDeadlineTimer deadline = QDeadlineTimer::Forever) : w(w), port(port) {
            if (deadline.hasExpired()) return;
            const auto r = w->http(S("http://127.0.0.1:%1/json/new?about:blank").arg(port), "PUT", timeoutWithin(deadline, 3000));
            httpCode = r.code;
            if (!r.ok || r.code != 200) return;
            const auto o = QJsonDocument::fromJson(r.body).object();
            id = o.value(S("id")).toString();
            ok = !id.isEmpty() && !deadline.hasExpired() &&
                 cdp.open(o.value(S("webSocketDebuggerUrl")).toString(), timeoutWithin(deadline, 5000));
        }
        ~Tab() {
            cdp.close();
            if (!id.isEmpty()) w->http(S("http://127.0.0.1:%1/json/close/%2").arg(port).arg(id), "GET", 1500);
        }
        Worker *w;
        int port;
        int httpCode = 0;
        QString id;
        Cdp cdp;
        bool ok = false;
    };

    bool openBrowserSession(Cdp &cdp, int port, int timeoutMs = 2000) {
        const auto r = http(S("http://127.0.0.1:%1/json/version").arg(port), "GET", timeoutMs);
        if (!r.ok || r.code != 200) return false;
        const QString ws = QJsonDocument::fromJson(r.body).object().value(S("webSocketDebuggerUrl")).toString();
        return !ws.isEmpty() && cdp.open(ws);
    }

    static QString evalString(Cdp &cdp, const QString &js, int timeoutMs = 7000) {
        const auto r = cdp.send(S("Runtime.evaluate"), {{S("expression"), js}, {S("returnByValue"), true}}, timeoutMs);
        return r ? r->value(S("result")).toObject().value(S("result")).toObject().value(S("value")).toString() : QString();
    }

    static QString searchVideoForums(Cdp &cdp, const QString &encodedQuery, int timeoutMs) {
        const QString js = S(R"js((async () => {
  try {
    const sel = document.querySelector('select#fs-main, select[name="f[]"], select[name="f"]');
    if (!sel) return '';
    const keep = /кино|видео|мульт|аниме|сериал/i, drop = /обуч|музык|игр|программ|книг|софт/i;
    const ids = [];
    const seen = new Set();
    for (const g of sel.querySelectorAll('optgroup')) {
      const label = g.getAttribute('label') || '';
      if (drop.test(label)) continue;
      const whole = keep.test(label);
      for (const o of g.querySelectorAll('option')) {
        if (!/^\d+$/.test(o.value) || seen.has(o.value)) continue;
        const name = o.textContent || '';
        if (whole || (keep.test(name) && !drop.test(name))) { seen.add(o.value); ids.push(o.value); }
      }
    }
    if (!ids.length) return '';
    const body = ids.map(id => 'f%5B%5D=' + id).join('&') + '&nm=' + %1 + '&o=10&s=2';
    const resp = await fetch('/forum/tracker.php', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (!resp.ok) return '';
    const html = new TextDecoder('windows-1251').decode(await resp.arrayBuffer());
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const table = doc.getElementById('tor-tbl');
    if (!table) return '';
    const rows = table.querySelectorAll('tr.hl-tr, tr.tCenter, tr[id^="trs-tr-"]');
    const items = [];
    for (const r of rows) {
      const link = r.querySelector('a.tLink, a[href*="viewtopic.php?t="]');
      if (!link) continue;
      const href = link.getAttribute('href') || '';
      const tMatch = href.match(/viewtopic\.php\?t=(\d+)/);
      const topicId = tMatch ? tMatch[1] : '';
      if (!topicId) continue;
      const title = link.textContent.trim();
      if (!title) continue;
      const forumEl = r.querySelector('a.f, a[href*="tracker.php?f="], a[href*="viewforum.php?f="]');
      const forum = forumEl ? forumEl.textContent.trim() : '';
      const sizeEl = r.querySelector('td.tor-size');
      const sizeBytes = sizeEl ? (parseInt(sizeEl.getAttribute('data-ts_text') || '0', 10) || 0) : 0;
      const seedEl = r.querySelector('.seedmed');
      const seeds = seedEl ? (parseInt(seedEl.textContent.replace(/\D/g, ''), 10) || 0) : 0;
      const leechEl = r.querySelector('.leechmed');
      const leeches = leechEl ? (parseInt(leechEl.textContent.replace(/\D/g, ''), 10) || 0) : 0;
      const magnetEl = r.querySelector('a[href^="magnet:"]');
      const magnet = magnetEl ? magnetEl.getAttribute('href') : '';
      items.push({ topicId, title, forum, sizeBytes, seeds, leeches, magnet });
    }
    return JSON.stringify(items);
  } catch (e) { return ''; }
})())js").arg(jsQuote(encodedQuery));
        const auto r = cdp.send(S("Runtime.evaluate"), {{S("expression"), js}, {S("awaitPromise"), true}, {S("returnByValue"), true}}, timeoutMs);
        return r ? r->value(S("result")).toObject().value(S("result")).toObject().value(S("value")).toString() : QString();
    }

    static QString pageSummary(Cdp &cdp) {
        if (cdp.ws.state() != QAbstractSocket::ConnectedState)
            return S("ws-state=%1, err=%2").arg(int(cdp.ws.state())).arg(cdp.ws.errorString());
        static const QString js = S(R"js((() => {
  try {
    const p = location.protocol === 'chrome-error:' ? 'chrome-error' : (location.origin + location.pathname);
    return 'state=' + document.readyState + ', url=' + p + ', title=' + String(document.title || '').slice(0, 80);
  } catch (e) { return 'eval-error'; }
})())js");
        const QString s = evalString(cdp, js);
        return s.isEmpty() ? S("cdp-no-reply(ws=%1)").arg(int(cdp.ws.state())) : s;
    }

    static QString trimSlash(QString s) { while (s.endsWith(QLatin1Char('/'))) s.chop(1); return s; }

    void setCookies(Tab &tab, const QString &baseUrl, const CookieList &cookies, bool withUrl,
                    QDeadlineTimer deadline = QDeadlineTimer::Forever) {
        const QString domain = QLatin1Char('.') + RuTracker::cookieDomain(baseUrl);
        for (const auto &[k, v] : cookies) {
            // cf_clearance и __cf_bm привязаны к TLS/UA-отпечатку конкретного браузера: не затираем ими собственный профиль Edge/Chrome
            if (k.compare(S("cf_clearance"), Qt::CaseInsensitive) == 0 ||
                k.compare(S("__cf_bm"), Qt::CaseInsensitive) == 0)
                continue;
            QJsonObject c{{S("name"), k}, {S("value"), v}, {S("domain"), domain}, {S("path"), S("/")}};
            if (withUrl) c.insert(S("url"), trimSlash(baseUrl) + QLatin1Char('/'));
            if (deadline.hasExpired()) break;
            tab.cdp.send(S("Network.setCookie"), c, timeoutWithin(deadline, 7000));
        }
    }

    // ---- фоновый браузер ----

    bool runningFor(BrowserType type) const {
        return m_port && m_browserType == type && m_proc.running();
    }

    int ensureRunning(QString *err, QDeadlineTimer deadline = QDeadlineTimer::Forever) {
        m_idle.stop();
        BrowserType type = BrowserBridge::preferredType();
        QString exe = Browsers::executable(type);
        // запасной браузер — со своим профилем и именем (type), а не выбранного
        for (const auto t : {BrowserType::EDGE, BrowserType::CHROME, BrowserType::YANDEX})
            if (exe.isEmpty()) { exe = Browsers::executable(t); if (!exe.isEmpty()) type = t; }
        if (exe.isEmpty()) {
            *err = S("Подходящий браузер (Edge, Chrome, Яндекс) не найден на компьютере");
            return 0;
        }
        if (runningFor(type)) return m_port;
        if (m_port) stopInternal(m_proc.running() ? S("profile changed") : S("process exited"));
        const int port = freePort();
        QStringList args = browserArgs(port);
        args << S("about:blank");
        if (!launch(m_proc, exe, BrowserBridge::profileDir(type), args, Launch::Hidden)) {
            *err = S("Не удалось запустить фоновый процесс браузера");
            return 0;
        }
        m_port = port;
        m_browserType = type;
        PlayerLog::write(S("[trackers] background %1 started (pid %2)").arg(Browsers::displayName(type)).arg(m_proc.pid));
        for (int i = 0; i < 30 && !aborting && !deadline.hasExpired(); ++i) {
            sleepMs(timeoutWithin(deadline, 200));
            if (deadline.hasExpired()) break;
            const auto r = http(S("http://127.0.0.1:%1/json/version").arg(port), "GET", timeoutWithin(deadline, 1000));
            if (r.ok && r.code == 200) return port;
        }
        PlayerLog::write(S("[trackers] background %1 did not respond on CDP port %2 (running=%3)")
                             .arg(Browsers::displayName(type)).arg(port).arg(m_proc.running()));
        stopInternal(S("startup failed"));
        *err = S("Не удалось запустить фоновый процесс браузера");
        return 0;
    }

    static void closeBrowser(Cdp &cdp, Proc &proc, int timeoutMs) {
        cdp.ws.sendTextMessage(S(R"({"id":1,"method":"Browser.close"})"));
        cdp.ws.flush();
        proc.waitExit(timeoutMs);
    }

    /// Просим браузер закрыться самому (допишет cookie и cf_clearance в профиль), потом закрываем всё.
    void stopInternal(const QString &reason, bool graceful = true) {
        m_idle.stop();
        if (m_port && graceful && m_proc.running()) {
            const auto r = http(S("http://127.0.0.1:%1/json/version").arg(m_port), "GET", 300);
            if (r.ok && r.code == 200) {
                Cdp cdp;
                if (cdp.open(QJsonDocument::fromJson(r.body).object().value(S("webSocketDebuggerUrl")).toString(), 500))
                    closeBrowser(cdp, m_proc, m_saveKinozalClearance ? 2500 : 500);
            }
        }
        if (m_proc.pid) PlayerLog::write(S("[trackers] background browser closed (pid %1, reason=%2)").arg(m_proc.pid).arg(reason));
        m_proc.kill();
        m_port = 0;
        m_browserType.reset();
        m_saveKinozalClearance = false;
    }

    void pump() {
        m_running = true;
        // Пока закрывается простаивающий браузер, новые задания ждут освобождения профиля.
        if (!aborting && m_queue.empty() && m_port) stopInternal(S("idle"));
        while (!aborting && !m_queue.empty()) {
            auto job = std::move(m_queue.front());
            m_queue.pop_front();
            m_idle.stop();
            job();
        }
        if (aborting) {
            m_queue.clear();
            stopInternal(S("shutdown"), m_saveKinozalClearance);
            QThread::currentThread()->quit();
        } else {
            // Браузер закрывается через 15 с без нового поиска
            if (m_port) m_idle.start(IDLE_SHUTDOWN_MS);
        }
        m_running = false;
    }

    QNetworkAccessManager *m_nam = nullptr;
    Proc m_proc;
    int m_port = 0;
    std::optional<BrowserType> m_browserType;
    QTimer m_idle;
    std::deque<std::function<void()>> m_queue;
    bool m_running = false;
    bool m_saveKinozalClearance = false;
};

// ---- снаружи ----

BrowserBridge &BrowserBridge::instance() {
    static BrowserBridge b;
    return b;
}

BrowserBridge::BrowserBridge() {
#ifdef Q_OS_WIN
    cleanOrphanTrackerProcesses();
#endif
    m_thread = new QThread;
    m_thread->setObjectName(S("browser-bridge"));
    m_worker = new Worker;
    m_worker->moveToThread(m_thread);
    QObject::connect(m_thread, &QThread::finished, m_worker, &QObject::deleteLater);
    m_thread->start();
}

BrowserBridge::~BrowserBridge() { shutdown(); }

void BrowserBridge::post(std::function<void()> job) {
    QMetaObject::invokeMethod(m_worker, [w = m_worker, job = std::move(job)]() mutable { w->enqueue(std::move(job)); }, Qt::QueuedConnection);
}

namespace {
/// Ответ — в поток получателя (GUI). Вызывается из потока браузера, где получателя трогать нельзя: его могли
/// удалить, пока шёл запрос. Поэтому событие идёт приложению, а жив ли получатель, проверяется уже в его потоке.
template <class F>
void deliver(const QPointer<QObject> &ctx, F &&f) {
    auto *app = QCoreApplication::instance();
    if (!app) return;
    QMetaObject::invokeMethod(app, [ctx, f = std::forward<F>(f)]() mutable { if (ctx) f(); }, Qt::QueuedConnection);
}
} // namespace

BrowserType BrowserBridge::preferredType() {
    const QString saved = trackerStore().get(S("tracker.browser_type")).value_or(QString());
    if (const auto t = Browsers::fromKey(saved); t && !Browsers::executable(*t).isEmpty()) return *t;
    for (const auto t : {BrowserType::EDGE, BrowserType::CHROME, BrowserType::YANDEX, BrowserType::BRAVE, BrowserType::OPERA, BrowserType::VIVALDI})
        if (!Browsers::executable(t).isEmpty()) return t;
    return BrowserType::EDGE;
}

void BrowserBridge::setPreferredType(BrowserType t) { trackerStore().put(S("tracker.browser_type"), Browsers::key(t)); }

bool BrowserBridge::isAnyAvailable() {
    for (const auto t : Browsers::all())
        if (Browsers::isChromium(t) && !Browsers::executable(t).isEmpty()) return true;
    return false;
}

QString BrowserBridge::profileDir(BrowserType t) {
    QString name;
    switch (t) {
    case BrowserType::EDGE: name = S("edge_tracker_profile"); break;
    case BrowserType::CHROME: name = S("chrome_tracker_profile"); break;
    case BrowserType::YANDEX: name = S("yandex_tracker_profile"); break;
    case BrowserType::BRAVE: name = S("brave_tracker_profile"); break;
    case BrowserType::OPERA: name = S("opera_tracker_profile"); break;
    case BrowserType::OPERA_GX: name = S("opera_gx_tracker_profile"); break;
    case BrowserType::VIVALDI: name = S("vivaldi_tracker_profile"); break;
    default: name = S("chromium_tracker_profile"); break;
    }
    const QString dir = QDir(AppDir::dir()).absoluteFilePath(name);
    QDir().mkpath(dir);
    return dir;
}

void BrowserBridge::searchHtml(const QString &baseUrl, const QString &query, const CookieList &cookies, QObject *ctx,
                               std::function<void(std::optional<QString>, QString)> cb) {
    post([w = m_worker, baseUrl, query, cookies, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const auto r = w->search(baseUrl, query, cookies);
        deliver(ctx, [cb, r] { cb(r.json, r.error); });
    });
}

void BrowserBridge::downloadTorrent(const QString &baseUrl, const QString &topicId, const CookieList &cookies, QObject *ctx,
                                    std::function<void(QByteArray)> cb) {
    post([w = m_worker, baseUrl, topicId, cookies, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const QByteArray b = w->torrent(baseUrl, topicId, cookies);
        deliver(ctx, [cb, b] { cb(b); });
    });
}

void BrowserBridge::checkConnection(const QString &baseUrl, const CookieList &cookies, QObject *ctx,
                                    std::function<void(bool, QString, QString)> cb) {
    post([w = m_worker, baseUrl, cookies, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const auto r = w->check(baseUrl, cookies);
        deliver(ctx, [cb, r] { cb(r.ok, r.message, r.cookie); });
    });
}

void BrowserBridge::existingCookies(BrowserType t, const QString &baseUrl, QObject *ctx, std::function<void(std::optional<QString>)> cb) {
    post([w = m_worker, t, baseUrl, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const auto r = w->existing(t, baseUrl);
        deliver(ctx, [cb, r] { cb(r); });
    });
}

void BrowserBridge::loginAndCapture(BrowserType t, const QString &baseUrl, QObject *ctx, std::function<void(QString)> onStatus,
                                    std::function<void(bool, QString)> cb) {
    post([w = m_worker, t, baseUrl, ctx = QPointer<QObject>(ctx), onStatus = std::move(onStatus), cb = std::move(cb)] {
        const auto r = w->login(t, baseUrl, [ctx, onStatus](const QString &s) { deliver(ctx, [onStatus, s] { onStatus(s); }); });
        deliver(ctx, [cb, r] { cb(r.first, r.second); });
    });
}

void BrowserBridge::searchKinozalHtml(const QString &baseUrl, const QString &query, const CookieList &cookies, QObject *ctx,
                                      std::function<void(std::optional<QString>, QString)> cb) {
    post([w = m_worker, baseUrl, query, cookies, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const auto r = w->searchKinozal(baseUrl, query, cookies);
        deliver(ctx, [cb, r] { cb(r.json, r.error); });
    });
}

void BrowserBridge::resolveKinozalHash(const QString &baseUrl, const QString &topicId, const CookieList &cookies, QObject *ctx,
                                       std::function<void(QString)> cb) {
    post([w = m_worker, baseUrl, topicId, cookies, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const QString h = w->resolveKinozalHash(baseUrl, topicId, cookies);
        deliver(ctx, [cb, h] { cb(h); });
    });
}

void BrowserBridge::checkKinozalConnection(const QString &baseUrl, const CookieList &cookies, QObject *ctx,
                                           std::function<void(bool, QString, QString)> cb) {
    post([w = m_worker, baseUrl, cookies, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const auto r = w->checkKinozal(baseUrl, cookies);
        deliver(ctx, [cb, r] { cb(r.ok, r.message, r.cookie); });
    });
}

void BrowserBridge::existingKinozalCookies(BrowserType t, const QString &baseUrl, QObject *ctx, std::function<void(std::optional<QString>)> cb) {
    post([w = m_worker, t, baseUrl, ctx = QPointer<QObject>(ctx), cb = std::move(cb)] {
        const auto r = w->existingKinozal(t, baseUrl);
        deliver(ctx, [cb, r] { cb(r); });
    });
}

void BrowserBridge::loginKinozalAndCapture(BrowserType t, const QString &baseUrl, QObject *ctx, std::function<void(QString)> onStatus,
                                           std::function<void(bool, QString)> cb) {
    post([w = m_worker, t, baseUrl, ctx = QPointer<QObject>(ctx), onStatus = std::move(onStatus), cb = std::move(cb)] {
        const auto r = w->loginKinozal(t, baseUrl, [ctx, onStatus](const QString &s) { deliver(ctx, [onStatus, s] { onStatus(s); }); });
        deliver(ctx, [cb, r] { cb(r.first, r.second); });
    });
}

void BrowserBridge::shutdown() {
    if (!m_thread) return;
    m_worker->aborting = true;
    QMetaObject::invokeMethod(m_worker, [w = m_worker] { w->shutdownNow(); }, Qt::QueuedConnection);
    // Долгое задание (вход) замечает aborting за полсекунды; не дождались — браузер всё равно закроется с программой
    // (Job Object закрывается вместе с процессом)
    if (m_thread->wait(4000)) {
        delete m_thread;
    }
    m_worker = nullptr;
    m_thread = nullptr;
#ifdef Q_OS_WIN
    cleanOrphanTrackerProcesses();
#endif
}

void BrowserBridge::cleanOrphanProcesses() {
#ifdef Q_OS_WIN
    cleanOrphanTrackerProcesses();
#endif
}

} // namespace suslik::app
