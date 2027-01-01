#include "LibraryPage.h"

#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"

#include <QDateTime>
#include <QRegularExpression>
#include <algorithm>
#include <cmath>

namespace suslik::app {

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }
constexpr int PAGE_ROWS = 3; // страница — столько рядов постеров

QString versionsWord(int n) {
    return tx(S(n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14) ? "library.versii_2" : "library.versiy_5"), {{"n", QString::number(n)}});
}

QString plural(int n, const QString &one, const QString &few, const QString &many) {
    const int t = n % 100, u = n % 10;
    return QString::number(n) + QLatin1Char(' ') + (t >= 11 && t <= 14 ? many : u == 1 ? one : (u >= 2 && u <= 4) ? few : many);
}

/// Что открыть для этого файла: фильм или серия с остальными сериями сезона. Есть ли такой файл.
bool hasTarget(const LibraryItem &item, const QString &path) {
    if (item.playable.isMovie()) return item.playable.file.path == path;
    for (const Season &s : item.playable.seasons)
        for (const Episode &e : s.items)
            if (e.file.path == path) return true;
    return false;
}

std::optional<MFile> nextEpisode(const Playable &p, const MFile &file) {
    QList<Episode> all;
    for (const Season &s : p.seasons) all += s.items;
    for (int i = 0; i + 1 < all.size(); ++i)
        if (all[i].file.path == file.path) return all[i + 1].file;
    return std::nullopt;
}

QString filmSub(const LibraryItem &item, const MFile &file, QString title = {}) {
    const auto films = collectionFilms(item);
    int idx = -1;
    for (int i = 0; i < films.size(); ++i)
        if (films[i].file.path == file.path) idx = i;
    if (title.isEmpty()) title = collectionFileTitle(item.m, file, item.baseTitle);
    return films.size() > 1 && idx >= 0 ? tx(S("library.film_p"), {{"p", QString::number(idx + 1)}}) + S(" · ") + title : title;
}

/// Подпись серии или фильма сборника (episodeLabel без названия).
QString targetLabel(const LibraryItem &item, const MFile &file) {
    if (item.playable.isSeries())
        for (const Season &s : item.playable.seasons)
            for (const Episode &e : s.items)
                if (e.file.path == file.path) return episodeLabel(item.baseTitle, s, e);
    return item.baseTitle;
}

QString seasonChip(const Season &s) {
    return (s.season == 0 ? tx(S("library.specvypuski")) : tx(S("library.sezon_season"), {{"season", QString::number(s.season)}})) + S(" • ") +
           plural(int(s.items.size()), tx(S("common.plural_seriya_1")), tx(S("common.plural_seriya_2")), tx(S("common.plural_seriya_5")));
}
} // namespace

std::pair<QString, QString> itemSpecs(
    const LibraryItem &item,
    const std::optional<QString> &media,
    const std::optional<core::PartyVariant> &serverProf,
    const std::pair<int, int> &dims
) {
    const QString name = item.m.name.toLower();
    const QString str = media.value_or(QString()).toLower();
    auto has = [&](const char *a) { return str.contains(S(a)); };
    auto hasN = [&](const char *a) { return name.contains(S(a)); };

    QString quality;
    if (serverProf.has_value() && !serverProf->quality.isEmpty()) {
        quality = serverProf->quality;
    } else if (dims.first > 0 || dims.second > 0) {
        if (dims.first >= 3000 || dims.second >= 1600) quality = S("4K");
        else if (dims.first >= 1600 || dims.second >= 900) quality = S("1080p");
        else if (dims.first >= 1100 || dims.second >= 600) quality = S("720p");
        else quality = S("480p");
    } else if (has("3840") || has("2160") || hasN("2160p") || hasN("4k") || hasN("uhd")) {
        quality = S("4K");
    } else if (has("1920") || has("1080") || hasN("1080p") || hasN("1080i")) {
        quality = S("1080p");
    } else if (has("1280") || has("720") || hasN("720p")) {
        quality = S("720p");
    } else if (has("720x480") || has("720x576") || hasN("480p") || hasN("576p") || hasN("dvd")) {
        quality = S("480p");
    }

    QString codec;
    if (has("av1") || hasN("av1")) codec = S("AV1");
    else if (has("hevc") || has("h.265") || has("h265") || hasN("x265") || hasN("hevc") || hasN("h265") || hasN("h.265")) codec = S("H265");
    else if (has("avc") || has("h.264") || has("h264") || hasN("x264") || hasN("h264") || hasN("h.264")) codec = S("H264");
    else if (quality == QLatin1String("4K")) codec = S("H265");

    static const QRegularExpression fpsRe(S("(\\d+(\\.\\d+)?)\\s*fps"));
    auto fm = fpsRe.match(str);
    if (!fm.hasMatch()) fm = fpsRe.match(name);
    const QString fps = fm.hasMatch() ? fm.captured(0) : QString();

    QStringList p1;
    if (!quality.isEmpty()) p1 << quality;
    if (!codec.isEmpty()) p1 << codec;
    if (!fps.isEmpty()) p1 << fps;

    static const QRegularExpression brRe(S("(\\d+(\\.\\d+)?)\\s*мбит/с"));
    const auto bm = brRe.match(str);
    QString bitrate;
    if (bm.hasMatch()) bitrate = bm.captured(0);
    else if (serverProf.has_value() && serverProf->bitrate > 0) {
        bitrate = QString::number(serverProf->bitrate, 'f', 1) + S(" Мбит/с");
    } else if (item.m.size > 0) {
        const double approx = std::clamp(item.m.size * 8.0 / (7200.0 * 1000000.0), 8.0, 75.0);
        bitrate = QString::asprintf(tx(S("library.f_mbit_s")).toUtf8().constData(), approx);
    } else bitrate = tx(S("library.mbit_s_2"));

    QStringList p2;
    if (!bitrate.isEmpty()) p2 << bitrate;
    if (item.m.size > 0) p2 << formatBytes(item.m.size);

    return {p1.join(S(" • ")), p2.join(S(" • "))};
}

