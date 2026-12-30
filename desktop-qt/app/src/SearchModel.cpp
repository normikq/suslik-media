#include "SearchModel.h"
#include "AddModel.h"
#include "trackers/BrowserBridge.h"
#include "trackers/KinozalClient.h"
#include "trackers/RuTrackerClient.h"

#include "suslik/core/ApiClient.h"
#include "suslik/core/Model.h"
#include "suslik/core/Strings.h"
#include "suslik/core/Trackers.h"

#include <QDateTime>
#include <QJsonArray>
#include <QJsonValue>
#include <QLocale>
#include <QPointer>
#include <QRegularExpression>
#include <QSet>
#include <QTimer>
#include <QUrl>

namespace suslik::app {

using namespace suslik::core;

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }
qint64 nowMs() { return QDateTime::currentMSecsSinceEpoch(); }

QVariantMap badge(const QString &text, const char *bg = "#1C2230", const char *edge = "#2E3850", const char *fg = "#C7D0E0",
                  const QString &dot = {}) {
    return {{S("text"), text}, {S("bg"), S(bg)}, {S("edge"), S(edge)}, {S("fg"), dot.isEmpty() ? S(fg) : dot}, {S("dot"), dot}};
}

/// Значки раздачи — те же цвета, что у SearchView.kt (ReleaseBadges).
QVariantList badges(const ReleaseInfo &r) {
    QVariantList out;
    switch (r.resolution) {
    case Resolution::UHD_4K: out << badge(S("4K"), "#281E10", "#6E501C", "#FFB02E"); break;
    case Resolution::FHD_1080P: out << badge(S("1080p"), "#101B2E", "#243A66", "#7FAFFF"); break;
    case Resolution::HD_720P: out << badge(S("720p"), "#102022", "#1F4145", "#6ED9E6"); break;
    case Resolution::SD: out << badge(S("SD"), "#181C25", "#283144", "#A0AABF"); break;
    default: break;
    }
    switch (r.codec) {
    case VideoCodec::HEVC: out << badge(S("HEVC"), "#0F2218", "#204D36", "#7FE0B0"); break;
    case VideoCodec::AV1: out << badge(S("AV1"), "#0F2218", "#204D36", "#7FE0B0"); break;
    case VideoCodec::AVC: out << badge(S("AVC"), "#161A24", "#272F42", "#94A0B8"); break;
    default: break;
    }
    switch (r.hdr) {
    case HdrType::DV: out << badge(S("Dolby Vision"), "#241618", "#5E2730", "#FF9EA8"); break;
    case HdrType::HDR10_PLUS: out << badge(S("HDR10+"), "#241D14", "#5A4422", "#FFC069"); break;
    case HdrType::HDR10: out << badge(S("HDR"), "#241D14", "#5A4422", "#FFC069"); break;
    default: break;
    }
    switch (r.ripType) {
    case RipType::CAM: out << badge(tx(S("search.badge_cam")), "#2A1010", "#662222", "#FF8B85"); break;
    case RipType::REMUX: out << badge(S("BDRemux"), "#221430", "#4C276E", "#D49BFF"); break;
    case RipType::BLURAY: out << badge(S("Blu-ray"), "#1A152E", "#382B63", "#BCA6F7"); break;
    case RipType::BDRIP: out << badge(S("BDRip")); break;
    case RipType::WEBDL: out << badge(S("WEB-DL")); break;
    case RipType::WEBRIP: out << badge(S("WEBRip")); break;
    case RipType::HDTV: out << badge(S("HDTV")); break;
    case RipType::DVDRIP: out << badge(S("DVDRip")); break;
    default: break;
    }
    if (r.isCollection)
        out << badge(r.collectionCount ? tx(S("search.badge_collection_count"), {{"count", QString::number(*r.collectionCount)}})
                                       : tx(S("search.badge_collection")),
                     "#261D3B", "#533B85", "#D6B4FC");
    switch (r.voice) {
    case VoiceType::DUB: out << badge(tx(S("search.badge_dub")), "#14202B", "#233A50", "#86B8E6"); break;
    case VoiceType::MVO: out << badge(S("MVO")); break;
    case VoiceType::DVO: out << badge(S("DVO")); break;
    case VoiceType::AVO: out << badge(S("AVO")); break;
    case VoiceType::ORIGINAL: out << badge(tx(S("search.badge_original"))); break;
    default: break;
    }
    if (r.estimatedBitrateMbps > 0) {
        const QString mbps = QString::number(double(r.estimatedBitrateMbps), 'f', 1);
        QString dot, text = tx(S("search.bitrate_mbps"), {{"mbps", mbps}});
        switch (r.bitrateTier) {
        case BitrateTier::LIGHT:
            dot = S("#7FE0B0");
            if (r.estimatedBitrateMbps < 1) text = tx(S("search.bitrate_low"));
            break;
        case BitrateTier::MEDIUM: dot = S("#FFB02E"); break;
        case BitrateTier::HEAVY: dot = S("#FF9B8F"); break;
        }
        out << badge(r.isCollection ? tx(S("search.bitrate_per_film"), {{"bitrate", text}}) : text, "#12151D", "#232A3B", "", dot);
    }
    return out;
}

