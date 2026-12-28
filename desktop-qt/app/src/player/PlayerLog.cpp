#include "PlayerLog.h"
#include "../AppDir.h"
#include "suslik/core/ApiClient.h"

#include <QDateTime>
#include <QFile>
#include <QMutex>
#include <QRegularExpression>

namespace suslik::app::PlayerLog {

namespace {
QMutex lock;
constexpr qint64 MAX_BYTES = 4 << 20;
} // namespace

QString file() { return AppDir::file(QStringLiteral("player.log")); }

void write(const QString &line) {
    QMutexLocker g(&lock);
    const QString path = file();
    QFile f(path);
    if (f.size() > MAX_BYTES) {
        const QString old = AppDir::file(QStringLiteral("player.old.log"));
        QFile::remove(old);
        QFile::rename(path, old);
    }
    if (!f.open(QIODevice::Append | QIODevice::Text)) return;
    f.write(QDateTime::currentDateTime().toString(QStringLiteral("dd.MM HH:mm:ss.zzz ")).toUtf8() + line.toUtf8() + '\n');
}

void apiError(const QString &stage, const core::ApiResult &result, const QString &fallback) {
    QString message = result.error.message.simplified();
    static const QRegularExpression url(QStringLiteral(R"(https?://\S+)"), QRegularExpression::CaseInsensitiveOption);
    static const QRegularExpression credential(
        QStringLiteral(R"(\b[\w-]*(?:sig|token)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s&,;]+))"),
        QRegularExpression::CaseInsensitiveOption);
    message.replace(url, QStringLiteral("[URL]")).replace(credential, QStringLiteral("[credential]"));
    write(QStringLiteral("%1 (HTTP %2): %3").arg(stage).arg(result.code).arg(message.isEmpty() ? fallback : message));
}

} // namespace suslik::app::PlayerLog