QStringList collapseTags(const QStringList &all) {
    QStringList out;
    bool dolby = false, hdr = false, dts = false;
    for (const QString &t : all) {
        dolby = dolby || t.startsWith(QLatin1String("Dolby"));
        hdr = hdr || t == QLatin1String("HDR");
        dts = dts || t.startsWith(QLatin1String("DTS"));
    }
    if (dolby) out << S("Dolby Vision");
    else if (hdr) out << S("HDR");
    if (dts) out << S("DTS");
    return out;
}

int LibraryTiles::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : int(m_tiles.size());
}

QVariant LibraryTiles::data(const QModelIndex &index, int role) const {
    if (role != TileRole || !checkIndex(index, CheckIndexOption::IndexIsValid)) return {};
    return m_tiles.at(index.row());
}

QHash<int, QByteArray> LibraryTiles::roleNames() const {
    return {{TileRole, "film"}};
}

void LibraryTiles::update(QList<QVariantMap> tiles) {
    const auto idOf = [](const QVariantMap &tile) { return tile.value(S("id")).toLongLong(); };
    QSet<qint64> ids;
    for (const auto &tile : std::as_const(tiles)) ids.insert(idOf(tile));
    for (int row = int(m_tiles.size()) - 1; row >= 0; --row) {
        if (ids.contains(idOf(m_tiles[row]))) continue;
        beginRemoveRows({}, row, row);
        m_tiles.removeAt(row);
        endRemoveRows();
    }

    for (int row = 0; row < tiles.size(); ++row) {
        const auto id = idOf(tiles[row]);
        int old = row;
        while (old < m_tiles.size() && idOf(m_tiles[old]) != id) ++old;
        if (old == m_tiles.size()) {
            beginInsertRows({}, row, row);
            m_tiles.insert(row, std::move(tiles[row]));
            endInsertRows();
        } else {
            if (old != row) {
                beginMoveRows({}, old, old, {}, row);
                m_tiles.move(old, row);
                endMoveRows();
            }
            if (m_tiles[row] != tiles[row]) {
                m_tiles[row] = std::move(tiles[row]);
                emit dataChanged(index(row), index(row), {TileRole});
            }
        }
    }
}

LibraryPage::LibraryPage(QObject *parent) : QObject(parent), m_tiles(this) {}

void LibraryPage::setLibrary(Library *l) {
    if (m_lib == l) return;
    if (m_lib) disconnect(m_lib, nullptr, this, nullptr);
    m_lib = l;
    if (m_lib) {
        connect(m_lib, &Library::versionChanged, this, &LibraryPage::changed);
        connect(m_lib, &Library::visualChanged, this, &LibraryPage::refreshVisibleVisuals);
        connect(m_lib, &Library::structuralSnapshotPublished, this, [this](bool automatic) {
            if (automatic) {
                if (m_anchorTileId <= 0 && m_tiles.rowCount() > 0) {
                    const QVariantMap first = m_tiles.data(m_tiles.index(0), Qt::UserRole + 1).toMap();
                    m_anchorTileId = first.value(S("id")).toLongLong();
                }
                m_pendingAnchorRestore = m_anchorTileId > 0;
            }
        });
        connect(m_lib, &Library::heroReady, this, &LibraryPage::onHeroReady);
    }
    emit libraryChanged();
    changed();
}

void LibraryPage::setPage(int v) {
    v = std::clamp(v, 0, std::max(0, m_pageCount - 1));
    if (m_lib) m_lib->markCatalogInteracted();
    if (m_page == v) return;
    m_page = v;
    rebuild();
}

void LibraryPage::onHeroReady() {
    refreshContinueVisuals();
    refreshVisibleVisuals();
}

void LibraryPage::refreshContinueVisuals() {
    if (!m_lib || m_continue.isEmpty() || m_continueRefs.size() != m_continue.size()) return;
    bool anyChanged = false;
    for (int i = 0; i < m_continueRefs.size(); ++i) {
        const ContinueRef &ref = m_continueRefs[i];
        const LibraryItem *itemPtr = m_lib->item(ref.id);
        if (!itemPtr) continue;
        const LibraryItem &item = *itemPtr;
        const auto hero = m_lib->heroFor(item, ref.heroSeason, ref.collection ? &ref.target : nullptr);
        QVariantMap updated = m_continue[i].toMap();
        updated[S("poster")] = ref.collection && hero && !hero->poster.isEmpty()
            ? hero->poster : m_lib->posterPath(continueItemPosterQueries(item, ref.target), ref.collection ? 0 : item.m.id);
        updated[S("backdrop")] = hero ? hero->backdrop : QString();
        updated[S("logo")] = hero ? hero->logo : QString();
        updated[S("overview")] = hero ? hero->overview : QString();
        updated[S("rating")] = hero && hero->rating > 0 ? QString::asprintf("%.1f", hero->rating) : QString();
        updated[S("title")] = ref.collection
            ? Library::collectionTitle(item, ref.target, hero)
            : m_lib->titleOf(item);
        if (ref.collection && hero) {
            updated[S("sub")] = ref.subPrefix + filmSub(item, ref.target, updated.value(S("title")).toString());
        }
        QStringList chips = ref.baseChips;
        if (hero && !hero->year.isEmpty()) chips.prepend(hero->year);
        else if (!ref.collection) {
            if (const auto year = releaseYear(item)) chips.prepend(QString::number(*year));
        }
        updated[S("chips")] = chips;
        if (updated != m_continue[i].toMap()) {
            m_continue[i] = std::move(updated);
            anyChanged = true;
        }
    }
    if (anyChanged) emit resultChanged();
}

