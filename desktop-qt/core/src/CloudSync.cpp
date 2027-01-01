#include "suslik/core/CloudSync.h"
#include "suslik/core/ApiClient.h"
#include "suslik/core/Store.h"

#include <QDateTime>
#include <QHash>
#include <QJsonArray>
#include <QPointer>
#include <QRegularExpression>
#include <QSet>
#include <algorithm>
#include <utility>

namespace suslik::core {

namespace {

bool isFilmKey(const QString &k) {
    static const QRegularExpression re(QStringLiteral(R"(\Am\d+\z)"));
    return re.match(k).hasMatch();
}

std::optional<WatchEntry> parseWatch(const QString &key, const std::optional<QString> &v) {
    if (!v) return std::nullopt;
    const QStringList p = v->split(QLatin1Char('|'));
    if (p.size() < 3) return std::nullopt;
    bool ok = false;
    const qint64 pos = p[0].toLongLong(&ok);
    if (!ok) return std::nullopt;
    const std::optional<QString> cid = (p.size() >= 4 && !p[3].isEmpty()) ? std::optional<QString>(p[3]) : std::nullopt;
    const QString playback = p.value(4);
    const qint64 playbackPos = playback.toLongLong(&ok);
    return WatchEntry{key, pos, p[1].toLongLong(), p[2].toLongLong(), cid,
                      ok ? std::optional<qint64>(playbackPos) : std::nullopt, playback == QLatin1String("mirror")};
}
} // namespace

void DesktopSyncStore::setUserId(const std::optional<QString> &id) {
    auto &legacy = Store::of(QStringLiteral("sync"));
    const QString user = WatchSync::eligible(id) ? *id : QString();
    QString owner = legacy.get(QStringLiteral("owner")).value_or(QString());
    if (owner.isEmpty()) {
        owner = legacy.get(QStringLiteral("cursor")).value_or(QString()).section(QLatin1Char('|'), 0, 0);
        if (!WatchSync::eligible(owner)) owner = user;
        if (!owner.isEmpty()) legacy.put(QStringLiteral("owner"), owner);
    }
    m_scope = owner == user ? QString() : (user.isEmpty() ? QStringLiteral("local") : user);
}

Store &DesktopSyncStore::accountStore(const QString &name) const {
    return Store::of(m_scope.isEmpty() ? name : name + QLatin1Char('_') + m_scope);
}

std::optional<WatchEntry> DesktopSyncStore::watch(const QString &key) { return parseWatch(key, accountStore(QStringLiteral("watch")).get(key)); }

void DesktopSyncStore::putWatch(const WatchEntry &e) {
    QString value = QStringLiteral("%1|%2|%3").arg(e.pos).arg(e.len).arg(e.at);
    // Keep the first four fields compatible with existing readers.
    if (e.cid || e.playbackPos || e.mirrored) value += QLatin1Char('|') + e.cid.value_or(QString());
    if (e.mirrored) value += QStringLiteral("|mirror");
    else if (e.playbackPos) value += QLatin1Char('|') + QString::number(*e.playbackPos);
    accountStore(QStringLiteral("watch")).put(e.key, value);
}

qint64 DesktopSyncStore::trackAt(const QString &key) { return accountStore(QStringLiteral("player_ui")).get(QStringLiteral("trackAt:") + key).value_or(QString()).toLongLong(); }

void DesktopSyncStore::putTrack(const TrackEntry &e) {
    if (e.audio) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("audio:") + e.key, *e.audio);
    if (e.spu) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("spu:") + e.key, *e.spu);
    if (e.quality) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("vquality:") + e.key, *e.quality);
    if (e.cid && e.key != QLatin1String(WatchSync::ANY)) {
        accountStore(QStringLiteral("player_ui")).put(QStringLiteral("cid:") + e.key, *e.cid);
        if (e.audio) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("audio:c") + *e.cid, *e.audio);
        if (e.spu) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("spu:c") + *e.cid, *e.spu);
        if (e.quality) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("vquality:c") + *e.cid, *e.quality);
    }
    accountStore(QStringLiteral("player_ui")).put(QStringLiteral("trackAt:") + e.key, QString::number(e.at));
}

QList<WatchEntry> DesktopSyncStore::allWatch() {
    QList<WatchEntry> out;
    for (const QString &k : accountStore(QStringLiteral("watch")).keys())
        if (auto e = parseWatch(k, accountStore(QStringLiteral("watch")).get(k))) out << *e;
    return out;
}

