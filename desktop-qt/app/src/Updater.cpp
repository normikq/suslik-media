#include "Updater.h"
#include "AppDir.h"
#include "Settings.h"

#include "suslik/core/ApiClient.h"
#include "suslik/core/Changelog.h"
#include "suslik/core/Safety.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"
#include "suslik/core/Versions.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QPointer>
#include <QProcess>
#include <QRegularExpression>
#include <QStorageInfo>
#include <QTimer>
#include <array>
#include <cmath>

#ifdef Q_OS_WIN
#include <windows.h>
#include <msi.h>
#endif

namespace suslik::app {

using namespace suslik::core;

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }
QString tx(const QString &key, const QHash<QString, QString> &p = {}) {
    QString s = Strings::get(key);
    for (auto it = p.cbegin(); it != p.cend(); ++it) s.replace(QLatin1Char('{') + it.key() + QLatin1Char('}'), it.value());
    return s;
}
Store &prefs() { return Store::of(S("updates")); }
Store &seen() { return Store::of(S("whatsnew")); }

#ifdef Q_OS_WIN
/// UpgradeCode установщика Qt-версии (свой; Kotlin-версию при установке убирает установщик, см. docs/DESKTOP.md §8).
#ifdef SM_DIAG
constexpr const wchar_t *kUpgradeCode = L"{F79D44DC-CEC2-4619-824F-32180E6B7698}";
#else
constexpr const wchar_t *kUpgradeCode = L"{BFBB56B9-7E7F-4AF8-BA0B-C1BA1A054E70}";
#endif
#endif

constexpr int kStallTimeoutMs = 15 * 1000;
constexpr int kMaxStallRetries = 5;
constexpr int kMaxTotalAttempts = 12;
constexpr qint64 kProgressResetBytes = 512 * 1024;
constexpr qint64 kMinFreeMarginBytes = 16 * 1024 * 1024;
constexpr std::array<int, 4> kRetryDelaysMs = {1000, 2000, 4000, 6000};

bool isRetryableHttp(int code) { return code == 408 || code == 429 || code >= 500; }

std::optional<qint64> parseContentRangeStart(const QString &header) {
    static const QRegularExpression re(S("^bytes\\s+(\\d+)-(\\d+|\\*)/(\\d+|\\*)$"), QRegularExpression::CaseInsensitiveOption);
    const auto m = re.match(header.trimmed());
    if (!m.hasMatch()) return std::nullopt;
    bool ok = false;
    const qint64 v = m.captured(1).toLongLong(&ok);
    return ok ? std::optional<qint64>(v) : std::nullopt;
}

std::optional<qint64> parseContentRangeTotal(const QString &header) {
    static const QRegularExpression re(S("^bytes\\s+(?:\\d+-\\d+|\\*)/(\\d+)$"), QRegularExpression::CaseInsensitiveOption);
    const auto m = re.match(header.trimmed());
    if (!m.hasMatch()) return std::nullopt;
    bool ok = false;
    const qint64 v = m.captured(1).toLongLong(&ok);
    return ok ? std::optional<qint64>(v) : std::nullopt;
}

QString sha256OfFile(const QString &path) {
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly)) return {};
    QCryptographicHash h(QCryptographicHash::Sha256);
    if (!h.addData(&f)) return {};
    return QString::fromLatin1(h.result().toHex());
}

bool replaceFile(const QString &src, const QString &dst) {
    QFile::remove(dst);
    if (QFile::rename(src, dst)) return true;
    if (!QFile::copy(src, dst)) return false;
    QFile::remove(src);
    return true;
}

qint64 folderBytes(const QString &path) {
    qint64 n = 0;
    QDir d(path);
    for (const QFileInfo &f : d.entryInfoList(QDir::Files | QDir::Dirs | QDir::NoDotAndDotDot | QDir::Hidden))
        n += f.isDir() ? folderBytes(f.filePath()) : f.size();
    return n;
}
} // namespace

