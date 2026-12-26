#include "RecapModel.h"
#include "Library.h"
#include "suslik/core/ApiClient.h"
#include "suslik/core/Strings.h"

#include <QBuffer>
#include <QImageReader>
#include <QJsonArray>
#include <QLocale>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QPainter>
#include <QPainterPath>
#include <QPointer>
#include <QRegularExpression>
#include <QSaveFile>
#include <QTextBoundaryFinder>
#include <QTimer>
#include <QTimeZone>
#include <QUrlQuery>
#include <algorithm>
#include <array>
#include <cmath>
#include <utility>

namespace suslik::app {
namespace {
using core::tx;

constexpr int imageTimeoutMs = 3500;
constexpr int pngLimit = 2 * 1024 * 1024;
constexpr int titleCount = 3;
const QColor gold("#ffb02e");
const QColor ink("#f4f6fd");
const QColor muted("#adb9d1");
const QColor glass("#182032");

QString recapPath(const QString &path, int year = 0, bool voice = false) {
    QUrl url(path);
    QUrlQuery query;
    if (year) query.addQueryItem(QStringLiteral("year"), QString::number(year));
    const QByteArray tz = QTimeZone::systemTimeZoneId();
    if (!tz.isEmpty()) query.addQueryItem(QStringLiteral("fallbackTz"), QString::fromLatin1(tz));
    if (voice) query.addQueryItem(QStringLiteral("mode"), QStringLiteral("voice"));
    url.setQuery(query);
    return url.toString(QUrl::FullyEncoded);
}

QString posterFile(QString path) {
    static const QRegularExpression file(QStringLiteral("\\A[A-Za-z0-9_-]+\\.(?:jpe?g|png|webp)\\z"),
                                         QRegularExpression::CaseInsensitiveOption);
    if (path.startsWith(QLatin1Char('/'))) path.remove(0, 1);
    return file.match(path).hasMatch() ? path : QString();
}

QUrl avatarUrl(const QString &value) {
    const QUrl url(value, QUrl::StrictMode);
    if (url.isValid() && url.scheme() == QStringLiteral("https")
        && url.host() == QStringLiteral("cdn.discordapp.com") && url.port(443) == 443
        && url.userInfo().isEmpty()) return url;
    return {};
}

QString number(double value) {
    const QLocale ru(QLocale::Russian);
    const int decimals = value < 10 && value != std::trunc(value) ? 1 : 0;
    return ru.toString(value, 'f', decimals);
}

QString percent(double share) {
    return QStringLiteral("%1%").arg(qRound(std::clamp(share, 0.0, 1.0) * 100));
}

QVariantMap recapData(const QJsonObject &json) {
    QVariantMap data = json.toVariantMap();
    for (const QString &field : {QStringLiteral("devices"), QStringLiteral("genres"),
                                 QStringLiteral("audio"), QStringLiteral("quality")}) {
        QVariantList rows;
        for (const auto &item : json.value(field).toArray()) {
            QVariantMap row = item.toObject().toVariantMap();
            row.insert(QStringLiteral("percentText"), percent(row.value(QStringLiteral("share")).toDouble()));
            rows.append(row);
        }
        data.insert(field, rows);
    }
    data.insert(QStringLiteral("subtitlePercentText"), percent(json.value(QStringLiteral("subtitleShare")).toDouble()));
    const auto peers = json.value(QStringLiteral("peers")).toArray();
    QVariantList peerRows;
    for (qsizetype i = 0; i < std::min<qsizetype>(peers.size(), 3); ++i) {
        const QJsonObject peer = peers.at(i).toObject();
        QVariantMap row = peer.toVariantMap();
        if (peer.value(QStringLiteral("uid")).toString().isEmpty()) {
            row.insert(QStringLiteral("name"), tx(QStringLiteral("recap.privatePeer")));
            row.insert(QStringLiteral("avatar"), QString());
        } else {
            row.insert(QStringLiteral("avatar"), avatarUrl(peer.value(QStringLiteral("avatar")).toString()).toString());
        }
        row.insert(QStringLiteral("hoursText"), number(peer.value(QStringLiteral("watchedSec")).toDouble() / 3600));
        peerRows.append(row);
    }
    data.insert(QStringLiteral("peers"), peerRows);

    const auto titles = json.value(QStringLiteral("topTitles")).toArray();
    QVariantList titleRows;
    for (qsizetype i = 0; i < std::min<qsizetype>(titles.size(), titleCount); ++i) {
        QVariantMap row = titles.at(i).toObject().toVariantMap();
        row.insert(QStringLiteral("posterPath"), posterFile(row.value(QStringLiteral("posterPath")).toString()));
        titleRows.append(row);
    }
    data.insert(QStringLiteral("topTitles"), titleRows);
    for (const QString &field : {QStringLiteral("totalHours"), QStringLiteral("totalDays"),
                                 QStringLiteral("displayTogetherHours")}) {
        data.insert(field + QStringLiteral("Text"), number(json.value(field).toDouble()));
    }
    return data;
}

QImage readImage(const QByteArray &bytes, int maxSize) {
    if (bytes.isEmpty()) return {};
    QBuffer buffer;
    buffer.setData(bytes);
    buffer.open(QIODevice::ReadOnly);
    QImageReader reader(&buffer);
    reader.setAutoTransform(true);
    const QSize size = reader.size();
    if (!size.isValid() || size.width() <= 0 || size.height() <= 0
        || qint64(size.width()) * size.height() > 16'000'000) return {};
    if (std::max(size.width(), size.height()) > maxSize)
        reader.setScaledSize(size.scaled(maxSize, maxSize, Qt::KeepAspectRatio));
    return reader.read();
}

void rounded(QPainter &painter, const QRectF &rect, qreal radius, const QColor &color) {
    QPainterPath shape;
    shape.addRoundedRect(rect, radius, radius);
    painter.fillPath(shape, color);
}

void text(QPainter &painter, const QRectF &rect, const QString &value, int pixels,
          const QColor &color = ink, bool heading = false, int alignment = Qt::AlignLeft, bool wrap = false) {
    QFont font(heading ? QStringLiteral("Unbounded") : QStringLiteral("Onest"));
    font.setPixelSize(pixels);
    font.setWeight(heading ? QFont::Bold : QFont::DemiBold);
    painter.setFont(font);
    painter.setPen(color);
    const auto metrics = painter.fontMetrics();
    painter.save();
    painter.setClipRect(rect, Qt::IntersectClip);
    painter.drawText(rect, alignment | Qt::AlignVCenter | (wrap ? Qt::TextWrapAnywhere : Qt::TextSingleLine),
                     wrap ? value : metrics.elidedText(value.simplified(), Qt::ElideRight, int(rect.width())));
    painter.restore();
}

void photo(QPainter &painter, const QImage &image, const QRectF &rect, qreal radius) {
    if (image.isNull()) return;
    const QSizeF crop = rect.size().scaled(image.size(), Qt::KeepAspectRatio);
    const QRectF source((image.width() - crop.width()) / 2, (image.height() - crop.height()) / 2,
                        crop.width(), crop.height());
    QPainterPath clip;
    clip.addRoundedRect(rect, radius, radius);
    painter.save();
    painter.setClipPath(clip);
    painter.drawImage(rect, image, source);
    painter.restore();
}

QByteArray renderCard(const QVariantMap &data, const QString &name, const QImage &avatar,
                      const std::array<QImage, titleCount> &posters, int posterResolution) {
    QImage image(1080, 1920, QImage::Format_RGB32);
    image.fill(QColor("#060911"));
    QPainter painter(&image);
    painter.setRenderHints(QPainter::Antialiasing | QPainter::TextAntialiasing | QPainter::SmoothPixmapTransform);

    QRadialGradient warm(QPointF(930, 120), 700);
    warm.setColorAt(0, QColor(255, 176, 46, 60));
    warm.setColorAt(1, Qt::transparent);
    painter.fillRect(image.rect(), warm);
    QRadialGradient cool(QPointF(110, 1500), 900);
    cool.setColorAt(0, QColor(37, 99, 235, 78));
    cool.setColorAt(1, Qt::transparent);
    painter.fillRect(image.rect(), cool);
    painter.setPen(QPen(glass, 3));
    painter.setBrush(QColor(24, 32, 50, 132));
    painter.drawRoundedRect(QRectF(48, 48, 984, 1824), 52, 52);

    const QRectF avatarRect(88, 98, 104, 104);
    if (avatar.isNull()) {
        rounded(painter, avatarRect, 52, QColor("#372b22"));
        QTextBoundaryFinder grapheme(QTextBoundaryFinder::Grapheme, name);
        text(painter, avatarRect, name.left(grapheme.toNextBoundary()).toUpper(),
             46, gold, true, Qt::AlignHCenter);
    } else {
        photo(painter, avatar, avatarRect, 52);
    }
    text(painter, QRectF(218, 104, 550, 54), name, 40);
    text(painter, QRectF(218, 160, 550, 40), tx(QStringLiteral("recap.cardTag")), 28, muted);
    rounded(painter, QRectF(812, 117, 180, 67), 33, gold);
    text(painter, QRectF(812, 117, 180, 67), data.value(QStringLiteral("year")).toString(),
         31, QColor("#17100b"), true, Qt::AlignHCenter);

    text(painter, QRectF(88, 246, 904, 111), tx(QStringLiteral("recap.entry")), 85, ink, true);
    rounded(painter, QRectF(88, 390, 904, 296), 34, glass);
    const QVariantMap archetype = data.value(QStringLiteral("archetype")).toMap();
    text(painter, QRectF(123, 413, 834, 47), tx(QStringLiteral("recap.archetype")), 31, gold);
    text(painter, QRectF(123, 463, 834, 110), archetype.value(QStringLiteral("title")).toString(),
         48, ink, true, Qt::AlignLeft, true);
    text(painter, QRectF(123, 578, 834, 84), archetype.value(QStringLiteral("caption")).toString(),
         30, muted, false, Qt::AlignLeft, true);

    const std::array<QString, 4> labels{tx(QStringLiteral("recap.cardHours")), tx(QStringLiteral("recap.movies")),
                                       tx(QStringLiteral("recap.episodes")), tx(QStringLiteral("recap.streak"))};
    const std::array<QString, 4> values{data.value(QStringLiteral("totalHoursText")).toString(),
                                       number(data.value(QStringLiteral("movies")).toDouble()),
                                       number(data.value(QStringLiteral("episodes")).toDouble()),
                                       number(data.value(QStringLiteral("streak")).toDouble())};
    for (int i = 0; i < 4; ++i) {
        const int x = 88 + (i % 2) * 462;
        const int y = 714 + (i / 2) * 158;
        rounded(painter, QRectF(x, y, 442, 138), 26, glass);
        text(painter, QRectF(x + 24, y + 10, 394, 76), values[i], 57, i == 0 ? gold : ink, true);
        text(painter, QRectF(x + 24, y + 86, 394, 37), labels[i], 29, muted);
    }

    const QVariantList genres = data.value(QStringLiteral("genres")).toList();
    if (!genres.isEmpty()) {
        const auto genre = genres.first().toMap();
        text(painter, QRectF(88, 1031, 904, 47),
             tx(QStringLiteral("recap.cardGenre")).arg(genre.value(QStringLiteral("key")).toString()), 34, gold);
    }
    text(painter, QRectF(88, 1121, 904, 64), tx(QStringLiteral("recap.top")), 46, ink, true);
    const QVariantList titles = data.value(QStringLiteral("topTitles")).toList();
    for (qsizetype i = 0; i < titles.size(); ++i) {
        const qreal x = 88 + i * 308;
        const QRectF rect(x, 1210, 288, 432);
        rounded(painter, rect, 28, glass);
        if (!posters[i].isNull() && posterResolution > 0) {
            const QImage poster = posterResolution < posters[i].height()
                ? posters[i].scaledToHeight(posterResolution, Qt::SmoothTransformation) : posters[i];
            photo(painter, poster, rect, 28);
        }
        const QRectF rank(x + 16, 1226, 66, 66);
        rounded(painter, rank, 22, gold);
        text(painter, rank, QString::number(i + 1), 33, QColor("#17100b"), true, Qt::AlignHCenter);
        text(painter, QRectF(x, 1658, 288, 80), titles.at(i).toMap().value(QStringLiteral("title")).toString(),
             28, ink, false, Qt::AlignLeft, true);
    }
    painter.fillRect(QRectF(88, 1774, 904, 2), glass);
    text(painter, QRectF(88, 1794, 904, 50), QStringLiteral("Suslik Media"), 33, muted, true);
    painter.end();

    QByteArray png;
    QBuffer buffer(&png);
    buffer.open(QIODevice::WriteOnly);
    if (posterResolution == 0) {
        // Even at the PNG size limit keep the 1080 × 1920 canvas and all text.
        image = image.convertToFormat(QImage::Format_Indexed8, Qt::ThresholdDither | Qt::AvoidDither);
    }
    if (!image.save(&buffer, "PNG")) return {};
    return png;
}

} // namespace

struct RecapModel::Export {
    ExportTarget target;
    QString filePath;
    QString name;
    QVariantMap data;
    int year;
    int pending = 0;
    QImage avatar;
    std::array<QImage, titleCount> posters;
};

RecapModel::RecapModel(Library &library, QObject *parent) : QObject(parent), m_lib(library) {
    connect(&m_lib, &Library::sessionChanged, this, &RecapModel::applySession);
}

RecapModel::~RecapModel() = default;

void RecapModel::applySession(const core::SessionInfo &session) {
    const bool wasAvailable = available();
    const bool wasEnabled = recapEnabled();
    const QString previousId = m_user.id;
    m_user = session.authenticated && session.user ? *session.user : core::UserProfile{};
    m_recapEnabled = session.recapEnabled;
    m_windowOpen = session.recapWindowOpen;
    m_shareChannel = session.recapShareChannel;
    m_shareVoice = session.recapShareVoice;

    const bool changedAccount = previousId != m_user.id;
    if (changedAccount || wasEnabled != recapEnabled()) {
        ++m_sessionGeneration;
        m_busyPrivacy = false;
        setToast({});
        emit busyPrivacyChanged();
    }
    if (changedAccount || wasAvailable != available()) {
        ++m_exportGeneration;
        m_export.reset();
        m_exporting = false;
        clearRecap();
        emit exportingChanged();
    }
    emit sessionChanged();
    if (available() && (changedAccount || !wasAvailable)) fetchYears();
}

void RecapModel::clearRecap() {
    ++m_yearsGeneration;
    ++m_recapGeneration;
    m_years.clear();
    m_yearsPending = false;
    m_openAfterYears = false;
    m_selectedYear = 0;
    m_loading = false;
    m_empty = false;
    m_error.clear();
    m_data.clear();
    emit yearsChanged();
    emit recapChanged();
}

void RecapModel::fetchYears() {
    if (!available() || m_yearsPending) return;
    m_yearsPending = true;
    const auto generation = ++m_yearsGeneration;
    m_lib.api().get(recapPath(QStringLiteral("/api/recap/years")),
                    [self = QPointer(this), generation](const core::ApiResult &r) {
        if (!self || generation != self->m_yearsGeneration) return;
        self->m_yearsPending = false;
        const bool open = std::exchange(self->m_openAfterYears, false);
        const auto years = r.json.value(QStringLiteral("years"));
        if (!r.ok() || !years.isArray()) {
            if (open || self->m_selectedYear == 0) {
                self->m_loading = false;
                self->m_error = tx(QStringLiteral("recap.yearsError"));
                emit self->recapChanged();
            }
            return;
        }
        QList<int> sorted;
        for (const auto &item : years.toArray()) {
            const int year = item.toInt();
            if (year >= 1000 && year <= 9999) sorted.append(year);
        }
        std::sort(sorted.begin(), sorted.end(), std::greater<int>());
        sorted.erase(std::unique(sorted.begin(), sorted.end()), sorted.end());
        self->m_years.clear();
        for (int year : sorted) self->m_years.append(year);
        if (self->m_selectedYear == 0) {
            self->m_loading = false;
            self->m_error.clear();
            self->m_empty = self->m_years.isEmpty();
        }
        emit self->yearsChanged();
        if (open && self->latestYear()) self->loadYear(self->latestYear());
        else emit self->recapChanged();
    });
}

void RecapModel::open() {
    if (!available()) return;
    if (m_selectedYear || latestYear()) {
        loadYear(m_selectedYear ? m_selectedYear : latestYear());
        return;
    }
    m_openAfterYears = true;
    m_loading = true;
    m_empty = false;
    m_error.clear();
    emit recapChanged();
    fetchYears();
}

void RecapModel::loadYear(int year) {
    if (!available() || year < 1000 || year > 9999) return;
    m_openAfterYears = false;
    m_selectedYear = year;
    m_loading = true;
    m_empty = false;
    m_error.clear();
    m_data.clear();
    const auto generation = ++m_recapGeneration;
    emit recapChanged();
    m_lib.api().get(recapPath(QStringLiteral("/api/recap"), year),
                    [self = QPointer(this), generation, year](const core::ApiResult &r) {
        if (!self || generation != self->m_recapGeneration) return;
        self->m_loading = false;
        const auto eligible = r.json.value(QStringLiteral("eligible"));
        if (r.code == 404 || (r.ok() && eligible.isBool() && !eligible.toBool())) {
            self->m_empty = true;
        } else if (r.code == 200 && eligible.toBool() && r.json.value(QStringLiteral("year")).toInt() == year) {
            self->m_data = recapData(r.json);
        } else {
            self->m_error = tx(QStringLiteral("recap.loadError"));
        }
        emit self->recapChanged();
    });
}

void RecapModel::setToast(const QString &message, bool error) {
    m_toast = message;
    m_toastError = error;
    emit toastChanged();
}

void RecapModel::setCollecting(bool collecting) {
    if (!m_user.isDiscordAccount() || m_busyPrivacy || collecting == !optOut()) return;
    m_busyPrivacy = true;
    setToast({});
    emit busyPrivacyChanged();
    m_lib.api().post(QStringLiteral("/api/recap/opt-out"), {{QStringLiteral("enabled"), !collecting}},
                     [self = QPointer(this), generation = m_sessionGeneration](const core::ApiResult &r) {
        if (!self || generation != self->m_sessionGeneration) return;
        self->m_busyPrivacy = false;
        const auto enabled = r.json.value(QStringLiteral("enabled"));
        if (r.ok() && enabled.isBool()) {
            self->m_user.recapOptOut = enabled.toBool();
            emit self->sessionChanged();
            self->setToast(tx(QStringLiteral("recap.saved")));
        } else {
            self->setToast(tx(QStringLiteral("recap.saveError")), true);
        }
        emit self->busyPrivacyChanged();
    });
}

void RecapModel::deleteHistory() {
    if (!discordAccount() || !recapEnabled() || m_busyPrivacy || m_exporting) return;
    m_busyPrivacy = true;
    setToast({});
    emit busyPrivacyChanged();
    auto req = m_lib.api().request(QStringLiteral("/api/recap/history"));
    m_lib.api().send(req, "DELETE", {}, [self = QPointer(this), generation = m_sessionGeneration](const core::ApiResult &r) {
        if (!self || generation != self->m_sessionGeneration) return;
        self->m_busyPrivacy = false;
        if (r.code == 204) {
            self->clearRecap();
            self->setToast(tx(QStringLiteral("recap.deleted")));
            self->fetchYears();
        } else {
            self->setToast(tx(QStringLiteral("recap.deleteError")), true);
        }
        emit self->busyPrivacyChanged();
    });
}

void RecapModel::savePng(const QUrl &fileUrl) {
    if (!fileUrl.isLocalFile() || fileUrl.toLocalFile().isEmpty()) {
        setToast(tx(QStringLiteral("recap.localFile")), true);
        return;
    }
    startExport(ExportTarget::File, fileUrl.toLocalFile());
}

void RecapModel::shareDiscord(bool toVoice) {
    if (!(toVoice ? canShareVoice() : canShareChannel())) {
        setToast(tx(QStringLiteral("recap.shareUnavailable")), true);
        return;
    }
    startExport(toVoice ? ExportTarget::Voice : ExportTarget::Channel);
}

void RecapModel::startExport(ExportTarget target, const QString &filePath) {
    if (!available() || m_exporting || m_busyPrivacy || m_data.isEmpty()) return;
    const auto generation = ++m_exportGeneration;
    m_export = std::make_unique<Export>();
    m_export->target = target;
    m_export->filePath = filePath;
    m_export->name = m_user.name.trimmed().isEmpty() ? tx(QStringLiteral("recap.viewer")) : m_user.name.trimmed();
    m_export->data = m_data;
    m_export->year = m_selectedYear;
    m_exporting = true;
    setToast({});
    emit exportingChanged();

    const auto titles = m_export->data.value(QStringLiteral("topTitles")).toList();
    const auto avatar = avatarUrl(m_user.avatarUrl.value_or(QString()));
    // Учитываем ещё постановку запросов: Library::image может ответить синхронно из кэша.
    m_export->pending = 1;
    const auto arrived = [self = QPointer(this), generation](int index, const QByteArray &bytes) {
        if (!self || generation != self->m_exportGeneration || !self->m_export) return;
        auto &job = *self->m_export;
        if (index < 0) job.avatar = readImage(bytes, 144);
        else job.posters[index] = readImage(bytes, 480);
        if (--job.pending == 0) self->finishImages(generation);
    };

    QTimer::singleShot(imageTimeoutMs, this, [this, generation] { finishImages(generation); });
    for (qsizetype i = 0; i < titles.size(); ++i) {
        const QString file = titles.at(i).toMap().value(QStringLiteral("posterPath")).toString();
        if (file.isEmpty()) continue;
        ++m_export->pending;
        m_lib.image(QStringLiteral("/api/poster/img/w342/") + file,
                    [arrived, i](const QByteArray &bytes) { arrived(int(i), bytes); }, false);
    }
    if (!avatar.isEmpty()) {
        ++m_export->pending;
        QNetworkRequest req(avatar);
        req.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
        req.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
        req.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::SameOriginRedirectPolicy);
        req.setTransferTimeout(imageTimeoutMs);
        auto *reply = m_lib.api().network()->get(req);
        connect(reply, &QNetworkReply::finished, reply, [reply, arrived] {
            reply->deleteLater();
            arrived(-1, reply->error() == QNetworkReply::NoError ? reply->readAll() : QByteArray());
        });
        QTimer::singleShot(imageTimeoutMs, reply, [reply] { if (reply->isRunning()) reply->abort(); });
    }
    if (--m_export->pending == 0)
        QTimer::singleShot(0, this, [this, generation] { finishImages(generation); });
}

