#include "TrackerSettingsModel.h"
#include "KinozalClient.h"
#include "RuTrackerClient.h"
#include "../player/PlayerLog.h"

#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"
#include "suslik/core/Trackers.h"

#include <QDir>
#include <QFile>
#include <QPointer>
#include <QTemporaryDir>
#include <QTimer>

namespace suslik::app {

using namespace suslik::core;

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }

/// cookies.sqlite Firefox: копия (запущенный Firefox держит файл) и её журнал WAL, затем поиск cookie в байтах.
QByteArray readFirefoxCookieDb(const QString &file, QString *error) {
    if (!QFile::exists(file)) { *error = S("Файл cookies.sqlite не найден"); return {}; }
    QTemporaryDir tmp;
    QByteArray bytes;
    const QString copy = tmp.filePath(S("cookies.sqlite"));
    if (tmp.isValid() && QFile::copy(file, copy)) {
        QFile f(copy);
        if (f.open(QIODevice::ReadOnly)) bytes = f.readAll();
        const QString wal = file + S("-wal");
        if (QFile::exists(wal) && QFile::copy(wal, copy + S("-wal"))) {
            QFile w(copy + S("-wal"));
            if (w.open(QIODevice::ReadOnly)) bytes += w.readAll();
        }
    } else {
        QFile f(file);
        if (f.open(QIODevice::ReadOnly)) bytes = f.readAll();
    }
    return bytes;
}

std::optional<QString> firefoxCookies(const QString &file, const QString &baseUrl, QString *error) {
    const QByteArray bytes = readFirefoxCookieDb(file, error);
    if (bytes.isEmpty()) return std::nullopt;
    return RuTracker::extractFirefoxCookies(bytes, RuTracker::cookieDomain(baseUrl), error);
}

std::optional<QString> firefoxKinozalCookies(const QString &file, const QString &baseUrl, QString *error) {
    const QByteArray bytes = readFirefoxCookieDb(file, error);
    if (bytes.isEmpty()) return std::nullopt;
    return Kinozal::extractFirefoxCookies(bytes, Kinozal::cookieDomain(baseUrl), error);
}
} // namespace

TrackerSettingsModel::TrackerSettingsModel(QObject *parent) : QObject(parent) {
    m_rtEnabled = RuTracker::enabled();
    m_rtUrl = RuTracker::url();
    m_rtCookie = RuTracker::cookie();
    m_kzEnabled = Kinozal::enabled();
    m_kzUrl = Kinozal::url();
    m_kzCookie = Kinozal::cookie();
}

void TrackerSettingsModel::setRtEnabled(bool on) {
    m_rtEnabled = on;
    TrackerSettings::setEnabled(S("rutracker"), on);
    emit changed();
}

void TrackerSettingsModel::setRtCookie(const QString &c) {
    m_rtCookie = c;
    RuTracker::setCookieSource({});
    emit changed();
}

void TrackerSettingsModel::setKzEnabled(bool on) {
    m_kzEnabled = on;
    TrackerSettings::setEnabled(S("kinozal"), on);
    emit changed();
}

void TrackerSettingsModel::setKzCookie(const QString &c) {
    m_kzCookie = c;
    Kinozal::setCookieSource({});
    emit changed();
}

QVariantList TrackerSettingsModel::browsers() const {
    QVariantList out;
    for (const auto &b : m_browsers) out << b.title();
    return out;
}

std::optional<BrowserType> TrackerSettingsModel::browserTypeAt(int index) const {
    if (index < 0 || index >= m_browsers.size()) return std::nullopt;
    return m_browsers[index].type;
}

QString TrackerSettingsModel::browserName() const {
    const auto type = browserTypeAt(m_selected);
    return type ? Browsers::displayName(*type) : tx(S("trackers.browser_fallback"));
}

bool TrackerSettingsModel::selectedChromium() const {
    const auto type = browserTypeAt(m_selected);
    return type && Browsers::isChromium(*type);
}

bool TrackerSettingsModel::selectedFirefox() const {
    return browserTypeAt(m_selected) == BrowserType::FIREFOX;
}