bool visibleHit(const SearchHit &h) {
    return TrackerSettings::isSourceEnabledForHit(h.source) && !ReleaseParser::isNonVideo(h.title);
}
} // namespace

QList<int> SearchModel::computePageRange(int current, int total) {
    QList<int> out;
    if (total <= 7) {
        for (int i = 1; i <= total; ++i) out << i;
        return out;
    }
    if (current <= 4) return {1, 2, 3, 4, 5, -1, total};
    if (current >= total - 3) return {1, -1, total - 4, total - 3, total - 2, total - 1, total};
    return {1, -1, current - 1, current, current + 1, -1, total};
}

QVariantList SearchModel::providers() const {
    QVariantList out;
    for (const auto &p : m_providers) {
        QString text = p.ok ? S("✓ %1 · %2").arg(p.name).arg(p.count) : S("✕ ") + p.name;
        if (!p.ok && !p.error.trimmed().isEmpty()) text += S(": ") + p.error.left(60);
        out << QVariantMap{{S("text"), text}, {S("ok"), p.ok}};
    }
    return out;
}

bool SearchModel::localActive() const { return RuTracker::isReady() || Kinozal::isReady(); }

QVariantList SearchModel::presets() const {
    QVariantList out;
    for (const auto p : {FilterPreset::ALL, FilterPreset::MOBILE, FilterPreset::BALANCED, FilterPreset::MAX_QUALITY})
        out << QVariantMap{{S("value"), int(p)}, {S("title"), presetTitle(p)}};
    return out;
}

void SearchModel::setResolution(int r) {
    if (r < 0) m_criteria.resolution.reset();
    else m_criteria.resolution = Resolution(r);
    refilter(true);
}

QVariantList SearchModel::pageRange() const {
    QVariantList out;
    for (int p : computePageRange(safePage(), totalPages())) out << p;
    return out;
}

QVariantList SearchModel::rows() const {
    QVariantList out;
    const QString pc = tx(S("search.pc_source_suffix"));
    const int first = fromIndex();
    const int end = toIndex();
    QSet<qint64> shownDownloads;
    for (int i = 0; i < end; ++i) {
        const SearchHit &h = m_shown[i];
        const auto note = m_notes.constFind(h.id);
        const bool hasNote = note != m_notes.constEnd();
        bool sharedDownload = false;
        if (hasNote && note->ok && note->magnetId > 0 && !note->inLibrary) {
            sharedDownload = shownDownloads.contains(note->magnetId);
            shownDownloads.insert(note->magnetId);
        }
        if (i < first) continue;
        const QString clean = h.release.cleanTitle.trimmed();
        QString kindText;
        if (h.kind == S("series")) kindText = tx(S("search.serial"));
        else if (h.kind == S("movie")) kindText = tx(S("search.film"));
        else if (h.kind == S("cartoon")) kindText = tx(S("search.multfilm"));
        const QString noteText = sharedDownload ? tx(S("search.same_download")) : hasNote ? note->text : QString();
        out << QVariantMap{
            {S("id"), h.id},
            {S("title"), clean.isEmpty() ? h.title : clean},
            {S("raw"), !clean.isEmpty() && clean != h.title ? h.title : QString()},
            {S("badges"), badges(h.release)},
            {S("size"), h.size > 0 ? formatBytes(h.size) : QString()},
            {S("seeders"), h.seeders},
            {S("leechers"), h.leechers},
            {S("ru"), h.ru},
            {S("kind"), kindText},
            {S("source"), h.source + (h.localTrackerId && !h.source.contains(pc) ? pc : QString())},
            {S("date"), h.date},
            {S("note"), noteText},
            {S("noteOk"), !hasNote || note->ok},
            {S("canAdd"), !hasNote || !note->ok},
        };
    }
    return out;
}

