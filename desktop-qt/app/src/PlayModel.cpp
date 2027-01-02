#include "PlayModel.h"
#include "Library.h"
#include "party/Party.h"
#include "player/PlayerLog.h"

#include "suslik/core/ApiClient.h"
#include "suslik/core/MarkersDetector.h"
#include "suslik/core/Strings.h"
#include "suslik/core/TimeText.h"

#include <QJsonArray>
#include <QPointer>
#include <algorithm>

namespace suslik::app {

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }
QString num(qint64 v) { return QString::number(v); }
constexpr int PLAYLIST_MAX = 200; // предел сервера (website routes/mirror.js PLAYLIST_MAX_ITEMS)

QString fileName(const MFile &f) { return f.name.isEmpty() ? f.path.section(QLatin1Char('/'), -1) : f.name; }

bool isTmdbMovieTid(const QString &tid) {
    return tid.startsWith(QLatin1String("tmdb:movie:")) && Library::isTmdbTid(tid);
}

std::optional<QString> fileCanonicalId(const Library *lib, const LibraryItem &item, const MFile &file) {
    auto isSeriesId = [](const QString &id) {
        return id.startsWith(QLatin1String("s:"))
            || id.startsWith(QLatin1String("cid:s:"))
            || id.startsWith(QLatin1String("tmdb:tv:"));
    };
    auto reliableMovieId = [&](const QString &raw) -> QString {
        const QString s = raw.trimmed();
        if (s.isEmpty() || isSeriesId(s)) return {};
        if (s.startsWith(QLatin1String("tmdb:movie:")) || (s.startsWith(QLatin1String("cid:")) && !s.startsWith(QLatin1String("cid:s:"))))
            return s;
        return {};
    };
    if (isCollection(item.playable, &item.m)) {
        const QString filmId = lib ? lib->collectionFilmId(item, file) : reliableMovieId(file.tid);
        return (filmId.isEmpty() || isSeriesId(filmId)) ? std::nullopt : std::optional<QString>(filmId);
    }
    if (item.playable.isMovie()) {
        if (const auto *ai = item.m.acceptedAi(); ai && ai->canonicalId) {
            const QString cid = ai->canonicalId->trimmed();
            if (!cid.isEmpty() && !isSeriesId(cid)) return cid;
        }
        const QString tid = reliableMovieId(item.m.tid);
        return tid.isEmpty() ? std::nullopt : std::optional<QString>(tid);
    }
    const auto *ai = item.m.acceptedAi();
    if (!ai) return std::nullopt;
    return ai->canonicalId;
}

QString durationText(qint64 ms) {
    const int min = std::max<int>(1, int(ms / 60000));
    return min >= 60 ? tx(S("library.det_ch_min"), {{"h", num(min / 60)}, {"m", num(min % 60)}}) : tx(S("library.det_min"), {{"m", num(min)}});
}
} // namespace

PlayModel::PlayModel(QObject *parent) : QObject(parent) { m_status = tx(S("library.gotovim")); }

void PlayModel::setLibrary(Library *l) {
    if (m_lib) disconnect(m_lib, nullptr, this, nullptr);
    m_lib = l;
    if (m_lib) {
        connect(m_lib, &Library::versionChanged, this, [this] {
            fetchTid();
            emit changed();
        });
        connect(m_lib, &Library::heroReady, this, [this] {
            if (m_collection) fetchTid();
            emit changed();
        });
    }
}

const LibraryItem *PlayModel::item() const { return m_lib ? m_lib->item(m_id) : nullptr; }

QList<Episode> PlayModel::filmList() const {
    QList<Episode> out;
    if (const LibraryItem *it = item(); it && it->playable.isSeries())
        for (const Season &s : it->playable.seasons) out += s.items;
    return out;
}

void PlayModel::loadStandalone(const QVariantMap &entry) {
    ++m_gen;
    ++m_tidGeneration;
    m_tidKey.clear();
    m_id = 0;
    m_startPath.clear();
    m_mirror.reset();
    m_series = m_collection = m_loading = false;
    m_status.clear();
    m_standalone = entry;
    m_tid = entry.value(S("tid")).toString();
    emit changed();
}