void LibraryPage::refreshVisibleVisuals() {
    if (!m_lib || m_lastShown.isEmpty()) return;
    const int pageSize = m_viewMode == 0 ? m_columns * PAGE_ROWS : PAGE_ROWS * 4;
    QList<QVariantMap> tiles;
    const int end = std::min<int>(int(m_lastShown.size()), (m_page + 1) * pageSize);
    for (int i = m_page * pageSize; i < end; ++i)
        tiles << tileOf(m_lastShown[i], m_versionsOf.value(m_lastShown[i].m.id));
    m_tiles.update(std::move(tiles));
}

void LibraryPage::changed() {
    emit settingsChanged();
    if (m_queued) return;
    m_queued = true;
    QMetaObject::invokeMethod(this, [this] { m_queued = false; rebuild(); }, Qt::QueuedConnection);
}

std::optional<MFile> LibraryPage::currentFile(const LibraryItem &item) const {
    const Playable &p = item.playable;
    if (p.isMovie()) return p.file;
    if (!p.isSeries() || p.seasons.isEmpty()) return std::nullopt;
    int si = 0, ei = 0;
    if (const auto it = m_season.constFind(item.m.id); it != m_season.cend()) {
        si = it->first;
        ei = it->second;
    } else {
        // последняя смотренная серия (или сохранённая): плитка показывает её
        const auto last = m_lib->lastWatched(item.m);
        const QString saved = last ? last->first.path : m_lib->lastEpisode(item.m.id).value_or(QString());
        for (int s = 0; s < p.seasons.size(); ++s)
            for (int e = 0; e < p.seasons[s].items.size(); ++e)
                if (p.seasons[s].items[e].file.path == saved) { si = s; ei = e; }
    }
    const Season &s = p.seasons.value(si, p.seasons.first());
    return s.items.value(ei, s.items.first()).file;
}

/// Размер кадра, пока ffprobe не ответил: по имени раздачи и файла, иначе по профилю сервера. Только для подписи плитки:
/// в кэш размеров (cachedMediaDimensions) не пишется — там место замеру, а запись из отрисовки планировала сохранение
/// на диск на каждую плитку при каждой пересборке страницы.
static std::pair<int, int> guessDims(const QString &magnetName, const QString &fileName, const std::optional<core::PartyVariant> &serverProf) {
    const QString lower = (magnetName + QLatin1Char(' ') + fileName).toLower();
    if (lower.contains(S("2160p")) || lower.contains(S("4k")) || lower.contains(S("3840"))) return {3840, 2160};
    if (lower.contains(S("1080p")) || lower.contains(S("1080i")) || lower.contains(S("1920"))) return {1920, 1080};
    if (lower.contains(S("720p")) || lower.contains(S("1280"))) return {1280, 720};
    if (serverProf && serverProf->quality == S("4K")) return {3840, 2160};
    if (serverProf && serverProf->quality == S("1080p")) return {1920, 1080};
    if (serverProf && serverProf->quality == S("720p")) return {1280, 720};
    return {0, 0};
}