void SearchModel::refilter(bool resetPage) {
    QList<SearchHit> pre;
    for (const auto &h : m_hits)
        if (visibleHit(h)) pre << h;
    m_shown = m_criteria.filter(pre);
    if (resetPage) m_page = 1;
    m_page = safePage();
    emit changed();
}

void SearchModel::runAlternative(const QString &query) {
    ++m_gen;
    m_busy = false;
    m_hits.clear();
    m_shown.clear();
    m_criteria = {};
    m_criteria.onlySeeded = true;
    m_criteria.sort = SearchSort::SEEDS_DESC;
    run(query);
}

void SearchModel::run(const QString &rawQuery) {
    const QString rawQ = rawQuery.trimmed();
    if (!m_lib) return; // медиатека ещё не привязана (свойство QML)
    if (rawQ.size() < 2 || m_busy) {
        m_status = tx(S("search.vvedite_minimum_simvola"));
        m_statusOk = false;
        emit changed();
        return;
    }
    QString q = SearchQueryCleaner::clean(rawQ);
    if (q.trimmed().isEmpty()) q = rawQ;
    m_criteria.query = q;
    m_page = 1;
    const int gen = ++m_gen; // новый поиск отменяет недописанный прошлый
    m_busy = true;
    m_ruSearching = false;
    m_kzSearching = false;
    m_status = tx(S("search.oprashivaem_trekery"));
    m_statusOk = true;
    m_t0 = nowMs();
    emit changed();

    m_hasRu = RuTracker::isReady() && TrackerSettings::isEnabled(S("rutracker"));
    m_hasKz = Kinozal::isReady() && TrackerSettings::isEnabled(S("kinozal"));
    // Локальные трекеры с ПК бывают в разы дольше сервера: их ответы ждём отдельно, сервер показываем сразу
    auto ruResult = std::make_shared<LocalResult>();
    auto kzResult = std::make_shared<LocalResult>();
    auto serverDone = std::make_shared<bool>(false);
    QPointer<SearchModel> self(this);
    auto finishLocal = [self, gen, ruResult, kzResult, serverDone] {
        if (!self || self->m_gen != gen || !*serverDone) return;
        const bool ruPending = self->m_hasRu && !*ruResult;
        const bool kzPending = self->m_hasKz && !*kzResult;
        self->publish(ruPending, kzPending, *ruResult, *kzResult);
    };
    if (m_hasRu) {
        rutracker::search(q, this, [self, gen, ruResult, finishLocal](const QList<SearchHit> &hits, const QString &error) {
            if (!self || self->m_gen != gen) return;
            *ruResult = std::make_pair(hits, error);
            finishLocal();
        });
    }
    if (m_hasKz) {
        kinozal::search(q, this, [self, gen, kzResult, finishLocal](const QList<SearchHit> &hits, const QString &error) {
            if (!self || self->m_gen != gen) return;
            *kzResult = std::make_pair(hits, error);
            finishLocal();
        });
    }
    m_lib->api().get(S("/api/search?q=") + QString::fromLatin1(QUrl::toPercentEncoding(q)),
        [self, gen, ruResult, kzResult, serverDone](const ApiResult &r) {
            if (!self || self->m_gen != gen) return;
            self->m_serverHits.clear();
            self->m_serverProviders.clear();
            self->m_serverFailed = !r.ok();
            self->m_serverError = r.ok() ? QString() : ApiClient::describe(r.error);
            if (r.ok()) {
                for (const auto &p : SearchProviderInfo::parse(r.json.value(S("providers")).toArray()))
                    if (TrackerSettings::isProviderEnabled(p.name)) self->m_serverProviders << p;
                for (const auto &h : SearchHit::parseHits(r.json.value(S("results")).toArray()))
                    if (!ReleaseParser::isNonVideo(h.title) && TrackerSettings::isSourceEnabledForHit(h.source)) self->m_serverHits << h;
            }
            *serverDone = true;
            const bool ruPending = self->m_hasRu && !*ruResult;
            const bool kzPending = self->m_hasKz && !*kzResult;
            self->publish(ruPending, kzPending, *ruResult, *kzResult);
            self->m_busy = false; // можно искать заново, не дожидаясь локальных трекеров
            emit self->changed();
        });
}