void PlayModel::setSource(qint64 magnetId, const QString &path) {
    m_id = magnetId;
    m_startPath = path;
    m_fromStart = false;
    m_film = m_season = m_episode = 0;
    const LibraryItem *it = item();
    m_series = it && it->playable.isSeries() && !it->playable.seasons.isEmpty();
    m_collection = m_series && isCollection(it->playable, &it->m);
    if (m_series) {
        const auto films = filmList();
        for (int i = 0; i < films.size(); ++i)
            if (films[i].file.path == path) m_film = i;
        const auto &seasons = it->playable.seasons;
        for (int s = 0; s < seasons.size(); ++s)
            for (int e = 0; e < seasons[s].items.size(); ++e)
                if (seasons[s].items[e].file.path == path) { m_season = s; m_episode = e; }
    }
}

void PlayModel::load(qint64 magnetId, const QString &path) {
    m_standalone.clear();
    m_tidKey.clear();
    m_tid.clear();
    setSource(magnetId, path);
    if (const auto *it = item()) m_lib->heroFor(*it);
    fetch();
}

MFile PlayModel::currentFile() const {
    const LibraryItem *it = item();
    if (!it) return MFile{0, m_startPath.section(QLatin1Char('/'), -1), m_startPath};
    if (m_collection) {
        const auto films = filmList();
        if (!films.isEmpty()) return films[std::clamp(m_film, 0, int(films.size()) - 1)].file;
    }
    if (m_series && !it->playable.seasons.isEmpty()) {
        const auto &seasons = it->playable.seasons;
        const Season &s = seasons[std::clamp(m_season, 0, int(seasons.size()) - 1)];
        if (!s.items.isEmpty()) return s.items[std::clamp(m_episode, 0, int(s.items.size()) - 1)].file;
    }
    if (it->playable.isMovie()) return it->playable.file;
    for (const MFile &f : it->m.files)
        if (f.path == m_startPath) return f;
    return MFile{};
}

void PlayModel::setFilmIndex(int i) {
    if (i == m_film) return;
    m_film = i; m_fromStart = false;
    fetch();
}

int PlayModel::seasonNumber() const {
    if (standalone() && episodeNumber() >= 0) {
        const auto season = m_standalone.value(S("s"));
        return season.isNull() ? 1 : season.toInt();
    }
    const auto *v = item();
    if (kind() != 1 || !v || m_season < 0 || m_season >= v->playable.seasons.size()) return -1;
    return v->playable.seasons[m_season].season;
}

int PlayModel::episodeNumber() const {
    if (standalone()) {
        const auto episode = m_standalone.value(S("e"));
        return episode.isNull() ? -1 : episode.toInt();
    }
    if (seasonNumber() < 0) return -1;
    return item()->playable.seasons[m_season].items.value(m_episode).episode;
}

// Индекс в карточке общий, m_season — индекс внутри текущей раздачи.
int PlayModel::seasonIndex() const {
    const int number = seasonNumber();
    if (number < 0) return m_season;
    const auto options = seriesSeasons(m_lib->versionsOf(m_id));
    for (int i = 0; i < options.size(); ++i)
        if (options[i].number == number) return i;
    return -1;
}

void PlayModel::setSeasonIndex(int i) {
    if (kind() != 1 || !m_lib) return;
    const auto options = seriesSeasons(m_lib->versionsOf(m_id));
    if (i < 0 || i >= options.size() || options[i].number == seasonNumber()) return;
    const auto &s = options[i];
    const auto id = m_lib->seasonVersion(s);
    load(id, s.sources.value(id).items.first().file.path);
}

void PlayModel::chooseQuality(qint64 id) {
    if (kind() != 1 || !m_lib) return;
    const auto options = seriesSeasons(m_lib->versionsOf(m_id));
    for (const auto &s : options) {
        if (s.number != seasonNumber()) continue;
        if (const auto *e = s.episodeFor(id, episodeNumber())) {
            m_lib->saveSeasonVersion(id, s.number);
            if (id != m_id) load(id, e->file.path);
        }
        return;
    }
}

void PlayModel::setEpisodeIndex(int i) {
    if (i == m_episode) return;
    m_episode = i; m_fromStart = false;
    fetch();
}

