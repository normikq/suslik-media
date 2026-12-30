#include "DownloadsModel.h"

#include "suslik/core/ApiClient.h"
#include "suslik/core/Search.h"
#include "suslik/core/Strings.h"

#include <QJsonArray>
#include <QLocale>
#include <QPointer>
#include <QRegularExpression>
#include <algorithm>
#include <cmath>

namespace suslik::app {
namespace {
QString S(const char *s) { return QString::fromUtf8(s); }
constexpr int JobRole = Qt::UserRole + 1;
constexpr int ActiveInterval = 5000;
constexpr int BackgroundInterval = 30000;
constexpr int LegacyProbeInterval = 60000;
constexpr int LibraryRetryInterval = 2500;
constexpr int FinishedHoldMs = 120000;
constexpr int AwaitingLibraryMs = 60000;
constexpr int NoPeers = 15; // AllDebrid: File not available - no peer
const QLocale Ru(QLocale::Russian);

QString usableName(const QString &name) {
    static const QRegularExpression placeholder(S(R"(^\s*(?:(?:no[\s._-]*name|unnamed|unknown|magnet(?:\s+\d+)?|torrent|без названия)(?:\.torrent)?|[\da-f]{40}|[\da-f]{64}|[a-z2-7]{32})\s*$)"),
                                                QRegularExpression::CaseInsensitiveOption);
    return placeholder.match(name).hasMatch() ? QString() : name.trimmed();
}

QString stateOf(const QJsonObject &d) {
    const int code = d.value(S("statusCode")).toInt(-1);
    if (code == NoPeers) return S("noSeeds");
    if (code >= 5) return S("failed");
    if (code == 2 || code == 3) return S("finishing");
    const QString text = d.value(S("status")).toString().trimmed().toLower();
    const bool downloading = code == 1 || text.contains(S("downloading")) || d.value(S("downloadSpeed")).toInteger() > 0;
    if (!downloading && (text.contains(S("compressing")) || text.contains(S("moving")) || text.contains(S("uploading"))))
        return S("finishing");
    if (downloading && d.value(S("seeders")).toInt(-1) == 0 && d.value(S("downloadSpeed")).toInteger() <= 0)
        return S("searching");
    return S(downloading ? "active" : "queued");
}
void removeFromSnapshot(QJsonArray &snapshot, qint64 id) {
    const auto row = std::find_if(snapshot.begin(), snapshot.end(), [id](const QJsonValue &value) {
        return value.toObject().value(S("id")).toInteger() == id;
    });
    if (row != snapshot.end()) snapshot.erase(row);
}

} // namespace

DownloadsModel::DownloadsModel(QObject *parent) : QAbstractListModel(parent) {
    m_timer.setInterval(BackgroundInterval);
    connect(&m_timer, &QTimer::timeout, this, &DownloadsModel::refresh);
    m_libraryRetryTimer.setSingleShot(true);
    m_libraryRetryTimer.setInterval(LibraryRetryInterval);
    connect(&m_libraryRetryTimer, &QTimer::timeout, this, &DownloadsModel::retryAwaitingLibrary);
}

void DownloadsModel::setLibrary(Library *library) {
    if (m_library == library) return;
    if (m_library) disconnect(m_library, nullptr, this, nullptr);
    m_library = library;
    if (m_library) {
        connect(m_library, &Library::authenticatedChanged, this, &DownloadsModel::resetSession);
        connect(m_library, &Library::magnetRemoved, this, &DownloadsModel::onMagnetRemoved);
        connect(m_library, &Library::versionChanged, this, [this] {
            if (m_legacy) syncLegacy();
            else renderRows();
        });
    }
    emit libraryChanged();
    resetSession();
}

void DownloadsModel::resetSession() {
    ++m_session;
    m_timer.stop();
    m_libraryRetryTimer.stop();
    m_actions.clear();
    m_snapshot = {};
    m_recent.clear();
    m_observed.clear();
    m_finished.clear();
    m_awaitingLibrary.clear();
    m_cancelledIds.clear();
    m_legacyInflight.clear();
    m_legacyRepoll.clear();
    m_titleHints.clear();
    m_legacyPoll.invalidate();
    m_legacyProbe.invalidate();
    beginResetModel();
    m_rows.clear();
    endResetModel();
    m_pending = m_loaded = false;
    m_legacy = false;
    m_refreshAfterRequest = false;
    m_awaitingRefreshInflight = false;
    m_error.clear();
    emit summaryChanged();
    emit statusChanged();
    if (!m_library || m_library->authenticated() != 1) return;
    refresh();
    m_timer.start();
}

void DownloadsModel::setActive(bool active) {
    if (m_active == active) return;
    m_active = active;
    m_timer.setInterval(active ? ActiveInterval : BackgroundInterval);
    emit activeChanged();
    if (active) refresh();
}

int DownloadsModel::rowCount(const QModelIndex &parent) const {
    return parent.isValid() ? 0 : int(m_rows.size());
}

QVariant DownloadsModel::data(const QModelIndex &index, int role) const {
    if (role != JobRole || !checkIndex(index, CheckIndexOption::IndexIsValid | CheckIndexOption::ParentIsInvalid)) return {};
    return m_rows.at(index.row()).fields;
}

QHash<int, QByteArray> DownloadsModel::roleNames() const { return {{JobRole, "job"}}; }

QString DownloadsModel::summary() const {
    QStringList parts;
    auto add = [&](const char *state, const char *key) {
        const auto count = std::count_if(m_rows.cbegin(), m_rows.cend(), [&](const Row &r) {
            return r.fields.value(S("state")).toString() == S(state);
        });
        if (count) parts << tx(S(key), {{"n", QString::number(count)}});
    };
    add("active", "downloads.count_active");
    add("searching", "downloads.count_searching");
    add("queued", "downloads.count_queued");
    add("finishing", "downloads.count_finishing");
    add("noSeeds", "downloads.count_no_seeds");
    add("failed", "downloads.count_failed");
    return parts.join(S(" · "));
}

void DownloadsModel::refresh() {
    if (!m_library || m_library->authenticated() != 1 || !m_actions.isEmpty()) return;
    if (m_pending) return;
    if (m_legacy && m_legacyProbe.isValid() && m_legacyProbe.elapsed() < LegacyProbeInterval) {
        pollLegacyItems();
        const int interval = m_active ? ActiveInterval : BackgroundInterval;
        if (!m_legacyPoll.isValid() || m_legacyPoll.elapsed() >= interval) {
            m_legacyPoll.restart();
            m_library->refresh();
        }
        renderRows();
        return;
    }
    m_pending = true;
    const auto session = m_session;
    QPointer<DownloadsModel> self(this);
    m_library->api().get(S("/api/downloads"), [self, session](const ApiResult &r) {
        if (!self || self->m_session != session) return;
        self->m_pending = false;
        if (self->m_refreshAfterRequest) {
            self->m_refreshAfterRequest = false;
            self->refresh();
            return;
        }
        const auto downloads = r.json.value(S("downloads"));
        if (r.ok() && downloads.isArray()) {
            self->m_legacy = false;
            self->m_error.clear();
            self->apply(downloads.toArray());
            self->m_loaded = true;
        } else if (r.code == 404 || r.error.code == 404) {
            self->m_legacy = true;
            self->m_legacyPoll.start();
            self->m_legacyProbe.start();
            self->m_error.clear();
            self->m_loaded = true;
            self->syncLegacy();
            self->pollLegacyItems();
            self->m_library->refresh();
        } else {
            self->m_error = r.ok() ? tx(S("downloads.unavailable")) : ApiClient::describe(r.error);
        }
        emit self->statusChanged();
    });
}

void DownloadsModel::pollLegacyItems() {
    if (!m_library || m_library->authenticated() != 1) return;
    for (const auto &row : std::as_const(m_rows)) {
        const int code = row.download.value(S("statusCode")).toInt(-1);
        if (code >= 4) continue;
        pollLegacyItem(row.id);
    }
}

void DownloadsModel::pollLegacyItem(qint64 id) {
    if (!m_library || m_library->authenticated() != 1 || !m_legacy) return;
    if (m_legacyInflight.contains(id)) {
        m_legacyRepoll.insert(id);
        return;
    }
    m_legacyRepoll.remove(id);
    m_legacyInflight.insert(id);
    const auto session = m_session;
    QPointer<DownloadsModel> self(this);
    m_library->api().get(S("/api/magnets/%1").arg(id), [self, session, id](const ApiResult &r) {
        if (!self || self->m_session != session) return;
        self->m_legacyInflight.remove(id);
        if (r.ok()) self->observe(id, r.json.toVariantMap());
        if (!self->m_legacyRepoll.remove(id) || !self->m_legacy) return;
        const auto row = std::find_if(self->m_rows.cbegin(), self->m_rows.cend(),
                                      [id](const Row &x) { return x.id == id; });
        if (row != self->m_rows.cend() && row->download.value(S("statusCode")).toInt(-1) < 4)
            self->pollLegacyItem(id);
    });
}

QVariantMap DownloadsModel::fields(const QJsonObject &d) const {
    const auto id = d.value(S("id")).toInteger();
    const LibraryItem *item = m_library->item(id);
    const auto libraryName = item ? usableName(item->m.name) : QString();
    auto name = usableName(d.value(S("name")).toString());
    if (name.isEmpty()) name = libraryName;
    if (name.isEmpty()) name = usableName(d.value(S("submittedName")).toString());
    if (name.isEmpty()) name = m_titleHints.value(id);
    if (libraryName != name || name.isEmpty()) item = nullptr;
    const auto fallback = item || name.isEmpty() ? QList<LibraryItem>() : prepareItems({Magnet{.id = id, .name = name}});
    if (!item && !fallback.isEmpty()) item = &fallback.first();
    QString title = item ? m_library->titleOf(*item) : name;
    if (title.isEmpty()) title = name.isEmpty() ? tx(S("downloads.reading_name")) : name;
    const QString poster = item ? m_library->posterPath(item->posterQueries, item->m.id) : QString();
    const QString year = item ? m_library->yearOf(*item) : QString();
    const QString state = stateOf(d);
    const bool failed = state == S("failed") || state == S("noSeeds");
    const bool canManage = d.value(S("canManage")).toBool(true);
    const bool ownerKnown = !m_recent.contains(id);
    const int code = d.value(S("statusCode")).toInt(-1);
    const auto size = d.value(S("size")).toInteger();
    const auto got = d.value(S("downloaded")).toInteger(-1);
    const auto speed = d.value(S("downloadSpeed")).toInteger();
    const double progress = size > 0 && got >= 0 ? std::clamp(double(got) / double(size), 0.0, 1.0) : -1;
    const qint64 minutes = speed > 0 && got >= 0 && size > got ? qint64(std::ceil(double(size - got) / speed / 60)) : 0;
    QString bytes;
    if (got > 0) bytes = Ru.formattedDataSize(got, 1, QLocale::DataSizeTraditionalFormat);
    if (size > 0) {
        const auto total = Ru.formattedDataSize(size, 1, QLocale::DataSizeTraditionalFormat);
        bytes = got >= 0 ? tx(S("downloads.bytes_of"), {{"got", got == 0 ? S("0") : bytes}, {"total", total}}) : total;
    }
    const auto release = ReleaseParser::parse(name);
    const QString releaseYear = year.isEmpty() && release.year ? QString::number(*release.year) : year;
    QStringList subtitle;
    if (!releaseYear.isEmpty()) subtitle << releaseYear;
    if (release.resolution != Resolution::UNKNOWN) subtitle << label(release.resolution);
    if (release.ripType != RipType::UNKNOWN) subtitle << label(release.ripType);
    return {{S("id"), id}, {S("title"), title}, {S("name"), name}, {S("year"), releaseYear},
            {S("subtitle"), subtitle.join(S(" · "))}, {S("poster"), poster}, {S("state"), state},
            {S("providerStatus"), d.value(S("status")).toString()}, {S("bytes"), bytes}, {S("progress"), progress},
            {S("speed"), state == S("active") && speed > 0 ? Ru.formattedDataSize(speed, 1, QLocale::DataSizeTraditionalFormat) : QString()},
            {S("eta"), state == S("active") && minutes > 0 ? Ru.toString(minutes) : QString()},
            {S("failed"), failed}, {S("hasPartial"), got > 0},
            {S("canRetry"), !m_legacy && ownerKnown && canManage && failed && code != 8 && code != 11},
            {S("canCancel"), !m_legacy}, {S("canManage"), canManage}, {S("ownerKnown"), ownerKnown},
            {S("busy"), m_actions.contains(id)}, {S("retrying"), m_actions.value(id, false)}};
}

void DownloadsModel::updateDisplay() {
    for (int i = 0; i < rowCount(); ++i) {
        auto &row = m_rows[i];
        const auto next = fields(row.download);
        if (next == row.fields) continue;
        row.fields = next;
        emit dataChanged(index(i), index(i), {JobRole});
    }
}

void DownloadsModel::apply(const QJsonArray &downloads) {
    m_snapshot = downloads;
    renderRows();
}

void DownloadsModel::syncLegacy() {
    QJsonArray downloads;
    for (const auto &item : m_library->items()) {
        const auto &m = item.m;
        if (!m.mine || m.ready()) continue;
        downloads.append(QJsonObject{{S("id"), m.id}, {S("name"), m.name}, {S("statusCode"), m.statusCode},
                                     {S("status"), m.status}, {S("size"), m.size}, {S("downloaded"), m.downloaded}});
    }
    apply(downloads);
}

void DownloadsModel::track(qint64 id, const QString &name) {
    if (!m_library || m_library->authenticated() != 1 || id <= 0) return;
    if (m_pending) m_refreshAfterRequest = true;
    m_observed.remove(id);
    m_finished.remove(id);
    m_awaitingLibrary.remove(id);
    m_cancelledIds.remove(id);
    m_legacyRepoll.remove(id);
    removeFromSnapshot(m_snapshot, id);
    if (const auto title = usableName(name); !title.isEmpty()) m_titleHints.insert(id, title);
    const QJsonObject queued{{S("id"), id}, {S("statusCode"), 0}};
    m_recent.insert(id, {queued, QDeadlineTimer(120000)});
    renderRows();
    refresh();
}

void DownloadsModel::observe(qint64 id, const QVariantMap &status) {
    if (!m_library || m_library->authenticated() != 1) return;
    if (!m_recent.contains(id) && std::none_of(m_rows.cbegin(), m_rows.cend(), [id](const Row &r) { return r.id == id; })) return;
    const auto reported = QJsonObject::fromVariantMap(status);
    if (!reported.value(S("statusCode")).isDouble()) return;
    if (reported.value(S("statusCode")).toInt() == 4 || reported.value(S("ready")).toBool()) {
        m_recent.remove(id);
        m_observed.remove(id);
        m_legacyRepoll.remove(id);
        m_finished.insert(id, QDeadlineTimer(FinishedHoldMs));
        if (const LibraryItem *it = m_library->item(id); !it || !it->m.ready())
            enqueueAwaitingLibrary(id);
    } else {
        m_observed.insert(id, {reported, QDeadlineTimer(35000)});
    }
    renderRows();
}

void DownloadsModel::onMagnetRemoved(qint64 id) {
    if (id <= 0) return;
    m_recent.remove(id);
    m_observed.remove(id);
    m_finished.remove(id);
    m_awaitingLibrary.remove(id);
    m_legacyRepoll.remove(id);
    if (std::any_of(m_rows.cbegin(), m_rows.cend(), [id](const Row &r) { return r.id == id; }))
        m_cancelledIds.insert(id);
    if (m_awaitingLibrary.isEmpty()) m_libraryRetryTimer.stop();
    removeFromSnapshot(m_snapshot, id);
    renderRows();
}

void DownloadsModel::enqueueAwaitingLibrary(qint64 id) {
    const bool seen = m_library && m_library->item(id) != nullptr;
    auto it = m_awaitingLibrary.find(id);
    if (it == m_awaitingLibrary.end()) {
        m_awaitingLibrary.insert(id, Awaiting{QDeadlineTimer(AwaitingLibraryMs), seen, 0});
    } else {
        it->deadline = QDeadlineTimer(AwaitingLibraryMs);
        it->seenInLibrary = it->seenInLibrary || seen;
        it->missingChecks = 0;
    }
}

void DownloadsModel::renderRows() {
    auto isReadyInLibrary = [this](qint64 id) {
        const LibraryItem *it = m_library ? m_library->item(id) : nullptr;
        return it && it->m.ready();
    };
    for (auto it = m_finished.begin(); it != m_finished.end();) {
        if (it->hasExpired() || isReadyInLibrary(it.key())) it = m_finished.erase(it);
        else ++it;
    }
    QHash<qint64, QJsonObject> next;
    for (const auto &entry : m_snapshot) {
        const auto d = entry.toObject();
        const auto id = d.value(S("id")).toInteger();
        if (id <= 0 || !d.value(S("statusCode")).isDouble()) continue;
        if (d.value(S("statusCode")).toInt() == 4 || d.value(S("ready")).toBool()) {
            m_recent.remove(id);
            continue;
        }
        if (isReadyInLibrary(id) || m_finished.contains(id)) {
            m_recent.remove(id);
            continue;
        }
        next.insert(id, d);
        m_recent.remove(id);
    }
    QSet<qint64> expiredRecent;
    for (auto it = m_recent.begin(); it != m_recent.end();) {
        if (isReadyInLibrary(it.key()) || m_finished.contains(it.key())) {
            it = m_recent.erase(it);
        } else if (it->deadline.hasExpired()) {
            expiredRecent.insert(it.key());
            it = m_recent.erase(it);
        } else {
            next.insert(it.key(), it->download);
            ++it;
        }
    }
    const auto &audio = m_library->voiceOvers();
    for (const auto &magnet : audio) next.remove(magnet.id);
    for (auto it = m_observed.begin(); it != m_observed.end();) {
        auto d = next.find(it.key());
        if (d == next.end() || it->deadline.hasExpired()) { it = m_observed.erase(it); continue; }
        const auto &status = it->download;
        const int code = status.value(S("statusCode")).toInt();
        if (code == 4 || status.value(S("ready")).toBool()) {
            next.erase(d);
        } else if (m_legacy || m_recent.contains(it.key())) {
            for (const auto &key : {S("statusCode"), S("status"), S("size"), S("downloaded"), S("seeders"), S("downloadSpeed")})
                if (status.contains(key)) (*d)[key] = status.value(key);
            const auto filename = usableName(status.value(S("filename")).toString());
            if (!filename.isEmpty()) (*d)[S("name")] = filename;
        }
        ++it;
    }
    for (auto it = m_titleHints.begin(); it != m_titleHints.end();) {
        if (!next.contains(it.key())) it = m_titleHints.erase(it);
        else ++it;
    }
    bool leftQueue = false;
    for (int i = rowCount() - 1; i >= 0; --i) {
        auto &row = m_rows[i];
        if (auto d = next.take(row.id); !d.isEmpty()) {
            // Некоторые ответы AllDebrid опускают счётчик у остановившейся раздачи.
            for (const auto &key : {S("size"), S("downloaded")})
                if (!d.value(key).isDouble() && row.download.value(key).isDouble()) d[key] = row.download.value(key);
            row.download = d;
            continue;
        }
        const qint64 removedId = row.id;
        const bool recentExpired = expiredRecent.contains(removedId);
        if (!recentExpired) leftQueue = true;
        if (!m_cancelledIds.remove(removedId) && !recentExpired && !isReadyInLibrary(removedId)) {
            const bool isVoiceOver = std::any_of(audio.cbegin(), audio.cend(), [removedId](const Magnet &m) { return m.id == removedId; });
            if (!isVoiceOver) enqueueAwaitingLibrary(removedId);
        }
        beginRemoveRows({}, i, i);
        m_rows.removeAt(i);
        endRemoveRows();
    }
    auto ids = next.keys();
    std::sort(ids.begin(), ids.end(), std::greater<>());
    for (const auto id : ids) {
        const auto pos = std::lower_bound(m_rows.cbegin(), m_rows.cend(), id, [](const Row &row, qint64 key) { return row.id > key; });
        const int offset = int(pos - m_rows.cbegin());
        const auto d = next.take(id);
        beginInsertRows({}, offset, offset);
        m_rows.insert(offset, Row{id, d, fields(d)});
        endInsertRows();
    }
    updateDisplay();
    emit summaryChanged();
    syncAwaitingLibrary(leftQueue);
}

void DownloadsModel::syncAwaitingLibrary(bool immediateRefresh) {
    if (!m_library) return;
    const auto &audio = m_library->voiceOvers();
    for (auto it = m_awaitingLibrary.begin(); it != m_awaitingLibrary.end();) {
        const LibraryItem *item = m_library->item(it.key());
        const bool ready = item && item->m.ready();
        const bool isVoiceOver = std::any_of(audio.cbegin(), audio.cend(), [&](const Magnet &m) { return m.id == it.key(); });
        if (ready || isVoiceOver || it->deadline.hasExpired()) it = m_awaitingLibrary.erase(it);
        else ++it;
    }
    if (immediateRefresh) {
        if (!m_awaitingLibrary.isEmpty()) triggerAwaitingRefresh();
        else m_library->refresh();
    }
    if (m_awaitingLibrary.isEmpty()) m_libraryRetryTimer.stop();
    else if (!m_awaitingRefreshInflight && !m_libraryRetryTimer.isActive()) m_libraryRetryTimer.start();
}

void DownloadsModel::triggerAwaitingRefresh() {
    if (!m_library || m_library->authenticated() != 1 || m_awaitingLibrary.isEmpty()) {
        m_libraryRetryTimer.stop();
        return;
    }
    if (m_awaitingRefreshInflight) return;
    m_awaitingRefreshInflight = true;
    m_libraryRetryTimer.stop();
    const auto session = m_session;
    QPointer<DownloadsModel> self(this);
    m_library->refreshThen([self, session]() {
        if (!self || self->m_session != session) return;
        self->m_awaitingRefreshInflight = false;
        self->onAwaitingLibraryChecked();
    });
}

void DownloadsModel::onAwaitingLibraryChecked() {
    if (!m_library || m_library->authenticated() != 1) {
        m_awaitingLibrary.clear();
        m_libraryRetryTimer.stop();
        return;
    }
    const bool freshLibraryOk = m_library->statusKind() == 1;
    const auto &audio = m_library->voiceOvers();
    for (auto it = m_awaitingLibrary.begin(); it != m_awaitingLibrary.end();) {
        const LibraryItem *item = m_library->item(it.key());
        const bool ready = item && item->m.ready();
        const bool isVoiceOver = std::any_of(audio.cbegin(), audio.cend(), [&](const Magnet &m) { return m.id == it.key(); });
        if (ready || isVoiceOver || it->deadline.hasExpired()) {
            it = m_awaitingLibrary.erase(it);
            continue;
        }
        if (freshLibraryOk) {
            if (!item) {
                ++it->missingChecks;
                if (it->missingChecks >= (it->seenInLibrary ? 1 : 2)) {
                    it = m_awaitingLibrary.erase(it);
                    continue;
                }
            } else {
                it->seenInLibrary = true;
                it->missingChecks = 0;
            }
        }
        ++it;
    }
    if (m_awaitingLibrary.isEmpty()) m_libraryRetryTimer.stop();
    else m_libraryRetryTimer.start();
}

void DownloadsModel::retryAwaitingLibrary() {
    if (!m_library || m_library->authenticated() != 1) {
        m_awaitingLibrary.clear();
        return;
    }
    syncAwaitingLibrary(false);
    if (m_awaitingLibrary.isEmpty()) return;
    triggerAwaitingRefresh();
}

void DownloadsModel::retry(qint64 id) { change(id, true); }
void DownloadsModel::cancel(qint64 id) { change(id, false); }

void DownloadsModel::change(qint64 id, bool retrying) {
    if (!m_library || m_library->authenticated() != 1 || m_legacy || m_actions.contains(id)) return;
    const auto row = std::find_if(m_rows.cbegin(), m_rows.cend(), [id](const Row &r) { return r.id == id; });
    if (row == m_rows.cend() || !(retrying ? row->fields.value(S("canRetry")).toBool() : row->fields.value(S("canCancel")).toBool())) return;
    m_actions.insert(id, retrying);
    if (m_pending) m_refreshAfterRequest = true;
    updateDisplay();
    const auto session = m_session;
    QPointer<DownloadsModel> self(this);
    m_library->api().post(S("/api/downloads/%1/%2").arg(id).arg(retrying ? S("retry") : S("cancel")), {},
        [self, session, id, retrying](const ApiResult &r) {
            if (!self || self->m_session != session) return;
            self->m_actions.remove(id);
            if (r.ok() && !retrying) {
                emit self->m_library->magnetRemoved(id);
            } else {
                self->updateDisplay();
                if (!r.ok()) emit self->actionFailed(ApiClient::describe(r.error));
            }
            self->refresh();
        });
}

} // namespace suslik::app
