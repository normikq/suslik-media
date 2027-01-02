#include "Library.h"
#include "AudioAttach.h"
#include "AppDir.h"

#include "suslik/core/ApiClient.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/CustomAudio.h"
#include "suslik/core/LibraryKeep.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"
#include "suslik/core/UrlCoding.h"

#include <QCryptographicHash>
#include <QDateTime>
#include <QDesktopServices>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QMetaObject>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QPointer>
#include <QRegularExpression>
#include <QSaveFile>
#include <QThreadPool>
#include <QUrl>
#include <algorithm>
#include <memory>
#include <utility>

namespace suslik::app {

namespace {
qint64 now() { return QDateTime::currentMSecsSinceEpoch(); }
constexpr qint64 DAY = 86400000LL;
constexpr qint64 POSTER_CAP = 100LL << 20;
constexpr qint64 POSTER_UNUSED_DAYS = 30;
constexpr qint64 HERO_TTL_DAYS = 14;
constexpr int HERO_DETAILS_VERSION = 4;
constexpr int POSTER_MATCHER_VERSION = 4;
constexpr int AI_IDS_PER_CALL = 10; // предел сервера (routes/aititle.js MAX_IDS)
constexpr int MAX_BACKGROUND_POSTER_LOOKUPS = 2;
constexpr int CLASSIFY_BUDGET_PER_INTERVAL = 24;
constexpr qint64 CLASSIFY_INTERVAL_MS = 2000;
constexpr int MAX_POSTER_RETRIES = 3;

QString posterReqKey(const QString &query, qint64 magnetId, bool collectionScope) {
    return (collectionScope ? QStringLiteral("c|") : QStringLiteral("m|")) + posterCacheKey(query, magnetId);
}

bool isRetryablePosterError(const ApiResult &r) {
    return r.code == 429 || r.code == 502 || r.code == 503 || r.code == 504 ||
           r.error.kind == ApiError::Kind::Timeout || r.error.kind == ApiError::Kind::Network;
}

qint64 posterRetryDelayMs(int attempt) {
    if (attempt <= 1) return 5000;
    if (attempt == 2) return 15000;
    return 45000;
}

QString S(const char *s) { return QString::fromUtf8(s); }

QString collectionHeroQuery(const MFile &file) {
    const QString base = file.name.isEmpty() ? QFileInfo(file.path).fileName() : file.name;
    const bool hasLetter = std::any_of(base.cbegin(), base.cend(), [](QChar c) { return c.isLetter(); });
    return (hasLetter || file.path.isEmpty()) ? base : file.path;
}

QStringList collectionHeroQueries(const MFile &file) {
    if (file.meta.source == QLatin1String("ai") && !file.meta.posterQueries.isEmpty()) return file.meta.posterQueries;
    return {collectionHeroQuery(file)};
}

QString collectionHeroKey(const QString &query, int season, qint64 magnetId = 0) {
    const QString key = S("part|%1|").arg(season) + query.toLower();
    return magnetId > 0 ? S("magnet:%1|").arg(magnetId) + key : key;
}

QString heroQueryKey(const QStringList &queries) {
    if (queries.size() == 1) return queries.first();
    return S("queries:") + QString::fromUtf8(QJsonDocument(QJsonArray::fromStringList(queries)).toJson(QJsonDocument::Compact));
}

QString collectionHeroKey(const MFile &file, int season, qint64 magnetId) {
    const auto queries = collectionHeroQueries(file);
    return collectionHeroKey(file.meta.source == QLatin1String("ai")
        ? heroQueryKey(QStringList{file.path} + queries) : queries.first(), season, magnetId);
}

bool isTransient(const ApiResult &r) {
    return r.code == 502 || r.code == 503 || r.code == 504 ||
           r.error.kind == ApiError::Kind::Timeout || r.error.kind == ApiError::Kind::Network;
}

// При кратком сбое шлюза или подвисшем соединении повторяем запрос.
void getWithRetry(ApiClient &api, const QString &path, const std::optional<QString> &etag,
                  ApiClient::Callback cb, int attempt = 0) {
    api.getIfChanged(path, etag, [&api, path, etag, cb = std::move(cb), attempt](const ApiResult &r) {
        if (attempt < 2 && isTransient(r)) {
            QTimer::singleShot(attempt == 0 ? 600 : 2000, &api, [&api, path, etag, cb, attempt] {
                getWithRetry(api, path, etag, cb, attempt + 1);
            });
            return;
        }
        cb(r);
    });
}
QString after(const QString &v, QChar c) { const auto i = v.indexOf(c); return i < 0 ? QString() : v.mid(i + 1); }
QString before(const QString &v, QChar c) { const auto i = v.indexOf(c); return i < 0 ? v : v.left(i); }

/// Раздача только с аудио — внешняя озвучка к фильму: играет внутри фильма, отдельной плиткой её нет.
bool isVoiceOverOnly(const Magnet &m) {
    bool any = false;
    for (const MFile &f : m.files) {
        if (f.isFolder) continue;
        any = true;
        if (!CustomAudio::isSupported(f.path)) return false;
    }
    return any;
}

// То же правило, что у сайта (website/classify.js).
const QRegularExpression &cartoonRe() {
    static const QRegularExpression re(S("мульт(?!сериал)|анимаци|\\bcartoons?\\b|\\banimation\\b|\\bPixar\\b|\\bDreamWorks\\b|\\bDisney\\b"),
                                       QRegularExpression::CaseInsensitiveOption);
    return re;
}

QStringList nameTags(const LibraryItem &item) {
    static const QRegularExpression dv(S("\\b(dolby[ ._-]?vision|dovi|dv)\\b"), QRegularExpression::CaseInsensitiveOption);
    static const QRegularExpression hdr(S("\\bhdr(10)?(\\+|plus)?\\b"), QRegularExpression::CaseInsensitiveOption);
    static const QRegularExpression dts(S("\\bdts(?:[ ._:-]?(hd|x))?(?:[ ._-]?(ma))?\\b"), QRegularExpression::CaseInsensitiveOption);
    QString text = item.m.name;
    for (const MFile &f : item.m.files) text += QLatin1Char('\n') + f.path;
    QStringList out;
    if (dv.match(text).hasMatch()) out << S("Dolby Vision");
    if (hdr.match(text).hasMatch()) out << S("HDR");
    const auto m = dts.match(text);
    if (m.hasMatch()) {
        const QString kind = m.captured(1).toLower();
        const bool ma = !m.captured(2).isEmpty();
        out << (kind == QLatin1String("hd") ? (ma ? S("DTS-HD MA") : S("DTS-HD")) : kind == QLatin1String("x") ? S("DTS:X") : S("DTS"));
    }
    return out;
}
} // namespace

Library::Library(ApiClient &api, CloudSync &sync, QObject *parent)
    : QObject(parent), m_api(api), m_sync(sync), m_libraryEtag(Store::of(S("library_etag"))), m_posterIndex(Store::of(S("posters"))),
      m_animIndex(Store::of(S("poster_anim"))), m_titleIndex(Store::of(S("poster_title"))), m_mediaIndex(Store::of(S("media_info"))),
      m_profileStore(Store::of(S("profile_cache"))), m_heroIndex(Store::of(S("hero_cache"))) {
    m_status = tx(S("library.nazhmite_obnovit_chtoby_zagruz"));
    m_profileName = tx(S("profile.user"));
    m_profileNote = tx(S("profile.checking"));
    m_pollTimer.setInterval(2000);
    connect(&m_pollTimer, &QTimer::timeout, this, &Library::pollDeviceAuth);
    m_eventsReconnect.setSingleShot(true);
    connect(&m_eventsReconnect, &QTimer::timeout, this, &Library::openEvents);
    m_classifyTimer.setSingleShot(true);
    connect(&m_classifyTimer, &QTimer::timeout, this, &Library::drainClassifyQueue);
}

Library::~Library() {
    stopEvents();
}

void Library::bump() {
    // Любое изменение медиатеки (флаги «Моё»/«Избранное», названия, постеры) делает версии versionsOf() устаревшими
    m_sameEditionGroups.reset();
    m_allMovieEditionGroups.reset();
    m_filmSourceIndex.reset();
    if (m_quiet) { m_quietDirty = true; return; } // пачка ответов: пересчёт один раз в конце
    if (m_bumpQueued) return;
    m_bumpQueued = true;
    const qint64 wait = std::max<qint64>(0, m_bumpAt + 400 - QDateTime::currentMSecsSinceEpoch());
    QTimer::singleShot(int(wait), this, [this] {
        m_bumpQueued = false;
        m_bumpAt = QDateTime::currentMSecsSinceEpoch();
        ++m_version;
        emit versionChanged();
    });
}

void Library::bumpVisual() {
    if (m_visualBumpQueued) return;
    m_visualBumpQueued = true;
    const qint64 wait = std::max<qint64>(0, m_visualBumpAt + 250 - QDateTime::currentMSecsSinceEpoch());
    QTimer::singleShot(int(wait), this, [this] {
        m_visualBumpQueued = false;
        m_visualBumpAt = QDateTime::currentMSecsSinceEpoch();
        ++m_visualVersion;
        emit visualChanged();
    });
}

void Library::commitStructuralSnapshot(bool automatic) {
    m_catalogSnapshot.posters.clear();
    m_catalogSnapshot.posters.reserve(m_posters.size());
    for (auto it = m_posters.cbegin(); it != m_posters.cend(); ++it) {
        if (!it->path.isEmpty() && !it->collectionCover)
            m_catalogSnapshot.posters.insert(it.key(), it->path);
    }
    m_catalogSnapshot.ruTitles = m_ruTitles;
    m_catalogSnapshot.genres = m_genres;
    m_sameEditionGroups.reset();
    m_allMovieEditionGroups.reset();
    m_filmSourceIndex.reset();
    m_pendingRefinements = false;
    m_autoRefineQueued = false;
    m_bumpAt = now();
    ++m_version;
    emit structuralSnapshotPublished(automatic);
    emit versionChanged();
}

void Library::markRefinementDirty() {
    m_pendingRefinements = true;
    bumpVisual();
    if (m_userInteracted || m_autoRefinedPublished || m_autoRefineQueued) return;
    m_autoRefineQueued = true;
    const quint64 sessionGen = m_sessionGeneration;
    QTimer::singleShot(600, this, [this, sessionGen] {
        if (sessionGen != m_sessionGeneration || !m_autoRefineQueued) return;
        m_autoRefineQueued = false;
        if (m_userInteracted || m_autoRefinedPublished || !m_pendingRefinements) return;
        m_autoRefinedPublished = true;
        commitStructuralSnapshot(true);
    });
}

void Library::markCatalogInteracted() {
    m_userInteracted = true;
}

void Library::applyPendingRefinements() {
    if (!m_pendingRefinements) return;
    commitStructuralSnapshot(false);
}

void Library::setStatus(const QString &s, int kind) {
    m_status = s;
    m_statusKind = kind;
    emit statusChanged();
}

void Library::setAuth(int a) {
    if (m_auth == a) return;
    m_auth = a;
    if (m_auth == 1) openEvents();
    else {
        stopEvents();
        m_eventsRev = 0;
    }
    emit authenticatedChanged();
}

void Library::openEvents() {
    if (m_auth != 1) return;
    stopEvents();
    const int gen = ++m_eventsGen;
    QNetworkRequest req = m_api.request(S("/api/library/events"));
    req.setRawHeader("Accept", "text/event-stream");
    req.setRawHeader("Accept-Encoding", "identity");
    req.setAttribute(QNetworkRequest::Http2AllowedAttribute, false);
    req.setTransferTimeout(60000);
    QNetworkReply *reply = m_api.network()->get(req);
    m_eventsStream = reply;
    m_eventsBuf.clear();
    auto status = [reply] { return reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt(); };
    connect(reply, &QNetworkReply::readyRead, this, [this, reply, gen, status] {
        if (gen != m_eventsGen) return;
        if (status() < 200 || status() > 299) return;
        m_eventsFailures = 0;
        m_eventsBuf += reply->readAll();
        if (m_eventsBuf.size() > 64 * 1024) {
            reply->abort();
            return;
        }
        int nl;
        while ((nl = m_eventsBuf.indexOf('\n')) >= 0) {
            const QByteArray line = m_eventsBuf.left(nl).trimmed();
            m_eventsBuf.remove(0, nl + 1);
            if (!line.startsWith("data:")) continue;
            const QJsonDocument doc = QJsonDocument::fromJson(line.mid(5).trimmed());
            if (!doc.isObject()) continue;
            const QJsonObject obj = doc.object();
            const QString ev = obj.value(S("event")).toString();
            const qint64 rev = obj.value(S("rev")).toInteger();
            if (ev == QLatin1String("init")) {
                if (rev > 0) {
                    const bool missed = m_eventsRev > 0 && rev != m_eventsRev;
                    m_eventsRev = rev;
                    if (missed) refresh();
                }
            } else if (ev == QLatin1String("library_changed")) {
                if (rev <= 0 || rev > m_eventsRev) {
                    if (rev > 0) m_eventsRev = rev;
                    refresh();
                }
            }
        }
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply, gen, status] {
        reply->deleteLater();
        if (m_eventsStream == reply) m_eventsStream = nullptr;
        if (gen != m_eventsGen || m_auth != 1) return;
        const int code = status();
        // 401/403 — сессия не действует, 404 — старый сервер без потока обновлений медиатеки
        if (code == 401 || code == 403 || code == 404) return;
        scheduleEventsReconnect();
    });
}

void Library::stopEvents() {
    ++m_eventsGen;
    m_eventsReconnect.stop();
    m_eventsBuf.clear();
    if (m_eventsStream) {
        QNetworkReply *r = m_eventsStream;
        m_eventsStream = nullptr;
        r->disconnect(this);
        r->abort();
        r->deleteLater();
    }
}

void Library::scheduleEventsReconnect() {
    if (m_auth != 1 || m_eventsReconnect.isActive()) return;
    const int step = std::min(m_eventsFailures, 4);
    ++m_eventsFailures;
    m_eventsReconnect.start(2000 << step); // 2, 4, 8, 16, 32 с
}

const LibraryItem *Library::item(qint64 id) const {
    if (id <= 0 || m_items.isEmpty()) return nullptr;
    if (!m_sameEditionGroups) {
        m_sameEditionGroups.emplace();
        m_sameEditionGroups->versions = groupVersions(m_items, [this](const LibraryItem &i) { return posterPathOf(i); }, VersionGrouping::SameEdition).second;
        for (auto it = m_sameEditionGroups->versions.constBegin(); it != m_sameEditionGroups->versions.constEnd(); ++it) {
            for (const auto &ver : it.value())
                m_sameEditionGroups->roots.insert(ver.m.id, it.key());
        }
    }
    if (const auto root = m_sameEditionGroups->roots.constFind(id); root != m_sameEditionGroups->roots.cend()) {
        const auto versionsIt = m_sameEditionGroups->versions.constFind(*root);
        if (versionsIt != m_sameEditionGroups->versions.cend()) {
            for (const auto &ver : versionsIt.value())
                if (ver.m.id == id) return &ver;
        }
    }
    for (const auto &i : m_items)
        if (i.m.id == id) return &i;
    return nullptr;
}

static QString seasonKey(qint64 id, int number) {
    return S("vmagnet:m%1:s%2").arg(id).arg(number);
}

qint64 Library::seasonVersion(const SeasonOptions &season, qint64 fallback) const {
    auto &ui = m_sync.accountStore(S("player_ui"));
    for (const auto id : season.ids) {
        const auto saved = ui.get(seasonKey(id, season.number));
        if (saved && season.sources.contains(saved->toLongLong())) return saved->toLongLong();
    }
    return season.sources.contains(fallback) ? fallback : season.ids.value(0);
}

void Library::saveSeasonVersion(qint64 id, int number) {
    const auto seasons = seriesSeasons(versionsOf(id));
    for (const auto &s : seasons) {
        if (s.number != number || !s.sources.contains(id)) continue;
        auto &ui = m_sync.accountStore(S("player_ui"));
        const auto value = QString::number(id);
        bool changed = false;
        for (const auto source : s.ids) {
            const auto key = seasonKey(source, number);
            if (ui.get(key) == value) continue;
            ui.put(key, value);
            changed = true;
        }
        if (changed) bump();
        break;
    }
}

QList<LibraryItem> Library::versionsOf(qint64 magnetId) const {
    return versionsOf(magnetId, VersionGrouping::SameEdition);
}

const Library::VersionGroups &Library::ensureVersionGroups(VersionGrouping grouping) const {
    auto &groups = grouping == VersionGrouping::SameEdition ? m_sameEditionGroups : m_allMovieEditionGroups;
    if (!groups) {
        groups.emplace();
        groups->versions = groupVersions(m_items, [this](const LibraryItem &i) { return posterPathOf(i); }, grouping).second;
        for (auto it = groups->versions.constBegin(); it != groups->versions.constEnd(); ++it) {
            for (const auto &ver : it.value())
                groups->roots.insert(ver.m.id, it.key());
        }
    }
    return *groups;
}

QList<LibraryItem> Library::versionsOf(qint64 magnetId, VersionGrouping grouping) const {
    if (magnetId <= 0 || m_items.isEmpty()) return {};
    const auto &groups = ensureVersionGroups(grouping);
    if (const auto root = groups.roots.constFind(magnetId); root != groups.roots.cend()) {
        return groups.versions.value(*root);
    }
    if (const LibraryItem *single = item(magnetId)) return {*single};
    return {};
}

const core::FilmSourceIndex &Library::ensureFilmSourceIndex() const {
    if (!m_filmSourceIndex) {
        m_filmSourceIndex = std::make_unique<core::FilmSourceIndex>(
            m_items, [this](const LibraryItem &i) { return posterPathOf(i); });
    }
    return *m_filmSourceIndex;
}

std::optional<core::FilmSource> Library::filmSource(const QString &watchKey) const {
    const qsizetype bar = watchKey.indexOf(QLatin1Char('|'));
    if (bar <= 0 || bar + 1 >= watchKey.size()) return std::nullopt;
    const qint64 magId = watchKey.left(bar).toLongLong();
    const QString path = watchKey.mid(bar + 1);
    const LibraryItem *it = item(magId);
    if (!it) return std::nullopt;
    for (const MFile &f : it->m.files) {
        if (!f.isFolder && f.path == path) return core::FilmSource{*it, f};
    }
    return std::nullopt;
}

QList<core::FilmSource> Library::filmSourcesOf(const core::LibraryItem &targetItem, const core::MFile &targetFile,
                                               core::VersionGrouping grouping) const {
    if (m_items.isEmpty()) return {};
    return ensureFilmSourceIndex().find(targetItem, targetFile, grouping);
}

QList<core::FilmSource> Library::filmSourcesOf(const QString &watchKey, core::VersionGrouping grouping) const {
    const auto src = filmSource(watchKey);
    if (!src) return {};
    return filmSourcesOf(src->item, src->file, grouping);
}

std::optional<bool> Library::canMatchFilmProgress(const QString &keyA, const QString &keyB) const {
    const auto a = filmSource(keyA);
    const auto b = filmSource(keyB);
    if (!a || !b) return std::nullopt;
    const bool aCol = isCollection(a->item.playable, &a->item.m);
    const bool bCol = isCollection(b->item.playable, &b->item.m);
    const bool aMovie = a->item.playable.isMovie();
    const bool bMovie = b->item.playable.isMovie();
    if (!aCol && !bCol && !(aMovie && bMovie)) return std::nullopt;
    return ensureFilmSourceIndex().matches(a->item, a->file, b->item, b->file, core::VersionGrouping::SameEdition);
}

core::PartyVariant Library::variantFor(const core::LibraryItem &item, const core::MFile &file) const {
    const auto [w, h] = cachedMediaDimensions(item.m.id, file.path);
    QString suffix;
    if (isCollection(item.playable, &item.m)) {
        const QString colTitle = titleOf(item);
        const QString display = colTitle.trimmed().isEmpty() ? item.baseTitle : colTitle;
        suffix = tx(S("player.iz_sbornika"), {{"title", display}});
    }
    return core::buildPartyVariant(item, file, serverProfile(item.m.id), w, h, suffix);
}

std::optional<core::PartyVariant> Library::serverProfile(qint64 magnetId) const {
    const auto it = m_serverProfiles.constFind(magnetId);
    if (it != m_serverProfiles.cend()) return *it;
    return std::nullopt;
}

void Library::publish(const QList<Magnet> &list) {
    QList<Magnet> library;
    QList<Magnet> voiceOvers;
    for (const Magnet &m : list) (isVoiceOverOnly(m) ? voiceOvers : library) << m;
    publishPrepared(prepareItems(library), std::move(voiceOvers));
}

void Library::publishPrepared(QList<LibraryItem> updated, QList<Magnet> voiceOvers) {
    m_voiceOvers = std::move(voiceOvers);
    QHash<qint64, const LibraryItem *> previous;
    for (const auto &item : std::as_const(m_items)) previous.insert(item.m.id, &item);
    for (const auto &item : std::as_const(updated)) {
        const auto *old = previous.value(item.m.id);
        if (old && (old->m.tid != item.m.tid || old->posterQueries != item.posterQueries))
            invalidatePosters(item.m.id, old->posterQueries + item.posterQueries);
    }
    m_items = std::move(updated);
    m_hasLibrary = true;
    seedFromMeta(m_items);
    commitStructuralSnapshot(false);
}

void Library::seedFromMeta(const QList<LibraryItem> &items) {
    ++m_quiet;
    for (const auto &item : items) {
        if (!item.m.ready() || item.posterQueries.isEmpty()) continue;
        const auto &meta = item.m.meta;
        const QString title = !meta.titleRu.isEmpty() ? meta.titleRu
                              : meta.authoritative() ? meta.title : QString();
        if (meta.poster.isEmpty() && !meta.animation.has_value() && title.isEmpty()) continue;
        const QString key = posterCacheKey(item.posterQueries.first(), item.m.id);
        if (meta.poster.startsWith(QLatin1String("/api/poster/img/")) && !m_posters.contains(key)) {
            const bool isColl = meta.kind == QLatin1String("collection") || isCollection(item.playable, &item.m);
            Poster p{meta.poster, meta.year ? std::optional<QString>(QString::number(*meta.year)) : std::nullopt, 0, isColl};
            m_posters.insert(key, p);
            m_posterIndex.put(key, QString::number(now()) + QLatin1Char('|') + p.path
                                  + QLatin1Char('|') + p.year.value_or(QString()));
        }
        if (meta.animation.has_value() && !m_genres.contains(key)) {
            const bool anim = *meta.animation;
            const QString code = anim ? (meta.lang.isEmpty() ? S("1|") : S("1|") + meta.lang) : S("0");
            const auto genre = posterGenre(code);
            m_genres.insert(key, genre);
            m_animIndex.put(key, QString::number(now()) + QLatin1Char('|') + code);
        }
        if (!title.isEmpty() && !m_ruTitles.contains(key)) {
            m_ruTitles.insert(key, title);
            m_titleIndex.put(key, QString::number(now()) + QLatin1Char('|') + title);
        }
    }
    --m_quiet;
}

// ---- запуск ----
void Library::start() {
    restoreSnapshot();
    refresh();
}

void Library::restoreSnapshot() {
    // Профиль из прошлого запуска — сразу на экран, не дожидаясь ответа /api/session.
    if (const auto raw = m_profileStore.get(S("user"))) {
        const QJsonObject o = QJsonDocument::fromJson(raw->toUtf8()).object();
        if (const auto u = UserProfile::parse(&o); u && !u->id.isEmpty()) {
            applyProfile(u);
            if (!u->isShared()) m_sync.setUserId(u->id);
        }
    }
    if (m_hasLibrary || m_restoringSnapshot) return;
    const QString snapshotPath = AppDir::file(S("library.json"));
    if (!QFileInfo::exists(snapshotPath)) return;
    m_restoringSnapshot = true;
    const quint64 gen = m_loadGeneration;
    QPointer<Library> self(this);
    QThreadPool::globalInstance()->start([self, snapshotPath, gen] {
        QFile f(snapshotPath);
        const auto doc = f.open(QIODevice::ReadOnly) ? QJsonDocument::fromJson(f.readAll()) : QJsonDocument();
        f.close();
        const bool valid = doc.object().value(S("magnets")).isArray();
        const QList<Magnet> list = valid ? parseLibrary(doc.object()) : QList<Magnet>();
        QList<Magnet> library;
        QList<Magnet> voiceOvers;
        for (const Magnet &m : list) (isVoiceOverOnly(m) ? voiceOvers : library) << m;
        QList<LibraryItem> prepared = prepareItems(library);
        if (!self) return;
        QMetaObject::invokeMethod(self, [self, gen, valid, prepared = std::move(prepared),
                                         voiceOvers = std::move(voiceOvers)]() mutable {
            if (!self || gen != self->m_loadGeneration) return;
            self->m_restoringSnapshot = false;
            if (self->m_auth != 0 && valid && !self->m_hasLibrary) {
                self->publishPrepared(std::move(prepared), std::move(voiceOvers));
                self->classifyAnimation(true);
                if (!self->m_waitingForSnapshot)
                    self->setStatus(tx(S("library.pokazana_sohranennaya_kopiya_o")), 0);
            }
            if (!std::exchange(self->m_waitingForSnapshot, false)) return;
            if (self->m_auth == 0) self->finishRefresh();
            else if (self->m_hasLibrary) self->finishNotModified();
            else self->loadLibrary(); // 304, но снимок прочитать не удалось — повторяем без ETag.
        }, Qt::QueuedConnection);
    });
}

void Library::applyProfile(const std::optional<UserProfile> &u) {
    if (!u) {
        m_profileName = tx(S("profile.user"));
        m_profileNote = tx(S("profile.unavailable"));
        m_avatar.clear();
    } else if (u->isShared()) {
        m_profileName = tx(S("sidebar.profil_imya"));
        m_profileNote = tx(S("sidebar.profil_vhod_po_parolyu"));
        m_avatar.clear();
    } else {
        m_profileName = u->name.trimmed().isEmpty() ? tx(S("profile.user")) : u->name;
        m_profileNote = u->isAdmin() ? tx(S("profile.admin")) : tx(S("profile.member"));
        const QString av = u->avatarUrl.value_or(QString());
        // Относительный путь /api/avatar/... идёт через ImageProvider: кэшируется на диске и грузится мгновенно
        m_avatar = av.startsWith(QLatin1Char('/')) ? S("image://suslik") + av : av;
    }
    if (u && !u->id.isEmpty()) {
        QJsonObject o{{S("id"), u->id}, {S("name"), u->name}, {S("role"), u->role},
                      {S("ratings_private"), u->ratingsPrivate}};
        if (u->avatarUrl && !u->avatarUrl->isEmpty()) o.insert(S("avatar"), *u->avatarUrl);
        m_profileStore.put(S("user"), QString::fromUtf8(QJsonDocument(o).toJson(QJsonDocument::Compact)));
    }
    emit profileChanged();
}

void Library::updateRatingsPrivate(const QString &userId, bool value) {
    auto profile = QJsonDocument::fromJson(m_profileStore.get(S("user")).value_or(QString()).toUtf8()).object();
    if (profile.value(S("id")).toString() != userId) return;
    profile.insert(S("ratings_private"), value);
    m_profileStore.put(S("user"), QString::fromUtf8(QJsonDocument(profile).toJson(QJsonDocument::Compact)));
    ++m_privacyGeneration;
}

// Профиль ставится ДО authenticated: смена флага закрывает экран входа.
void Library::checkSession(std::function<void(std::optional<bool>)> done) {
    const int initialAuth = m_auth;
    const quint64 generation = ++m_sessionGeneration;
    getWithRetry(m_api, S(SessionInfo::PATH), std::nullopt, [this, done, initialAuth, generation, privacyGeneration = m_privacyGeneration](const ApiResult &r) {
        if (m_auth != initialAuth || generation != m_sessionGeneration) { done(false); return; }
        if (!r.ok() || !r.json.value(S("authenticated")).isBool()) {
            // Если профиль уже подняли из кэша — не стираем его при временном сетевом сбое
            if (m_profileStore.get(S("user")) == std::nullopt) applyProfile(std::nullopt);
            setStatus(r.ok() ? tx(S("api.oshibka_servera")) : ApiClient::describe(r.error), 2);
            done(std::nullopt);
            return;
        }
        SessionInfo s = SessionInfo::parse(r.json);
        if (s.user && privacyGeneration != m_privacyGeneration) {
            const auto cached = QJsonDocument::fromJson(m_profileStore.get(S("user")).value_or(QString()).toUtf8()).object();
            if (cached.value(S("id")).toString() == s.user->id)
                s.user->ratingsPrivate = cached.value(S("ratings_private")).toBool();
        }
        // приложение Discord нашего сервера (активность «Смотрит»): запоминаем между запусками
        if (s.discordClientId) Store::of(QStringLiteral("settings")).put(QStringLiteral("discord_client_id"), s.discordClientId->trimmed());
        applyProfile(s.authenticated ? s.user : std::nullopt);
        m_sync.setUserId(s.authenticated && s.user ? std::optional<QString>(s.user->id) : std::nullopt);
        emit sessionChanged(s);
        setAuth(s.authenticated ? 1 : 0);
        done(s.authenticated);
    });
}

void Library::login(const QString &password) {
    m_api.post(S("/api/login"), QJsonObject{{S("password"), password}}, [this](const ApiResult &r) {
        if (!r.ok()) { emit loginFinished(ApiClient::describe(r.error)); return; }
        checkSession([this](std::optional<bool> ok) {
            if (!ok) setAuth(1);
            if (m_auth == 1) refresh();
            emit loginFinished(QString());
        });
    });
}

void Library::startDeviceAuth() {
    m_api.post(S(DeviceAuth::START), DeviceAuth::startBody(S("Suslik Media Windows"), m_api.site()), [this](const ApiResult &r) {
        if (!r.ok()) { emit loginFinished(ApiClient::describe(r.error)); return; }
        // Ссылку сервер собирает из site_url; наша — запасная для старого сервера.
        m_pairing = DeviceAuth::parsePairing(r.json, m_api.site());
        if (!m_pairing) { emit loginFinished(tx(S("api.oshibka_servera"))); return; }
        emit pairingChanged();
        openPairingPage();
        m_pollTimer.start();
    });
}

void Library::openPairingPage() {
    if (m_pairing && !QDesktopServices::openUrl(QUrl(m_pairing->url)))
        emit loginFinished(tx(S("mine_tabs.browser_error")));
}

void Library::pollDeviceAuth() {
    if (!m_pairing) { m_pollTimer.stop(); return; }
    m_api.post(S(DeviceAuth::POLL), DeviceAuth::pollBody(*m_pairing), [this](const ApiResult &r) {
        if (!m_pairing) return;
        DevicePoll p;
        if (r.ok()) p = DeviceAuth::parsePoll(r.json);
        else if (r.error.kind == ApiError::Kind::Http) p = DeviceAuth::pollFailed(r.error.code); // 410: код истёк (10 мин)
        if (p.status == DevicePoll::Status::Authorized) {
            if (p.token) m_api.setDeviceToken(p.token); // токен устройства живёт дольше cookie-сессии
            applyProfile(p.user);
            m_sync.setUserId(p.user ? std::optional<QString>(p.user->id) : std::nullopt);
            m_pairing.reset();
            m_pollTimer.stop();
            emit pairingChanged();
            setAuth(1);
            checkSession([](std::optional<bool>) {});
            refresh();
        } else if (p.status == DevicePoll::Status::Expired) {
            m_pairing.reset();
            m_pollTimer.stop();
            emit pairingChanged();
            emit loginFinished(tx(S("login.vremya_ozhidaniya_isteklo")));
        }
    });
}

void Library::cancelDeviceAuth() {
    m_pairing.reset();
    m_pollTimer.stop();
    emit pairingChanged();
}

void Library::logout() {
    ++m_sessionGeneration;
    ++m_loadGeneration;
    emit sessionChanged(SessionInfo{});
    m_api.post(S("/api/logout"), {}, [](const ApiResult &) {});
    m_api.setDeviceToken(std::nullopt);
    m_items.clear();
    m_hasLibrary = false;
    m_sameEditionGroups.reset();
    m_allMovieEditionGroups.reset();
    m_filmSourceIndex.reset();
    m_voiceOvers.clear();
    m_collectionFallbacks.clear();
    m_heroFallbackWaiters.clear();
    m_catalogSnapshot = {};
    m_posters.clear();
    m_provisionalPosters.clear();
    m_ruTitles.clear();
    m_genres.clear();
    m_posterAsked.clear();
    m_posterInflight.clear();
    m_posterAttempts.clear();
    m_posterRetryAfter.clear();
    m_classifyTodo.clear();
    m_classifyTimer.stop();
    m_classifyScheduled = false;
    m_classifyRunning = false;
    m_classifyInflightIds.clear();
    m_classifyBudgetUsed = 0;
    m_autoRefinedPublished = false;
    m_userInteracted = false;
    m_pendingRefinements = false;
    m_autoRefineQueued = false;
    m_profileStore.put(S("user"), std::nullopt);
    applyProfile(std::nullopt);
    m_sync.setUserId(std::nullopt);
    cancelDeviceAuth();
    QFile::remove(AppDir::file(S("library.json")));
    m_libraryEtag.put(S("etag"), std::nullopt);
    m_restoringSnapshot = false;
    m_waitingForSnapshot = false;
    m_loading = false;
    m_refreshQueued = false;
    m_refreshWaiters.clear();
    m_queuedRefreshWaiters.clear();
    setAuth(0);
    emit statusChanged();
    bump();
}

void Library::refreshThen(std::function<void()> done) {
    if (m_loading) {
        m_queuedRefreshWaiters.push_back(std::move(done));
        m_refreshQueued = true;
        return;
    }
    m_refreshWaiters.push_back(std::move(done));
    refresh();
}

void Library::refresh() {
    if (m_loading) {
        m_refreshQueued = true;
        return;
    }
    applyPendingRefinements();
    if (m_auth == -1) {
        const bool hasSnapshot = m_hasLibrary || m_restoringSnapshot;
        const bool hasCreds = (m_api.deviceToken().has_value() && !m_api.deviceToken()->isEmpty()) || !m_api.cookieHeader().isEmpty();
        const bool startLibraryNow = hasSnapshot || hasCreds;
        if (!hasSnapshot) {
            m_loading = true;
            m_profileNote = tx(S("profile.checking"));
            emit profileChanged();
            setStatus(m_profileNote, 0);
        }
        // Если есть сохранённый снимок или токен/cookie — не ждём /api/session последовательно: проверяем сессию
        // и обновляем медиатеку параллельно (при истёкшей сессии /api/library вернёт 401 и откроет экран входа).
        if (startLibraryNow) loadLibrary();
        checkSession([this, startLibraryNow, gen = m_loadGeneration](std::optional<bool> ok) {
            if (gen != m_loadGeneration || startLibraryNow) return;
            if (ok.value_or(false) || (!ok && m_hasLibrary)) loadLibrary();
            else finishRefresh();
        });
        return;
    }
    loadLibrary();
}

void Library::finishRefresh() {
    m_loading = false;
    auto waiters = std::move(m_refreshWaiters);
    m_refreshWaiters.clear();
    const bool queued = std::exchange(m_refreshQueued, false) && m_auth != 0;
    if (queued) m_refreshWaiters.swap(m_queuedRefreshWaiters);
    m_queuedRefreshWaiters.clear();
    const quint64 gen = m_loadGeneration;
    emit statusChanged();
    for (auto &f : waiters) f();
    if (queued && gen == m_loadGeneration && !m_loading && m_auth != 0) loadLibrary();
}

void Library::finishNotModified() {
    setStatus(tx(S("library.zagruzheno_size_torrent_ov"), {{"size", QString::number(m_items.size())}}), 1);
    scheduleClassifyAnimation();
    m_tagsRound = 0;
    refreshTags(0);
    finishRefresh();
}

void Library::loadLibrary() {
    m_loading = true;
    setStatus(tx(S("library.zagruzka_torrentov_i_faylov")), 0);
    // Не изменилось с прошлой загрузки (тот же ETag): крошечный 304 вместо всего списка.
    const auto known = m_hasLibrary || m_restoringSnapshot ? m_libraryEtag.get(S("etag")) : std::nullopt;
    getWithRetry(m_api, S("/api/library"), known, [this, gen = m_loadGeneration, known](const ApiResult &r) {
        if (gen != m_loadGeneration) return;
        if (m_auth == 0) {
            finishRefresh();
            return;
        }
        if (!r.ok()) {
            if (r.error.kind == ApiError::Kind::Http && r.error.code == 401) setAuth(0);
            setStatus(ApiClient::describe(r.error), 2);
            finishRefresh();
            return;
        }
        if (r.code == 304) {
            if (m_hasLibrary) finishNotModified();
            else if (m_restoringSnapshot) m_waitingForSnapshot = true;
            else if (known) loadLibrary();
            else {
                setStatus(tx(S("api.oshibka_servera")), 2);
                finishRefresh();
            }
            return;
        }
        const QJsonObject json = r.json;
        const bool stale = json.value(S("stale")).toBool();
        const std::optional<QString> etag = r.etag;
        const qint64 readyAt = aiTitleReadyAt(json);
        const QString snapshotPath = AppDir::file(S("library.json"));
        m_libraryEtag.put(S("etag"), std::nullopt);
        QPointer<Library> self(this);
        QThreadPool::globalInstance()->start([self, gen, json, stale, etag, readyAt, snapshotPath] {
            const QList<Magnet> list = parseLibrary(json);
            const int total = int(list.size());
            QList<Magnet> library;
            QList<Magnet> voiceOvers;
            for (const Magnet &m : list) (isVoiceOverOnly(m) ? voiceOvers : library) << m;
            QList<LibraryItem> prepared = prepareItems(library);
            auto snapshot = std::make_shared<QSaveFile>(snapshotPath);
            if (snapshot->open(QIODevice::WriteOnly)) {
                const auto bytes = QJsonDocument(json).toJson(QJsonDocument::Compact);
                if (snapshot->write(bytes) != bytes.size()) snapshot->cancelWriting();
            }
            if (!self) return;
            QMetaObject::invokeMethod(self, [self, gen, stale, etag, readyAt, total, snapshot,
                                             prepared = std::move(prepared),
                                             voiceOvers = std::move(voiceOvers)]() mutable {
                if (!self || gen != self->m_loadGeneration) return;
                if (self->m_auth == 0) {
                    self->finishRefresh();
                    return;
                }
                self->m_aiReadyAt = readyAt;
                self->publishPrepared(std::move(prepared), std::move(voiceOvers));
                AudioDesk::cleanupPending(*self); // озвучки, не привязанные в прошлый раз
                self->cleanUp(); // что оставили фильмы, ушедшие из медиатеки (постеры, прогресс, запас…)
                // Запись временного файла была в фоне, замена снимка — только для текущей сессии.
                if (snapshot->isOpen() && snapshot->commit() && !stale)
                    self->m_libraryEtag.put(S("etag"), etag);
                self->setStatus(stale ? tx(S("library.alldebrid_ne_otvetil_pokazana"), {{"size", QString::number(total)}})
                                      : tx(S("library.zagruzheno_size_torrent_ov"), {{"size", QString::number(total)}}),
                                stale ? 0 : 1);
                // В фоне: категории (жанр TMDB), отметки DV/HDR/DTS.
                self->scheduleClassifyAnimation();
                self->m_tagsRound = 0;
                self->refreshTags(0);
                self->finishRefresh();
            }, Qt::QueuedConnection);
        });
    });
}

// ---- чистка после фильмов, ушедших из медиатеки ----
void Library::cleanUp() {
    const LibraryKeep keep(m_items);
    if (!keep.usable()) return;
    auto prune = [](Store &store, const std::function<bool(const QString &)> &keepIt) {
        for (const QString &k : store.keys())
            if (!keepIt(k)) store.put(k, std::nullopt);
    };
    QSet<QString> keptPaths;
    QStringList gonePaths;
    for (const QString &k : m_posterIndex.keys()) {
        const QString p = cachedPoster(m_posterIndex.get(k).value_or(QString())).path;
        if (p.isEmpty()) continue;
        if (keep.keepsPoster(k)) keptPaths.insert(p);
        else gonePaths << p;
    }
    auto keepsPoster = [&](const QString &k) { return keep.keepsPoster(k); };
    auto keepsKey = [&](const QString &k) { return keep.keepsKey(k); };
    prune(m_posterIndex, keepsPoster);
    prune(m_titleIndex, keepsPoster);
    for (const QString &p : gonePaths)
        if (!keptPaths.contains(p)) QFile::remove(posterFile(p));
    prune(m_mediaIndex, keepsKey);
    prune(m_sync.accountStore(S("watch")), keepsKey);
    prune(m_sync.accountStore(S("last_episode")), keepsKey);
    prune(m_sync.accountStore(S("continue_hidden")), keepsKey);
    prunePosterFiles();
}

void Library::prunePosterFiles() {
    const QString dir = AppDir::file(S("posters"));
    struct F { QString path; qint64 size; qint64 at; };
    std::vector<F> files;
    const qint64 old = now() - POSTER_UNUSED_DAYS * DAY;
    QDirIterator it(dir, QDir::Files);
    while (it.hasNext()) {
        it.next();
        const QFileInfo fi = it.fileInfo();
        const qint64 at = fi.lastModified().toMSecsSinceEpoch();
        if (at < old) { QFile::remove(fi.filePath()); continue; }
        files.push_back({fi.filePath(), fi.size(), at});
    }
    qint64 total = 0;
    for (const auto &f : files) total += f.size;
    std::sort(files.begin(), files.end(), [](const F &a, const F &b) { return a.at < b.at; });
    for (const auto &f : files) {
        if (total <= POSTER_CAP) break;
        total -= f.size;
        QFile::remove(f.path);
    }
}

QString Library::posterFile(const QString &path) {
    const QString name = QString::fromLatin1(QCryptographicHash::hash(path.toUtf8(), QCryptographicHash::Sha1).toHex());
    QDir().mkpath(AppDir::file(S("posters")));
    return QDir(AppDir::file(S("posters"))).filePath(name + S(".img"));
}

// ---- избранное, «Мои фильмы», удаление ----
void Library::updateMagnet(qint64 id, const std::function<void(Magnet &)> &f) {
    for (auto &i : m_items)
        if (i.m.id == id) f(i.m);
    bump();
}

void Library::setFavorite(qint64 id, bool on) {
    const LibraryItem *it = item(id);
    if (!it) return;
    const bool before = it->m.favorite;
    updateMagnet(id, [on](Magnet &m) { m.favorite = on; });
    m_api.post(S("/api/favorites"), QJsonObject{{S("id"), id}, {S("favorite"), on}}, [this, id, before](const ApiResult &r) {
        if (r.ok()) return;
        updateMagnet(id, [before](Magnet &m) { m.favorite = before; });
        emit actionFailed(ApiClient::describe(r.error));
    });
}

void Library::setMine(qint64 id, bool on) {
    const LibraryItem *it = item(id);
    if (!it) return;
    const bool before = it->m.mine;
    QJsonObject body = Shelf::body(id, on);
    QJsonArray versions;
    for (const auto &version : versionsOf(id, VersionGrouping::AllMovieEditions))
        if (version.m.id != id) versions.append(QString::number(version.m.id));
    if (!versions.isEmpty()) body.insert(S("ids"), versions);
    updateMagnet(id, [on](Magnet &m) { m.mine = on; });
    m_api.post(S(Shelf::PATH), body, [this, id, before, on](const ApiResult &r) {
        if (r.ok()) {
            QSet<qint64> ids;
            for (const auto &value : r.json.value(S("ids")).toArray())
                ids.insert(value.toString().toLongLong());
            if (!ids.isEmpty()) {
                for (auto &item : m_items)
                    if (ids.contains(item.m.id)) item.m.mine = on;
                bump();
            }
            return;
        }
        updateMagnet(id, [before](Magnet &m) { m.mine = before; });
        emit actionFailed(ApiClient::describe(r.error));
    });
}

void Library::remove(qint64 id) {
    const LibraryItem *it = item(id);
    if (!it) return;
    const QString path = S("/api/magnets/%1/%2").arg(id).arg(it->m.downloading() ? S("cancel") : S("delete"));
    m_api.post(path, {}, [this, id](const ApiResult &r) {
        if (!r.ok()) { emit actionFailed(ApiClient::describe(r.error)); return; }
        noteMagnetRemoved(id);
    });
}

void Library::noteMagnetRemoved(qint64 id) {
    if (id <= 0) return;
    const auto oldSize = m_items.size();
    m_items.erase(std::remove_if(m_items.begin(), m_items.end(), [id](const LibraryItem &i) { return i.m.id == id; }), m_items.end());
    const bool removed = m_items.size() != oldSize;
    if (removed) {
        m_sameEditionGroups.reset();
        m_allMovieEditionGroups.reset();
    }
    emit magnetRemoved(id);
    if (removed) bump();
}

// ---- ИИ ----
void Library::setAi(const QHash<qint64, std::optional<AiTitle>> &answers, const QHash<qint64, QString> &tids) {
    if (answers.isEmpty()) return;
    for (auto &i : m_items) {
        const auto a = answers.constFind(i.m.id);
        if (a == answers.cend()) continue;
        const QString oldTid = i.m.tid;
        const QStringList oldQueries = i.posterQueries;
        i = i.withAiTitle(*a);
        const auto tid = tids.constFind(i.m.id);
        if (tid != tids.cend()) i.m.tid = *tid;
        if (tid != tids.cend() || i.m.tid != oldTid || i.posterQueries != oldQueries) {
            invalidatePosters(i.m.id, oldQueries + i.posterQueries);
            if (isTmdbTid(oldTid)) {
                const QString heroPrefix = S("id:") + oldTid + S("|");
                for (auto it = m_heroes.begin(); it != m_heroes.end(); ) {
                    if (it.key().startsWith(heroPrefix)) {
                        m_heroIndex.put(it.key(), std::nullopt);
                        it = m_heroes.erase(it);
                    } else {
                        ++it;
                    }
                }
                for (auto it = m_heroAsked.begin(); it != m_heroAsked.end(); ) {
                    if (it->startsWith(heroPrefix)) it = m_heroAsked.erase(it);
                    else ++it;
                }
            }
        }
    }
    bump();
}

void Library::askAi(const QList<qint64> &ids) {
    if (ids.isEmpty() || m_aiBusy) return;
    m_aiBusy = true;
    emit aiChanged();
    setStatus(tx(S("library.ai_sprashivaem")), 0);
    QJsonArray list;
    for (int i = 0; i < std::min<int>(AI_IDS_PER_CALL, ids.size()); ++i) list.append(ids[i]);
    m_api.post(S("/api/library/ai-title"), QJsonObject{{S("ids"), list}}, [this](const ApiResult &r) {
        m_aiBusy = false;
        emit aiChanged();
        if (!r.ok()) {
            QString msg = ApiClient::describe(r.error);
            const qint64 sec = r.error.body.value(S("retryAfterSec")).toInteger();
            if (r.error.code == 429 && sec > 0 && r.error.body.value(S("reason")).toString() == QLatin1String("cooldown")) {
                m_aiReadyAt = now() + sec * 1000;
                msg = tx(S("library.ai_podozhdite"), {{"min", QString::number((sec + 59) / 60)}});
            }
            setStatus(msg, 2);
            emit aiPanelRequested({}, msg);
            return;
        }
        m_aiReadyAt = r.json.value(S("aiTitleReadyAt")).toInteger(); // у админа кулдауна нет: 0
        QHash<qint64, std::optional<AiTitle>> answers;
        QVariantList got;
        for (const auto &v : r.json.value(S("results")).toArray()) {
            const QJsonObject o = v.toObject();
            const qint64 id = o.value(S("id")).toInteger();
            const QJsonObject ai = o.value(S("aiTitle")).toObject();
            answers.insert(id, parseAiTitle(o.value(S("aiTitle")).isObject() ? &ai : nullptr));
            got << id;
        }
        setAi(answers);
        int found = 0;
        for (const auto &i : m_items)
            if (answers.contains(i.m.id) && i.m.aiTitle
                && (i.m.aiTitle->status == QLatin1String("suggested") || i.m.aiTitle->filmsPending)) ++found;
        setStatus(found > 0 ? tx(S("library.ai_gotovo")) : tx(S("library.ai_ne_smog")), 1);
        emit aiPanelRequested(got, found == 0 ? tx(S("library.ai_ne_smog")) : QString());
    });
}

void Library::saveAi(const QHash<qint64, bool> &decisions) {
    QJsonArray todo;
    for (auto it = decisions.cbegin(); it != decisions.cend(); ++it) {
        const LibraryItem *i = item(it.key());
        if (!i || !i->m.aiTitle) continue;
        if (!i->m.aiTitle->filmsPending
            && i->m.aiTitle->status == (it.value() ? QLatin1String("accepted") : QLatin1String("rejected"))) continue;
        todo.append(QJsonObject{{S("id"), it.key()}, {S("accept"), it.value()}});
    }
    for (int from = 0; from < todo.size(); from += AI_IDS_PER_CALL) {
        QJsonArray chunk;
        for (int i = from; i < std::min<int>(from + AI_IDS_PER_CALL, todo.size()); ++i) chunk.append(todo[i]);
        m_api.post(S("/api/library/ai-title/decision"), QJsonObject{{S("decisions"), chunk}}, [this](const ApiResult &r) {
            if (!r.ok()) { setStatus(ApiClient::describe(r.error), 2); return; }
            QHash<qint64, std::optional<AiTitle>> done;
            QHash<qint64, QString> tids;
            bool collectionChanged = false;
            for (const auto &v : r.json.value(S("results")).toArray()) {
                const QJsonObject o = v.toObject();
                const qint64 id = o.value(S("id")).toInteger();
                const QJsonObject ai = o.value(S("aiTitle")).toObject();
                const auto result = parseAiTitle(o.value(S("aiTitle")).isObject() ? &ai : nullptr);
                collectionChanged |= result && result->kind == QLatin1String("collection");
                done.insert(id, result);
                const QString tid = o.value(S("tid")).toString();
                if (!tid.isEmpty()) tids.insert(id, tid);
            }
            setAi(done, tids);
            if (collectionChanged) refresh();
        });
    }
}

namespace {
QString aiLabel(const AiTitle &ai) {
    const QString kind = ai.kind == QLatin1String("movie") ? tx(S("library.ai_tip_film"))
                         : ai.kind == QLatin1String("series") ? tx(S("library.ai_tip_serial"))
                         : ai.kind == QLatin1String("collection") ? tx(S("library.ai_tip_sbornik")) : QString();
    // оригинал и год — по ним ищется постер: «Дюна» (Dune, 2021) · фильм
    QStringList orig;
    if (ai.original && *ai.original != ai.base) orig << *ai.original;
    if (ai.year) orig << QString::number(*ai.year);
    const QString title = S("«") + ai.base + S("»") + (orig.isEmpty() ? QString() : S(" (") + orig.join(S(", ")) + S(")")) +
                          (kind.isEmpty() ? QString() : S(" · ") + kind);
    if (!ai.filmLabels.isEmpty()) return title + QLatin1Char('\n') + ai.filmLabels.join(QLatin1Char('\n'));
    return ai.season ? tx(S("library.ai_sezon"), {{"title", title}, {"season", QString::number(*ai.season)}}) : title;
}
} // namespace

QVariantList Library::aiRows(const QVariantList &ids) const {
    QVariantList out;
    for (const auto &v : ids) {
        const LibraryItem *i = item(v.toLongLong());
        if (!i || !i->m.aiTitle) continue;
        const AiTitle &ai = *i->m.aiTitle;
        out << QVariantMap{{S("id"), i->m.id},
                           {S("label"), ai.status == QLatin1String("none") ? tx(S("library.ai_ne_smog")) : aiLabel(ai)},
                           {S("name"), i->m.name},
                           {S("canTick"), i->m.canAiTitle && ai.status != QLatin1String("none")},
                           // предложенное и принятое отмечены сразу: «Сохранить» принимает найденное ИИ
                           {S("ticked"), ai.status != QLatin1String("rejected")}};
    }
    return out;
}

void Library::saveAiDecisions(const QVariantMap &decisions) {
    QHash<qint64, bool> d;
    for (auto it = decisions.cbegin(); it != decisions.cend(); ++it) d.insert(it.key().toLongLong(), it.value().toBool());
    saveAi(d);
}

// ---- категории и подписи ----
bool Library::isAnime(const LibraryItem &item) const {
    const auto genre = itemGenre(item, m_catalogSnapshot.genres, item.m.id);
    if (genre == PosterGenre::Anime) return true;
    if (genre == PosterGenre::Cartoon) return false;
    const QString text = (item.m.name + QLatin1Char(' ') + item.baseTitle).toLower();
    for (const char *k : {"anime", "аниме", "[horriblesubs]", "[erai-raws]", "[subsplease]", "[judas]", "[anilibria]", "anilibria"})
        if (text.contains(S(k))) return true;
    return false;
}

bool Library::isCartoon(const LibraryItem &item) const {
    if (cartoonRe().match(item.m.name).hasMatch() || cartoonRe().match(item.baseTitle).hasMatch()) return true;
    return itemGenre(item, m_catalogSnapshot.genres, item.m.id) != PosterGenre::Other;
}

Category Library::category(const LibraryItem &item) const {
    if (isAnime(item)) return Category::Anime;
    if (isCartoon(item)) return Category::Cartoons;
    if (isCollection(item.playable, &item.m)) return Category::Movies;
    switch (item.playable.kind) {
    case Playable::Kind::Series: return Category::Series;
    case Playable::Kind::Movie: return Category::Movies;
    default: return Category::Other;
    }
}

QString Library::typeLabel(const LibraryItem &item) const {
    const auto films = collectionFilms(item);
    if (!films.isEmpty()) return tx(collectionKindTrKey(collectionKind(int(films.size()), item.m.name)));
    switch (category(item)) {
    case Category::Anime: return tx(S("library.anime"));
    case Category::Cartoons: return tx(S("library.multfilm"));
    case Category::Series: return tx(S("library.serial"));
    case Category::Movies: return tx(S("library.film"));
    case Category::Other: return tx(S("library.drugoe"));
    default: return tx(S("library.video"));
    }
}

QString Library::titleOf(const LibraryItem &item, const QString &originalTitle) const {
    return tileTitle(item, [this, &item](const QString &q) -> std::optional<QString> {
        const auto it = m_catalogSnapshot.ruTitles.constFind(posterCacheKey(q, item.m.id));
        return it == m_catalogSnapshot.ruTitles.cend() ? std::nullopt : std::optional<QString>(*it);
    }, originalTitle);
}

QString Library::playbackTitleOf(const LibraryItem &item) {
    if ((item.m.meta.authoritative() && !item.m.meta.title.isEmpty()) || item.m.acceptedAi() || isCollection(item.playable, &item.m)) return titleOf(item);
    const auto hero = heroFor(item);
    if (hero && !hero->russianTitle.isEmpty()) return hero->russianTitle;
    if (isTmdbTid(item.m.tid))
        return hero && !hero->originalTitle.isEmpty() ? hero->originalTitle : item.baseTitle;
    return titleOf(item, hero ? hero->originalTitle : QString());
}

QStringList Library::tagsOf(const LibraryItem &item) const {
    const auto it = m_serverTags.constFind(item.m.id);
    return it != m_serverTags.cend() ? *it : nameTags(item);
}

QVariantMap Library::categoryCounts(bool mine) const {
    // Считаются плитки, а не раздачи: версии одного фильма — одна плитка (так же группирует LibraryPage).
    // Переиспользуем общий кэш групп AllMovieEditions и считаем категории за один проход.
    const auto &groups = ensureVersionGroups(VersionGrouping::AllMovieEditions);
    QSet<qint64> seen[6];
    int counts[6] = {};
    for (const auto &i : m_items) {
        if (!i.m.ready() || (mine && !i.m.mine)) continue;
        const int cat = int(category(i));
        const qint64 root = groups.roots.value(i.m.id, i.m.id);
        if (seen[cat].contains(root)) continue;
        seen[cat].insert(root);
        ++counts[cat];
    }
    QVariantMap out;
    for (int k = 1; k < 6; ++k) out.insert(QString::number(k), counts[k]);
    return out;
}

// ---- постеры, названия, жанры ----
void Library::invalidatePosters(qint64 magnetId, QStringList queries) {
    ++m_posterRevision[magnetId];
    m_classifyTodo.removeIf([magnetId](const auto &request) { return request.first == magnetId; });
    if (const auto fb = m_collectionFallbacks.take(magnetId); !fb.activeHeroKey.isEmpty()) {
        auto it = m_heroFallbackWaiters.find(fb.activeHeroKey);
        if (it != m_heroFallbackWaiters.end()) {
            it->removeAll(magnetId);
            if (it->isEmpty()) m_heroFallbackWaiters.erase(it);
        }
    }
    queries.removeDuplicates();
    for (const auto &query : queries) {
        const auto key = posterCacheKey(query, magnetId);
        const auto reqM = S("m|") + key;
        const auto reqC = S("c|") + key;
        m_posters.remove(key);
        m_provisionalPosters.remove(key);
        m_posterAsked.remove(reqM);
        m_posterAsked.remove(reqC);
        if (const quint64 oldM = m_posterInflight.take(reqM)) m_classifyInflightIds.remove(oldM);
        if (const quint64 oldC = m_posterInflight.take(reqC)) m_classifyInflightIds.remove(oldC);
        m_posterAttempts.remove(reqM);
        m_posterAttempts.remove(reqC);
        m_posterRetryAfter.remove(reqM);
        m_posterRetryAfter.remove(reqC);
        m_genres.remove(key);
        m_ruTitles.remove(key);
        m_catalogSnapshot.posters.remove(key);
        m_catalogSnapshot.genres.remove(key);
        m_catalogSnapshot.ruTitles.remove(key);
        m_posterIndex.put(key, std::nullopt);
        m_animIndex.put(key, std::nullopt);
        m_titleIndex.put(key, std::nullopt);
    }
}

bool Library::noteTitle(const QString &key, const QString &t) {
    if (t.isEmpty()) {
        return m_ruTitles.remove(key);
    }
    if (m_ruTitles.value(key) != t) {
        m_ruTitles.insert(key, t);
        return true;
    }
    return false;
}

bool Library::recordTitle(const QString &key, const QJsonObject &j) {
    const QString t = j.contains(S("title_ru")) && !j.value(S("title_ru")).isNull() ? j.value(S("title_ru")).toString().trimmed() : QString();
    m_titleIndex.put(key, QString::number(now()) + QLatin1Char('|') + t);
    return noteTitle(key, t);
}

bool Library::titleKnown(const QString &key) {
    const auto v = m_titleIndex.get(key);
    if (!v) return false;
    const QString t = after(*v, QLatin1Char('|'));
    const qint64 at = before(*v, QLatin1Char('|')).toLongLong();
    if (!t.isEmpty()) noteTitle(key, t);
    return now() - at < (t.isEmpty() ? 3 : 30) * DAY;
}

bool Library::recordAnimation(const QString &key, const QJsonObject &j) {
    if (!j.value(S("animation")).isBool()) return false;
    const auto code = posterGenreCode(j);
    const auto genre = posterGenre(code);
    m_animIndex.put(key, QString::number(now()) + QLatin1Char('|') + code);
    if (m_genres.value(key) != genre) {
        m_genres.insert(key, genre);
        return true;
    }
    return false;
}

Library::Poster Library::cachedPoster(const QString &stored) {
    const QString data = after(stored, QLatin1Char('|'));
    if (!data.contains(QLatin1Char('|'))) return {data, std::nullopt, 0};
    const QString path = before(data, QLatin1Char('|'));
    const QString tail = after(data, QLatin1Char('|'));
    if (!tail.contains(QLatin1Char('|'))) return {path, tail, 0};
    const QString year = before(tail, QLatin1Char('|'));
    const QString ver = after(tail, QLatin1Char('|'));
    const int matcherVersion = ver.startsWith(QLatin1Char('v')) ? ver.mid(1).toInt() : 0;
    return {path, year, matcherVersion};
}

bool Library::recordPoster(const QString &key, Poster poster) {
    const Poster previous = m_posters.value(key);
    if (poster.path.isEmpty() && !previous.path.isEmpty()) {
        poster.path = previous.path;
        poster.year = previous.year.value_or(QString());
        poster.collectionCover = poster.collectionCover || previous.collectionCover;
    }
    const QString verSuffix = poster.matcherVersion > 0 ? S("|v") + QString::number(poster.matcherVersion) : QString();
    m_posterIndex.put(key, QString::number(now()) + QLatin1Char('|') + poster.path
                          + QLatin1Char('|') + poster.year.value_or(QString()) + verSuffix);
    if (!poster.path.isEmpty()) {
        m_provisionalPosters.remove(key);
        m_posters.insert(key, poster);
    }
    return previous.path != poster.path || previous.year != poster.year;
}

std::optional<QString> Library::posterPathOf(const LibraryItem &item) const {
    // Обложка сборника и запасной постер фильма не являются ключами группировки.
    if (isCollection(item.playable, &item.m)) return std::nullopt;
    for (const QString &q : item.posterQueries) {
        const auto it = m_catalogSnapshot.posters.constFind(posterCacheKey(q, item.m.id));
        if (it != m_catalogSnapshot.posters.cend()) return *it;
    }
    return std::nullopt;
}

QString Library::yearOf(const LibraryItem &item) const {
    if (item.m.meta.year) return QString::number(*item.m.meta.year);
    if (!isCollection(item.playable, &item.m)) {
        for (const QString &q : item.posterQueries) {
            const auto poster = m_posters.constFind(posterCacheKey(q, item.m.id));
            if (poster == m_posters.cend()) continue;
            if (poster->year && !poster->year->isEmpty()) return *poster->year;
            break;
        }
    }
    const auto year = releaseYear(item);
    return year ? QString::number(*year) : QString();
}

QString Library::posterPath(const QStringList &queries, qint64 magnetId, bool collectionScope) {
    const qint64 hitTtl = (collectionScope ? 7 : 30) * DAY;
    const qint64 missTtl = (collectionScope ? 1 : 3) * DAY;
    for (const QString &q : queries) {
        const QString key = posterCacheKey(q, magnetId);
        const QString reqKey = posterReqKey(q, magnetId, collectionScope);
        const auto it = m_posters.constFind(key);
        if (it != m_posters.cend()) {
            const bool stale = collectionScope ? (it->matcherVersion < POSTER_MATCHER_VERSION)
                                               : (!it->year || it->matcherVersion < POSTER_MATCHER_VERSION);
            if (stale && !m_posterAsked.contains(reqKey)) lookupPoster(q, magnetId, collectionScope);
            return it->path;
        }
        const auto stored = m_posterIndex.get(key);
        if (stored) {
            const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
            Poster poster = cachedPoster(*stored);
            poster.collectionCover = collectionScope;
            const qint64 ttl = poster.path.isEmpty() ? missTtl : hitTtl;
            if (now() - at < ttl) {
                if (!poster.path.isEmpty()) {
                    m_posters.insert(key, poster);
                    const bool stale = collectionScope ? (poster.matcherVersion < POSTER_MATCHER_VERSION)
                                                       : (!poster.year || poster.matcherVersion < POSTER_MATCHER_VERSION);
                    if (stale && !m_posterAsked.contains(reqKey)) lookupPoster(q, magnetId, collectionScope);
                    return poster.path;
                }
                // Старые отрицательные записи сборников (matcher < v4) перепроверяются по новому пути scope=collection.
                if (collectionScope && poster.matcherVersion < POSTER_MATCHER_VERSION) {
                    if (!m_posterAsked.contains(reqKey)) lookupPoster(q, magnetId, true);
                    return m_provisionalPosters.value(key);
                }
                continue; // у этого запроса постера нет: следующий
            }
        }
        if (!m_posterAsked.contains(reqKey)) lookupPoster(q, magnetId, collectionScope);
        return m_provisionalPosters.value(key); // временный постер показываем, но не сохраняем в снимок
    }
    return {};
}

QString Library::ownPosterPath(const LibraryItem &item) const {
    if (item.m.meta.poster.startsWith(QLatin1String("/api/poster/img/"))) return item.m.meta.poster;
    const bool collection = isCollection(item.playable, &item.m);
    const qint64 hitTtl = (collection ? 7 : 30) * DAY;
    const qint64 missTtl = (collection ? 1 : 3) * DAY;
    for (const QString &q : item.posterQueries) {
        const QString key = posterCacheKey(q, item.m.id);
        if (const auto it = m_posters.constFind(key); it != m_posters.cend()) {
            if (!it->path.isEmpty()) return it->path;
            continue;
        }
        if (const auto stored = m_posterIndex.get(key)) {
            const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
            const Poster poster = cachedPoster(*stored);
            if (now() - at < (poster.path.isEmpty() ? missTtl : hitTtl)) {
                if (!poster.path.isEmpty()) return poster.path;
                if (collection && poster.matcherVersion < POSTER_MATCHER_VERSION) break;
                continue;
            }
        }
        break;
    }
    return {};
}

bool Library::ownPosterPending(const LibraryItem &item) const {
    const bool collection = isCollection(item.playable, &item.m);
    const qint64 hitTtl = (collection ? 7 : 30) * DAY;
    const qint64 missTtl = (collection ? 1 : 3) * DAY;
    for (const QString &q : item.posterQueries) {
        const QString key = posterCacheKey(q, item.m.id);
        const QString reqKey = posterReqKey(q, item.m.id, collection);
        if (m_posters.contains(key)) return false;
        if (const auto stored = m_posterIndex.get(key)) {
            const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
            const Poster poster = cachedPoster(*stored);
            if (now() - at < (poster.path.isEmpty() ? missTtl : hitTtl)) {
                if (!poster.path.isEmpty()) return false;
                if (collection && poster.matcherVersion < POSTER_MATCHER_VERSION) return m_posterAsked.contains(reqKey);
                continue;
            }
        }
        return m_posterAsked.contains(reqKey);
    }
    return false;
}

QString Library::cachedFilmPoster(const LibraryItem *collectionItem, qint64 magnetId, const MFile &file) const {
    if (file.meta.poster.startsWith(QLatin1String("/api/poster/img/"))) return file.meta.poster;
    const bool aiFilm = file.meta.source == QLatin1String("ai");
    const QString heroKey = collectionHeroKey(file, 0, magnetId);
    if (const auto hit = m_heroes.constFind(heroKey); hit != m_heroes.cend() && !hit->poster.isEmpty())
        return hit->poster;
    auto heroPosterFromDisk = [this](const QString &key) -> QString {
        const auto stored = m_heroIndex.get(key);
        if (!stored) return {};
        const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
        if (now() - at >= HERO_TTL_DAYS * DAY) return {};
        const QJsonObject j = QJsonDocument::fromJson(after(*stored, QLatin1Char('|')).toUtf8()).object();
        const QString p = j.value(S("poster")).toString();
        return p.startsWith(QLatin1String("/api/poster/img/")) ? p : QString();
    };
    if (const QString p = heroPosterFromDisk(heroKey); !p.isEmpty()) return p;
    if (!aiFilm && magnetId > 0) {
        const auto queries = collectionHeroQueries(file);
        if (!queries.isEmpty()) {
            const QString legacyKey = collectionHeroKey(queries.first(), 0);
            if (const auto hit = m_heroes.constFind(legacyKey); hit != m_heroes.cend() && !hit->poster.isEmpty())
                return hit->poster;
            if (const QString p = heroPosterFromDisk(legacyKey); !p.isEmpty()) return p;
        }
    }
    const QStringList posterQueries = collectionItem
        ? collectionFilePosterQueries(collectionItem->m, file, collectionItem->baseTitle)
        : collectionHeroQueries(file);
    auto posterFromCache = [this](const QString &key) -> QString {
        if (const auto it = m_posters.constFind(key); it != m_posters.cend() && !it->path.isEmpty())
            return it->path;
        if (const auto stored = m_posterIndex.get(key)) {
            const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
            const Poster poster = cachedPoster(*stored);
            if (now() - at < (poster.path.isEmpty() ? 3 : 30) * DAY && !poster.path.isEmpty())
                return poster.path;
        }
        return {};
    };
    for (const QString &q : posterQueries) {
        if (magnetId > 0) {
            if (const QString p = posterFromCache(posterCacheKey(q, magnetId)); !p.isEmpty()) return p;
        }
        if (const QString p = posterFromCache(q.toLower()); !p.isEmpty()) return p;
    }
    return {};
}

QString Library::cachedCollectionFallbackPoster(const LibraryItem &item) const {
    if (!isCollection(item.playable, &item.m)) return {};
    const auto candidates = collectionFallbackCandidates(item, 3);
    for (const MFile &file : candidates) {
        if (const QString p = cachedFilmPoster(&item, item.m.id, file); !p.isEmpty()) return p;
    }
    return {};
}

QString Library::displayPosterPath(const LibraryItem &item) {
    const bool collection = isCollection(item.playable, &item.m);
    const QString own = posterPath(item.posterQueries, item.m.id, collection);
    if (!own.isEmpty()) return own;
    if (!collection) return {};
    if (const QString cached = cachedCollectionFallbackPoster(item); !cached.isEmpty()) return cached;
    if (const auto it = m_collectionFallbacks.constFind(item.m.id);
        it != m_collectionFallbacks.cend() && it->revision == m_posterRevision.value(item.m.id) && !it->poster.isEmpty()) {
        return it->poster;
    }
    if (ownPosterPending(item)) return {};
    startCollectionFallback(item);
    return m_collectionFallbacks.value(item.m.id).poster;
}

void Library::startCollectionFallback(const LibraryItem &item) {
    const qint64 magnetId = item.m.id;
    const auto candidates = collectionFallbackCandidates(item, 3);
    if (candidates.isEmpty()) return;
    QStringList paths;
    paths.reserve(candidates.size());
    for (const MFile &f : candidates) paths << f.path;
    const QString signature = paths.join(QLatin1Char('\n'));
    const quint64 revision = m_posterRevision.value(magnetId);
    if (const auto it = m_collectionFallbacks.constFind(magnetId);
        it != m_collectionFallbacks.cend() && it->revision == revision && it->signature == signature) {
        if (it->active || !it->poster.isEmpty()) return;
        if (it->finished && now() < it->retryAfter) return;
    }
    CollectionFallback state;
    state.candidates = candidates;
    state.revision = revision;
    state.signature = signature;
    state.active = true;
    m_collectionFallbacks.insert(magnetId, state);
    advanceCollectionFallback(magnetId);
}

void Library::advanceCollectionFallback(qint64 magnetId) {
    auto it = m_collectionFallbacks.find(magnetId);
    if (it == m_collectionFallbacks.end() || !it->active) return;
    if (it->revision != m_posterRevision.value(magnetId)) {
        m_collectionFallbacks.erase(it);
        return;
    }
    const LibraryItem *collectionItem = item(magnetId);
    while (it->nextIndex < it->candidates.size()) {
        const MFile candidate = it->candidates.at(it->nextIndex++);
        if (const QString cached = cachedFilmPoster(collectionItem, magnetId, candidate); !cached.isEmpty()) {
            it->poster = cached;
            it->active = false;
            it->finished = true;
            it->activeHeroKey.clear();
            emit heroReady();
            bump();
            return;
        }
        const bool aiFilm = candidate.meta.source == QLatin1String("ai");
        const QString key = collectionHeroKey(candidate, 0, magnetId);
        auto &waiters = m_heroFallbackWaiters[key];
        if (!waiters.contains(magnetId)) waiters << magnetId;
        it->activeHeroKey = key;
        if (m_heroAsked.contains(key)) return;
        m_heroAsked.insert(key);
        requestHero(collectionHeroQueries(candidate), 0, false, key, 0, QString(), true, aiFilm ? 0 : magnetId);
        return;
    }
    it->active = false;
    it->finished = true;
    it->activeHeroKey.clear();
    it->retryAfter = now() + (it->hadTransientError ? 15000LL : 3600000LL);
}

void Library::finishHeroRequest(const QString &key, const QString &poster, bool failed, bool provisional) {
    const auto waiters = m_heroFallbackWaiters.take(key);
    for (const qint64 magnetId : waiters) {
        auto it = m_collectionFallbacks.find(magnetId);
        if (it == m_collectionFallbacks.end() || !it->active) continue;
        if (it->revision != m_posterRevision.value(magnetId)) {
            m_collectionFallbacks.erase(it);
            continue;
        }
        if (it->activeHeroKey != key) continue;
        it->activeHeroKey.clear();
        if (!poster.isEmpty()) {
            it->poster = poster;
            it->active = false;
            it->finished = true;
            emit heroReady();
            bump();
        } else {
            if (failed || provisional) it->hadTransientError = true;
            advanceCollectionFallback(magnetId);
        }
    }
}

bool Library::isTmdbTid(const QString &tid) {
    static const QRegularExpression pattern(S("\\Atmdb:(?:movie|tv):[1-9][0-9]{0,15}\\z"));
    return pattern.match(tid).hasMatch();
}

void Library::lookupWatchTitle(qint64 magnetId, const QString &query, bool series, bool collection,
                               std::function<void(const QString &)> done) {
    const auto *release = item(magnetId);
    const QString fallback = collection ? QString() : (release && !release->m.tid.isEmpty() ? release->m.tid
        : magnetId > 0 ? S("magnet:") + QString::number(magnetId) : QString());
    if (query.isEmpty() || (!collection && isTmdbTid(fallback))) { done(fallback); return; }
    QString url = S("/api/poster?q=") + formEncode(query) + S("&magnetId=") + QString::number(magnetId);
    url += collection ? S("&part=1&type=movie") : (series ? S("&type=tv") : S("&type=movie"));
    const auto session = m_sessionGeneration;
    m_api.get(url, [this, session, fallback, done = std::move(done)](const ApiResult &result) {
        if (session != m_sessionGeneration) return;
        const QString tid = result.json.value(S("tid")).toString();
        done(result.ok() && !tid.isEmpty() ? tid : fallback);
    });
}

static QString posterLookupUrl(const QString &query, qint64 magnetId, bool collectionScope = false) {
    QString url = S("/api/poster?q=") + formEncode(query);
    if (magnetId > 0) url += S("&magnetId=") + QString::number(magnetId);
    if (collectionScope) url += S("&scope=collection");
    return url;
}

void Library::schedulePosterRetry(const QString &reqKey, qint64 magnetId, const QString &query, bool collectionScope) {
    if (m_auth == 0) return;
    const int attempt = m_posterAttempts.value(reqKey) + 1;
    m_posterAttempts.insert(reqKey, attempt);
    if (attempt > MAX_POSTER_RETRIES) return;
    const qint64 retryAt = now() + posterRetryDelayMs(attempt);
    m_posterRetryAfter.insert(reqKey, retryAt);
    if (!collectionScope) {
        const QPair<qint64, QString> entry{magnetId, query};
        if (!m_classifyTodo.contains(entry)) m_classifyTodo.append(entry);
        if (!m_classifyTimer.isActive() && m_auth == 1) {
            m_classifyTimer.start(int(posterRetryDelayMs(attempt)));
        }
    }
}

void Library::handlePosterResponse(const QString &key, const QString &reqKey, const QString &query,
                                   qint64 magnetId, quint64 revision, quint64 sessionGen,
                                   quint64 requestId, bool collectionScope, const ApiResult &r) {
    // Проверяем принадлежность ответа текущей сессии, ревизии и конкретному запросу ДО любого изменения состояния.
    if (sessionGen != m_sessionGeneration || m_auth == 0 || revision != m_posterRevision.value(magnetId)) return;
    if (m_posterInflight.value(reqKey) != requestId) return;
    m_posterInflight.remove(reqKey);
    if (!r.ok()) {
        m_posterAsked.remove(reqKey);
        if (isRetryablePosterError(r)) {
            schedulePosterRetry(reqKey, magnetId, query, collectionScope);
        }
        return;
    }
    const QString p = r.json.value(S("poster")).toString();
    const QString path = p.startsWith(QLatin1String("/api/poster/img/")) ? p : QString();
    const bool provisional = r.json.value(S("lookupUnavailable")).toBool() || r.json.value(S("provisional")).toBool();
    if (provisional) {
        m_posterAsked.remove(reqKey);
        // Сохраняем подтверждённые метаданные; временный постер показываем только вне структурного снимка.
        if (!path.isEmpty() && !m_posters.contains(key)) {
            m_provisionalPosters.insert(key, path);
            bumpVisual();
        }
        schedulePosterRetry(reqKey, magnetId, query, collectionScope);
        return;
    }
    m_posterAttempts.remove(reqKey);
    m_posterRetryAfter.remove(reqKey);
    m_provisionalPosters.remove(key);
    const int serverVer = r.json.value(S("matcher_version")).toInt();
    const int matcherVersion = serverVer > 0 ? serverVer : POSTER_MATCHER_VERSION;
    bool changed = false;
    if (!collectionScope) {
        changed |= recordAnimation(key, r.json);
        changed |= recordTitle(key, r.json);
    }
    changed |= recordPoster(key, {path, r.json.value(S("year")).toVariant().toString(), matcherVersion, collectionScope});
    if (changed) {
        if (collectionScope) bumpVisual();
        else markRefinementDirty();
    }
}

void Library::lookupPoster(const QString &query, qint64 magnetId, bool collectionScope) {
    const QString key = posterCacheKey(query, magnetId);
    const QString reqKey = posterReqKey(query, magnetId, collectionScope);
    if (m_posterInflight.contains(reqKey)) return; // объединяем с активным фоновым/видимым запросом
    if (const qint64 retryAt = m_posterRetryAfter.value(reqKey); retryAt > now()) return;
    const quint64 requestId = ++m_nextPosterRequestId;
    m_posterAsked.insert(reqKey);
    m_posterInflight.insert(reqKey, requestId);
    const auto revision = m_posterRevision.value(magnetId);
    const auto sessionGen = m_sessionGeneration;
    m_api.get(posterLookupUrl(query, magnetId, collectionScope),
              [this, key, reqKey, query, magnetId, revision, sessionGen, requestId, collectionScope](const ApiResult &r) {
        handlePosterResponse(key, reqKey, query, magnetId, revision, sessionGen, requestId, collectionScope, r);
    });
}

void Library::image(const QString &path, std::function<void(const QByteArray &)> cb, bool persist) {
    const QString file = posterFile(path);
    QFile f(file);
    if (f.open(QIODevice::ReadOnly)) {
        const QByteArray b = f.readAll();
        f.close();
        f.setFileTime(QDateTime::currentDateTime(), QFileDevice::FileModificationTime); // показан — недавно нужен
        cb(b);
        return;
    }
    auto &waiters = m_imageWaiters[path];
    waiters.push_back(std::move(cb));
    // временный постер подборки может качаться, когда тот же постер понадобился медиатеке: тогда — на диск
    if (persist) m_imagePersist.insert(path);
    if (waiters.size() > 1) return; // уже качается
    downloadImage(path, file, 0);
}

void Library::downloadImage(const QString &path, const QString &file, int attempt) {
    // временная картинка (подборка ИИ) — только в память: папка постеров медиатеки не растёт от каждого подбора
    m_api.bytes(path, [this, path, file, attempt](const ApiResult &r) {
        if (attempt < 2 && isTransient(r)) {
            QTimer::singleShot(attempt == 0 ? 600 : 2000, this, [this, path, file, attempt] {
                downloadImage(path, file, attempt + 1);
            });
            return;
        }
        const bool keep = m_imagePersist.remove(path);
        if (keep && r.ok() && !r.bytes.isEmpty()) {
            QFile out(file);
            if (out.open(QIODevice::WriteOnly)) out.write(r.bytes);
        }
        const auto waiters = m_imageWaiters.take(path);
        for (const auto &w : waiters) w(r.bytes);
    }, QNetworkRequest::HighPriority);
}

void Library::scheduleClassifyAnimation() {
    if (m_classifyScheduled) return;
    m_classifyScheduled = true;
    const quint64 sessionGen = m_sessionGeneration;
    // Даём 2.5 с видимым плиткам первого экрана и баннерам забрать HTTP/1.1-сокеты без конкуренции с фоном
    QTimer::singleShot(2500, this, [this, sessionGen] {
        if (sessionGen != m_sessionGeneration) return;
        m_classifyScheduled = false;
        if (m_auth != 0) classifyAnimation();
    });
}

void Library::classifyAnimation(bool cacheOnly) {
    QList<QPair<qint64, QString>> todo, legacy;
    bool loadedFromCache = false;
    for (const auto &item : m_items) {
        if (!item.m.ready()) continue;
        bool genreKnown = isCartoon(item) || isAnime(item);
        bool posterKnown = false;
        const auto &meta = item.m.meta;
        bool titleFresh = meta.authoritative() && (!meta.title.isEmpty() || !meta.titleRu.isEmpty());
        for (const QString &q : item.posterQueries) {
            const QString key = posterCacheKey(q, item.m.id);
            if (titleKnown(key)) titleFresh = true;
            if (const auto v = m_animIndex.get(key)) {
                const auto code = after(*v, QLatin1Char('|'));
                const auto age = now() - before(*v, QLatin1Char('|')).toLongLong();
                const auto genre = posterGenre(code);
                if (m_genres.value(key) != genre) {
                    m_genres.insert(key, genre);
                    loadedFromCache = true;
                }
                // Старый кеш не знает язык. Обновляем именно тот запрос, где нашли анимацию.
                if (code == QLatin1String("1") || age >= (code == QLatin1String("1|") ? 3 : 60) * DAY)
                    legacy.append({item.m.id, q});
                genreKnown = true;
            }
            if (const auto p = m_posterIndex.get(key)) {
                Poster poster = cachedPoster(*p);
                poster.collectionCover = isCollection(item.playable, &item.m);
                if (poster.path.startsWith(QLatin1String("/api/poster/img/"))) {
                    if (m_posters.value(key).path != poster.path) loadedFromCache = true;
                    m_posters.insert(key, poster);
                    posterKnown = true;
                }
            }
        }
        if ((!genreKnown || !posterKnown || !titleFresh) && !item.posterQueries.isEmpty())
            todo.append({item.m.id, item.posterQueries.first()});
    }
    if (loadedFromCache) {
        if (cacheOnly) commitStructuralSnapshot(false);
        else markRefinementDirty();
    }
    if (cacheOnly) return;
    todo = legacy + todo;
    m_classifyTodo.clear();
    QSet<QString> queued;
    for (const auto &request : todo) {
        const QString reqKey = posterReqKey(request.second, request.first, false);
        if (queued.contains(reqKey)) continue;
        queued.insert(reqKey);
        m_classifyTodo.append(request);
    }
    m_classifyWindowStart = now();
    m_classifyBudgetUsed = 0;
    m_classifyRunning = true;
    drainClassifyQueue();
}

void Library::drainClassifyQueue() {
    if (m_auth != 1) {
        m_classifyRunning = false;
        return;
    }
    const qint64 t = now();
    if (t - m_classifyWindowStart >= CLASSIFY_INTERVAL_MS) {
        m_classifyWindowStart = t;
        m_classifyBudgetUsed = 0;
    }
    qint64 soonestRetry = 0;
    while (m_classifyInflightIds.size() < MAX_BACKGROUND_POSTER_LOOKUPS && m_classifyBudgetUsed < CLASSIFY_BUDGET_PER_INTERVAL && !m_classifyTodo.isEmpty()) {
        int pickIdx = -1;
        for (int i = 0; i < m_classifyTodo.size(); ++i) {
            const auto &cand = m_classifyTodo[i];
            const QString reqKey = posterReqKey(cand.second, cand.first, false);
            const qint64 retryAt = m_posterRetryAfter.value(reqKey);
            if (retryAt > t) {
                if (soonestRetry == 0 || retryAt < soonestRetry) soonestRetry = retryAt;
                continue;
            }
            pickIdx = i;
            break;
        }
        if (pickIdx < 0) break;
        const auto [magnetId, q] = m_classifyTodo.takeAt(pickIdx);
        const QString key = posterCacheKey(q, magnetId);
        const QString reqKey = posterReqKey(q, magnetId, false);
        if (m_posterInflight.contains(reqKey)) continue; // уже идёт запрос (например, от видимой плитки)
        const quint64 requestId = ++m_nextPosterRequestId;
        const auto revision = m_posterRevision.value(magnetId);
        const auto sessionGen = m_sessionGeneration;
        m_posterAsked.insert(reqKey);
        m_posterInflight.insert(reqKey, requestId);
        m_classifyInflightIds.insert(requestId);
        ++m_classifyBudgetUsed;
        m_api.get(posterLookupUrl(q, magnetId),
                  [this, key, reqKey, q, magnetId, revision, sessionGen, requestId](const ApiResult &r) {
            if (sessionGen != m_sessionGeneration || m_auth != 1) return;
            if (revision != m_posterRevision.value(magnetId) || m_posterInflight.value(reqKey) != requestId) return;
            m_classifyInflightIds.remove(requestId);
            handlePosterResponse(key, reqKey, q, magnetId, revision, sessionGen, requestId, false, r);
            if (sessionGen == m_sessionGeneration && m_auth == 1) drainClassifyQueue();
        }, QNetworkRequest::LowPriority);
    }
    if (m_classifyTodo.isEmpty()) {
        if (m_classifyInflightIds.isEmpty()) m_classifyRunning = false;
        return;
    }
    if (m_classifyBudgetUsed >= CLASSIFY_BUDGET_PER_INTERVAL) {
        const qint64 waitMs = std::max<qint64>(100, m_classifyWindowStart + CLASSIFY_INTERVAL_MS - now());
        if (!m_classifyTimer.isActive()) m_classifyTimer.start(int(waitMs));
    } else if (soonestRetry > 0 && m_classifyInflightIds.size() < MAX_BACKGROUND_POSTER_LOOKUPS) {
        const qint64 waitMs = std::max<qint64>(200, soonestRetry - now());
        if (!m_classifyTimer.isActive()) m_classifyTimer.start(int(waitMs));
    }
}

void Library::refreshTags(int round) {
    if (round >= 40 || m_auth == 0) return;
    const quint64 sessionGen = m_sessionGeneration;
    m_api.get(S("/api/tags"), [this, round, sessionGen](const ApiResult &r) {
        if (!r.ok() || sessionGen != m_sessionGeneration || m_auth == 0) return;
        const QJsonObject tags = r.json.value(S("tags")).toObject();
        for (auto it = tags.begin(); it != tags.end(); ++it) {
            bool ok = false;
            const qint64 id = it.key().toLongLong(&ok);
            if (!ok || !it.value().isArray()) continue;
            QStringList list;
            for (const auto &v : it.value().toArray()) list << v.toString();
            m_serverTags.insert(id, list);
        }
        const QJsonObject profiles = r.json.value(S("profiles")).toObject();
        for (auto it = profiles.begin(); it != profiles.end(); ++it) {
            bool ok = false;
            const qint64 id = it.key().toLongLong(&ok);
            if (!ok || !it.value().isObject()) continue;
            m_serverProfiles.insert(id, core::parsePartyVariant(it.value().toObject()));
        }
        bumpVisual();
        // сервер разбирает новые фильмы по одному в фоне: пока остались — спросить ещё
        if (r.json.value(S("pending")).toInt() > 0) {
            QTimer::singleShot(30000, this, [this, round, sessionGen] {
                if (sessionGen == m_sessionGeneration && m_auth != 0) refreshTags(round + 1);
            });
        }
    });
}

// ---- «Продолжить просмотр»: баннер ----
std::optional<Library::Hero> Library::heroFor(const LibraryItem &item, int season, const MFile *collectionFile) {
    const bool collection = isCollection(item.playable, &item.m);
    const bool series = item.playable.isSeries() && !collection;
    const QString tid = !collection && !collectionFile && isTmdbTid(item.m.tid) ? item.m.tid : QString();
    const QStringList queries = !tid.isEmpty() ? QStringList{} : series ? seriesHeroQueries(item)
        : collectionFile ? collectionHeroQueries(*collectionFile)
        : item.posterQueries;
    if (queries.isEmpty() && tid.isEmpty()) return std::nullopt;
    const int heroSeason = tid.isEmpty() || tid.startsWith(QLatin1String("tmdb:tv:")) ? season : 0;
    // Keep exact metadata separate from text lookups for same-named releases.
    const QString key = !tid.isEmpty() ? S("id:") + tid + S("|s") + QString::number(heroSeason)
        : collectionFile ? collectionHeroKey(*collectionFile, season, item.m.id)
        : QString::number(series) + S("|") + QString::number(season) + S("|")
            + heroQueryKey(queries).toLower();
    if (const auto hit = m_heroes.constFind(key); hit != m_heroes.cend()) return *hit;
    auto stored = m_heroIndex.get(key);
    const bool aiFilm = collectionFile && collectionFile->meta.source == QLatin1String("ai");
    const qint64 lookupMagnet = aiFilm ? 0 : item.m.id;
    const bool legacyPart = !stored && collectionFile && !aiFilm && item.m.id > 0;
    if (legacyPart) stored = m_heroIndex.get(collectionHeroKey(queries.first(), season));
    if (stored) {
        const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
        if (now() - at < HERO_TTL_DAYS * DAY) {
            const QJsonObject j = QJsonDocument::fromJson(after(*stored, QLatin1Char('|')).toUtf8()).object();
            Hero h;
            h.backdrop = j.value(S("backdrop")).toString();
            h.poster = j.value(S("poster")).toString();
            h.logo = j.value(S("logo")).toString();
            h.overview = j.value(S("overview")).toString();
            h.year = j.value(S("year")).toString();
            h.title = j.value(S("title")).toString();
            h.tid = j.value(S("tid")).toString();
            if (!isTmdbTid(h.tid)) h.tid.clear();
            h.russianTitle = j.value(S("title_ru")).toString().trimmed();
            h.originalTitle = j.value(S("original")).toString().trimmed();
            h.rating = j.value(S("rating")).toDouble();
            h.details = j.value(S("details")).toObject().toVariantMap();
            if (!h.backdrop.isEmpty() || !h.logo.isEmpty() || !h.overview.isEmpty() || !h.title.isEmpty() || !h.poster.isEmpty()
                || !h.russianTitle.isEmpty() || !h.originalTitle.isEmpty() || h.rating > 0) {
                // Keep the existing artwork visible while upgrading an older cached record.
                const auto details = j.value(S("details")).toObject();
                const bool complete = j.contains(S("title_ru")) && j.contains(S("original"))
                    && details.value(S("details_version")).toInt() >= HERO_DETAILS_VERSION
                    && details.value(S("cast")).isString() && details.value(S("country")).isString()
                    && details.value(S("directors")).isString();
                m_heroes.insert(key, h);
                if ((legacyPart || !complete) && !m_heroAsked.contains(key)) {
                    m_heroAsked.insert(key);
                    requestHero(queries, heroSeason, series, key, 0, tid, collectionFile != nullptr, lookupMagnet);
                }
                return h;
            }
        }
    }
    if (!m_heroAsked.contains(key)) {
        m_heroAsked.insert(key);
        requestHero(queries, heroSeason, series, key, 0, tid, collectionFile != nullptr, lookupMagnet);
    }
    return std::nullopt;
}

QString Library::collectionFilmId(const LibraryItem &item, const MFile &file) const {
    if (isTmdbTid(file.tid)) return file.tid;
    const QString key = collectionHeroKey(file, 0, item.m.id);
    if (const auto hit = m_heroes.constFind(key); hit != m_heroes.cend() && isTmdbTid(hit->tid)) return hit->tid;
    if (const auto stored = m_heroIndex.get(key)) {
        const qint64 at = before(*stored, QLatin1Char('|')).toLongLong();
        if (now() - at < HERO_TTL_DAYS * DAY) {
            const QJsonObject j = QJsonDocument::fromJson(after(*stored, QLatin1Char('|')).toUtf8()).object();
            const QString tid = j.value(S("tid")).toString();
            if (isTmdbTid(tid)) return tid;
        }
    }
    if (file.tid.startsWith(QLatin1String("cid:"))) return file.tid;
    return {};
}

QString Library::collectionTitle(const LibraryItem &item, const MFile &file, const std::optional<Hero> &hero) {
    if (file.meta.authoritative() && !file.meta.title.isEmpty()) return file.meta.title;
    if (hero && !hero->russianTitle.isEmpty()) return hero->russianTitle;
    if (hero && !hero->originalTitle.isEmpty()) return hero->originalTitle;
    return collectionFileTitle(item.m, file, item.baseTitle);
}

QVariantList Library::roomChoices() const {
    QVariantList choices;
    for (const auto &entry : m_items) {
        if (!entry.m.ready()) continue;
        const bool collection = isCollection(entry.playable, &entry.m);
        const auto *ai = entry.m.acceptedAi();
        const QString canonical = ai && ai->canonicalId ? *ai->canonicalId : entry.m.tid;
        const QString poster = collection ? QString() : posterPathOf(entry).value_or(QString());
        const int year = collection ? 0 : yearOf(entry).toInt();
        auto append = [&](const MFile &file, const QString &name) {
            if (file.path.isEmpty()) return;
            std::optional<Hero> hero;
            if (collection) {
                const auto hit = m_heroes.constFind(collectionHeroKey(file, 0, entry.m.id));
                if (hit != m_heroes.cend()) hero = *hit;
            }
            const QString choiceName = collection ? collectionTitle(entry, file, hero) : name;
            QVariantMap choice{{S("key"), watchKey(entry.m.id, file)}, {S("name"), choiceName}, {S("file"), file.name}};
            if (collection) {
                const QString filmTid = collectionFilmId(entry, file);
                if (!filmTid.isEmpty()) {
                    choice.insert(S("canonical_id"), filmTid);
                    choice.insert(S("tid"), filmTid);
                }
            } else {
                if (!canonical.isEmpty()) choice.insert(S("canonical_id"), canonical);
                if (isTmdbTid(entry.m.tid) || entry.m.tid.startsWith(QLatin1String("cid:")))
                    choice.insert(S("tid"), entry.m.tid);
            }
            QString filePoster = poster;
            int fileYear = year;
            if (collection) {
                if (hero) {
                    filePoster = hero->poster;
                    fileYear = hero->year.toInt();
                }
                if (file.meta.year && (file.meta.source == QLatin1String("ai") || fileYear <= 0))
                    fileYear = *file.meta.year;
                for (const auto &query : continueItemPosterQueries(entry, file)) {
                    if (!filePoster.isEmpty() && fileYear > 0) break;
                    auto cached = m_posters.constFind(posterCacheKey(query, entry.m.id));
                    if (cached == m_posters.cend()) cached = m_posters.constFind(query.toLower());
                    if (cached == m_posters.cend()) continue;
                    if (filePoster.isEmpty()) filePoster = cached->path;
                    if (fileYear <= 0) fileYear = cached->year.value_or(QString()).toInt();
                    break;
                }
            }
            if (filePoster.startsWith(QLatin1String("/api/poster/img/"))) choice.insert(S("poster"), filePoster);
            if (fileYear > 0) choice.insert(S("year"), fileYear);
            choices << choice;
        };
        if (entry.playable.isMovie()) append(entry.playable.file, entry.baseTitle);
        for (const auto &season : entry.playable.seasons)
            for (const auto &episode : season.items) {
                const QString number = S("S%1E%2").arg(episode.season).arg(episode.episode);
                append(episode.file, episode.title.value_or(entry.baseTitle + S(" · ") + number));
            }
    }
    return choices;
}

QVariantMap Library::roomFilm(const QString &key) {
    const auto *entry = item(key.section(u'|', 0, 0).toLongLong());
    if (!entry) return {};
    const auto path = key.section(u'|', 1);
    const MFile *file = nullptr;
    for (const auto &f : entry->m.files)
        if (f.path == path) { file = &f; break; }
    const bool collection = isCollection(entry->playable, &entry->m);
    int season = 0;
    if (file && entry->playable.isSeries() && !collection) {
        for (const auto &candidate : entry->playable.seasons) {
            if (std::ranges::any_of(candidate.items, [&](const Episode &episode) { return episode.file.path == path; })) {
                season = candidate.season;
                break;
            }
        }
    }
    const auto hero = heroFor(*entry, season, collection ? file : nullptr);
    QVariantMap data;
    if (hero) {
        data = hero->details;
        data[S("year")] = hero->year;
        data[S("rating")] = hero->rating;
        data[S("overview")] = hero->overview;
        data[S("backdrop")] = hero->backdrop;
        data[S("poster")] = hero->poster;
    }
    if (data.value(S("poster")).toString().isEmpty()) data[S("poster")] = posterPath(entry->posterQueries, entry->m.id);
    if (auto w = watchInfo(key); w && w->len > 0) data[S("duration")] = w->len;
    if (auto profile = serverProfile(entry->m.id)) {
        data[S("audio")] = profile->audio;
        data[S("quality")] = profile->quality;
    }
    if (file) {
        data[S("filename")] = file->name;
        data[S("subs")] = subtitlesFor(entry->m, *file).size();
    }
    return data;
}

QString Library::backdropFor(qint64 magnetId) {
    const auto *entry = item(magnetId);
    if (!entry) return {};
    const auto hero = heroFor(*entry);
    return hero ? hero->backdrop : QString();
}

void Library::requestHero(const QStringList &queries, int season, bool series, const QString &key, qsizetype index,
                          const QString &tid, bool collectionPart, qint64 magnetId) {
    if (tid.isEmpty() && index >= queries.size()) {
        if (collectionPart) m_heroAsked.remove(key);
        finishHeroRequest(key, {}, false, false);
        return;
    }
    const QString q = tid.isEmpty() ? queries[index] : QString();
    const QString identity = tid.isEmpty() ? S("&q=") + formEncode(q) : S("&tid=") + formEncode(tid);
    const QString url = S("/api/poster?hero=1&details=credits") + identity + (season > 0 ? S("&season=%1").arg(season) : QString())
        + (collectionPart ? S("&part=1") : QString())
        + (tid.isEmpty() && magnetId > 0 ? S("&magnetId=%1").arg(magnetId) : QString());
    const quint64 session = m_sessionGeneration;
    getWithRetry(m_api, url, std::nullopt, [this, queries, q, season, series, key, index, tid, collectionPart, magnetId, session](const ApiResult &r) {
        if (session != m_sessionGeneration) return;
        const auto tryNextQuery = [&](bool failed) {
            if (tid.isEmpty() && index + 1 < queries.size()) {
                requestHero(queries, season, series, key, index + 1, tid, collectionPart, magnetId);
            } else {
                if (failed && collectionPart) m_heroAsked.remove(key);
                finishHeroRequest(key, {}, failed, false);
            }
        };
        if (!r.ok() || (!tid.isEmpty() && r.json.value(S("tid")).toString() != tid)
                    || (tid.isEmpty() && series && r.json.value(S("type")).toString() != S("tv"))) {
            tryNextQuery(!r.ok());
            return;
        }
        const bool provisional = r.json.value(S("lookupUnavailable")).toBool() || r.json.value(S("provisional")).toBool();
        if (provisional) {
            finishHeroRequest(key, {}, false, true);
            QTimer::singleShot(1000, this, [this, key, session] {
                if (session != m_sessionGeneration || m_auth == 0) return;
                m_heroAsked.remove(key);
                m_heroes.remove(key);
                emit heroReady();
            });
            return;
        }
        bool metaChanged = false;
        if (tid.isEmpty() && !collectionPart) metaChanged |= recordAnimation(posterCacheKey(q, magnetId), r.json);
        auto img = [&](const char *k) {
            const QString v = r.json.value(S(k)).toString();
            return v.startsWith(QLatin1String("/api/poster/img/")) ? v : QString();
        };
        Hero h;
        h.backdrop = img("backdrop");
        h.logo = img("logo");
        h.poster = img("poster");
        h.overview = r.json.value(S("overview")).toString();
        h.year = r.json.value(S("year")).toVariant().toString();
        h.rating = r.json.value(S("rating")).toDouble();
        for (const auto field : {"cast", "country", "directors", "creators", "runtime", "genres", "details_version"})
            h.details.insert(S(field), r.json.value(S(field)).toVariant());
        h.title = r.json.value(S("title")).toString();
        h.tid = r.json.value(S("tid")).toString();
        if (!isTmdbTid(h.tid)) h.tid.clear();
        h.russianTitle = r.json.value(S("title_ru")).toString().trimmed();
        h.originalTitle = r.json.value(S("original")).toString().trimmed();
        if (h.backdrop.isEmpty() && h.logo.isEmpty() && h.overview.isEmpty() && h.title.isEmpty() && h.poster.isEmpty()
            && h.russianTitle.isEmpty() && h.originalTitle.isEmpty() && h.rating <= 0) {
            tryNextQuery(false);
            return;
        }
        if (tid.isEmpty() && !collectionPart && !h.russianTitle.isEmpty()) metaChanged |= recordTitle(posterCacheKey(q, magnetId), r.json);
        if (tid.isEmpty() && !collectionPart && magnetId > 0 && !q.isEmpty() && !h.poster.isEmpty()) {
            const auto *entry = item(magnetId);
            const bool isColl = entry && isCollection(entry->playable, &entry->m);
            const int serverVer = r.json.value(S("matcher_version")).toInt();
            metaChanged |= recordPoster(posterCacheKey(q, magnetId), {h.poster, h.year, serverVer > 0 ? serverVer : POSTER_MATCHER_VERSION, isColl});
        }
        if (metaChanged) markRefinementDirty();
        m_heroes.insert(key, h);
        QJsonObject saved{{S("details"), QJsonObject::fromVariantMap(h.details)}, {S("backdrop"), h.backdrop}, {S("logo"), h.logo}, {S("poster"), h.poster},
                          {S("overview"), h.overview}, {S("year"), h.year}, {S("title"), h.title}, {S("rating"), h.rating},
                          {S("title_ru"), h.russianTitle}, {S("original"), h.originalTitle}};
        if (!h.tid.isEmpty()) saved.insert(S("tid"), h.tid);
        m_heroIndex.put(key, QString::number(now()) + QLatin1Char('|') + QString::fromUtf8(QJsonDocument(saved).toJson(QJsonDocument::Compact)));
        finishHeroRequest(key, h.poster, false, false);
        emit heroReady();
    });
}

// ---- строка о видео ----
std::optional<QString> Library::cachedMediaLine(qint64 id, const MFile &f) const {
    const auto raw = m_mediaIndex.get(QString::number(id) + QLatin1Char('|') + f.path);
    if (!raw) return std::nullopt;
    const QJsonObject j = QJsonDocument::fromJson(raw->toUtf8()).object();
    const qint64 failedAt = j.value(S("failedAt")).toInteger();
    if (failedAt > 0) return now() - failedAt < 6 * 3600000LL ? std::optional<QString>(tx(S("library.razreshenie_n_d"))) : std::nullopt;
    // «1920×1080 · 12 Мбит/с · HEVC · 23.98 fps»
    QStringList parts;
    const int w = j.value(S("width")).toInt(), h = j.value(S("height")).toInt();
    if (w > 0 && h > 0) parts << S("%1×%2").arg(w).arg(h);
    const double br = j.value(S("bitrateMbps")).toDouble();
    parts << (br > 0 ? QString::number(std::round(br * 10) / 10, 'g', 10) + tx(S("library.mbit_s")) : tx(S("library.bitreyt_n_d")));
    const QString codec = j.value(S("codec")).toString();
    if (!codec.trimmed().isEmpty()) parts << codec.toUpper();
    static const QRegularExpression fr(S("^(\\d+)/(\\d+)$"));
    const auto m = fr.match(j.value(S("frameRate")).toString());
    if (m.hasMatch()) {
        const double a = m.captured(1).toDouble(), b = m.captured(2).toDouble();
        if (b > 0 && a / b > 0) parts << QString::number(std::round(a / b * 100) / 100, 'g', 10) + S(" fps");
    }
    return parts.join(S(" · "));
}

std::pair<int, int> Library::cachedMediaDimensions(const QString &key) const {
    if (key.isEmpty()) return {0, 0};
    const auto raw = m_mediaIndex.get(key);
    if (!raw) return {0, 0};
    const QJsonObject j = QJsonDocument::fromJson(raw->toUtf8()).object();
    return {j.value(S("width")).toInt(), j.value(S("height")).toInt()};
}

std::pair<int, int> Library::cachedMediaDimensions(qint64 id, const QString &path) const {
    return cachedMediaDimensions(QString::number(id) + QLatin1Char('|') + path);
}

void Library::saveMediaDimensions(const QString &key, int width, int height) {
    if (key.isEmpty() || width <= 0 || height <= 0) return;
    const auto raw = m_mediaIndex.get(key);
    QJsonObject j = raw ? QJsonDocument::fromJson(raw->toUtf8()).object() : QJsonObject{};
    if (j.value(S("width")).toInt() == width && j.value(S("height")).toInt() == height) return;
    j.insert(S("width"), width);
    j.insert(S("height"), height);
    m_mediaIndex.put(key, QString::fromUtf8(QJsonDocument(j).toJson(QJsonDocument::Compact)));
}

void Library::saveMediaDimensions(qint64 id, const QString &path, int width, int height) {
    saveMediaDimensions(QString::number(id) + QLatin1Char('|') + path, width, height);
}

void Library::requestMediaLine(qint64 id, const MFile &f) {
    const QString key = QString::number(id) + QLatin1Char('|') + f.path;
    if (m_mediaAsked.contains(key) || cachedMediaLine(id, f) || !f.link) return;
    m_mediaAsked.insert(key);
    m_mediaQueue.emplace_back(id, f);
    runMediaQueue();
}

void Library::runMediaQueue() {
    // по одному: ffprobe на сервере тяжёлый
    if (m_mediaBusy || m_mediaQueue.empty()) return;
    m_mediaBusy = true;
    const auto [id, f] = m_mediaQueue.front();
    m_mediaQueue.pop_front();
    m_api.post(S("/api/media-metadata"), QJsonObject{{S("link"), *f.link}, {S("magnetId"), id}, {S("path"), f.path}},
               [this, id = id, path = f.path](const ApiResult &r) {
                   const QString key = QString::number(id) + QLatin1Char('|') + path;
                   if (r.ok() && r.json.value(S("metadata")).isObject())
                       m_mediaIndex.put(key, QString::fromUtf8(QJsonDocument(r.json.value(S("metadata")).toObject()).toJson(QJsonDocument::Compact)));
                   else if (r.error.kind == ApiError::Kind::Http && r.error.code >= 500)
                       m_mediaIndex.put(key, QString::fromUtf8(QJsonDocument(QJsonObject{{S("failedAt"), now()}}).toJson(QJsonDocument::Compact)));
                   m_mediaBusy = false;
                   bump();
                   runMediaQueue();
               });
}

// ---- прогресс ----
static std::optional<WatchInfo> parseWatchInfoVal(const std::optional<QString> &v) {
    if (!v) return std::nullopt;
    const QStringList p = v->split(QLatin1Char('|'));
    if (p.size() < 3) return std::nullopt;
    bool ok = false;
    const qint64 pos = p[0].toLongLong(&ok);
    if (!ok) return std::nullopt;
    return WatchInfo{pos, p[1].toLongLong(), p[2].toLongLong()};
}

std::optional<WatchInfo> Library::watchInfo(const QString &key) const {
    return parseWatchInfoVal(m_sync.accountStore(S("watch")).get(key));
}

static std::optional<std::pair<int, int>> playableEpisodeOf(const LibraryItem *entry, const QString &path) {
    if (!entry || path.isEmpty() || !entry->playable.isSeries() || isCollection(entry->playable, &entry->m))
        return std::nullopt;
    for (const auto &s : entry->playable.seasons)
        for (const auto &e : s.items)
            if (e.file.path == path) return std::pair{s.season, e.episode};
    return std::nullopt;
}

static std::optional<std::pair<int, int>> resolveEpisodePair(const LibraryItem *entry, const QString &path, int defaultSeason = 1) {
    if (const auto ep = playableEpisodeOf(entry, path)) return ep;
    return path.isEmpty() ? std::nullopt : core::episodePair(path, defaultSeason);
}

static QString confirmedTmdbTid(const QString &tid) {
    return Library::isTmdbTid(tid) ? tid : QString();
}

static bool compatibleTmdbTarget(const QString &targetTmdb, const LibraryItem *candidate) {
    if (!candidate || targetTmdb.isEmpty()) return true;
    const QString candidateTmdb = confirmedTmdbTid(candidate->m.tid);
    return candidateTmdb.isEmpty() || candidateTmdb == targetTmdb;
}

std::optional<WatchInfo> Library::watchInfoWithFallback(const QString &key, const std::optional<QString> &cid) const {
    if (const auto direct = parseWatchInfoVal(m_sync.accountStore(S("watch")).get(key))) return direct;

    const qsizetype bar = key.indexOf(QLatin1Char('|'));
    const qint64 magId = bar > 0 ? key.left(bar).toLongLong() : 0;
    const QString path = bar >= 0 ? key.mid(bar + 1) : QString();
    const LibraryItem *target = magId > 0 ? item(magId) : nullptr;
    const auto targetSrc = filmSource(key);
    const bool targetIsCollection = target && isCollection(target->playable, &target->m);
    const bool targetIsFilm = targetSrc && (targetIsCollection || targetSrc->item.playable.isMovie());
    const bool targetIsSeries = target && target->playable.isSeries() && !targetIsCollection;
    const QString targetTmdb = targetIsCollection
        ? (targetSrc ? confirmedTmdbTid(collectionFilmId(targetSrc->item, targetSrc->file)) : QString())
        : (target ? confirmedTmdbTid(target->m.tid) : QString());
    const auto targetEp = targetIsCollection ? std::nullopt : resolveEpisodePair(target, path);

    std::optional<QString> effCid = std::nullopt;
    if (targetIsCollection) {
        if (targetSrc) {
            const QString filmId = collectionFilmId(targetSrc->item, targetSrc->file);
            if (!filmId.isEmpty()) effCid = filmId;
        }
    } else {
        effCid = (cid && !cid->isEmpty()) ? cid : std::nullopt;
        if (!effCid && target) {
            if (const auto ai = target->m.acceptedAi(); ai && ai->canonicalId && !ai->canonicalId->isEmpty()) effCid = ai->canonicalId;
        }
    }

    std::optional<WatchInfo> best;
    // 1. Для фильма или части сборника проверяем допустимые источники (SameEdition) до раннего выхода для сериала.
    if (targetIsFilm) {
        const auto sources = filmSourcesOf(targetSrc->item, targetSrc->file, VersionGrouping::SameEdition);
        for (const auto &src : sources) {
            const QString srcKey = watchKey(src.item.m.id, src.file);
            if (srcKey == key) continue;
            const auto w = parseWatchInfoVal(m_sync.accountStore(S("watch")).get(srcKey));
            if (w && (!best || w->at > best->at)) best = w;
        }
    } else {
        // У сериала без распознанного номера серии подходит только прогресс самого файла.
        if (!targetEp && (targetIsSeries || (effCid && effCid->startsWith(QLatin1String("s:")))))
            return std::nullopt;

        // 1b. Поиск среди других версий (groupVersions) того же сериала / неизвестного фильма
        if (magId > 0 && !targetIsCollection) {
            const auto versions = versionsOf(magId);
            for (const auto &ver : versions) {
                if (ver.m.id == magId) continue;
                if (!compatibleTmdbTarget(targetTmdb, &ver)) continue;
                if (ver.playable.isMovie()) {
                    if (targetEp) continue;
                    const auto w = parseWatchInfoVal(m_sync.accountStore(S("watch")).get(watchKey(ver.m.id, ver.playable.file)));
                    if (w && (!best || w->at > best->at)) best = w;
                } else if (targetEp) {
                    for (const auto &s : ver.playable.seasons) {
                        if (s.season != targetEp->first) continue;
                        for (const auto &e : s.items) {
                            if (e.episode == targetEp->second) {
                                const auto w = parseWatchInfoVal(m_sync.accountStore(S("watch")).get(watchKey(ver.m.id, e.file)));
                                if (w && (!best || w->at > best->at)) best = w;
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Поиск по canonicalId (cid), включая прогресс с других устройств
    if (effCid && !effCid->isEmpty()) {
        const QString sameMagPrefix = magId > 0 ? QString::number(magId) + QLatin1Char('|') : QString();
        const QString targetEd = targetIsFilm ? effectiveFilmEdition(targetSrc->item, targetSrc->file) : QString();
        const QHash<QString, QString> all = m_sync.accountStore(S("watch")).all();
        for (auto it = all.cbegin(); it != all.cend(); ++it) {
            if (it.key() == key) continue;
            // Соседний файл в раздаче — другая серия или часть сборника.
            if (!sameMagPrefix.isEmpty() && it.key().startsWith(sameMagPrefix)) continue;
            const QStringList p = it.value().split(QLatin1Char('|'));
            if (p.size() < 4 || p[3] != *effCid) continue;
            const qint64 kMagId = before(it.key(), QLatin1Char('|')).toLongLong();
            const LibraryItem *cand = kMagId > 0 ? item(kMagId) : nullptr;
            if (targetIsFilm) {
                if (const auto candSrc = filmSource(it.key())) {
                    if (!ensureFilmSourceIndex().matches(targetSrc->item, targetSrc->file, candSrc->item, candSrc->file, VersionGrouping::SameEdition))
                        continue;
                } else if (cand) {
                    if (isCollection(cand->playable, &cand->m) || cand->playable.isSeries()) continue;
                    if (!compatibleTmdbTarget(targetTmdb, cand)) continue;
                    const QString candEd = cand->playable.isMovie() ? effectiveFilmEdition(*cand, cand->playable.file) : QString();
                    if (candEd != targetEd) continue;
                }
            } else {
                if (cand && isCollection(cand->playable, &cand->m)) continue;
                if (!compatibleTmdbTarget(targetTmdb, cand)) continue;
                const QString kPath = after(it.key(), QLatin1Char('|'));
                if (targetEp != resolveEpisodePair(cand, kPath)) continue;
            }
            bool ok = false;
            const qint64 pos = p[0].toLongLong(&ok);
            if (!ok) continue;
            const WatchInfo w{pos, p[1].toLongLong(), p[2].toLongLong()};
            if (!best || w.at > best->at) best = w;
        }
    }
    return best;
}

void Library::resetWatchProgress(const QString &tid, qint64 magnetId, const QString &fileKey,
                                 const QString &lastFileKey, int season, int episode, qint64 requestedAt) {
    const qint64 fileMagnet = before(fileKey, QLatin1Char('|')).toLongLong();
    const qint64 lastMagnet = before(lastFileKey, QLatin1Char('|')).toLongLong();
    const qint64 targetMagnet = magnetId > 0 ? magnetId : (fileMagnet > 0 ? fileMagnet : lastMagnet);
    const auto *selected = targetMagnet > 0 ? item(targetMagnet) : nullptr;
    const bool collection = selected && isCollection(selected->playable, &selected->m);
    const QString selectedTmdb = selected ? confirmedTmdbTid(selected->m.tid) : QString();
    const QString explicitTmdb = confirmedTmdbTid(tid);
    // При конфликте явного tid с известным элементом magnetId приоритет у подтверждённого ID самого элемента.
    const QString targetTmdb = !selectedTmdb.isEmpty() ? selectedTmdb : explicitTmdb;
    QSet<qint64> magnets;
    QSet<QString> cids;
    if (!collection) {
        if (magnetId > 0) magnets.insert(magnetId);
        if (lastMagnet > 0 && compatibleTmdbTarget(targetTmdb, item(lastMagnet))) magnets.insert(lastMagnet);
        for (const auto &version : versionsOf(targetMagnet))
            if (compatibleTmdbTarget(targetTmdb, &version)) magnets.insert(version.m.id);
        for (const auto &entry : m_items)
            if (!tid.isEmpty() && entry.m.tid == tid && !isCollection(entry.playable, &entry.m) && compatibleTmdbTarget(targetTmdb, &entry))
                magnets.insert(entry.m.id);
        for (const qint64 id : magnets) {
            if (const auto *entry = item(id)) {
                if (const auto ai = entry->m.acceptedAi(); ai && ai->canonicalId && !ai->canonicalId->isEmpty())
                    cids.insert(*ai->canonicalId);
            }
        }
        if (tid.startsWith(S("cid:"))) cids.insert(tid.mid(4));
    }

    bool changed = false;
    const auto entries = m_sync.accountStore(S("watch")).all();
    for (auto it = entries.cbegin(); it != entries.cend(); ++it) {
        const QString &key = it.key();
        const qint64 id = before(key, QLatin1Char('|')).toLongLong();
        const bool isExactFileKey = !fileKey.isEmpty() && key == fileKey;
        const bool isLastFileKey = !lastFileKey.isEmpty() && key == lastFileKey;
        if (!isExactFileKey) {
            const auto *entry = id > 0 ? item(id) : nullptr;
            if (isLastFileKey) {
                if (!compatibleTmdbTarget(targetTmdb, entry)) continue;
            } else {
                if (!magnets.contains(id) && !cids.contains(it.value().section(QLatin1Char('|'), 3, 3))) continue;
                if (entry && isCollection(entry->playable, &entry->m)) continue;
                if (!compatibleTmdbTarget(targetTmdb, entry)) continue;
                const int defaultSeason = (entry && entry->m.acceptedAi()) ? entry->m.acceptedAi()->season.value_or(1) : 1;
                const auto path = after(key, QLatin1Char('|'));
                if (episode >= 0 && resolveEpisodePair(entry, path, defaultSeason) != std::pair{season, episode})
                    continue;
            }
        }
        changed |= m_sync.resetLocalWatch(key, requestedAt);
    }
    if (changed) bump();
}

void Library::noteWatch(const QString &key, qint64 pos, qint64 len, const std::optional<QString> &cid, qint64 atMs,
                        std::optional<qint64> playbackPos, bool mirrored,
                        const std::optional<core::SubtitleState> &subState,
                        const std::optional<QString> &playId,
                        std::optional<qint64> seq) {
    const qint64 at = atMs > 0 ? atMs : QDateTime::currentMSecsSinceEpoch();
    std::optional<QString> effCid = (cid && !cid->isEmpty()) ? cid : std::nullopt;
    if (!effCid) {
        if (const auto src = filmSource(key)) {
            if (isCollection(src->item.playable, &src->item.m)) {
                const QString filmId = collectionFilmId(src->item, src->file);
                if (!filmId.isEmpty()) effCid = filmId;
            } else if (const auto ai = src->item.m.acceptedAi(); ai && ai->canonicalId && !ai->canonicalId->isEmpty()) {
                effCid = ai->canonicalId;
            }
        } else {
            const qint64 magId = before(key, QLatin1Char('|')).toLongLong();
            if (magId > 0) {
                if (const LibraryItem *it = item(magId); it && !isCollection(it->playable, &it->m)) {
                    if (const auto ai = it->m.acceptedAi(); ai && ai->canonicalId && !ai->canonicalId->isEmpty()) effCid = ai->canonicalId;
                }
            }
        }
    }
    m_sync.noteWatch(key, pos, std::max<qint64>(len, 0), at, effCid, playbackPos, mirrored, subState, playId, seq);
}

std::optional<std::pair<MFile, WatchInfo>> Library::lastWatched(const Magnet &m) const {
    std::optional<std::pair<MFile, WatchInfo>> best;
    for (const MFile &f : m.files) {
        if (f.isFolder) continue;
        const auto w = watchInfo(watchKey(m.id, f));
        if (!w || w->pos == 0) continue;
        if (!best || w->at > best->second.at) best = std::make_pair(f, *w);
    }
    return best;
}

QSet<qint64> Library::watchedSince(qint64 since) const {
    QSet<qint64> ids;
    const QHash<QString, QString> all = m_sync.accountStore(S("watch")).all();
    for (auto it = all.cbegin(); it != all.cend(); ++it) {
        // ключ «magnetId|путь», значение «pos|len|at»
        const qsizetype bar = it.key().indexOf(QLatin1Char('|'));
        if (bar <= 0) continue;
        bool ok = false;
        const qint64 id = QStringView(it.key()).left(bar).toLongLong(&ok);
        if (ok && it.value().section(QLatin1Char('|'), 2, 2).toLongLong() >= since) ids.insert(id);
    }
    return ids;
}

qint64 Library::continueHiddenAt(qint64 id) const { return m_sync.accountStore(S("continue_hidden")).get(QString::number(id)).value_or(QString()).toLongLong(); }

void Library::hideContinue(const QVariantList &ids) {
    const QString t = QString::number(now());
    for (const auto &v : ids) m_sync.accountStore(S("continue_hidden")).put(QString::number(v.toLongLong()), t);
    bump();
}

std::optional<QString> Library::lastEpisode(qint64 id) const { return m_sync.accountStore(S("last_episode")).get(QString::number(id)); }
void Library::saveEpisode(qint64 id, const QString &path) { m_sync.accountStore(S("last_episode")).put(QString::number(id), path); }

bool Library::hasFile(qint64 magnetId, const QString &path) const {
    for (const LibraryItem &it : m_items) {
        if (it.m.id != magnetId) continue;
        if (it.playable.isMovie()) return it.playable.file.path == path;
        for (const Season &s : it.playable.seasons)
            for (const Episode &e : s.items)
                if (e.file.path == path) return true;
        return false;
    }
    return false;
}

bool Library::hasMatchingFilm(const QString &key, const QString &canonicalId) const {
    const qint64 magnetId = key.section(QLatin1Char('|'), 0, 0).toLongLong();
    const QString path = key.section(QLatin1Char('|'), 1);
    if (magnetId > 0 && hasFile(magnetId, path)) return true;
    if (!canonicalId.isEmpty()) {
        for (const LibraryItem &it : m_items) {
            if (it.m.aiTitle && it.m.aiTitle->accepted() && it.m.aiTitle->canonicalId == canonicalId) return true;
        }
    }
    return false;
}

int Library::magnetStatusCode(qint64 magnetId) const {
    for (const LibraryItem &it : m_items)
        if (it.m.id == magnetId) return it.m.statusCode;
    return -1;
}

QString Library::magnetStatus(qint64 magnetId) const {
    for (const LibraryItem &it : m_items)
        if (it.m.id == magnetId) return it.m.status;
    return QString();
}

} // namespace suslik::app