PlayModel::FilmInfo PlayModel::filmInfo(const Episode &ep, int index) const {
    const LibraryItem *it = item();
    const auto hero = it ? m_lib->heroFor(*it, 0, &ep.file) : std::nullopt;
    QString title = it ? Library::collectionTitle(*it, ep.file, hero) : cleanCollectionFilmTitle(fileName(ep.file));
    if (title.isEmpty()) title = tx(S("library.film_p"), {{"p", num(index + 1)}});
    const auto w = m_lib ? m_lib->watchInfo(watchKey(m_id, ep.file)) : std::nullopt;
    const auto year = ep.file.meta.year ? ep.file.meta.year : extractYear(fileName(ep.file));
    const qint64 runtime = hero ? hero->details.value(S("runtime")).toLongLong() : 0;
    const qint64 duration = w && w->len > 0 ? w->len : runtime * 60000;
    QStringList details;
    if (ep.file.meta.source == QLatin1String("ai") && year) details << num(*year);
    else if (hero && !hero->year.isEmpty()) details << hero->year;
    else if (year) details << num(*year);
    if (duration > 0) details << clockText(duration);
    return {title, details.join(S(" • ")), hero ? hero->poster : QString()};
}

QString PlayModel::currentTitle() const {
    if (standalone()) return m_standalone.value(S("title")).toString();
    const LibraryItem *it = item();
    const QString base = it ? it->baseTitle : m_startPath.section(QLatin1Char('/'), -1);
    if (m_collection) {
        const auto films = filmList();
        if (films.isEmpty()) return base;
        const int i = std::clamp(m_film, 0, int(films.size()) - 1);
        return filmInfo(films[i], i).title;
    }
    // раздачу удалили или пересобрали (m_series — от прошлого load): привязки окна пересчитываются и после этого
    if (m_series && it && !it->playable.seasons.isEmpty()) {
        const auto &seasons = it->playable.seasons;
        const Season &s = seasons[std::clamp(m_season, 0, int(seasons.size()) - 1)];
        if (!s.items.isEmpty()) {
            const Episode &e = s.items[std::clamp(m_episode, 0, int(s.items.size()) - 1)];
            return base + S(" • S%1E%2").arg(s.season, 2, 10, QLatin1Char('0')).arg(e.episode, 2, 10, QLatin1Char('0'));
        }
    }
    return base;
}

QString PlayModel::heading() const {
    const LibraryItem *it = item();
    return it ? m_lib->playbackTitleOf(*it) : currentTitle();
}

QString PlayModel::poster() const {
    if (standalone()) return m_standalone.value(S("poster")).toString();
    const LibraryItem *it = item();
    if (it && !m_collection && Library::isTmdbTid(it->m.tid)) {
        const auto hero = m_lib->heroFor(*it);
        return hero ? hero->poster : QString();
    }
    if (it && m_collection) return m_lib->displayPosterPath(*it);
    return it ? m_lib->posterPath(it->posterQueries, it->m.id) : QString();
}

QString PlayModel::currentWatchKey() const {
    const auto file = currentFile();
    return m_id > 0 && !file.path.isEmpty() ? watchKey(m_id, file) : QString();
}

std::optional<WatchInfo> PlayModel::watch() const {
    return (m_lib && m_id > 0) ? m_lib->watchInfoWithFallback(watchKey(m_id, currentFile())) : std::nullopt;
}

QStringList PlayModel::chips() const {
    if (standalone()) {
        const QString year = m_standalone.value(S("year")).toString();
        return year.isEmpty() ? QStringList{} : QStringList{year};
    }
    const LibraryItem *it = item();
    QStringList out;
    const auto hero = it ? m_lib->heroFor(*it) : std::nullopt;
    if (hero && !hero->year.isEmpty()) out << hero->year;
    else if (it) {
        const bool exact = !m_collection && Library::isTmdbTid(it->m.tid);
        const QString year = exact ? QString() : m_lib->yearOf(*it);
        if (!year.isEmpty()) out << year;
    }
    if (it) out << m_lib->typeLabel(*it);
    if (const auto w = watch(); w && w->len > 0) out << durationText(w->len);
    return out;
}

