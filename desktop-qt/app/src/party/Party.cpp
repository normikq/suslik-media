#include "Party.h"
#include "../player/PlayerLog.h"
#include "../trackers/KinozalClient.h"
#include "../trackers/RuTrackerClient.h"

#include "suslik/core/ApiClient.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"
#include "suslik/core/TimeText.h"
#include "suslik/core/Trackers.h"

#include <QDateTime>
#include <algorithm>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QJsonArray>
#include <QPointer>
#include <QRegularExpression>
#include <QNetworkAccessManager>
#include <QNetworkReply>

namespace suslik::app {

using namespace suslik::core;

namespace {
QString S(const char *s) { return QString::fromUtf8(s); }
// Монотонные часы для комнаты: перевод системного времени (NTP) не сдвигает место комнаты
qint64 nowMs() {
    static QElapsedTimer t = [] { QElapsedTimer x; x.start(); return x; }();
    return t.elapsed();
}
void log(const QString &s) { PlayerLog::write(S("[party] ") + s); }

// Пропуск этого ПК в комнатах, один и тот же после перезапуска: создатель комнаты при общем пароле остаётся её ведущим,
// а вход в ту же комнату не упирается в «уже подключён с другого устройства», пока сервер не заметил обрыв
QString savedClientId() {
    Store &st = Store::of(S("party"));
    static const QRegularExpression ok(S("^pc_[0-9a-f]{12}$"));
    if (const auto v = st.get(S("client_id")); v && ok.match(*v).hasMatch()) return *v;
    const QString id = PartyProtocol::newClientId(S("pc"));
    st.put(S("client_id"), id);
    return id;
}
} // namespace

Party::Party(ApiClient &api, QObject *parent)
    : QObject(parent), m_api(api), m_clientId(savedClientId()), m_myKey(PartyProtocol::clientKey(m_clientId)) {
    s_instance = this;
    m_closeFilmTimer.setSingleShot(true);
    m_closeFilmTimer.setTimerType(Qt::PreciseTimer);
    connect(&m_closeFilmTimer, &QTimer::timeout, this, &Party::closeUnwatchedFilm);
    // Пока в комнате — точка для часов раз в минуту: гость сам ничего не шлёт, а часы за часы просмотра уплывают
    m_clockTimer.setSingleShot(true);
    m_clockTimer.setInterval(int(PartyClock::RESAMPLE_MS));
    connect(&m_clockTimer, &QTimer::timeout, this, [this] {
        sampleRoomClock(1);
    });
}

Party::~Party() {
    if (s_instance == this) s_instance = nullptr;
    stopStream();
}

QVariantList Party::members() const {
    QVariantList out;
    for (const PartyMember &m : m_room.members) {
        // Имя из Discord может быть справа налево или с управляющими знаками: тогда вся строка разворачивалась и
        // прижималась вправо. Строка — всегда слева направо (LRM), имя — отдельным островком (FSI…PDI), без переносов.
        QString name = m.name;
        for (QChar &c : name)
            if (c == u'\n' || c == u'\r' || c == u'\t') c = u' ';
        const QString displayName = QStringLiteral("\u200E\u2068") + name.trimmed() + QStringLiteral("\u2069");
        QStringList role;
        if (m.key == m_myKey) role << tx(S("party.room_you"));
        role << tx(m_room.isCreator(m) ? S("party.room_host") : S("party.room_member"));
        if (m.buffering) role << tx(S("party.room_buffering"));
        int score = 0;
        bool watched = false;
        const auto &current = m_room.watchActivity.current;
        if (m_room.file && m_room.file->key == current.key && !m.userId.isEmpty()) {
            for (const auto &viewer : current.viewers) {
                if (viewer.userId != m.userId) continue;
                score = viewer.score;
                watched = viewer.watched;
                break;
            }
        }
        const bool canMakeHost = isHost() && !m_room.isCreator(m) && m.key != m_myKey && m.userId != S("guest");
        out << QVariantMap{{S("host"), m_room.isCreator(m)}, {S("self"), m.key == m_myKey},
                           {S("userId"), m.userId}, {S("key"), m.key}, {S("canMakeHost"), canMakeHost},
                           {S("score"), score}, {S("watched"), watched}, {S("buffering"), m.buffering},
                           {S("duration"), m.durationMs.value_or(0)}, {S("name"), name.trimmed()}, {S("displayName"), displayName},
                           {S("role"), role.join(S(" · "))}, {S("avatar"), m.avatar.value_or(QString())}};
    }
    return out;
}

namespace {
QString watchNotes(const PartyWatchTitle &title) {
    QStringList people;
    for (const auto &viewer : title.viewers) {
        QStringList notes;
        if (viewer.watched) notes << tx(S("mine_tabs.already_watched"));
        if (viewer.score) notes << tx(S("mine_tabs.viewer_score"), {{"score", QString::number(viewer.score)}});
        if (notes.isEmpty()) continue;
        people << tx(S("mine_tabs.viewer_note"), {{"name", viewer.name}, {"note", notes.join(S(" · "))}});
    }
    return people.join(S("  ·  "));
}
} // namespace

QString Party::currentWatchNotes() const {
    const auto &title = m_room.watchActivity.current;
    return m_room.file && m_room.file->key == title.key ? watchNotes(title) : QString();
}

QVariantList Party::queueEntries() const {
    QVariantList result;
    for (const auto &title : m_room.watchActivity.candidates) {
        const bool byDevice = title.authorId == S("shared") || title.authorId == S("guest");
        const bool isAuthor = byDevice ? title.authorKey == m_myKey
                                       : !title.authorId.isEmpty() && m_myUserId == title.authorId;
        result << QVariantMap{{S("name"), title.name}, {S("key"), title.key},
                              {S("canonical_id"), title.canonicalId}, {S("tid"), title.tid},
                              {S("addedBy"), title.addedBy}, {S("watchNotes"), watchNotes(title)},
                              {S("canRemove"), isHost() || isAuthor}};
    }
    return result;
}

bool Party::matchesRoomOrQueue(const QString &key, const QString &canonicalId, const QString &tid) const {
    return m_room.matchesActiveOrQueued(key, canonicalId, tid);
}

QString Party::hostWho() const {
    return m_room.hostName.trimmed().isEmpty() ? tx(S("party.sozdatel_komnaty")) : m_room.hostName;
}

qint64 Party::targetMs() const { return m_room.state.targetMs(m_clock.serverNow(nowMs())); }

QString Party::playbackStatus() const {
    const PartyState &s = m_room.state;
    if (!s.playing) return tx(S("party.na_pauze"));
    if (s.waiting) {
        QStringList names;
        for (const auto &m : m_room.members)
            if (m.buffering) names << m.name;
        return tx(S("party.zhdyom")) + (names.isEmpty() ? QString() : tx(S("party.u_kogo"), {{"names", names.join(S(", "))}}));
    }
    return tx(S("party.idyot"));
}

QString Party::playbackTime(qint64 positionMs, qint64 lengthMs) const { return roomTimeText(positionMs, lengthMs); }

QString Party::playbackController(const QString &hostName) const {
    const QString host = hostName.trimmed();
    return host.isEmpty() ? tx(S("party.room_host_only")) : tx(S("party.room_controls")) + S(" ") + host;
}

bool Party::takeStartedByMe(const QString &key) {
    if (!canControl() || !m_startedByMe) return false;
    // Движок тикает с ключом выбранного качества, putFilm помнит ключ просмотра: это один и тот же фильм
    if (*m_startedByMe != key) {
        const auto &f = m_room.file;
        bool same = false;
        if (f && f->key == *m_startedByMe)
            for (const auto &v : f->variants) if (v.key == key) { same = true; break; }
        if (!same) return false;
    }
    m_startedByMe.reset();
    return true;
}

// ---- запросы с часами ----

void Party::sampleRoomClock(int remaining) {
    if (!m_roomId) return;
    const qint64 t0 = nowMs();
    const int gen = m_clockGen;
    QPointer<Party> self(this);
    m_api.get(PartyProtocol::roomPath(*m_roomId), [self, t0, gen, remaining](const ApiResult &r) {
        if (!self || gen != self->m_clockGen) return;
        if (r.ok()) {
            const auto update = PartyProtocol::roomOf(r.json);
            if (update && update->serverTime > 0) self->m_clock.addSample(t0, nowMs(), update->serverTime);
        }
        if (remaining > 1) self->sampleRoomClock(remaining - 1);
        else self->m_clockTimer.start();
    });
}

void Party::stopClockSync() {
    ++m_clockGen;
    m_clockTimer.stop();
}

void Party::timedPost(const QString &path, const QJsonObject &body, TimedDone done) {
    const qint64 t0 = nowMs();
    QPointer<Party> self(this);
    m_api.post(path, body, [self, t0, done](const ApiResult &r) {
        if (!self) return;
        done(r, t0);
    });
}

// ---- войти, выйти ----

void Party::finishRun(const QString &error) {
    m_busy = false;
    m_error = error;
    emit changed();
}

void Party::create() { create(std::nullopt); }

void Party::create(const std::optional<PartyFileRef> &file) {
    if (m_busy || inRoom()) return;
    m_busy = true;
    m_error.clear();
    emit changed();
    auto body = PartyProtocol::createBody(m_clientId);
    if (file) body.insert(S("file"), PartyProtocol::fileJson(*file));
    timedPost(PartyProtocol::roomsPath(), body, [this](const ApiResult &r, qint64 t0) {
        if (!r.ok()) { finishRun(ApiClient::describe(r.error)); return; }
        const auto u = PartyProtocol::roomOf(r.json);
        if (!u || !u->id) { finishRun(tx(S("party.server_ne_prislal_komnatu"))); return; }
        m_myUserId = PartyProtocol::hostIdOf(r.json); // создатель — ведущий
        enter(*u, t0);
        finishRun({});
    });
}

void Party::join(const QString &code) { joinThen(code, {}); }

void Party::joinThen(const QString &code, std::function<void()> after) {
    if (m_busy) return;
    const QString id = PartyProtocol::normalizeCode(code);
    if (id.isEmpty()) { m_error = tx(S("party.vvedite_kod")); emit changed(); return; }
    m_busy = true;
    m_error.clear();
    emit changed();
    timedPost(PartyProtocol::joinPath(id), PartyProtocol::joinBody(m_clientId), [this, after](const ApiResult &r, qint64 t0) {
        if (!r.ok()) { finishRun(ApiClient::describe(r.error)); return; }
        const auto u = PartyProtocol::roomOf(r.json);
        if (!u || !u->id) { finishRun(tx(S("party.server_ne_prislal_komnatu"))); return; }
        if (const auto m = PartyProtocol::memberIdOf(r.json)) m_myUserId = m;
        enter(*u, t0);
        finishRun({});
        if (after) after();
    });
}

void Party::openLink(const QString &link) {
    const QString code = PartyProtocol::roomFromLink(link);
    if (code.isEmpty() || m_busy) return;
    log(S("link to room %1").arg(code));
    auto opened = [this] {
        m_followed.clear();
        emit changed();
        emit roomLinkOpened();
    };
    if (m_roomId && *m_roomId == code) { opened(); return; }
    if (!m_roomId) { joinThen(code, opened); return; }
    // Сначала выйти из прежней комнаты (сервер не пустит одно устройство в две), потом войти
    const QString old = *m_roomId;
    stopClockSync();
    stopStream();
    m_roomId.reset();
    m_startedByMe.reset();
    m_followed.clear();
    m_room = PartyRoom();
    m_reportedBuffering = false;
    m_sentVariant.clear();
    m_sentDuration = 0;
    m_closeFilmTimer.stop();
    m_outbox.clear();
    resetVoice();
    emit changed();
    QPointer<Party> self(this);
    m_api.post(PartyProtocol::leavePath(old), PartyProtocol::leaveBody(m_clientId), [self, code, opened](const ApiResult &) {
        if (self) self->joinThen(code, opened);
    });
}

void Party::enter(const RoomUpdate &u, qint64 t0) {
    stopClockSync();
    stopStream();
    m_notice.clear();
    m_clock.reset();
    if (u.serverTime > 0) m_clock.addSample(t0, nowMs(), u.serverTime);
    m_reportedBuffering = false;
    m_sentVariant.clear();
    m_sentDuration = 0;
    m_closeFilmTimer.stop();
    m_playerWatching = false;
    m_outbox.clear();
    // Свежий снимок: seq другой комнаты не должен прятать состояние этой
    m_room = PartyRoom().merge(u);
    m_voice.clearSpeakers();
    // Вход по коду не включает фильм, который уже в комнате: его откроет «Смотреть вместе»; следующий ведущего — сам
    m_followed = m_room.file ? m_room.file->key : QString();
    const QString id = *u.id;
    m_roomId = id;
    log(S("in room %1 (%2)").arg(id, isHost() ? S("host") : S("guest")));
    emit changed();
    if (m_roomId != id) return;
    startStream(id);
    // Уточняем часы в фоне: побеждает самый короткий круг запроса.
    sampleRoomClock(3);
}

void Party::leave() {
    if (!m_roomId) return;
    const QString id = *m_roomId;
    stopClockSync();
    stopStream();
    m_roomId.reset();
    m_startedByMe.reset();
    m_followed.clear();
    m_room = PartyRoom();
    m_reportedBuffering = false;
    m_sentVariant.clear();
    m_sentDuration = 0;
    m_closeFilmTimer.stop();
    m_outbox.clear();
    resetVoice();
    log(S("left room %1").arg(id));
    emit changed();
    m_api.post(PartyProtocol::leavePath(id), PartyProtocol::leaveBody(m_clientId), [](const ApiResult &) {});
}

// ---- фильм и действия ----

void Party::putFilm(const PartyFileRef &f) {
    if (!inRoom() || !isHost() || (m_room.file && m_room.file->key == f.key)) return;
    setRoom(m_room.putFile(f));
    m_startedByMe = f.key;
    action(PartyProtocol::changeFile(f));
}

void Party::selectFilm(const PartyFileRef &file, qint64 startMs) {
    if (!canControl()) return;
    m_startedByMe.reset();
    auto body = PartyProtocol::changeFile(file);
    body.insert(S("pos"), startMs / 1000.0);
    action(body);
}

void Party::startCurrentFilm() {
    if (canControl() && m_room.file && !playing()) m_startedByMe = m_room.file->key;
}

void Party::clearFilm() {
    if (!inRoom() || !isHost() || !m_room.file) return;
    log(S("host removed the film from the room"));
    m_closeFilmTimer.stop();
    m_startedByMe.reset();
    setRoom(m_room.clearFile());
    action(PartyProtocol::closeFile());
}

void Party::playerOpened() {
    ++watching;
    m_closeFilmTimer.stop();
}

void Party::closeIfNobodyWatches() {
    m_closingFilm = fileKey();
    m_closeFilmTimer.start(1500);
}

void Party::closeUnwatchedFilm() {
    if (watching != 0 || !canControl() || !m_room.file || fileKey() != m_closingFilm) return;
    log(S("host closed the film: the room has none now"));
    setRoom(m_room.clearFile());
    action(PartyProtocol::closeFile());
}

void Party::finishPlaybackOnQuit() {
    m_closeFilmTimer.stop();
    if (!m_sending && m_outbox.isEmpty()) return;
    // Keep the stream and the ordered action queue alive while the last requests leave.
    QEventLoop loop;
    connect(this, &Party::outboxDrained, &loop, &QEventLoop::quit);
    QTimer::singleShot(1500, &loop, &QEventLoop::quit);
    loop.exec(QEventLoop::ExcludeUserInputEvents);
}

void Party::reportWatching(bool open) {
    if (m_playerWatching == open) return;
    m_playerWatching = open;
    if (!open) m_reportedBuffering = false;
    sendPlayerStatus();
}

void Party::sendPlayerStatus() {
    if (!m_roomId || !m_connected) return;
    auto body = PartyProtocol::buffering(m_reportedBuffering);
    body.insert(S("watching"), m_playerWatching);
    m_outbox << OutboxItem{*m_roomId, PartyProtocol::withClient(body, m_clientId), {}, {}};
    pump();
}

void Party::reportBuffering(bool loading) {
    if (!m_roomId || loading == m_reportedBuffering) return;
    m_reportedBuffering = loading;
    log(loading ? S("loading: the room waits") : S("ready"));
    sendPlayerStatus();
}

void Party::sendVariantChange(const QString &variantKey, const core::PartyVariant *variant,
                              const QString &expectedRoomId, const QString &expectedRoomFileKey) {
    if (!m_roomId || !m_room.file || variantKey.isEmpty()) return;
    if (!expectedRoomId.isEmpty() && *m_roomId != expectedRoomId) return;
    const QString expectedFile = expectedRoomFileKey.isEmpty() ? m_room.file->key : expectedRoomFileKey;
    if (m_room.file->key != expectedFile) return;
    bool known = (variantKey == m_room.file->key);
    if (!known)
        for (const auto &v : m_room.file->variants) if (v.key == variantKey) { known = true; break; }
    m_outbox << OutboxItem{*m_roomId,
                           PartyProtocol::withClient(PartyProtocol::variantChange(variantKey, 0, known ? nullptr : variant), m_clientId),
                           expectedFile,
                           {}};
    pump();
}

void Party::reportVariant(const QString &variantKey, qint64 durationMs, const core::PartyVariant *variant,
                          const QString &expectedRoomId, const QString &expectedRoomFileKey) {
    if (!m_roomId || !m_room.file || variantKey.isEmpty() || durationMs <= 0) return;
    if (!expectedRoomId.isEmpty() && *m_roomId != expectedRoomId) return;
    const QString expectedFile = expectedRoomFileKey.isEmpty() ? m_room.file->key : expectedRoomFileKey;
    if (m_room.file->key != expectedFile) return;
    const QString file = fileKey();
    if (variantKey == m_sentVariant && durationMs == m_sentDuration && file == m_sentVariantFile) return;
    m_sentVariant = variantKey;
    m_sentDuration = durationMs;
    m_sentVariantFile = file;
    const QString stamp = variantKey + QLatin1Char('|') + QString::number(durationMs) + QLatin1Char('|') + file;
    bool known = (variantKey == m_room.file->key);
    if (!known)
        for (const auto &v : m_room.file->variants) if (v.key == variantKey) { known = true; break; }
    log(S("my version %1, %2 s long").arg(variantKey.section(QLatin1Char('|'), 1).section(QLatin1Char('/'), -1)).arg(durationMs / 1000));
    m_outbox << OutboxItem{*m_roomId,
                           PartyProtocol::withClient(PartyProtocol::variantChange(variantKey, durationMs, known ? nullptr : variant), m_clientId),
                           expectedFile,
                           stamp};
    pump();
}

qint64 Party::hostDurationMs() const {
    for (const auto &m : m_room.members)
        if (m_room.isHost(m) && m.durationMs) return *m.durationMs;
    return 0;
}

QString Party::hostVariantKey() const {
    for (const auto &m : m_room.members)
        if (m_room.isHost(m) && m.variantKey) return *m.variantKey;
    return fileKey();
}

bool Party::hasSavedOffset(const QString &myKey) const {
    if (!inRoom() || isHost() || myKey.isEmpty()) return false;
    const QString host = hostVariantKey();
    if (host.isEmpty() || host == myKey) return false;
    if (m_pendingOffset && m_pendingOffset->from == host && m_pendingOffset->to == myKey) return true;
    for (const auto &o : m_room.variantOffsets) {
        if ((o.from == host && o.to == myKey) || (o.from == myKey && o.to == host)) return true;
    }
    return false;
}

qint64 Party::suggestedShiftFor(const QString &myKey, qint64 myDurationMs) const {
    if (!inRoom() || isHost() || myKey.isEmpty()) return 0;
    const QString host = hostVariantKey();
    if (host.isEmpty() || host == myKey) return 0;
    return core::timelineShiftMs(myDurationMs, hostDurationMs());
}

qint64 Party::shiftFor(const QString &myKey, qint64 /*myDurationMs*/) const {
    if (!inRoom() || isHost()) return 0;
    const QString host = hostVariantKey();
    // Ещё не отправленная подстройка важнее снимка комнаты (поток мог прийти без неё)
    if (m_pendingOffset && m_pendingOffset->from == host && m_pendingOffset->to == myKey) return m_pendingOffset->offsetMs;
    for (const auto &o : m_room.variantOffsets) {
        if (o.from == host && o.to == myKey) return o.offsetMs;
        if (o.from == myKey && o.to == host) return -o.offsetMs;
    }
    // Без явного выбора пользователя не сдвигаем автоматически по разнице длин
    return 0;
}

void Party::setShift(const QString &myKey, qint64 offsetMs) {
    if (!m_roomId || isHost() || myKey.isEmpty()) return;
    const QString host = hostVariantKey();
    if (host.isEmpty() || host == myKey) return;
    const core::VariantOffset o{host, myKey, offsetMs};
    // Здесь — сразу (плеер перемотается сам), не дожидаясь сервера
    core::PartyRoom r = m_room;
    r.variantOffsets.erase(std::remove_if(r.variantOffsets.begin(), r.variantOffsets.end(), [&](const core::VariantOffset &v) {
        return (v.from == host && v.to == myKey) || (v.from == myKey && v.to == host);
    }), r.variantOffsets.end());
    r.variantOffsets << o;
    setRoom(r);
    m_pendingOffset = o;
    if (!m_offsetTimer.isActive()) {
        m_offsetTimer.setSingleShot(true);
        m_offsetTimer.setInterval(800);
        disconnect(&m_offsetTimer, nullptr, this, nullptr);
        connect(&m_offsetTimer, &QTimer::timeout, this, [this] {
            if (!m_roomId || !m_pendingOffset) return;
            const auto p = *m_pendingOffset;
            m_pendingOffset.reset();
            log(S("my version is set %1 ms from the host's").arg(p.offsetMs));
            m_outbox << OutboxItem{*m_roomId, PartyProtocol::withClient(PartyProtocol::variantOffset(p.from, p.to, p.offsetMs), m_clientId), {}, {}};
            pump();
        });
    }
    m_offsetTimer.start();
}

void Party::nudgeShift(const QString &myKey, qint64 myDurationMs, qint64 deltaMs) {
    setShift(myKey, shiftFor(myKey, myDurationMs) + deltaMs);
}

void Party::suggest(const QString &key, const QString &name, const QString &canonicalId, const QString &poster, int year) {
    if (pollActive() || spinActive()) return;
    QJsonObject file{{S("key"), key}, {S("name"), name}};
    if (!canonicalId.isEmpty()) file.insert(S("canonical_id"), canonicalId);
    if (!poster.isEmpty()) file.insert(S("poster"), poster);
    if (year > 0) file.insert(S("year"), year);
    enqueueAction({{S("type"), S("suggest")}, {S("file"), file}});
}

void Party::removeSuggestion(const QString &key) {
    if (pollActive() || spinActive()) return;
    enqueueAction({{S("type"), S("remove_suggestion")}, {S("key"), key}});
}

void Party::transferHost(const QString &userId, const QString &key) {
    if (!m_roomId || !isHost()) return;
    if (userId == S("guest") || (userId.isEmpty() && key.isEmpty())) return;
    QJsonObject body{{S("client_id"), m_clientId}};
    if (!userId.isEmpty()) body.insert(S("user_id"), userId);
    if (!key.isEmpty()) body.insert(S("key"), key);
    const QString id = *m_roomId;
    QPointer<Party> self(this);
    m_api.post(PartyProtocol::roomPath(id) + S("/host"), body, [self, id](const ApiResult &r) {
        if (!self || self->m_roomId != id) return;
        self->m_error = r.ok() ? QString() : ApiClient::describe(r.error);
        emit self->changed();
    });
}

void Party::action(const QJsonObject &body) {
    if (canControl()) enqueueAction(body);
}

void Party::enqueueAction(const QJsonObject &body) {
    if (!m_roomId) return;
    m_outbox << OutboxItem{*m_roomId, PartyProtocol::withClient(body, m_clientId), {}, {}};
    pump();
}

/// По одному и по порядку: «поставить фильм» должно дойти до сервера раньше «пуск отсюда».
void Party::pump() {
    if (m_sending) return;
    OutboxItem item;
    bool have = false;
    while (!m_outbox.isEmpty()) {
        item = m_outbox.takeFirst();
        if (!item.expectedRoomFileKey.isEmpty()) {
            const bool roomMatches = m_roomId && *m_roomId == item.roomId && m_room.file && m_room.file->key == item.expectedRoomFileKey;
            if (!roomMatches) {
                const QString curStamp = m_sentVariant + QLatin1Char('|') + QString::number(m_sentDuration) + QLatin1Char('|') + m_sentVariantFile;
                if (!item.reportStamp.isEmpty() && item.reportStamp == curStamp) {
                    m_sentVariant.clear();
                    m_sentDuration = 0;
                    m_sentVariantFile.clear();
                }
                log(S("skipping stale variant_change for %1 (room file is %2)").arg(item.expectedRoomFileKey, fileKey()));
                continue;
            }
        }
        have = true;
        break;
    }
    if (!have) { emit outboxDrained(); return; }
    m_sending = true;
    const QString id = item.roomId;
    const QJsonObject body = item.body;
    const int gen = m_clockGen;
    timedPost(PartyProtocol::actionPath(id), body, [this, id, body, gen](const ApiResult &r, qint64 t0) {
        m_sending = false;
        const auto type = body.value(S("type")).toString();
        if (!r.ok() && m_roomId == id && (type == S("suggest") || type == S("remove_suggestion") ||
                                          (type == S("change_file") && body.contains(S("pos")))))
            emit queueActionFailed(ApiClient::describe(r.error));
        if (r.ok()) {
            // своё изменение приходит сразу (поток может опоздать)
            if (m_roomId == id) {
                if (auto update = PartyProtocol::roomOf(r.json)) {
                    if (gen == m_clockGen && update->serverTime > 0) m_clock.addSample(t0, nowMs(), update->serverTime);
                    // События выбора приходят по потоку и могут опередить HTTP-ответ.
                    update->pollActive.reset();
                    update->spinActive.reset();
                    setRoom(m_room.merge(*update));
                }
                if (type == S("suggest")) emit suggestionAdded();
            }
        } else {
            log(S("action %1 failed: %2").arg(body.value(S("type")).toString(), ApiClient::describe(r.error)));
            // Аккаунт перешёл на другое устройство: это — старое, его команды комната не принимает
            if (r.code == 403 && m_roomId == id) {
                leave();
                m_notice = tx(S("party.vhod_bolshe_ne_deystvuet"));
                emit changed();
                emit kicked();
                m_sending = false;
                pump();
                return;
            }
            if (type == S("change_file") && !body.contains(S("pos")) && m_roomId == id) setRoom(m_room.fileRejected());
        }
        pump();
    });
}

// ---- поток событий ----

void Party::startStream(const QString &id) {
    stopStream();
    const int gen = ++m_streamGen;
    QNetworkRequest req = m_api.request(PartyProtocol::eventsPath(id, m_clientId));
    req.setRawHeader("Accept", "text/event-stream");
    req.setRawHeader("X-Suslik-PC-Kinozal", "1");
    // Без сжатия: сжатый ответ держит события, пока не заполнится буфер
    req.setRawHeader("Accept-Encoding", "identity");
    req.setAttribute(QNetworkRequest::Http2AllowedAttribute, false);
    // сервер шлёт «: ping» каждые 20 с: тишина минуту — соединение оборвалось
    req.setTransferTimeout(60000);
    QNetworkReply *reply = m_api.network()->get(req);
    m_stream = reply;
    m_streamBuf.clear();
    auto status = [reply] { return reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt(); };
    connect(reply, &QNetworkReply::readyRead, this, [this, reply, gen, status] {
        if (gen != m_streamGen) return;
        if (status() < 200 || status() > 299) return;
        if (!m_connected) {
            m_connected = true;
            m_failures = 0;
            emit changed();
        }
        m_streamBuf += reply->readAll();
        int nl;
        while ((nl = m_streamBuf.indexOf('\n')) >= 0) {
            const QString line = QString::fromUtf8(m_streamBuf.left(nl)).trimmed();
            m_streamBuf.remove(0, nl + 1);
            if (const auto e = PartyProtocol::parseEventLine(line)) onEvent(*e);
            else if (const auto rq = PartyProtocol::remoteRequestOf(line)) onRemoteRequest(*rq);
            // после onEvent: init уже назвал свой id (по нему — чья настройка и говорю ли я)
            if (const auto v = PartyProtocol::voiceOf(line)) onVoice(*v);
        }
    });
    connect(reply, &QNetworkReply::finished, this, [this, reply, id, gen, status] {
        reply->deleteLater();
        if (gen != m_streamGen || m_roomId != id) return;
        m_stream = nullptr;
        const int code = status();
        if (m_connected) { m_connected = false; emit changed(); }
        if (code == 404) {
            log(S("room %1 is gone").arg(id));
            leave();
            m_notice = tx(S("party.komnata_zakryta"));
            emit changed();
            return;
        }
        // Вход больше не действует (вышли, доступ отозван): повторять бессмысленно
        if (code == 401 || code == 403) {
            log(S("stream: HTTP %1, leaving the room").arg(code));
            leave();
            m_notice = tx(S("party.vhod_bolshe_ne_deystvuet"));
            emit changed();
            emit kicked();
            return;
        }
        log(S("stream: %1").arg(code > 0 ? S("HTTP %1").arg(code) : reply->errorString()));
        retryStream(id);
    });
}

void Party::retryStream(const QString &id) {
    const int delay = int(std::min<qint64>(qint64(1000) << std::min(m_failures, 4), 15000));
    ++m_failures;
    QPointer<Party> self(this);
    QTimer::singleShot(delay, this, [self, id] {
        if (self && self->m_roomId == id && !self->m_stream) self->startStream(id);
    });
}

void Party::stopStream() {
    ++m_streamGen;
    if (m_stream) {
        QNetworkReply *r = m_stream;
        m_stream = nullptr;
        r->abort();
        r->deleteLater();
    }
    if (m_connected) { m_connected = false; emit changed(); }
}

void Party::onRemoteRequest(const RemoteTrackerRequest &rq) {
    if (!m_roomId) return;
    const QString path = PartyProtocol::remoteReplyPath(*m_roomId);
    QPointer<Party> self(this);
    auto send = [self, path, clientId = m_clientId, id = rq.id](QJsonObject body) {
        if (!self) return;
        body.insert(S("client_id"), clientId);
        body.insert(S("request_id"), id);
        self->m_api.post(path, body, [](const ApiResult &) {});
    };
    // Поиск и .torrent идут с cookie владельца этого ПК: он может закрыть их для участников (Настройки → Трекеры),
    // а частота ограничена в любом случае — чужой спам не съест суточный лимит и не насторожит трекер.
    const bool targeted = rq.kind == S("add") && rq.target == m_myKey;
    if (rq.kind != S("search") && !targeted) return;
    const bool isKinozal = (rq.tracker == S("kinozal"));
    const QString label = isKinozal ? S("Kinozal") : S("RuTracker");
    const bool allowed = isKinozal ? Kinozal::partyAllowed() : RuTracker::partyAllowed();
    if (!allowed) {
        log(S("%1 %2 for the Activity refused: disabled in settings (%3)").arg(label, rq.kind, rq.by));
        send({{S("error"), S("Владелец этого ПК закрыл поиск %1 для участников.").arg(label)}});
        return;
    }
    auto &limit = isKinozal ? (rq.kind == S("search") ? m_remoteKzSearches : m_remoteKzTorrents)
                            : (rq.kind == S("search") ? m_remoteSearches : m_remoteTorrents);
    if (!limit.allow(QDateTime::currentMSecsSinceEpoch())) {
        log(S("%1 %2 for the Activity refused: rate limit (%3)").arg(label, rq.kind, rq.by));
        send({{S("error"), S("Слишком много запросов к %1 через этот ПК. Попробуйте через несколько минут.").arg(label)}});
        return;
    }
    if (rq.kind == S("search")) {
        const bool ready = isKinozal ? (Kinozal::isReady() && TrackerSettings::isEnabled(S("kinozal")))
                                     : (RuTracker::isReady() && TrackerSettings::isEnabled(S("rutracker")));
        if (!ready) {
            send({{S("error"), S("На этом ПК %1 не настроен (Настройки → Трекеры).").arg(label)}});
            return;
        }
        log(S("%1 search for the Activity (%2)").arg(label, rq.by));
        auto sendHits = [send](const QList<SearchHit> &hits, const QString &error) {
            if (!error.isEmpty()) { send({{S("error"), error}}); return; }
            QJsonArray arr;
            for (const auto &h : hits) {
                if (ReleaseParser::isNonVideo(h.title, h.forum) || arr.size() >= 100) continue;
                QJsonObject o{{S("title"), h.title}, {S("size"), double(h.size)}, {S("seeders"), h.seeders},
                              {S("leechers"), h.leechers}, {S("date"), h.date}, {S("kind"), h.kind},
                              {S("badges"), QJsonArray::fromStringList(h.release.badges())}};
                if (h.topicId) o.insert(S("topic_id"), *h.topicId);
                if (h.magnet) o.insert(S("magnet"), *h.magnet);
                arr.append(o);
            }
            send({{S("hits"), arr}});
        };
        if (isKinozal) kinozal::search(rq.query, this, sendHits);
        else rutracker::search(rq.query, this, sendHits);
        return;
    }
    // «add»: раздачу нашёл этот ПК, у сервера её magnet/.torrent нет — добавляем со своими cookie в AllDebrid
    log(S("%1 topic %2 for the Activity (%3)").arg(label, rq.topicId, rq.by));
    auto authorizeUpload = [self, send, path, clientId = m_clientId, rq](std::function<void()> upload) {
        if (!self) return;
        if (!rq.confirmUpload) { upload(); return; }
        self->m_api.post(path, {{S("client_id"), clientId}, {S("request_id"), rq.id}, {S("phase"), S("upload")}},
            [self, send, upload = std::move(upload)](const ApiResult &r) {
                if (!self) return;
                if (r.ok() && r.json.value(S("ok")).toBool()) upload();
                else if (r.code != 404) send({{S("error"), S("ПК не получил подтверждение загрузки.")}});
            });
    };
    const auto uploadOutcomeUnknown = [send, confirmed = rq.confirmUpload](const ApiResult &r) {
        if (!confirmed || (r.error.kind != ApiError::Kind::Network && r.error.kind != ApiError::Kind::Timeout)) return false;
        send({{S("phase"), S("upload_unknown")}});
        return true;
    };
    auto uploadTorrent = [self, send, rq, isKinozal, label, authorizeUpload, uploadOutcomeUnknown](const QByteArray &bytes, const QString &fallbackError = {}) {
        if (!self) return;
        if (bytes.isEmpty()) {
            send({{S("error"), fallbackError.isEmpty() ? S("ПК не смог скачать .torrent с %1.").arg(label) : fallbackError}});
            return;
        }
        static const QRegularExpression bad(S("[^a-zA-Z0-9а-яА-ЯёЁ ._-]"));
        QString name = ReleaseParser::cleanReleaseTitle(rq.title).trimmed();
        if (name.isEmpty()) name = (isKinozal ? S("kinozal-") : S("rutracker-")) + rq.topicId;
        name = name.replace(bad, S("_")).left(80) + S(".torrent");
        authorizeUpload([self, send, bytes, name, uploadOutcomeUnknown] {
            self->m_api.postTorrent(bytes, name, [send, uploadOutcomeUnknown](const ApiResult &r) {
                if (uploadOutcomeUnknown(r)) return;
                if (!r.ok()) { send({{S("error"), ApiClient::describe(r.error)}}); return; }
                send({{S("id"), double(r.json.value(S("id")).toInteger())}, {S("ready"), r.json.value(S("ready")).toBool()}});
            });
        });
    };
    if (isKinozal) {
        auto tryTorrent = [self, topicId = rq.topicId, uploadTorrent](const QString &fallbackError) {
            if (!self) return;
            kinozal::downloadTorrent(topicId, self, [self, uploadTorrent, fallbackError](const QByteArray &bytes) {
                if (!self) return;
                uploadTorrent(bytes, fallbackError);
            });
        };
        kinozal::resolveMagnet(rq.topicId, rq.title, this, [self, send, tryTorrent, authorizeUpload, uploadOutcomeUnknown](const QString &resolvedMagnet) {
            if (!self) return;
            if (resolvedMagnet.isEmpty()) { tryTorrent({}); return; }
            authorizeUpload([self, send, tryTorrent, resolvedMagnet, uploadOutcomeUnknown] {
                self->m_api.post(S("/api/magnets"), {{S("magnet"), resolvedMagnet}},
                    [self, send, tryTorrent, uploadOutcomeUnknown](const ApiResult &r) {
                        if (!self) return;
                        if (uploadOutcomeUnknown(r)) return;
                        if (r.ok()) {
                            send({{S("id"), double(r.json.value(S("id")).toInteger())}, {S("ready"), r.json.value(S("ready")).toBool()}});
                            return;
                        }
                        tryTorrent(ApiClient::describe(r.error));
                    });
            });
        });
        return;
    }
    rutracker::downloadTorrent(rq.topicId, this, [self, uploadTorrent](const QByteArray &bytes) {
        if (!self) return;
        uploadTorrent(bytes);
    });
}

void Party::onVoice(const VoiceUpdate &u) {
    m_voice.apply(u, m_myUserId, QDateTime::currentMSecsSinceEpoch());
    noteDuck();
    scheduleVoice();
}

// Кто-то говорит, но порог (min_ms) ещё не набран: проверить, когда наберётся
void Party::scheduleVoice() {
    const qint64 due = m_voice.nextDueMs(QDateTime::currentMSecsSinceEpoch());
    if (due < 0) { m_voiceTimer.stop(); return; }
    if (!m_voiceTimerWired) {
        m_voiceTimerWired = true;
        m_voiceTimer.setSingleShot(true);
        connect(&m_voiceTimer, &QTimer::timeout, this, [this] {
            m_voice.tick(QDateTime::currentMSecsSinceEpoch());
            noteDuck();
            scheduleVoice();
        });
    }
    m_voiceTimer.start(int(std::min<qint64>(due, 60000)) + 1);
}

void Party::resetVoice() {
    m_voice.clearSpeakers();
    m_voiceTimer.stop();
    noteDuck();
}

void Party::noteDuck() {
    const double f = duckFactor();
    if (qFuzzyCompare(f + 1.0, m_lastDuck + 1.0)) return;
    m_lastDuck = f;
    // Кто говорит, в журнал не пишем: только что громкость сменилась
    log(S("voice duck: %1").arg(f < 1.0 ? S("x%1").arg(f, 0, 'f', 2) : S("off")));
    emit duckChanged();
}

void Party::onEvent(const PartyEvent &e) {
    if (e.kind == PartyEvent::Kind::Init && e.myUserId) m_myUserId = e.myUserId;
    if (e.kind == PartyEvent::Kind::RefreshLibrary) {
        emit refreshLibraryRequested();
        return;
    }
    setRoom(m_room.reduce(e));
    if (e.kind == PartyEvent::Kind::Init) sendPlayerStatus();
}

} // namespace suslik::app