QVariantMap LibraryPage::tileOf(const LibraryItem &item, const QList<LibraryItem> &versions) const {
    const Magnet &m = item.m;
    QVariantMap t;
    t[S("id")] = m.id;
    t[S("title")] = m_lib->titleOf(item);
    t[S("poster")] = const_cast<Library *>(m_lib)->displayPosterPath(item);
    const QString year = m_lib->yearOf(item);
    const QString type = m_lib->typeLabel(item);
    t[S("subtitle")] = year.isEmpty() ? type : year + S(" • ") + type;
    t[S("ready")] = m.ready();
    t[S("downloading")] = m.downloading();
    t[S("progress")] = m.progress();
    t[S("status")] = m.ready() ? tx(S("library.gotovo")) : m.downloading() ? S("%1% • %2").arg(int(m.progress() * 100)).arg(statusRu(m)) : statusRu(m);
    t[S("listStatus")] = m.ready() ? tx(S("library.gotovo")) : statusRu(m);
    t[S("canPlay")] = m.ready() && !item.playable.isNone();
    const QList<LibraryItem> grp = versions.isEmpty() ? QList<LibraryItem>{item} : versions;
    bool isMine = false, isFav = false;
    QStringList tags;
    for (const auto &v : grp) {
        isMine = isMine || v.m.mine;
        isFav = isFav || v.m.favorite;
        tags += m_lib->tagsOf(v);
    }
    t[S("mine")] = isMine;
    t[S("favorite")] = isFav;
    t[S("ownMine")] = m.mine;
    t[S("ownFavorite")] = m.favorite;
    const bool series = item.playable.isSeries() && !isCollection(item.playable, &m);
    const auto options = series
        ? seriesSeasons(m_lib->versionsOf(m.id)) : QList<SeasonOptions>{};
    auto versionCount = series ? qsizetype(0) : versions.size();
    for (const auto &season : options) versionCount = std::max(versionCount, season.ids.size());
    if (versionCount > 1) t[S("releaseBadge")] = versionsWord(int(versionCount));
    const auto target = seriesTarget(m.id, options);
    const auto *selected = target.first ? m_lib->item(target.first) : nullptr;
    const auto &source = selected ? *selected : item;
    t[S("tags")] = collapseTags(selected ? m_lib->tagsOf(source) : tags);
    const auto cur = selected ? std::optional<MFile>(target.second) : currentFile(item);
    std::optional<QString> media;
    if (cur) {
        media = m_lib->cachedMediaLine(source.m.id, *cur);
        if (!media && m.ready()) const_cast<Library *>(m_lib)->requestMediaLine(source.m.id, *cur);
    }
    const auto serverProf = m_lib->serverProfile(source.m.id);
    auto dims = cur ? m_lib->cachedMediaDimensions(source.m.id, cur->path) : std::pair{0, 0};
    if (dims.first <= 0 && dims.second <= 0 && cur) dims = guessDims(source.m.name, cur->name, serverProf);
    const auto specs = itemSpecs(source, media, serverProf, dims);
    t[S("specs1")] = specs.first;
    t[S("specs2")] = specs.second;
    // полоска внизу: прогресс просмотра или загрузки
    double bar = 0;
    if (cur && m.ready()) {
        if (const auto w = m_lib->watchInfo(watchKey(source.m.id, *cur)); w && w->fraction() > 0.01f) bar = w->watched() ? 1.0 : w->fraction();
    } else if (m.downloading() && m.size > 0) bar = m.progress();
    t[S("bar")] = bar;
    // меню правой кнопки
    QVariantList seasons;
    if (!options.isEmpty()) {
        for (const auto &s : options) {
            const auto count = s.sources.value(m_lib->seasonVersion(s)).items.size();
            seasons << (s.number == 0 ? tx(S("library.spec_materialy"))
                : tx(S("library.sezon_season_size_ser"), {{"season", QString::number(s.number)}, {"size", QString::number(count)}}));
        }
    } else if (item.playable.isSeries())
        for (const Season &s : item.playable.seasons)
            seasons << tx(S("library.sezon_season_size_ser"), {{"season", QString::number(s.season)}, {"size", QString::number(s.items.size())}});
    t[S("seasons")] = seasons;
    t[S("canRemove")] = m.canRemove && (!m_mine || m.downloading()); // «Удалить» стирает у всех: в «Моих фильмах» только отмена
    t[S("removeLabel")] = m.downloading() ? tx(S("library.otmenit")) : tx(S("library.udalit"));
    QList<qint64> aiAsk, aiKnown;
    int waiting = 0;
    for (const auto &v : grp) {
        const Magnet &g = v.m;
        if (g.canAiTitle && (!g.aiTitle || g.aiTitle->stale)) aiAsk << g.id;
        if (g.aiTitle && (g.canAiTitle || g.aiTitle->status == QLatin1String("suggested") || g.aiTitle->accepted())) aiKnown << g.id;
        if (g.canAiTitle && g.aiTitle && (g.aiTitle->status == QLatin1String("suggested") || g.aiTitle->filmsPending)) ++waiting;
    }
    if (!aiAsk.isEmpty()) {
        const qint64 left = m_lib->aiReadyAt() - QDateTime::currentMSecsSinceEpoch();
        t[S("aiAsk")] = left > 0 ? tx(S("library.ai_cherez"), {{"min", QString::number((left + 59999) / 60000)}})
                        : aiAsk.size() > 1 ? tx(S("library.ai_opredelit_n"), {{"n", QString::number(aiAsk.size())}})
                                           : tx(S("library.ai_opredelit"));
        t[S("aiAskEnabled")] = left <= 0 && !m_lib->aiBusy();
    }
    if (!aiKnown.isEmpty())
        t[S("aiKnown")] = waiting > 0 ? tx(S("library.ai_predlozheniya_n"), {{"n", QString::number(waiting)}}) : tx(S("library.ai_nazvanie"));
    t[S("mineLabel")] = isMine ? tx(S("library.iz_moih_filmov")) : tx(S("library.v_moi_filmy"));
    t[S("favLabel")] = isFav ? tx(S("library.iz_izbrannogo")) : tx(S("library.v_izbrannoe"));
    return t;
}

QList<LibraryItem> LibraryPage::group(qint64 id) const {
    const auto it = m_versionsOf.constFind(id);
    if (it != m_versionsOf.cend() && !it->isEmpty()) return *it;
    const LibraryItem *i = m_lib ? m_lib->item(id) : nullptr;
    return i ? QList<LibraryItem>{*i} : QList<LibraryItem>{};
}