QString PlayModel::rating() const {
    if (standalone()) {
        const double score = m_standalone.value(S("tmdbRating")).toDouble();
        return score > 0 ? QString::number(score, 'f', 1) : QString();
    }
    const LibraryItem *it = item();
    const auto hero = it ? m_lib->heroFor(*it) : std::nullopt;
    return hero && hero->rating > 0 ? QString::asprintf("%.1f", hero->rating) : QString();
}

QString PlayModel::overview() const {
    const LibraryItem *it = item();
    const auto hero = it ? m_lib->heroFor(*it) : std::nullopt;
    return hero ? hero->overview : QString();
}

QString PlayModel::collectionLine() const {
    const LibraryItem *it = item();
    if (!m_collection || !it) return {};
    const auto films = filmList();
    const QString kindName = tx(collectionKindTrKey(collectionKind(int(films.size()), it->m.name)));
    QList<int> years;
    for (const Episode &e : films)
        if (const auto y = extractYear(fileName(e.file))) years << *y;
    QString range;
    if (!years.isEmpty()) {
        const int lo = *std::min_element(years.begin(), years.end()), hi = *std::max_element(years.begin(), years.end());
        range = lo == hi ? S(" • %1").arg(lo) : S(" • %1–%2").arg(lo).arg(hi);
    }
    return kindName + S(" • ") + filmCountRu(int(films.size())) + range;
}

QString PlayModel::collectionHint() const {
    const LibraryItem *it = item();
    if (!m_collection || !it) return {};
    const QString kindName = tx(collectionKindTrKey(collectionKind(int(filmList().size()), it->m.name)));
    return tx(S("library.naydena_p_vyberite_film"), {{"p", kindName.toLower()}});
}

QVariantList PlayModel::films() const {
    QVariantList out;
    const auto list = filmList();
    for (int i = 0; i < list.size(); ++i) {
        const auto [title, details, poster] = filmInfo(list[i], i);
        out << QVariantMap{{S("title"), title}, {S("details"), details}, {S("poster"), poster}};
    }
    return out;
}

QStringList PlayModel::seasons() const {
    QStringList out;
    if (m_lib && kind() == 1)
        for (const auto &s : seriesSeasons(m_lib->versionsOf(m_id)))
            out << (s.number == 0 ? tx(S("library.spec_materialy")) : tx(S("library.season_sezon"), {{"season", num(s.number)}}));
    return out;
}

QString PlayModel::seasonValue() const {
    const LibraryItem *it = item();
    if (!it || !m_series || it->playable.seasons.isEmpty()) return {};
    const Season &s = it->playable.seasons[std::clamp(m_season, 0, int(it->playable.seasons.size()) - 1)];
    return s.season == 0 ? tx(S("library.spec")) : tx(S("library.season_sezon"), {{"season", num(s.season)}});
}

QStringList PlayModel::episodes() const {
    QStringList out;
    const LibraryItem *it = item();
    if (!it || !m_series || it->playable.seasons.isEmpty()) return out;
    const Season &s = it->playable.seasons[std::clamp(m_season, 0, int(it->playable.seasons.size()) - 1)];
    for (const Episode &e : s.items)
        out << (e.title ? S("%1. %2").arg(e.episode).arg(*e.title) : tx(S("library.episode_seriya"), {{"episode", num(e.episode)}}));
    return out;
}

QString PlayModel::episodeValue() const {
    const LibraryItem *it = item();
    if (!it || !m_series || it->playable.seasons.isEmpty()) return {};
    const Season &s = it->playable.seasons[std::clamp(m_season, 0, int(it->playable.seasons.size()) - 1)];
    if (s.items.isEmpty()) return {};
    return tx(S("library.episode_seriya"), {{"episode", num(s.items[std::clamp(m_episode, 0, int(s.items.size()) - 1)].episode)}});
}

QString PlayModel::resumeLabel() const {
    const auto time = resumeTime();
    return time.isEmpty() ? QString() : tx(m_collection ? S("library.s_p") : S("library.det_s_p"), {{"p", time}});
}

QString PlayModel::resumeTime() const {
    const auto w = watch();
    if (!w || w->watched() || w->pos < 5000) return {};
    return clockText(w->pos);
}

