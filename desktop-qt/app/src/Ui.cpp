#include "Ui.h"
#include "AppDir.h"
#include "PosterCache.h"

#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"

#include <QClipboard>
#include <QDesktopServices>
#include <QDir>
#include <QFile>
#include <QGuiApplication>
#include <QLocale>
#include <QUrl>
#include <QWindow>
#include <QTimer>
#include <QQmlApplicationEngine>
#include <QPixmapCache>

#ifdef Q_OS_WIN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <mmsystem.h>
#include <psapi.h>
#endif

namespace suslik::app {

using namespace suslik::core;

bool Ui::diag() const {
#ifdef SM_DIAG
    return true;
#else
    return false;
#endif
}

QString Ui::appDir() const { return QDir::toNativeSeparators(AppDir::dir()); }

QString Ui::tx(const QString &key, const QVariantMap &params) const {
    QString s = Strings::get(key);
    for (auto it = params.cbegin(); it != params.cend(); ++it)
        s.replace(QLatin1Char('{') + it.key() + QLatin1Char('}'), it.value().toString());
    return s;
}

QString Ui::size(qint64 bytes) const {
    static const QLocale ru(QLocale::Russian);
    const double gb = double(bytes) / (1LL << 30);
    if (gb >= 1) return ru.toString(gb, 'f', 1) + QStringLiteral(" ГБ");
    const double mb = double(bytes) / (1LL << 20);
    if (mb >= 1) return ru.toString(mb, 'f', 0) + QStringLiteral(" МБ");
    return ru.toString(double(bytes) / 1024, 'f', 0) + QStringLiteral(" КБ");
}

void Ui::openUrl(const QString &url) const { QDesktopServices::openUrl(QUrl(url)); }
void Ui::copy(const QString &text) const { QGuiApplication::clipboard()->setText(text); }
QString Ui::paste() const { return QGuiApplication::clipboard()->text(); }

void Ui::setPartyNotificationSound(bool playing) const {
#ifdef Q_OS_WIN
    if (!playing) {
        PlaySoundW(nullptr, nullptr, 0);
        return;
    }

    // Асинхронный PlaySound читает WAV из этого буфера до конца воспроизведения.
    static const QByteArray sound = [] {
        QFile file(QStringLiteral(":/res/sounds/party-notification.wav"));
        return file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray();
    }();
    if (!sound.isEmpty())
        PlaySoundW(reinterpret_cast<LPCWSTR>(sound.constData()), nullptr,
                   SND_MEMORY | SND_ASYNC | SND_NODEFAULT | SND_SYSTEM);
#else
    Q_UNUSED(playing);
#endif
}

QString Ui::setting(const QString &key, const QString &def) const {
    return Store::of(QStringLiteral("ui")).get(key).value_or(def);
}
void Ui::setSetting(const QString &key, const QString &value) const { Store::of(QStringLiteral("ui")).put(key, value); }

void Ui::raise(QWindow *w) const {
    if (!w) return;
    if (w->windowStates() & Qt::WindowMinimized) w->setWindowStates(w->windowStates() & ~Qt::WindowMinimized);
    w->show();
    w->raise();
    w->requestActivate();
}


void Ui::trimMemory() const {
    if (m_engine) {
        m_engine->collectGarbage();
        m_engine->trimComponentCache();
    }
    QPixmapCache::clear();
}

void Ui::dropPosterCache() const { PosterCache::instance().clear(); }

void Ui::unloadMemory() const {
    trimMemory();
    dropPosterCache();
#ifdef Q_OS_WIN
    EmptyWorkingSet(GetCurrentProcess());
#endif
}

} // namespace suslik::app