void LibraryPage::rebuild() {
    if (!m_lib) return;
    const QList<LibraryItem> &all = m_lib->items();
    // Загрузки показаны в отдельном разделе, медиатека содержит готовые раздачи.
    const QString q = m_query.trimmed();
    QList<LibraryItem> list;
    for (const auto &i : all) {
        if (m_mine && !i.m.mine) continue;
        if (!q.isEmpty() && !matchesLibrarySearch(i, m_lib->titleOf(i), q)) continue; // «дюна» → «Dune.2021», «завод» → «Zavod_2018»
        if (!i.m.ready()) continue;
        if (m_category != 0 && int(m_lib->category(i)) != m_category) continue;
        list << i;
    }
    m_emptyMine = m_mine && std::none_of(all.cbegin(), all.cend(), [](const LibraryItem &item) {
        return item.m.mine && item.m.ready();
    });
    // Порядок выдачи: фильтры → детерминированный groupVersions() → расчёт ключей → сортировка плиток → страницы.
    const auto sortMode = static_cast<LibrarySort>(std::clamp(m_sortBy, 0, 3));
    auto sorted = groupAndSortLibrary(
        list,
        sortMode,
        [this](const LibraryItem &i) { return m_lib->titleOf(i); },
        [this](const LibraryItem &i) { return m_lib->posterPathOf(i); },
        VersionGrouping::AllMovieEditions);
    auto shown = std::move(sorted.shown);
    m_versionsOf = std::move(sorted.versions);
    m_hasAddedAt = sorted.hasAddedAt;
    m_total = int(shown.size());
    const int pageSize = m_viewMode == 0 ? m_columns * PAGE_ROWS : PAGE_ROWS * 4;
    m_pageCount = std::max(1, (m_total + pageSize - 1) / pageSize);
    if (std::exchange(m_pendingAnchorRestore, false) && m_anchorTileId > 0) {
        int anchorIdx = -1;
        for (int i = 0; i < shown.size(); ++i) {
            if (shown[i].m.id == m_anchorTileId) { anchorIdx = i; break; }
            const auto grp = m_versionsOf.constFind(shown[i].m.id);
            if (grp != m_versionsOf.cend()) {
                for (const auto &v : grp.value()) {
                    if (v.m.id == m_anchorTileId) {
                        anchorIdx = i;
                        m_anchorTileId = shown[i].m.id; // переходим на группу-результат слияния
                        break;
                    }
                }
                if (anchorIdx >= 0) break;
            }
        }
        if (anchorIdx >= 0) m_page = anchorIdx / pageSize;
    }
    m_page = std::clamp(m_page, 0, m_pageCount - 1);
    m_lastShown = shown;
    m_pageNumbers.clear();
    QList<int> nums;
    for (int n = 0; n < m_pageCount; ++n)
        if (n == 0 || n == m_pageCount - 1 || std::abs(n - m_page) <= 2) nums << n;
    for (int i = 0; i < nums.size(); ++i) {
        if (i > 0 && nums[i] - nums[i - 1] > 1) m_pageNumbers << -1;
        m_pageNumbers << nums[i];
    }

    // «Продолжить просмотр»: только на «Главной», без поиска и категории
    m_continue.clear();
    m_continueRefs.clear();
    if (!m_mine && q.isEmpty() && m_category == 0) {
        struct E {
            QVariantMap map;
            qint64 at;
            QString groupKey;
            const LibraryItem *item;
            MFile target;
            int heroSeason;
            bool collection;
        };
        std::vector<E> entries;
        const qint64 now = QDateTime::currentMSecsSinceEpoch();
        const QSet<qint64> recent = m_lib->watchedSince(now - 60LL * 24 * 3600 * 1000);
        for (const auto &item : all) {
            if (!item.m.ready() || !recent.contains(item.m.id)) continue;
            const auto lw = m_lib->lastWatched(item.m);
            if (!lw) continue;
            const auto &[file, w] = *lw;
            if (now - w.at > 60LL * 24 * 3600 * 1000) continue;
            if (m_lib->continueHiddenAt(item.m.id) >= w.at) continue;
            const bool coll = isCollection(item.playable, &item.m);
            MFile target = file;
            QString label;
            double fraction = 0;
            qint64 pos = 0, len = 0;
            if (!w.watched()) {
                if (!hasTarget(item, file.path)) continue;
                label = coll ? filmSub(item, file) : [&] {
                    QString l = targetLabel(item, file);
                    if (l.startsWith(item.baseTitle)) l = l.mid(item.baseTitle.size());
                    if (l.startsWith(S(" · "))) l = l.mid(3);
                    return l.trimmed().isEmpty() ? tx(S("library.film")) : l;
                }();
                fraction = w.fraction();
                pos = w.pos;
                len = w.len;
            } else {
                if (!item.playable.isSeries()) continue;
                const auto next = nextEpisode(item.playable, file);
                if (!next) continue;
                if (const auto nw = m_lib->watchInfo(watchKey(item.m.id, *next)); nw && nw->watched()) continue;
                target = *next;
                QString l = targetLabel(item, target);
                if (l.startsWith(item.baseTitle)) l = l.mid(item.baseTitle.size());
                if (l.startsWith(S(" · "))) l = l.mid(3);
                label = tx(S("library.dalshe")) + (coll ? filmSub(item, target) : l);
            }
            QVariantMap e;
            e[S("id")] = item.m.id;
            e[S("path")] = target.path;
            e[S("label")] = label;
            e[S("fraction")] = fraction;
            const auto season = watchedSeason(item, target.path);
            QStringList chips;
            chips << m_lib->typeLabel(item);
            const auto films = collectionFilms(item);
            if (!films.isEmpty()) chips << filmCountRu(int(films.size()));
            else if (season) chips << seasonChip(*season);
            else if (item.playable.isSeries()) {
                int eps = 0;
                for (const Season &s : item.playable.seasons) eps += s.items.size();
                chips << plural(int(item.playable.seasons.size()), tx(S("common.plural_sezon_1")), tx(S("common.plural_sezon_2")), tx(S("common.plural_sezon_5"))) +
                             S(" • ") + plural(eps, tx(S("common.plural_seriya_1")), tx(S("common.plural_seriya_2")), tx(S("common.plural_seriya_5")));
            }
            e[S("chips")] = chips;
            // «Сезон 1, серия 4» для серии; для фильма — подпись
            QString sub = label;
            if (item.playable.isSeries())
                for (const Season &s : item.playable.seasons)
                    for (const Episode &ep : s.items)
                        if (ep.file.path == target.path && !ep.title) {
                            const QString text = s.season == 0 ? tx(S("library.specvypusk_n"), {{"episode", QString::number(ep.episode)}})
                                                               : tx(S("library.sezon_seriya"), {{"season", QString::number(s.season)}, {"episode", QString::number(ep.episode)}});
                            sub = label.startsWith(tx(S("library.dalshe"))) ? tx(S("library.dalshe")) + text : text;
                        }
            e[S("sub")] = sub;
            QString left;
            if (len > 0 && pos > 0) {
                const int min = std::max(1, int((len - pos) / 60000));
                left = min >= 60 ? tx(S("library.ostalos_ch_min"), {{"hours", QString::number(min / 60)}, {"minutes", QString::number(min % 60)}})
                                 : tx(S("library.ostalos_min"), {{"minutes", QString::number(min)}});
            }
            e[S("left")] = left;
            const auto vs = m_lib->versionsOf(item.m.id);
            const qint64 rootId = vs.isEmpty() ? item.m.id : vs.first().m.id;
            const QString groupKey = coll ? (QString::number(rootId) + QLatin1Char('|') + target.path) : QString::number(rootId);
            entries.push_back({std::move(e), w.at, groupKey, &item, std::move(target), season ? season->season : 0, coll});
        }
        std::stable_sort(entries.begin(), entries.end(), [](const E &a, const E &b) { return a.at > b.at; });
        QSet<QString> seenGroups;
        for (auto &entry : entries) {
            if (seenGroups.contains(entry.groupKey)) continue;
            seenGroups.insert(entry.groupKey);
            const auto &item = *entry.item;
            const auto hero = m_lib->heroFor(item, entry.heroSeason, entry.collection ? &entry.target : nullptr);
            auto &e = entry.map;
            e[S("poster")] = entry.collection && hero && !hero->poster.isEmpty()
                ? hero->poster : m_lib->posterPath(continueItemPosterQueries(item, entry.target), entry.collection ? 0 : item.m.id);
            e[S("backdrop")] = hero ? hero->backdrop : QString();
            e[S("logo")] = hero ? hero->logo : QString();
            e[S("overview")] = hero ? hero->overview : QString();
            e[S("rating")] = hero && hero->rating > 0 ? QString::asprintf("%.1f", hero->rating) : QString();
            e[S("title")] = entry.collection
                ? Library::collectionTitle(item, entry.target, hero)
                : m_lib->titleOf(item);
            if (entry.collection && hero) {
                const QString next = tx(S("library.dalshe"));
                const QString prefix = e.value(S("sub")).toString().startsWith(next) ? next : QString();
                e[S("sub")] = prefix + filmSub(item, entry.target, e.value(S("title")).toString());
            }
            auto chips = e.value(S("chips")).toStringList();
            const QStringList baseChips = chips;
            const QString subPrefix = entry.collection && e.value(S("sub")).toString().startsWith(tx(S("library.dalshe")))
                ? tx(S("library.dalshe")) : QString();
            if (hero && !hero->year.isEmpty()) chips.prepend(hero->year);
            else if (!entry.collection) {
                if (const auto year = releaseYear(item)) chips.prepend(QString::number(*year));
            }
            e[S("chips")] = chips;
            m_continue << std::move(e);
            m_continueRefs << ContinueRef{item.m.id, entry.target, entry.heroSeason, entry.collection, baseChips, subPrefix};
            if (m_continue.size() >= 4) break;
        }
    }
    // Баннеры первого экрана получают очередь сетевых запросов раньше плиток.
    QList<QVariantMap> tiles;
    for (int i = m_page * pageSize; i < std::min<int>(m_total, (m_page + 1) * pageSize); ++i)
        tiles << tileOf(shown[i], m_versionsOf.value(shown[i].m.id));
    m_tiles.update(std::move(tiles));
    emit resultChanged();
}