double PlayModel::resumeFraction() const {
    const auto w = watch();
    return w ? double(w->fraction()) : 0.0;
}

QString PlayModel::status() const {
    QString s = (m_mirror && !m_loading) ? tx(S("library.det_mozhno_smotret")) : m_status;
    if (!m_audio.isEmpty()) s += tx(S("library.ozvuchek_size"), {{"size", num(m_audio.size())}});
    if (!m_subs.isEmpty()) s += tx(S("library.subtitrov_size"), {{"size", num(m_subs.size())}});
    return s;
}

bool PlayModel::mine() const { const LibraryItem *it = item(); return it && it->m.mine; }
bool PlayModel::favorite() const { const LibraryItem *it = item(); return it && it->m.favorite; }
void PlayModel::toggleMine() { if (const LibraryItem *it = item()) m_lib->setMine(m_id, !it->m.mine); }
void PlayModel::toggleFavorite() { if (const LibraryItem *it = item()) m_lib->setFavorite(m_id, !it->m.favorite); }

bool PlayModel::hasMultipleVersions() const {
    return versionIds().size() > 1;
}

QString PlayModel::versionLabel() const {
    if (!m_lib || m_id <= 0) return {};
    const LibraryItem *it = item();
    if (!it) return {};
    const MFile cur = currentFile();
    const auto pv = m_lib->variantFor(*it, cur);
    if (!pv.label.isEmpty()) return pv.label;
    return versionLine(*it);
}

QString PlayModel::versionTitle() const {
    const LibraryItem *it = item();
    return it ? it->baseTitle : currentTitle();
}

QVariantList PlayModel::versionIds() const {
    QVariantList out;
    if (!m_lib) return out;
    const auto versions = m_lib->versionsOf(m_id, VersionGrouping::AllMovieEditions);
    if (kind() == 1) {
        for (const auto &s : seriesSeasons(versions))
            if (s.number == seasonNumber())
                for (auto id : s.ids) out << id;
    } else {
        for (const auto &v : versions) out << v.m.id;
    }
    return out;
}

// Очередь плеера: весь сериал (все сезоны) или сборник — со ссылками, чтобы «предыдущая» и «следующая» шли через сезоны;
// сервер берёт до PLAYLIST_MAX пунктов — у длинного сериала столько вокруг этой серии.
QList<MFile> PlayModel::queueFiles() const {
    QList<MFile> all;
    if (const LibraryItem *it = item(); it && m_series)
        for (const Season &s : it->playable.seasons)
            for (const Episode &e : s.items)
                if (e.file.link) all << e.file;
    const QString cur = currentFile().path;
    int at = -1;
    for (int i = 0; i < all.size(); ++i)
        if (all[i].path == cur) at = i;
    if (all.size() <= PLAYLIST_MAX || at < 0) return all.mid(0, PLAYLIST_MAX);
    const int from = std::clamp(at - PLAYLIST_MAX / 2, 0, int(all.size()) - PLAYLIST_MAX);
    return all.mid(from, PLAYLIST_MAX);
}

void PlayModel::fetchTid() {
    const auto *release = item();
    if (!release || !m_lib) return;
    const auto file = currentFile();
    const QString partQuery = m_collection ? (file.path.isEmpty() ? fileName(file) : file.path) : QString();
    const QString localTid = m_collection ? m_lib->collectionFilmId(*release, file) : release->m.tid;
    const QString movieTid = m_collection && isTmdbMovieTid(localTid) ? localTid : QString();
    const QString key = QString::number(m_id) + S("|")
        + (m_collection ? partQuery + S("|") + movieTid : release->m.tid)
        + (m_series && !m_collection ? S("|") + QString::number(seasonNumber()) : QString());
    if (m_tidKey == key) return;
    m_tidKey = key;
    const auto generation = ++m_tidGeneration;
    if (m_collection ? !movieTid.isEmpty() : Library::isTmdbTid(localTid)) {
        m_tid = m_collection ? movieTid : localTid;
        lookupVersionTids();
        emit changed();
        return;
    }
    m_tid = m_collection ? QString() : release->m.tid;
    const QString query = m_collection ? partQuery : release->posterQueries.value(0, release->baseTitle);
    m_lib->lookupWatchTitle(m_id, query, m_series && !m_collection, m_collection,
        [self = QPointer(this), generation](const QString &tid) {
            if (!self || generation != self->m_tidGeneration || self->m_tid == tid) return;
            self->m_tid = tid;
            self->lookupVersionTids();
            emit self->changed();
        });
    emit changed();
}