void SearchModel::publish(bool ruPending, bool kzPending, const LocalResult &ru, const LocalResult &kz) {
    QList<SearchHit> hits = m_serverHits;
    QList<SearchProviderInfo> providers = m_serverProviders;
    QSet<QString> seen;
    for (const auto &h : hits)
        if (h.topicId) seen.insert(h.source.toLower() + QLatin1Char(':') + *h.topicId);
    auto appendLocal = [&](const LocalResult &res, const QString &label) -> bool {
        if (!res) return false;
        const bool ok = res->second.isEmpty();
        if (ok) {
            QList<SearchHit> local;
            for (const auto &h : res->first)
                if (!ReleaseParser::isNonVideo(h.title)) local << h;
            QList<SearchHit> front;
            for (const auto &h : local) {
                const QString key = h.topicId ? h.source.toLower() + QLatin1Char(':') + *h.topicId : QString();
                if (key.isEmpty() || !seen.contains(key)) {
                    if (!key.isEmpty()) seen.insert(key);
                    front << h;
                }
            }
            hits = front + hits;
            providers << SearchProviderInfo{label, true, int(local.size()), {}};
        } else {
            providers << SearchProviderInfo{label, false, 0, res->second};
        }
        return ok;
    };
    const bool kzOk = appendLocal(kz, tx(S("search.kinozal_pc")));
    const bool ruOk = appendLocal(ru, tx(S("search.rutracker_pc")));
    const bool anyLocalOk = ruOk || kzOk;
    const bool anyPending = ruPending || kzPending;
    m_hits = hits;
    m_providers = providers;
    m_ruSearching = ruPending;
    m_kzSearching = kzPending;
    int failed = 0;
    for (const auto &p : providers)
        if (!p.ok) ++failed;
    const QString took = QLocale().toString((nowMs() - m_t0) / 1000.0, 'f', 1);
    const QString wait = ruPending && kzPending ? tx(S("search.local_both_still_searching"))
                         : ruPending            ? tx(S("search.rutracker_still_searching"))
                         : kzPending            ? tx(S("search.kinozal_still_searching"))
                                                : QString();
    if (m_serverFailed && !anyLocalOk) {
        m_status = (m_serverError.isEmpty() ? tx(S("search.error_searching")) : m_serverError) + wait;
        m_statusOk = false;
    } else {
        m_status = (hits.isEmpty() ? tx(S("search.nichego_ne_naydeno"))
                                   : tx(S("search.naydeno_p_za_p"), {{"total", QString::number(hits.size())}, {"sec", took}}) +
                                         (failed > 0 ? tx(S("search.ne_otvetili_failed"), {{"failed", QString::number(failed)}}) : QString())) +
                   wait;
        m_statusOk = !hits.isEmpty() || anyPending;
    }
    refilter(false);
}

void SearchModel::setNote(const QString &id, const QString &text, bool ok, qint64 magnetId, bool inLibrary) {
    const bool seen = inLibrary && magnetId > 0 && m_lib && m_lib->item(magnetId) != nullptr;
    m_notes[id] = HitNote{text, ok, magnetId, inLibrary, seen};
    emit changed();
}

void SearchModel::syncNotesWithLibrary() {
    if (!m_lib || m_notes.isEmpty()) return;
    bool dirty = false;
    for (auto it = m_notes.begin(); it != m_notes.end();) {
        if (it->inLibrary && it->magnetId > 0) {
            if (m_lib->item(it->magnetId) != nullptr) {
                it->seenInLibrary = true;
                ++it;
            } else if (it->seenInLibrary) {
                it = m_notes.erase(it);
                dirty = true;
            } else {
                ++it;
            }
        } else {
            ++it;
        }
    }
    if (dirty) emit changed();
}

void SearchModel::onMagnetRemoved(qint64 id) {
    if (id <= 0 || m_notes.isEmpty()) return;
    bool dirty = false;
    for (auto it = m_notes.begin(); it != m_notes.end();) {
        if (it->magnetId == id) {
            it = m_notes.erase(it);
            dirty = true;
        } else {
            ++it;
        }
    }
    if (dirty) emit changed();
}