QString TrackerSettingsModel::kzBrowserName() const {
    const auto type = browserTypeAt(m_kzSelected);
    return type ? Browsers::displayName(*type) : tx(S("trackers.browser_fallback"));
}

bool TrackerSettingsModel::kzSelectedChromium() const {
    const auto type = browserTypeAt(m_kzSelected);
    return type && Browsers::isChromium(*type);
}

bool TrackerSettingsModel::kzSelectedFirefox() const {
    return browserTypeAt(m_kzSelected) == BrowserType::FIREFOX;
}

QVariantList TrackerSettingsModel::sources() const {
    QVariantList out;
    for (const auto &s : TrackerSettings::sources())
        out << QVariantMap{{S("id"), s.id}, {S("name"), s.name}, {S("tag"), tx(s.tagKey)}, {S("desc"), tx(s.descKey)},
                           {S("on"), TrackerSettings::isEnabled(s.id)}};
    return out;
}

int TrackerSettingsModel::enabledCount() const { return TrackerSettings::enabledCount(); }
int TrackerSettingsModel::sourceCount() const { return int(TrackerSettings::sources().size()); }

void TrackerSettingsModel::scan() {
    QPointer<TrackerSettingsModel> self(this);
    QTimer::singleShot(0, this, [self] {
        if (!self) return;
        self->m_browsers = detectBrowsers();
        self->m_scanned = true;
        const BrowserType pref = BrowserBridge::preferredType();
        const auto pick = [&](const QString &cookieSource) {
            const auto source = Browsers::fromKey(cookieSource);
            int fallback = self->m_browsers.isEmpty() ? -1 : 0;
            bool foundPreferred = false;
            for (int i = 0; i < self->m_browsers.size(); ++i) {
                const auto type = self->m_browsers[i].type;
                if (source == type) return i;
                if (!foundPreferred && type == pref) {
                    fallback = i;
                    foundPreferred = true;
                }
            }
            return fallback;
        };
        self->m_selected = pick(RuTracker::cookieSource());
        self->m_kzSelected = pick(Kinozal::cookieSource());
        emit self->changed();
    });
}

void TrackerSettingsModel::captured(BrowserType t, const QString &cookie) {
    m_rtCookie = cookie;
    m_rtEnabled = true;
    RuTracker::setCookie(cookie);
    RuTracker::setEnabled(true);
    RuTracker::setCookieSource(Browsers::key(t));
    Store::flushAll();
    m_browserStatus = tx(S("trackers.cookies_saved"), {{"browser", Browsers::displayName(t)}});
    m_browserStatusKind = 1;
}