void PlayModel::lookupVersionTids() {
    if (!m_lib || m_collection || !Library::isTmdbTid(m_tid)) return;
    const auto versions = m_lib->versionsOf(m_id);
    const int season = seasonNumber();
    for (const auto &version : versions) {
        if (version.m.id == m_id || Library::isTmdbTid(version.m.tid)) continue;
        if (m_series && std::none_of(version.playable.seasons.cbegin(), version.playable.seasons.cend(),
                [season](const Season &s) { return s.season == season && !s.items.isEmpty(); })) continue;
        const QString query = version.posterQueries.value(0, version.baseTitle);
        m_lib->lookupWatchTitle(version.m.id, query, m_series, false, [](const QString &) {});
    }
}

void PlayModel::fetch() {
    const int gen = ++m_gen;
    m_loading = true;
    m_mirror.reset();
    m_subs.clear(); m_audio.clear(); m_sidePaths.clear();
    m_status = tx(S("library.gotovim"));
    fetchTid();
    if (m_gen != gen) return;
    emit changed();
    if (m_gen != gen) return;
    const MFile file = currentFile();
    const LibraryItem *it = item();
    if (!m_lib || !file.link) {
        m_status = tx(S("library.ssylka_na_fayl_esche"));
        m_loading = false;
        emit changed();
        return;
    }
    auto fileEntry = [](const MFile &f) {
        return QJsonObject{{S("link"), *f.link}, {S("name"), fileName(f)}};
    };
    auto fileEntries = [fileEntry](const QList<MFile> &files) {
        QJsonArray entries;
        for (const MFile &f : files) entries.append(fileEntry(f));
        return entries;
    };
    QList<MFile> subs, audio;
    if (it) { subs = subtitlesFor(it->m, file); audio = externalAudioFor(it->m, file); }
    subs.erase(std::remove_if(subs.begin(), subs.end(), [](const MFile &f) { return !f.link; }), subs.end());
    audio.erase(std::remove_if(audio.begin(), audio.end(), [](const MFile &f) { return !f.link; }), audio.end());

    QPointer<PlayModel> self(this);
    ApiClient *api = &m_lib->api();
    const QJsonObject body{{S("video"), fileEntry(file)},
                           {S("audio"), fileEntries(audio)},
                           {S("subtitles"), fileEntries(subs)}};
    api->post(S("/api/file/mirror-urls"), body, [self, gen, subs, audio](const ApiResult &r) {
        if (!self || self->m_gen != gen) return;
        const QString url = r.ok() ? r.json.value(S("url")).toString() : QString();
        const auto mirror = url.isEmpty() ? std::nullopt : std::optional<QString>(url);
        auto collect = [self](const QJsonArray &urls, const QList<MFile> &files, QStringList &out) {
            for (qsizetype i = 0; i < files.size() && i < urls.size(); ++i) {
                const QString u = urls.at(i).toString();
                if (u.isEmpty()) continue;
                out << u;
                self->m_sidePaths.insert(u, files[i].path);
            }
        };
        if (mirror) {
            collect(r.json.value(S("subtitles")).toArray(), subs, self->m_subs);
            collect(r.json.value(S("audio")).toArray(), audio, self->m_audio);
        } else {
            PlayerLog::apiError(S("POST /api/file/mirror-urls"), r, S("missing video URL"));
        }
        self->m_mirror = mirror;
        self->m_loading = false;
        self->m_status = mirror ? tx(S("library.mozhno_smotret")) : tx(S("library.ne_udalos_otkryt"));
        emit self->changed();
    });
    m_lib->saveEpisode(m_id, file.path);
}

