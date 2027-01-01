#include "AppDir.h"
#include "DownloadsModel.h"
#include "FakeServer.h"
#include "Library.h"
#include "LibraryPage.h"
#include "suslik/core/ApiClient.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"

#include <QFile>
#include <QScopeGuard>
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
    QTemporaryDir m_appDir;

private slots:
    void seriesBadgeCountsVersionsOfTheSameSeason_data() {
        QTest::addColumn<QByteArray>("secondSeason");
        QTest::addColumn<QByteArray>("thirdSeason");
        QTest::addColumn<QString>("badge");
        QTest::newRow("separate seasons") << QByteArray("02") << QByteArray("03") << QString();
        QTest::newRow("alternate quality") << QByteArray("01") << QByteArray("01") << u"3 версии"_s;
        QTest::newRow("two versions of the first season") << QByteArray("01") << QByteArray("02") << u"2 версии"_s;
        QTest::newRow("two versions of a later season") << QByteArray("02") << QByteArray("02") << u"2 версии"_s;
    }

    void seriesBadgeCountsVersionsOfTheSameSeason() {
        QFETCH(QByteArray, secondSeason);
        QFETCH(QByteArray, thirdSeason);
        QFETCH(QString, badge);

        QVERIFY(m_appDir.isValid());
        qputenv("SUSLIK_APPDIR", m_appDir.path().toUtf8());
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        Store::setDirectory(dir.path());
        const auto resetStore = qScopeGuard([] { Store::resetForTests(); });
        QFile strings(QFINDTESTDATA("../resources/strings/ru.json"));
        QVERIFY(strings.open(QIODevice::ReadOnly));
        Strings::load(strings.readAll());
        const auto resetStrings = qScopeGuard([] { Strings::load({}); });

        QByteArray snapshot = R"({"magnets":[
            {"id":1,"name":"Show.S01.2160p","statusCode":4,"files":[{"path":"Show.S01E01.mkv"},{"path":"Show.S01E02.mkv"}]},
            {"id":2,"name":"Show.SXX.1080p","statusCode":4,"files":[{"path":"Show.SXXE01.mkv"},{"path":"Show.SXXE02.mkv"}]},
            {"id":3,"name":"Show.SYY.720p","statusCode":4,"files":[{"path":"Show.SYYE01.mkv"},{"path":"Show.SYYE02.mkv"}]}
        ]})";
        snapshot.replace("XX", secondSeason).replace("YY", thirdSeason);
        QFile file(AppDir::file(u"library.json"_s));
        QVERIFY(file.open(QIODevice::WriteOnly));
        QCOMPARE(file.write(snapshot), snapshot.size());
        file.close();
        const auto removeSnapshot = qScopeGuard([&file] { file.remove(); });

        FakeServer server;
        server.respond = [&snapshot](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/library")
                return FakeServer::Response{jsonResponse(snapshot)};
            if (req.path.startsWith("/api/tags"))
                return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };
        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        LibraryPage page;
        page.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(page.total(), 1);
        const auto *tiles = page.tiles();
        const auto tile = tiles->data(tiles->index(0, 0), Qt::UserRole + 1).toMap();
        QCOMPARE(tile.value(u"releaseBadge"_s).toString(), badge);
    }

    void overlappingRefreshesApplyTheInFlightSnapshot() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        int requests = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads") {
                ++requests;
                return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":501,"name":"Slow.Movie.mkv","statusCode":1}]})"), 200};
            }
            if (req.path == "/api/library") return FakeServer::Response{jsonResponse(R"({"magnets":[]})")};
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(requests, 1);
        QVERIFY(!downloads.loaded());
        downloads.refresh();
        downloads.refresh();
        QTRY_COMPARE(downloads.count(), 1);
        QVERIFY(downloads.loaded());
        QCOMPARE(requests, 1);
    }

    void newSubmissionDiscardsAnOlderSnapshot() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        int requests = 0;
        FakeServer server;
        server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads") {
                if (++requests <= 2)
                    return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":501,"name":"Film.mkv","statusCode":15}]})"), requests == 1 ? 0 : 350};
                return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":501,"name":"Film.mkv","statusCode":1}]})"), 350};
            }
            if (req.path == "/api/library") return FakeServer::Response{jsonResponse(R"({"magnets":[]})")};
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        const auto state = [&] {
            return downloads.data(downloads.index(0), Qt::UserRole + 1).toMap().value("state").toString();
        };
        QTRY_COMPARE(state(), "noSeeds"_L1);
        downloads.refresh();
        QTRY_COMPARE(requests, 2);
        downloads.track(501, "Film.mkv"_L1);
        QCOMPARE(state(), "queued"_L1);
        QTRY_COMPARE_WITH_TIMEOUT(requests, 3, 2000);
        QCOMPARE(state(), "queued"_L1);
        QTRY_COMPARE(state(), "active"_L1);
    }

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

    void legacyRefreshQueuesRepollWhileMagnetRequestInFlight() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<bool> finished{false};
        std::atomic<int> magnetCalls{0};
        FakeServer server;
        server.respond = [&finished, &magnetCalls](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads")
                return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found"), 80};
            if (req.path == "/api/magnets/602") {
                const int call = ++magnetCalls;
                if (finished.load()) {
                    return FakeServer::Response{jsonResponse(R"({"id":602,"filename":"Legacy.Race.2026.1080p.mkv","status":"Ready","statusCode":4,"size":1000,"downloaded":1000,"ready":true})")};
                }
                return FakeServer::Response{jsonResponse(R"({"id":602,"filename":"Legacy.Race.2026.1080p.mkv","status":"Downloading","statusCode":1,"size":1000,"downloaded":400,"ready":false})"), call == 1 ? 200 : 0};
            }
            if (req.path == "/api/library") {
                if (finished.load()) {
                    return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":602,"name":"Legacy.Race.2026.1080p","status":"Ready","statusCode":4,"size":1000,"downloaded":1000,"mine":true,"files":[{"path":"Legacy.Race.2026.1080p.mkv","size":1000}]}]})")};
                }
                return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":602,"name":"Legacy.Race.2026.1080p","status":"Downloading","statusCode":1,"size":1000,"downloaded":400,"mine":true,"files":[]}]})")};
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
        QTRY_VERIFY(magnetCalls.load() >= 1);

        // Первый запрос /api/magnets/602 ещё в полёте (delay 200 мс); refresh() должен поставить повторный опрос.
        finished.store(true);
        downloads.refresh();

        QTRY_COMPARE(downloads.count(), 0);
        QTRY_VERIFY(lib.item(602) != nullptr && lib.item(602)->m.ready());
    }

    void sharedDownloadCanBeRemovedFromPersonalQueue() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<int> postCount{0};
        std::atomic<int> cancelCount{0};
        FakeServer server;
        server.respond = [&postCount, &cancelCount](const FakeServer::Request &req) {
            if (req.method == "POST" && req.path.startsWith("/api/downloads/")) ++postCount;
            if (req.method == "POST" && req.path == "/api/downloads/701/cancel") {
                ++cancelCount;
                return FakeServer::Response{jsonResponse(R"({"ok":true,"id":701})")};
            }
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_2","name":"Guest","role":"user"}})")};
            if (req.path == "/api/downloads") {
                if (cancelCount.load() > 0) return FakeServer::Response{jsonResponse(R"({"downloads":[]})")};
                return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":701,"name":"Shared.Movie.2026.1080p","statusCode":15,"status":"No seeds","size":1000,"downloaded":100,"canManage":false}]})")};
            }
            if (req.path == "/api/library")
                return FakeServer::Response{jsonResponse(R"({"magnets":[]})")};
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
        const QVariantMap job = downloads.data(downloads.index(0), Qt::UserRole + 1).toMap();
        QCOMPARE(job.value(u"canCancel"_s).toBool(), true);
        QCOMPARE(job.value(u"canRetry"_s).toBool(), false);

        downloads.retry(701);
        downloads.cancel(701);
        QTRY_COMPARE(downloads.count(), 0);
        QCOMPARE(cancelCount.load(), 1);
        QCOMPARE(postCount.load(), 1);
    }

    void magnetRemovedImmediatelyDropsOnlyTheCancelledDownload() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        FakeServer server;
        server.respond = [](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester"}})")};
            if (req.path == "/api/downloads")
                return FakeServer::Response{jsonResponse(R"({"downloads":[
                    {"id":702,"name":"Cancelled.mkv","statusCode":1},
                    {"id":703,"name":"Other.mkv","statusCode":1}
                ]})")};
            return FakeServer::Response{jsonResponse(R"({})")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(downloads.count(), 2);
        lib.noteMagnetRemoved(702);
        QCOMPARE(downloads.count(), 1);
        QCOMPARE(downloads.data(downloads.index(0), Qt::UserRole + 1).toMap().value("id").toLongLong(), qint64(703));
    }

    void externallyCancelledDownloadStopsPollingLibrary() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<bool> cancelled{false};
        std::atomic<int> libraryCallsAfterCancel{0};
        FakeServer server;
        server.respond = [&cancelled, &libraryCallsAfterCancel](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/downloads") {
                if (cancelled.load()) return FakeServer::Response{jsonResponse(R"({"downloads":[]})")};
                return FakeServer::Response{jsonResponse(R"({"downloads":[{"id":702,"name":"Cancelled.Movie.2026.1080p","statusCode":1,"status":"Downloading","size":1000,"downloaded":200}]})")};
            }
            if (req.path == "/api/library") {
                if (cancelled.load()) {
                    ++libraryCallsAfterCancel;
                    return FakeServer::Response{jsonResponse(R"({"magnets":[]})")};
                }
                return FakeServer::Response{jsonResponse(R"({"magnets":[{"id":702,"name":"Cancelled.Movie.2026.1080p","status":"Downloading","statusCode":1,"size":1000,"downloaded":200,"mine":true,"files":[]}]})")};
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
        QTRY_VERIFY(lib.item(702) != nullptr);

        cancelled.store(true);
        downloads.refresh();

        QTRY_COMPARE(downloads.count(), 0);
        QTRY_COMPARE(libraryCallsAfterCancel.load(), 1);
        QTest::qWait(3200);
        QCOMPARE(libraryCallsAfterCancel.load(), 1);
    }

    void reentrantRefreshInWaiterDoesNotDoubleLoadLibrary() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        std::atomic<int> libraryCalls{0};
        FakeServer server;
        server.respond = [&libraryCalls](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester","role":"user"}})")};
            if (req.path == "/api/library") {
                ++libraryCalls;
                return FakeServer::Response{jsonResponse(R"({"magnets":[]})")};
            }
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        lib.start();
        QTRY_COMPARE(lib.authenticated(), 1);
        QTRY_VERIFY(!lib.loading());

        const int before = libraryCalls.load();
        bool waiterRan = false;
        lib.refreshThen([&lib, &waiterRan] {
            waiterRan = true;
            lib.refresh();
        });
        // Ставим m_refreshQueued = true, пока первый запрос в полёте
        lib.refresh();

        QTRY_VERIFY(waiterRan);
        QTRY_VERIFY(!lib.loading());
        QTest::qWait(100);
        // Первый refresh + один повторный (а не два параллельных)
        QCOMPARE(libraryCalls.load() - before, 2);
    }

    void statusTextAndSpeedOverrideQueuedStatusCode() {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        qputenv("SUSLIK_APPDIR", dir.path().toUtf8());
        Store::setDirectory(dir.path());

        FakeServer server;
        server.respond = [](const FakeServer::Request &req) {
            if (req.path == "/api/session")
                return FakeServer::Response{jsonResponse(R"({"authenticated":true,"user":{"id":"u_1","name":"Tester"}})")};
            if (req.path == "/api/downloads")
                return FakeServer::Response{jsonResponse(R"({"downloads":[
                    {"id":805,"name":"Downloading.ZeroCode.mkv","statusCode":0,"status":"Downloading","size":1000,"downloaded":250},
                    {"id":804,"name":"Downloading.NoSeeds.mkv","statusCode":0,"status":"Downloading","seeders":0,"downloadSpeed":0},
                    {"id":803,"name":"Speed.ZeroCode.mkv","statusCode":0,"status":"","downloadSpeed":1024},
                    {"id":802,"name":"Finishing.ZeroCode.mkv","statusCode":0,"status":"Compressing / Moving"},
                    {"id":801,"name":"Queued.ZeroCode.mkv","statusCode":0,"status":"In Queue"}
                ]})")};
            if (req.path == "/api/library") return FakeServer::Response{jsonResponse(R"({"magnets":[]})")};
            if (req.path.startsWith("/api/tags")) return FakeServer::Response{jsonResponse(R"({"tags":{},"profiles":{}})")};
            return FakeServer::Response{jsonResponse(R"({"error":"not found"})", "404 Not Found")};
        };

        ApiClient api(server.base());
        CloudSync sync(api);
        Library lib(api, sync);
        DownloadsModel downloads;
        downloads.setLibrary(&lib);
        lib.start();

        QTRY_COMPARE(downloads.count(), 5);
        const auto stateAt = [&](int row) {
            return downloads.data(downloads.index(row), Qt::UserRole + 1).toMap().value("state").toString();
        };
        QCOMPARE(stateAt(0), "active"_L1);
        QCOMPARE(stateAt(1), "searching"_L1);
        QCOMPARE(stateAt(2), "active"_L1);
        QCOMPARE(stateAt(3), "finishing"_L1);
        QCOMPARE(stateAt(4), "queued"_L1);
    }
};

QTEST_MAIN(DownloadsModelTest)
#include "DownloadsModelTest.moc"