void TrackerSettingsModel::capture() {
    if (m_busy || m_selected < 0 || m_selected >= m_browsers.size()) return;
    const DetectedBrowser target = m_browsers[m_selected];
    const QString name = Browsers::displayName(target.type);
    PlayerLog::write(S("[trackers] TrackerSettingsModel::capture() selected=%1, browser=%2").arg(m_selected).arg(name));
    m_busy = true;
    m_browserStatus.clear();
    emit changed();
    QPointer<TrackerSettingsModel> self(this);
    // адрес из поля ввода: браузер открывает только https-зеркала RuTracker, как и поиск
    QString urlError;
    const QString rtUrl = RuTracker::validateUrl(m_rtUrl, &urlError);
    if (rtUrl.isEmpty()) {
        m_busy = false;
        m_browserStatus = urlError.isEmpty() ? tx(S("trackers.invalid_url")) : urlError;
        m_browserStatusKind = 0;
        emit changed();
        return;
    }
    if (Browsers::isChromium(target.type) && BrowserBridge::isAvailable(target.type)) {
        BrowserBridge::instance().loginAndCapture(target.type, rtUrl, this,
            [self](const QString &msg) {
                if (!self) return;
                self->m_browserStatus = msg;
                self->m_browserStatusKind = 2;
                emit self->changed();
            },
            [self, target, name](bool ok, const QString &result) {
                if (!self) return;
                PlayerLog::write(S("[trackers] TrackerSettingsModel::capture result: ok=%1, %2").arg(ok)
                                     .arg(ok ? S("cookie %1 chars").arg(result.size()) : result)); // cookie в журнал не пишем
                self->m_busy = false;
                if (ok) {
                    BrowserBridge::setPreferredType(target.type);
                    self->captured(target.type, result);
                } else {
                    self->m_browserStatus = result.isEmpty() ? tx(S("trackers.cookies_save_failed"), {{"browser", name}}) : result;
                    self->m_browserStatusKind = 0;
                }
                emit self->changed();
            });
        return;
    }
    if (target.type == BrowserType::FIREFOX) {
        QString err;
        const auto c = firefoxCookies(target.cookieFile, rtUrl, &err);
        m_busy = false;
        if (c) captured(target.type, *c);
        else {
            m_browserStatus = err.isEmpty() ? tx(S("trackers.cookies_extract_failed")) : err;
            m_browserStatusKind = 0;
        }
        emit changed();
        return;
    }
    // Chromium без программы: сессия, уже сохранённая в своём профиле
    BrowserBridge::instance().existingCookies(target.type, rtUrl, this, [self, target, name](std::optional<QString> c) {
        if (!self) return;
        self->m_busy = false;
        if (c && !c->trimmed().isEmpty()) self->captured(target.type, *c);
        else {
            self->m_browserStatus = S("В профиле %1 нет активной сессии: нажмите «🔑 Войти через %1» выше").arg(name);
            self->m_browserStatusKind = 0;
        }
        emit self->changed();
    });
}

void TrackerSettingsModel::paste(const QString &clip) {
    const QString c = clip.trimmed();
    if (c.isEmpty()) return;
    m_rtCookie = c;
    m_rtEnabled = true;
    RuTracker::setCookie(c);
    RuTracker::setEnabled(true);
    RuTracker::setCookieSource({});
    Store::flushAll();
    emit changed();
}

void TrackerSettingsModel::saveAll() {
    RuTracker::setEnabled(m_rtEnabled);
    RuTracker::setUrl(m_rtUrl);
    RuTracker::setCookie(m_rtCookie);
    Kinozal::setEnabled(m_kzEnabled);
    Kinozal::setUrl(m_kzUrl);
    Kinozal::setCookie(m_kzCookie);
    Store::flushAll();
}

void TrackerSettingsModel::capturedKinozal(BrowserType t, const QString &cookie) {
    m_kzCookie = cookie;
    m_kzEnabled = true;
    Kinozal::setCookie(cookie);
    Kinozal::setEnabled(true);
    Kinozal::setCookieSource(Browsers::key(t));
    Store::flushAll();
    m_kzBrowserStatus = tx(S("trackers.cookies_saved"), {{"browser", Browsers::displayName(t)}});
    m_kzBrowserStatusKind = 1;
}