void LibraryPage::chooseSeason(qint64 id, int seasonIndex) {
    const auto options = seriesSeasons(m_lib->versionsOf(id));
    if (seasonIndex >= 0 && seasonIndex < options.size()) m_selectedSeason[id] = options[seasonIndex].number;
    else m_season.insert(id, {seasonIndex, 0});
    rebuild();
}

std::pair<qint64, MFile> LibraryPage::seriesTarget(qint64 id, const QList<SeasonOptions> &options) const {
    if (options.isEmpty()) return {};
    const auto *selected = &options.first();
    qint64 latest = 0, fallback = 0;
    int episode = -1;
    const int requested = m_selectedSeason.value(id, -1);
    for (const auto &s : options) {
        if (requested >= 0) {
            if (s.number == requested) selected = &s;
            continue;
        }
        for (const auto source : s.ids) {
            const auto saved = m_lib->lastEpisode(source);
            for (const auto &e : s.sources.constFind(source)->items) {
                const auto w = m_lib->watchInfo(watchKey(source, e.file));
                if ((w && w->at > latest) || (!fallback && saved == e.file.path)) {
                    selected = &s;
                    fallback = source;
                    latest = w ? w->at : 0;
                    episode = e.episode;
                }
            }
        }
    }
    const auto source = m_lib->seasonVersion(*selected, fallback);
    return {source, selected->episodeFor(source, episode)->file};
}