Presence PlayModel::presenceOf(const MFile &f) const {
    const LibraryItem *it = item();
    const QString base = it ? m_lib->titleOf(*it) : currentTitle();
    if (m_collection) {
        const auto films = filmList();
        for (int i = 0; i < films.size(); ++i)
            if (films[i].file.path == f.path) {
                const QString t = filmInfo(films[i], i).title;
                return {t.trimmed().isEmpty() ? base : t, std::nullopt};
            }
        return {base, std::nullopt};
    }
    if (it && m_series)
        for (const Season &s : it->playable.seasons)
            for (const Episode &e : s.items)
                if (e.file.path == f.path)
                    return {base, s.season == 0 ? tx(S("discord.specvypusk"), {{"e", num(e.episode)}})
                                                : tx(S("discord.sezon_seriya"), {{"s", num(s.season)}, {"e", num(e.episode)}})};
    return {base, std::nullopt};
}

// Заставка и титры из открытых баз (/api/markers): серия — по оригинальному названию (принятому ИИ, иначе раздачи)
// и названию медиатеки; фильм сборника или фильм — по имени и году.
std::optional<MarkerQuery> PlayModel::markerQueryOf(const MFile &f) const {
    const LibraryItem *it = item();
    if (!it) return std::nullopt;
    if (m_collection) {
        for (const Episode &e : filmList())
            if (e.file.path == f.path) return MarkerQuery{MarkersDetector::filmTitle(fileName(f), e.title), std::nullopt, std::nullopt, std::nullopt};
        return std::nullopt;
    }
    const QString original = it->m.acceptedAi() && it->m.aiTitle->original && !it->m.aiTitle->original->trimmed().isEmpty()
                                 ? *it->m.aiTitle->original : cleanTitle(it->m.name);
    const QString libTitle = m_lib->titleOf(*it);
    if (m_series) {
        for (const Season &s : it->playable.seasons)
            for (const Episode &e : s.items)
                if (e.file.path == f.path) return MarkerQuery{original, libTitle, s.season, e.episode};
        return std::nullopt;
    }
    const QString lt = libTitle.trimmed().isEmpty() ? original : libTitle;
    const auto withYear = MarkersDetector::filmTitle(f.name.isEmpty() ? it->m.name : f.name, lt);
    return MarkerQuery{withYear.value_or(original), lt, std::nullopt, std::nullopt};
}

void PlayModel::play() {
    if (!canWatch()) return;
    const LibraryItem *it = item();
    const MFile cur = currentFile();
    PlayRequest r;
    r.url = *m_mirror;
    r.title = currentTitle();
    r.subUrls = m_subs;
    r.audioUrls = m_audio;
    r.sidePaths = m_sidePaths;
    r.magnetId = m_id;
    r.tid = m_tid;
    r.series = m_series && !m_collection;
    r.fromStart = m_fromStart;
    r.collection = m_collection;
    r.startMs = m_startMs;
    if (it) {
        r.posterQueries = it->posterQueries;
        r.canonicalId = fileCanonicalId(m_lib, *it, cur);
        r.seriesTitle = it->baseTitle;
    }
    r.queue = queueFiles();
    if (std::none_of(r.queue.cbegin(), r.queue.cend(), [&cur](const MFile &f) { return f.path == cur.path; }))
        r.queue = {cur};
    for (int i = 0; i < r.queue.size(); ++i) {
        const MFile &f = r.queue[i];
        if (f.path == cur.path) r.startIndex = i;
        r.watchKeys << watchKey(m_id, f);
        r.presence << presenceOf(f);
        r.markerQueries << markerQueryOf(f).value_or(MarkerQuery{});
    }
    r.variants = partyVariants(cur);
    r.activeVariantKey = core::watchKey(m_id, cur);

    m_request = r;
    emit playRequested();
}

