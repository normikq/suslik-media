// Перенос PartyTest.kt, PartyProtocolTest.kt и PartySyncEngineTest.kt (android/core/src/test).
#include "suslik/core/Party.h"

#include "TestUtil.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QTest>

using namespace suslik::core;

namespace {

const QByteArray ROOM =
    "{\"id\":\"ab12cd\",\"host_id\":\"u1\",\"host_key\":\"k1\",\"host_name\":\"Аня\",\"controls\":\"all\","
    "\"file\":{\"key\":\"42|Season 1/e01.mkv\",\"name\":\"Серия 1\",\"ad_id\":42},"
    "\"state\":{\"playing\":true,\"pos\":12.5,\"rate\":1,\"anchor_server_ms\":1000,\"seq\":7,\"waiting\":false,\"server_time\":1500},"
    "\"members\":[{\"key\":\"k1\",\"id\":\"u1\",\"name\":\"Аня\",\"buffering\":false,\"avatar\":\"https://cdn.discordapp.com/a.png\"},"
    "{\"key\":\"k2\",\"id\":\"u2\",\"name\":\"\",\"buffering\":true,\"avatar\":\"http://evil/a.png\"}]}";

QJsonObject room() { return testutil::json(ROOM); }
QString text(const QJsonObject &o) { return QString::fromUtf8(QJsonDocument(o).toJson(QJsonDocument::Compact)); }
QJsonObject withState(QJsonObject r, const QJsonObject &changes) {
    QJsonObject s = r.value(S("state")).toObject();
    for (auto it = changes.begin(); it != changes.end(); ++it) s.insert(it.key(), it.value());
    r.insert(S("state"), s);
    return r;
}

PartyState st(bool playing, double pos, double rate, qint64 anchor, qint64 seq, bool waiting = false) {
    return PartyState{playing, pos, rate, anchor, seq, waiting};
}

struct FakePlayer : SyncPlayer {
    qint64 t = 0, e = 0, stamp = 0, minRoom = 0;
    bool isBusy = false, isPaused = true, isRunning = true;
    float rate = 1.f;
    QList<qint64> seeks;
    QList<float> rates;
    qint64 timeMs() const override { return t; }
    bool busy() const override { return isBusy; }
    qint64 engineMs() const override { return e; }
    qint64 seekStamp() const override { return stamp; }
    bool paused() const override { return isPaused; }
    bool running() const override { return isRunning; }
    float userRate() const override { return rate; }
    void applyPaused(bool p) override { isPaused = p; }
    void seekTo(qint64 ms) override { seeks << ms; t = ms; e = ms; ++stamp; }
    void setRate(float r) override { rates << r; }
    qint64 minRoomMs() const override { return minRoom; }
    void userSeek(qint64 ms) { t = ms; e = ms; ++stamp; }
    void play(qint64 ms) { if (!isPaused && isRunning) { t += ms; e += ms; } }
};

struct FakeLink : PartyLink {
    explicit FakeLink(bool h) : host(h) {}
    bool host;
    PartyState s;
    qint64 target = 0;
    bool others = false;
    std::optional<QString> startedKey;
    QStringList sent;
    QList<bool> buffering;
    PartyState state() const override { return s; }
    bool canControl() const override { return host; }
    bool canSeek() const override { return host; }
    qint64 targetMs() const override { return target; }
    bool othersBuffering() const override { return others; }
    bool takeStartedByMe(const QString &key) override {
        const bool r = startedKey && *startedKey == key;
        if (r) startedKey.reset();
        return r;
    }
    void play(qint64 p) override { sent << S("play %1").arg(p); }
    void pause(qint64 p) override { sent << S("pause %1").arg(p); }
    void seek(qint64 p) override { sent << S("seek %1").arg(p); }
    void reportBuffering(bool l) override { if (buffering.isEmpty() || buffering.last() != l) buffering << l; }
};

const QString KEY = S("42|a.mkv");

} // namespace

class PartyTest : public QObject {
    Q_OBJECT
private slots:
    void roomSelectionTracksActivityEvents() {
        const auto init = PartyProtocol::parseEvent(S(R"({
            "event":"init","room":{"poll":{"ends_at":5000},"spin":null}
        })"));
        QVERIFY(init);
        auto selection = PartyRoom().reduce(*init);
        QVERIFY(selection.pollActive);
        QVERIFY(!selection.spinActive);

        const auto clear = PartyProtocol::parseEvent(S(R"({
            "event":"activity_changed","data":{"poll":null,"spin":null}
        })"));
        QVERIFY(clear);
        selection = selection.reduce(*clear);
        QVERIFY(!selection.pollActive);

        const auto poll = PartyProtocol::parseEvent(S(R"({
            "event":"activity_changed","data":{"candidates":[{"key":"57|Film.mkv"}],"poll":{"ends_at":6000}}
        })"));
        QVERIFY(poll);
        selection = selection.reduce(*poll);
        QVERIFY(selection.pollActive);
        const auto result = PartyProtocol::parseEvent(S(R"({"event":"poll_result","data":{"key":null}})"));
        QVERIFY(result);
        selection = selection.reduce(*result);
        QVERIFY(!selection.pollActive);
        QCOMPARE(selection.watchActivity.candidates.size(), 1);

        const auto spin = PartyProtocol::parseEvent(S(R"({
            "event":"activity_changed","data":{"spin":{"key":"57|Film.mkv","ends_at":8000}}
        })"));
        QVERIFY(spin);
        selection = selection.reduce(*spin);
        QVERIFY(selection.spinActive);
        const auto cancelled = PartyProtocol::parseEvent(S(R"({"event":"spin_cancelled","data":{}})"));
        QVERIFY(cancelled);
        QVERIFY(!selection.reduce(*cancelled).spinActive);
        const auto spinResult = PartyProtocol::parseEvent(S(R"({"event":"poll_result","data":{"roulette":true}})"));
        QVERIFY(spinResult);
        QVERIFY(!selection.reduce(*spinResult).spinActive);
        QCOMPARE(selection.watchActivity.candidates.size(), 1);
    }