void LibraryPage::open(qint64 id) {
    if (m_lib) m_lib->markCatalogInteracted();
    const auto *root = m_lib->item(id);
    if (root && root->playable.isSeries() && !isCollection(root->playable, &root->m)) {
        const auto [source, file] = seriesTarget(id, seriesSeasons(m_lib->versionsOf(id)));
        if (source) {
            m_lib->saveEpisode(source, file.path);
            emit playRequested(source, file.path);
            return;
        }
    }
    const auto vs = m_versionsOf.value(id);
    if (vs.size() > 1) {
        auto &ui = m_lib->sync().accountStore(S("player_ui"));
        qint64 preferredId = -1;
        QString savedMag;
        for (const auto &v : vs) {
            if (auto m = ui.get(S("vmagnet:m") + QString::number(v.m.id)); m && !m->isEmpty()) { savedMag = *m; break; }
            if (v.m.aiTitle && v.m.aiTitle->canonicalId && !v.m.aiTitle->canonicalId->isEmpty()) {
                if (auto m = ui.get(S("vmagnet:c") + *v.m.aiTitle->canonicalId); m && !m->isEmpty()) { savedMag = *m; break; }
            }
        }
        if (savedMag.isEmpty()) {
            const QString tKey = titleKey(vs.first().baseTitle);
            if (!tKey.isEmpty()) {
                if (auto m = ui.get(S("vmagnet:") + tKey); m && !m->isEmpty()) savedMag = *m;
            }
        }
        if (!savedMag.isEmpty()) {
            const qint64 sId = savedMag.toLongLong();
            for (const auto &v : vs) {
                if (v.m.id == sId && v.m.ready()) { preferredId = sId; break; }
            }
        }
        if (preferredId < 0) {
            qint64 latestAt = 0;
            for (const auto &v : vs) {
                if (!v.m.ready()) continue;
                std::optional<WatchInfo> w;
                if (v.playable.isSeries()) { if (auto lw = m_lib->lastWatched(v.m)) w = lw->second; }
                else if (v.playable.isMovie()) w = m_lib->watchInfo(watchKey(v.m.id, v.playable.file));
                if (w && w->at > latestAt) {
                    latestAt = w->at;
                    preferredId = v.m.id;
                }
            }
        }
        if (preferredId > 0) {
            chooseVersion(preferredId);
            return;
        }
        // Фильм ранее не открывался — открываем карточку фильма (в ней есть выбор версии), а не сразу окно версий.
        qint64 targetId = id;
        const LibraryItem *curItem = m_lib->item(targetId);
        if (!curItem || !curItem->m.ready() || !currentFile(*curItem)) {
            for (const auto &v : vs) {
                if (v.m.ready() && currentFile(v)) { targetId = v.m.id; break; }
            }
        }
        id = targetId;
    }
    const LibraryItem *item = m_lib->item(id);
    if (!item) return;
    const auto cur = currentFile(*item);
    if (!cur) return;
    if (item->playable.isSeries()) m_lib->saveEpisode(id, cur->path);
    emit playRequested(id, cur->path);
}

void LibraryPage::openContinue(qint64 id, const QString &path) {
    const auto options = seriesSeasons(m_lib->versionsOf(id));
    for (const auto &s : options) {
        const auto source = s.sources.constFind(id);
        if (source == s.sources.cend()) continue;
        for (const auto &e : source->items) {
            if (e.file.path != path) continue;
            const auto preferred = m_lib->seasonVersion(s, id);
            const auto *target = s.episodeFor(preferred, e.episode);
            if (target && target->episode == e.episode) {
                m_lib->saveEpisode(preferred, target->file.path);
                emit playRequested(preferred, target->file.path);
                return;
            }
        }
    }
    m_lib->saveEpisode(id, path);
    emit playRequested(id, path);
}

void LibraryPage::setMineGroup(qint64 id, bool on) {
    m_lib->setMine(id, on);
}

void LibraryPage::setFavoriteGroup(qint64 id, bool on) {
    for (const auto &v : group(id)) m_lib->setFavorite(v.m.id, on);
}

void LibraryPage::askAi(qint64 id) {
    QList<qint64> ask;
    for (const auto &v : group(id))
        if (v.m.canAiTitle && (!v.m.aiTitle || v.m.aiTitle->stale)) ask << v.m.id;
    m_lib->askAi(ask);
}

void LibraryPage::showAi(qint64 id) {
    QVariantList known;
    for (const auto &v : group(id))
        if (v.m.aiTitle && (v.m.canAiTitle || v.m.aiTitle->status == QLatin1String("suggested") || v.m.aiTitle->accepted())) known << v.m.id;
    emit m_lib->aiPanelRequested(known, QString());
}