Updater::Updater(ApiClient &api, const QString &current, QObject *parent) : QObject(parent), m_api(api), m_current(current) {
    m_stallTimer.setSingleShot(true);
    m_stallTimer.setInterval(kStallTimeoutMs);
    connect(&m_stallTimer, &QTimer::timeout, this, [this] {
        if (!m_reply) return;
        m_stalled = true;
        m_reply->abort();
    });

    m_retryTimer.setSingleShot(true);
    connect(&m_retryTimer, &QTimer::timeout, this, [this] {
        if (m_cancelled || !m_activeInfo) return;
        startAttempt();
    });

    QTimer::singleShot(2000, this, [this] { registerUninstaller(); });
}

QString Updater::uninstaller() {
#if defined(Q_OS_WIN) && !defined(SM_DIAG)
    // Только установленная копия: папка из архива сборки (без MSI) в «Установленные приложения» не попадает.
    wchar_t product[39] = {};
    if (MsiEnumRelatedProductsW(kUpgradeCode, 0, 0, product) != ERROR_SUCCESS) return {};
    const QString f = QDir(QCoreApplication::applicationDirPath()).filePath(S("SuslikUninstall.exe"));
    return QFile::exists(f) ? f : QString();
#else
    return {};
#endif
}

void Updater::registerUninstaller() {
    const QString exe = uninstaller();
    if (exe.isEmpty() || m_current == S("0")) return;
    const QString key = m_current + QLatin1Char('|') + QDir::toNativeSeparators(exe);
    if (Store::of(S("setup")).get(S("registered")) == key) return;
    auto *p = new QProcess(this);
    connect(p, &QProcess::finished, this, [p, key](int code, QProcess::ExitStatus status) {
        if (status == QProcess::NormalExit && code == 0) Store::of(S("setup")).put(S("registered"), key);
        p->deleteLater();
    });
    connect(p, &QProcess::errorOccurred, p, [p](QProcess::ProcessError e) { if (e == QProcess::FailedToStart) p->deleteLater(); });
    p->start(exe, {S("/register"), m_current});
}

QVariantMap Updater::available() const {
    if (!m_available) return {};
    return {{S("version"), m_available->version}, {S("size"), m_available->size}, {S("beta"), m_available->beta},
            {S("replace"), m_available->replace}};
}

void Updater::setAvailable(const std::optional<Info> &info) {
    m_available = info;
    emit availableChanged();
}

QString Updater::tempDir() { return QDir::temp().filePath(S("SuslikMediaQt-update")); }
qint64 Updater::tempBytes() { return folderBytes(tempDir()); }
void Updater::cleanup() { QDir(tempDir()).removeRecursively(); }

void Updater::latest(std::function<void(std::optional<Info>)> done) {
    // С 3.0.0 Qt-версия заменяет Kotlin-версию: та же платформа «desktop» на сервере, установщик там один
    // (desktop-qt.yml выкладывает «Suslik Media Setup-<V>.exe»; старая версия обновляется им же и удаляется, Work.cs).
    m_api.get(S("/api/app/update?platform=desktop"), [this, done](const ApiResult &r) {
        if (!r.ok() || !r.json.value(S("available")).toBool()) { done(std::nullopt); return; }
        Info i;
        i.version = r.json.value(S("version")).toString().trimmed();
        i.size = qint64(r.json.value(S("size")).toDouble());
        i.notes = r.json.value(S("notes")).toString();
        i.url = r.json.value(S("url")).toString().trimmed();
        i.file = r.json.value(S("file")).toString();
        i.beta = r.json.value(S("channel")).toString() == S("beta");
        i.sha256 = r.json.value(S("sha256")).toString().toLower();
        // `{"available":true}` без версии или адреса — некорректный ответ: не удаляем .part/.meta.
        if (i.version.isEmpty() || i.url.isEmpty()) { done(std::nullopt); return; }
        i.replace = !PlaybackSettings::betaChannel() && m_current != S("0") && Versions::compare(i.version, m_current) < 0;
        done(i);
    });
}

