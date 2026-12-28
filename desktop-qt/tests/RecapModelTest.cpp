#include "RecapModel.h"
#include "Library.h"
#include "FakeServer.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"

#include <QFile>
#include <QImage>
#include <QTemporaryDir>
#include <QUrlQuery>
#include <algorithm>

using namespace suslik::app;
using namespace testutil;
#define S QStringLiteral

namespace {
QByteArray ok(const QByteArray &body) { return "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + body; }

QByteArray story(const QByteArray &year) {
    return ok("{\"year\":" + year + R"(,"eligible":true,"totalHours":18.4,"totalDays":0.8,
          "movies":5,"episodes":12,"streak":3,"devices":null,"subtitleShare":0.25,
          "peers":[{"uid":null,"name":"private","avatar":"https://cdn.discordapp.com/avatars/1/a.png","watchedSec":7200}],
          "topTitles":[{"title":"A","posterPath":null},{"title":"B"},{"title":"C"}],
          "archetype":{"title":"Архетип","caption":"Подпись"}})");
}

struct Fixture {
    FakeServer server;
    ApiClient api{server.base()};
    CloudSync sync{api};
    Library library{api, sync};
    RecapModel model{library};
    QByteArray years = "[2026,2027,2026]";
    QByteArray shareResponse = ok("{\"ok\":true}");
    int slowYearMs = 0;

    explicit Fixture(bool windowOpen = true) {
        server.respond = [this, windowOpen](const FakeServer::Request &req) -> FakeServer::Response {
            const auto url = QUrl::fromEncoded(req.path);
            const auto path = url.path();
            if (path == S("/api/session"))
                return {ok(QByteArray(R"({"authenticated":true,"recap_enabled":true,"recap_window_open":)")
                           + (windowOpen ? "true" : "false") + R"(,"recap_share_targets":{"channel":true,"voice":true},
                                "user":{"id":"u_42","name":"Зритель","recap_opt_out":true}})")};
            if (path == S("/api/recap/years")) return {ok("{\"years\":" + years + "}")};
            if (path == S("/api/recap")) {
                const auto year = QUrlQuery(url).queryItemValue(S("year")).toLatin1();
                if (year == "2025") return {"HTTP/1.1 404 Not Found\r\n\r\n{}"};
                return {story(year), year == "2026" ? slowYearMs : 0};
            }
            if (path == S("/api/recap/opt-out")) return {ok(req.body)};
            if (path == S("/api/recap/history")) {
                years = "[]";
                return {"HTTP/1.1 204 No Content\r\n\r\n"};
            }
            if (path == S("/api/recap/share")) return {shareResponse};
            return {ok("{}")};
        };
        library.refresh();
    }

    qsizetype count(const QByteArray &prefix) const {
        return std::count_if(server.requests.cbegin(), server.requests.cend(), [&prefix](const auto &req) {
            return req.path.startsWith(prefix);
        });
    }

    const FakeServer::Request *find(const QByteArray &prefix) const {
        const auto it = std::find_if(server.requests.crbegin(), server.requests.crend(), [&prefix](const auto &req) {
            return req.path.startsWith(prefix);
        });
        return it == server.requests.crend() ? nullptr : &*it;
    }
};
}

class RecapModelTest : public QObject {
    Q_OBJECT
    QTemporaryDir m_dir;

private slots:
    void initTestCase() {
        QVERIFY(m_dir.isValid());
        qputenv("SUSLIK_APPDIR", m_dir.path().toUtf8());
        QFile strings(QFINDTESTDATA("../resources/strings/ru.json"));
        QVERIFY(strings.open(QIODevice::ReadOnly));
        Strings::load(strings.readAll());
    }

    void init() {
        Store::resetForTests();
        Store::setDirectory(m_dir.path());
    }

    void yearsAndLatestResponse() {
        Fixture f;
        QTRY_COMPARE(f.model.years(), (QVariantList{2027, 2026}));
        QVERIFY(f.model.available() && f.model.discordAccount() && f.model.optOut());
        QVERIFY(f.model.canShareChannel() && f.model.canShareVoice());
        QCOMPARE(f.model.latestYear(), 2027);
        const auto *years = f.find("/api/recap/years?");
        QVERIFY(years);
        QVERIFY(!QUrlQuery(QUrl::fromEncoded(years->path)).queryItemValue(S("fallbackTz")).isEmpty());

        f.slowYearMs = 400;
        int replies = 0;
        f.api.setHttpLog([&](const QString &, const QString &path, int, qint64, qint64, const QString &) {
            if (path == S("/api/recap")) ++replies;
        });
        f.model.loadYear(2026);
        QTRY_COMPARE(f.count("/api/recap?"), 1);
        f.model.loadYear(2027);
        QTRY_COMPARE(f.model.data().value(S("year")).toInt(), 2027);
        QTRY_COMPARE(replies, 2);
        QCOMPARE(f.model.selectedYear(), 2027);
        QCOMPARE(f.model.data().value(S("year")).toInt(), 2027);
        QCOMPARE(f.model.data().value(S("subtitlePercentText")).toString(), S("25%"));
        const auto peer = f.model.data().value(S("peers")).toList().first().toMap();
        QCOMPARE(peer.value(S("name")).toString(), S("Скрытый зритель"));
        QVERIFY(peer.value(S("avatar")).toString().isEmpty());

        f.model.loadYear(2025);
        QTRY_VERIFY(f.model.empty());
        QVERIFY(f.model.error().isEmpty());

        f.model.loadYear(2026);
        QTRY_COMPARE(f.count("/api/recap?"), 4);
        f.library.logout();
        QTRY_COMPARE(replies, 4);
        QVERIFY(!f.model.available() && !f.model.discordAccount() && !f.model.loading());
        QCOMPARE(f.model.selectedYear(), 0);
        QVERIFY(f.model.data().isEmpty() && f.model.years().isEmpty());
    }