QList<TrackEntry> DesktopSyncStore::allTracks() {
    QHash<QString, qint64> seen;
    for (const WatchEntry &w : allWatch())
        if (const auto k = WatchSync::filmKeyOf(w.key); k && w.at > seen.value(*k)) seen[*k] = w.at;
    QSet<QString> keys;
    for (const QString &k : accountStore(QStringLiteral("player_ui")).keys()) {
        QString rest;
        if (k.startsWith(QLatin1String("audio:"))) rest = k.mid(6);
        else if (k.startsWith(QLatin1String("spu:"))) rest = k.mid(4);
        else if (k.startsWith(QLatin1String("vquality:"))) rest = k.mid(9);
        else continue;
        if (rest == QLatin1String(WatchSync::ANY) || isFilmKey(rest)) keys.insert(rest);
    }
    QList<TrackEntry> out;
    for (const QString &k : keys) {
        qint64 at = trackAt(k);
        if (at <= 0) {
            if (k == QLatin1String(WatchSync::ANY)) {
                for (const qint64 v : seen) at = std::max(at, v);
            } else {
                at = seen.value(k);
            }
        }
        if (at <= 0) continue;
        out << TrackEntry{k, accountStore(QStringLiteral("player_ui")).get(QStringLiteral("audio:") + k), accountStore(QStringLiteral("player_ui")).get(QStringLiteral("spu:") + k), std::nullopt,
                          accountStore(QStringLiteral("player_ui")).get(QStringLiteral("vquality:") + k),
                          k == QLatin1String(WatchSync::ANY) ? std::nullopt : accountStore(QStringLiteral("player_ui")).get(QStringLiteral("cid:") + k), at};
    }
    return out;
}

std::optional<QString> DesktopSyncStore::cursor() { return accountStore(QStringLiteral("sync")).get(QStringLiteral("cursor")); }

void DesktopSyncStore::setCursor(const std::optional<QString> &c) { accountStore(QStringLiteral("sync")).put(QStringLiteral("cursor"), c); }

CloudSync::CloudSync(ApiClient &api, QObject *parent) : QObject(parent), m_api(api), m_sync(std::make_unique<WatchSync>(m_store)) {
    m_store.setUserId(std::nullopt);
    m_timer.setInterval(60000);
    connect(&m_timer, &QTimer::timeout, this, [this] { m_kicked = false; tick(); });
}

CloudSync::~CloudSync() = default;

void CloudSync::setUserId(const std::optional<QString> &id) {
    if (m_user != id) {
        ++m_accountGeneration;
        m_watchAnchors.clear();
        m_nextAnchorSeq = 1;
        m_sync = std::make_unique<WatchSync>(m_store);
        m_lastPull = m_lastPush = 0;
        m_user = id;
    }
    m_store.setUserId(id);
    kick();
}

void CloudSync::noteWatch(const QString &key, qint64 pos, qint64 len, qint64 at, const std::optional<QString> &cid,
                          std::optional<qint64> playbackPos, bool mirrored, const std::optional<SubtitleState> &subState,
                          const std::optional<QString> &playId, std::optional<qint64> seq) {
    const WatchEntry entry{key, pos, len, at, cid, playbackPos, mirrored, subState, seq, playId};
    m_store.putWatch(entry);
    if (WatchSync::eligible(m_user)) m_sync->noteWatch(entry);
}

bool CloudSync::resetLocalWatch(const QString &key, qint64 requestedAt) {
    m_watchAnchors.erase(std::remove_if(m_watchAnchors.begin(), m_watchAnchors.end(), [&](const QJsonObject &anchor) {
        return anchor.value(QStringLiteral("key")).toString() == key
            && anchor.value(QStringLiteral("at")).toInteger() <= requestedAt;
    }), m_watchAnchors.end());
    return m_sync->resetLocalWatch(key, requestedAt);
}

void CloudSync::noteWatchAnchor(const WatchEntry &entry, bool seek, bool progress, bool urgent, bool subBoundary) {
    if (!WatchSync::eligible(m_user)) return;
    constexpr qsizetype MAX_ANCHORS = 128;
    const qint64 seq = entry.seq.value_or(m_nextAnchorSeq);
    if (seq >= m_nextAnchorSeq) m_nextAnchorSeq = seq + 1;
    QJsonObject anchor{{QStringLiteral("key"), entry.key}, {QStringLiteral("pos"), entry.pos},
                       {QStringLiteral("len"), entry.len}, {QStringLiteral("at"), entry.at},
                       {QStringLiteral("seq"), seq}};
    if (entry.cid) anchor.insert(QStringLiteral("cid"), *entry.cid);
    if (entry.playbackPos) anchor.insert(QStringLiteral("playbackPos"), *entry.playbackPos);
    if (entry.playId && !entry.playId->isEmpty()) anchor.insert(QStringLiteral("playId"), *entry.playId);
    if (seek) anchor.insert(QStringLiteral("seek"), true);
    if (progress) anchor.insert(QStringLiteral("progress"), true);
    if (subBoundary) anchor.insert(QStringLiteral("subBoundary"), true);
    if (entry.subState && entry.subState->state != QLatin1String("unknown"))
        anchor.insert(QStringLiteral("subState"), entry.subState->toJson());
    m_watchAnchors.append(anchor);
    while (m_watchAnchors.size() > MAX_ANCHORS) m_watchAnchors.removeFirst();
    if (urgent) kick();
}