void Updater::check() {
#ifdef SM_DIAG
    return; // отладочная сборка — отдельное приложение, ставится с ПК
#endif
    QPointer<Updater> self(this);
    m_api.get(S("/api/app/update?platform=desktop"), [self](const ApiResult &r) {
        if (!self) return;
        // При временном сетевом сбое (.ok() == false) не трогаем сохранённые .part/.meta.
        if (!r.ok()) return;
        // Некорректное тело 200 OK (например, HTML/обрыв) разбирается в пустой JSON без поля `available`.
        const QJsonValue availVal = r.json.value(S("available"));
        if (!availVal.isBool()) return;
        if (!availVal.toBool()) {
            if (self->m_progress < 0) cleanup();
            return;
        }
        Info i;
        i.version = r.json.value(S("version")).toString().trimmed();
        i.size = qint64(r.json.value(S("size")).toDouble());
        i.notes = r.json.value(S("notes")).toString();
        i.url = r.json.value(S("url")).toString().trimmed();
        i.file = r.json.value(S("file")).toString();
        i.beta = r.json.value(S("channel")).toString() == S("beta");
        i.sha256 = r.json.value(S("sha256")).toString().toLower();
        // `{"available":true}` без версии или адреса — некорректный ответ: не удаляем .part/.meta.
        if (i.version.isEmpty() || i.url.isEmpty()) return;
        i.replace = !PlaybackSettings::betaChannel() && self->m_current != S("0") && Versions::compare(i.version, self->m_current) < 0;
        prefs().put(S("checkedAt"), QString::number(QDateTime::currentMSecsSinceEpoch()));
        if (self->m_current == S("0")) return; // запуск без версии: не предлагать
        const auto v = UpdateChannel::verdict(i.version, self->m_current, !PlaybackSettings::betaChannel());
        if (!UpdateChannel::offers(v)) {
            if (self->m_progress < 0) cleanup();
            return;
        }
        if (prefs().get(S("skipped")) == i.version) return;
        self->setAvailable(i);
    });
}

bool Updater::needsReinstall(const QString &remote) const {
    // Windows Installer сравнивает только три первых числа: 2.0.0.1 для него то же, что 2.0.0.
    const auto msi = [](const QString &v) {
        QStringList parts;
        auto it = QRegularExpression(S("\\d+")).globalMatch(v);
        while (it.hasNext() && parts.size() < 3) parts << it.next().captured();
        return parts.join(QLatin1Char('.'));
    };
    return !Versions::isNewer(msi(remote), msi(m_current));
}

void Updater::stopTimers() {
    m_stallTimer.stop();
    m_retryTimer.stop();
}

void Updater::closeActiveFile() {
    if (!m_file) return;
    if (m_file->isOpen()) {
        m_file->flush();
        m_file->close();
    }
    m_file->deleteLater();
    m_file = nullptr;
}

void Updater::fail(const QString &error, bool removePartial) {
    stopTimers();
    closeActiveFile();
    if (removePartial) {
        QFile::remove(m_partPath);
        QFile::remove(m_metaPath);
    }
    m_activeInfo.reset();
    m_progress = -1;
    m_error = error;
    emit stateChanged();
}

void Updater::cancel() {
    if (m_progress < 0 && !m_reply && !m_retryTimer.isActive()) return;
    m_cancelled = true;
    stopTimers();
    if (m_reply) {
        QNetworkReply *r = m_reply;
        m_reply = nullptr;
        r->disconnect(this);
        r->abort();
        r->deleteLater();
    }
    closeActiveFile();
    m_activeInfo.reset();
    m_progress = -1;
    m_error.clear();
    emit stateChanged();
}