void TrackerSettingsModel::captureKinozal() {
    if (m_kzBusy || !browserTypeAt(m_kzSelected)) return;
    const DetectedBrowser target = m_browsers[m_kzSelected];
    const QString name = Browsers::displayName(target.type);
    PlayerLog::write(S("[trackers] TrackerSettingsModel::captureKinozal() selected=%1, browser=%2").arg(m_kzSelected).arg(name));
    m_kzBusy = true;
    m_kzBrowserStatus.clear();
    emit changed();
    QPointer<TrackerSettingsModel> self(this);
    QString urlError;
    const QString kzUrl = Kinozal::validateUrl(m_kzUrl, &urlError);
    if (kzUrl.isEmpty()) {
        m_kzBusy = false;
        m_kzBrowserStatus = urlError.isEmpty() ? tx(S("trackers.invalid_url")) : urlError;
        m_kzBrowserStatusKind = 0;
        emit changed();
        return;
    }
    if (Browsers::isChromium(target.type) && BrowserBridge::isAvailable(target.type)) {
        BrowserBridge::instance().loginKinozalAndCapture(target.type, kzUrl, this,
            [self](const QString &msg) {
                if (!self) return;
                self->m_kzBrowserStatus = msg;
                self->m_kzBrowserStatusKind = 2;
                emit self->changed();
            },
            [self, target, name](bool ok, const QString &result) {
                if (!self) return;
                PlayerLog::write(S("[trackers] TrackerSettingsModel::captureKinozal result: ok=%1, %2").arg(ok)
                                     .arg(ok ? S("cookie %1 chars").arg(result.size()) : result));
                self->m_kzBusy = false;
                if (ok) {
                    BrowserBridge::setPreferredType(target.type);
                    self->capturedKinozal(target.type, result);
                } else {
                    self->m_kzBrowserStatus = result.isEmpty() ? tx(S("trackers.cookies_save_failed"), {{"browser", name}}) : result;
                    self->m_kzBrowserStatusKind = 0;
                }
                emit self->changed();
            });
        return;
    }
    if (target.type == BrowserType::FIREFOX) {
        QString err;
        const auto c = firefoxKinozalCookies(target.cookieFile, kzUrl, &err);
        m_kzBusy = false;
        if (c) capturedKinozal(target.type, *c);
        else {
            m_kzBrowserStatus = err.isEmpty() ? tx(S("trackers.cookies_extract_failed")) : err;
            m_kzBrowserStatusKind = 0;
        }
        emit changed();
        return;
    }
    BrowserBridge::instance().existingKinozalCookies(target.type, kzUrl, this, [self, target, name](std::optional<QString> c) {
        if (!self) return;
        self->m_kzBusy = false;
        if (c && !c->trimmed().isEmpty()) self->capturedKinozal(target.type, *c);
        else {
            self->m_kzBrowserStatus = S("В профиле %1 нет активной сессии: нажмите «🔑 Войти через %1» выше").arg(name);
            self->m_kzBrowserStatusKind = 0;
        }
        emit self->changed();
    });
}

void TrackerSettingsModel::pasteKinozal(const QString &clip) {
    const QString c = clip.trimmed();
    if (c.isEmpty()) return;
    m_kzCookie = c;
    m_kzEnabled = true;
    Kinozal::setCookie(c);
    Kinozal::setEnabled(true);
    Kinozal::setCookieSource({});
    Store::flushAll();
    emit changed();
}

void TrackerSettingsModel::testKinozal() {
    if (m_kzTesting) return;
    saveAll();
    m_kzTesting = true;
    m_kzTestStatus.clear();
    emit changed();
    QPointer<TrackerSettingsModel> self(this);
    kinozal::testConnection(this, [self](bool ok, const QString &msg) {
        if (!self) return;
        self->m_kzTesting = false;
        self->m_kzTestOk = ok;
        self->m_kzTestStatus = msg;
        self->m_kzCookie = Kinozal::cookie();
        emit self->changed();
    });
}

void TrackerSettingsModel::test() {
    if (m_testing) return;
    saveAll();
    m_testing = true;
    m_testStatus.clear();
    emit changed();
    QPointer<TrackerSettingsModel> self(this);
    rutracker::testConnection(this, [self](bool ok, const QString &msg) {
        if (!self) return;
        self->m_testing = false;
        self->m_testOk = ok;
        self->m_testStatus = msg;
        self->m_rtCookie = RuTracker::cookie(); // браузер мог обновить cookie
        emit self->changed();
    });
}

void TrackerSettingsModel::toggleSource(const QString &id) {
    const bool next = !TrackerSettings::isEnabled(id);
    TrackerSettings::setEnabled(id, next);
    if (id == S("rutracker")) m_rtEnabled = next;
    else if (id == S("kinozal")) m_kzEnabled = next;
    emit changed();
}

void TrackerSettingsModel::enableAll() {
    TrackerSettings::setAll(true);
    m_rtEnabled = true;
    m_kzEnabled = true;
    emit changed();
}

void TrackerSettingsModel::onlyRussian() {
    TrackerSettings::setOnlyRussian();
    m_rtEnabled = true;
    m_kzEnabled = true;
    emit changed();
}

void TrackerSettingsModel::close() {
    saveAll();
    BrowserBridge::instance().stopAsync();
}

} // namespace suslik::app
