#include "FakeServer.h"
#include "RatingsModel.h"
#include "Library.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"

#include <QJsonDocument>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <algorithm>

using namespace Qt::StringLiterals;
using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

class RatingsModelTest : public QObject {
    Q_OBJECT

private slots:
    void unmarkResetsLocalEpisodeEvenWhenServerSyncIsEmpty() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            if (request.path == "/api/sync")
                return FakeServer::Response{header + "{\"watch\":[],\"now\":100}"};
            return FakeServer::Response{header + "{\"ok\":true}"};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        RatingsModel model(api);
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        sync.setUserId(session.user->id);
        connect(&model, &RatingsModel::progressReset, &library, &Library::resetWatchProgress);
        connect(&model, &RatingsModel::progressReset, &sync, &CloudSync::kick);
        const auto first = u"700|Series.S01E01.mkv"_s;
        const auto second = u"700|Series.S01E02.mkv"_s;
        const auto alt = u"701|Series.S01E02.4K.mkv"_s;
        Store::of(u"watch"_s).put(first, u"2300000|2400000|100|s:series"_s);
        Store::of(u"watch"_s).put(second, u"2300000|2400000|100|s:series"_s);
        Store::of(u"watch"_s).put(alt, u"2300000|2400000|100|s:series"_s);
        model.markWatched(u"cid:s:series"_s, false, u"Series"_s, 700, 1, 2, second);
        QTRY_COMPARE(library.watchInfo(second)->pos, 0);
        QCOMPARE(library.watchInfo(alt)->pos, 0);
        QCOMPARE(library.watchInfo(first)->pos, 2'300'000);
        QTRY_VERIFY(std::any_of(server.requests.cbegin(), server.requests.cend(), [](const auto &req) {
            return req.path == "/api/sync";
        }));
    }

    void serverTitleOnlyUnmarkDoesNotResetEpisodeProgress() {
        FakeServer server;
        server.response = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"progressReset\":false}";
        ApiClient api(server.base());
        RatingsModel model(api);
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        QSignalSpy reset(&model, &RatingsModel::progressReset);
        QSignalSpy changed(&model, &RatingsModel::historyChanged);
        model.markWatched(u"tmdb:tv:3"_s, false, u"Series"_s, 700, -1, -1);
        QTRY_COMPARE(changed.size(), 1);
        QVERIFY(reset.isEmpty());
    }

    void delayedSessionDoesNotRollBackPrivacy() {
        QTemporaryDir directory;
        QVERIFY(directory.isValid());
        Store::setDirectory(directory.path());
        Store::of(u"profile_cache"_s).put(u"user"_s, uR"({"id":"u_123","role":"member","ratings_private":false})"_s);
        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            if (request.path == "/api/session")
                return FakeServer::Response{header + R"({"authenticated":true,"user":{"id":"u_123","role":"member","ratings_private":false}})", 450};
            if (request.path == "/api/ratings/privacy")
                return FakeServer::Response{header + R"({"private":true})"};
            return FakeServer::Response{header + "{}"};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        Library library(api, sync);
        RatingsModel model(api);
        connect(&library, &Library::sessionChanged, &model, &RatingsModel::applySession);
        connect(&model, &RatingsModel::privacyChanged, &library, &Library::updateRatingsPrivate);
        model.applySession(SessionInfo::parse(QJsonDocument::fromJson(
            R"({"authenticated":true,"user":{"id":"u_123","role":"member","ratings_private":false}})").object()));
        int sessions = 0;
        connect(&library, &Library::sessionChanged, &model, [&] { ++sessions; });
        library.refresh();
        QTRY_VERIFY(std::any_of(server.requests.cbegin(), server.requests.cend(), [](const auto &request) {
            return request.path == "/api/session";
        }));
        model.setPrivate(true);
        QTRY_VERIFY(model.privateRatings());
        QTRY_COMPARE(sessions, 1);
        QVERIFY(model.privateRatings());
    }

    void markingWatchedKeepsOpenTitle() {
        FakeServer server;
        bool completed = false;
        server.respond = [&completed](const FakeServer::Request &request) {
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            if (request.method == "POST") {
                completed = QJsonDocument::fromJson(request.body).object().value(u"completed"_s).toBool();
                return FakeServer::Response{header + "{\"ok\":true}"};
            }
            const auto tid = request.path.endsWith("3") ? "tmdb:movie:3" : "tmdb:movie:2";
            const auto watched = completed ? "{\"completed\":true}" : "null";
            return FakeServer::Response{header + "{\"tid\":\"" + tid + "\",\"myRating\":8,\"watched\":" + watched + "}", 60};
        };
        ApiClient api(server.base());
        RatingsModel model(api);
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        const auto alias = u"cid:sample"_s;
        const auto canonical = u"tmdb:movie:2"_s;
        model.loadTitle(alias);
        QTRY_COMPARE(model.detail().value(u"tid"_s).toString(), canonical);

        QList<QVariantMap> updates;
        connect(&model, &RatingsModel::detailChanged, &model, [&] { updates << model.detail(); });
        model.markWatched(canonical, true, u"Title"_s, 0, -1, -1);
        QTRY_COMPARE(server.requests.size(), 3);
        QCOMPARE(model.detail().value(u"myRating"_s).toInt(), 8);
        QTRY_VERIFY(model.detail().value(u"watched"_s).toMap().value(u"completed"_s).toBool());
        QCOMPARE(updates.size(), 1);
        QCOMPARE(updates.first().value(u"tid"_s).toString(), canonical);
        QCOMPARE(updates.first().value(u"myRating"_s).toInt(), 8);

        model.loadTitle(u"tmdb:movie:3"_s);
        QVERIFY(model.detail().isEmpty());
        QTRY_COMPARE(model.detail().value(u"tid"_s).toString(), u"tmdb:movie:3"_s);
    }

    void terminalPromptDenialIsNotRetried() {
        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            if (request.path.endsWith("/prompt-seen"))
                return FakeServer::Response{header + "{\"ok\":false,\"reason\":\"already_prompted\"}"};
            return FakeServer::Response{header + "{\"tid\":\"tmdb:movie:2\",\"myRating\":null}"};
        };
        ApiClient api(server.base());
        RatingsModel model(api);
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        model.requestPrompt(u"tmdb:movie:2"_s, u"Title"_s);
        QTRY_COMPARE(server.requests.size(), 2);
        QTest::qWait(1100);
        QCOMPARE(server.requests.size(), 2);
        QVERIFY(model.prompt().isEmpty());
    }

    void scorePrivacyAndPrompt() {
        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            if (request.path.endsWith("/privacy")) return FakeServer::Response{header + "{\"private\":true}"};
            if (request.path.endsWith("/prompt-seen")) return FakeServer::Response{header + "{\"ok\":true}"};
            if (request.method == "PUT") return FakeServer::Response{header + "{\"tid\":\"tmdb:movie:2\",\"myRating\":8}"};
            return FakeServer::Response{header + "{\"tid\":\"tmdb:movie:2\",\"myRating\":null}"};
        };
        ApiClient api(server.base());
        RatingsModel model(api);
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        const auto tid = u"tmdb:movie:2"_s;
        model.loadTitle(tid);
        QTRY_COMPARE(model.detail().value(u"tid"_s).toString(), tid);
        model.requestPrompt(tid, u"Title"_s);
        QTRY_COMPARE(model.prompt().value(u"tid"_s).toString(), tid);
        model.dismiss(true);
        QTRY_VERIFY(server.requests.size() >= 4);
        QCOMPARE(QJsonDocument::fromJson(server.requests[3].body).object().value(u"dismissed"_s).toBool(), true);
        model.rate(tid, 8, u"Title"_s);
        QTRY_COMPARE(model.detail().value(u"myRating"_s).toInt(), 8);
        QCOMPARE(server.requests[4].method, QByteArray("PUT"));
        QCOMPARE(QJsonDocument::fromJson(server.requests[4].body).object().value(u"score"_s).toInt(), 8);
        model.setPrivate(true);
        QTRY_VERIFY(model.privateRatings());
        model.removeRating(tid);
        QTRY_VERIFY(model.detail().value(u"myRating"_s).isNull());
        model.requestPrompt(tid, u"Title"_s);
        QTRY_COMPARE(model.prompt().value(u"tid"_s).toString(), tid);
        const auto requestsBeforeExpiry = server.requests.size();
        model.dismiss(false);
        QVERIFY(model.prompt().isEmpty());
        QTest::qWait(50);
        QCOMPARE(server.requests.size(), requestsBeforeExpiry);
        model.applySession({});
        QVERIFY(model.detail().isEmpty());
    }
};

QTEST_GUILESS_MAIN(RatingsModelTest)
#include "RatingsModelTest.moc"