void Updater::install() {
    if (!m_available || m_progress >= 0) return;
    const Info info = *m_available;
    m_error.clear();
    m_progress = 0;
    m_cancelled = false;
    m_consecutiveNoProgress = 0;
    m_totalAttempts = 0;
    m_expectedTotal = info.size;
    m_activeInfo = info;
    emit stateChanged();

    QDir().mkpath(tempDir());
    QString ext = info.file.section(QLatin1Char('.'), -1).toLower();
    if (ext != S("msi") && ext != S("exe")) ext = S("msi");
    // версия приходит с сервера и идёт в имя файла: только буквы, цифры, точка и дефис (без «..» и разделителей пути)
    static const QRegularExpression unsafe(S("[^0-9A-Za-z.-]|\\.{2,}"));
    const QString version = QString(info.version).remove(unsafe).left(32);
    const QString baseName = S("Suslik-Media-%1.%2").arg(version.isEmpty() ? S("update") : version, ext);
    m_finalPath = QDir(tempDir()).filePath(baseName);
    m_partPath = m_finalPath + S(".part");
    m_metaPath = m_finalPath + S(".meta");

    // Удаляем хвосты только от других версий, сохраняя `.part` текущей версии для докачки.
    const QDir dir(tempDir());
    for (const QFileInfo &fi : dir.entryInfoList(QDir::Files)) {
        const QString p = fi.absoluteFilePath();
        if (p != m_finalPath && p != m_partPath && p != m_metaPath) QFile::remove(p);
    }

    const QString metaValue = QStringLiteral("%1|%2|%3").arg(info.sha256.toLower()).arg(info.size).arg(info.version);
    QString savedMeta;
    if (QFile mf(m_metaPath); mf.open(QIODevice::ReadOnly)) savedMeta = QString::fromUtf8(mf.readAll());
    if (savedMeta != metaValue) {
        QFile::remove(m_partPath);
        QFile::remove(m_finalPath);
        if (QFile mf(m_metaPath); mf.open(QIODevice::WriteOnly | QIODevice::Truncate)) mf.write(metaValue.toUtf8());
    }

    // Если уже есть целый валидный установщик — запускаем сразу.
    if (QFile::exists(m_finalPath) && Safety::sha256Matches(info.sha256, sha256OfFile(m_finalPath))) {
        m_progress = 1;
        m_activeInfo.reset();
        emit stateChanged();
        installAndExit(m_finalPath, info.replace || needsReinstall(info.version));
        return;
    }
    QFile::remove(m_finalPath);
    startAttempt();
}

void Updater::scheduleRetry(const QString &reason) {
    if (m_cancelled || !m_activeInfo) return;
    if (m_attemptBytes >= kProgressResetBytes) m_consecutiveNoProgress = 0;
    else m_consecutiveNoProgress++;
    if (m_consecutiveNoProgress >= kMaxStallRetries || m_totalAttempts >= kMaxTotalAttempts) {
        fail(reason.isEmpty() ? tx(S("update.fayl_povrezhden")) : reason, false);
        return;
    }
    const int idx = qBound(0, m_consecutiveNoProgress - 1, int(kRetryDelaysMs.size()) - 1);
    m_retryTimer.start(kRetryDelaysMs[size_t(idx)]);
}

void Updater::finishAndVerify(const QString &partPath, const QString &finalPath, const QString &metaPath, qint64 expectedTotal) {
    closeActiveFile();
    if (!m_activeInfo) return;
    const Info info = *m_activeInfo;
    const qint64 actualSize = QFileInfo(partPath).size();
    // Обрезанный, битый или подменённый файл не должен дойти до msiexec: размер и SHA-256 обязаны совпасть.
    // Без суммы от сервера не ставим вовсе (сервер отдаёт её с 2.x, routes/updates.js).
    if ((expectedTotal > 0 && actualSize != expectedTotal) || !Safety::sha256Matches(info.sha256, sha256OfFile(partPath))) {
        fail(tx(S("update.fayl_povrezhden")), true);
        return;
    }
    if (!replaceFile(partPath, finalPath)) {
        fail(tx(S("update.fayl_povrezhden")), false);
        return;
    }
    QFile::remove(metaPath);
    m_activeInfo.reset();
    m_progress = 1;
    emit stateChanged();
    installAndExit(finalPath, info.replace || needsReinstall(info.version));
}