void SearchModel::add(const QString &hitId, qint64 alternativeFor) {
    const SearchHit *found = nullptr;
    for (const auto &h : m_hits)
        if (h.id == hitId) { found = &h; break; }
    if (!found || !m_lib) return;
    const SearchHit h = *found;
    setNote(h.id, tx(S("search.dobavlyayu")), true);
    QPointer<SearchModel> self(this);
    auto onAdded = [self, id = h.id, title = h.title, alternativeFor](const ApiResult &r) {
        if (!self) return;
        if (!r.ok()) { self->setNote(id, ApiClient::describe(r.error), false); return; }
        const auto magnetId = r.json.value(S("id")).toInteger();
        if (magnetId <= 0) { self->setNote(id, tx(S("downloads.unavailable")), false); return; }
        if (alternativeFor > 0 && magnetId == alternativeFor) {
            self->setNote(id, tx(S("downloads.same_release")), false);
            return;
        }
        const bool ready = r.json.value(S("ready")).toBool();
        if (!ready) emit self->downloadAccepted(magnetId, title);
        self->follow(id, magnetId, ready);
        if (alternativeFor > 0) emit self->alternativeAdded(alternativeFor);
    };
    if (h.localTrackerId) {
        const QString magnet = h.magnet.value_or(QString()).trimmed();
        const QString tid = h.topicId.value_or(QString()).trimmed();
        if (!magnet.isEmpty()) {
            m_lib->api().post(S("/api/magnets"), {{S("magnet"), magnet}}, onAdded);
        } else if (!tid.isEmpty() && *h.localTrackerId == S("rutracker")) {
            setNote(h.id, tx(S("search.downloading_torrent")), true);
            rutracker::downloadTorrent(tid, this, [self, h, onAdded](const QByteArray &bytes) {
                if (!self) return;
                if (bytes.isEmpty()) { self->setNote(h.id, tx(S("search.failed_download_torrent")), false); return; }
                static const QRegularExpression bad(S("[^a-zA-Z0-9а-яА-ЯёЁ ._-]"));
                QString name = h.release.cleanTitle.trimmed().isEmpty() ? h.title : h.release.cleanTitle;
                name = name.replace(bad, S("_")).left(80) + S(".torrent");
                self->m_lib->api().postTorrent(bytes, name, onAdded);
            });
        } else if (!tid.isEmpty() && *h.localTrackerId == S("kinozal")) {
            setNote(h.id, tx(S("search.downloading_torrent")), true);
            auto tryTorrent = [self, h, tid, onAdded](const QString &fallbackError) {
                if (!self) return;
                kinozal::downloadTorrent(tid, self, [self, h, onAdded, fallbackError](const QByteArray &bytes) {
                    if (!self) return;
                    if (bytes.isEmpty()) {
                        self->setNote(h.id, fallbackError.isEmpty() ? tx(S("search.failed_download_torrent")) : fallbackError, false);
                        return;
                    }
                    static const QRegularExpression bad(S("[^a-zA-Z0-9а-яА-ЯёЁ ._-]"));
                    QString name = h.release.cleanTitle.trimmed().isEmpty() ? h.title : h.release.cleanTitle;
                    name = name.replace(bad, S("_")).left(80) + S(".torrent");
                    self->m_lib->api().postTorrent(bytes, name, onAdded);
                });
            };
            kinozal::resolveMagnet(tid, h.title, this, [self, onAdded, tryTorrent](const QString &resolvedMagnet) {
                if (!self) return;
                if (resolvedMagnet.isEmpty()) { tryTorrent({}); return; }
                self->m_lib->api().post(S("/api/magnets"), {{S("magnet"), resolvedMagnet}},
                    [self, onAdded, tryTorrent](const ApiResult &r) {
                        if (!self) return;
                        if (r.ok()) { onAdded(r); return; }
                        tryTorrent(ApiClient::describe(r.error));
                    });
            });
        } else {
            setNote(h.id, tx(S("search.no_link_or_torrent")), false);
        }
    } else {
        m_lib->api().post(S("/api/search/add"), {{S("id"), h.id}}, onAdded);
    }
}

void SearchModel::ready(const QString &hitId, qint64 id, const QString &note) {
    QPointer<SearchModel> self(this);
    rejectIfNoVideo(*m_lib, id, [self, hitId, id, note](std::optional<QString> rejected) {
        if (!self) return;
        if (rejected) self->setNote(hitId, *rejected, false);
        else self->setNote(hitId, note, true, id, true);
        self->m_lib->refresh();
    });
}

