#include "DownloadsModel.h"
#include "FakeServer.h"
#include "Library.h"
#include "LibraryPage.h"
#include "suslik/core/ApiClient.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"

#include <QTemporaryDir>
#include <QTest>
#include <atomic>

using namespace Qt::StringLiterals;
using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;

namespace {
QByteArray jsonResponse(const QByteArray &body, const QByteArray &status = "200 OK") {
    return "HTTP/1.1 " + status + "\r\nContent-Type: application/json\r\nContent-Length: " + QByteArray::number(body.size()) + "\r\n\r\n" + body;
}
} // namespace

class DownloadsModelTest : public QObject {
    Q_OBJECT

private slots:
    void finishedDownloadLeavesQueueAndAppearsInLibrary() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<bool> finished{false};
        FakeServer server;
        server.respond = [&finished](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads") {
                if (finished.load()) return FakeServer::Response{jsonResponse(R"({"downloads":[]})")};
                return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":501,"name":"Test.Movie.2026.1080p","statusCode":1,"status":"Downloading","size":1000,"downloaded":500,"downloadSpeed":100,"seeders":5}]})")};
            }
            if (req.path == "/api/library") {
                if (finished.load()) {
                    return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":501,"name":"Test.Movie.2026.1080p","status":"Ready","statusCode":4,"size":1000,"downloaded":1000,"mine":true,"files":[{"path":"Test.Movie.2026.1080p.mkv","size":1000}]}]})")};
                }
                return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":501,"name":"Test.Movie.2026.1080p","status":"Downloading","statusCode":1,"size":1000,"downloaded":500,"mine":true,"files":[]}]})")};
            }
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        LibraryPage page;
        page.setLibrary(&lib);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(lib.authenticated(), 1);
        QTRY_COMPARE(downloads.count(), 1);
        QTRY_COMPARE(page.total(), 0);

        finished.store(true);
        downloads.refresh();

        QTRY_COMPARE(downloads.count(), 0);
        QTRY_VERIFY(lib.item(501) != nullptr && lib.item(501)->m.ready());
        QTRY_COMPARE(page.total(), 1);
    }

    void retriesLibraryWhenFirstRefreshIsStale() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<bool> finished{false};
        std::atomic<int> staleAfterFinish{1};
        FakeServer server;
        server.respond = [&finished, &staleAfterFinish](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads") {
                if (finished.load()) return FakeServer::Response{jsonResponse(R"({"downloads":[]})")};
                return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":502,"name":"Stale.Movie.2026.1080p","statusCode":1,"status":"Downloading","size":1000,"downloaded":900,"downloadSpeed":100,"seeders":5}]})")};
            }
            if (req.path == "/api/library") {
                if (finished.load() && staleAfterFinish.fetch_sub(1) <= 0) {
                    return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":502,"name":"Stale.Movie.2026.1080p","status":"Ready","statusCode":4,"size":1000,"downloaded":1000,"mine":true,"files":[{"path":"Stale.Movie.2026.1080p.mkv","size":1000}]}]})")};
                }
                return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":502,"name":"Stale.Movie.2026.1080p","status":"Downloading","statusCode":1,"size":1000,"downloaded":900,"mine":true,"files":[]}]})")};
            }
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(lib.authenticated(), 1);
        QTRY_COMPARE(downloads.count(), 1);

        finished.store(true);
        downloads.refresh();

        QTRY_COMPARE(downloads.count(), 0);
        // Первый /api/library вернул устаревший statusCode=1; DownloadsModel должен сам повторить refresh.
        QTRY_VERIFY_WITH_TIMEOUT(lib.item(502) != nullptr && lib.item(502)->m.ready(), 6000);
        QCOMPARE(downloads.count(), 0);
    }

    void legacyServerPollsMagnetAndMovesFinishedToLibrary() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<bool> finished{false};
        FakeServer server;
        server.respond = [&finished](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads")
                return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
            if (req.path == "/api/magnets/601") {
                if (finished.load()) {
                    return FakeServer::Response{jsonResponse(R"({"id":601,"filename":"Legacy.Movie.2026.1080p.mkv","status":"Ready","statusCode":4,"size":1000,"downloaded":1000,"ready":true})")};
                }
                return FakeServer::Response{jsonResponse(R"({"id":601,"filename":"Legacy.Movie.2026.1080p.mkv","status":"Downloading","statusCode":1,"size":1000,"downloaded":400,"ready":false})")};
            }
            if (req.path == "/api/library") {
                if (finished.load()) {
                    return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":601,"name":"Legacy.Movie.2026.1080p","status":"Ready","statusCode":4,"size":1000,"downloaded":1000,"mine":true,"files":[{"path":"Legacy.Movie.2026.1080p.mkv","size":1000}]}]})")};
                }
                return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":601,"name":"Legacy.Movie.2026.1080p","status":"Downloading","statusCode":1,"size":1000,"downloaded":400,"mine":true,"files":[]}]})")};
            }
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(lib.authenticated(), 1);
        QTRY_VERIFY(downloads.legacy());
        QTRY_COMPARE(downloads.count(), 1);

        finished.store(true);
        downloads.refresh();

        QTRY_COMPARE(downloads.count(), 0);
        QTRY_VERIFY(lib.item(601) != nullptr && lib.item(601)->m.ready());
    }
};

QTEST_MAIN(DownloadsModelTest)
#include "DownloadsModelTest.moc"