void Updater::startAttempt() {
    if (m_cancelled || !m_activeInfo) return;
    const Info info = *m_activeInfo;
    m_totalAttempts++;
    m_stalled = false;
    m_saved = true;
    m_attemptBytes = 0;
    m_fileOpenedForAttempt = false;
    m_attemptFailedHeader = false;
    m_skipBody = false;

    qint64 existing = QFile::exists(m_partPath) ? QFileInfo(m_partPath).size() : 0;
    if (m_expectedTotal > 0 && existing > m_expectedTotal) {
        QFile::remove(m_partPath);
        existing = 0;
    }
    if (m_expectedTotal > 0 && existing == m_expectedTotal) {
        finishAndVerify(m_partPath, m_finalPath, m_metaPath, m_expectedTotal);
        return;
    }

    // Проверяем свободное место на диске с небольшим запасом.
    if (m_expectedTotal > 0) {
        const QStorageInfo storage(tempDir());
        const qint64 needed = qMax<qint64>(0, m_expectedTotal - existing) + kMinFreeMarginBytes;
        if (storage.isValid() && storage.bytesAvailable() > 0 && storage.bytesAvailable() < needed) {
            fail(tx(S("update.fayl_povrezhden")), false);
            return;
        }
    }

    m_attemptOffset = existing;
    if (m_expectedTotal > 0) {
        m_progress = std::floor(double(existing) * 100.0 / double(m_expectedTotal)) / 100.0;
        emit stateChanged();
    }

    QNetworkRequest req = m_api.request(info.url);
    // Без жёсткого общего таймаута на весь файл — вместо него сторож бездействия m_stallTimer (15 с).
    req.setTransferTimeout(0);
    if (existing > 0) req.setRawHeader("Range", QByteArray("bytes=") + QByteArray::number(existing) + '-');

    QNetworkReply *reply = m_api.network()->get(req);
    m_reply = reply;
    m_stallTimer.start();

    auto openBodyFile = [this, reply]() -> bool {
        if (m_fileOpenedForAttempt) return m_file && m_file->isOpen();
        if (m_skipBody || m_attemptFailedHeader) return false;
        const int code = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        if (code == 416) {
            m_skipBody = true;
            return false;
        }
        if (code != 200 && code != 206) {
            m_attemptFailedHeader = true;
            return false;
        }
        bool append = false;
        if (code == 206 && m_attemptOffset > 0) {
            const QString cr = QString::fromLatin1(reply->rawHeader("Content-Range"));
            const auto start = parseContentRangeStart(cr);
            const auto total = parseContentRangeTotal(cr);
            if (!start || *start != m_attemptOffset) {
                m_attemptFailedHeader = true;
                return false;
            }
            if (total && *total > 0) m_expectedTotal = *total;
            append = true;
        } else {
            m_attemptOffset = 0;
            if (reply->header(QNetworkRequest::ContentLengthHeader).isValid()) {
                const qint64 cl = reply->header(QNetworkRequest::ContentLengthHeader).toLongLong();
                if (cl > 0) m_expectedTotal = cl;
            }
        }
        closeActiveFile();
        m_file = new QFile(m_partPath, this);
        const auto mode = append ? (QIODevice::WriteOnly | QIODevice::Append) : (QIODevice::WriteOnly | QIODevice::Truncate);
        if (!m_file->open(mode)) {
            m_saved = false;
            closeActiveFile();
            return false;
        }
        m_fileOpenedForAttempt = true;
        return true;
    };

    connect(reply, &QNetworkReply::readyRead, this, [this, reply, openBodyFile] {
        if (m_cancelled || m_reply != reply) return;
        const QByteArray chunk = reply->readAll();
        if (chunk.isEmpty()) return;
        m_stallTimer.start();
        if (!openBodyFile()) return;
        if (m_file->write(chunk) != chunk.size()) m_saved = false;
        m_attemptBytes += chunk.size();
        const qint64 done = m_attemptOffset + m_attemptBytes;
        if (m_expectedTotal > 0) {
            const double p = qBound(0.0, std::floor(double(done) * 100.0 / double(m_expectedTotal)) / 100.0, 0.99);
            if (p != m_progress) {
                m_progress = p;
                emit stateChanged();
            }
        }
    });

    connect(reply, &QNetworkReply::downloadProgress, this, [this](qint64 done, qint64 total) {
        if (m_cancelled || m_attemptFailedHeader || m_skipBody) return;
        if (done > 0) m_stallTimer.start();
        // Для HTTP 206 `total` — размер оставшегося куска, а не всего файла: считаем от полного размера.
        const qint64 fullTotal = m_expectedTotal > 0 ? m_expectedTotal : (total > 0 ? m_attemptOffset + total : 0);
        if (fullTotal <= 0) return;
        const qint64 absDone = m_attemptOffset + done;
        const double p = qBound(0.0, std::floor(double(absDone) * 100.0 / double(fullTotal)) / 100.0, 0.99);
        if (p != m_progress) {
            m_progress = p;
            emit stateChanged();
        }
    });

    connect(reply, &QNetworkReply::finished, this, [this, reply, openBodyFile] {
        if (m_cancelled || m_reply != reply) {
            reply->deleteLater();
            return;
        }
        m_stallTimer.stop();
        m_reply = nullptr;

        const QByteArray rest = reply->readAll();
        if (!rest.isEmpty() && openBodyFile()) {
            if (m_file->write(rest) != rest.size()) m_saved = false;
            m_attemptBytes += rest.size();
        }
        if (m_file && m_file->isOpen() && !m_file->flush()) m_saved = false;
        closeActiveFile();

        const int code = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QString cr = QString::fromLatin1(reply->rawHeader("Content-Range"));
        const auto netErr = reply->error();
        const QString errStr = reply->errorString();
        reply->deleteLater();

        if (code == 416) {
            if (const auto total = parseContentRangeTotal(cr); total && *total > 0) m_expectedTotal = *total;
            const qint64 curLen = QFileInfo(m_partPath).size();
            if (m_expectedTotal > 0 && curLen == m_expectedTotal) {
                finishAndVerify(m_partPath, m_finalPath, m_metaPath, m_expectedTotal);
                return;
            }
            QFile::remove(m_partPath);
            scheduleRetry(tx(S("update.server_ne_otdal_fayl"), {{S("p"), QString::number(code)}}));
            return;
        }

        if (!m_saved) {
            fail(tx(S("update.fayl_povrezhden")), false);
            return;
        }

        if (m_stalled) {
            scheduleRetry(errStr);
            return;
        }

        if (netErr != QNetworkReply::NoError && (code == 0 || code == 200 || code == 206)) {
            scheduleRetry(errStr);
            return;
        }

        if (code != 200 && code != 206) {
            const QString msg = tx(S("update.server_ne_otdal_fayl"), {{S("p"), QString::number(code)}});
            if (isRetryableHttp(code)) scheduleRetry(msg);
            else fail(msg, false);
            return;
        }

        if (m_attemptFailedHeader) {
            QFile::remove(m_partPath);
            scheduleRetry(tx(S("update.fayl_povrezhden")));
            return;
        }

        const qint64 curLen = QFileInfo(m_partPath).size();
        if (m_expectedTotal > 0 && curLen < m_expectedTotal) {
            scheduleRetry(tx(S("update.fayl_povrezhden")));
            return;
        }

        finishAndVerify(m_partPath, m_finalPath, m_metaPath, m_expectedTotal);
    });
}

