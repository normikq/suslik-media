// Прогресс и дорожки в хранилище ПК и круг синхронизации с сервером (desktop/.../CloudSync.kt).
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"

#include "FakeServer.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QSignalSpy>
#include <QTemporaryDir>

using namespace suslik::core;
using namespace testutil;
#define S QStringLiteral

class CloudSyncTest : public QObject {
    Q_OBJECT
    QTemporaryDir dir;
private slots:
    void init() {
        Store::resetForTests();
        Store::setDirectory(dir.path());
        for (const QString &f : QDir(dir.path()).entryList(QDir::Files)) QFile::remove(dir.filePath(f));
    }

    void oldTrackChoicesTakeTheLastWatchTime() {
        Store::of(S("watch")).put(S("42|a.mkv"), S("1000|9000|500"));
        Store::of(S("watch")).put(S("42|b.mkv"), S("1000|9000|800"));
        Store::of(S("watch")).put(S("7|c.mkv"), S("1000|9000|300"));
        Store::of(S("player_ui")).put(S("audio:m42"), S("Дубляж"));
        Store::of(S("player_ui")).put(S("spu:*"), S("__off__"));
        Store::of(S("player_ui")).put(S("audio:m99"), S("без просмотра — не уходит"));
        Store::of(S("player_ui")).put(S("audio:https://x"), S("не фильм"));
        DesktopSyncStore store;
        QHash<QString, TrackEntry> t;
        for (const auto &e : store.allTracks()) t.insert(e.key, e);
        QCOMPARE(t.size(), 2);
        QCOMPARE(t[S("m42")].at, 800);
        QCOMPARE(t[S("m42")].audio.value(), S("Дубляж"));
        QCOMPARE(t[S("*")].at, 800);
        QCOMPARE(t[S("*")].spu.value(), S("__off__"));
        QVERIFY(!store.watch(S("1|none")));
        QCOMPARE(store.watch(S("42|a.mkv"))->pos, 1000);
    }

    void roundTripStoresWhatCameFromOtherDevices() {
        FakeServer srv;
        srv.response = "HTTP/1.1 200 OK\r\n\r\n{\"now\":5000,\"watch\":[{\"key\":\"3|x.mkv\",\"pos\":42000,\"len\":90000,\"at\":4000}],"
                       "\"tracks\":[{\"key\":\"m3\",\"audio\":\"Оригинал\",\"spu\":null,\"sidecar\":null,\"at\":4000}]}";
        Store::of(S("watch")).put(S("1|a.mkv"), S("1000|9000|500"));
        ApiClient api(srv.base());
        CloudSync sync(api);
        QSignalSpy changed(&sync, &CloudSync::changed);
        sync.setUserId(S("u_123"));
        sync.start();
        QTRY_COMPARE_WITH_TIMEOUT(changed.size(), 1, 5000);
        QCOMPARE(changed.first().first().toInt(), 2);
        QCOMPARE(srv.requests.size(), 1);
        const QJsonObject body = QJsonDocument::fromJson(srv.requests.first().body).object();
        QCOMPARE(body.value(S("since")).toInteger(), 0);
        QCOMPARE(body.value(S("watch")).toArray().first().toObject().value(S("key")).toString(), S("1|a.mkv"));
        QCOMPARE(Store::of(S("watch")).get(S("3|x.mkv")).value(), S("42000|90000|4000"));
        QCOMPARE(Store::of(S("player_ui")).get(S("audio:m3")).value(), S("Оригинал"));
        QVERIFY(Store::of(S("sync")).get(S("cursor"))->startsWith(S("u_123|5000|")));
    }

    void accountSwitchIsolatesSavedProgressAndDiscardsAnInFlightResponse() {
        FakeServer srv;
        srv.respond = [&srv](const FakeServer::Request &) {
            if (srv.requests.size() == 1) {
                return FakeServer::Response{
                    "HTTP/1.1 200 OK\r\n\r\n{\"now\":5000,\"watch\":[{\"key\":\"3|late.mkv\",\"pos\":42000,\"len\":90000,\"at\":4000}]}", 200};
            }
            return FakeServer::Response{"HTTP/1.1 200 OK\r\n\r\n{\"now\":6000}"};
        };
        ApiClient api(srv.base());
        CloudSync sync(api);
        sync.setUserId(S("u_1"));
        sync.accountStore(S("watch")).put(S("1|local.mkv"), S("42000|90000|1000"));
        QTRY_COMPARE(srv.requests.size(), 1);
        sync.noteWatchAnchor({S("1|local.mkv"), 42000, 90000, 2000});
        sync.setUserId(S("u_2"));
        QTRY_COMPARE(srv.requests.size(), 2);
        const auto body = QJsonDocument::fromJson(srv.requests.last().body).object();
        QCOMPARE(body.value(S("owner")).toString(), S("u_2"));
        QVERIFY(body.value(S("watch")).toArray().isEmpty());
        QVERIFY(body.value(S("watchAnchors")).isUndefined());
        QVERIFY(!sync.accountStore(S("watch")).get(S("3|late.mkv")));
        sync.setUserId(S("shared"));
        QVERIFY(!sync.accountStore(S("watch")).get(S("1|local.mkv")));
        sync.setUserId(S("u_1"));
        QVERIFY(sync.accountStore(S("watch")).get(S("1|local.mkv")));
        QVERIFY(!sync.accountStore(S("watch")).get(S("3|late.mkv")));
    }

    void sharedPasswordDoesNotSync() {
        FakeServer srv;
        ApiClient api(srv.base());
        CloudSync sync(api);
        sync.setUserId(S("shared"));
        sync.start();
        QTest::qWait(200);
        QCOMPARE(srv.requests.size(), 0);
    }

