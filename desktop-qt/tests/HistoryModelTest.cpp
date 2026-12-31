#include "FakeServer.h"
#include "HistoryModel.h"

using namespace Qt::StringLiterals;
using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

class HistoryModelTest : public QObject {
    Q_OBJECT

private slots:
    void filtersPagesAndDeletes() {
        FakeServer server;
        server.respond = [](const FakeServer::Request &request) {
            const QByteArray header = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
            if (request.method == "DELETE") return FakeServer::Response{header + "{}"};
            const bool more = request.path.contains("offset=1");
            return FakeServer::Response{header + (request.path.contains("limit=2")
                ? "{\"items\":[{\"tid\":\"magnet:1\"},{\"tid\":\"magnet:2\"}],\"hasMore\":false}"
                : more
                ? "{\"items\":[{\"tid\":\"magnet:2\"}],\"hasMore\":false}"
                : "{\"items\":[{\"tid\":\"magnet:1\"}],\"hasMore\":true}")};
        };
        ApiClient api(server.base());
        HistoryModel model(api);
        model.load(u"completed"_s, u"one two"_s, 2026);
        QVERIFY(server.requests.isEmpty());
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        model.load(u"completed"_s, u"one two"_s, 2026);
        QTRY_COMPARE(model.items().size(), 1);
        QVERIFY(server.requests[0].path.contains("filter=completed&q=one+two&offset=0"));
        QVERIFY(server.requests[0].path.contains("year=2026"));
        QVERIFY(model.hasMore());
        model.more();
        QTRY_COMPARE(model.items().size(), 2);
        QVERIFY(!model.hasMore());
        model.remove(u"cid:m:my film"_s);
        QTRY_VERIFY(server.requests.size() >= 4 && !model.busy());
        QCOMPARE(server.requests[2].method, QByteArray("DELETE"));
        QVERIFY(server.requests[2].path.endsWith("cid%3Am%3Amy%20film"));
        QVERIFY(server.requests[3].path.contains("offset=0&year=2026&limit=2"));
        QCOMPARE(model.items().size(), 2);
        model.clear();
        QTRY_VERIFY(server.requests.size() >= 5);
        QCOMPARE(server.requests[4].path, QByteArray("/api/history"));
        model.applySession({});
        QVERIFY(model.items().isEmpty());
    }

    void preservesCurrentCompletedAndFriendsRating() {
        FakeServer server;
        server.response =
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
            "{\"items\":[{\"tid\":\"tmdb:tv:42\",\"completed\":true,\"rewatching\":true,"
            "\"currentCompleted\":true,\"friendsRating\":{\"avg\":7.5,\"count\":2}}],\"hasMore\":false}";
        ApiClient api(server.base());
        HistoryModel model(api);
        SessionInfo session;
        session.authenticated = true;
        session.user = UserProfile{u"u_123"_s};
        model.applySession(session);
        model.load(u"completed"_s, {});
        QTRY_COMPARE(model.items().size(), 1);
        const auto entry = model.items().first().toMap();
        QCOMPARE(entry.value(u"currentCompleted"_s).toBool(), true);
        QCOMPARE(entry.value(u"rewatching"_s).toBool(), true);
        const auto friends = entry.value(u"friendsRating"_s).toMap();
        QCOMPARE(friends.value(u"count"_s).toInt(), 2);
        QCOMPARE(friends.value(u"avg"_s).toDouble(), 7.5);
    }
};

QTEST_GUILESS_MAIN(HistoryModelTest)
#include "HistoryModelTest.moc"