QList<core::PartyVariant> PlayModel::partyVariants(const MFile &cur) const {
    const LibraryItem *it = item();
    QList<core::PartyVariant> vars;
    if (m_lib && it) {
        if (m_collection || it->playable.isMovie()) {
            const auto sources = m_lib->filmSourcesOf(*it, cur, VersionGrouping::SameEdition);
            for (const auto &src : sources) {
                vars << m_lib->variantFor(src.item, src.file);
            }
        } else {
            const auto versions = m_lib->versionsOf(m_id);
            for (const auto &ver : versions) {
                core::MFile vFile;
                if (ver.m.id == m_id) {
                    vFile = cur;
                } else if (m_series) {
                    int curSeasonNum = -1, curEpNum = -1;
                    if (m_season >= 0 && m_season < it->playable.seasons.size()) {
                        const auto &s = it->playable.seasons[m_season];
                        curSeasonNum = s.season;
                        if (m_episode >= 0 && m_episode < s.items.size()) curEpNum = s.items[m_episode].episode;
                    }
                    for (const auto &s : ver.playable.seasons) {
                        if (s.season == curSeasonNum) {
                            for (const auto &e : s.items) {
                                if (e.episode == curEpNum && !e.file.path.isEmpty()) { vFile = e.file; break; }
                            }
                        }
                        if (!vFile.path.isEmpty()) break;
                    }
                }
                if (!vFile.path.isEmpty()) vars << m_lib->variantFor(ver, vFile);
            }
        }
    }
    if (vars.isEmpty() && it && m_lib) {
        vars << m_lib->variantFor(*it, cur);
    }
    std::stable_sort(vars.begin(), vars.end(), [](const auto &a, const auto &b) { return a.score > b.score; });
    return vars;
}

bool PlayModel::canSelectFilm() const {
    return item() && !currentFile().path.isEmpty();
}

QString PlayModel::roomTitle(const MFile &file) const {
    const Presence p = presenceOf(file);
    return p.episode ? p.title + S(" · ") + *p.episode : p.title;
}

core::PartyFileRef PlayModel::roomFile(const MFile &file) const {
    const auto *it = item();
    core::PartyFileRef ref{watchKey(m_id, file), roomTitle(file)};
    ref.canonicalId = fileCanonicalId(m_lib, *it, file);
    if (isCollection(it->playable, &it->m) || it->playable.isMovie()) {
        const QString ed = core::effectiveFilmEdition(*it, file);
        ref.edition = ed.isEmpty() ? S("default") : ed;
    } else {
        const auto ai = it->m.acceptedAi();
        const auto edition = ai && ai->edition && !ai->edition->isEmpty() && *ai->edition != S("default")
            ? *ai->edition : core::parseEdition(it->m.name);
        if (!edition.isEmpty() && edition != S("default")) ref.edition = edition;
    }
    ref.variants = partyVariants(file);
    return ref;
}

bool PlayModel::selectFilm() {
    auto *party = Party::instance();
    if (!party || !party->canControl() || !canSelectFilm()) return false;
    const auto progress = m_fromStart ? std::nullopt : watch();
    party->selectFilm(roomFile(currentFile()), progress && !progress->watched() && progress->pos >= 5000 ? progress->pos : 0);
    return true;
}

void PlayModel::suggestFilm() {
    auto *party = Party::instance();
    if (!party || !party->inRoom() || !canSelectFilm()) return;
    const auto *it = item();
    const auto file = currentFile();
    QString image;
    int year = m_lib->yearOf(*it).toInt();
    if (m_collection) {
        const auto choice = films().value(m_film).toMap();
        const auto filmPoster = choice.value(S("poster")).toString();
        image = !filmPoster.isEmpty() ? filmPoster : m_lib->ownPosterPath(*it);
        year = extractYear(fileName(file)).value_or(0);
    } else {
        image = poster();
    }
    party->suggest(watchKey(m_id, file), roomTitle(file),
                   fileCanonicalId(m_lib, *it, file).value_or(QString()), image, year);
}

bool PlayModel::watchTogether(qint64 magnetId, const QString &path) {
    auto *party = Party::instance();
    if (!party || party->busy() || path.isEmpty()) return false;

    // Для комнаты нужны метаданные файла, ссылки для плеера пока не запрашиваем.
    PlayModel selection;
    selection.setLibrary(m_lib);
    selection.setSource(magnetId, path);
    const auto file = selection.currentFile();
    if (!selection.item() || file.path != path) return false;

    if (party->canControl()) return selection.selectFilm();
    if (party->inRoom()) selection.suggestFilm();
    else party->create(selection.roomFile(file));
    return true;
}

void PlayModel::playAt(qint64 startMs) {
    if (!canWatch()) return;
    m_fromStart = false;
    m_startMs = std::max<qint64>(0, startMs);
    play();
    m_startMs.reset();
}

} // namespace suslik::app