void RecapModel::finishImages(quint64 generation) {
    if (generation != m_exportGeneration || !m_export) return;
    const auto job = std::move(m_export);
    QByteArray png;
    for (int resolution : {432, 160, 48, 0}) {
        png = renderCard(job->data, job->name, job->avatar, job->posters, resolution);
        if (png.size() <= pngLimit) break;
    }
    if (png.isEmpty() || png.size() > pngLimit) {
        finishExport(tx(QStringLiteral("recap.pngError")), true);
        return;
    }
    if (job->target == ExportTarget::File) {
        QSaveFile file(job->filePath);
        if (!file.open(QIODevice::WriteOnly) || file.write(png) != png.size() || !file.commit()) {
            finishExport(tx(QStringLiteral("recap.pngSaveError")), true);
        } else {
            finishExport(tx(QStringLiteral("recap.pngSaved")));
        }
        return;
    }

    const bool voice = job->target == ExportTarget::Voice;
    if (!(voice ? canShareVoice() : canShareChannel())) {
        finishExport(tx(QStringLiteral("recap.shareUnavailable")), true);
        return;
    }
    auto req = m_lib.api().request(recapPath(QStringLiteral("/api/recap/share"), job->year, voice));
    req.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("image/png"));
    m_lib.api().send(req, "POST", png, [self = QPointer(this), generation, voice](const core::ApiResult &r) {
        if (!self || generation != self->m_exportGeneration) return;
        switch (r.code) {
        case 200:
            if (r.json.value(QStringLiteral("ok")).toBool()) {
                self->finishExport(tx(QStringLiteral("recap.sent")));
                return;
            }
            break;
        case 429:
            self->finishExport(tx(QStringLiteral("recap.shareLimit")), true);
            return;
        case 502:
            self->finishExport(tx(QStringLiteral("recap.discordError")), true);
            return;
        case 503:
            self->finishExport(voice ? tx(QStringLiteral("recap.voiceUnavailable"))
                                     : tx(QStringLiteral("recap.channelUnavailable")), true);
            return;
        }
        self->finishExport(tx(QStringLiteral("recap.shareError")), true);
    });
}

void RecapModel::finishExport(const QString &message, bool error) {
    m_exporting = false;
    setToast(message, error);
    emit exportingChanged();
}

} // namespace suslik::app
