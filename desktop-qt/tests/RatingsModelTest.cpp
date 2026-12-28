#include "FakeServer.h"
#include "RatingsModel.h"

#include <QJsonDocument>

using namespace Qt::StringLiterals;
using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

class RatingsModelTest : public QObject {
    Q_OBJECT

private slots:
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