QVariantList LibraryPage::versionRows(const QVariantList &ids, int season, int episode) const {
    QList<LibraryItem> vs;
    for (const auto &v : ids)
        if (const LibraryItem *it = m_lib->item(v.toLongLong())) vs << *it;
    const auto options = seriesSeasons(vs);
    // В списке качества показываем количество серий и размер только выбранного сезона.
    if (season >= 0) {
        for (auto &v : vs) {
            v.playable.seasons.removeIf([season](const Season &s) { return s.season != season; });
            v.m.size = 0;
            for (const auto &s : std::as_const(v.playable.seasons))
                for (const auto &e : s.items) v.m.size += e.file.size;
        }
    }
    auto fileFor = [&](const LibraryItem &v) -> std::optional<MFile> {
        for (const auto &s : options)
            if (s.number == season)
                if (const auto *e = s.episodeFor(v.m.id, episode)) return e->file;
        return currentFile(v);
    };
    qint64 lastPlayedId = -1;
    qint64 latestAt = 0;
    for (const auto &vVal : ids) {
        const qint64 vid = vVal.toLongLong();
        if (const LibraryItem *it = m_lib->item(vid)) {
            std::optional<WatchInfo> w;
            if (season >= 0) { if (auto f = fileFor(*it)) w = m_lib->watchInfo(watchKey(vid, *f)); }
            else if (it->playable.isSeries()) { if (auto lw = m_lib->lastWatched(it->m)) w = lw->second; }
            else if (it->playable.isMovie()) w = m_lib->watchInfo(watchKey(it->m.id, it->playable.file));
            if (w && w->at > latestAt) {
                latestAt = w->at;
                lastPlayedId = vid;
            }
        }
    }
    QVariantList out;
    const auto sections = season >= 0 ? QList<VersionSection>{{std::nullopt, sortVersions(vs)}} : versionSections(vs);
    for (const VersionSection &sec : sections) {
        QVariantList rows;
        for (const LibraryItem &v : sec.items) {
            std::optional<WatchInfo> w;
            const auto cur = fileFor(v);
            if (season >= 0 && cur) w = m_lib->watchInfo(watchKey(v.m.id, *cur));
            else if (v.playable.isSeries()) { if (auto lw = m_lib->lastWatched(v.m)) w = lw->second; }
            else if (v.playable.isMovie()) w = m_lib->watchInfo(watchKey(v.m.id, v.playable.file));
            std::optional<QString> media;
            if (cur) {
                media = m_lib->cachedMediaLine(v.m.id, *cur);
                if (!media && v.m.ready()) const_cast<Library *>(m_lib)->requestMediaLine(v.m.id, *cur);
            }
            const auto serverProf = m_lib->serverProfile(v.m.id);
            auto dims = cur ? m_lib->cachedMediaDimensions(v.m.id, cur->path) : std::pair{0, 0};
            if (dims.first <= 0 && dims.second <= 0 && cur) dims = guessDims(v.m.name, cur->name, serverProf);

            const auto specs = itemSpecs(v, media, serverProf, dims);
            QStringList base;
            for (const QString &part : specs.first.split(S(" • "))) {
                if (!part.trimmed().isEmpty() && !part.endsWith(S("fps"))) base << part;
            }
            for (const QString &t : m_lib->tagsOf(v)) {
                if ((t == S("Dolby Vision") || t == S("HDR")) && !base.contains(t)) base << t;
            }

            QStringList heading;
            for (const QString &h : {versionLine(v, season >= 0 || sec.title.has_value()), base.join(S(" • "))})
                if (!h.trimmed().isEmpty()) heading << h;
            QVariantMap r;
            r[S("id")] = v.m.id;
            r[S("heading")] = heading.join(S(" • "));
            r[S("size")] = formatBytes(v.m.size);
            r[S("name")] = v.m.name;
            r[S("fraction")] = w && w->fraction() > 0.01f ? (w->watched() ? 1.0 : double(w->fraction())) : 0.0;
            r[S("isLastPlayed")] = (latestAt > 0 && v.m.id == lastPlayedId);
            rows << r;
        }
        QVariantMap sm;
        sm[S("title")] = sec.title.value_or(QString());
        sm[S("rows")] = rows;
        out << sm;
    }
    return out;
}

QString LibraryPage::versionsLabel(int n) const { return versionsWord(n); }

void LibraryPage::chooseVersion(qint64 id) {
    const LibraryItem *item = m_lib->item(id);
    if (!item) return;
    const auto vs = m_lib->versionsOf(id, VersionGrouping::AllMovieEditions);
    auto &ui = m_lib->sync().accountStore(S("player_ui"));
    const QString mag = QString::number(id);
    ui.put(S("vmagnet:m") + mag, mag);
    if (!vs.isEmpty()) {
        for (const auto &v : vs) {
            ui.put(S("vmagnet:m") + QString::number(v.m.id), mag);
            if (v.m.aiTitle && v.m.aiTitle->canonicalId && !v.m.aiTitle->canonicalId->isEmpty()) {
                ui.put(S("vmagnet:c") + *v.m.aiTitle->canonicalId, mag);
            }
        }
        const QString tKey = titleKey(vs.first().baseTitle);
        if (!tKey.isEmpty()) {
            ui.put(S("vmagnet:") + tKey, mag);
        }
    }
    if (item->playable.isMovie()) { emit playRequested(id, item->playable.file.path); return; }
    if (!item->playable.isSeries() || item->playable.seasons.isEmpty()) return;
    std::optional<QString> saved;
    if (auto lw = m_lib->lastWatched(item->m)) saved = lw->first.path;
    else saved = m_lib->lastEpisode(id);
    QString path = item->playable.seasons.first().items.first().file.path;
    if (saved)
        for (const Season &s : item->playable.seasons)
            for (const Episode &e : s.items)
                if (e.file.path == *saved) path = e.file.path;
    emit playRequested(id, path);
}

} // namespace suslik::app