    void roomWatchActivityDoesNotChangePlaybackState() {
        auto snapshot = room();
        const auto activity = testutil::json(R"json({
            "current":{"key":"42|Season 1/e01.mkv","name":"Episode",
                       "viewers":[{"name":"Alice","watched":true,"score":9}]},
            "candidates":[{"key":"57|Film.mkv","name":"Film","viewers":[{"name":"Alice","score":7}]}]
        })json");
        snapshot.insert(S("watch_activity"), activity);
        snapshot.insert(S("candidates"), testutil::json(R"({"items":[{"key":"57|Film.mkv","by_name":"Alice","by":"u_alice"}]})").value(S("items")));
        const auto entered = PartyRoom{}.merge(PartyProtocol::parseRoom(snapshot));
        QCOMPARE(entered.watchActivity.current.viewers.first().score, 9);
        QCOMPARE(entered.watchActivity.candidates.first().viewers.first().score, 7);
        QCOMPARE(entered.watchActivity.candidates.first().addedBy, S("Alice"));
        QCOMPARE(entered.watchActivity.candidates.first().authorId, S("u_alice"));
        const auto queue = PartyProtocol::parseEvent(S(R"json({
            "event":"activity_changed","data":{"candidates":[{"key":"58|Next.mkv","name":"Next","by_name":"Bob","by":"shared","by_key":"bob-device"}]}
        })json"));
        QVERIFY(queue);
        const auto updated = entered.reduce(*queue);
        QCOMPARE(updated.watchActivity.current.viewers.first().score, 9);
        const auto ratings = PartyProtocol::parseEvent(S(R"json({
            "event":"watch_activity","data":{"candidates":[{"key":"58|Next.mkv","name":"Next","viewers":[]}]}
        })json"));
        QVERIFY(ratings);
        const auto candidate = updated.reduce(*ratings).watchActivity.candidates.first();
        QCOMPARE(candidate.addedBy, S("Bob"));
        QCOMPARE(candidate.authorId, S("shared"));
        QCOMPARE(candidate.authorKey, S("bob-device"));
        const auto update = PartyProtocol::parseEvent(S(R"json({
            "event":"watch_activity",
            "data":{"current":{"key":"42|Season 1/e01.mkv","viewers":[]},"candidates":[]}
        })json"));
        QVERIFY(update.has_value());
        const auto next = entered.reduce(*update);
        QVERIFY(next.watchActivity.current.viewers.isEmpty());
        QVERIFY(next.watchActivity.candidates.isEmpty());
        QCOMPARE(next.file->key, entered.file->key);
        QCOMPARE(next.state.seq, entered.state.seq);
        QCOMPARE(next.members.size(), entered.members.size());
    }

    // ---- PartyTest.kt ----
    void clockOffset() {
        PartyClock c;
        c.addSample(1000, 1040, 5000);
        QCOMPARE(c.offsetMs(), 3980);
        QCOMPARE(c.bestRttMs(), 40);
        QCOMPARE(c.serverNow(10000), 13980);
        c.addSample(2000, 2080, 6000);
        QCOMPARE(c.bestRttMs(), 40);
        QCOMPARE(c.offsetMs(), 3980);
        c.addSample(3000, 3020, 7000);
        QCOMPARE(c.bestRttMs(), 20);
        QCOMPARE(c.offsetMs(), 3990);
    }

    void clockForgetsOldSamples() {
        PartyClock c;
        c.addSample(1000, 1020, 5000);
        c.addSample(300000, 300100, 304550);
        QCOMPARE(c.offsetMs(), 3990);
        const qint64 late = 1020 + PartyClock::WINDOW_MS + 1;
        c.addSample(late - 60, late, late + 4470);
        QCOMPARE(c.bestRttMs(), 60);
        QCOMPARE(c.offsetMs(), 4500);
    }

    void driftDecisions() {
        QCOMPARE(DriftController::evaluate(10.1f, 10.0f).kind, DriftAction::Kind::None);
        QCOMPARE(DriftController::evaluate(9.8f, 10.0f).kind, DriftAction::Kind::None);
        const auto slow = DriftController::evaluate(10.5f, 10.0f);
        QCOMPARE(slow.kind, DriftAction::Kind::SlowDown);
        QCOMPARE(slow.rate, 0.95f);
        const auto fast = DriftController::evaluate(9.2f, 10.0f);
        QCOMPARE(fast.kind, DriftAction::Kind::SpeedUp);
        QCOMPARE(fast.rate, 1.05f);
        const auto ahead = DriftController::evaluate(25.0f, 10.0f);
        QCOMPARE(ahead.kind, DriftAction::Kind::HardSeek);
        QCOMPARE(ahead.targetSec, 10.0f);
        QCOMPARE(DriftController::evaluate(5.0f, 10.0f).kind, DriftAction::Kind::HardSeek);
    }

    // ---- PartyProtocolTest.kt ----
    void parsesRoom() {
        const auto r = PartyProtocol::parseRoom(room());
        QCOMPARE(r.id.value_or(QString()), S("ab12cd"));
        QCOMPARE(r.hostId.value_or(QString()), S("u1"));
        QCOMPARE(r.hostKey.value_or(QString()), S("k1"));
        QVERIFY(!r.hostOnly);
        QVERIFY(r.file);
        QCOMPARE(r.file->key, S("42|Season 1/e01.mkv"));
        QCOMPARE(r.file->title, S("Серия 1"));
        QCOMPARE(r.file->adId(), 42);
        QVERIFY(r.state);
        QCOMPARE(*r.state, st(true, 12.5, 1.0, 1000, 7, false));
        QCOMPARE(r.serverTime, 1500);
        QVERIFY(r.members);
        const auto &m = *r.members;
        QCOMPARE(m[0].avatar.value_or(QString()), S("https://cdn.discordapp.com/a.png"));
        QCOMPARE(m[1].name, S("Гость"));
        QVERIFY(!m[1].avatar);
        QVERIFY(m[1].buffering);
    }

    void mergeKeepsNewerStateAndMembers() {
        const auto first = PartyRoom().merge(PartyProtocol::parseRoom(room()));
        QJsonObject stale = withState(room(), {{S("seq"), 5}, {S("playing"), false}});
        stale.remove(S("members"));
        const auto r = first.merge(PartyProtocol::parseRoom(stale));
        QCOMPARE(r.state.seq, 7);
        QVERIFY(r.state.playing);
        QCOMPARE(r.members.size(), 2);
        QJsonObject noFile = room();
        noFile.remove(S("file"));
        QVERIFY(!first.merge(PartyProtocol::parseRoom(noFile)).file);
    }

    void targetMsFollowsAnchor() {
        const auto s = st(true, 10.0, 1.0, 5000, 1);
        QCOMPARE(s.targetMs(8000), 13000);
        QCOMPARE(s.targetMs(4000), 10000);
        auto w = s; w.waiting = true;
        QCOMPARE(w.targetMs(8000), 10000);
        auto p = s; p.playing = false;
        QCOMPARE(p.targetMs(8000), 10000);
        auto f = s; f.rate = 1.5;
        QCOMPARE(f.targetMs(8000), 14500);
    }

    void hostRules() {
        const PartyMember a{S("ka"), S("shared"), S("A")};
        const PartyMember b{S("kb"), S("shared"), S("B")};
        PartyRoom shared; shared.hostId = S("shared"); shared.hostKey = S("ka");
        QVERIFY(shared.isHost(S("shared"), S("ka")));
        QVERIFY(!shared.isHost(S("shared"), S("kb")));
        QVERIFY(shared.isCreator(a));
        QVERIFY(!shared.isCreator(b));
        QVERIFY(shared.isHost(a));
        QVERIFY(!shared.isHost(b));
        PartyRoom discord; discord.hostId = S("u1"); discord.hostKey = S("ka");
        QVERIFY(discord.isHost(S("u1"), S("kb")));
        QVERIFY(!discord.isHost(S("u2"), S("ka")));
        QVERIFY(!discord.isHost(std::nullopt, S("ka")));
        PartyRoom r;
        auto ab = a; ab.buffering = true;
        r.members = {ab, b};
        QVERIFY(r.othersBuffering(S("kb")));
        QVERIFY(!r.othersBuffering(S("ka")));
    }

    void parsesEventsAndReduces() {
        const auto init = PartyProtocol::parseEventLine(S("data: {\"event\":\"init\",\"member\":{\"id\":\"u2\"},\"room\":%1}").arg(text(room())));
        QVERIFY(init);
        QCOMPARE(init->kind, PartyEvent::Kind::Init);
        QCOMPARE(init->myUserId.value_or(QString()), S("u2"));
        auto r = PartyRoom().reduce(*init);
        QCOMPARE(r.members.size(), 2);

        r = r.reduce(*PartyProtocol::parseEvent(S(R"({"event":"member_joined","data":{"member":{"key":"k2","id":"u2","name":"Боря"}}})")));
        QCOMPARE(r.members.size(), 2);
        QCOMPARE(r.members.last().name, S("Боря"));

        r = r.reduce(*PartyProtocol::parseEvent(S(R"({"event":"member_left","data":{"key":"k1"}})")));
        QCOMPARE(r.members.size(), 1);
        QCOMPARE(r.members[0].key, S("k2"));

        const auto changed = withState(room(), {{S("seq"), 8}, {S("playing"), false}});
        r = r.reduce(*PartyProtocol::parseEvent(S("{\"event\":\"state_changed\",\"data\":%1}").arg(text(changed))));
        QVERIFY(!r.state.playing);
        QCOMPARE(r.state.seq, 8);

        const auto ref = PartyProtocol::parseEventLine(S(R"(data: {"event":"refresh_library","data":{"file":{"key":"42|s1.mkv","name":"Test"}}})"));
        QVERIFY(ref);
        QCOMPARE(ref->kind, PartyEvent::Kind::RefreshLibrary);
        QVERIFY(ref->file);
        QCOMPARE(ref->file->key, S("42|s1.mkv"));
        QCOMPARE(ref->file->title, S("Test"));

        const auto refEmpty = PartyProtocol::parseEventLine(S(R"(data: {"event":"refresh_library"})"));
        QVERIFY(refEmpty);
        QCOMPARE(refEmpty->kind, PartyEvent::Kind::RefreshLibrary);
        QVERIFY(!refEmpty->file);

        QVERIFY(!PartyProtocol::parseEventLine(S(": ping")));
        QVERIFY(!PartyProtocol::parseEvent(S(R"({"event":"something_new"})")));
        QVERIFY(!PartyProtocol::parseEvent(S("not json")));
    }

    void commandsAndKeys() {
        QCOMPARE(PartyProtocol::normalizeCode(S("  AB-12 cd ")), S("ab12cd"));
        // Ссылка из Discord Activity
        QCOMPARE(PartyProtocol::roomFromLink(S("suslik://room/842190")), S("842190"));
        QCOMPARE(PartyProtocol::roomFromLink(S(" SUSLIK://room/842-190/ ")), S("842190"));
        QCOMPARE(PartyProtocol::roomFromLink(S("suslik://room/a1b2c3d4e5f6?x=1")), S("a1b2c3d4e5f6"));
        QCOMPARE(PartyProtocol::roomFromLink(S("https://example.com/room/842190")), QString());
        QCOMPARE(PartyProtocol::roomFromLink(S("suslik://room/")), QString());
        QCOMPARE(PartyProtocol::clientKey(S("pc_test")), S("9703bd8de4eb8d02"));
        QVERIFY(PartyProtocol::newClientId(S("an")).startsWith(S("an_")));
        QCOMPARE(PartyProtocol::newClientId(S("pc")).length(), 15);
        const auto play = PartyProtocol::withClient(PartyProtocol::play(12340), S("pc_1"));
        QCOMPARE(play.value(S("type")).toString(), S("play"));
        QVERIFY(qAbs(play.value(S("pos")).toDouble() - 12.34) < 1e-9);
        QCOMPARE(play.value(S("client_id")).toString(), S("pc_1"));
        const auto vchange = PartyProtocol::variantChange(S("104921|Dune.1080p.mkv"));
        QCOMPARE(vchange.value(S("type")).toString(), S("variant_change"));
        QCOMPARE(vchange.value(S("variant_key")).toString(), S("104921|Dune.1080p.mkv"));
        QVERIFY(!vchange.contains(S("duration_ms")));
        PartyVariant rip;
        rip.key = S("12|Rip.mkv");
        rip.label = S("1080p · Rip");
        const auto vfull = PartyProtocol::variantChange(rip.key, 6021312, &rip);
        QCOMPARE(qint64(vfull.value(S("duration_ms")).toDouble()), qint64(6021312));
        QCOMPARE(vfull.value(S("variant")).toObject().value(S("label")).toString(), S("1080p · Rip"));
        // Сдвиг по разнице длин: те же числа, что в PartyProtocolTest.kt и website/test/variant-url.test.js
        QCOMPARE(timelineShiftMs(6021312, 6006805), qint64(14507));
        QCOMPARE(timelineShiftMs(6006805, 6021312), qint64(-14507));
        QCOMPARE(timelineShiftMs(6000500, 6000000), qint64(0));
        QCOMPARE(timelineShiftMs(9000000, 6000000), qint64(0));
        QCOMPARE(timelineShiftMs(6000000, 0), qint64(0));
        const auto withLen = PartyProtocol::parseMember(QJsonDocument::fromJson(R"({"key":"k","id":"u","name":"A","duration_ms":6006805})").object());
        QCOMPARE(withLen.durationMs.value_or(0), qint64(6006805));
        QVERIFY(!PartyProtocol::parseMember(QJsonDocument::fromJson(R"({"key":"k","id":"u","name":"A"})").object()).durationMs);
        // Сохранённая подстройка пары важнее разницы длин, в обе стороны
        const auto room = PartyProtocol::parseRoom(QJsonDocument::fromJson(R"({"variant_offsets":[{"from":"1|A.mkv","to":"2|B.mkv","offset_ms":18200}]})").object());
        QVERIFY(room.variantOffsets);
        const QList<VariantOffset> saved = *room.variantOffsets;
        QCOMPARE(roomShiftMs(saved, S("1|A.mkv"), 6006805, S("2|B.mkv"), 6021312), qint64(18200));
        QCOMPARE(roomShiftMs(saved, S("2|B.mkv"), 6021312, S("1|A.mkv"), 6006805), qint64(-18200));
        QCOMPARE(roomShiftMs(saved, S("1|A.mkv"), 6006805, S("3|C.mkv"), 6021312), qint64(14507));
        QCOMPARE(roomShiftMs(saved, S("1|A.mkv"), 6006805, S("1|A.mkv"), 6006805), qint64(0));
        const auto vo = PartyProtocol::variantOffset(S("1|A.mkv"), S("2|B.mkv"), 18200);
        QCOMPARE(vo.value(S("type")).toString(), S("variant_offset"));
        QCOMPARE(qint64(vo.value(S("offset_ms")).toDouble()), qint64(18200));
        const auto file = PartyProtocol::changeFile(PartyFileRef{S("42|a.mkv"), S("A")}).value(S("file")).toObject();
        QCOMPARE(qint64(file.value(S("ad_id")).toDouble()), 42);
        QCOMPARE(PartyProtocol::eventsPath(S("x"), S("pc_1")), S("/api/rooms/x/events?client_id=pc_1"));
        // Запрос Discord Activity к ПК: поиск на RuTracker / Kinozal и добавление найденного
        const auto rq = PartyProtocol::remoteRequestOf(S(R"(data: {"event":"rutracker_request","data":{"request_id":"rq_1","kind":"search","query":" Dune ","by":"Алиса"}})"));
        QVERIFY(rq);
        QCOMPARE(rq->tracker, S("rutracker"));
        QCOMPARE(rq->query, S("Dune"));
        QCOMPARE(rq->by, S("Алиса"));
        const auto add = PartyProtocol::remoteRequestOf(S(R"(data: {"event":"rutracker_request","data":{"request_id":"rq_2","kind":"add","topic_id":"6123456","target":"9703bd8de4eb8d02"}})"));
        QVERIFY(add);
        QCOMPARE(add->tracker, S("rutracker"));
        QCOMPARE(add->topicId, S("6123456"));
        const auto kzRq = PartyProtocol::remoteRequestOf(S(R"(data: {"event":"kinozal_request","data":{"request_id":"rq_kz1","kind":"search","query":" Matrix ","by":"Боб"}})"));
        QVERIFY(kzRq);
        QCOMPARE(kzRq->tracker, S("kinozal"));
        QCOMPARE(kzRq->query, S("Matrix"));
        QCOMPARE(kzRq->by, S("Боб"));
        const auto kzAdd = PartyProtocol::remoteRequestOf(S(R"(data: {"event":"kinozal_request","data":{"request_id":"rq_kz2","kind":"add","topic_id":"2051234","target":"9703bd8de4eb8d02","title":"Матрица","confirm_upload":true}})"));
        QVERIFY(kzAdd && kzAdd->confirmUpload);
        QVERIFY(!add->confirmUpload);
        QVERIFY(kzAdd);
        QCOMPARE(kzAdd->tracker, S("kinozal"));
        QCOMPARE(kzAdd->topicId, S("2051234"));
        QCOMPARE(kzAdd->title, S("Матрица"));
        QVERIFY(!PartyProtocol::remoteRequestOf(S(R"(data: {"event":"kinozal_request","data":{"request_id":"rq_kz3","kind":"add","topic_id":"1"}})")));
        QVERIFY(!PartyProtocol::remoteRequestOf(S(R"(data: {"event":"rutracker_request","data":{"request_id":"rq_3","kind":"add","topic_id":"1"}})")));
        QVERIFY(!PartyProtocol::remoteRequestOf(S(R"(data: {"event":"rutracker_request","data":{"kind":"search","query":"x"}})")));
        QVERIFY(!PartyProtocol::remoteRequestOf(S(R"(data: {"event":"state_changed","data":{}})")));
        QVERIFY(!PartyProtocol::parseEventLine(S(R"(data: {"event":"rutracker_request","data":{"request_id":"rq_1","kind":"search","query":"x"}})")));
        QVERIFY(!PartyProtocol::parseEventLine(S(R"(data: {"event":"kinozal_request","data":{"request_id":"rq_kz1","kind":"search","query":"x"}})")));
        QCOMPARE(PartyProtocol::remoteReplyPath(S("842190")), S("/api/rooms/842190/rutracker/reply"));
    }

    // Приглушение, когда говорят в Discord: те же случаи, что в PartyProtocolTest.kt (voiceDuck*)
    void voiceDuckParsing() {
        const auto init = PartyProtocol::voiceOf(S(R"(data: {"event":"init","room":{"id":"842190","voice":{"active":true,"speakers":["u_2"]}},"member":{"id":"u_1"},"my_voice_duck":{"enabled":true,"level":30}})"));
        QVERIFY(init);
        QCOMPARE(init->speakers.value_or(QStringList{}), QStringList{S("u_2")});
        QCOMPARE(init->duck.value_or(VoiceDuck{}), (VoiceDuck{true, 30, 400}));
        QVERIFY(!init->forUser);
        // обычная комната приложений: без voice, но со своей настройкой
        const auto plain = PartyProtocol::voiceOf(S(R"(data: {"event":"init","room":{"id":"ab"},"my_voice_duck":{"enabled":false,"level":10}})"));
        QVERIFY(plain && !plain->speakers && plain->duck);
        const auto vc = PartyProtocol::voiceOf(S(R"(data: {"event":"voice_changed","data":{"active":false,"speakers":[]},"time":1})"));
        QVERIFY(vc && vc->speakers && vc->speakers->isEmpty());
        const auto sc = PartyProtocol::voiceOf(S(R"(data: {"event":"settings_changed","data":{"for_user":"u_1","voice_duck":{"enabled":true,"level":47}}})"));
        QVERIFY(sc);
        QCOMPARE(sc->forUser.value_or(QString()), S("u_1"));
        QCOMPARE(sc->duck->level, 50); // к шагу 10
        QVERIFY(!PartyProtocol::voiceOf(S(R"(data: {"event":"settings_changed","data":{"voice_duck":{"enabled":true,"level":10}}})")));
        QVERIFY(!PartyProtocol::voiceOf(S(R"(data: {"event":"member_left","data":{"key":"k"}})")));
        QVERIFY(!PartyProtocol::voiceOf(S(R"(data: {"event":"state_changed","data":{"id":"ab"}})")));
        QVERIFY(!PartyProtocol::voiceOf(S(": ping")));
        // события приглушения не ломают поток комнаты: parseEventLine их не знает
        QVERIFY(!PartyProtocol::parseEventLine(S(R"(data: {"event":"voice_changed","data":{"active":true,"speakers":["u_2"]}})")));
    }

    void voiceDuckFactor() {
        const std::optional<QString> me = S("u_1");
        const QStringList two{S("u_2")};
        auto talk = [](const QStringList &speakers, const QStringList &talking) {
            return VoiceUpdate{.speakers = speakers, .talking = talking};
        };
        VoiceState v;
        v.duck.minMs = 0;
        QCOMPARE(v.factor(me), 1.0);
        v.apply(talk(two, two), me, 1000);
        QCOMPARE(v.factor(me), 0.9); // по умолчанию 10 %, порог 0 — сразу
        // говорю я — свой фильм не глушится, даже если говорит и другой
        v.apply(talk({S("u_2"), S("u_1")}, {S("u_2"), S("u_1")}), me, 1100);
        QCOMPARE(v.factor(me), 1.0);
        v.apply(talk(two, two), me, 1200);
        // чужая настройка не применяется
        v.apply(VoiceUpdate{.duck = VoiceDuck{true, 100, 0}, .forUser = S("u_9")}, me, 1300);
        QCOMPARE(v.factor(me), 0.9);
        v.apply(VoiceUpdate{.duck = VoiceDuck{true, 100, 0}, .forUser = S("u_1")}, me, 1300);
        QCOMPARE(v.factor(me), 0.0);
        v.apply(VoiceUpdate{.duck = VoiceDuck{false, 100, 0}}, me, 1300);
        QCOMPARE(v.factor(me), 1.0);
        v.apply(VoiceUpdate{.duck = VoiceDuck{true, 40, 0}}, me, 1300);
        QVERIFY(qAbs(v.factor(me) - 0.6) < 1e-9);
        v.apply(talk({}, {}), me, 1400);
        QCOMPARE(v.factor(me), 1.0);
        // без своего id (общий пароль) глушит любой говорящий
        v.apply(talk({S("u_1")}, {S("u_1")}), me, 1500);
        QVERIFY(qAbs(v.factor(std::nullopt) - 0.6) < 1e-9);
    }

    // Порог min_ms: короткий шорох не глушит, хоть сервер и держит его в speakers ещё 1,5 с
    void voiceDuckThreshold() {
        const std::optional<QString> me = S("u_1");
        const QStringList two{S("u_2")};
        auto talk = [](const QStringList &speakers, const QStringList &talking) {
            return VoiceUpdate{.speakers = speakers, .talking = talking};
        };
        VoiceState v; // порог по умолчанию 400 мс
        QCOMPARE(v.duck.minMs, 400);
        v.apply(talk(two, two), me, 10000);
        QCOMPARE(v.factor(me), 1.0);
        QCOMPARE(v.nextDueMs(10100), 300);
        // шорох 150 мс: замолчал, но ещё в speakers — не глушит, ждать некого
        v.apply(talk(two, {}), me, 10150);
        QVERIFY(!v.tick(10600));
        QCOMPARE(v.factor(me), 1.0);
        QCOMPARE(v.nextDueMs(10600), -1);
        // фраза дольше порога — глушит, и в задержке после фразы тоже
        v.apply(talk(two, two), me, 11000);
        QVERIFY(!v.tick(11399));
        QVERIFY(v.tick(11400));
        QCOMPARE(v.factor(me), 0.9);
        v.apply(talk(two, {}), me, 12000);
        QCOMPARE(v.factor(me), 0.9);
        v.apply(talk({}, {}), me, 13500);
        QCOMPARE(v.factor(me), 1.0);
        // старый сервер без talking: говорит каждый из speakers
        v.apply(VoiceUpdate{.speakers = two}, me, 20000);
        v.tick(20400);
        QCOMPARE(v.factor(me), 0.9);
        v.clearSpeakers();
        QCOMPARE(v.factor(me), 1.0);
        // разбор: talking и min_ms
        const auto vc = PartyProtocol::voiceOf(S(R"(data: {"event":"voice_changed","data":{"active":true,"speakers":["u_2"],"talking":[]}})"));
        QVERIFY(vc && vc->talking && vc->talking->isEmpty());
        QVERIFY(!PartyProtocol::voiceOf(S(R"(data: {"event":"voice_changed","data":{"speakers":["u_2"]}})"))->talking);
        QCOMPARE(PartyProtocol::parseVoiceDuck(testutil::json(R"({"enabled":true,"level":10,"min_ms":640})")).minMs, 600);
        QCOMPARE(PartyProtocol::parseVoiceDuck(testutil::json(R"({"enabled":true,"level":10})")).minMs, 400);
    }

    void pendingFileIsNotOverwrittenByStaleAnswers() {
        const auto r0 = PartyRoom().merge(PartyProtocol::parseRoom(room()));
        const PartyFileRef next{S("42|Season 1/e02.mkv"), S("Серия 2")};
        auto r = r0.putFile(next);
        QJsonObject stale = withState(room(), {{S("seq"), 9}, {S("pos"), 679.0}});
        QJsonArray members = stale.value(S("members")).toArray();
        members.append(testutil::json(R"({"key":"k3","id":"u3","name":"Вика"})"));
        stale.insert(S("members"), members);
        r = r.merge(PartyProtocol::parseRoom(stale));
        QCOMPARE(r.file.value_or(PartyFileRef{}), next);
        QCOMPARE(r.state.seq, 7);
        QCOMPARE(r.members.size(), 3);
        QJsonObject confirmed = withState(room(), {{S("seq"), 10}, {S("pos"), 0.0}, {S("playing"), false}});
        confirmed.insert(S("file"), QJsonObject{{S("key"), next.key}, {S("name"), next.title}});
        r = r.merge(PartyProtocol::parseRoom(confirmed));
        QVERIFY(!r.pendingFileKey);
        QCOMPARE(r.state.seq, 10);
        QCOMPARE(r.file.value_or(PartyFileRef{}), next);
        QVERIFY(!r0.putFile(next).fileRejected().pendingFileKey);
    }

    void closedFileStaysClosed() {
        const auto r0 = PartyRoom().merge(PartyProtocol::parseRoom(room()));
        auto r = r0.clearFile();
        QVERIFY(!r.file);
        r = r.merge(PartyProtocol::parseRoom(room()));
        QVERIFY(!r.file);
        QJsonObject confirmed = withState(room(), {{S("seq"), 10}, {S("playing"), false}});
        confirmed.insert(S("file"), QJsonValue::Null);
        r = r.merge(PartyProtocol::parseRoom(confirmed));
        QVERIFY(!r.pendingFileKey);
        QVERIFY(!r.file);
        QCOMPARE(r.state.seq, 10);
        const auto body = PartyProtocol::closeFile();
        QCOMPARE(body.value(S("type")).toString(), S("change_file"));
        QVERIFY(body.value(S("file")).isNull());

        // Подтверждение с file: null сбрасывает текущий фильм и сохраняет очередь предложений
        QJsonObject withQueue = withState(room(), {{S("seq"), 11}, {S("playing"), false}, {S("waiting"), false}});
        withQueue.insert(S("file"), QJsonValue::Null);
        withQueue.insert(S("watch_activity"), QJsonObject{
            {S("current"), QJsonValue::Null},
            {S("candidates"), QJsonArray{QJsonObject{{S("key"), S("99|Queued.mkv")}, {S("name"), S("В очереди")}}}}
        });
        const auto afterClear = r.merge(PartyProtocol::parseRoom(withQueue));
        QVERIFY(!afterClear.file);
        QVERIFY(!afterClear.state.playing);
        QVERIFY(!afterClear.state.waiting);
        QCOMPARE(afterClear.watchActivity.candidates.size(), 1);
        QCOMPARE(afterClear.watchActivity.candidates.first().key, S("99|Queued.mkv"));
    }

    // ---- PartySyncEngineTest.kt ----
    void guestJoinsPlayingRoom() {
        FakePlayer p; FakeLink l(false);
        l.s = st(true, 60.0, 1.0, 0, 3); l.target = 60000;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(!p.isPaused);
        QCOMPARE(p.seeks, QList<qint64>{60000});
        QVERIFY(l.sent.isEmpty());
        e.tick(p, KEY, 1400);
        QCOMPARE(l.buffering, (QList<bool>{false, true}));
    }

    void guestPauseStaysLocal() {
        FakePlayer p; FakeLink l(false);
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000;
        PartySyncEngine e(l);
        qint64 now = 1000;
        e.tick(p, KEY, now);
        QVERIFY(!p.isPaused);
        for (int i = 0; i < 3; ++i) { now += 400; p.play(400); l.target += 400; e.tick(p, KEY, now); }
        p.isPaused = true;
        for (int i = 0; i < 10; ++i) { now += 400; l.target += 400; e.tick(p, KEY, now); }
        QVERIFY(p.isPaused);
        QVERIFY(l.sent.isEmpty());
        p.isPaused = false;
        now += 400; l.target += 400; e.tick(p, KEY, now);
        QVERIFY(!p.isPaused);
        QCOMPARE(p.seeks.last(), l.target);
    }

    void hostPauseAndSeekGoToRoom() {
        FakePlayer p; FakeLink l(true);
        l.s = st(false, 5.0, 1.0, 0, 1); l.target = 5000;
        p.t = 5000; p.e = 5000;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(p.isPaused);
        e.tick(p, KEY, 3600);
        p.isPaused = false;
        e.tick(p, KEY, 4000);
        QCOMPARE(l.sent, QStringList{S("play 5000")});
        l.s = st(true, 5.0, 1.0, 0, 2);
        p.userSeek(90000);
        e.tick(p, KEY, 4400);
        QCOMPARE(l.sent.last(), S("play 90000"));
    }

    void startedByMeStartsRoomFromHere() {
        FakePlayer p; FakeLink l(true);
        p.isPaused = false; p.t = 1234;
        l.startedKey = KEY;
        PartySyncEngine(l).tick(p, KEY, 1000);
        QCOMPARE(l.sent, QStringList{S("play 1234")});
    }

    void smallDriftChangesRate() {
        FakePlayer p; FakeLink l(false);
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10200;
        p.t = 10000; p.e = 10000;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(p.seeks.isEmpty());
        qint64 now = 1000;
        while (now < 3600) { now += 400; p.play(400); l.target += 400; e.tick(p, KEY, now); }
        QVERIFY(p.rates.isEmpty());
        l.target = p.t + 800;
        now += 400; p.play(400); l.target += 400; e.tick(p, KEY, now);
        QCOMPARE(p.rates, QList<float>{1.05f});
        l.target = p.t + 450;
        now += 400; p.play(400); e.tick(p, KEY, now);
        QCOMPARE(p.rates, (QList<float>{1.05f, 1.f}));
        QVERIFY(p.seeks.isEmpty());
    }

    // своя скорость плеера (1,25×) в фильме комнаты не действует, дрейф выравнивается; вне комнаты — снова своя
    void roomRateOverridesUserRate() {
        FakePlayer p; FakeLink l(true);
        p.rate = 1.25f;
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000; p.isPaused = false;
        PartySyncEngine e(l);
        qint64 now = 1000;
        e.tick(p, KEY, now);
        QCOMPARE(p.rates, QList<float>{1.f});
        while (now < 4000) { now += 400; p.play(400); l.target += 400; e.tick(p, KEY, now); }
        l.target = p.t + 800;
        now += 400; p.play(400); l.target += 400; e.tick(p, KEY, now);
        QCOMPARE(p.rates, (QList<float>{1.f, 1.05f}));
        e.idle(p);
        QCOMPARE(p.rates, (QList<float>{1.f, 1.05f, 1.25f}));
        QVERIFY(l.sent.isEmpty());
    }

    void stallReportsBuffering() {
        FakePlayer p; FakeLink l(false);
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        p.isRunning = false;
        e.tick(p, KEY, 1400);
        QCOMPARE(l.buffering, QList<bool>{false});
        e.tick(p, KEY, 2600);
        QCOMPARE(l.buffering, (QList<bool>{false, true}));
        p.isRunning = true; p.play(400);
        e.tick(p, KEY, 3000);
        QCOMPARE(l.buffering, (QList<bool>{false, true, false}));
    }

    void waitsForOthersAndIdles() {
        FakePlayer p; FakeLink l(false);
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(!p.isPaused);
        l.s.waiting = true; l.others = true;
        e.tick(p, KEY, 1400);
        QVERIFY(p.isPaused);
        e.idle(p);
        QCOMPARE(l.buffering.last(), false);
    }

    void seekDoesNotPauseWhenNoOthersBuffering() {
        FakePlayer p; FakeLink l(true);
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000; p.isPaused = false;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(!p.isPaused);
        p.userSeek(50000);
        e.tick(p, KEY, 4000);
        l.s = st(true, 50.0, 1.0, 0, 3, true);
        l.others = false;
        l.target = 50000;
        p.e = 50200;
        p.isRunning = true;
        e.tick(p, KEY, 4800);
        QVERIFY(!p.isPaused);
    }

    void hostPauseWorksImmediately() {
        FakePlayer p; FakeLink l(true);
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000; p.isPaused = false;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(!p.isPaused);
        p.isPaused = true;
        e.tick(p, KEY, 1400);
        QCOMPARE(l.sent, QStringList{S("pause 10000")});
    }

    void hostSeekWhilePausedSendsPause() {
        FakePlayer p; FakeLink l(true);
        l.s = st(false, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000; p.isPaused = true;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QVERIFY(p.isPaused);
        p.userSeek(60000);
        e.tick(p, KEY, 1400);
        QCOMPARE(l.sent.last(), S("pause 60000"));
        l.s = st(false, 60.0, 1.0, 0, 2);
        l.target = 60000;
        for (int step = 0; step < 10; ++step) {
            e.tick(p, KEY, 2000 + step * 400);
            QVERIFY(p.isPaused);
        }
    }

    void guestSeekWhileRoomWaitsIsNotDoneUntilLoaded() {
        FakePlayer p; FakeLink l(false);
        l.s = st(true, 1104.0, 1.0, 0, 3, true); l.target = 1104000; l.others = true;
        p.t = 774000; p.e = 774000;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        QCOMPARE(p.seeks, QList<qint64>{1104000});
        QVERIFY(!p.isPaused);
        p.isRunning = false;
        qint64 now = 1000;
        for (int i = 0; i < 5; ++i) { now += 400; e.tick(p, KEY, now); }
        QCOMPARE(l.buffering, (QList<bool>{false, true}));
        p.isRunning = true;
        for (int i = 0; i < 2; ++i) { now += 400; p.play(400); e.tick(p, KEY, now); }
        QCOMPARE(l.buffering, (QList<bool>{false, true, false}));
        now += 400; p.play(400); e.tick(p, KEY, now);
        QVERIFY(p.isPaused);
    }

    void frozenTimeCountsAsLoading() {
        FakePlayer p; FakeLink l(true);
        p.isPaused = false; p.t = 5208700; p.e = 5208700;
        l.startedKey = KEY;
        PartySyncEngine e(l);
        e.tick(p, KEY, 1000);
        l.s = st(true, 5208.7, 1.0, 0, 2); l.target = 5208700;
        qint64 now = 1000;
        for (int i = 0; i < 4; ++i) { now += 400; l.target += 400; e.tick(p, KEY, now); }
        QCOMPARE(l.buffering, (QList<bool>{false, true}));
        for (int i = 0; i < 6; ++i) { now += 400; e.tick(p, KEY, now); }
        QVERIFY(p.seeks.isEmpty());
        p.play(400); now += 400; e.tick(p, KEY, now);
        QCOMPARE(l.buffering, (QList<bool>{false, true, false}));
    }

    void guestSeesHostActions() {
        FakePlayer p; FakeLink l(false);
        QList<PartyNotice> notes;
        l.s = st(true, 100.0, 1.0, 0, 1); l.target = 100000;
        p.t = 100000; p.e = 100000;
        PartySyncEngine e(l, {}, [&](const PartyNotice &n) { notes << n; });
        qint64 now = 1000;
        e.tick(p, KEY, now);
        auto step = [&](const PartyState &s) { l.s = s; l.target = qint64(s.pos * 1000); now += 400; p.play(400); e.tick(p, KEY, now); };
        step(st(false, 110.0, 1.0, 10000, 2));
        step(st(true, 110.0, 1.0, 20000, 3));
        step(st(true, 600.0, 1.0, 25000, 4));
        step(st(true, 600.0, 1.0, 25500, 5, true));
        QCOMPARE(notes, (QList<PartyNotice>{{PartyNotice::Kind::Paused, 0}, {PartyNotice::Kind::Resumed, 0}, {PartyNotice::Kind::Seeked, 600000}}));
    }

    void waitingNoticeOnceAfterTwoSeconds() {
        FakePlayer p; FakeLink l(true);
        QList<PartyNotice> notes;
        l.s = st(true, 10.0, 1.0, 0, 1); l.target = 10000;
        p.t = 10000; p.e = 10000;
        PartySyncEngine e(l, {}, [&](const PartyNotice &n) { notes << n; });
        qint64 now = 1000;
        e.tick(p, KEY, now);
        l.s.waiting = true; l.s.seq = 2; l.others = true;
        for (int i = 0; i < 4; ++i) { now += 400; e.tick(p, KEY, now); }
        QVERIFY(notes.isEmpty());
        for (int i = 0; i < 10; ++i) { now += 400; e.tick(p, KEY, now); }
        QCOMPARE(notes, (QList<PartyNotice>{{PartyNotice::Kind::Waiting, 0}}));
    }

    // Те же случаи, что в PartyProtocolTest.kt (resolveIndexFixtures) и tizen/test/party.test.js
    void resolveIndexFixtures() {
        const QStringList keys{S("10|Show/S01E01.mkv"), S("10|Show/S01E02.mkv")};
        const QString cid = S("s:show_s1:default");
        auto ref = [](const QString &k, const QString &c = QString(), const QList<PartyVariant> &vs = {}) {
            PartyFileRef r; r.key = k; if (!c.isEmpty()) r.canonicalId = c; r.variants = vs; return r;
        };
        PartyVariant v; v.key = S("10|Show/S01E01.mkv");
        QCOMPARE(ref(S("10|Show/S01E02.mkv")).resolveIndex(keys, QString()), 1);
        QCOMPARE(ref(S("20|Show.WEB/S01E02.mkv"), cid).resolveIndex(keys, cid), 1);
        QCOMPARE(ref(S("20|Show.WEB/S01E02.mkv"), cid).resolveIndex(keys, S("s:other")), -1);
        QCOMPARE(ref(S("20|Other/S01E01.mkv"), S("s:other")).resolveIndex(keys, cid), -1);
        QCOMPARE(ref(S("20|Show.WEB/S01E02.mkv"), QString(), {v}).resolveIndex(keys, QString()), 0);
        QCOMPARE(ref(S("20|Show.WEB/S01E02.mkv")).resolveIndex(keys, QString(), true), 1);
        QCOMPARE(ref(S("30|a.mkv")).resolveIndex(keys, QString()), -1);
    }

    void seriesCanonicalMatchRequiresEpisodeNumbers() {
        const QString cid = S("s:show_s1:default");
        PartyFileRef unnumbered{S("10|Show/First.mkv"), S("Show"), cid};
        QVERIFY(unnumbered.matches(unnumbered.key, cid));
        QVERIFY(!unnumbered.matches(S("20|Show/Second.mkv"), cid));
        QVERIFY(!unnumbered.matches(S("20|Show/S01E01.mkv"), cid));

        const PartyFileRef numbered{S("10|Show/S01E01.mkv"), S("Show"), cid};
        QVERIFY(numbered.matches(S("20|Show.WEB/S01E01.mkv"), cid));
        QVERIFY(!numbered.matches(S("20|Show.WEB/S01E02.mkv"), cid));
    }

    void canonicalContextAndVariants() {
        PartyVariant v1{S("101|Dune.2021.2160p.Remux.mkv"), S("4K Remux"), S("4K"), S("TrueHD Atmos"), 48.2, 0, 505, {S("dv"), S("hdr")}};
        PartyVariant v2{S("102|Dune.2021.1080p.BDRip.mkv"), S("1080p BDRip"), S("1080p"), S("AC3 5.1"), 8.1, 0, 335, {}};
        PartyFileRef ref{v1.key, S("Дюна (2021)"), S("m:dune_2021:theatrical"), S("theatrical"), {v1, v2}};

        // matches() checks
        QVERIFY(ref.matches(v1.key));
        QVERIFY(ref.matches(v2.key)); // variant matches
        QVERIFY(ref.matches(S("any_file.mkv"), S("m:dune_2021:theatrical"))); // canonical matches
        QVERIFY(!ref.matches(S("other.mkv"), S("m:other_film:theatrical")));
        QVERIFY(!ref.matches(QString()));

        // JSON serialization and parsing
        const QJsonObject json = PartyProtocol::fileJson(ref);
        QCOMPARE(json.value(S("canonical_id")).toString(), S("m:dune_2021:theatrical"));
        QCOMPARE(json.value(S("edition")).toString(), S("theatrical"));
        QCOMPARE(json.value(S("variants")).toArray().size(), 2);

        const auto parsed = PartyProtocol::parseFileRef(json);
        QVERIFY(parsed.has_value());
        QCOMPARE(parsed->canonicalId.value_or(QString()), S("m:dune_2021:theatrical"));
        QCOMPARE(parsed->edition.value_or(QString()), S("theatrical"));
        QCOMPARE(parsed->variants.size(), 2);
        QCOMPARE(parsed->variants[0].score, 505);
        QCOMPARE(parsed->variants[1].bitrate, 8.1);
    }

    void parsePartyVariantTest() {
        const QJsonObject o{
            {S("key"), S("42|video.mkv")},
            {S("label"), S("4K HDR")},
            {S("resolution"), S("4K")},
            {S("audio_tech"), S("TrueHD Atmos")},
            {S("bitrate_mbps"), 45.5},
            {S("offset_ms"), 1500},
            {S("score"), 500},
            {S("hardware_flags"), QJsonArray{S("dv"), S("hdr")}}
        };
        const PartyVariant v = parsePartyVariant(o);
        QCOMPARE(v.key, S("42|video.mkv"));
        QCOMPARE(v.label, S("4K HDR"));
        QCOMPARE(v.quality, S("4K"));
        QCOMPARE(v.audio, S("TrueHD Atmos"));
        QCOMPARE(v.bitrate, 45.5);
        QCOMPARE(v.offsetMs, 1500);
        QCOMPARE(v.score, 500);
        QCOMPARE(v.hardwareFlags, QStringList({S("dv"), S("hdr")}));
    }

    void buildPartyVariantTest() {
        const MFile f = testutil::file(0, S("Dune.2021.mkv"), 45000);
        const Magnet m = testutil::magnet(42, S("Dune.2021.2160p.UHD.Remux.DV.TrueHD.Atmos.mkv"), S("Ready"), 4, 45000000000LL, 45000000000LL, {f});
        const LibraryItem item = prepareItems({m}).first();
        const PartyVariant v = buildPartyVariant(item, f);

        QCOMPARE(v.key, S("42|Dune.2021.mkv"));
        QCOMPARE(v.quality, S("4K"));
        QCOMPARE(v.audio, S("TrueHD Atmos"));
        QCOMPARE(v.score, 505);
        QCOMPARE(v.hardwareFlags, QStringList{S("dv")});
        QVERIFY(v.bitrate > 0.0);
        QVERIFY(v.label.contains(S("4K")));
        QVERIFY(!v.label.contains(S("Мбит/с"))); // Без профиля сервера битрейт не показывается как факт в подписи

        PartyVariant prof;
        prof.key = S("42|Dune.2021.mkv");
        prof.bitrate = 54.5;
        const PartyVariant vProf = buildPartyVariant(item, f, prof);
        QCOMPARE(vProf.bitrate, 54.5);

        // Неизвестное разрешение не подменяется на 1080p
        const MFile fUnknown = testutil::file(0, S("video.mkv"), 1000);
        const Magnet mUnknown = testutil::magnet(43, S("SomeVideo"), S("Ready"), 4, 1000LL, 1000LL, {fUnknown});
        const LibraryItem itemUnknown = prepareItems({mUnknown}).first();
        const PartyVariant vUnknown = buildPartyVariant(itemUnknown, fUnknown);
        QVERIFY(vUnknown.quality.isEmpty());
        QVERIFY(!vUnknown.label.contains(S("1080p")));

        // Размеры потока из ffprobe (3840x1600) дают 4K
        const PartyVariant vProbed = buildPartyVariant(itemUnknown, fUnknown, std::nullopt, 3840, 1600);
        QCOMPARE(vProbed.quality, S("4K"));
        QVERIFY(vProbed.label.startsWith(S("4K")));
        QCOMPARE(vProbed.score, 400);

        // Часть сборника: профиль соседнего файла и размер всего сборника не влияют на характеристики
        const MFile cf1 = testutil::file(0, S("Col/Film1.720p.mkv"), 0);
        const MFile cf2 = testutil::file(1, S("Col/Film2.2160p.mkv"), 15000);
        Magnet col = testutil::magnet(44, S("Big Trilogy 2160p HDR"), S("Ready"), 4, 50000000000LL, 50000000000LL, {cf1, cf2});
        col.aiTitle = AiTitle{S("Big Trilogy"), std::nullopt, S("m"), 1, S("accepted"), S("collection")};
        const LibraryItem colItem = prepareItems({col}).first();
        PartyVariant siblingProf;
        siblingProf.key = S("44|Col/Film2.2160p.mkv");
        siblingProf.quality = S("4K");
        siblingProf.audio = S("TrueHD Atmos");
        siblingProf.bitrate = 55.0;
        siblingProf.score = 500;
        const PartyVariant cv = buildPartyVariant(colItem, cf1, siblingProf);
        QCOMPARE(cv.quality, S("720p"));
        QCOMPARE(cv.audio, S("Stereo"));
        QCOMPARE(cv.bitrate, 0.0);
        QVERIFY(!cv.label.contains(S("GB")));
        QVERIFY(!cv.label.contains(S("Мбит/с")));
        QVERIFY(cv.label.contains(S("из сборника «Big Trilogy»")));

        PartyVariant exactProf = siblingProf;
        exactProf.key = S("44|Col/Film1.720p.mkv");
        exactProf.bitrate = 12.5;
        const PartyVariant cvExact = buildPartyVariant(colItem, cf1, exactProf);
        QCOMPARE(cvExact.bitrate, 12.5);
        QVERIFY(cvExact.label.contains(S("12.5 Мбит/с")));
        QVERIFY(cvExact.label.contains(S("из сборника «Big Trilogy»")));
    }

    void negativeShiftBeforeStartPausesWithoutSeekLoop() {
        FakeLink link(false);
        FakePlayer p;
        PartySyncEngine eng(link);

        // Комната на 35с, гость переключился на версию на 96с короче (minRoom = 96000)
        link.s = st(true, 35.0, 1.0, 1000, 1);
        link.target = 35000;
        p.minRoom = 96000;
        p.t = 131000; // 35с локально + 96с сдвиг
        p.e = 131000;
        p.isPaused = false;

        eng.tick(p, KEY, 1000);
        QCOMPARE(p.seeks, QList<qint64>{96000});
        QVERIFY(p.isPaused);
        QVERIFY(!link.buffering.contains(true));

        // Следующие тики (и с новым seq, и без него) не должны снова перематывать или вешать комнату в buffering
        link.s = st(true, 36.0, 1.0, 2000, 2);
        link.target = 36000;
        eng.tick(p, KEY, 2000);
        eng.tick(p, KEY, 6000);
        QCOMPARE(p.seeks.size(), 1);
        QVERIFY(p.isPaused);
        QVERIFY(!link.buffering.contains(true));

        // Комната дошла до 96.2с (начало файла гостя): гость снимается с паузы без лишней перемотки
        link.target = 96200;
        eng.tick(p, KEY, 7000);
        QVERIFY(!p.isPaused);
        QCOMPARE(p.seeks.size(), 1);

        // Сброс сдвига до 0 во время ожидания начала файла: гость снимается с паузы и мотается на место комнаты
        link.target = 50000;
        eng.tick(p, KEY, 8000);
        QVERIFY(p.isPaused);
        p.minRoom = 0;
        p.t = 0;
        p.e = 0;
        eng.tick(p, KEY, 9000);
        QVERIFY(!p.isPaused);
        QCOMPARE(p.seeks.last(), 50000);
    }

    void staleSnapshotIsRejectedCompletelyIncludingPendingFile() {
        const auto r0 = PartyRoom().merge(PartyProtocol::parseRoom(room()));
        const PartyFileRef pending{S("42|Season 1/e02.mkv"), S("Серия 2")};
        const auto r1 = r0.putFile(pending);

        QJsonObject stale = withState(room(), {{S("seq"), 6}, {S("playing"), false}, {S("pos"), 999.0}});
        stale.insert(S("id"), S("wrong_id"));
        stale.insert(S("host_id"), S("u_wrong"));
        stale.insert(S("host_name"), S("Чужой"));
        stale.insert(S("controls"), S("host"));
        stale.insert(S("members"), QJsonArray{testutil::json(R"({"key":"kx","id":"ux","name":"X"})")});
        stale.insert(S("poll"), QJsonObject{{S("ends_at"), 9999}});
        stale.insert(S("watch_activity"), testutil::json(R"({"candidates":[{"key":"99|Stale.mkv","name":"Stale"}]})"));

        const auto after = r1.merge(PartyProtocol::parseRoom(stale));
        QCOMPARE(after.id.value_or(QString()), S("ab12cd"));
        QCOMPARE(after.hostId.value_or(QString()), S("u1"));
        QCOMPARE(after.hostName, S("Аня"));
        QVERIFY(!after.hostOnly);
        QCOMPARE(after.state.seq, 7);
        QVERIFY(after.state.playing);
        QCOMPARE(after.members.size(), 2);
        QVERIFY(!after.pollActive);
        QVERIFY(after.watchActivity.candidates.isEmpty());
        QCOMPARE(after.file.value_or(PartyFileRef{}), pending);
        QCOMPARE(after.pendingFileKey.value_or(QString()), pending.key);
    }

    void pendingFileAppliesQueuePollAndSpinUpdates() {
        const auto r0 = PartyRoom().merge(PartyProtocol::parseRoom(room()));
        const PartyFileRef pending{S("42|Season 1/e02.mkv"), S("Серия 2")};
        auto r = r0.putFile(pending);

        QJsonObject oldFileWithActivity = withState(room(), {{S("seq"), 8}, {S("pos"), 555.0}});
        oldFileWithActivity.insert(S("poll"), QJsonObject{{S("ends_at"), 10000}});
        oldFileWithActivity.insert(S("spin"), QJsonValue::Null);
        oldFileWithActivity.insert(S("candidates"), testutil::json(R"({"items":[{"key":"57|Film.mkv","name":"Film","by_name":"Alice","by":"u1","canonical_id":"m:film:default"}]})").value(S("items")));
        oldFileWithActivity.insert(S("watch_activity"), testutil::json(R"({"candidates":[{"key":"57|Film.mkv","name":"Film","tid":"tmdb:movie:57","viewers":[{"name":"Alice","score":8}]}]})"));
        r = r.merge(PartyProtocol::parseRoom(oldFileWithActivity));

        QCOMPARE(r.file.value_or(PartyFileRef{}), pending);
        QCOMPARE(r.state.seq, 7);
        QCOMPARE(r.pendingFileKey.value_or(QString()), pending.key);
        QVERIFY(r.pollActive);
        QVERIFY(!r.spinActive);
        QCOMPARE(r.watchActivity.candidates.size(), 1);
        QCOMPARE(r.watchActivity.candidates[0].addedBy, S("Alice"));
        QCOMPARE(r.watchActivity.candidates[0].canonicalId, S("m:film:default"));
        QCOMPARE(r.watchActivity.candidates[0].tid, S("tmdb:movie:57"));
        QCOMPARE(r.watchActivity.candidates[0].viewers.size(), 1);

        // Absent poll/spin keep previous flags; explicit null clears them.
        QJsonObject absentFlags = withState(room(), {{S("seq"), 9}});
        r = r.merge(PartyProtocol::parseRoom(absentFlags));
        QVERIFY(r.pollActive);

        QJsonObject explicitEnd = withState(room(), {{S("seq"), 10}});
        explicitEnd.insert(S("poll"), QJsonValue::Null);
        r = r.merge(PartyProtocol::parseRoom(explicitEnd));
        QVERIFY(!r.pollActive);
    }

    void activityChangedHostAndMetadataMergeRules() {
        auto r = PartyRoom().merge(PartyProtocol::parseRoom(room()));

        const auto ac1 = PartyProtocol::parseEvent(S(R"json({
            "event":"activity_changed",
            "data":{
                "host_id":"u2",
                "host_name":"Борис",
                "candidates":[
                    {"key":"57|Film.mkv","name":"Film","by_name":"Alice","by":"u1","canonical_id":"m:film:default"},
                    {"key":"58|DeleteMe.mkv","name":"Del","by_name":"Bob","by":"u2"}
                ]
            }
        })json"));
        QVERIFY(ac1);
        r = r.reduce(*ac1);
        QCOMPARE(r.hostId.value_or(QString()), S("u2"));
        QCOMPARE(r.hostName, S("Борис"));
        QCOMPARE(r.watchActivity.candidates.size(), 2);

        // Partial activity_changed without host fields preserves hostId/hostName.
        const auto wa1 = PartyProtocol::parseEvent(S(R"json({
            "event":"watch_activity",
            "data":{
                "candidates":[
                    {"key":"57|Film.mkv","name":"Film","tid":"tmdb:movie:57","viewers":[{"name":"Alice","watched":true,"score":9}]},
                    {"key":"58|DeleteMe.mkv","name":"Del","viewers":[]}
                ]
            }
        })json"));
        QVERIFY(wa1);
        r = r.reduce(*wa1);
        QCOMPARE(r.watchActivity.candidates[0].addedBy, S("Alice"));
        QCOMPARE(r.watchActivity.candidates[0].canonicalId, S("m:film:default"));
        QCOMPARE(r.watchActivity.candidates[0].tid, S("tmdb:movie:57"));
        QCOMPARE(r.watchActivity.candidates[0].viewers.size(), 1);
        QCOMPARE(r.watchActivity.candidates[0].viewers[0].score, 9);

        // Partial activity_changed without viewers or metadata keeps them; deleted candidate stays gone.
        const auto ac2 = PartyProtocol::parseEvent(S(R"json({
            "event":"activity_changed",
            "data":{"candidates":[{"key":"57|Film.mkv","name":"Film"}]}
        })json"));
        QVERIFY(ac2);
        r = r.reduce(*ac2);
        QCOMPARE(r.hostId.value_or(QString()), S("u2"));
        QCOMPARE(r.hostName, S("Борис"));
        QCOMPARE(r.watchActivity.candidates.size(), 1);
        QCOMPARE(r.watchActivity.candidates[0].addedBy, S("Alice"));
        QCOMPARE(r.watchActivity.candidates[0].canonicalId, S("m:film:default"));
        QCOMPARE(r.watchActivity.candidates[0].tid, S("tmdb:movie:57"));
        QCOMPARE(r.watchActivity.candidates[0].viewers.size(), 1);

        // Full snapshot missing candidate metadata/viewers still preserves them, and does not resurrect deleted candidates.
        QJsonObject full = withState(room(), {{S("seq"), 8}});
        full.insert(S("candidates"), testutil::json(R"({"items":[{"key":"57|Film.mkv","name":"Film"}]})").value(S("items")));
        r = r.merge(PartyProtocol::parseRoom(full));
        QCOMPARE(r.watchActivity.candidates.size(), 1);
        QCOMPARE(r.watchActivity.candidates[0].canonicalId, S("m:film:default"));
        QCOMPARE(r.watchActivity.candidates[0].tid, S("tmdb:movie:57"));
        QCOMPARE(r.watchActivity.candidates[0].viewers.size(), 1);

        // Explicit empty viewers in watch_activity clears marks and scores.
        const auto clearViewers = PartyProtocol::parseEvent(S(R"json({
            "event":"watch_activity",
            "data":{"candidates":[{"key":"57|Film.mkv","name":"Film","viewers":[]}]}
        })json"));
        QVERIFY(clearViewers);
        r = r.reduce(*clearViewers);
        QCOMPARE(r.watchActivity.candidates.size(), 1);
        QVERIFY(r.watchActivity.candidates[0].viewers.isEmpty());
        QCOMPARE(r.watchActivity.candidates[0].canonicalId, S("m:film:default"));
        QCOMPARE(r.watchActivity.candidates[0].tid, S("tmdb:movie:57"));
    }

    void matchesActiveOrQueuedHandlesReleasesEpisodesAndCollections() {
        auto r = PartyRoom().merge(PartyProtocol::parseRoom(testutil::json(R"json({
            "id":"r1","host_id":"u1","host_name":"A","controls":"all",
            "file":{"key":"42|Show.S01E01.mkv","name":"Show S01E01","canonical_id":"s:show:default"},
            "state":{"playing":false,"pos":0,"rate":1,"anchor_server_ms":0,"seq":2,"waiting":false}
        })json")));
        // Simulate activity_changed -> watch_activity sequence with collection & standalone candidates.
        r = r.reduce(*PartyProtocol::parseEvent(S(R"json({
            "event":"activity_changed",
            "data":{"candidates":[
                {"key":"51|Dune.2021.mkv","name":"Dune","by_name":"A"},
                {"key":"60|Other.1080p.mkv","name":"Other","by_name":"A","canonical_id":"m:other_2020:default"}
            ]}
        })json")));
        r = r.reduce(*PartyProtocol::parseEvent(S(R"json({
            "event":"watch_activity",
            "data":{"candidates":[
                {"key":"51|Dune.2021.mkv","name":"Dune","tid":"tmdb:movie:438631","viewers":[]},
                {"key":"60|Other.1080p.mkv","name":"Other","viewers":[]}
            ]}
        })json")));

        // Series: another release of S01E01 is filtered, S01E02 stays available.
        QVERIFY(r.matchesActiveOrQueued(S("43|Show.S01E01.4K.mkv"), S("s:show:default")));
        QVERIFY(!r.matchesActiveOrQueued(S("43|Show.S01E02.4K.mkv"), S("s:show:default")));
        // Same magnet, different file stays available.
        QVERIFY(!r.matchesActiveOrQueued(S("60|Other.2160p.mkv"), S("m:other_2020:default")));
        // Different magnet, same movie filtered.
        QVERIFY(r.matchesActiveOrQueued(S("61|Other.Remux.mkv"), S("m:other_2020:default")));
        // Collection part queued -> standalone release filtered; another film from same collection stays available.
        QVERIFY(r.matchesActiveOrQueued(S("70|Dune.Remux.mkv"), S("tmdb:movie:438631"), S("tmdb:movie:438631")));
        QVERIFY(!r.matchesActiveOrQueued(S("51|Dune.Part.Two.mkv"), S("tmdb:movie:693134"), S("tmdb:movie:693134")));
        QVERIFY(!r.matchesActiveOrQueued(S("71|Unresolved.mkv")));

        // Reverse direction: standalone in room with resolved tid -> collection part filtered.
        r = r.merge(PartyProtocol::parseRoom(testutil::json(R"json({
            "file":{"key":"70|Dune.Remux.mkv","name":"Dune","canonical_id":"m:dune_2021:default"},
            "state":{"playing":false,"pos":0,"rate":1,"anchor_server_ms":0,"seq":3,"waiting":false},
            "watch_activity":{"current":{"key":"70|Dune.Remux.mkv","tid":"tmdb:movie:438631","viewers":[]},"candidates":[]}
        })json")));
        QVERIFY(r.matchesActiveOrQueued(S("51|Dune.2021.mkv"), S("tmdb:movie:438631"), S("tmdb:movie:438631")));
        QVERIFY(!r.matchesActiveOrQueued(S("51|Dune.Part.Two.mkv"), S("tmdb:movie:693134"), S("tmdb:movie:693134")));
    }
};

QTEST_GUILESS_MAIN(PartyTest)
#include "PartyTest.moc"