    void playbackPositionAndMirrorSurviveFirstSend() {
        const auto actualKey = S("71|film.mkv");
        const auto mirroredKey = S("72|film.mkv");
        FakeServer srv;
        ApiClient api(srv.base());
        CloudSync sync(api);
        sync.noteWatch(actualKey, 100'000, 100'000, 200, std::nullopt, 90'000);
        sync.noteWatch(mirroredKey, 80'000, 80'000, 190, std::nullopt, std::nullopt, true);
        sync.setUserId(S("u_778"));
        QTRY_COMPARE(srv.requests.size(), 1);
        const auto watch = QJsonDocument::fromJson(srv.requests.first().body).object().value(S("watch")).toArray();
        QCOMPARE(watch.size(), 2);
        QCOMPARE(watch[0].toObject().value(S("key")).toString(), actualKey);
        QCOMPARE(watch[0].toObject().value(S("pos")).toInteger(), 100'000);
        QCOMPARE(watch[0].toObject().value(S("playbackPos")).toInteger(), 90'000);
        QCOMPARE(watch[1].toObject().value(S("key")).toString(), mirroredKey);
        QVERIFY(watch[1].toObject().value(S("mirrored")).toBool());
    }

    void watchAnchorKicksAgainAfterAnActiveRequest() {
        FakeServer srv;
        srv.respond = [&srv](const FakeServer::Request &) {
            return FakeServer::Response{srv.response, srv.requests.size() == 1 ? 250 : 0};
        };
        ApiClient api(srv.base());
        CloudSync sync(api);
        sync.setUserId(S("u_123"));
        QTRY_COMPARE(srv.requests.size(), 1);
        sync.noteWatchAnchor({S("4|film.mkv"), 6'660'000, 7'200'000, 5000}, true);
        sync.noteWatch(S("4|film.mkv"), 6'670'000, 7'200'000, 15000);

        QTRY_COMPARE(srv.requests.size(), 2);
        const QJsonObject body = QJsonDocument::fromJson(srv.requests.last().body).object();
        const auto anchor = body.value(S("watchAnchors")).toArray().first().toObject();
        QCOMPARE(anchor.value(S("pos")).toInteger(), 6'660'000);
        QVERIFY(anchor.value(S("seek")).toBool());
        QCOMPARE(body.value(S("watch")).toArray().first().toObject().value(S("pos")).toInteger(), 6'670'000);
    }

    void orderedAnchorsKeepMultipleBoundariesSurviveRetryAndInFlightAdditions() {
        FakeServer srv;
        int attempt = 0;
        srv.respond = [&attempt, &srv](const FakeServer::Request &) {
            ++attempt;
            if (attempt == 2) {
                return FakeServer::Response{"HTTP/1.1 500 Internal Server Error\r\n\r\n{\"error\":\"fail\"}", 500};
            }
            return FakeServer::Response{srv.response, attempt == 3 ? 250 : 0};
        };
        ApiClient api(srv.base());
        CloudSync sync(api);
        sync.setUserId(S("u_123"));
        QTRY_COMPARE(srv.requests.size(), 1);

        // Two boundaries for the same key + subtitle state: both preserved in FIFO order
        sync.noteWatchAnchor({S("9|film.mkv"), 18'000, 100'000, 18'000, std::nullopt, 18'000, false, SubtitleState::off()}, false, true, false);
        sync.noteWatchAnchor({S("9|film.mkv"), 28'000, 100'000, 18'200, std::nullopt, 28'000, false, SubtitleState::on(S("ru"), S("Русские"))}, true, false, true);
        QTRY_COMPARE(srv.requests.size(), 2); // fails with 500 -> retained for retry

        // Trigger retry: add a third boundary while request #3 is in flight
        sync.kick();
        QTRY_COMPARE(srv.requests.size(), 3);
        const auto sent3 = QJsonDocument::fromJson(srv.requests[2].body).object().value(S("watchAnchors")).toArray();
        QCOMPARE(sent3.size(), 2);
        QCOMPARE(sent3[0].toObject().value(S("pos")).toInteger(), 18'000);
        QVERIFY(sent3[0].toObject().value(S("progress")).toBool());
        QCOMPARE(sent3[0].toObject().value(S("subState")).toObject().value(S("state")).toString(), S("off"));
        QCOMPARE(sent3[1].toObject().value(S("pos")).toInteger(), 28'000);
        QVERIFY(sent3[1].toObject().value(S("seek")).toBool());
        QCOMPARE(sent3[1].toObject().value(S("subState")).toObject().value(S("lang")).toString(), S("ru"));

        // Enqueue a new boundary while attempt 3 is still in flight (including subBoundary and playId)
        sync.noteWatchAnchor({S("9|film.mkv"), 38'000, 100'000, 28'200, std::nullopt, 38'000, false, SubtitleState::off(), 77, S("play-qt-9")},
                             false, true, true, true);
        QTRY_COMPARE(srv.requests.size(), 4);
        const auto sent4 = QJsonDocument::fromJson(srv.requests[3].body).object().value(S("watchAnchors")).toArray();
        QCOMPARE(sent4.size(), 1);
        QCOMPARE(sent4[0].toObject().value(S("pos")).toInteger(), 38'000);
        QCOMPARE(sent4[0].toObject().value(S("seq")).toInteger(), 77);
        QCOMPARE(sent4[0].toObject().value(S("playId")).toString(), S("play-qt-9"));
        QVERIFY(sent4[0].toObject().value(S("subBoundary")).toBool());
    }
};

QTEST_GUILESS_MAIN(CloudSyncTest)
#include "CloudSyncTest.moc"
