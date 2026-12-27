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
