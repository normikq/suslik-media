// Плеер и комната «Вместе»: что комнате видно и что она может (PlayerView.kt: partyGuest, SyncHooks).
#include "../Library.h"
#include "PlayerModel.h"
#include "MpvEngine.h"
#include "../party/Party.h"

#include <QDateTime>
#include <QScopedValueRollback>

namespace suslik::app {

namespace {
qint64 nowMs() { return QDateTime::currentMSecsSinceEpoch(); }
} // namespace

bool PlayerModel::partyGuest() const {
    const Party *p = Party::instance();
    return p && m_open && !m_closing && p->guest() && matchesCurrentRoomFile();
}

bool PlayerModel::partyFilm() const {
    const Party *p = Party::instance();
    return p && m_open && !m_closing && p->inRoom() && matchesCurrentRoomFile();
}

bool PlayerModel::playLocked() const {
    const Party *p = Party::instance();
    return partyGuest() && (!p->playing() || p->waiting());
}

QString PlayerModel::entryLabel() const {
    const int i = m_queue.size() > 1 ? m_index : m_req.startIndex;
    if (i >= 0 && i < m_req.presence.size()) {
        const Presence &pr = m_req.presence[i];
        return pr.episode ? pr.title + QStringLiteral(" · ") + *pr.episode : pr.title;
    }
    return m_title;
}

qint64 PlayerModel::engineMs() const { return m_engine->timeMs(); }

qint64 PlayerModel::syncTimeMs() const {
    if (nowMs() - m_lastSeekAt < 2500) return m_time;
    const qint64 e = m_engine->timeMs();
    return e > 0 ? e : m_time;
}

bool PlayerModel::running() const { return m_playing && m_engine->playing(); }

void PlayerModel::roomSetPaused(bool p) {
    if (paused() == p) return;
    m_byRoom = true;
    togglePause();
    m_byRoom = false;
}

void PlayerModel::roomSeekTo(qint64 t) {
    m_byRoom = true;
    seekTo(t);
    m_byRoom = false;
}

bool PlayerModel::roomPlayEntry(int i) {
    const QScopedValueRollback<bool> byRoom(m_byRoom, true);
    return selectEntry(i);
}

bool PlayerModel::followsRoomFile() const {
    const auto *party = Party::instance();
    if (!m_open || m_closing || !party || !party->file()) return false;
    if (matchesCurrentRoomFile()) return true;
    const int i = findEpisodeIndex(*party->file());
    return i >= 0 && i != m_index && (canOpenEntry(i) || m_queueState == QueueState::Loading);
}

void PlayerModel::engineRate(double r) { m_engine->setRate(r); }

std::optional<QString> PlayerModel::edition() const {
    if (!m_lib) return std::nullopt;
    const QString k = activeWatchKey();
    if (const auto src = m_lib->filmSource(k)) {
        const QString ed = core::effectiveFilmEdition(src->item, src->file);
        return ed.isEmpty() ? std::nullopt : std::optional<QString>(ed);
    }
    const qint64 magId = k.section(QLatin1Char('|'), 0, 0).toLongLong();
    const core::LibraryItem *it = magId > 0 ? m_lib->item(magId) : m_lib->item(m_req.magnetId);
    if (!it || isCollection(it->playable, &it->m) || it->playable.isMovie()) return std::nullopt;
    if (const auto ai = it->m.acceptedAi(); ai && ai->edition && !ai->edition->isEmpty() && *ai->edition != QLatin1String("default")) {
        return ai->edition;
    }
    const QString parsed = core::parseEdition(it->m.name);
    if (!parsed.isEmpty() && parsed != QLatin1String("default")) return parsed;
    return std::nullopt;
}

int PlayerModel::findEpisodeIndex(const core::PartyFileRef &f) const {
    if (const int d = int(m_req.watchKeys.indexOf(f.key)); d >= 0) return d;
    bool isFilmOrCol = m_req.collection;
    if (!isFilmOrCol && m_lib && m_req.magnetId > 0) {
        if (const auto *it = m_lib->item(m_req.magnetId)) {
            isFilmOrCol = isCollection(it->playable, &it->m) || it->playable.isMovie();
        }
    }
    if (isFilmOrCol) {
        // For movies and collections, never trust room.file.variants without verifying film identity and edition.
        for (const auto &v : f.variants) {
            const int i = int(m_req.watchKeys.indexOf(v.key));
            if (i >= 0 && entryMatchesRoomFile(i, f, localVariantsForEntry(i))) return i;
        }
        for (int i = 0; i < m_req.watchKeys.size(); ++i) {
            if (entryMatchesRoomFile(i, f, localVariantsForEntry(i))) return i;
        }
        return -1;
    }
    auto isMovieId = [](const QString &id) {
        const QString s = id.trimmed();
        return s.startsWith(QLatin1String("tmdb:movie:"))
            || s.startsWith(QLatin1String("m:"))
            || s.startsWith(QLatin1String("cid:m:"))
            || s.startsWith(QLatin1String("cid:tmdb:movie:"));
    };
    const bool roomIsMovieById = f.canonicalId && isMovieId(*f.canonicalId);
    const qint64 roomMag = f.key.section(QLatin1Char('|'), 0, 0).toLongLong();
    bool roomIsMovieLocally = false;
    if (m_lib && roomMag > 0) {
        if (const auto *it = m_lib->item(roomMag)) {
            roomIsMovieLocally = isCollection(it->playable, &it->m) || it->playable.isMovie();
        }
    }
    if (roomIsMovieById || roomIsMovieLocally) return -1;
    // Две раздачи, которые медиатека считает версиями одной работы, — та же работа и без canonical_id
    bool hint = false;
    if (m_lib && m_req.magnetId > 0 && roomMag > 0) {
        for (const auto &ver : m_lib->versionsOf(m_req.magnetId))
            if (ver.m.id == roomMag) { hint = true; break; }
    }
    return f.resolveIndex(m_req.watchKeys, m_canonicalId, hint);
}

} // namespace suslik::app
