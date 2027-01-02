// Перенос android/core/.../core/party: PartyModels.kt, PartyProtocol.kt, PartySyncEngine.kt.
#include "suslik/core/Party.h"
#include "suslik/core/Model.h"

#include <QRegularExpression>
#include <QUrl>

#include "JsonOpt.h"

#include <QCryptographicHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QUuid>
#include <algorithm>
#include <cmath>
#include <cstdlib>

namespace suslik::core {

#define S QStringLiteral

namespace {
std::optional<QString> nonBlank(const QString &s) { return s.trimmed().isEmpty() ? std::nullopt : std::optional<QString>(s); }
double optDouble(const QJsonObject &o, const QString &k, double def) {
    const QJsonValue v = o.value(k);
    if (v.isDouble()) return v.toDouble();
    if (v.isString()) { bool ok = false; const double d = v.toString().toDouble(&ok); if (ok) return d; }
    return def;
}
bool isReliableRoomTid(const QString &s) {
    return s.startsWith(QLatin1String("tmdb:movie:")) || s.startsWith(QLatin1String("tmdb:tv:"))
        || s.startsWith(QLatin1String("cid:"));
}
QString reliableTitleId(const QString &tid, const QString &canonicalId) {
    auto isTmdb = [](const QString &s) {
        return s.startsWith(QLatin1String("tmdb:movie:")) || s.startsWith(QLatin1String("tmdb:tv:"));
    };
    if (isTmdb(tid)) return tid;
    if (isTmdb(canonicalId)) return canonicalId;
    if (tid.startsWith(QLatin1String("cid:"))) return tid;
    if (!canonicalId.isEmpty() && !canonicalId.startsWith(QLatin1String("raw:")) && !canonicalId.startsWith(QLatin1String("magnet:")))
        return canonicalId.startsWith(QLatin1String("cid:")) ? canonicalId : QStringLiteral("cid:") + canonicalId;
    return {};
}
} // namespace

bool sameRoomTitle(const QString &keyA, const QString &canonicalA, const QString &tidA,
                   const QString &keyB, const QString &canonicalB, const QString &tidB) {
    if (keyA.isEmpty() || keyB.isEmpty()) return false;
    if (keyA == keyB) return true;
    const QString magA = keyA.contains(QLatin1Char('|')) ? keyA.section(QLatin1Char('|'), 0, 0) : QString();
    const QString magB = keyB.contains(QLatin1Char('|')) ? keyB.section(QLatin1Char('|'), 0, 0) : QString();
    if (!magA.isEmpty() && magA == magB) return false;
    const QString idA = reliableTitleId(tidA, canonicalA);
    const QString idB = reliableTitleId(tidB, canonicalB);
    if (idA.isEmpty() || idB.isEmpty() || idA != idB) return false;
    const auto epA = keyA.contains(QLatin1Char('|')) ? episodePair(keyA.section(QLatin1Char('|'), 1)) : std::nullopt;
    const auto epB = keyB.contains(QLatin1Char('|')) ? episodePair(keyB.section(QLatin1Char('|'), 1)) : std::nullopt;
    if (!epA && !epB) {
        return !idA.startsWith(QLatin1String("tmdb:tv:")) && !idA.startsWith(QLatin1String("cid:s:"))
            && !canonicalA.startsWith(QLatin1String("s:")) && !canonicalB.startsWith(QLatin1String("s:"));
    }
    return epA && epB && epA->first == epB->first && epA->second == epB->second;
}

// ---- часы и дрейф ----

void PartyClock::addSample(qint64 localSend, qint64 localRecv, qint64 serverTime) {
    const qint64 rtt = std::max<qint64>(0, localRecv - localSend);
    m_samples.append({localRecv, rtt, serverTime - (localSend + rtt / 2)});
    m_samples.removeIf([&](const Sample &x) { return localRecv - x.at > WINDOW_MS || x.at > localRecv; });
    const Sample *best = nullptr;
    for (const Sample &x : m_samples)
        if (!best || x.rtt < best->rtt) best = &x;
    if (!best) return;
    m_bestRtt = best->rtt;
    m_offset = best->offset;
}

void PartyClock::reset() {
    m_samples.clear();
    m_offset = 0;
    m_bestRtt = std::numeric_limits<qint64>::max();
}

DriftAction DriftController::evaluate(float localPosSec, float targetPosSec) {
    const float drift = localPosSec - targetPosSec;
    if (std::abs(drift) < TOLERANCE_SEC) return {};
    if (drift > HARD_SEEK_THRESHOLD_SEC || drift < -HARD_SEEK_THRESHOLD_SEC) return {DriftAction::Kind::HardSeek, 1.f, targetPosSec};
    if (drift > 0.f) return {DriftAction::Kind::SlowDown, 0.95f, 0.f};
    return {DriftAction::Kind::SpeedUp, 1.05f, 0.f};
}

// ---- данные комнаты ----

qint64 PartyFileRef::adId() const {
    bool ok = false;
    const qint64 v = key.section(QLatin1Char('|'), 0, 0).toLongLong(&ok);
    return ok ? v : 0;
}

bool PartyFileRef::matches(const QString &fileKey, const QString &otherCanonicalId) const {
    if (fileKey.isEmpty()) return false;
    if (fileKey == key) return true;
    for (const auto &v : variants) {
        if (v.key == fileKey) return true;
    }
    if (canonicalId && !canonicalId->isEmpty() && !otherCanonicalId.isEmpty() && *canonicalId == otherCanonicalId) {
        const QString myMag = key.contains(QLatin1Char('|')) ? key.section(QLatin1Char('|'), 0, 0) : QString();
        const QString otherMag = fileKey.contains(QLatin1Char('|')) ? fileKey.section(QLatin1Char('|'), 0, 0) : QString();
        if (!myMag.isEmpty() && myMag == otherMag) return false;
        const auto ep1 = key.contains(QLatin1Char('|')) ? episodePair(key.section(QLatin1Char('|'), 1)) : std::nullopt;
        const auto ep2 = fileKey.contains(QLatin1Char('|')) ? episodePair(fileKey.section(QLatin1Char('|'), 1)) : std::nullopt;
        if (ep1 != ep2) return false;
        if (!ep1 && canonicalId->startsWith(QLatin1String("s:"))) return false;
        return true;
    }
    return false;
}

int PartyFileRef::resolveIndex(const QStringList &keys, const QString &myCanonicalId, bool sameWorkHint) const {
    if (const int d = int(keys.indexOf(key)); d >= 0) return d;
    for (const auto &v : variants)
        if (const int i = int(keys.indexOf(v.key)); i >= 0) return i;
    if (!key.contains(QLatin1Char('|'))) return -1;
    auto mag = [](const QString &k) { return k.section(QLatin1Char('|'), 0, 0); };
    bool sameWork = sameWorkHint || (canonicalId && !canonicalId->isEmpty() && *canonicalId == myCanonicalId);
    if (!sameWork) {
        QStringList mine{mag(key)};
        for (const auto &v : variants) mine << mag(v.key);
        for (const auto &k : keys) if (mine.contains(mag(k))) { sameWork = true; break; }
    }
    if (!sameWork) return -1;
    const auto target = episodePair(key.section(QLatin1Char('|'), 1));
    if (!target) return -1;
    for (int i = 0; i < keys.size(); ++i)
        if (keys[i].contains(QLatin1Char('|')) && episodePair(keys[i].section(QLatin1Char('|'), 1)) == target) return i;
    return -1;
}

qint64 PartyState::targetMs(qint64 serverNowMs) const {
    const double base = pos * 1000.0;
    if (!playing || waiting) return qint64(base);
    const qint64 elapsed = std::max<qint64>(0, serverNowMs - anchorServerMs);
    return qint64(base + double(elapsed) * rate);
}

bool PartyRoom::isHost(const std::optional<QString> &myUserId, const QString &myKey) const {
    return myUserId && hostId && *myUserId == *hostId && (*hostId != SHARED_USER || !hostKey || *hostKey == myKey);
}

bool PartyRoom::isCreator(const PartyMember &m) const {
    return hostId && m.userId == *hostId && (*hostId != SHARED_USER || !hostKey || m.key == *hostKey);
}

bool PartyRoom::othersBuffering(const QString &myKey) const {
    for (const auto &m : members)
        if (m.buffering && m.key != myKey) return true;
    return false;
}

bool PartyRoom::matchesActiveOrQueued(const QString &key, const QString &canonicalId, const QString &tid) const {
    if (key.isEmpty()) return false;
    if (file) {
        if (file->key == key) return true;
        for (const auto &v : file->variants)
            if (v.key == key) return true;
        const bool sameCur = watchActivity.current.key == file->key;
        const QString curTid = sameCur ? watchActivity.current.tid : QString();
        const QString curCid = file->canonicalId.value_or(sameCur ? watchActivity.current.canonicalId : QString());
        if (sameRoomTitle(file->key, curCid, curTid, key, canonicalId, tid)) return true;
    }
    for (const auto &cand : watchActivity.candidates) {
        if (sameRoomTitle(cand.key, cand.canonicalId, cand.tid, key, canonicalId, tid)) return true;
    }
    return false;
}

PartyRoom PartyRoom::putFile(const PartyFileRef &f) const {
    PartyRoom r = *this;
    r.file = f;
    r.pendingFileKey = f.key;
    return r;
}

PartyRoom PartyRoom::fileRejected() const {
    PartyRoom r = *this;
    r.pendingFileKey.reset();
    return r;
}

PartyRoom PartyRoom::clearFile() const {
    PartyRoom r = *this;
    r.file.reset();
    r.pendingFileKey = NO_FILE;
    return r;
}

static void fillCandidateMeta(PartyWatchTitle &target, const PartyWatchTitle &source) {
    if (target.name.isEmpty()) target.name = source.name;
    if (target.addedBy.isEmpty()) target.addedBy = source.addedBy;
    if (target.authorId.isEmpty()) {
        target.authorId = source.authorId;
        target.authorKey = source.authorKey;
    }
    if (target.canonicalId.isEmpty()) target.canonicalId = source.canonicalId;
    if (target.tid.isEmpty()) target.tid = source.tid;
}

static void mergeCandidateList(QList<PartyWatchTitle> &incoming, const QList<PartyWatchTitle> &existing, bool acceptViewers) {
    QHash<QString, const PartyWatchTitle *> byKey;
    byKey.reserve(existing.size());
    for (const auto &c : existing) byKey.insert(c.key, &c);
    for (auto &candidate : incoming) {
        if (const auto *old = byKey.value(candidate.key, nullptr)) {
            fillCandidateMeta(candidate, *old);
            if (!acceptViewers || !candidate.hasViewers) {
                candidate.viewers = old->viewers;
                candidate.hasViewers = old->hasViewers;
            }
        }
    }
}

static PartyWatchActivity mergeWatchActivity(const PartyWatchActivity &current, const RoomUpdate &u) {
    PartyWatchActivity result = current;
    if (u.candidates) {
        QList<PartyWatchTitle> next = *u.candidates;
        mergeCandidateList(next, current.candidates, u.hasWatchActivity);
        result.candidates = std::move(next);
    }
    if (u.hasWatchActivity && u.watchActivity && u.watchActivity->hasCurrent) {
        PartyWatchTitle nextCur = u.watchActivity->current;
        if (!nextCur.key.isEmpty() && nextCur.key == current.current.key) {
            fillCandidateMeta(nextCur, current.current);
            if (!nextCur.hasViewers) {
                nextCur.viewers = current.current.viewers;
                nextCur.hasViewers = current.current.hasViewers;
            }
        }
        result.current = std::move(nextCur);
        result.hasCurrent = true;
    }
    return result;
}

PartyRoom PartyRoom::merge(const RoomUpdate &u) const {
    if (u.state && u.state->seq < state.seq) return *this;
    PartyRoom r = *this;
    if (u.id) r.id = u.id;
    if (u.hostId) r.hostId = u.hostId;
    if (u.hasHostKey) r.hostKey = u.hostKey;
    if (u.hostName) r.hostName = *u.hostName;
    if (u.hasHostOnly) r.hostOnly = u.hostOnly;
    if (u.members) r.members = *u.members;
    if (u.variantOffsets) r.variantOffsets = *u.variantOffsets;
    r.watchActivity = mergeWatchActivity(r.watchActivity, u);
    if (u.pollActive) r.pollActive = *u.pollActive;
    if (u.spinActive) r.spinActive = *u.spinActive;
    if (pendingFileKey && (u.file ? u.file->key : NO_FILE) != *pendingFileKey) {
        // Старый ответ: участники, ведущий и активность — свежие, фильм и время — ещё прежние
        return r;
    }
    r.file = u.file;
    if (u.state && u.state->seq >= state.seq) r.state = *u.state;
    r.pendingFileKey.reset();
    return r;
}

PartyRoom PartyRoom::reduce(const PartyEvent &e) const {
    switch (e.kind) {
    case PartyEvent::Kind::Init: return e.room ? merge(*e.room) : *this;
    case PartyEvent::Kind::StateChanged: return e.room ? merge(*e.room) : *this;
    case PartyEvent::Kind::MemberJoined: {
        PartyRoom r = *this;
        r.members.removeIf([&](const PartyMember &m) { return m.key == e.member.key; });
        r.members.append(e.member);
        return r;
    }
    case PartyEvent::Kind::ActivityChanged: {
        PartyRoom r = *this;
        if (e.room) {
            if (e.room->hostId) r.hostId = e.room->hostId;
            if (e.room->hostName) r.hostName = *e.room->hostName;
            r.watchActivity = mergeWatchActivity(r.watchActivity, *e.room);
            if (e.room->pollActive) r.pollActive = *e.room->pollActive;
            if (e.room->spinActive) r.spinActive = *e.room->spinActive;
        }
        return r;
    }
    case PartyEvent::Kind::WatchActivity: {
        PartyRoom r = *this;
        if (e.room) {
            r.watchActivity = mergeWatchActivity(r.watchActivity, *e.room);
        }
        return r;
    }
    case PartyEvent::Kind::RefreshLibrary: return *this;   // комнату не меняет: только «перечитай медиатеку»
    case PartyEvent::Kind::MemberLeft: {
        PartyRoom r = *this;
        r.members.removeIf([&](const PartyMember &m) { return m.key == e.key; });
        return r;
    }
    }
    return *this;
}

// ---- протокол ----

QString PartyProtocol::newClientId(const QString &prefix) {
    return prefix + QLatin1Char('_') + QUuid::createUuid().toString(QUuid::Id128).left(12);
}

QString PartyProtocol::clientKey(const QString &clientId) {
    return QString::fromLatin1(QCryptographicHash::hash(clientId.toUtf8(), QCryptographicHash::Sha256).toHex().left(16));
}

QString PartyProtocol::normalizeCode(const QString &code) {
    QString out;
    for (const QChar c : code.trimmed().toLower())
        if (c.isLetterOrNumber()) out += c;
    return out;
}

QString PartyProtocol::roomFromLink(const QString &link) {
    const QString t = link.trimmed();
    static const QString prefix = QStringLiteral("suslik://room/");
    if (!t.startsWith(prefix, Qt::CaseInsensitive)) return {};
    QString rest = t.mid(prefix.size());
    const qsizetype cut = rest.indexOf(QRegularExpression(QStringLiteral("[/?#]")));
    if (cut >= 0) rest.truncate(cut);
    const QString code = normalizeCode(QUrl::fromPercentEncoding(rest.toUtf8()));
    return code.size() <= 24 ? code : QString();
}

QJsonObject PartyProtocol::createBody(const QString &clientId) { return {{S("controls"), S("all")}, {S("client_id"), clientId}}; }
QJsonObject PartyProtocol::joinBody(const QString &clientId) { return {{S("client_id"), clientId}}; }
QJsonObject PartyProtocol::leaveBody(const QString &clientId) { return {{S("client_id"), clientId}}; }
QJsonObject PartyProtocol::play(qint64 posMs) { return {{S("type"), S("play")}, {S("pos"), double(posMs) / 1000.0}}; }
QJsonObject PartyProtocol::pause(qint64 posMs) { return {{S("type"), S("pause")}, {S("pos"), double(posMs) / 1000.0}}; }
QJsonObject PartyProtocol::seek(qint64 posMs) { return {{S("type"), S("seek")}, {S("pos"), double(posMs) / 1000.0}}; }
QJsonObject PartyProtocol::buffering(bool loading) { return {{S("type"), S("buffering")}, {S("buffering"), loading}}; }
QJsonObject PartyProtocol::variantChange(const QString &variantKey, qint64 durationMs, const PartyVariant *variant) {
    QJsonObject obj{{S("type"), S("variant_change")}};
    if (!variantKey.isEmpty()) obj.insert(S("variant_key"), variantKey);
    if (durationMs > 0) obj.insert(S("duration_ms"), double(durationMs));
    if (variant) obj.insert(S("variant"), variantJson(*variant));
    return obj;
}

QJsonObject PartyProtocol::variantOffset(const QString &hostVariantKey, const QString &variantKey, qint64 offsetMs) {
    return {{S("type"), S("variant_offset")}, {S("host_variant_key"), hostVariantKey}, {S("variant_key"), variantKey},
            {S("offset_ms"), double(offsetMs)}};
}

qint64 roomShiftMs(const QList<VariantOffset> &saved, const QString &hostKey, qint64 hostDurationMs,
                   const QString &myKey, qint64 myDurationMs) {
    if (!hostKey.isEmpty() && hostKey == myKey) return 0;
    for (const auto &o : saved) {
        if (o.from == hostKey && o.to == myKey) return o.offsetMs;
        if (o.from == myKey && o.to == hostKey) return -o.offsetMs;
    }
    return timelineShiftMs(myDurationMs, hostDurationMs);
}

qint64 timelineShiftMs(qint64 myDurationMs, qint64 hostDurationMs) {
    if (myDurationMs <= 0 || hostDurationMs <= 0) return 0;
    const qint64 d = myDurationMs - hostDurationMs;
    const qint64 a = d < 0 ? -d : d;
    return a >= TIMELINE_SHIFT_MIN_MS && a <= TIMELINE_SHIFT_MAX_MS ? d : 0;
}

QJsonObject PartyProtocol::variantJson(const PartyVariant &v) {
    QJsonObject vo{{S("key"), v.key}, {S("label"), v.label}, {S("quality"), v.quality},
                   {S("audio"), v.audio}, {S("bitrate"), v.bitrate}, {S("offset_ms"), double(v.offsetMs)},
                   {S("score"), double(v.score)}};
    QJsonArray fa;
    for (const auto &flag : v.hardwareFlags) fa.append(flag);
    vo.insert(S("hardware_flags"), fa);
    return vo;
}
QJsonObject PartyProtocol::changeFile(const PartyFileRef &f) { return {{S("type"), S("change_file")}, {S("file"), fileJson(f)}}; }
QJsonObject PartyProtocol::closeFile() { return {{S("type"), S("change_file")}, {S("file"), QJsonValue::Null}}; }
QJsonObject PartyProtocol::withClient(QJsonObject body, const QString &clientId) { body.insert(S("client_id"), clientId); return body; }
QJsonObject PartyProtocol::fileJson(const PartyFileRef &f) {
    QJsonObject obj{{S("key"), f.key}, {S("name"), f.title}, {S("ad_id"), double(f.adId())}};
    if (f.canonicalId) obj.insert(S("canonical_id"), *f.canonicalId);
    if (f.edition) obj.insert(S("edition"), *f.edition);
    if (!f.variants.isEmpty()) {
        QJsonArray arr;
        for (const auto &v : f.variants) arr.append(variantJson(v));
        obj.insert(S("variants"), arr);
    }
    return obj;
}

PartyVariant parsePartyVariant(const QJsonObject &vo) {
    PartyVariant v;
    v.key = json::str(vo, S("key"));
    v.label = json::str(vo, S("label"));
    v.quality = json::str(vo, S("resolution"));
    if (v.quality.isEmpty()) v.quality = json::str(vo, S("quality"));
    v.audio = json::str(vo, S("audio_tech"));
    if (v.audio.isEmpty()) v.audio = json::str(vo, S("audio"));
    if (v.audio.isEmpty()) v.audio = S("Stereo");
    v.bitrate = optDouble(vo, S("bitrate_mbps"), optDouble(vo, S("bitrate"), 0.0));
    v.offsetMs = json::optLong(vo, S("offset_ms"));
    v.score = int(optDouble(vo, S("score"), 0));
    const QJsonValue flags = vo.value(S("hardware_flags"));
    if (flags.isArray()) {
        for (const auto &fl : flags.toArray()) v.hardwareFlags << fl.toString();
    }
    return v;
}

std::optional<PartyFileRef> PartyProtocol::parseFileRef(const QJsonObject &f) {
    const QString key = json::str(f, S("key"));
    if (key.trimmed().isEmpty()) return std::nullopt;
    PartyFileRef ref;
    ref.key = key;
    ref.title = json::str(f, S("name"));
    ref.canonicalId = nonBlank(json::str(f, S("canonical_id")));
    ref.edition = nonBlank(json::str(f, S("edition")));
    const QJsonValue vars = f.value(S("variants"));
    if (vars.isArray()) {
        for (const auto &val : vars.toArray()) {
            if (!val.isObject()) continue;
            const QJsonObject vo = val.toObject();
            PartyVariant v = parsePartyVariant(vo);
            if (v.key.isEmpty()) continue;
            ref.variants << v;
        }
    }
    return ref;
}

std::optional<RoomUpdate> PartyProtocol::roomOf(const QJsonObject &res) {
    const QJsonValue v = res.value(S("room"));
    if (!v.isObject()) return std::nullopt;
    return parseRoom(v.toObject());
}

std::optional<QString> PartyProtocol::hostIdOf(const QJsonObject &res) {
    const QJsonValue v = res.value(S("room"));
    return v.isObject() ? nonBlank(json::str(v.toObject(), S("host_id"))) : std::nullopt;
}

std::optional<QString> PartyProtocol::memberIdOf(const QJsonObject &res) {
    const QJsonValue v = res.value(S("member"));
    return v.isObject() ? nonBlank(json::str(v.toObject(), S("id"))) : std::nullopt;
}

namespace {
PartyWatchTitle readWatchTitle(const QJsonObject &obj) {
    PartyWatchTitle title;
    title.key = json::str(obj, S("key"));
    title.name = json::str(obj, S("name"));
    title.addedBy = json::str(obj, S("by_name"));
    title.authorId = json::str(obj, S("by"));
    title.authorKey = json::str(obj, S("by_key"));
    title.canonicalId = json::str(obj, S("canonical_id")).trimmed();
    const QString tid = json::str(obj, S("tid")).trimmed();
    if (isReliableRoomTid(tid)) title.tid = tid;
    const QJsonValue viewersVal = obj.value(S("viewers"));
    if (viewersVal.isArray()) {
        title.hasViewers = true;
        for (const auto &value : viewersVal.toArray()) {
            const auto viewer = value.toObject();
            const QString name = json::str(viewer, S("name"));
            const bool watched = json::optBool(viewer, S("watched"));
            const int score = viewer.value(S("score")).toInt();
            const int rating = score >= 1 && score <= 10 ? score : 0;
            if (!name.isEmpty() && (watched || rating > 0))
                title.viewers << PartyViewer{name, watched, rating, json::str(viewer, S("id"))};
        }
    }
    return title;
}

PartyWatchActivity readWatchActivity(const QJsonObject &obj) {
    PartyWatchActivity activity;
    if (obj.contains(S("current"))) {
        activity.hasCurrent = true;
        if (obj.value(S("current")).isObject())
            activity.current = readWatchTitle(obj.value(S("current")).toObject());
    }
    if (obj.value(S("candidates")).isArray()) {
        for (const auto &value : obj.value(S("candidates")).toArray()) {
            auto candidate = readWatchTitle(value.toObject());
            if (!candidate.key.isEmpty()) activity.candidates << std::move(candidate);
        }
    }
    return activity;
}
} // namespace

RoomUpdate PartyProtocol::parseRoom(const QJsonObject &room) {
    RoomUpdate u;
    u.id = nonBlank(json::str(room, S("id")));
    u.hostId = nonBlank(json::str(room, S("host_id")));
    if (room.contains(S("host_key"))) {
        u.hasHostKey = true;
        u.hostKey = nonBlank(json::str(room, S("host_key")));
    }
    if (auto hn = nonBlank(json::str(room, S("host_name")))) u.hostName = hn;
    else if (auto hn2 = nonBlank(json::str(room, S("hostName")))) u.hostName = hn2;
    if (room.contains(S("controls"))) {
        u.hasHostOnly = true;
        u.hostOnly = json::str(room, S("controls")) == S("host");
    }
    if (room.contains(S("poll"))) u.pollActive = room.value(S("poll")).isObject();
    if (room.contains(S("spin"))) u.spinActive = room.value(S("spin")).isObject();
    std::optional<QList<PartyWatchTitle>> watchedCandidates;
    if (room.value(S("watch_activity")).isObject()) {
        const QJsonObject wa = room.value(S("watch_activity")).toObject();
        u.hasWatchActivity = true;
        u.watchActivity = readWatchActivity(wa);
        if (wa.value(S("candidates")).isArray()) watchedCandidates = u.watchActivity->candidates;
    }
    // Older Activity servers only put the author in the room's candidate list.
    if (room.value(S("candidates")).isArray()) {
        QList<PartyWatchTitle> roomCandidates = readWatchActivity(room).candidates;
        if (watchedCandidates) mergeCandidateList(roomCandidates, *watchedCandidates, true);
        u.candidates = std::move(roomCandidates);
    } else if (watchedCandidates) {
        u.candidates = std::move(watchedCandidates);
    }
    const QJsonValue fv = room.value(S("file"));
    if (fv.isObject()) {
        u.file = parseFileRef(fv.toObject());
    }
    const QJsonValue sv = room.value(S("state"));
    if (sv.isObject()) {
        const QJsonObject s = sv.toObject();
        u.state = PartyState{json::optBool(s, S("playing")), optDouble(s, S("pos"), 0), optDouble(s, S("rate"), 1),
                             json::optLong(s, S("anchor_server_ms")), json::optLong(s, S("seq")), json::optBool(s, S("waiting"))};
        u.serverTime = json::optLong(s, S("server_time"));
    }
    const QJsonValue mv = room.value(S("members"));
    if (mv.isArray()) {
        QList<PartyMember> list;
        for (const auto &m : mv.toArray())
            if (m.isObject()) list << parseMember(m.toObject());
        u.members = list;
    }
    const QJsonValue ov = room.value(S("variant_offsets"));
    if (ov.isArray()) {
        QList<VariantOffset> offs;
        for (const auto &o : ov.toArray()) {
            if (!o.isObject()) continue;
            const QJsonObject oo = o.toObject();
            VariantOffset vo{json::str(oo, S("from")), json::str(oo, S("to")), json::optLong(oo, S("offset_ms"))};
            if (!vo.from.isEmpty() && !vo.to.isEmpty()) offs << vo;
        }
        u.variantOffsets = offs;
    }
    return u;
}

PartyMember PartyProtocol::parseMember(const QJsonObject &m) {
    PartyMember p;
    p.key = json::str(m, S("key"));
    p.userId = json::str(m, S("id"));
    p.name = json::str(m, S("name"));
    if (p.name.trimmed().isEmpty()) p.name = S("Гость");
    p.buffering = json::optBool(m, S("buffering"));
    const QString avatar = json::str(m, S("avatar"));
    if (avatar.startsWith(S("https://"))) p.avatar = avatar;
    const QString vk = json::str(m, S("variant_key"));
    if (!vk.isEmpty()) p.variantKey = vk;
    if (const qint64 d = json::optLong(m, S("duration_ms")); d > 0) p.durationMs = d;
    return p;
}

std::optional<PartyEvent> PartyProtocol::parseEventLine(const QString &line) {
    if (!line.startsWith(S("data:"))) return std::nullopt;
    return parseEvent(line.mid(5).trimmed());
}

std::optional<RemoteTrackerRequest> PartyProtocol::remoteRequestOf(const QString &line) {
    if (!line.startsWith(S("data:"))) return std::nullopt;
    const auto doc = QJsonDocument::fromJson(line.mid(5).trimmed().toUtf8());
    if (!doc.isObject()) return std::nullopt;
    const QString ev = json::str(doc.object(), S("event"));
    QString tracker;
    if (ev == S("rutracker_request")) tracker = S("rutracker");
    else if (ev == S("kinozal_request")) tracker = S("kinozal");
    else return std::nullopt;
    const QJsonObject d = doc.object().value(S("data")).toObject();
    RemoteTrackerRequest r{json::str(d, S("request_id")), json::str(d, S("kind")), json::str(d, S("query")).trimmed(),
                           json::str(d, S("topic_id")), json::str(d, S("title")), json::str(d, S("target")), json::str(d, S("by")),
                           tracker, d.value(S("confirm_upload")).toBool()};
    if (r.id.isEmpty()) return std::nullopt;
    if (r.kind == S("search") && !r.query.isEmpty()) return r;
    if (r.kind == S("add") && !r.topicId.isEmpty() && !r.target.isEmpty()) return r;
    return std::nullopt;
}

VoiceDuck PartyProtocol::parseVoiceDuck(const QJsonObject &o) {
    VoiceDuck d;
    if (o.value(S("enabled")).isBool()) d.enabled = o.value(S("enabled")).toBool();
    const QJsonValue lv = o.value(S("level"));
    if (lv.isDouble()) d.level = std::clamp(int(std::lround(lv.toDouble() / 10.0)) * 10, 0, 100);
    const QJsonValue mv = o.value(S("min_ms"));
    if (mv.isDouble()) d.minMs = std::clamp(int(std::lround(mv.toDouble() / 100.0)) * 100, 0, 2000);
    return d;
}

namespace {
std::optional<QStringList> speakersOf(const QJsonValue &voice, const QString &field = QStringLiteral("speakers")) {
    if (!voice.isObject() || (field != QLatin1String("speakers") && !voice.toObject().value(field).isArray())) return std::nullopt;
    QStringList out;
    for (const QJsonValue &v : voice.toObject().value(field).toArray()) {
        const QString id = v.toString();
        if (!id.isEmpty() && !out.contains(id)) out << id;
    }
    return out;
}
} // namespace

std::optional<VoiceUpdate> PartyProtocol::voiceOf(const QString &line) {
    if (!line.startsWith(S("data:"))) return std::nullopt;
    const auto doc = QJsonDocument::fromJson(line.mid(5).trimmed().toUtf8());
    if (!doc.isObject()) return std::nullopt;
    const QJsonObject msg = doc.object();
    const QString event = json::str(msg, S("event"));
    const QJsonValue data = msg.value(S("data"));
    VoiceUpdate u;
    if (event == S("voice_changed")) {
        u.speakers = speakersOf(data);
        if (!u.speakers) return std::nullopt;
        u.talking = speakersOf(data, S("talking"));
    } else if (event == S("settings_changed")) {
        const QJsonObject d = data.toObject();
        const QString who = json::str(d, S("for_user"));
        if (who.isEmpty() || !d.value(S("voice_duck")).isObject()) return std::nullopt;
        u.forUser = who;
        u.duck = parseVoiceDuck(d.value(S("voice_duck")).toObject());
    } else if (event == S("init")) {
        const QJsonValue voice = msg.value(S("room")).toObject().value(S("voice"));
        u.speakers = speakersOf(voice);
        u.talking = speakersOf(voice, S("talking"));
        if (msg.value(S("my_voice_duck")).isObject()) u.duck = parseVoiceDuck(msg.value(S("my_voice_duck")).toObject());
    } else if (event == S("state_changed")) {
        const QJsonValue voice = data.toObject().value(S("voice"));
        u.speakers = speakersOf(voice);
        u.talking = speakersOf(voice, S("talking"));
    } else {
        return std::nullopt;
    }
    if (!u.speakers && !u.duck) return std::nullopt;
    return u;
}

void VoiceState::apply(const VoiceUpdate &u, const std::optional<QString> &myUserId, qint64 nowMs) {
    if (u.duck && (!u.forUser || (myUserId && *u.forUser == *myUserId))) duck = *u.duck;
    if (u.speakers) {
        speakers = *u.speakers;
        for (auto it = counted.begin(); it != counted.end();) it = speakers.contains(*it) ? std::next(it) : counted.erase(it);
    }
    // Старый сервер без talking: говорит каждый из списка
    const std::optional<QStringList> talking = u.talking ? u.talking : u.speakers;
    if (talking) {
        for (auto it = talkingSince.begin(); it != talkingSince.end();) it = talking->contains(it.key()) ? std::next(it) : talkingSince.erase(it);
        for (const QString &id : *talking)
            if (!talkingSince.contains(id)) talkingSince.insert(id, nowMs);
    }
    tick(nowMs);
}

bool VoiceState::tick(qint64 nowMs) {
    bool any = false;
    for (auto it = talkingSince.cbegin(); it != talkingSince.cend(); ++it) {
        if (counted.contains(it.key()) || !speakers.contains(it.key()) || nowMs - it.value() < duck.minMs) continue;
        counted.insert(it.key());
        any = true;
    }
    return any;
}

qint64 VoiceState::nextDueMs(qint64 nowMs) const {
    qint64 best = -1;
    for (auto it = talkingSince.cbegin(); it != talkingSince.cend(); ++it) {
        if (counted.contains(it.key()) || !speakers.contains(it.key())) continue;
        const qint64 left = std::max<qint64>(0, it.value() + duck.minMs - nowMs);
        if (best < 0 || left < best) best = left;
    }
    return best;
}

double VoiceState::factor(const std::optional<QString> &myUserId) const {
    if (!duck.enabled || counted.isEmpty()) return 1.0;
    // Говорит сам владелец этого устройства — его фильм не глушим (даже если с ним говорит кто-то ещё)
    if (myUserId && speakers.contains(*myUserId)) return 1.0;
    return std::clamp(1.0 - duck.level / 100.0, 0.0, 1.0);
}

QString PartyProtocol::remoteReplyPath(const QString &roomId) {
    return S("/api/rooms/") + QString::fromLatin1(QUrl::toPercentEncoding(roomId)) + S("/rutracker/reply");
}

std::optional<PartyEvent> PartyProtocol::parseEvent(const QString &text) {
    QJsonParseError err{};
    const auto doc = QJsonDocument::fromJson(text.toUtf8(), &err);
    if (err.error != QJsonParseError::NoError || !doc.isObject()) return std::nullopt;
    const QJsonObject msg = doc.object();
    const QString event = json::str(msg, S("event"));
    const QJsonObject data = msg.value(S("data")).toObject();
    PartyEvent e;
    if (event == S("init")) {
        e.kind = PartyEvent::Kind::Init;
        const QJsonValue member = msg.value(S("member"));
        if (member.isObject()) e.myUserId = nonBlank(json::str(member.toObject(), S("id")));
        if (msg.value(S("room")).isObject()) e.room = parseRoom(msg.value(S("room")).toObject());
        return e;
    }
    if (event == S("state_changed")) {
        if (!msg.value(S("data")).isObject()) return std::nullopt;
        e.kind = PartyEvent::Kind::StateChanged;
        e.room = parseRoom(data);
        return e;
    }
    if (event == S("activity_changed") && msg.value(S("data")).isObject()) {
        e.kind = PartyEvent::Kind::ActivityChanged;
        e.room = parseRoom(data);
        return e;
    }
    if (event == S("poll_result") || event == S("spin_cancelled")) {
        e.kind = PartyEvent::Kind::ActivityChanged;
        e.room.emplace();
        if (event == S("spin_cancelled") || data.value(S("roulette")).toBool()) e.room->spinActive = false;
        else e.room->pollActive = false;
        return e;
    }
    if (event == S("watch_activity") && msg.value(S("data")).isObject()) {
        e.kind = PartyEvent::Kind::WatchActivity;
        e.room.emplace();
        e.room->hasWatchActivity = true;
        auto wa = readWatchActivity(data);
        if (data.value(S("candidates")).isArray()) e.room->candidates = wa.candidates;
        e.room->watchActivity = std::move(wa);
        return e;
    }
    if (event == S("member_joined")) {
        if (!data.value(S("member")).isObject()) return std::nullopt;
        e.kind = PartyEvent::Kind::MemberJoined;
        e.member = parseMember(data.value(S("member")).toObject());
        return e;
    }
    if (event == S("member_left")) {
        const auto key = nonBlank(json::str(data, S("key")));
        if (!key) return std::nullopt;
        e.kind = PartyEvent::Kind::MemberLeft;
        e.key = *key;
        return e;
    }
    // ведущий сменил фильм, которого у гостя ещё нет в медиатеке: перечитать её (файла может и не быть)
    if (event == S("refresh_library")) {
        e.kind = PartyEvent::Kind::RefreshLibrary;
        const QJsonValue f = data.value(S("file"));
        if (f.isObject()) e.file = parseFileRef(f.toObject());
        return e;
    }
    return std::nullopt;
}

// ---- синхронизация плеера ----

PartySyncEngine::PartySyncEngine(PartyLink &link, std::function<void(const QString &)> log, std::function<void(const PartyNotice &)> notice)
    : m_link(link), m_log(std::move(log)), m_notice(std::move(notice)) {}

void PartySyncEngine::idle(SyncPlayer &player) {
    if (!m_seenSeek) m_seenSeek = player.seekStamp();
    m_drift = 1.f;
    if (m_engineRate && *m_engineRate != player.userRate()) player.setRate(player.userRate());
    m_engineRate.reset();
    m_lastSeq = -1; m_pendingAt = 0; m_stalledSince = 0; m_lastEngineMs = std::numeric_limits<qint64>::min();
    m_applied.reset(); m_waitSince = 0; m_waitNoticed = false; m_beforeStart = false;
    m_link.reportBuffering(false);
}

void PartySyncEngine::tick(SyncPlayer &player, const QString &key, qint64 now) {
    if (!m_seenSeek) m_seenSeek = player.seekStamp();
    if (player.busy()) return; // полосу тянут: место отправим после отпускания
    // В фильме комнаты все идут со скоростью комнаты: своя скорость плеера (1,25× из настроек) уводила бы его вперёд,
    // а выравнивание дрейфа при ней не работало
    if (!m_engineRate) applyRate(player, 1.f);
    const qint64 t = player.timeMs();
    const bool p = player.paused();
    m_lastTimeMs = t;

    // Пользователь перемотал здесь: комната идёт туда же. Ловим по метке перемотки плеера, а не по скачку времени.
    const qint64 stamp = player.seekStamp();
    if (stamp != *m_seenSeek) {
        m_seenSeek = stamp;
        const qint64 expected = m_prevP ? m_prevT : m_prevT + qint64(double(now - m_prevAt) * m_engineRate.value_or(player.userRate()));
        if (m_lastSeq >= 0 && std::llabs(t - expected) > 1500 && m_link.canSeek()) { // смена дорожки тоже ставит метку: без скачка
            log(S("[party] local seek at %1").arg(t));
            restoreRate(player);
            if (p) m_link.pause(t); else m_link.play(t);
            m_lastSeq = m_link.state().seq + 1;
            // Новое место грузится секунды: «грузимся» (комната ждёт, а не убегает) и не гонимся за ней
            m_pendingAt = now; m_pendingTo = t; m_pendingT = -1;
            m_ownUntil = now + OWN_MS;
            m_prevT = t; m_prevP = p; m_prevAt = now;
            m_link.reportBuffering(!p);
            return;
        }
    }

    // Наша перемотка к комнате: готова, когда движок снова идёт вперёд (далеко от цели — через 3 с)
    if (m_pendingAt > 0) {
        const qint64 e = player.engineMs();
        const qint64 d = e - m_pendingT;
        const bool moved = m_pendingT >= 0 && d >= 100 && d <= 2000 && player.running() &&
                           (std::llabs(e - m_pendingTo) < 5000 || now - m_pendingAt > 3000);
        if (moved || p || now - m_pendingAt > 30000) {
            log(S("[party] seek done in %1 ms").arg(now - m_pendingAt));
            m_pendingAt = 0; m_ownUntil = now + OWN_MS;
        } else {
            m_pendingT = e;
        }
    }
    // Сами грузимся, хотя должны играть: через 1 с комната ждёт и нас. Стоящее время без паузы — тоже загрузка.
    const qint64 e = player.engineMs();
    if (p || e != m_lastEngineMs) { m_lastEngineMs = e; m_engineMovedAt = now; }
    const bool frozen = now - m_engineMovedAt >= FROZEN_MS;
    if (!p && m_pendingAt == 0 && (!player.running() || frozen))
        m_stalledSince = m_stalledSince > 0 ? m_stalledSince : (frozen ? m_engineMovedAt : now);
    else
        m_stalledSince = 0;
    const PartyState s = m_link.state();
    const qint64 target = m_link.targetMs();
    const qint64 minRoom = player.minRoomMs();
    const bool beforeStart = minRoom > 0 && target < minRoom;
    const qint64 effectiveTarget = beforeStart ? minRoom : target;
    const bool loading = m_pendingAt > 0 || (m_stalledSince > 0 && now - m_stalledSince > 1000);
    m_link.reportBuffering(loading && s.playing && !beforeStart);

    // 1. Я только что поставил этот фильм в комнату: комната стартует с моего места
    if (m_link.takeStartedByMe(key)) {
        if (p) m_link.pause(t); else m_link.play(t);
        m_lastSeq = m_link.state().seq + 1; m_ownUntil = now + OWN_MS;
        if (!p && !player.running()) { m_pendingAt = now; m_pendingTo = t; m_pendingT = -1; }
        m_prevT = t; m_prevP = p; m_prevAt = now;
        return;
    }

    // 2. Пауза / пуск здесь: сообщаем комнате сразу
    bool softResume = false; // гость снял свою паузу: небольшое отставание догоняем скоростью, а не перемоткой
    if (m_lastSeq >= 0 && !loading && p != m_prevP) {
        if (m_link.canControl()) {
            log(S("[party] local %1 at %2").arg(p ? S("pause") : S("play")).arg(t));
            if (p) m_link.pause(t); else m_link.play(t);
            m_lastSeq = m_link.state().seq + 1; // наше изменение вернётся: это не новость
            m_ownUntil = now + OWN_MS;
            m_prevT = t; m_prevP = p; m_prevAt = now;
            return;
        }
        // Гость: пауза только у него; пуск возвращает его к месту ведущего
        m_localHold = p;
        log(p ? S("[party] guest pause (local only)") : S("[party] guest goes on: back to the room"));
        if (!p) { m_lastSeq = -1; softResume = true; }
    }

    // 3. Следуем за комнатой
    const bool othersLoading = m_link.othersBuffering();
    const bool wantPaused = !s.playing || (s.waiting && !loading && othersLoading) || m_localHold || beforeStart;
    const bool startBoundaryChanged = beforeStart != m_beforeStart;
    m_beforeStart = beforeStart;
    qint64 nt = t;
    bool np = p;
    if (s.playing && s.waiting && othersLoading) {
        if (m_waitSince == 0) m_waitSince = now;
        else if (!m_waitNoticed && now - m_waitSince >= WAIT_NOTICE_MS) {
            m_waitNoticed = true;
            if (m_notice) m_notice({PartyNotice::Kind::Waiting, 0});
        }
    } else {
        m_waitSince = 0; m_waitNoticed = false;
    }
    if (m_lastSeq < 0 || s.seq > m_lastSeq || startBoundaryChanged) {
        const std::optional<PartyState> before = (m_lastSeq >= 0 && s.seq > m_lastSeq) ? m_applied : std::nullopt;
        m_applied = s;
        if (before && !m_link.canControl())
            if (auto n = noticeOf(*before, s); n && m_notice) m_notice(*n);
        m_lastSeq = s.seq;
        restoreRate(player);
        const bool alreadyGoing = m_pendingAt > 0 && std::llabs(m_pendingTo - effectiveTarget) < 1000;
        const qint64 seekAbove = softResume ? qint64(DriftController::HARD_SEEK_THRESHOLD_SEC * 1000) : 1000;
        const bool needSeek = std::llabs(t - effectiveTarget) > seekAbove && !alreadyGoing;
        // Комната играет, но ждёт других, а нам ещё перематываться: грузим без паузы (кроме ожидания начала файла при отрицательном сдвиге)
        const bool pauseNow = needSeek && s.playing && !m_localHold && !beforeStart ? false : wantPaused;
        if (p != pauseNow && !(loading && !pauseNow)) { player.applyPaused(pauseNow); np = pauseNow; }
        if (needSeek) nt = seekRoom(player, effectiveTarget, now);
        m_ownUntil = now + OWN_MS;
        log(S("[party] apply seq=%1 playing=%2 waiting=%3 target=%4 local=%5")
                .arg(s.seq).arg(s.playing ? S("true") : S("false")).arg(s.waiting ? S("true") : S("false")).arg(effectiveTarget).arg(t));
    } else if (s.playing && s.waiting && !loading && !p && othersLoading) {
        // Готовы, но комната ждёт кого-то ещё: стоим здесь
        player.applyPaused(true); np = true; m_ownUntil = now + 1000;
        log(S("[party] ready, waiting for the others at %1").arg(t));
    } else if (s.playing && !s.waiting && !p && !loading && !beforeStart && now > m_ownUntil && player.running()) {
        const DriftAction a = DriftController::evaluate(float(t) / 1000.f, float(effectiveTarget) / 1000.f);
        switch (a.kind) {
        case DriftAction::Kind::None: restoreRate(player); break;
        case DriftAction::Kind::SlowDown:
        case DriftAction::Kind::SpeedUp:
            if (m_drift != a.rate) applyRate(player, a.rate);
            break;
        case DriftAction::Kind::HardSeek:
            restoreRate(player); nt = seekRoom(player, effectiveTarget, now); m_ownUntil = now + OWN_MS;
            log(S("[party] drift seek local=%1 target=%2").arg(t).arg(effectiveTarget));
            break;
        }
    }
    m_prevT = nt; m_prevP = np; m_prevAt = now;
}

std::optional<PartyNotice> PartySyncEngine::noticeOf(const PartyState &before, const PartyState &s) const {
    const qint64 ran = before.playing && !before.waiting
                           ? qint64(double(std::max<qint64>(0, s.anchorServerMs - before.anchorServerMs)) * before.rate) : 0;
    const qint64 expected = qint64(before.pos * 1000) + ran;
    const qint64 pos = qint64(s.pos * 1000);
    if (std::llabs(pos - expected) > SEEK_NOTICE_MS) return PartyNotice{PartyNotice::Kind::Seeked, pos};
    if (before.playing && !s.playing) return PartyNotice{PartyNotice::Kind::Paused, 0};
    if (!before.playing && s.playing) return PartyNotice{PartyNotice::Kind::Resumed, 0};
    return std::nullopt;
}

// Скорость движка: скорость комнаты × подстройка дрейфа d (0,95–1,05)
void PartySyncEngine::applyRate(SyncPlayer &player, float d) {
    m_drift = d;
    const double room = m_link.state().rate;
    const float r = float(room >= 0.25 && room <= 4.0 ? room : 1.0) * d;
    if (r != m_engineRate.value_or(player.userRate())) player.setRate(r);
    m_engineRate = r;
}

qint64 PartySyncEngine::seekRoom(SyncPlayer &player, qint64 target, qint64 now) {
    player.seekTo(target);
    m_pendingAt = now; m_pendingTo = target; m_pendingT = -1;
    m_seenSeek = player.seekStamp();
    return target;
}

PartyVariant buildPartyVariant(const LibraryItem &item, const MFile &file, const std::optional<PartyVariant> &serverProfile, int width, int height, const QString &sourceSuffix) {
    const QString wKey = watchKey(item.m.id, file);
    const bool isCol = isCollection(item.playable, &item.m);
    const QString mPrefix = QString::number(item.m.id) + QLatin1Char('|');
    const PartyVariant *sp = nullptr;
    if (serverProfile.has_value()) {
        const bool match = isCol
            ? (serverProfile->key == wKey)
            : (serverProfile->key.isEmpty() || serverProfile->key == wKey || serverProfile->key.startsWith(mPrefix));
        if (match) sp = &*serverProfile;
    }
    const QString fileBase = file.name.isEmpty() ? file.path.section(QLatin1Char('/'), -1).section(QLatin1Char('\\'), -1) : file.name;
    const QString combined = isCol ? fileBase.trimmed() : (item.m.name + QLatin1Char(' ') + file.name).trimmed();
    const QString l = combined.toLower();

    static const auto rx = [](const char *pat) {
        return QRegularExpression(QString::fromUtf8(pat), QRegularExpression::CaseInsensitiveOption);
    };
    static const QRegularExpression re4k = rx(R"((?:^|[^a-z0-9])(?:2160p|4k|uhd)(?![a-z])|(?:^|\D)3840(?!\d))");
    static const QRegularExpression re1080 = rx(R"((?:^|\D)1080[pi](?![a-z])|(?:^|\D)1920(?!\d))");
    static const QRegularExpression re720 = rx(R"((?:^|\D)720p(?![a-z])|(?:^|\D)1280(?!\d))");
    static const QRegularExpression re480 = rx(R"((?:^|\D)(?:480|576)[pi](?![a-z])|(?:^|[^a-z])dvd)");
    static const QRegularExpression reAtmos = rx(R"(atmos(?![a-z]))");
    static const QRegularExpression reTruehd = rx(R"(truehd)");
    static const QRegularExpression reDtsx = rx(R"(dts[:._-]?x(?![a-z0-9]))");
    static const QRegularExpression reDtshd = rx(R"(dts[\s._-]?hd)");
    static const QRegularExpression reDts = rx(R"((?:^|[^a-z])dts(?![a-z]))");
    static const QRegularExpression reDdp = rx(R"(dd\+|(?:^|[^a-z])ddp(?![a-z])|(?:^|[^a-z])e[\s._-]?ac[\s._-]?3(?!\d)|dolby\s*digital\s*plus)");
    static const QRegularExpression reAc3 = rx(R"((?:^|[^a-z])ac[\s._-]?3(?!\d)|(?:^|[^a-z])dd[\s._-]?5\.1|(?:^|[^\d.])5\.1(?!\d))");
    static const QRegularExpression reDv = rx(R"(dolby[\s._-]?vision|dovi|(?:^|[^a-z])dv(?![a-z]))");
    static const QRegularExpression reHdr = rx(R"(hdr10\+|hdr10plus|hdr10|(?:^|[^a-z])hdr(?![a-z]))");
    static const QRegularExpression re10bit = rx(R"(10[\s._-]?bit|hi10p)");
    static const QRegularExpression reRemux = rx(R"(remux)");
    static const QRegularExpression reBdrip = rx(R"(bdrip|brrip|blu[\s._-]?ray)");
    static const QRegularExpression reWebdl = rx(R"((?:^|[^a-z0-9])web[\s._-]?(?:dl|rip)(?![a-z0-9]))");

    const bool has4k = l.contains(re4k);
    const bool has1080 = !has4k && l.contains(re1080);
    const bool has720 = !has4k && !has1080 && l.contains(re720);

    QString quality;
    if (has4k) quality = QStringLiteral("4K");
    else if (has1080) quality = QStringLiteral("1080p");
    else if (has720) quality = QStringLiteral("720p");
    else if (l.contains(re480)) quality = QStringLiteral("480p");
    else if (width > 0 || height > 0) {
        if (width >= 3000 || height >= 1600) quality = QStringLiteral("4K");
        else if (width >= 1600 || height >= 900) quality = QStringLiteral("1080p");
        else if (width >= 1100 || height >= 600) quality = QStringLiteral("720p");
        else quality = QStringLiteral("480p");
    } else if (sp && !sp->quality.isEmpty()) {
        quality = sp->quality;
    }

    QString audio = QStringLiteral("Stereo");
    if (l.contains(reAtmos)) audio = QStringLiteral("TrueHD Atmos");
    else if (l.contains(reTruehd)) audio = QStringLiteral("TrueHD");
    else if (l.contains(reDtsx)) audio = QStringLiteral("DTS:X");
    else if (l.contains(reDtshd)) audio = QStringLiteral("DTS-HD MA");
    else if (l.contains(reDts)) audio = QStringLiteral("DTS 5.1");
    else if (l.contains(reDdp)) audio = QStringLiteral("DD+");
    else if (l.contains(reAc3)) audio = QStringLiteral("AC3 5.1");
    if (sp && !sp->audio.isEmpty() && sp->audio != QStringLiteral("Stereo")) {
        const QString spAudioL = sp->audio.toLower();
        if (audio == QStringLiteral("Stereo")
            || spAudioL.contains(QStringLiteral("dts-hd"))
            || spAudioL.contains(QStringLiteral("dts:x"))
            || spAudioL.contains(QStringLiteral("atmos"))
            || spAudioL.contains(QStringLiteral("truehd"))) {
            audio = sp->audio;
        }
    }

    QStringList hwFlags;
    if (l.contains(reDv)) hwFlags << QStringLiteral("dv");
    if (l.contains(reHdr)) hwFlags << QStringLiteral("hdr");
    if (l.contains(reDts)) hwFlags << QStringLiteral("dts");
    if (sp) {
        for (const QString &fl : sp->hardwareFlags) {
            if (!hwFlags.contains(fl)) hwFlags << fl;
        }
    }

    int score = smartQualityScore(combined);
    if (!has4k && !has1080 && !has720 && (width > 0 || height > 0)) {
        if (quality == QStringLiteral("4K")) score += 300;
        else if (quality == QStringLiteral("1080p")) score += 200;
        else if (quality == QStringLiteral("720p")) score += 100;
    }
    if (sp && sp->score > score) score = sp->score;

    const bool isSeries = item.playable.isSeries() && !isCol;
    const qint64 sizeBytes = file.size > 0 ? file.size : (isCol ? 0 : item.m.size);
    const double estDuration = isSeries ? 2700.0 : 6600.0;
    // Размер всей раздачи годится только для одного фильма: сезон или сборник на длину одной серии давали
    // сотни Мбит/с и ложное «снизить качество» (битрейт 0 — неизвестен)
    const qint64 rateBytes = file.size > 0 ? file.size : (isSeries || isCol) ? 0 : item.m.size;
    double bitrate = rateBytes > 0 ? std::round((rateBytes * 8.0) / (estDuration * 1000000.0) * 10.0) / 10.0 : 0.0;
    bool hasExactBitrate = false;
    if (sp && sp->bitrate > 0) {
        bitrate = sp->bitrate;
        hasExactBitrate = true;
    }

    QStringList parts;
    if (!quality.isEmpty()) parts << quality;
    if (hwFlags.contains(QStringLiteral("dv"))) parts << QStringLiteral("Dolby Vision");
    else if (hwFlags.contains(QStringLiteral("hdr"))) {
        if (sp && sp->label.contains(QStringLiteral("HDR10+"))) parts << QStringLiteral("HDR10+");
        else parts << QStringLiteral("HDR");
    } else if (l.contains(re10bit) || (sp && sp->label.contains(QStringLiteral("10-bit")))) {
        parts << QStringLiteral("10-bit");
    }
    if (l.contains(reRemux)) parts << QStringLiteral("BDRemux");
    else if (l.contains(reBdrip)) parts << QStringLiteral("BDRip");
    else if (l.contains(reWebdl)) parts << QStringLiteral("WEB-DL");
    if (audio != QStringLiteral("Stereo")) parts << audio;

    QString label = parts.join(QStringLiteral(" · "));
    if (hasExactBitrate) {
        if (!label.isEmpty()) label += QLatin1Char(' ');
        label += QStringLiteral("(%1 Мбит/с)").arg(QString::number(bitrate, 'f', 1));
    } else if (sizeBytes > 0) {
        if (!label.isEmpty()) label += QLatin1Char(' ');
        label += QStringLiteral("(%1)").arg(formatBytes(sizeBytes));
    }
    if (isCol) {
        const QString colName = item.baseTitle.trimmed().isEmpty() ? cleanTitle(item.m.name) : item.baseTitle;
        const QString suffix = sourceSuffix.trimmed().isEmpty()
            ? QStringLiteral("из сборника «%1»").arg(colName)
            : sourceSuffix;
        label = label.isEmpty() ? suffix : (label + QStringLiteral(" · ") + suffix);
    }

    PartyVariant v;
    v.key = wKey;
    v.label = label;
    v.quality = quality;
    v.audio = audio;
    v.bitrate = bitrate;
    v.offsetMs = sp ? sp->offsetMs : 0;
    v.score = score;
    v.hardwareFlags = hwFlags;
    return v;
}

} // namespace suslik::core