void SearchModel::follow(const QString &hitId, qint64 id, bool readyNow, int round, qint64 started) {
    if (round == 0) {
        if (readyNow) { ready(hitId, id, tx(S("add.gotovo_uzhe_v_biblioteke"))); return; }
        setNote(hitId, tx(S("add.dobavleno_alldebrid_kachaet")), true, id, false);
        started = nowMs();
    }
    // ~12 минут: дальше не спрашиваем, но и «качает…» навсегда не оставляем
    if (round >= 60) { setNote(hitId, tx(S("add.dolgo_kachaet")), true, id, true); return; }
    QPointer<SearchModel> self(this);
    QTimer::singleShot(nowMs() - started < 60000 ? 4000 : 15000, this, [self, hitId, id, round, started] {
        if (!self) return;
        const auto cur = self->m_notes.constFind(hitId);
        if (cur == self->m_notes.constEnd() || cur->magnetId != id) return;
        self->m_lib->api().get(S("/api/magnets/%1").arg(id), [self, hitId, id, round, started](const ApiResult &r) {
            if (!self) return;
            const auto now = self->m_notes.constFind(hitId);
            if (now == self->m_notes.constEnd() || now->magnetId != id) return;
            if (!r.ok()) {
                const QString err = r.error.message.toLower();
                if (r.error.code == 404 || err.contains(S("does not exist")) || err.contains(S("not found")) || err.contains(S("не найден"))) {
                    self->m_notes.remove(hitId);
                    emit self->changed();
                    return;
                }
                self->follow(hitId, id, false, round + 1, started);
                return;
            }
            const QJsonObject &st = r.json;
            emit self->downloadStatusReceived(id, st.toVariantMap());
            const qint64 total = st.value(S("size")).toInteger(), got = st.value(S("downloaded")).toInteger();
            const int code = st.value(S("statusCode")).toInt();
            if (code == 4 || st.value(S("ready")).toBool()) { self->ready(hitId, id, tx(S("add.gotovo_fayly_v_biblioteke"))); return; }
            if (code >= 5) { self->setNote(hitId, tx(S("add.oshibka_p"), {{"p", st.value(S("status")).toString()}}), false, id, false); return; }
            const QString s = st.value(S("status")).toString();
            self->setNote(hitId, (s.trimmed().isEmpty() ? tx(S("add.obrabotka")) : s) + (total > 0 ? S(" · %1%").arg(got * 100 / total) : QString()), true, id, false);
            self->follow(hitId, id, false, round + 1, started);
        });
    });
}

// ---- «Подбор по настроению» ----

void SearchModel::setLibrary(Library *l) {
    if (m_lib == l) return;
    if (m_lib) disconnect(m_lib, nullptr, this, nullptr);
    m_lib = l;
    // раздача докачалась или удалена — отметки поиска и «Смотреть» / «Найти раздачу» пересчитываются
    if (m_lib) {
        connect(m_lib, &Library::versionChanged, this, [this] {
            syncNotesWithLibrary();
            if (!m_aiRaw.isEmpty() && !m_aiBusy) rematch(false);
        });
        connect(m_lib, &Library::magnetRemoved, this, &SearchModel::onMagnetRemoved);
    }
}

QString SearchModel::normTitle(const QString &s) {
    // один проход по символам (без регулярного выражения: сверка зовёт это для каждой раздачи медиатеки)
    QString out;
    out.reserve(s.size());
    bool gap = false;
    for (QChar c : s) {
        if (c.isLetterOrNumber()) {
            if (gap && !out.isEmpty()) out += QLatin1Char(' ');
            gap = false;
            c = c.toLower();
            out += c == QChar(0x0451) ? QChar(0x0435) : c; // ё → е
        } else {
            gap = true;
        }
    }
    return out;
}

namespace {
/// Что играть по «Смотреть»: фильм — его файл; сериал — последняя смотренная или сохранённая серия, иначе первая.
QString playPath(const Library *lib, const LibraryItem &item) {
    const Playable &p = item.playable;
    if (p.isMovie()) return p.file.path;
    if (!p.isSeries() || p.seasons.isEmpty() || p.seasons.first().items.isEmpty()) return {};
    if (lib) {
        if (const auto last = lib->lastWatched(item.m)) return last->first.path;
        if (const auto ep = lib->lastEpisode(item.m.id)) return *ep;
    }
    return p.seasons.first().items.first().file.path;
}

QString fileOf(const QString &path) { return path.mid(path.lastIndexOf(QLatin1Char('/')) + 1); }

bool hasCyrillic(const QString &s) {
    for (QChar c : s)
        if (c.script() == QChar::Script_Cyrillic) return true;
    return false;
}
} // namespace