    void privacyAndHistory() {
        Fixture f;
        QTRY_COMPARE(f.model.latestYear(), 2027);
        f.model.setCollecting(true);
        QTRY_VERIFY(!f.model.busyPrivacy());
        QVERIFY(!f.model.optOut());
        const auto *optOut = f.find("/api/recap/opt-out");
        QVERIFY(optOut);
        QCOMPARE(optOut->method, "POST");
        QCOMPARE(optOut->body, "{\"enabled\":false}");

        f.model.setCollecting(false);
        QTRY_VERIFY(!f.model.busyPrivacy());
        QVERIFY(f.model.optOut());
        QCOMPARE(f.find("/api/recap/opt-out")->body, "{\"enabled\":true}");

        f.model.open();
        QTRY_VERIFY(!f.model.data().isEmpty());
        f.model.deleteHistory();
        QTRY_COMPARE(f.count("/api/recap/years?"), 2);
        QTRY_VERIFY(f.model.empty());
        QVERIFY(!f.model.busyPrivacy() && !f.model.toastError());
        QCOMPARE(f.model.latestYear(), 0);
        QVERIFY(f.model.data().isEmpty());
        const auto *history = f.find("/api/recap/history");
        QVERIFY(history);
        QCOMPARE(history->method, "DELETE");
        QVERIFY(history->body.isEmpty());
    }

    void privacyOutsideSeason() {
        Fixture f(false);
        QTRY_VERIFY(f.model.discordAccount());
        QVERIFY(f.model.recapEnabled() && !f.model.available());
        f.model.open();
        f.model.setCollecting(true);
        QTRY_VERIFY(!f.model.busyPrivacy());
        QVERIFY(!f.model.optOut());
        f.model.deleteHistory();
        QTRY_VERIFY(!f.model.busyPrivacy());
        QVERIFY(!f.model.toastError());
        QCOMPARE(f.count("/api/recap/opt-out"), 1);
        QCOMPARE(f.count("/api/recap/history"), 1);
        QCOMPARE(f.count("/api/recap/years?"), 0);
    }

    void savesAndSharesPngWithoutImages() {
        Fixture f;
        QTRY_COMPARE(f.model.latestYear(), 2027);
        f.model.open();
        QTRY_VERIFY(!f.model.data().isEmpty());

        const QString path = m_dir.filePath(S("recap.png"));
        f.model.savePng(QUrl::fromLocalFile(path));
        QTRY_VERIFY(!f.model.exporting());
        QVERIFY(!f.model.toastError());
        QFile file(path);
        QVERIFY(file.open(QIODevice::ReadOnly));
        const auto png = file.readAll();
        QVERIFY(png.startsWith(QByteArray::fromHex("89504e470d0a1a0a")));
        QVERIFY(png.size() <= 2 * 1024 * 1024);
        QCOMPARE(QImage::fromData(png).size(), QSize(1080, 1920));
        QCOMPARE(f.count("/api/poster/img/"), 0);

        f.model.shareDiscord(false);
        QTRY_VERIFY(!f.model.exporting());
        QVERIFY(!f.model.toastError());
        auto *share = f.find("/api/recap/share?");
        QVERIFY(share);
        QCOMPARE(share->method, "POST");
        QCOMPARE(share->headers.value("content-type"), "image/png");
        QCOMPARE(share->body, png);
        QUrlQuery query(QUrl::fromEncoded(share->path));
        QCOMPARE(query.queryItemValue(S("year")), S("2027"));
        QVERIFY(!query.hasQueryItem(S("mode")));

        f.shareResponse = "HTTP/1.1 429 Too Many Requests\r\n\r\n{}";
        f.model.shareDiscord(true);
        QTRY_VERIFY(!f.model.exporting());
        QVERIFY(f.model.toastError());
        QCOMPARE(f.model.toast(), tx(S("recap.shareLimit")));
        share = f.find("/api/recap/share?");
        QVERIFY(share);
        query = QUrlQuery(QUrl::fromEncoded(share->path));
        QCOMPARE(query.queryItemValue(S("mode")), S("voice"));
    }
};
QTEST_MAIN(RecapModelTest)
#include "RecapModelTest.moc"