void CloudSync::noteTrack(const QString &filmKey, const std::optional<QString> &audio, const std::optional<QString> &spu,
                          const std::optional<QString> &cid, const std::optional<QString> &quality) {
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    for (const QString &k : {filmKey, QString::fromLatin1(WatchSync::ANY)}) {
        const bool isAny = (k == QLatin1String(WatchSync::ANY));
        if (!isAny && !isFilmKey(k)) continue; // фильм не из библиотеки
        accountStore(QStringLiteral("player_ui")).put(QStringLiteral("trackAt:") + k, QString::number(now));
        if (!isAny && cid) accountStore(QStringLiteral("player_ui")).put(QStringLiteral("cid:") + k, *cid);
        if (WatchSync::eligible(m_user)) {
            m_sync->noteTrack({k, audio, spu, std::nullopt, quality, isAny ? std::nullopt : cid, now});
        }
    }
}

void CloudSync::kick() {
    m_kicked = true;
    QMetaObject::invokeMethod(this, [this] { tick(); }, Qt::QueuedConnection);
}

void CloudSync::start() {
    m_timer.start();
    kick();
}

void CloudSync::tick() {
    if (m_busy) return;
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    // Сразу — по kick(); своё во время просмотра — раз в 2 минуты; чужое — раз в 5 минут
    const bool due = m_kicked || !m_watchAnchors.isEmpty() ||
                     (m_sync->hasPending() && now - m_lastPush > 2 * 60000LL) || now - m_lastPull > 5 * 60000LL;
    m_kicked = false;
    if (!due || !WatchSync::eligible(m_user)) return;
    // Отсчёт двух минут — от раунда, который правда отправил своё: раунд «за чужим» без своих изменений
    // не должен откладывать прогресс, появившийся сразу после него.
    if (m_sync->hasPending()) m_lastPush = now;
    m_busy = true;
    round(*m_user, 0, 0, now);
}

void CloudSync::round(const QString &user, int rounds, int changedSoFar, qint64 startedAt, bool pushedWatch) {
    WatchSync::Sent sent = m_sync->request(user);
    sent.body.insert(QStringLiteral("owner"), user);
    QJsonArray anchors;
    for (const QJsonObject &anchor : std::as_const(m_watchAnchors)) {
        anchors.append(anchor);
        if (anchors.size() >= WatchSync::BATCH) break;
    }
    if (!anchors.isEmpty()) sent.body.insert(QStringLiteral("watchAnchors"), anchors);
    // ответ приходит от ApiClient: он живёт дольше синхронизации
    QPointer<CloudSync> self(this);
    m_api.post(QString::fromLatin1(WatchSync::PATH), sent.body, [this, self, sent, anchors, user, rounds, changedSoFar, startedAt, pushedWatch,
                                                                  generation = m_accountGeneration](const ApiResult &r) {
        if (!self) return;
        if (m_accountGeneration != generation) {
            m_busy = false;
            kick();
            return;
        }
        if (!r.ok()) {
            emit log(QStringLiteral("[sync] failed: ") + r.error.message);
            m_lastPull = startedAt - 4 * 60000LL; // повтор через минуту, а не через пять
            m_busy = false;
            if (m_kicked) kick();
            if (m_user == user && (pushedWatch || changedSoFar > 0)) emit watchSynchronized();
            return;
        }
        if (m_user == user) {
            QSet<qint64> sentSeqs;
            sentSeqs.reserve(anchors.size());
            for (const QJsonValue &value : anchors) sentSeqs.insert(value.toObject().value(QStringLiteral("seq")).toInteger());
            m_watchAnchors.erase(std::remove_if(m_watchAnchors.begin(), m_watchAnchors.end(), [&](const QJsonObject &anchor) {
                return sentSeqs.contains(anchor.value(QStringLiteral("seq")).toInteger());
            }), m_watchAnchors.end());
        }
        const int changed = changedSoFar + m_sync->onResponse(sent, r.json);
        if (sent.more && rounds + 1 < 20 && m_user == user) {
            round(user, rounds + 1, changed, startedAt, pushedWatch || !sent.watch.isEmpty());
            return;
        }
        m_lastPull = startedAt;
        m_busy = false;
        if (m_kicked || !m_watchAnchors.isEmpty()) kick();
        if (changed > 0) {
            emit log(QStringLiteral("[sync] %1 entries from other devices").arg(changed));
            emit this->changed(changed);
        }
        if (m_user == user && (pushedWatch || !sent.watch.isEmpty() || changed > 0)) emit watchSynchronized();
    });
}

} // namespace suslik::core