QString SearchModel::trackerTitle(const QString &title, const QString &original, const QString &lang) {
    // Раздачи русских и советских фильмов на трекерах названы по-русски: «Брат 1997», а не «Brother 1997».
    // Язык оригинала даёт TMDB; оригинал кириллицей — тоже признак. Зарубежные ищутся по оригиналу.
    if (original.isEmpty() || hasCyrillic(original)) return original.isEmpty() ? title : original;
    if (lang == QLatin1String("ru") || lang == QLatin1String("uk") || lang == QLatin1String("be")) return title;
    return original;
}

QList<SearchModel::LibraryKeys> SearchModel::libraryKeys(const QList<LibraryItem> &items,
                                                         const std::function<QString(const LibraryItem &)> &titleOf,
                                                         const std::function<std::optional<QString>(const LibraryItem &)> &posterOf) {
    QList<LibraryKeys> out;
    for (const LibraryItem &item : items) {
        if (!item.m.ready() || item.playable.isNone()) continue;
        LibraryKeys k;
        k.id = item.m.id;
        k.year = releaseYear(item);
        if (posterOf)
            if (const auto p = posterOf(item)) k.posterFile = fileOf(*p);
        QStringList names{item.baseTitle};
        if (titleOf) names << titleOf(item);
        if (const AiTitle *ai = item.m.acceptedAi(); ai && ai->original) names << *ai->original;
        for (const QString &n : names)
            if (const QString t = normTitle(n); !t.isEmpty()) k.names.insert(t);
        k.text = S(" ") + normTitle(item.m.name) + S(" ");
        out << k;
    }
    return out;
}

std::optional<qint64> SearchModel::matchLibrary(const QList<LibraryKeys> &lib, const QVariantMap &film) {
    const int year = film.value(S("year")).toInt();
    const QString poster = fileOf(film.value(S("poster")).toString());
    QSet<QString> keys;
    for (const char *f : {"title", "original", "tmdbTitle"})
        if (const QString k = normTitle(film.value(S(f)).toString()); !k.isEmpty()) keys.insert(k);
    if (keys.isEmpty()) return std::nullopt;
    auto yearFits = [year](const std::optional<int> &y, bool needYear) {
        if (!year || !y) return !needYear;
        return std::abs(*y - year) <= 1;
    };
    std::optional<qint64> byName, byText;
    for (const LibraryKeys &item : lib) {
        // тот же постер TMDB — тот же фильм, как бы ни называлась раздача
        if (!poster.isEmpty() && item.posterFile == poster) return item.id;
        if (!byName && yearFits(item.year, false) && item.names.intersects(keys)) byName = item.id;
        // «Нечто / The Thing (1982) BDRip» — название целыми словами в имени раздачи и тот же год
        if (!byName && !byText && yearFits(item.year, true))
            for (const QString &k : keys)
                if (k.size() >= 5 && item.text.contains(S(" ") + k + S(" "))) { byText = item.id; break; }
    }
    return byName ? byName : byText;
}

int SearchModel::aiInLibrary() const {
    int n = 0;
    for (const auto &v : m_aiHits)
        if (v.toMap().value(S("inLibrary")).toBool()) ++n;
    return n;
}