void Updater::installAndExit(const QString &file, bool replace) {
#ifdef Q_OS_WIN
    const auto q = [](QString v) { return v.replace(QLatin1Char('\''), S("''")); };
    const QString exe = QDir::toNativeSeparators(QCoreApplication::applicationFilePath());
    const QString dir = QDir::toNativeSeparators(QCoreApplication::applicationDirPath());
    QString script;
    if (file.endsWith(S(".msi"), Qt::CaseInsensitive)) {
        script += S("Wait-Process -Id %1 -Timeout 30 -ErrorAction SilentlyContinue\n").arg(QCoreApplication::applicationPid());
        // Ниже по числам (или равную по первым трём) Windows Installer поверх не ставит: сначала удалить установленную копию
        // этого же приложения — по его UpgradeCode, старую версию на Kotlin это не трогает. Данные в %APPDATA% остаются.
        if (replace) {
            wchar_t product[39] = {};
            for (DWORD i = 0; MsiEnumRelatedProductsW(kUpgradeCode, 0, i, product) == ERROR_SUCCESS; ++i)
                script += S("Start-Process msiexec -ArgumentList '/x %1 /passive /norestart' -Wait\n").arg(QString::fromWCharArray(product));
        }
        // Своя запись в «Установленных приложениях» у окна удаления (SuslikUninstall.exe): запись самого MSI прячем.
        const QString arp = uninstaller().isEmpty() ? QString() : S(" ARPSYSTEMCOMPONENT=1");
        script += S("$p = Start-Process msiexec -ArgumentList '/i %1 /passive /norestart INSTALLDIR=%2%3' -Wait -PassThru\n")
                      .arg(q(Safety::quoteWindowsArg(QDir::toNativeSeparators(file), true)), q(Safety::quoteWindowsArg(dir, true)), arp);
        script += S("if ($p.ExitCode -eq 0 -or $p.ExitCode -eq 3010) { Start-Process '%1' }\n").arg(q(exe));
        // В base64 (UTF-16LE): командной строке тогда не нужны кавычки.
        const QByteArray utf16(reinterpret_cast<const char *>(script.utf16()), script.size() * 2);
        QProcess::startDetached(S("powershell"), {S("-NoProfile"), S("-ExecutionPolicy"), S("Bypass"), S("-WindowStyle"), S("Hidden"),
                                                   S("-EncodedCommand"), QString::fromLatin1(utf16.toBase64())});
    } else {
        QProcess::startDetached(file, {S("/update")});
    }
    QTimer::singleShot(400, qApp, [] { QCoreApplication::quit(); });
#else
    Q_UNUSED(file)
    Q_UNUSED(replace)
    m_progress = -1;
    m_error = S("Только для Windows");
    emit stateChanged();
#endif
}