void SearchModel::rematch(bool force) {
    QVariantList out;
    const Library *lib = m_lib;
    auto titleOf = [lib](const LibraryItem &it) -> QString { return lib ? lib->titleOf(it) : it.baseTitle; };
    auto posterOf = [lib](const LibraryItem &it) -> std::optional<QString> { return lib ? lib->posterPathOf(it) : std::nullopt; };
    const QList<LibraryItem> empty;
    // названия медиатеки нормализуются один раз на сверку, а не для каждого фильма подборки
    const QList<LibraryKeys> keys = libraryKeys(m_lib ? m_lib->items() : empty, titleOf, posterOf);
    for (const auto &v : m_aiRaw) {
        QVariantMap film = v.toMap();
        const auto m = matchLibrary(keys, film);
        const LibraryItem *item = m && m_lib ? m_lib->item(*m) : nullptr;
        film[S("inLibrary")] = item != nullptr;
        film[S("magnetId")] = item ? item->m.id : 0;
        film[S("path")] = item ? playPath(m_lib, *item) : QString();
        out << film;
    }
    // медиатека меняется часто (прогресс, докачка): если для подборки ничего не поменялось, карточки не пересоздаются
    if (!force && out == m_aiHits) return;
    m_aiHits = out;
    if (force || m_aiStatusOk) {
        const int lib_ = aiInLibrary();
        const int n = int(m_aiHits.size());
        m_aiStatus = tx(S("discover.found"), {{"count", QString::number(n)},
                                              {"word", pluralRu(n, tx(S("discover.word_one")), tx(S("discover.word_few")), tx(S("discover.word_many")))}}) +
                     (lib_ > 0 ? tx(S("discover.found_in_library"), {{"count", QString::number(lib_)}}) : QString());
        m_aiStatusOk = true;
    }
    emit aiChanged();
}

void SearchModel::runAi(const QString &rawQuery, bool fresh) {
    const QString q = rawQuery.simplified();
    if (!m_lib || m_aiBusy) return;
    if (q.size() < 2) {
        m_aiStatus = tx(S("discover.need_query"));
        m_aiStatusOk = false;
        emit aiChanged();
        return;
    }
    const int gen = ++m_aiGen;
    m_aiBusy = true;
    m_aiStatus = tx(S("discover.thinking"));
    m_aiStatusOk = true;
    // прежняя подборка остаётся: при ошибке (кулдаун, лимит, сервис занят) она снова на экране, сверху — причина
    emit aiChanged();
    QPointer<SearchModel> self(this);
    QJsonObject body{{S("query"), q.left(300)}};
    if (fresh) {
        body.insert(S("fresh"), true);
        if (q == m_aiQuery && !m_aiRaw.isEmpty()) {
            QJsonArray exclude;
            for (const auto &v : m_aiRaw) {
                const QVariantMap film = v.toMap();
                for (const char *key : {"title", "original", "tmdbTitle"})
                    if (const QString name = film.value(S(key)).toString(); !name.isEmpty()) exclude.append(name);
            }
            body.insert(S("exclude"), exclude);
        }
    }
    m_lib->api().post(S("/api/search/ai-discovery"), body, [self, gen, q](const ApiResult &r) {
        if (!self || self->m_aiGen != gen) return;
        self->m_aiBusy = false;
        if (!r.ok()) {
            self->m_aiStatus = r.error.code == 404 ? tx(S("discover.server_old")) : ApiClient::describe(r.error);
            self->m_aiStatusOk = false;
            emit self->aiChanged();
            return;
        }
        QVariantList raw;
        for (const QJsonValue &v : r.json.value(S("items")).toArray()) {
            const QJsonObject o = v.toObject();
            const QString title = o.value(S("title")).toString().trimmed();
            if (title.isEmpty()) continue;
            QStringList genres;
            for (const QJsonValue &g : o.value(S("genres")).toArray())
                if (const QString t = g.toString().trimmed(); !t.isEmpty()) genres << t;
            const double rating = o.value(S("rating")).toDouble();
            const QString original = o.value(S("original")).toString().trimmed();
            raw << QVariantMap{
                {S("title"), title},
                {S("original"), original.compare(title, Qt::CaseInsensitive) == 0 ? QString() : original},
                {S("searchTitle"), trackerTitle(title, original, o.value(S("lang")).toString())},
                {S("year"), o.value(S("year")).toInt()},
                {S("series"), o.value(S("kind")).toString() == S("series")},
                {S("reason"), o.value(S("reason")).toString().trimmed()},
                {S("genres"), genres.join(S(" · "))},
                {S("poster"), o.value(S("poster")).toString()},
                {S("rating"), rating > 0 ? QLocale().toString(rating, 'f', 1) : QString()},
                {S("tmdbTitle"), o.value(S("tmdbTitle")).toString()},
            };
        }
        if (raw.isEmpty()) {
            self->m_aiStatus = tx(S("discover.nothing"));
            self->m_aiStatusOk = false;
            emit self->aiChanged();
            return;
        }
        self->m_aiRaw = raw;
        self->m_aiQuery = q;
        self->rematch(true);
    });
}

void SearchModel::leave() {
    BrowserBridge::instance().stopAsync();
}

} // namespace suslik::app