void Updater::loadWhatsNew() {
    if (m_current == S("0") || seen().get(S("version")) == m_current) return;
    QFile f(S(":/res/changelog.json"));
    const QList<Changelog::Release> list = f.open(QIODevice::ReadOnly) ? Changelog::upTo(Changelog::parse(f.readAll()), m_current)
                                                                        : QList<Changelog::Release>();
    // Нечего рассказать (мелкая правка без своих заметок, новейшие уже показывали).
    if (!Changelog::shouldShow(list, seen().get(S("version")))) { seen().put(S("version"), m_current); return; }
    m_whatsNew.clear();
    for (const auto &r : list) m_whatsNew << QVariantMap{{S("version"), r.version}, {S("title"), r.title}, {S("items"), r.items}};
    emit whatsNewChanged();
}

void Updater::whatsNewSeen() {
    seen().put(S("version"), m_current);
    m_whatsNew.clear();
    emit whatsNewChanged();
}

void Updater::clearCachesOnUpdate(const QString &current) {
    QFile marker(AppDir::file(S("cache_version.txt")));
    if (current == S("0")) return;
    if (marker.open(QIODevice::ReadOnly) && QString::fromUtf8(marker.readAll()).trimmed() == current) return;
    marker.close();
    QDir(reserveDir()).removeRecursively();
    QDir(AppDir::file(S("posters"))).removeRecursively();
    QDir(AppDir::file(S("smtc"))).removeRecursively();
    for (const char *n : {"posters", "poster_anim", "media_info", "library_etag"})
        for (const char *ext : {".properties", ".properties.bak"}) QFile::remove(AppDir::file(S(n) + S(ext)));
    QFile::remove(AppDir::file(S("library.json")));
    cleanup();
    if (marker.open(QIODevice::WriteOnly)) marker.write(current.toUtf8());
}

} // namespace suslik::app
