#include "FakeServer.h"
#include "AppDir.h"
#include "Library.h"
#include "PlayModel.h"
#include "party/Party.h"
#include "party/PartySync.h"
#include "player/PlayerLog.h"
#include "player/PlayerModel.h"
#include "suslik/core/CloudSync.h"
#include "suslik/core/Store.h"
#include "suslik/core/Strings.h"
#include "suslik/core/UrlCoding.h"

#include <QElapsedTimer>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QScopeGuard>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QUrlQuery>
#include <algorithm>

using namespace suslik::app;
using namespace suslik::core;
using testutil::FakeServer;
using State = PlayerModel::QueueState;

namespace {
QString episode(int n) { return QStringLiteral("Series.S01E%1.mkv").arg(n, 2, 10, QLatin1Char('0')); }
QString key(int n, int magnet = 80) { return QString::number(magnet) + QLatin1Char('|') + episode(n); }
QString link(int n, int magnet = 80) { return QStringLiteral("https://alldebrid.com/f/%1-%2").arg(magnet).arg(n); }

FakeServer::Response json(const QJsonObject &body, int status = 200, int delay = 0) {
    return {"HTTP/1.1 " + QByteArray::number(status) + " Status\r\nContent-Type: application/json\r\n\r\n" +
        QJsonDocument(body).toJson(QJsonDocument::Compact), delay};
}

QJsonObject room(int ep) {
    return {{"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
        {"file", QJsonObject{{"key", key(ep)}, {"title", episode(ep)}}}};
}

struct Fixture {
    FakeServer server;
    ApiClient api{server.base()};
    CloudSync sync{api};
    Library library{api, sync};
    PlayModel play;
    PlayerModel player;
    int postDelay = 0;
    int m3uDelay = 0;
    int postStatus = 200;
    int m3uStatus = 200;
    QList<int> m3uOrder{1, 2, 3};
    int hostEpisode = 1;
    bool expired = false;
    int episodeCount = 3;
    QString seriesRelease = QStringLiteral("Series");

    Fixture() {
        play.setLibrary(&library);
        player.setLibrary(&library);
        server.respond = [this](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                QJsonArray magnets;
                for (const int id : {80, 81}) {
                    QJsonArray files;
                    for (int n = 1; n <= episodeCount; ++n)
                        files.append(QJsonObject{{"type", "file"}, {"path", episode(n)}, {"name", episode(n)},
                            {"size", 600000000}, {"sourceLink", link(n, id)}});
                    magnets.append(QJsonObject{{"id", id}, {"name", id == 80 ? seriesRelease : QStringLiteral("Another series")},
                        {"statusCode", 4}, {"files", files}});
                }
                return json({{"magnets", magnets}});
            }
            if (req.path == "/api/file/mirror-urls")
                return json({{"url", server.base() + "/current.iso"}});
            if (req.path.startsWith("/api/file/mirror-url?"))
                return json({{"url", server.base() + "/renewed.iso"}});
            if (req.path == "/api/playlist") {
                const int magnet = QJsonDocument::fromJson(req.body).object().value("magnetId").toInt();
                if (postStatus != 200 && magnet == 80)
                    return json({{"error", "queue unavailable; sig=private&token=private"}}, postStatus, postDelay);
                return json({{"url", server.base() + QStringLiteral("/playlist/%1.m3u").arg(magnet)}}, 200, magnet == 80 ? postDelay : 0);
            }
            if (req.path.startsWith("/playlist/")) {
                const int magnet = req.path.mid(10, 2).toInt();
                QByteArray body = "\xEF\xBB\xBF#EXTM3U\r\n";
                for (int n : m3uOrder) {
                    const QByteArray exp = expired && n == 2 ? "&exp=1" : "";
                    body += "#EXTINF:-1,Episode " + QByteArray::number(n) + "\r\n" + server.base().toUtf8() +
                        "/queued.iso?link=" + QUrl::toPercentEncoding(link(n, magnet)) + exp + "\r\n";
                }
                return FakeServer::Response{"HTTP/1.1 " + QByteArray::number(m3uStatus) +
                    " Status\r\nContent-Type: audio/x-mpegurl\r\n\r\n" + body, magnet == 80 ? m3uDelay : 0};
            }
            if (req.path.contains("/123456/join"))
                return json({{"room", room(1)}, {"member", QJsonObject{{"id", "guest"}}}});
            if (req.path.contains("/123456/events?")) {
                auto snapshot = room(hostEpisode);
                snapshot.insert("state", QJsonObject{{"playing", true}, {"seq", 1}});
                const QJsonObject event{{"event", "state_changed"}, {"data", snapshot}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(event).toJson(QJsonDocument::Compact) + "\n\n", 50};
            }
            if (req.path.endsWith("/123456")) return json({{"room", room(1)}});
            return json({});
        };
        library.refresh();
    }

    ~Fixture() { player.close(); player.finishClose(); }

    int count(const QByteArray &prefix) const {
        return int(std::count_if(server.requests.cbegin(), server.requests.cend(),
            [&prefix](const FakeServer::Request &r) { return r.path.startsWith(prefix); }));
    }
};
} // namespace

class PlayerPlaylistTest : public QObject {
    Q_OBJECT
    QTemporaryDir directory;

private slots:
    void ratingPromptCountsFourTimesPlaybackButSkipsJumps() {
        PlayerModel player;
        player.m_req.watchKeys = {QStringLiteral("80|Film.mkv")};
        player.m_index = 0;
        player.m_rate = 4;
        player.observeRatePlayback(0, 1000, true);
        player.observeRatePlayback(4000, 2000, true);
        player.observeRatePlayback(8000, 3000, true);
        player.observeRatePlayback(28000, 4000, true);
        QCOMPARE(player.m_ratePlayedMs, 8000);
    }

    void initTestCase() {
        QVERIFY(directory.isValid());
        qputenv("SUSLIK_APPDIR", directory.path().toUtf8());
        qputenv("TEMP", directory.path().toUtf8());
        qputenv("TMP", directory.path().toUtf8());
        Store::setDirectory(directory.path());
    }

    void movieHeadingUsesAcceptedAiOrExactTmdbTitle() {
        Fixture f;
        const auto responses = f.server.respond;
        const QString russian = QStringLiteral("Русское название");
        const QString remake = QStringLiteral("Название ремейка");
        const QString original = QStringLiteral("Original title");
        const QString accepted = QStringLiteral("Принятое название");
        const QString release = QStringLiteral("Release title");
        const QString path = release + QStringLiteral(".mkv");
        f.server.respond = [responses, russian, remake, original, accepted, release, path](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                QJsonArray magnets;
                for (int id = 101; id <= 104; ++id) {
                    const QJsonObject file{{"type", "file"}, {"path", path}, {"name", path},
                        {"size", 600000000}, {"sourceLink", link(1, id)}};
                    QJsonObject magnet{{"id", id}, {"name", release}, {"statusCode", 4},
                        {"tid", QStringLiteral("tmdb:movie:%1").arg(id)}, {"files", QJsonArray{file}}};
                    if (id == 104) magnet.insert("aiTitle", QJsonObject{{"base", accepted}, {"status", "accepted"}});
                    magnets.append(magnet);
                }
                return json({{"magnets", magnets}});
            }
            if (req.path.startsWith("/api/poster?hero=1")) {
                const QUrlQuery query(QUrl::fromEncoded(req.path));
                const QString tid = query.queryItemValue(QStringLiteral("tid"), QUrl::FullyDecoded);
                const int id = tid.section(QLatin1Char(':'), -1).toInt();
                return json({{"tid", tid}, {"overview", "Description"}, {"title", "Search title"},
                    {"title_ru", id == 101 || id == 104 ? russian : QString()},
                    {"original", id != 103 ? original : QString()}});
            }
            if (req.path.startsWith("/api/poster?q=")) return json({{"title_ru", remake}});
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(104));
        QVERIFY(f.library.item(104)->m.acceptedAi());
        QCOMPARE(f.library.item(104)->baseTitle, accepted);

        QVERIFY(f.library.item(102));
        QVERIFY(f.library.item(103));
        const auto queries = f.library.item(102)->posterQueries;
        QVERIFY(!queries.isEmpty());
        QCOMPARE(f.library.item(103)->posterQueries, queries);
        f.library.posterPath(queries, 102);
        f.library.posterPath(queries, 103);
        QTRY_COMPARE(f.library.titleOf(*f.library.item(102)), remake);
        QTRY_COMPARE(f.library.titleOf(*f.library.item(103)), remake);

        const QList<QString> expectedTitles{russian, original, release, accepted};
        for (int id = 101; id <= 104; ++id) {
            f.play.load(id, path);
            QTRY_COMPARE(f.play.overview(), QStringLiteral("Description"));
            const QString &expected = expectedTitles[id - 101];
            QCOMPARE(f.play.heading(), expected);
            f.player.m_req.magnetId = id;
            f.player.m_title = release;
            emit f.player.entryChanged();
            QCOMPARE(f.player.heading(), expected);
        }
    }

    void playerHeadingKeepsEpisodeNumberWhenMetadataOrQueueChanges_data() {
        QTest::addColumn<QString>("base");
        QTest::addColumn<QString>("suffix");
        QTest::newRow("hyphen") << QStringLiteral("Ayda!") << QStringLiteral(" - S01");
        QTest::newRow("em dash") << QStringLiteral("Other series") << QStringLiteral(" — Сезон 1");
    }

    void playerHeadingKeepsEpisodeNumberWhenMetadataOrQueueChanges() {
        QFETCH(QString, base);
        QFETCH(QString, suffix);
        Fixture f;
        f.seriesRelease = base + suffix;
        const auto responses = f.server.respond;
        const QString localized = QStringLiteral("Айда!");
        f.server.respond = [responses, localized](const FakeServer::Request &req) {
            if (req.path.startsWith("/api/poster?hero=1"))
                return json({{"type", "tv"}, {"title_ru", localized}}, 200, 1200);
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(2));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QCOMPARE(f.player.heading(), base + QStringLiteral(" • S01E02  ·  2/3"));
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        QSignalSpy headingChanges(&f.player, &PlayerModel::headingChanged);
        QSignalSpy entryChanges(&f.player, &PlayerModel::entryChanged);
        f.library.heroReady();
        QCOMPARE(headingChanges.size(), 0);
        QCOMPARE(entryChanges.size(), 0);
        QTRY_COMPARE(f.player.heading(), localized + QStringLiteral(" • S01E02  ·  2/3"));
        QCOMPARE(headingChanges.size(), 1);
        QCOMPARE(entryChanges.size(), 0);
        f.library.heroReady();
        QCOMPARE(headingChanges.size(), 1);
        QCOMPARE(entryChanges.size(), 0);

        f.player.playEntry(0);
        QCOMPARE(f.player.heading(), localized + QStringLiteral(" • S01E01  ·  1/3"));
    }

    void activeVariantUsesActualLengthAfterSwitch() {
        Fixture f;
        const auto responses = f.server.respond;
        f.server.respond = [responses](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                const QJsonObject ai{{"base", "Film"}, {"status", "accepted"}, {"canonical_id", "m:film"}};
                const QJsonArray magnets{
                    QJsonObject{{"id", 80}, {"name", "Film 1080p"}, {"statusCode", 4}, {"tid", "magnet:80"}, {"aiTitle", ai},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", "Film.mkv"}, {"name", "Film.mkv"},
                            {"size", 600000000}, {"sourceLink", link(1, 80)}}}}},
                    QJsonObject{{"id", 81}, {"name", "Film 4K"}, {"statusCode", 4}, {"tid", "magnet:81"}, {"aiTitle", ai},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", "Film.4K.mkv"}, {"name", "Film.4K.mkv"},
                            {"size", 1200000000}, {"sourceLink", link(1, 81)}}}}}
                };
                return json({{"magnets", magnets}});
            }
            return responses(req);
        };
        f.library.refresh();
        QTRY_VERIFY(f.library.item(80) && f.library.item(81));
        f.sync.setUserId(QStringLiteral("u_9"));
        auto &player = f.player;
        const QString longer = QStringLiteral("80|Film.mkv");
        const QString shorter = QStringLiteral("81|Film.4K.mkv");
        player.m_canonicalId = QStringLiteral("m:film");
        player.m_req.watchKeys = {longer};
        player.m_activeVariantKey = shorter;
        player.savePos(100'000, 2'400'000);
        player.m_req.watchKeys = {shorter};
        player.m_activeVariantKey = longer;
        player.savePos(2'400'000, 2'700'000);

        const auto info = f.library.watchInfo(longer);
        QVERIFY(info.has_value());
        QCOMPARE(info->len, 2'700'000);
        QCOMPARE(info->pos, 2'400'000);
        QVERIFY(!info->watched());
        const auto mirrored = f.library.watchInfo(shorter);
        QVERIFY(mirrored.has_value());
        QCOMPARE(mirrored->len, 2'400'000);
        QVERIFY(mirrored->watched());
        player.m_index = 0;
        QCOMPARE(player.savedPos(0), 2'400'000);

        f.library.noteWatch(shorter, 0, mirrored->len, std::nullopt, mirrored->at + 1);
        QCOMPARE(player.savedPos(0), 0);
    }

    void ratingPromptAfterPlayback_data() {
        QTest::addColumn<qint64>("position");
        QTest::addColumn<int>("playedSeconds");
        QTest::addColumn<bool>("series");
        QTest::addColumn<bool>("shared");
        QTest::addColumn<int>("prompts");
        QTest::newRow("movie 90 percent") << qint64(2'160'000) << 121 << false << false << 1;
        QTest::newRow("movie credits before 90 percent") << qint64(2'130'000) << 121 << false << false << 1;
        QTest::newRow("series needs 90 percent or at most two minutes") << qint64(2'130'000) << 121 << true << false << 0;
        QTest::newRow("seek to credits") << qint64(2'320'000) << 5 << false << false << 0;
        QTest::newRow("shared password") << qint64(2'320'000) << 121 << false << true << 0;
    }

    void ratingPromptAfterPlayback() {
        QFETCH(qint64, position);
        QFETCH(int, playedSeconds);
        QFETCH(bool, series);
        QFETCH(bool, shared);
        QFETCH(int, prompts);
        Fixture f;
        f.sync.setUserId(shared ? QStringLiteral("shared") : QStringLiteral("u_9"));
        auto &player = f.player;
        player.m_req.watchKeys = {QStringLiteral("80|Film.mkv")};
        player.m_req.tid = series ? QStringLiteral("tmdb:tv:9") : QStringLiteral("tmdb:movie:9");
        player.m_req.series = series;
        QSignalSpy prompt(&player, &PlayerModel::ratePromptRequested);
        for (int i = 0; i <= playedSeconds; ++i)
            player.observeRatePlayback(position - (playedSeconds - i) * 1000, 1000 + i * 1000, true);
        player.savePos(position, 2'400'000);
        // Switching variants reuses the watch key and does not request another prompt.
        player.m_activeVariantKey = QStringLiteral("81|Film.4K.mkv");
        player.savePos(position, 2'400'000);
        player.m_activeVariantKey.clear();
        player.savePos(position, 2'400'000);
        QCOMPARE(prompt.size(), 0);
        player.m_closing = true;
        player.finishClose();
        player.finishClose();
        QCOMPARE(prompt.size(), prompts);
    }

    void roomWatchNotesIncludeUnratedMembersAndActivityWatchers() {
        QFile strings(QFINDTESTDATA("../resources/strings/ru.json"));
        QVERIFY(strings.open(QIODevice::ReadOnly));
        Strings::load(strings.readAll());
        const auto restoreStrings = qScopeGuard([] { Strings::load({}); });
        Fixture f;
        Party party(f.api);
        auto snapshot = room(1);
        snapshot.insert("members", QJsonArray{QJsonObject{{"key", "bob-device"}, {"id", "u_20"}, {"name", "Bob"}}});
        const QJsonObject bob{{"id", "u_20"}, {"name", "Bob"}, {"watched", true}, {"score", QJsonValue::Null}};
        const QJsonObject watcher{{"id", "u_21"}, {"name", "Discord viewer"}, {"watched", true}, {"score", 8}};
        const QJsonArray viewers{bob, watcher};
        snapshot.insert("watch_activity", QJsonObject{
            {"current", QJsonObject{{"key", key(1)}, {"viewers", viewers}}},
            {"candidates", QJsonArray{QJsonObject{{"key", key(2)}, {"name", "Next"}, {"viewers", viewers}}}}
        });
        f.server.respond = [snapshot](const FakeServer::Request &req) {
            if (req.path.endsWith("/123456/join"))
                return json({{"room", snapshot}, {"member", QJsonObject{{"id", "host"}}}});
            return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
        };
        party.join(QStringLiteral("123456"));
        QTRY_COMPARE(party.members().size(), 1);
        const auto member = party.members().first().toMap();
        QVERIFY(member.value(QStringLiteral("watched")).toBool());
        QCOMPARE(member.value(QStringLiteral("score")).toInt(), 0);
        const auto current = party.currentWatchNotes();
        QVERIFY(current.contains(QStringLiteral("Bob")));
        QVERIFY(current.contains(QStringLiteral("Discord viewer")));
        QVERIFY(current.contains(QStringLiteral("8/10")));
        QCOMPARE(party.queueEntries().first().toMap().value(QStringLiteral("watchNotes")).toString(), current);
    }

    void playbackControllerUsesTrimmedHostName() {
        Fixture f;
        Party party(f.api);
        const auto fallback = tx(QStringLiteral("party.room_host_only"));
        QCOMPARE(party.playbackController({}), fallback);
        QCOMPARE(party.playbackController(QStringLiteral(" \t\n ")), fallback);
        QCOMPARE(party.playbackController(QStringLiteral("  Анна  ")),
                 tx(QStringLiteral("party.room_controls")) + QStringLiteral(" Анна"));
    }

    void roomCardSelectsEpisodeWithoutPreparingPlayback() {
        Fixture f;
        Party party(f.api);
        const auto responses = f.server.respond;
        QJsonArray actions;
        f.server.respond = [&actions, responses](const FakeServer::Request &req) {
            if (req.path.endsWith("/123456/join"))
                return json({{"room", room(1)}, {"member", QJsonObject{{"id", "host"}}}});
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path == "/api/file/mirror-urls") return json({{"error", "mirror unavailable"}}, 503);
            if (req.path.endsWith("/123456/action")) {
                const auto action = QJsonDocument::fromJson(req.body).object();
                actions.append(action);
                auto snapshot = room(2);
                snapshot.insert("file", action.value("file"));
                snapshot.insert("state", QJsonObject{{"playing", false}, {"seq", 1}});
                return json({{"room", snapshot}});
            }
            return responses(req);
        };
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.isHost());
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(2));
        QTRY_VERIFY(!f.play.loading());
        QVERIFY(!f.play.canWatch());
        QVERIFY(f.play.canSelectFilm());
        QSignalSpy playback(&f.play, &PlayModel::playRequested);
        QVERIFY(f.play.selectFilm());
        QTRY_COMPARE(party.fileKey(), key(2));
        QVERIFY(!party.playing());
        QCOMPARE(playback.size(), 0);
        QCOMPARE(actions.size(), 1);
        const auto action = actions.at(0).toObject();
        QCOMPARE(action.value("type").toString(), QStringLiteral("change_file"));
        QCOMPARE(action.value("pos").toDouble(), 0.0);
        const auto file = action.value("file").toObject();
        QCOMPARE(file.value("key").toString(), key(2));
        QCOMPARE(file.value("variants").toArray().at(0).toObject().value("key").toString(), key(2));
        QVERIFY(!party.takeStartedByMe(key(2)));
        party.startCurrentFilm();
        QVERIFY(party.takeStartedByMe(key(2)));
    }

    void canonicalIdRequiresAcceptedAiForAnIndividualWork_data() {
        QTest::addColumn<QString>("status");
        QTest::addColumn<bool>("collection");
        QTest::addColumn<QString>("expected");
        QTest::newRow("accepted movie") << QStringLiteral("accepted") << false << QStringLiteral("m:film");
        QTest::newRow("suggested movie") << QStringLiteral("suggested") << false << QString();
        QTest::newRow("rejected movie") << QStringLiteral("rejected") << false << QString();
        QTest::newRow("accepted collection") << QStringLiteral("accepted") << true << QString();
    }

    void canonicalIdRequiresAcceptedAiForAnIndividualWork() {
        QFETCH(QString, status);
        QFETCH(bool, collection);
        QFETCH(QString, expected);
        QJsonArray actions;
        Fixture f;
        Party party(f.api);
        const auto responses = f.server.respond;
        const auto path = QStringLiteral("Film.mkv");
        f.server.respond = [&actions, responses, path, status, collection](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                QJsonArray files{QJsonObject{{"path", path}, {"name", path},
                    {"size", 600000000}, {"sourceLink", link(1)}}};
                if (collection) files.append(QJsonObject{{"path", "Other.mkv"}, {"name", "Other.mkv"},
                    {"size", 600000000}, {"sourceLink", link(2)}});
                const QJsonObject ai{{"base", "Film"}, {"status", status},
                    {"kind", collection ? "collection" : "movie"}, {"canonical_id", "m:film"}};
                const QJsonObject magnet{{"id", 80}, {"name", "Film"}, {"statusCode", 4},
                    {"files", files}, {"aiTitle", ai}};
                return json({{"magnets", QJsonArray{magnet}}});
            }
            if (req.path.endsWith("/123456/join"))
                return json({{"room", room(1)}, {"member", QJsonObject{{"id", "host"}}}});
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path.endsWith("/123456/action")) {
                actions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, path);
        QTRY_VERIFY(f.play.canWatch());
        QCOMPARE(f.play.kind(), collection ? 2 : 0);
        f.play.play();
        QCOMPARE(f.play.request().canonicalId.value_or(QString()), expected);

        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.isHost());
        QVERIFY(f.play.selectFilm());
        f.play.suggestFilm();
        QTRY_COMPARE(actions.size(), 2);
        QCOMPARE(actions.at(0).toObject().value("type").toString(), QStringLiteral("change_file"));
        QCOMPARE(actions.at(1).toObject().value("type").toString(), QStringLiteral("suggest"));
        for (const auto &action : actions) {
            const auto file = action.toObject().value("file").toObject();
            QCOMPARE(file.value("key").toString(), QStringLiteral("80|Film.mkv"));
            QCOMPARE(file.contains("canonical_id"), !expected.isEmpty());
            QCOMPARE(file.value("canonical_id").toString(), expected);
        }
    }

    void collectionFilmWithResolvedTidPropagatesThroughPlaySelectAndSuggest() {
        QJsonArray actions;
        Fixture f;
        Party party(f.api);
        const auto responses = f.server.respond;
        const auto path1 = QStringLiteral("Dune.2021.mkv");
        const auto path2 = QStringLiteral("Dune.Part.Two.2024.mkv");
        f.server.respond = [&actions, responses, path1, path2](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                const QJsonArray files{
                    QJsonObject{{"path", path1}, {"name", path1}, {"size", 600000000}, {"sourceLink", link(1)}, {"tid", "tmdb:movie:438631"}},
                    QJsonObject{{"path", path2}, {"name", path2}, {"size", 600000000}, {"sourceLink", link(2)}, {"tid", "tmdb:movie:693134"}}
                };
                const QJsonObject ai{{"base", "Dune Collection"}, {"status", "accepted"},
                    {"kind", "collection"}, {"canonical_id", "m:dune_collection:default"}};
                const QJsonObject magnet{{"id", 81}, {"name", "Dune Collection"}, {"statusCode", 4},
                    {"files", files}, {"aiTitle", ai}};
                return json({{"magnets", QJsonArray{magnet}}});
            }
            if (req.path.endsWith("/123456/join"))
                return json({{"room", room(1)}, {"member", QJsonObject{{"id", "host"}}}});
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path.endsWith("/123456/action")) {
                actions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(81));
        f.play.load(81, path1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        QCOMPARE(f.play.request().canonicalId.value_or(QString()), QStringLiteral("tmdb:movie:438631"));

        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.isHost());
        QVERIFY(f.play.selectFilm());
        f.play.suggestFilm();
        QTRY_COMPARE(actions.size(), 2);
        for (const auto &action : actions) {
            const auto file = action.toObject().value("file").toObject();
            QCOMPARE(file.value("canonical_id").toString(), QStringLiteral("tmdb:movie:438631"));
        }
    }

    void hostOpeningAnAlternateReleaseKeepsCurrentRoomFile() {
        Fixture f;
        Party party(f.api);
        PartySync sync(f.player, party);
        const auto responses = f.server.respond;
        auto snapshot = room(1);
        auto file = snapshot.value("file").toObject();
        file.insert("variants", QJsonArray{QJsonObject{{"key", key(1, 81)}}});
        snapshot.insert("file", file);
        snapshot.insert("state", QJsonObject{{"playing", true}, {"pos", 63}, {"seq", 1}});
        f.server.respond = [snapshot, responses](const FakeServer::Request &req) {
            if (req.path.endsWith("/123456/join"))
                return json({{"room", snapshot}, {"member", QJsonObject{{"id", "host"}}}});
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(81));
        f.play.load(81, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.isHost() && party.playing());
        f.player.start(&f.play);
        QVERIFY(f.player.isOpen());
        QCOMPARE(f.player.activeWatchKey(), key(1, 81));
        QCOMPARE(party.fileKey(), key(1));
        QVERIFY(party.playing());
    }

    void hostClosesRoomFilm_data() {
        QTest::addColumn<QString>("mode");
        QTest::newRow("stays closed") << QStringLiteral("closed");
        QTest::newRow("reopens") << QStringLiteral("reopen");
        QTest::newRow("application quits") << QStringLiteral("quit");
    }

    void hostClosesRoomFilm() {
        QFETCH(QString, mode);
        QStringList actions;
        Fixture f;
        Party party(f.api);
        PartySync sync(f.player, party);
        const auto responses = f.server.respond;
        f.server.respond = [&actions, responses](const FakeServer::Request &req) {
            if (req.path.endsWith("/123456/join")) {
                auto snapshot = room(1);
                snapshot.insert("state", QJsonObject{{"playing", true}, {"pos", 10}, {"rate", 1}, {"seq", 1}});
                return json({{"room", snapshot}, {"member", QJsonObject{{"id", "host"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject event{{"event", "init"}, {"room", room(1)}, {"member", QJsonObject{{"id", "host"}}}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(event).toJson(QJsonDocument::Compact) + "\n\n"};
            }
            if (req.path.endsWith("/123456/action")) {
                const auto body = QJsonDocument::fromJson(req.body).object();
                if (body.value("type") == QStringLiteral("pause")) actions << QStringLiteral("pause");
                if (body.value("type") == QStringLiteral("change_file") && body.value("file").isNull())
                    actions << QStringLiteral("close_file");
                return json({});
            }
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.isHost() && party.playing());
        f.player.start(&f.play);
        QVERIFY(f.player.isOpen());
        QElapsedTimer sinceClose;
        sinceClose.start();
        if (mode == QStringLiteral("quit")) {
            QTimer::singleShot(0, QCoreApplication::instance(), &QCoreApplication::quit);
            QCOMPARE(QCoreApplication::exec(), 0);
        }
        f.player.close();

        if (mode == QStringLiteral("quit")) {
            party.finishPlaybackOnQuit();
            QCOMPARE(actions, QStringList({QStringLiteral("pause")}));
            return;
        }
        QTRY_COMPARE_WITH_TIMEOUT(actions, QStringList({QStringLiteral("pause")}), 1000);
        if (mode == QStringLiteral("reopen")) {
            f.player.start(&f.play);
            QTest::qWait(1600);
            QCOMPARE(actions, QStringList({QStringLiteral("pause")}));
        } else {
            QTest::qWait(1600);
            QCOMPARE(actions, QStringList({QStringLiteral("pause")}));
        }
    }

    void opensBeforePlaylistAndSurvivesRetryAndQualityChange() {
        Fixture f;
        f.postDelay = 450;
        f.m3uDelay = 450;
        const auto responses = f.server.respond;
        f.server.respond = [&f, responses](const FakeServer::Request &req) {
            if (req.path == "/api/file/variant-url")
                return json({{"url", f.server.base() + "/quality.iso"}});
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        QCOMPARE(f.count("/api/playlist"), 0);
        f.play.play();
        f.player.start(&f.play);
        QCOMPARE(f.player.queueState(), State::Loading);
        QCOMPARE(f.player.status(), QStringLiteral("player.obraz_diska"));
        QVERIFY(f.player.nextEntryTitle().isEmpty());
        QVERIFY(!f.player.hasWatchKey(key(2)));
        QTRY_COMPARE(f.count("/api/playlist"), 1);
        f.player.retry();
        QTRY_COMPARE(f.count("/playlist/80.m3u"), 1);
        f.player.switchVariant(key(1, 81));
        QTRY_COMPARE(f.player.activeVariantKey(), key(1, 81));
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        QCOMPARE(f.player.activeVariantKey(), key(1, 81));
        QCOMPARE(f.player.nextEntryTitle(), QStringLiteral("Episode 2"));
        QVERIFY(f.player.hasWatchKey(key(2)));
    }

    void hostSwitch_data() {
        QTest::addColumn<bool>("duringPost");
        QTest::newRow("POST pending") << true;
        QTest::newRow("M3U pending") << false;
    }

    void hostSwitch() {
        QFETCH(bool, duringPost);
        Fixture f;
        Party party(f.api);
        PartySync sync(f.player, party);
        f.postDelay = duringPost ? 1200 : 0;
        f.m3uDelay = duringPost ? 0 : 1200;
        f.hostEpisode = 3;
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.count(duringPost ? "/api/playlist" : "/playlist/80.m3u"), 1);
        party.join(QStringLiteral("123456"));
        QTRY_COMPARE(party.fileKey(), key(3));
        QCOMPARE(f.player.queueState(), State::Loading);
        QCOMPARE(f.player.currentWatchKey(), key(1));
        QVERIFY(f.player.followsRoomFile());
        QCOMPARE(party.followed(), key(1));
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        QTRY_COMPARE(f.player.currentWatchKey(), key(3));
        QCOMPARE(f.player.index(), 2);
        QCOMPARE(party.followed(), key(3));
        f.player.close();
        f.player.finishClose();
        QCOMPARE(party.fileKey(), key(3));
        QCOMPARE(party.followed(), key(3));
    }

    void failedQueue_data() {
        QTest::addColumn<int>("httpStatus");
        QTest::addColumn<int>("downloadStatus");
        QTest::addColumn<QList<int>>("order");
        QTest::newRow("conflict") << 409 << 200 << QList<int>{1, 2, 3};
        QTest::newRow("server error") << 500 << 200 << QList<int>{1, 2, 3};
        QTest::newRow("timeout") << 0 << 200 << QList<int>{1, 2, 3};
        QTest::newRow("download error") << 200 << 502 << QList<int>{1, 2, 3};
        QTest::newRow("truncated M3U") << 200 << 200 << QList<int>{1, 3};
        QTest::newRow("reordered M3U") << 200 << 200 << QList<int>{1, 3, 2};
    }

    void failedQueue() {
        QFETCH(int, httpStatus);
        QFETCH(int, downloadStatus);
        QFETCH(QList<int>, order);
        Fixture f;
        Party party(f.api);
        PartySync sync(f.player, party);
        f.hostEpisode = 3;
        f.postStatus = httpStatus ? httpStatus : 200;
        f.m3uStatus = downloadStatus;
        f.postDelay = httpStatus ? 800 : 33000;
        f.m3uOrder = order;
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(2));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        party.join(QStringLiteral("123456"));
        QTRY_COMPARE(party.fileKey(), key(3));
        QTRY_COMPARE_WITH_TIMEOUT(f.player.queueState(), State::Failed, httpStatus ? 5000 : 32000);
        QVERIFY(f.player.isOpen());
        QCOMPARE(f.player.status(), QStringLiteral("player.obraz_diska"));
        QCOMPARE(f.player.queueSize(), 3);
        QCOMPARE(f.player.watchKeys(), QStringList({key(1), key(2), key(3)}));
        QCOMPARE(f.player.index(), 1);
        QVERIFY(f.player.hasWatchKey(key(2)));
        QVERIFY(!f.player.hasWatchKey(key(3)));
        QVERIFY(!f.player.followsRoomFile());
        QCOMPARE(party.followed(), key(1));
        QVERIFY(f.player.prevTitle().isEmpty());
        QVERIFY(f.player.nextEntryTitle().isEmpty());
        f.player.playNext();
        QCOMPARE(f.player.currentWatchKey(), key(2));
        QFile log(PlayerLog::file());
        QVERIFY(log.open(QIODevice::ReadOnly));
        const QByteArray entries = log.readAll();
        QVERIFY(!entries.contains("sig=private"));
        QVERIFY(!entries.contains("token=private"));
    }

    void ignoresOldSession_data() {
        QTest::addColumn<bool>("duringPost");
        QTest::addColumn<bool>("closeFirst");
        QTest::newRow("close during POST") << true << true;
        QTest::newRow("close during M3U") << false << true;
        QTest::newRow("new begin during POST") << true << false;
    }

    void ignoresOldSession() {
        QFETCH(bool, duringPost);
        QFETCH(bool, closeFirst);
        Fixture f;
        f.postDelay = duringPost ? 650 : 0;
        f.m3uDelay = duringPost ? 0 : 650;
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.count(duringPost ? "/api/playlist" : "/playlist/80.m3u"), 1);
        if (closeFirst) {
            f.player.close();
            f.player.finishClose();
            QCOMPARE(f.player.queueState(), State::Idle);
        }
        f.play.load(81, episode(2));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        QTest::qWait(700);
        QCOMPARE(f.player.queueState(), State::Ready);
        QCOMPARE(f.player.currentWatchKey(), key(2, 81));
        QCOMPARE(f.count("/playlist/80.m3u"), duringPost ? 0 : 1);
    }

    void ignoresReplyAfterDestruction() {
        Fixture f;
        f.m3uDelay = 650;
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        {
            PlayerModel player;
            player.setLibrary(&f.library);
            player.start(&f.play);
            QTRY_COMPARE(f.count("/playlist/80.m3u"), 1);
        }
        QTest::qWait(700);
    }

    void ignoresVariantReplyAfterEpisodeChange() {
        Fixture f;
        const auto responses = f.server.respond;
        f.server.respond = [&f, responses](const FakeServer::Request &req) {
            if (req.path == "/api/file/variant-url")
                return json({{"url", f.server.base() + "/old-variant.iso"}}, 200, 550);
            return responses(req);
        };
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        f.player.switchVariant(key(1, 81));
        QTRY_COMPARE(f.count("/api/file/variant-url"), 1);
        f.player.playNext();
        QTRY_COMPARE(f.player.activeVariantKey(), key(2));
        QTest::qWait(600);
        QCOMPARE(f.player.activeVariantKey(), key(2));
        QCOMPARE(f.player.currentWatchKey(), key(2));
    }

    void renewsExpiredEpisodeUrl() {
        Fixture f;
        f.expired = true;
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        f.player.playNext();
        QTRY_COMPARE(f.count("/api/file/mirror-url?"), 1);
        QTRY_COMPARE(f.player.status(), QStringLiteral("player.obraz_diska"));
        QCOMPARE(f.player.currentWatchKey(), key(2));
        const auto request = std::find_if(f.server.requests.cbegin(), f.server.requests.cend(),
            [](const FakeServer::Request &r) { return r.path.startsWith("/api/file/mirror-url?"); });
        const QUrlQuery query(QUrl::fromEncoded(request->path));
        QCOMPARE(query.queryItemValue("link", QUrl::FullyDecoded), link(2));
        QCOMPARE(query.queryItemValue("name", QUrl::FullyDecoded), episode(2));
    }

    void slicesQueueAndMetadataTogether() {
        Fixture f;
        f.episodeCount = 240;
        QTRY_VERIFY(f.library.item(80));
        f.play.load(80, episode(141));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        const PlayRequest request = f.play.request();
        QCOMPARE(request.queue.size(), 200);
        QCOMPARE(request.startIndex, 100);
        QCOMPARE(request.queue[request.startIndex].path, episode(141));
        QCOMPARE(request.watchKeys.size(), request.queue.size());
        QCOMPARE(request.presence.size(), request.queue.size());
        QCOMPARE(request.markerQueries.size(), request.queue.size());
        for (int i = 0; i < 200; ++i) {
            QCOMPARE(request.queue[i].index, 40 + i);
            QCOMPARE(request.queue[i].link.value_or(QString()), link(41 + i));
            QCOMPARE(request.watchKeys[i], key(41 + i));
            QVERIFY(request.presence[i].episode.has_value());
            QCOMPARE(request.markerQueries[i].episode.value_or(0), 41 + i);
        }
    }

    void failedQualitySelectionResumesBasePosition() {
        Fixture f;
        const auto responses = f.server.respond;
        f.server.respond = [responses](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                QJsonArray magnets;
                for (const int id : {80, 81}) {
                    QJsonArray files;
                    for (int n = 1; n <= 3; ++n) {
                        files.append(QJsonObject{{"type", "file"}, {"path", episode(n)}, {"name", episode(n)},
                            {"size", id == 80 ? 600000000 : 1200000000}, {"sourceLink", link(n, id)}});
                    }
                    magnets.append(QJsonObject{{"id", id}, {"statusCode", 4}, {"files", files},
                        {"name", id == 80 ? QStringLiteral("Series 1080p") : QStringLiteral("Series 2160p")}});
                }
                return json({{"magnets", magnets}});
            }
            if (req.path == "/api/file/variant-url")
                return json({{"error", "Unavailable version"}}, 503);
            return responses(req);
        };
        f.library.refresh();
        QTRY_COMPARE(f.library.versionsOf(80).size(), 2);
        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        auto &player = f.player;
        player.start(&f.play);
        QTRY_COMPARE(player.queueState(), State::Ready);
        player.m_req.tid = QStringLiteral("tmdb:tv:4810");
        f.library.noteWatch(key(2, 80), 250'000, 2'400'000);
        f.library.noteWatch(key(2, 81), 500'000, 2'400'000);
        f.library.saveSeasonVersion(81, 1);

        QVERIFY(player.selectEntry(1));
        QCOMPARE(player.activeVariantKey(), key(2, 81));
        QCOMPARE(player.m_time, 500'000);
        QTRY_COMPARE(player.activeVariantKey(), key(2, 80));
        QCOMPARE(player.m_time, 250'000);
    }

    void externalRoomVariantKeepsItsOwnProgress() {
        Fixture f;
        f.sync.setUserId(QStringLiteral("u_9"));
        auto &player = f.player;
        const QString base = QStringLiteral("80|Film.mkv");
        const QString external = QStringLiteral("99801|Film.4K.mkv");
        QVERIFY(!f.library.item(99801));
        player.m_req.watchKeys = {base};
        player.m_req.tid = QStringLiteral("magnet:80");
        player.m_canonicalId = QStringLiteral("m:base_film");
        player.m_activeVariantKey = external;
        player.m_index = 0;
        f.library.noteWatch(base, 12'000, 1'800'000);

        const auto [playingKey, cid] = player.watchTarget(base, player.canMirrorWatch(base));
        QCOMPARE(playingKey, external);
        QVERIFY(!cid.has_value());
        player.savePos(72'000, 2'400'000);
        const auto info = f.library.watchInfo(external);
        QVERIFY(info.has_value());
        QCOMPARE(info->pos, 72'000);
        QCOMPARE(info->len, 2'400'000);
        QCOMPARE(f.library.watchInfo(base)->pos, 12'000);
        QCOMPARE(player.savedPos(0), 72'000);
    }

    void canonicalFallbackReadsPlaybackMetadataAfterCid() {
        Fixture f;
        const QString cid = QStringLiteral("s:watch_fallback:default");
        const QString source = QStringLiteral("90|Show.S01E01.mkv");
        const QString target = QStringLiteral("91|Show.S01E01.mkv");
        auto &watch = f.sync.accountStore(QStringLiteral("watch"));
        const QStringList values{
            QStringLiteral("65000|2400000|100|") + cid,
            QStringLiteral("65000|2400000|100|") + cid + QStringLiteral("|63000"),
            QStringLiteral("65000|2400000|100|") + cid + QStringLiteral("|mirror")
        };
        watch.put(QStringLiteral("92|Show.S01E01.mkv"),
                  QStringLiteral("95000|2400000|200|s:other:default|") + cid);
        for (const QString &value : values) {
            watch.put(source, value);
            const auto fallback = f.library.watchInfoWithFallback(target, cid);
            QVERIFY(fallback.has_value());
            QCOMPARE(fallback->pos, 65'000);
            QVERIFY(!f.library.watchInfoWithFallback(QStringLiteral("91|Show.S01E02.mkv"), cid));
        }
    }

    void unnumberedEpisodesDoNotShareProgress() {
        Fixture f;
        const QString cid = QStringLiteral("s:series");
        const QString previous = QStringLiteral("90|Opening.mkv");
        const QString next = QStringLiteral("90|Aftermath.mkv");
        auto &watch = f.sync.accountStore(QStringLiteral("watch"));
        watch.put(previous, QStringLiteral("65000|2400000|1|") + cid);
        watch.put(QStringLiteral("91|Opening.mkv"), QStringLiteral("85000|2400000|2|") + cid);
        const auto direct = f.library.watchInfoWithFallback(previous, cid);
        QVERIFY(direct.has_value());
        QCOMPARE(direct->pos, 65000);
        QVERIFY(!f.library.watchInfoWithFallback(next, cid));
        QVERIFY(!f.library.watchInfoWithFallback(QStringLiteral("92|Aftermath.mkv"), cid));
        const QString collection = QStringLiteral("m:collection");
        watch.put(previous, QStringLiteral("65000|2400000|1|") + collection);
        QVERIFY(!f.library.watchInfoWithFallback(next, collection));
    }

    void qualitySwitchWithoutRoomVariantsKeepsSyncAndDoesNotResetRoom_data() {
        QTest::addColumn<bool>("asHost");
        QTest::newRow("host") << true;
        QTest::newRow("guest") << false;
    }

    void qualitySwitchWithoutRoomVariantsKeepsSyncAndDoesNotResetRoom() {
        QFETCH(bool, asHost);
        Fixture f;
        Party party(f.api);
        PartySync sync(f.player, party);
        QStringList changeFileKeys;
        const auto responses = f.server.respond;
        f.server.respond = [&f, &changeFileKeys, asHost, responses](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                QJsonArray magnets;
                for (const int id : {80, 81}) {
                    QJsonArray files;
                    for (int n = 1; n <= f.episodeCount; ++n)
                        files.append(QJsonObject{{"type", "file"}, {"path", episode(n)}, {"name", episode(n)},
                            {"size", id == 80 ? 600000000 : 1200000000}, {"sourceLink", link(n, id)}});
                    magnets.append(QJsonObject{{"id", id},
                        {"name", id == 80 ? QStringLiteral("Series 1080p") : QStringLiteral("Series 2160p")},
                        {"statusCode", 4}, {"files", files}});
                }
                return json({{"magnets", magnets}});
            }
            if (req.path == "/api/file/variant-url")
                return json({{"url", f.server.base() + "/quality.iso"}});
            if (req.path.endsWith("/123456/join")) {
                auto snapshot = room(1);
                snapshot.insert("state", QJsonObject{{"playing", true}, {"pos", 45}, {"rate", 1}, {"seq", 1}});
                return json({{"room", snapshot}, {"member", QJsonObject{{"id", asHost ? "host" : "guest"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                auto snapshot = room(1);
                snapshot.insert("state", QJsonObject{{"playing", true}, {"pos", 45}, {"rate", 1}, {"seq", 1}});
                const QJsonObject event{{"event", "init"}, {"room", snapshot}, {"member", QJsonObject{{"id", asHost ? "host" : "guest"}}}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(event).toJson(QJsonDocument::Compact) + "\n\n"};
            }
            if (req.path.endsWith("/123456/action")) {
                const auto body = QJsonDocument::fromJson(req.body).object();
                if (body.value("type") == QStringLiteral("change_file"))
                    changeFileKeys << body.value("file").toObject().value("key").toString();
                return json({});
            }
            return responses(req);
        };
        f.library.refresh();
        QTRY_VERIFY(f.library.item(80) && f.library.item(81));
        QCOMPARE(f.library.versionsOf(80).size(), 2);

        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.inRoom());
        QCOMPARE(party.isHost(), asHost);
        QCOMPARE(party.fileKey(), key(1, 80));
        QVERIFY(party.file() && party.file()->variants.isEmpty());

        f.play.load(80, episode(1));
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        changeFileKeys.clear();

        // Смена качества на другую раздачу той же серии (room.file без variants):
        // ведущий не должен слать change_file (сброс комнаты в 00:00), а плеер остаётся в фильме комнаты.
        f.player.switchVariant(key(1, 81));
        QTRY_COMPARE(f.player.activeVariantKey(), key(1, 81));
        QTest::qWait(100);
        QVERIFY(changeFileKeys.isEmpty());
        QVERIFY(f.player.partyFilm());
        QCOMPARE(f.player.partyGuest(), !asHost);
    }

    void canMirrorWatchRejectsUnrelatedNonTmdbMagnetsAndAllowsSharedIdentity() {
        Fixture f;
        const auto responses = f.server.respond;
        f.server.respond = [responses](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                const QJsonArray fileA{QJsonObject{{"type", "file"}, {"path", "Alpha.mkv"}, {"name", "Alpha.mkv"},
                    {"size", 600000000}, {"sourceLink", link(1, 201)}}};
                const QJsonArray fileB{QJsonObject{{"type", "file"}, {"path", "Beta.mkv"}, {"name", "Beta.mkv"},
                    {"size", 600000000}, {"sourceLink", link(1, 202)}}};
                const QJsonArray fileC{QJsonObject{{"type", "file"}, {"path", "Gamma.1080p.mkv"}, {"name", "Gamma.1080p.mkv"},
                    {"size", 600000000}, {"sourceLink", link(1, 203)}}};
                const QJsonArray fileD{QJsonObject{{"type", "file"}, {"path", "Gamma.2160p.mkv"}, {"name", "Gamma.2160p.mkv"},
                    {"size", 1200000000}, {"sourceLink", link(1, 204)}}};
                const QJsonArray magnets{
                    QJsonObject{{"id", 201}, {"name", "Alpha 2025"}, {"statusCode", 4}, {"tid", "magnet:201"}, {"files", fileA}},
                    QJsonObject{{"id", 202}, {"name", "Beta 2025"}, {"statusCode", 4}, {"tid", "magnet:202"}, {"files", fileB}},
                    QJsonObject{{"id", 203}, {"name", "Gamma 1080p"}, {"statusCode", 4}, {"tid", "magnet:203"},
                        {"aiTitle", QJsonObject{{"base", "Gamma"}, {"status", "accepted"}, {"canonical_id", "m:gamma"}}},
                        {"files", fileC}},
                    QJsonObject{{"id", 204}, {"name", "Gamma 2160p"}, {"statusCode", 4}, {"tid", "magnet:204"},
                        {"aiTitle", QJsonObject{{"base", "Gamma"}, {"status", "accepted"}, {"canonical_id", "m:gamma"}}},
                        {"files", fileD}},
                    QJsonObject{{"id", 205}, {"name", "Delta 1080p"}, {"statusCode", 4}, {"files",
                        QJsonArray{QJsonObject{{"type", "file"}, {"path", "Delta.1080p.mkv"}, {"name", "Delta.1080p.mkv"},
                            {"size", 600000000}, {"sourceLink", link(1, 205)}}}}},
                    QJsonObject{{"id", 206}, {"name", "Delta 2160p"}, {"statusCode", 4}, {"files",
                        QJsonArray{QJsonObject{{"type", "file"}, {"path", "Delta.2160p.mkv"}, {"name", "Delta.2160p.mkv"},
                            {"size", 1200000000}, {"sourceLink", link(1, 206)}}}}}
                };
                return json({{"magnets", magnets}});
            }
            return responses(req);
        };
        f.library.refresh();
        QTRY_VERIFY(f.library.item(201) && f.library.item(206));

        // Two unrelated non-TMDB magnets without shared cid or version group.
        f.player.m_req.tid = QStringLiteral("magnet:201");
        f.player.m_canonicalId.clear();
        f.player.m_activeVariantKey = QStringLiteral("202|Beta.mkv");
        QVERIFY(!f.player.canMirrorWatch(QStringLiteral("201|Alpha.mkv")));

        // Shared accepted canonicalId allows mirroring.
        f.player.m_req.tid = QStringLiteral("magnet:203");
        f.player.m_canonicalId = QStringLiteral("m:gamma");
        f.player.m_activeVariantKey = QStringLiteral("204|Gamma.2160p.mkv");
        QVERIFY(f.player.canMirrorWatch(QStringLiteral("203|Gamma.1080p.mkv")));

        // Grouped versionsOf allows mirroring even without TMDB tid / canonicalId.
        QCOMPARE(f.library.versionsOf(205).size(), 2);
        f.player.m_req.tid.clear();
        f.player.m_canonicalId.clear();
        f.player.m_activeVariantKey = QStringLiteral("206|Delta.2160p.mkv");
        QVERIFY(f.player.canMirrorWatch(QStringLiteral("205|Delta.1080p.mkv")));
    }

    void closeBeforeNewLengthDoesNotMarkVariantWatchedWithStaleLength() {
        Fixture f;
        const auto responses = f.server.respond;
        f.server.respond = [responses](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                const QJsonArray magnets{
                    QJsonObject{{"id", 80}, {"name", "Film Short"}, {"statusCode", 4}, {"tid", "tmdb:movie:80"},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", "Film.Short.mkv"}, {"name", "Film.Short.mkv"},
                            {"size", 600000000}, {"sourceLink", link(1, 80)}}}}},
                    QJsonObject{{"id", 81}, {"name", "Film Long"}, {"statusCode", 4}, {"tid", "tmdb:movie:80"},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", "Film.Long.mkv"}, {"name", "Film.Long.mkv"},
                            {"size", 1200000000}, {"sourceLink", link(1, 81)}}}}}
                };
                return json({{"magnets", magnets}});
            }
            return responses(req);
        };
        f.library.refresh();
        QTRY_VERIFY(f.library.item(80) && f.library.item(81));
        f.sync.setUserId(QStringLiteral("u_9"));
        auto &player = f.player;
        const QString shorter = QStringLiteral("80|Film.Short.mkv");
        const QString longer = QStringLiteral("81|Film.Long.mkv");
        player.m_open = true;
        player.m_closing = false;
        player.m_req.magnetId = 80;
        player.m_req.tid = QStringLiteral("tmdb:movie:80");
        player.m_req.watchKeys = {shorter};
        player.m_index = 0;
        player.m_activeVariantKey = longer;
        player.m_length = 2'400'000;
        player.m_lengthFresh = true;

        player.open(f.server.base() + QStringLiteral("/long.mkv"), 2'390'000, {});
        QVERIFY(!player.m_lengthFresh);
        QCOMPARE(player.length(), 2'400'000);
        QCOMPARE(player.fileLength(), 0);
        player.close();

        const auto info = f.library.watchInfo(longer);
        QVERIFY(info.has_value());
        QCOMPARE(info->pos, 2'390'000);
        QCOMPARE(info->len, 0);
        QVERIFY(!info->watched());
        const auto mirrored = f.library.watchInfo(shorter);
        QVERIFY(mirrored.has_value());
        QCOMPARE(mirrored->pos, 2'390'000);
        QCOMPARE(mirrored->len, 0);
        QVERIFY(!mirrored->watched());

        // После прихода новой длительности savePos снова записывает актуальную длину.
        player.m_length = 2'700'000;
        player.m_lengthFresh = true;
        player.savePos(2'400'000, player.fileLength());
        const auto updated = f.library.watchInfo(longer);
        QVERIFY(updated.has_value());
        QCOMPARE(updated->len, 2'700'000);
        QCOMPARE(updated->pos, 2'400'000);
        QVERIFY(!updated->watched());
        player.finishClose();
    }

    void collectionPlayModelResolvesLocalAndRemoteTidsWithDedupAndStaleGuard() {
        Fixture f;
        const auto responses = f.server.respond;
        const QString pathDirect = QStringLiteral("Phase 1/01. Iron Man (2008).mkv");
        const QString pathHeroCached = QStringLiteral("Phase 1/02. Incredible Hulk (2008).mkv");
        const QString pathCidOnly = QStringLiteral("Phase 2/03. Тор 2 & Царство тьмы + #1 (2013).mkv");
        const QString pathTvTid = QStringLiteral("Phase 2/04. What If (2021).mkv");
        const QString pathHeroLater = QStringLiteral("Phase 2/05. Guardians (2014).mkv");
        const QString pathSwitchSlow = QStringLiteral("Phase 3/06. Ant-Man (2015).mkv");
        const QString pathEmpty = QStringLiteral("Phase 3/07. Unknown Empty (2016).mkv");
        const QString pathError = QStringLiteral("Phase 3/08. Unknown Error (2017).mkv");

        // Seed hero cache for film 2 with a valid tmdb:movie tid.
        Store::of(QStringLiteral("hero_cache")).put(
            QStringLiteral("magnet:90|part|0|02. incredible hulk (2008).mkv"),
            QString::number(QDateTime::currentMSecsSinceEpoch()) + QStringLiteral(
                R"(|{"poster":"/api/poster/img/w500/hulk.jpg","tid":"tmdb:movie:1724","title_ru":"Халк","details":{"cast":"","country":"","directors":"","details_version":4}})"));

        QList<QUrlQuery> watchLookups;
        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/library") {
                const QJsonArray files{
                    QJsonObject{{"type", "file"}, {"path", pathDirect}, {"name", "01. Iron Man (2008).mkv"}, {"size", 2000000000}, {"sourceLink", link(1, 90)}, {"tid", "tmdb:movie:1726"}},
                    QJsonObject{{"type", "file"}, {"path", pathHeroCached}, {"name", "02. Incredible Hulk (2008).mkv"}, {"size", 2000000000}, {"sourceLink", link(2, 90)}},
                    QJsonObject{{"type", "file"}, {"path", pathCidOnly}, {"name", "03. Тор 2 & Царство тьмы + #1 (2013).mkv"}, {"size", 2000000000}, {"sourceLink", link(3, 90)}, {"tid", "cid:m:thor2"}},
                    QJsonObject{{"type", "file"}, {"path", pathTvTid}, {"name", "04. What If (2021).mkv"}, {"size", 2000000000}, {"sourceLink", link(4, 90)}, {"tid", "tmdb:tv:91363"}},
                    QJsonObject{{"type", "file"}, {"path", pathHeroLater}, {"name", "05. Guardians (2014).mkv"}, {"size", 2000000000}, {"sourceLink", link(5, 90)}},
                    QJsonObject{{"type", "file"}, {"path", pathSwitchSlow}, {"name", "06. Ant-Man (2015).mkv"}, {"size", 2000000000}, {"sourceLink", link(6, 90)}},
                    QJsonObject{{"type", "file"}, {"path", pathEmpty}, {"name", "07. Unknown Empty (2016).mkv"}, {"size", 2000000000}, {"sourceLink", link(7, 90)}},
                    QJsonObject{{"type", "file"}, {"path", pathError}, {"name", "08. Unknown Error (2017).mkv"}, {"size", 2000000000}, {"sourceLink", link(8, 90)}}
                };
                const QJsonObject magnet{
                    {"id", 90}, {"name", "MCU Collection"}, {"statusCode", 4},
                    {"meta", QJsonObject{{"source", "tmdb"}, {"kind", "collection"}}},
                    {"files", files}
                };
                return json({{"magnets", QJsonArray{magnet}}});
            }
            if (req.path.startsWith("/api/poster?")) {
                const QUrlQuery q(QUrl::fromEncoded(req.path));
                if (q.queryItemValue(QStringLiteral("hero")) == QStringLiteral("1")) {
                    if (q.queryItemValue(QStringLiteral("part")) == QStringLiteral("1")) {
                        const QString name = formDecode(q.queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString());
                        if (name.contains(QStringLiteral("Guardians")))
                            return json({{"tid", "tmdb:movie:118340"}, {"poster", "/api/poster/img/w500/gotg.jpg"}, {"title_ru", "Стражи"}}, 200, 40);
                    }
                    return json({{"poster", QJsonValue::Null}});
                }
                watchLookups << q;
                const QString path = formDecode(q.queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString());
                if (path == pathCidOnly) return json({{"tid", "tmdb:movie:76338"}});
                if (path == pathTvTid) return json({{"tid", "tmdb:movie:999001"}});
                if (path == pathHeroLater) return json({{"tid", "tmdb:movie:888888"}}, 200, 260);
                if (path == pathSwitchSlow) return json({{"tid", "tmdb:movie:777777"}}, 200, 260);
                if (path == pathEmpty) return json({{"poster", QJsonValue::Null}});
                if (path == pathError) return json({{"error", "fail"}}, 500);
                return json({{"poster", QJsonValue::Null}});
            }
            return responses(req);
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(90));

        // 1) Local file.tid (tmdb:movie:...) sets tid immediately without lookup.
        f.play.load(90, pathDirect);
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:1726"));
        QTest::qWait(40);
        QCOMPARE(watchLookups.size(), 0);

        // 2) Hero-cached tmdb:movie:... sets tid immediately without lookup.
        f.play.load(90, pathHeroCached);
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:1724"));
        QTest::qWait(40);
        QCOMPARE(watchLookups.size(), 0);

        // 3) cid: does NOT take fast path -> sends full path with part=1, type=movie, magnetId=90.
        f.play.load(90, pathCidOnly);
        QTRY_COMPARE(f.play.tid(), QStringLiteral("tmdb:movie:76338"));
        QCOMPARE(watchLookups.size(), 1);
        QCOMPARE(watchLookups.last().queryItemValue(QStringLiteral("part")), QStringLiteral("1"));
        QCOMPARE(watchLookups.last().queryItemValue(QStringLiteral("type")), QStringLiteral("movie"));
        QCOMPARE(watchLookups.last().queryItemValue(QStringLiteral("magnetId")), QStringLiteral("90"));
        QCOMPARE(formDecode(watchLookups.last().queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString()), pathCidOnly);
        // Repeated heroReady/versionChanged with same data must not clear tid or re-request.
        emit f.library.heroReady();
        emit f.library.versionChanged();
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:76338"));
        QTest::qWait(40);
        QCOMPARE(watchLookups.size(), 1);

        // 4) tmdb:tv:... does NOT take fast path -> runs lookup.
        watchLookups.clear();
        f.play.load(90, pathTvTid);
        QTRY_COMPARE(f.play.tid(), QStringLiteral("tmdb:movie:999001"));
        QCOMPARE(watchLookups.size(), 1);

        // 5) Delayed lookup vs heroReady arriving with local tmdb:movie:... ID.
        watchLookups.clear();
        f.play.load(90, pathHeroLater);
        QCOMPARE(f.play.tid(), QString());
        // Trigger hero fetch for film 5 (like PlayDialog reading films).
        QVERIFY(!f.play.films().isEmpty());
        QTRY_COMPARE(f.play.tid(), QStringLiteral("tmdb:movie:118340"));
        // Delayed lookup reply ("tmdb:movie:888888") must NOT overwrite local hero ID.
        QTest::qWait(320);
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:118340"));
        QCOMPARE(watchLookups.size(), 1);
        emit f.library.heroReady();
        emit f.library.versionChanged();
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:118340"));
        QCOMPARE(watchLookups.size(), 1);

        // 6) Switching film invalidates delayed reply from previous film.
        watchLookups.clear();
        f.play.load(90, pathSwitchSlow);
        QTRY_COMPARE(watchLookups.size(), 1);
        f.play.setFilmIndex(0);
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:1726"));
        QTest::qWait(320);
        QCOMPARE(f.play.tid(), QStringLiteral("tmdb:movie:1726"));
        QCOMPARE(watchLookups.size(), 1);

        // 7) Empty and error responses keep tid empty.
        f.play.load(90, pathEmpty);
        QTRY_COMPARE(watchLookups.size(), 2);
        QCOMPARE(f.play.tid(), QString());
        f.play.load(90, pathError);
        QTRY_COMPARE(watchLookups.size(), 3);
        QCOMPARE(f.play.tid(), QString());
    }

    void collectionRatePromptLooksUpFinishedFilmFullPath() {
        Fixture f;
        QTRY_COMPARE(f.library.authenticated(), 1);
        QTRY_VERIFY(f.library.item(80));
        f.sync.setUserId(QStringLiteral("u_9"));
        const QString pathA = QStringLiteral("Phase 1/01. Iron Man (2008).mkv");
        const QString pathB = QStringLiteral("Phase 2/02. Thor 2 & Dark World (2013).mkv");
        const QString pathEmpty = QStringLiteral("Phase 3/03. No Match (2016).mkv");
        QList<QUrlQuery> lookups;
        const auto responses = f.server.respond;
        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path.startsWith("/api/poster?")) {
                const QUrlQuery q(QUrl::fromEncoded(req.path));
                if (!q.hasQueryItem(QStringLiteral("type"))) return json({{"poster", QJsonValue::Null}});
                lookups << q;
                const QString decoded = formDecode(q.queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString());
                if (decoded == pathA) return json({{"tid", "tmdb:movie:1726"}});
                if (decoded == pathB) return json({{"tid", "tmdb:movie:76338"}});
                return json({{"poster", QJsonValue::Null}});
            }
            return responses(req);
        };

        auto finishFilm = [&](int idx, const QString &startTid) {
            lookups.clear();
            auto &player = f.player;
            player.m_req.collection = true;
            player.m_req.series = false;
            player.m_req.magnetId = 80;
            player.m_req.tid = startTid;
            player.m_req.startIndex = 0;
            player.m_req.watchKeys = {QStringLiteral("80|") + pathA, QStringLiteral("80|") + pathB, QStringLiteral("80|") + pathEmpty};
            player.m_req.presence = {
                Presence{QStringLiteral("Iron Man"), std::nullopt},
                Presence{QStringLiteral("Thor 2"), std::nullopt},
                Presence{QStringLiteral("No Match"), std::nullopt}
            };
            player.m_index = idx;
            player.m_rateKey.clear();
            player.m_rateTitle.clear();
            player.m_rateSampleKey.clear();
            player.m_rateSampleAt = player.m_ratePlayedMs = 0;
            const qint64 pos = 2'200'000;
            for (int i = 0; i <= 121; ++i)
                player.observeRatePlayback(pos - (121 - i) * 1000, 1000 + i * 1000, true);
            player.savePos(pos, 2'400'000, idx);
            player.m_closing = true;
            player.finishClose();
        };

        // Started film A (with m_req.tid), finished film B -> lookup uses full path of B and prompts B.
        {
            QSignalSpy prompt(&f.player, &PlayerModel::ratePromptRequested);
            finishFilm(1, QStringLiteral("tmdb:movie:1726"));
            QTRY_COMPARE(prompt.size(), 1);
            QCOMPARE(prompt.at(0).at(0).toString(), QStringLiteral("tmdb:movie:76338"));
            QCOMPARE(prompt.at(0).at(1).toString(), QStringLiteral("Thor 2"));
            QCOMPARE(lookups.size(), 1);
            QCOMPARE(lookups.last().queryItemValue(QStringLiteral("part")), QStringLiteral("1"));
            QCOMPARE(lookups.last().queryItemValue(QStringLiteral("type")), QStringLiteral("movie"));
            QCOMPARE(formDecode(lookups.last().queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString()), pathB);
        }

        // Empty lookup response -> no prompt emitted.
        {
            QSignalSpy prompt(&f.player, &PlayerModel::ratePromptRequested);
            finishFilm(2, QStringLiteral("tmdb:movie:1726"));
            QTRY_COMPARE(lookups.size(), 1);
            QCOMPARE(formDecode(lookups.last().queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString()), pathEmpty);
            QTest::qWait(60);
            QCOMPARE(prompt.size(), 0);
        }

        // Starting film A with empty m_req.tid and finishing film A -> lookup uses full path of A.
        {
            QSignalSpy prompt(&f.player, &PlayerModel::ratePromptRequested);
            finishFilm(0, QString());
            QTRY_COMPARE(prompt.size(), 1);
            QCOMPARE(prompt.at(0).at(0).toString(), QStringLiteral("tmdb:movie:1726"));
            QCOMPARE(prompt.at(0).at(1).toString(), QStringLiteral("Iron Man"));
            QCOMPARE(lookups.size(), 1);
            QCOMPARE(lookups.last().queryItemValue(QStringLiteral("part")), QStringLiteral("1"));
            QCOMPARE(lookups.last().queryItemValue(QStringLiteral("type")), QStringLiteral("movie"));
            QCOMPARE(formDecode(lookups.last().queryItemValue(QStringLiteral("q"), QUrl::FullyEncoded)).value_or(QString()), pathA);
        }
    }

    void collectionStandaloneSwitchingProgressAndRoomVariantChange() {
        Fixture f;
        Party party(f.api);
        PartySync partySync(f.player, party);
        QJsonArray roomActions;
        const QString p1 = QStringLiteral("ColA/01. Dune (2021) 1080p.mkv");
        const QString p2 = QStringLiteral("ColA/02. Dune Part Two (2024) 1080p.mkv");
        const QString soloPath = QStringLiteral("Dune.2021.2160p.mkv");
        const QString extPath = QStringLiteral("Dune.2021.Extended.1080p.mkv");
        const QString colBPath = QStringLiteral("ColB/03. Dune (2021) 720p.mkv");
        const QString colBFirst = QStringLiteral("ColB/01. Arrival (2016) 720p.mkv");

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonArray magnets{
                    QJsonObject{{"id", 100}, {"name", "Dune Trilogy"}, {"statusCode", 4}, {"size", 30000000000LL},
                        {"aiTitle", QJsonObject{{"base", "Dune Trilogy"}, {"status", "accepted"}, {"kind", "collection"}, {"canonical_id", "m:dune_trilogy"}}},
                        {"files", QJsonArray{
                            QJsonObject{{"type", "file"}, {"path", p1}, {"name", "01. Dune (2021) 1080p.mkv"}, {"size", 8000000000LL}, {"sourceLink", link(1, 100)}, {"tid", "tmdb:movie:438631"}},
                            QJsonObject{{"type", "file"}, {"path", p2}, {"name", "02. Dune Part Two (2024) 1080p.mkv"}, {"size", 9000000000LL}, {"sourceLink", link(2, 100)}, {"tid", "tmdb:movie:693134"}}
                        }}},
                    QJsonObject{{"id", 101}, {"name", "Dune 2021 2160p"}, {"statusCode", 4}, {"size", 40000000000LL},
                        {"tid", "tmdb:movie:438631"},
                        {"meta", QJsonObject{{"title", "Dune"}, {"year", 2021}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                        {"files", QJsonArray{
                            QJsonObject{{"type", "file"}, {"path", soloPath}, {"name", soloPath}, {"size", 40000000000LL}, {"sourceLink", link(1, 101)}}
                        }}},
                    QJsonObject{{"id", 102}, {"name", "Dune 2021 Extended 1080p"}, {"statusCode", 4}, {"size", 20000000000LL},
                        {"tid", "tmdb:movie:438631"},
                        {"meta", QJsonObject{{"title", "Dune"}, {"year", 2021}, {"kind", "movie"}, {"edition", "extended"}, {"source", "tmdb"}}},
                        {"files", QJsonArray{
                            QJsonObject{{"type", "file"}, {"path", extPath}, {"name", extPath}, {"size", 20000000000LL}, {"sourceLink", link(1, 102)}}
                        }}},
                    QJsonObject{{"id", 103}, {"name", "SciFi Collection"}, {"statusCode", 4}, {"size", 25000000000LL},
                        {"aiTitle", QJsonObject{{"base", "SciFi Collection"}, {"status", "accepted"}, {"kind", "collection"}}},
                        {"files", QJsonArray{
                            QJsonObject{{"type", "file"}, {"path", colBFirst}, {"name", "01. Arrival (2016) 720p.mkv"}, {"size", 4000000000LL}, {"sourceLink", link(1, 103)}, {"tid", "tmdb:movie:329865"}},
                            QJsonObject{{"type", "file"}, {"path", colBPath}, {"name", "03. Dune (2021) 720p.mkv"}, {"size", 3500000000LL}, {"sourceLink", link(2, 103)}, {"tid", "tmdb:movie:438631"}}
                        }}}
                };
                return json({{"magnets", magnets}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/current.iso"}});
            if (req.path == "/api/file/variant-url") return json({{"url", f.server.base() + "/switched.iso"}});
            if (req.path == "/api/playlist") {
                const int mag = QJsonDocument::fromJson(req.body).object().value("magnetId").toInt();
                return json({{"url", f.server.base() + QStringLiteral("/playlist/%1.m3u").arg(mag)}});
            }
            if (req.path == "/playlist/100.m3u") {
                const QByteArray body = "#EXTM3U\r\n"
                    "#EXTINF:-1,Dune\r\n" + f.server.base().toUtf8() + "/q1.iso?link=" + QUrl::toPercentEncoding(link(1, 100)) + "\r\n"
                    "#EXTINF:-1,Dune Part Two\r\n" + f.server.base().toUtf8() + "/q2.iso?link=" + QUrl::toPercentEncoding(link(2, 100)) + "\r\n";
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\n\r\n" + body};
            }
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", QStringLiteral("101|") + soloPath}, {"name", "Dune"}, {"variants", QJsonArray{}}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 120}, {"seq", 1}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path.endsWith("/123456/action")) {
                roomActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };
        f.library.refresh();
        QTRY_VERIFY(f.library.item(100) && f.library.item(101) && f.library.item(102) && f.library.item(103));
        f.sync.setUserId(QStringLiteral("u_9"));

        // 1. Progress sharing: standalone <-> collection part allowed; neighboring part & different edition blocked
        const QString k1 = QStringLiteral("100|") + p1;
        const QString k2 = QStringLiteral("100|") + p2;
        const QString kSolo = QStringLiteral("101|") + soloPath;
        const QString kExt = QStringLiteral("102|") + extPath;
        const QString kColB = QStringLiteral("103|") + colBPath;
        f.library.noteWatch(kSolo, 600'000, 3'600'000, QStringLiteral("tmdb:movie:438631"), 1000);
        const auto wFromSolo = f.library.watchInfoWithFallback(k1);
        QVERIFY(wFromSolo.has_value());
        QCOMPARE(wFromSolo->pos, 600'000);
        // Neighboring part of the same collection MUST NOT inherit progress
        QVERIFY(!f.library.watchInfoWithFallback(k2).has_value());
        // Different edition MUST NOT inherit progress
        QVERIFY(!f.library.watchInfoWithFallback(kExt).has_value());
        // Collection part in another collection DOES inherit progress
        const auto wColB = f.library.watchInfoWithFallback(kColB);
        QVERIFY(wColB.has_value());
        QCOMPARE(wColB->pos, 600'000);

        // 2. Switching inside PlayerModel preserves original queue and next entry
        f.play.load(100, p1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        QCOMPARE(f.player.watchKeys(), QStringList({k1, k2}));
        // Variants include standalone + ColA + ColB, excluding Extended
        QStringList vKeys;
        for (const auto &v : f.player.requestVariants()) vKeys << v.key;
        QVERIFY(vKeys.contains(k1));
        QVERIFY(vKeys.contains(kSolo));
        QVERIFY(vKeys.contains(kColB));
        QVERIFY(!vKeys.contains(kExt));
        QVERIFY(!vKeys.contains(k2));

        // Join room as guest where host only has kSolo (kColB missing from room.file.variants)
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());
        f.player.switchVariant(kColB);
        QTRY_COMPARE(f.player.activeVariantKey(), kColB);
        // Queue stays on original collection (p1, p2)
        QCOMPARE(f.player.watchKeys(), QStringList({k1, k2}));
        QCOMPARE(f.player.index(), 0);
        QCOMPARE(f.player.nextEntryTitle(), QStringLiteral("Dune Part Two"));
        // Verify variant_change sent WITH variant object and NO change_file
        QTRY_VERIFY(!roomActions.isEmpty());
        bool sawVariantWithPayload = false;
        bool sawChangeFile = false;
        for (const auto &av : roomActions) {
            const auto o = av.toObject();
            if (o.value("type").toString() == "change_file") sawChangeFile = true;
            if (o.value("type").toString() == "variant_change" && o.value("variant_key").toString() == kColB) {
                sawVariantWithPayload = o.value("variant").isObject() &&
                    o.value("variant").toObject().value("key").toString() == kColB;
            }
        }
        QVERIFY(sawVariantWithPayload);
        QVERIFY(!sawChangeFile);

        // Switching to k1 preserves mirror semantics; Extended cannot mirror
        QVERIFY(f.player.canMirrorWatch(k1));
        f.player.m_activeVariantKey = kExt;
        QVERIFY(!f.player.canMirrorWatch(k1));
    }

    void roomVariantChangeGatedToCurrentRoomFilm() {
        Fixture f;
        Party party(f.api);
        PartySync partySync(f.player, party);
        QJsonArray roomActions;
        const QString pA1 = QStringLiteral("FilmA.2160p.mkv");
        const QString pA2 = QStringLiteral("FilmA.1080p.mkv");
        const QString pB1 = QStringLiteral("FilmB.2160p.mkv");
        const QString pB2 = QStringLiteral("FilmB.720p.mkv");
        const QString kA1 = QStringLiteral("201|") + pA1;
        const QString kA2 = QStringLiteral("202|") + pA2;
        const QString kB1 = QStringLiteral("211|") + pB1;
        const QString kB2 = QStringLiteral("212|") + pB2;
        int variantDelay = 0;
        QString roomFilmKey = kA1;
        int roomSeq = 1;

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonArray magnets{
                    QJsonObject{{"id", 201}, {"name", "FilmA 2021 2160p"}, {"statusCode", 4}, {"tid", "tmdb:movie:901"},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pA1}, {"name", pA1}, {"size", 20000000000LL}, {"sourceLink", link(1, 201)}}}}},
                    QJsonObject{{"id", 202}, {"name", "FilmA 2021 1080p"}, {"statusCode", 4}, {"tid", "tmdb:movie:901"},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pA2}, {"name", pA2}, {"size", 10000000000LL}, {"sourceLink", link(1, 202)}}}}},
                    QJsonObject{{"id", 211}, {"name", "FilmB 2022 2160p"}, {"statusCode", 4}, {"tid", "tmdb:movie:902"},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB1}, {"name", pB1}, {"size", 20000000000LL}, {"sourceLink", link(1, 211)}}}}},
                    QJsonObject{{"id", 212}, {"name", "FilmB 2022 720p"}, {"statusCode", 4}, {"tid", "tmdb:movie:902"},
                        {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB2}, {"name", pB2}, {"size", 4000000000LL}, {"sourceLink", link(1, 212)}}}}}
                };
                return json({{"magnets", magnets}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/cur.iso"}});
            if (req.path == "/api/file/variant-url") return json({{"url", f.server.base() + "/var.iso"}}, 200, variantDelay);
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", roomFilmKey}, {"name", "Film"}, {"variants", QJsonArray{}}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 10}, {"seq", roomSeq}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject snapshot{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", roomFilmKey}, {"name", "Film"}, {"variants", QJsonArray{}}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 10}, {"seq", roomSeq}}}
                };
                const QJsonObject event{{"event", "state_changed"}, {"data", snapshot}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(event).toJson(QJsonDocument::Compact) + "\n\n", 40};
            }
            if (req.path.endsWith("/123456/action")) {
                roomActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(201) && f.library.item(212));
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());

        // Scenario 1: room has A, guest watches B and switches quality of B -> local switch OK, no variant_change for B
        f.play.load(211, pB1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.activeVariantKey(), kB1);
        f.player.switchVariant(kB2);
        QTRY_COMPARE(f.player.activeVariantKey(), kB2);
        QTest::qWait(150);
        for (const auto &av : roomActions) {
            QVERIFY(av.toObject().value("type").toString() != "variant_change");
        }

        // Scenario 2: room film changes via SSE while variant-url is in flight -> late reply switches locally, no variant_change
        f.play.load(201, pA1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.activeVariantKey(), kA1);
        variantDelay = 2500;
        f.player.switchVariant(kA2);
        QTRY_COMPARE(f.count("/api/file/variant-url"), 2);
        roomFilmKey = kB1;
        roomSeq = 2;
        QTRY_COMPARE_WITH_TIMEOUT(party.fileKey(), kB1, 5000);
        // Confirm the room switched BEFORE the variant-url response arrived
        QCOMPARE(f.player.activeVariantKey(), kA1);
        QTRY_COMPARE_WITH_TIMEOUT(f.player.activeVariantKey(), kA2, 5000);
        QTest::qWait(150);
        for (const auto &av : roomActions) {
            QVERIFY(av.toObject().value("type").toString() != "variant_change");
        }
    }

    void roomVariantsFilteredOnEveryRefresh() {
        Fixture f;
        Party party(f.api);
        PartySync partySync(f.player, party);
        const QString pA1 = QStringLiteral("Alpha.2021.2160p.mkv");
        const QString pA2 = QStringLiteral("Col/Alpha.2021.720p.mkv");
        const QString kA1 = QStringLiteral("301|") + pA1;
        const QString kA2 = QStringLiteral("302|") + pA2;
        const QString kRemote = QStringLiteral("999|Remote/Alpha.2021.1080p.mkv");
        QString tid302 = QStringLiteral("tmdb:movie:777");
        QString ed302 = QStringLiteral("default");

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject meta301{{"title", "Alpha"}, {"year", 2021}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}};
                const QJsonObject file301{{"type", "file"}, {"path", pA1}, {"name", pA1}, {"size", 20000000000LL}, {"sourceLink", link(1, 301)}};
                const QJsonObject mag301{{"id", 301}, {"name", "Alpha 2021 2160p"}, {"statusCode", 4}, {"tid", "tmdb:movie:777"},
                    {"meta", meta301}, {"files", QJsonArray{file301}}};
                const QJsonObject meta302{{"title", "Alpha"}, {"year", 2021}, {"kind", "movie"}, {"edition", ed302}, {"source", "tmdb"}};
                const QJsonObject file302{{"type", "file"}, {"path", pA2}, {"name", "Alpha.2021.720p.mkv"}, {"size", 4000000000LL},
                    {"sourceLink", link(1, 302)}, {"tid", tid302}, {"meta", meta302}};
                const QJsonObject file302Other{{"type", "file"}, {"path", QStringLiteral("Col/Other.2020.720p.mkv")},
                    {"name", "Other.2020.720p.mkv"}, {"size", 3500000000LL}, {"sourceLink", link(2, 302)}};
                const QJsonObject mag302{{"id", 302}, {"name", "Alpha Col"}, {"statusCode", 4},
                    {"aiTitle", QJsonObject{{"base", "Alpha Col"}, {"status", "accepted"}, {"kind", "collection"}}},
                    {"files", QJsonArray{file302, file302Other}}};
                return json({{"magnets", QJsonArray{mag301, mag302}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/cur.iso"}});
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", kA1}, {"name", "Alpha"}, {"variants", QJsonArray{
                        QJsonObject{{"key", kA1}, {"label", "4K ROOM DUP"}, {"quality", "4K"}, {"score", 400}},
                        QJsonObject{{"key", kA2}, {"label", "720p ROOM"}, {"quality", "720p"}, {"score", 100}},
                        QJsonObject{{"key", kRemote}, {"label", "1080p REMOTE"}, {"quality", "1080p"}, {"score", 300}}
                    }}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", 1}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            return json({});
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(301) && f.library.item(302));
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());
        f.play.load(301, pA1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_VERIFY(f.player.isOpen());

        auto variantKeysAndLabels = [&] {
            QMap<QString, QString> out;
            for (const auto &v : f.player.qualityVariants()) {
                const auto m = v.toMap();
                const QString k = m.value("key").toString();
                if (out.contains(k)) out.insert(QStringLiteral("__DUP__:") + k, QString());
                out.insert(k, m.value("label").toString());
            }
            return out;
        };

        const auto initial = variantKeysAndLabels();
        QVERIFY(initial.contains(kA1));
        QVERIFY(initial.contains(kA2));
        QVERIFY(initial.contains(kRemote));
        QVERIFY(!initial.contains(QStringLiteral("__DUP__:") + kA1));
        QVERIFY(!initial.contains(QStringLiteral("__DUP__:") + kA2));
        QVERIFY(!initial.contains(QStringLiteral("__DUP__:") + kRemote));
        // Local metadata wins over room label
        QVERIFY(initial.value(kA1) != QStringLiteral("4K ROOM DUP"));

        // Update 302's tid -> conflicts with 301; server still advertises kA2
        tid302 = QStringLiteral("tmdb:movie:888");
        ed302 = QStringLiteral("extended");
        f.library.refresh();
        QTRY_VERIFY(f.library.item(302)->m.files[0].tid == QStringLiteral("tmdb:movie:888"));
        QTRY_VERIFY(!variantKeysAndLabels().contains(kA2));
        // Repeated partyChanged does NOT bring kA2 back; kRemote stays
        emit f.player.partyChanged();
        const auto afterRepeat = variantKeysAndLabels();
        QVERIFY(!afterRepeat.contains(kA2));
        QVERIFY(afterRepeat.contains(kRemote));
        QVERIFY(afterRepeat.contains(kA1));
    }

    void periodicReportVariantChecksRoomFilmAndSendsValidGuestVariant() {
        Fixture f;
        Party party(f.api);
        PartySync partySync(f.player, party);
        QJsonArray roomActions;

        const QString pA = QStringLiteral("Alpha.2021.2160p.mkv");
        const QString pACol = QStringLiteral("Col/01. Alpha (2021) 720p.mkv");
        const QString pAColOther = QStringLiteral("Col/02. Beta (2020) 720p.mkv");
        const QString pB1 = QStringLiteral("Gamma.2022.1080p.mkv");
        const QString pB2 = QStringLiteral("Gamma.2022.720p.mkv");
        const QString kA = QStringLiteral("401|") + pA;
        const QString kACol = QStringLiteral("404|") + pACol;
        const QString kB1 = QStringLiteral("402|") + pB1;
        const QString kB2 = QStringLiteral("403|") + pB2;

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject magA{{"id", 401}, {"name", "Alpha 2021 2160p"}, {"statusCode", 4}, {"tid", "tmdb:movie:401"},
                    {"meta", QJsonObject{{"title", "Alpha"}, {"year", 2021}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pA}, {"name", pA}, {"size", 20000000000LL}, {"sourceLink", link(1, 401)}}}}};
                const QJsonObject magCol{{"id", 404}, {"name", "SciFi Col"}, {"statusCode", 4},
                    {"aiTitle", QJsonObject{{"base", "SciFi Col"}, {"status", "accepted"}, {"kind", "collection"}}},
                    {"files", QJsonArray{
                        QJsonObject{{"type", "file"}, {"path", pACol}, {"name", "01. Alpha (2021) 720p.mkv"}, {"size", 4000000000LL},
                            {"sourceLink", link(1, 404)}, {"tid", "tmdb:movie:401"}},
                        QJsonObject{{"type", "file"}, {"path", pAColOther}, {"name", "02. Beta (2020) 720p.mkv"}, {"size", 4000000000LL},
                            {"sourceLink", link(2, 404)}, {"tid", "tmdb:movie:499"}}
                    }}};
                const QJsonObject magB1{{"id", 402}, {"name", "Gamma 2022 1080p"}, {"statusCode", 4}, {"tid", "tmdb:movie:402"},
                    {"meta", QJsonObject{{"title", "Gamma"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB1}, {"name", pB1}, {"size", 8000000000LL}, {"sourceLink", link(1, 402)}}}}};
                const QJsonObject magB2{{"id", 403}, {"name", "Gamma 2022 720p"}, {"statusCode", 4}, {"tid", "tmdb:movie:402"},
                    {"meta", QJsonObject{{"title", "Gamma"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB2}, {"name", pB2}, {"size", 4000000000LL}, {"sourceLink", link(1, 403)}}}}};
                return json({{"magnets", QJsonArray{magA, magCol, magB1, magB2}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/cur.iso"}});
            if (req.path == "/api/file/variant-url") return json({{"url", f.server.base() + "/var.iso"}});
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", kA}, {"name", "Alpha"}, {"variants", QJsonArray{
                        QJsonObject{{"key", kB1}, {"label", "STALE B"}, {"quality", "1080p"}, {"score", 200}}
                    }}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 10}, {"seq", 1}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path.endsWith("/123456/action")) {
                roomActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(401) && f.library.item(402) && f.library.item(403) && f.library.item(404));
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());

        // 1. Negative: room has A (+ stale B in room.file.variants), player plays B with known length
        f.play.load(402, pB1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_VERIFY(f.player.isOpen());
        f.player.m_started = true;
        f.player.m_length = 5'400'000;
        f.player.m_lengthFresh = true;
        QVERIFY(!f.player.matchesCurrentRoomFile());
        // Let the real PartySync timer tick at least twice
        QEventLoop waitTicks;
        int ticks = 0;
        QTimer ticker;
        connect(&ticker, &QTimer::timeout, &waitTicks, [&] { if (++ticks >= 3) waitTicks.quit(); });
        ticker.start(350);
        waitTicks.exec();
        for (const auto &av : roomActions) {
            const auto o = av.toObject();
            if (o.value("type").toString() == "variant_change") {
                QVERIFY(o.value("variant_key").toString() != kB1);
                QVERIFY(o.value("variant_key").toString() != kB2);
            }
        }

        // 2. Positive: player opens A from admissible collection part missing from room.file.variants
        f.play.load(404, pACol);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.activeVariantKey(), kACol);
        f.player.m_started = true;
        f.player.m_length = 5'400'000;
        f.player.m_lengthFresh = true;
        QVERIFY(f.player.matchesCurrentRoomFile());
        QTRY_VERIFY(std::any_of(roomActions.cbegin(), roomActions.cend(), [&](const QJsonValue &av) {
            const auto o = av.toObject();
            return o.value("type").toString() == "variant_change" &&
                o.value("variant_key").toString() == kACol &&
                o.value("duration_ms").toVariant().toLongLong() == 5'400'000LL;
        }));
        bool sawPayload = false;
        bool sawChangeFile = false;
        for (const auto &av : roomActions) {
            const auto o = av.toObject();
            if (o.value("type").toString() == "change_file") sawChangeFile = true;
            if (o.value("type").toString() == "variant_change" && o.value("variant_key").toString() == kACol) {
                sawPayload = o.value("variant").isObject() &&
                    o.value("variant").toObject().value("key").toString() == kACol;
            }
        }
        QVERIFY(sawPayload);
        QVERIFY(!sawChangeFile);
    }

    void outboxRechecksRoomFileBeforeHttpSendAndKeepsHostOrder() {
        Fixture f;
        Party party(f.api);
        QJsonArray sent;
        int heldDelay = 0;
        bool holdFirst = false;
        const QString kA = QStringLiteral("501|A.1080p.mkv");
        const QString kA2 = QStringLiteral("501|A.720p.mkv");
        const QString kB = QStringLiteral("502|B.1080p.mkv");
        const QString kB2 = QStringLiteral("502|B.720p.mkv");
        QString roomFilmKey = kA;
        int roomSeq = 1;
        QString hostKey = QStringLiteral("host-client");
        QString memberId = QStringLiteral("guest");

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", hostKey},
                    {"file", QJsonObject{{"key", roomFilmKey}, {"name", "Film"}, {"variants", QJsonArray{}}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", roomSeq}}}
                }}, {"member", QJsonObject{{"id", memberId}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject snapshot{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", hostKey},
                    {"file", QJsonObject{{"key", roomFilmKey}, {"name", "Film"}, {"variants", QJsonArray{}}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", roomSeq}}}
                };
                const QJsonObject event{{"event", "state_changed"}, {"data", snapshot}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(event).toJson(QJsonDocument::Compact) + "\n\n", 20};
            }
            if (req.path.endsWith("/123456/action")) {
                const auto body = QJsonDocument::fromJson(req.body).object();
                sent.append(body);
                if (holdFirst) {
                    holdFirst = false;
                    return json({}, 200, heldDelay);
                }
                return json({});
            }
            return json({});
        };

        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());
        QTRY_COMPARE(party.fileKey(), kA);

        // Hold response to action #1 so outbox stays busy while room changes to B via SSE
        holdFirst = true;
        heldDelay = 2500;
        party.sendVariantChange(kA, nullptr, QStringLiteral("123456"), kA);
        QTRY_COMPARE(sent.size(), 1);
        const PartyVariant vA2{kA2, QStringLiteral("720p A"), QStringLiteral("720p")};
        party.sendVariantChange(kA2, &vA2, QStringLiteral("123456"), kA);

        // Deliver film switch to B via real SSE BEFORE action #1 returns
        roomFilmKey = kB;
        roomSeq = 2;
        QTRY_COMPARE_WITH_TIMEOUT(party.fileKey(), kB, 5000);
        const PartyVariant vB2{kB2, QStringLiteral("720p B"), QStringLiteral("720p")};
        party.sendVariantChange(kB2, &vB2, QStringLiteral("123456"), kB);

        // Wait until valid B arrives on FakeServer
        QTRY_VERIFY_WITH_TIMEOUT(std::any_of(sent.cbegin(), sent.cend(), [&](const QJsonValue &v) {
            return v.toObject().value("type").toString() == "variant_change" &&
                v.toObject().value("variant_key").toString() == kB2;
        }), 5000);

        // Stale variant_change for A must NOT have been sent
        for (const auto &v : sent) {
            const auto o = v.toObject();
            if (o.value("type").toString() == "variant_change") {
                QVERIFY(o.value("variant_key").toString() != kA2);
            }
        }

        // Positive host order: putFilm(ep2) followed immediately by sendVariantChange(ep2Variant)
        party.leave();
        Party hostParty(f.api);
        sent = QJsonArray{};
        hostKey = hostParty.myKey();
        memberId = QStringLiteral("host");
        const QString ep1 = QStringLiteral("601|Ep1.1080p.mkv");
        const QString ep2 = QStringLiteral("602|Ep2.1080p.mkv");
        const QString ep2VarKey = QStringLiteral("602|Ep2.720p.mkv");
        roomFilmKey = ep1;
        roomSeq = 3;
        hostParty.join(QStringLiteral("123456"));
        QTRY_VERIFY(hostParty.isHost());
        const PartyVariant ep2Var{ep2VarKey, QStringLiteral("720p Ep2"), QStringLiteral("720p")};
        hostParty.putFilm(PartyFileRef{ep2, QStringLiteral("Ep2"), std::nullopt, std::nullopt, {ep2Var}});
        hostParty.sendVariantChange(ep2VarKey, &ep2Var, QStringLiteral("123456"), ep2);
        QTRY_VERIFY_WITH_TIMEOUT(std::any_of(sent.cbegin(), sent.cend(), [&](const QJsonValue &v) {
            return v.toObject().value("type").toString() == "variant_change" &&
                v.toObject().value("variant_key").toString() == ep2VarKey;
        }), 5000);
        int changeIdx = -1, varIdx = -1;
        for (int i = 0; i < sent.size(); ++i) {
            const auto o = sent[i].toObject();
            if (o.value("type").toString() == "change_file" && o.value("file").toObject().value("key").toString() == ep2) changeIdx = i;
            if (o.value("type").toString() == "variant_change" && o.value("variant_key").toString() == ep2VarKey) varIdx = i;
        }
        QVERIFY(changeIdx >= 0 && varIdx > changeIdx);
    }

    void remoteRoomFileMissingLocallyWithStaleVariantBlocksReportAndManualSwitch() {
        Fixture f;
        Party party(f.api);
        PartySync partySync(f.player, party);
        QJsonArray roomActions;

        const QString pB1 = QStringLiteral("Gamma.2022.1080p.mkv");
        const QString pB2 = QStringLiteral("Gamma.2022.720p.mkv");
        const QString kB1 = QStringLiteral("402|") + pB1;
        const QString kB2 = QStringLiteral("403|") + pB2;
        const QString kRemoteA = QStringLiteral("999|Remote/Alpha.2021.2160p.mkv");

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject magB1{{"id", 402}, {"name", "Gamma 2022 1080p"}, {"statusCode", 4}, {"tid", "tmdb:movie:402"},
                    {"meta", QJsonObject{{"title", "Gamma"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB1}, {"name", pB1}, {"size", 8000000000LL}, {"sourceLink", link(1, 402)}}}}};
                const QJsonObject magB2{{"id", 403}, {"name", "Gamma 2022 720p"}, {"statusCode", 4}, {"tid", "tmdb:movie:402"},
                    {"meta", QJsonObject{{"title", "Gamma"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB2}, {"name", pB2}, {"size", 4000000000LL}, {"sourceLink", link(1, 403)}}}}};
                return json({{"magnets", QJsonArray{magB1, magB2}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/cur.iso"}});
            if (req.path == "/api/file/variant-url") return json({{"url", f.server.base() + "/var.iso"}});
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", kRemoteA}, {"name", "Alpha"}, {"variants", QJsonArray{
                        QJsonObject{{"key", kB1}, {"label", "STALE B1"}, {"quality", "1080p"}, {"score", 200}}
                    }}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 10}, {"seq", 1}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path.endsWith("/123456/action")) {
                roomActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(402) && f.library.item(403));
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());

        f.play.load(402, pB1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.activeVariantKey(), kB1);
        f.player.m_started = true;
        f.player.m_length = 5'400'000;
        f.player.m_lengthFresh = true;

        // Remote main file A is missing locally; stale B1 in room.file.variants must NOT match
        QVERIFY(!f.player.matchesCurrentRoomFile());
        QVERIFY(!f.player.canReportRoomVariant(kB1));
        QVERIFY(!f.player.canReportRoomVariant(kB2));

        // Let real PartySync ticks run
        QEventLoop waitTicks;
        int ticks = 0;
        QTimer ticker;
        connect(&ticker, &QTimer::timeout, &waitTicks, [&] { if (++ticks >= 3) waitTicks.quit(); });
        ticker.start(350);
        waitTicks.exec();

        // Manual switch to local B2 succeeds locally and does NOT emit variant_change
        f.player.switchVariant(kB2);
        QTRY_COMPARE(f.player.activeVariantKey(), kB2);
        QTest::qWait(150);
        for (const auto &av : roomActions) {
            const auto o = av.toObject();
            QVERIFY(o.value("type").toString() != "variant_change");
        }
    }

    void missingSourcePathBlocksStaleRoomVariantAndDirectMatchStillWorks() {
        Fixture f;
        Party party(f.api);
        PartySync partySync(f.player, party);
        QJsonArray roomActions;

        const QString pB1 = QStringLiteral("Gamma.2022.1080p.mkv");
        const QString pB2 = QStringLiteral("Gamma.2022.720p.mkv");
        const QString kB1 = QStringLiteral("402|") + pB1;
        const QString kB2 = QStringLiteral("403|") + pB2;
        const QString kRemoteA = QStringLiteral("999|Remote/Alpha.2021.2160p.mkv");
        QString roomFileKey = kRemoteA;
        int roomSeq = 1;
        bool dropB1Path = false;

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject magB1{{"id", 402}, {"name", "Gamma 2022 1080p"}, {"statusCode", 4}, {"tid", "tmdb:movie:402"},
                    {"meta", QJsonObject{{"title", "Gamma"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", dropB1Path ? QStringLiteral("Other.mkv") : pB1},
                        {"name", dropB1Path ? QStringLiteral("Other.mkv") : pB1}, {"size", 8000000000LL}, {"sourceLink", link(1, 402)}}}}};
                const QJsonObject magB2{{"id", 403}, {"name", "Gamma 2022 720p"}, {"statusCode", 4}, {"tid", "tmdb:movie:402"},
                    {"meta", QJsonObject{{"title", "Gamma"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pB2}, {"name", pB2}, {"size", 4000000000LL}, {"sourceLink", link(1, 403)}}}}};
                return json({{"magnets", QJsonArray{magB1, magB2}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/cur.iso"}});
            if (req.path == "/api/file/variant-url") return json({{"url", f.server.base() + "/var.iso"}});
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", roomFileKey}, {"name", "Alpha"}, {"canonical_id", "m:gamma"}, {"edition", "default"}, {"variants", QJsonArray{
                        QJsonObject{{"key", kB1}, {"label", "STALE B1"}, {"quality", "1080p"}, {"score", 200}}
                    }}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 10}, {"seq", roomSeq}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject snapshot{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "host-client"},
                    {"file", QJsonObject{{"key", roomFileKey}, {"name", "Film"}, {"variants", QJsonArray{}}}},
                    {"state", QJsonObject{{"playing", true}, {"pos", 10}, {"seq", roomSeq}}}
                };
                const QJsonObject event{{"event", "state_changed"}, {"data", snapshot}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(event).toJson(QJsonDocument::Compact) + "\n\n", 20};
            }
            if (req.path.endsWith("/123456/action")) {
                roomActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(402) && f.library.item(403));
        party.join(QStringLiteral("123456"));
        QTRY_VERIFY(party.guest());

        f.play.load(402, pB1);
        QTRY_VERIFY(f.play.canWatch());
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.activeVariantKey(), kB1);
        f.player.m_started = true;
        f.player.m_length = 5'400'000;
        f.player.m_lengthFresh = true;

        // Refresh library so ONLY path pB1 disappears while magnet 402 stays known
        dropB1Path = true;
        f.library.refresh();
        QTRY_VERIFY(!f.library.filmSource(kB1).has_value() && f.library.item(402) != nullptr);
        QVERIFY(f.player.isOpen());
        QVERIFY(!f.player.matchesCurrentRoomFile());
        QVERIFY(!f.player.canReportRoomVariant(kB1));
        QVERIFY(!f.player.canReportRoomVariant(kB2));

        QEventLoop waitTicks;
        int ticks = 0;
        QTimer ticker;
        connect(&ticker, &QTimer::timeout, &waitTicks, [&] { if (++ticks >= 3) waitTicks.quit(); });
        ticker.start(350);
        waitTicks.exec();

        f.player.switchVariant(kB2);
        QTRY_COMPARE(f.player.activeVariantKey(), kB2);
        QTest::qWait(150);
        for (const auto &av : roomActions) {
            QVERIFY(av.toObject().value("type").toString() != "variant_change");
        }

        // Positive control: direct match against room main key succeeds even though path B1 is absent locally
        roomFileKey = kB1;
        roomSeq = 2;
        QTRY_COMPARE_WITH_TIMEOUT(party.fileKey(), kB1, 5000);
        QVERIFY(f.player.matchesCurrentRoomFile());
    }

    void hostPublishesExactPartIdAndEditionAndGuestValidatesAgainstIt() {
        Fixture f;
        Party hostParty(f.api);
        QJsonArray hostActions;
        const QString p1 = QStringLiteral("Col/01. Dune (2021) Extended.mkv");
        const QString p2 = QStringLiteral("Col/02. Mystery (2022).mkv");
        const QString k1 = QStringLiteral("700|") + p1;
        const QString k2 = QStringLiteral("700|") + p2;
        const QString soloPath = QStringLiteral("Dune.2160p.Extended.mkv");
        const QString soloKey = QStringLiteral("703|") + soloPath;
        QString hostKey = hostParty.myKey();

        f.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject meta1{{"title", "Dune"}, {"year", 2021}, {"kind", "movie"}, {"edition", "extended"}, {"source", "tmdb"}};
                const QJsonObject f1{{"type", "file"}, {"path", p1}, {"name", "01. Dune (2021) Extended.mkv"}, {"size", 8000000000LL},
                    {"sourceLink", link(1, 700)}, {"tid", "cid:m:dune"}, {"meta", meta1}};
                const QJsonObject f2{{"type", "file"}, {"path", p2}, {"name", "02. Mystery (2022).mkv"}, {"size", 7000000000LL},
                    {"sourceLink", link(2, 700)}};
                const QJsonObject col{{"id", 700}, {"name", "Dune Collection"}, {"statusCode", 4}, {"tid", "tmdb:movie:999999"},
                    {"meta", QJsonObject{{"title", "Dune Collection"}, {"year", 2021}, {"kind", "collection"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"aiTitle", QJsonObject{{"base", "Dune Collection"}, {"status", "accepted"}, {"kind", "collection"}, {"canonical_id", "m:col_wrap"}, {"edition", "default"}}},
                    {"files", QJsonArray{f1, f2}}};
                const QJsonObject solo{{"id", 703}, {"name", "Dune 2021 Extended 2160p"}, {"statusCode", 4},
                    {"tid", "tmdb:movie:7001"}, {"meta", meta1},
                    {"aiTitle", QJsonObject{{"base", "Dune"}, {"status", "accepted"}, {"kind", "movie"}, {"canonical_id", "m:dune"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", soloPath}, {"name", soloPath},
                        {"size", 12000000000LL}, {"sourceLink", link(1, 703)}}}}};
                return json({{"magnets", QJsonArray{col, solo}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", f.server.base() + "/cur.iso"}});
            if (req.path == "/api/playlist") return json({{"url", f.server.base() + "/playlist/700.m3u"}});
            if (req.path == "/playlist/700.m3u") {
                const QByteArray body = "#EXTM3U\r\n"
                    "#EXTINF:-1,Dune\r\n" + f.server.base().toUtf8() + "/q1.iso?link=" + QUrl::toPercentEncoding(link(1, 700)) + "\r\n"
                    "#EXTINF:-1,Mystery\r\n" + f.server.base().toUtf8() + "/q2.iso?link=" + QUrl::toPercentEncoding(link(2, 700)) + "\r\n";
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\n\r\n" + body};
            }
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", hostKey},
                    {"state", QJsonObject{{"playing", false}, {"seq", 1}}}
                }}, {"member", QJsonObject{{"id", "host"}}}});
            }
            if (req.path.contains("/123456/events?"))
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"};
            if (req.path.endsWith("/123456/action")) {
                hostActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };

        f.library.refresh();
        QTRY_VERIFY(f.library.item(700) && f.library.item(703));
        hostParty.join(QStringLiteral("123456"));
        QTRY_VERIFY(hostParty.isHost());

        // 1. Real PlayModel::selectFilm() publishes part 1 with its own tid & edition: extended
        f.play.load(700, p1);
        QTRY_VERIFY(f.play.canSelectFilm());
        QVERIFY(f.play.selectFilm());
        QTRY_VERIFY(std::any_of(hostActions.cbegin(), hostActions.cend(), [&](const QJsonValue &v) {
            return v.toObject().value("type").toString() == "change_file";
        }));
        const QJsonObject part1File = hostActions[0].toObject().value("file").toObject();
        QCOMPARE(part1File.value("key").toString(), k1);
        QCOMPARE(part1File.value("canonical_id").toString(), QStringLiteral("cid:m:dune"));
        QCOMPARE(part1File.value("edition").toString(), QStringLiteral("extended"));

        // 2. Host opens collection and advances to part 2 (no reliable file.tid) -> PartySync::onEntry sends no canonical_id
        hostActions = QJsonArray{};
        PartySync hostSync(f.player, hostParty);
        f.play.play();
        f.player.start(&f.play);
        QTRY_COMPARE(f.player.queueState(), State::Ready);
        f.player.playNext();
        QTRY_VERIFY(std::any_of(hostActions.cbegin(), hostActions.cend(), [&](const QJsonValue &v) {
            return v.toObject().value("type").toString() == "change_file" &&
                v.toObject().value("file").toObject().value("key").toString() == k2;
        }));
        QJsonObject part2File;
        for (const auto &v : hostActions) {
            if (v.toObject().value("type").toString() == "change_file" &&
                v.toObject().value("file").toObject().value("key").toString() == k2) {
                part2File = v.toObject().value("file").toObject();
            }
        }
        QVERIFY(!part2File.contains("canonical_id"));
        QCOMPARE(part2File.value("edition").toString(), QStringLiteral("default"));

        f.play.load(703, soloPath);
        QTRY_VERIFY(f.play.canSelectFilm());
        QVERIFY(f.play.selectFilm());
        const auto soloAction = [&](const QJsonValue &value) {
            const auto body = value.toObject();
            return body.value("type").toString() == "change_file" &&
                body.value("file").toObject().value("key").toString() == soloKey;
        };
        QTRY_VERIFY(std::any_of(hostActions.cbegin(), hostActions.cend(), soloAction));
        const auto solo = std::find_if(hostActions.cbegin(), hostActions.cend(), soloAction);
        const QJsonObject soloFile = (*solo).toObject().value("file").toObject();
        QCOMPARE(soloFile.value("canonical_id").toString(), QStringLiteral("tmdb:movie:7001"));

        // 3. Guest without magnet 700 validates exact part1File JSON: extended passes, default & missing-edition fail
        Fixture g;
        Party guestParty(g.api);
        PartySync guestSync(g.player, guestParty);
        QJsonArray guestActions;
        const QString pExt = QStringLiteral("Dune.2021.Extended.mkv");
        const QString pDef = QStringLiteral("Dune.2021.mkv");
        QJsonObject servedRoomFile = part1File;
        int guestSeq = 1;
        g.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject ai{{"base", "Dune"}, {"status", "accepted"}, {"kind", "movie"}, {"canonical_id", "m:dune"}};
                const QJsonObject ext{{"id", 701}, {"name", "Dune 2021 Extended 1080p"}, {"statusCode", 4}, {"tid", "tmdb:movie:7002"}, {"aiTitle", ai},
                    {"meta", QJsonObject{{"title", "Dune"}, {"year", 2021}, {"kind", "movie"}, {"edition", "extended"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pExt}, {"name", pExt}, {"size", 10000000000LL}, {"sourceLink", link(1, 701)}}}}};
                const QJsonObject def{{"id", 702}, {"name", "Dune 2021 1080p"}, {"statusCode", 4}, {"tid", "tmdb:movie:7002"}, {"aiTitle", ai},
                    {"meta", QJsonObject{{"title", "Dune"}, {"year", 2021}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", pDef}, {"name", pDef}, {"size", 9000000000LL}, {"sourceLink", link(1, 702)}}}}};
                return json({{"magnets", QJsonArray{ext, def}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", g.server.base() + "/cur.iso"}});
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "other-host"},
                    {"file", servedRoomFile},
                    {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", guestSeq}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject snap{{"id", "123456"}, {"host_id", "host"}, {"host_key", "other-host"},
                    {"file", servedRoomFile}, {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", guestSeq}}}};
                const QJsonObject ev{{"event", "state_changed"}, {"data", snap}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(ev).toJson(QJsonDocument::Compact) + "\n\n", 20};
            }
            if (req.path.endsWith("/123456/action")) {
                guestActions.append(QJsonDocument::fromJson(req.body).object());
                return json({});
            }
            return json({});
        };

        g.library.refresh();
        QTRY_VERIFY(g.library.item(701) && g.library.item(702));
        guestParty.join(QStringLiteral("123456"));
        QTRY_VERIFY(guestParty.guest());

        // Extended guest matches and emits variant_change with duration_ms
        g.play.load(701, pExt);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_VERIFY(g.player.isOpen());
        g.player.m_started = true;
        g.player.m_length = 6'000'000;
        g.player.m_lengthFresh = true;
        QVERIFY(g.player.matchesCurrentRoomFile());
        QTRY_VERIFY(std::any_of(guestActions.cbegin(), guestActions.cend(), [&](const QJsonValue &v) {
            return v.toObject().value("type").toString() == "variant_change" &&
                v.toObject().value("variant_key").toString() == QStringLiteral("701|") + pExt &&
                v.toObject().value("duration_ms").toVariant().toLongLong() == 6'000'000LL;
        }));

        // Default guest is rejected against extended room file
        g.play.load(702, pDef);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.activeVariantKey(), QStringLiteral("702|") + pDef);
        QVERIFY(!g.player.matchesCurrentRoomFile());

        // Missing edition in incomplete room message fails even for default guest
        QJsonObject noEdition = part1File;
        noEdition.remove("edition");
        servedRoomFile = noEdition;
        guestSeq = 2;
        QTRY_VERIFY(!guestParty.file()->edition.has_value());
        QVERIFY(!g.player.matchesCurrentRoomFile());

        // Same AI alias and edition, but a different confirmed TMDB ID must block the guest.
        servedRoomFile = soloFile;
        guestSeq = 3;
        QTRY_COMPARE(guestParty.fileKey(), soloKey);
        g.play.load(701, pExt);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.activeVariantKey(), QStringLiteral("701|") + pExt);
        QVERIFY(!g.player.matchesCurrentRoomFile());
        QVERIFY(!g.player.canReportRoomVariant(QStringLiteral("701|") + pExt, nullptr));
    }

    void guestAliasControlsAndPersonalPlaybackControl() {
        Fixture g;
        Party guestParty(g.api);
        PartySync guestSync(g.player, guestParty);

        const QString colPart1 = QStringLiteral("01. Secret (2022) Extended.mkv");
        const QString colPart2 = QStringLiteral("02. Sequel (2024).mkv");
        const QString colPart1Key = QStringLiteral("800|") + colPart1;
        const QString soloAliasPath = QStringLiteral("Secret.2022.Extended.1080p.mkv");
        const QString soloAliasKey = QStringLiteral("801|") + soloAliasPath;
        const QString wrongTmdbPath = QStringLiteral("Secret.WrongTmdb.2022.Extended.mkv");
        const QString wrongTmdbKey = QStringLiteral("802|") + wrongTmdbPath;
        const QString wrongEditionPath = QStringLiteral("Secret.2022.Theatrical.mkv");
        const QString wrongEditionKey = QStringLiteral("803|") + wrongEditionPath;

        QJsonObject servedRoomFile{
            {"key", "999|Remote.Secret.2022.Extended.mkv"},
            {"title", "Secret"},
            {"canonical_id", "cid:m:secret"},
            {"edition", "extended"},
            {"variants", QJsonArray{}}
        };
        int guestSeq = 1;
        g.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject aiExt{{"base", "Secret"}, {"status", "accepted"}, {"kind", "movie"},
                    {"canonical_id", "m:secret"}, {"edition", "extended"}};
                const QJsonObject aiDef{{"base", "Secret"}, {"status", "accepted"}, {"kind", "movie"},
                    {"canonical_id", "m:secret"}, {"edition", "default"}};
                const QJsonObject soloAlias{
                    {"id", 801}, {"name", "Secret 2022 Extended 1080p"}, {"statusCode", 4},
                    {"meta", QJsonObject{{"title", "Secret"}, {"year", 2022}, {"kind", "movie"}, {"edition", "extended"}, {"source", "tmdb"}}},
                    {"aiTitle", aiExt},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", soloAliasPath}, {"name", soloAliasPath},
                        {"size", 9000000000LL}, {"sourceLink", link(1, 801)}}}}
                };
                const QJsonObject col{
                    {"id", 800}, {"name", "Secret Collection"}, {"statusCode", 4},
                    {"meta", QJsonObject{{"title", "Secret Collection"}, {"year", 2022}, {"kind", "collection"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"aiTitle", QJsonObject{{"base", "Secret Collection"}, {"status", "accepted"}, {"kind", "collection"}, {"edition", "default"}}},
                    {"files", QJsonArray{
                        QJsonObject{{"type", "file"}, {"path", colPart1}, {"name", colPart1}, {"tid", "tmdb:movie:8801"},
                            {"meta", QJsonObject{{"title", "Secret"}, {"year", 2022}, {"kind", "movie"}, {"edition", "extended"}, {"source", "tmdb"}}},
                            {"size", 8000000000LL}, {"sourceLink", link(1, 800)}},
                        QJsonObject{{"type", "file"}, {"path", colPart2}, {"name", colPart2}, {"tid", "tmdb:movie:8809"},
                            {"meta", QJsonObject{{"title", "Sequel"}, {"year", 2024}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                            {"size", 8000000000LL}, {"sourceLink", link(2, 800)}}
                    }}
                };
                const QJsonObject wrongTmdb{
                    {"id", 802}, {"name", "Secret 2022 Extended 720p"}, {"statusCode", 4},
                    {"tid", "tmdb:movie:8802"},
                    {"meta", QJsonObject{{"title", "Secret"}, {"year", 2022}, {"kind", "movie"}, {"edition", "extended"}, {"source", "tmdb"}}},
                    {"aiTitle", aiExt},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", wrongTmdbPath}, {"name", wrongTmdbPath},
                        {"size", 5000000000LL}, {"sourceLink", link(1, 802)}}}}
                };
                const QJsonObject wrongEdition{
                    {"id", 803}, {"name", "Secret 2022 1080p"}, {"statusCode", 4},
                    {"meta", QJsonObject{{"title", "Secret"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"aiTitle", aiDef},
                    {"files", QJsonArray{QJsonObject{{"type", "file"}, {"path", wrongEditionPath}, {"name", wrongEditionPath},
                        {"size", 6000000000LL}, {"sourceLink", link(1, 803)}}}}
                };
                return json({{"magnets", QJsonArray{col, soloAlias, wrongTmdb, wrongEdition}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", g.server.base() + "/cur.iso"}});
            if (req.path == "/api/playlist") return json({{"url", g.server.base() + "/playlist/800.m3u"}});
            if (req.path == "/playlist/800.m3u") {
                const QByteArray body = "#EXTM3U\r\n"
                    "#EXTINF:-1,Secret\r\n" + g.server.base().toUtf8() + "/p1.iso?link=" + QUrl::toPercentEncoding(link(1, 800)) + "\r\n"
                    "#EXTINF:-1,Sequel\r\n" + g.server.base().toUtf8() + "/p2.iso?link=" + QUrl::toPercentEncoding(link(2, 800)) + "\r\n";
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\n\r\n" + body};
            }
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "other-host"},
                    {"file", servedRoomFile},
                    {"state", QJsonObject{{"playing", true}, {"pos", 12}, {"seq", guestSeq}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject snap{{"id", "123456"}, {"host_id", "host"}, {"host_key", "other-host"},
                    {"file", servedRoomFile}, {"state", QJsonObject{{"playing", true}, {"pos", 12}, {"seq", guestSeq}}}};
                const QJsonObject ev{{"event", "state_changed"}, {"data", snap}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(ev).toJson(QJsonDocument::Compact) + "\n\n", 20};
            }
            return json({});
        };

        g.library.refresh();
        QTRY_VERIFY(g.library.item(800) && g.library.item(801) && g.library.item(802) && g.library.item(803));
        guestParty.join(QStringLiteral("123456"));
        QTRY_VERIFY(guestParty.guest());
        const auto resetRate = qScopeGuard([] { Store::of(QStringLiteral("player_ui")).put(QStringLiteral("rate"), std::nullopt); });

        // 1. Standalone compatible local source with bare m:secret vs room cid:m:secret (absent from room.file.variants)
        g.play.load(801, soloAliasPath);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_VERIFY(g.player.isOpen());
        g.player.m_started = true;
        g.player.m_length = 6'000'000;
        g.player.m_lengthFresh = true;
        g.player.roomSeekTo(30'000);
        QCOMPARE(g.player.time(), 30'000LL);
        QCOMPARE(g.player.currentWatchKey(), soloAliasKey);
        QVERIFY(guestParty.file()->variants.isEmpty());
        QVERIFY(g.player.matchesCurrentRoomFile());
        QVERIFY(g.player.followsRoomFile());
        QVERIFY(g.player.partyGuest());
        QVERIFY(g.player.partyFilm());
        // Manual seek and speed change are blocked; room seek applies
        g.player.seekTo(90'000);
        QCOMPARE(g.player.time(), 30'000LL);
        g.player.seekBy(10'000);
        QCOMPARE(g.player.time(), 30'000LL);
        const double beforeRate = g.player.rate();
        g.player.setSpeed(1.5);
        QCOMPARE(g.player.rate(), beforeRate);
        g.player.roomSeekTo(45'000);
        QCOMPARE(g.player.time(), 45'000LL);

        // 2. Compatible collection part (absent from room.file.variants): manual part switch, seek and speed are blocked
        servedRoomFile = QJsonObject{
            {"key", "998|Remote.Tmdb.Secret.mkv"},
            {"title", "Secret"},
            {"canonical_id", "tmdb:movie:8801"},
            {"edition", "extended"},
            {"variants", QJsonArray{}}
        };
        guestSeq = 2;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("998|Remote.Tmdb.Secret.mkv"));
        g.play.load(800, colPart1);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.queueState(), State::Ready);
        QCOMPARE(g.player.currentWatchKey(), colPart1Key);
        g.player.m_started = true;
        g.player.m_length = 6'000'000;
        g.player.m_lengthFresh = true;
        QVERIFY(g.player.matchesCurrentRoomFile());
        QVERIFY(g.player.followsRoomFile());
        QVERIFY(g.player.partyGuest());
        QVERIFY(g.player.partyFilm());
        g.player.playEntry(1);
        QCOMPARE(g.player.index(), 0);
        g.player.roomSeekTo(25'000);
        QCOMPARE(g.player.time(), 25'000LL);
        g.player.seekTo(75'000);
        QCOMPARE(g.player.time(), 25'000LL);
        g.player.setSpeed(1.75);
        QCOMPARE(g.player.rate(), beforeRate);

        // 3. Control: different confirmed TMDB ID (even with same AI alias, same edition, and STALE room.file.variants entry)
        servedRoomFile = QJsonObject{
            {"key", "998|Remote.Tmdb.Secret.mkv"},
            {"title", "Secret"},
            {"canonical_id", "tmdb:movie:8801"},
            {"edition", "extended"},
            {"variants", QJsonArray{QJsonObject{{"key", wrongTmdbKey}, {"label", "STALE"}}}}
        };
        guestSeq = 3;
        QTRY_VERIFY(!guestParty.file()->variants.isEmpty());
        g.play.load(802, wrongTmdbPath);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.currentWatchKey(), wrongTmdbKey);
        g.player.m_started = true;
        g.player.m_length = 6'000'000;
        g.player.m_lengthFresh = true;
        QVERIFY(!g.player.matchesCurrentRoomFile());
        QVERIFY(!g.player.followsRoomFile());
        QVERIFY(!g.player.partyGuest());
        QVERIFY(!g.player.partyFilm());
        g.player.seekTo(55'000);
        QCOMPARE(g.player.time(), 55'000LL);
        g.player.setSpeed(1.5);
        QCOMPARE(g.player.rate(), 1.5);

        // 4. Control: different edition (even with equivalent CID and STALE room.file.variants entry)
        servedRoomFile = QJsonObject{
            {"key", "999|Remote.Secret.2022.Extended.mkv"},
            {"title", "Secret"},
            {"canonical_id", "cid:m:secret"},
            {"edition", "extended"},
            {"variants", QJsonArray{QJsonObject{{"key", wrongEditionKey}, {"label", "STALE"}}}}
        };
        guestSeq = 4;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("999|Remote.Secret.2022.Extended.mkv"));
        g.play.load(803, wrongEditionPath);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.currentWatchKey(), wrongEditionKey);
        g.player.m_started = true;
        g.player.m_length = 6'000'000;
        g.player.m_lengthFresh = true;
        QVERIFY(!g.player.matchesCurrentRoomFile());
        QVERIFY(!g.player.followsRoomFile());
        QVERIFY(!g.player.partyGuest());
        QVERIFY(!g.player.partyFilm());
        g.player.seekTo(66'000);
        QCOMPARE(g.player.time(), 66'000LL);
        g.player.setSpeed(1.25);
        QCOMPARE(g.player.rate(), 1.25);
        g.player.setSpeed(1.0);

        // 5. Neighbor queue entry: stale variant pointing at part 2 MUST NOT auto-switch the guest from part 1
        const QString colPart2Key = QStringLiteral("800|") + colPart2;
        servedRoomFile = QJsonObject{
            {"key", "998|Remote.Tmdb.Secret.mkv"},
            {"title", "Secret"},
            {"canonical_id", "tmdb:movie:8801"},
            {"edition", "extended"},
            {"variants", QJsonArray{}}
        };
        guestSeq = 5;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("998|Remote.Tmdb.Secret.mkv"));
        g.play.load(800, colPart1);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.queueState(), State::Ready);
        QCOMPARE(g.player.index(), 0);
        g.player.m_started = true;

        // 5a. Room switches to an unrelated movie whose stale variants list neighbor colPart2Key
        servedRoomFile = QJsonObject{
            {"key", "997|Remote.Other.mkv"},
            {"title", "Other"},
            {"canonical_id", "tmdb:movie:8899"},
            {"edition", "extended"},
            {"variants", QJsonArray{QJsonObject{{"key", colPart2Key}, {"label", "STALE PART 2"}}}}
        };
        guestSeq = 6;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("997|Remote.Other.mkv"));
        QCOMPARE(g.player.findEpisodeIndex(*guestParty.file()), -1);
        QVERIFY(!g.player.followsRoomFile());
        QCOMPARE(g.player.index(), 0);

        // 5b. Same TMDB ID as part 2, wrong edition, stale colPart2Key in variants -> still no switch
        servedRoomFile = QJsonObject{
            {"key", "996|Remote.Sequel.Extended.mkv"},
            {"title", "Sequel Extended"},
            {"canonical_id", "tmdb:movie:8809"},
            {"edition", "extended"},
            {"variants", QJsonArray{QJsonObject{{"key", colPart2Key}, {"label", "STALE PART 2"}}}}
        };
        guestSeq = 7;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("996|Remote.Sequel.Extended.mkv"));
        QCOMPARE(g.player.findEpisodeIndex(*guestParty.file()), -1);
        QVERIFY(!g.player.followsRoomFile());
        QCOMPARE(g.player.index(), 0);

        // 5c. Positive control: confirmed matching TMDB ID and edition for part 2 auto-switches to index 1
        servedRoomFile = QJsonObject{
            {"key", "995|Remote.Sequel.Default.mkv"},
            {"title", "Sequel"},
            {"canonical_id", "tmdb:movie:8809"},
            {"edition", "default"},
            {"variants", QJsonArray{}}
        };
        guestSeq = 8;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("995|Remote.Sequel.Default.mkv"));
        QCOMPARE(g.player.findEpisodeIndex(*guestParty.file()), 1);
        QTRY_COMPARE(g.player.index(), 1);
    }

    void movieRoomFileCannotMatchOrSwitchToSeriesEpisode() {
        Fixture g;
        Party guestParty(g.api);
        PartySync guestSync(g.player, guestParty);

        const QString ep1 = QStringLiteral("Show.S01E01.mkv");
        const QString ep2 = QStringLiteral("Show.S01E02.mkv");
        const QString ep1Key = QStringLiteral("80|") + ep1;
        const QString ep2Key = QStringLiteral("80|") + ep2;
        const QString moviePath = QStringLiteral("SomeMovie.2022.mkv");
        const QString movieKey = QStringLiteral("90|") + moviePath;

        QJsonObject servedRoomFile{
            {"key", ep1Key},
            {"title", "Show S01E01"},
            {"canonical_id", "s:80"},
            {"variants", QJsonArray{}}
        };
        int guestSeq = 1;
        g.server.respond = [&](const FakeServer::Request &req) {
            if (req.path == "/api/session") return json({{"authenticated", true}});
            if (req.path == "/api/library") {
                const QJsonObject show{
                    {"id", 80}, {"name", "Show S01"}, {"statusCode", 4},
                    {"aiTitle", QJsonObject{{"base", "Show"}, {"status", "accepted"}, {"kind", "series"}, {"canonical_id", "s:80"}}},
                    {"files", QJsonArray{
                        QJsonObject{{"type", "file"}, {"path", ep1}, {"name", ep1}, {"size", 600000000}, {"sourceLink", link(1, 80)}},
                        QJsonObject{{"type", "file"}, {"path", ep2}, {"name", ep2}, {"size", 600000000}, {"sourceLink", link(2, 80)}}
                    }}
                };
                const QJsonObject movie{
                    {"id", 90}, {"name", "SomeMovie 2022 1080p"}, {"statusCode", 4},
                    {"meta", QJsonObject{{"title", "SomeMovie"}, {"year", 2022}, {"kind", "movie"}, {"edition", "default"}, {"source", "tmdb"}}},
                    {"aiTitle", QJsonObject{{"base", "SomeMovie"}, {"status", "accepted"}, {"kind", "movie"}, {"canonical_id", "m:somemovie"}}},
                    {"files", QJsonArray{
                        QJsonObject{{"type", "file"}, {"path", moviePath}, {"name", moviePath}, {"size", 4000000000LL}, {"sourceLink", link(1, 90)}}
                    }}
                };
                return json({{"magnets", QJsonArray{show, movie}}});
            }
            if (req.path == "/api/file/mirror-urls") return json({{"url", g.server.base() + "/cur.iso"}});
            if (req.path == "/api/playlist") return json({{"url", g.server.base() + "/playlist/80.m3u"}});
            if (req.path == "/playlist/80.m3u") {
                const QByteArray body = "#EXTM3U\r\n"
                    "#EXTINF:-1,E1\r\n" + g.server.base().toUtf8() + "/e1.iso?link=" + QUrl::toPercentEncoding(link(1, 80)) + "\r\n"
                    "#EXTINF:-1,E2\r\n" + g.server.base().toUtf8() + "/e2.iso?link=" + QUrl::toPercentEncoding(link(2, 80)) + "\r\n";
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\n\r\n" + body};
            }
            if (req.path.endsWith("/123456/join")) {
                return json({{"room", QJsonObject{
                    {"id", "123456"}, {"host_id", "host"}, {"host_key", "other-host"},
                    {"file", servedRoomFile},
                    {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", guestSeq}}}
                }}, {"member", QJsonObject{{"id", "guest"}}}});
            }
            if (req.path.contains("/123456/events?")) {
                const QJsonObject snap{{"id", "123456"}, {"host_id", "host"}, {"host_key", "other-host"},
                    {"file", servedRoomFile}, {"state", QJsonObject{{"playing", true}, {"pos", 5}, {"seq", guestSeq}}}};
                const QJsonObject ev{{"event", "state_changed"}, {"data", snap}};
                return FakeServer::Response{"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"
                    "data: " + QJsonDocument(ev).toJson(QJsonDocument::Compact) + "\n\n", 20};
            }
            return json({});
        };

        g.library.refresh();
        QTRY_VERIFY(g.library.item(80) && g.library.item(90));
        guestParty.join(QStringLiteral("123456"));
        QTRY_VERIFY(guestParty.guest());

        g.play.load(80, ep1);
        QTRY_VERIFY(g.play.canWatch());
        g.play.play();
        g.player.start(&g.play);
        QTRY_COMPARE(g.player.queueState(), State::Ready);
        QCOMPARE(g.player.currentWatchKey(), ep1Key);
        QVERIFY(g.player.matchesCurrentRoomFile());

        // 1. Remote movie (canonical_id = cid:m:film) with stale ep2Key MUST NOT match or auto-switch
        servedRoomFile = QJsonObject{
            {"key", "999|Remote.Film.mkv"},
            {"title", "Film"},
            {"canonical_id", "cid:m:film"},
            {"edition", "extended"},
            {"variants", QJsonArray{QJsonObject{{"key", ep2Key}, {"label", "STALE EP2"}}}}
        };
        guestSeq = 2;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("999|Remote.Film.mkv"));
        QCOMPARE(g.player.findEpisodeIndex(*guestParty.file()), -1);
        QVERIFY(!g.player.matchesCurrentRoomFile());
        QVERIFY(!g.player.followsRoomFile());
        QCOMPARE(g.player.index(), 0);

        // 2. Local movie without canonical_id in room ref with stale ep2Key MUST NOT match or auto-switch
        servedRoomFile = QJsonObject{
            {"key", movieKey},
            {"title", "SomeMovie"},
            {"variants", QJsonArray{QJsonObject{{"key", ep2Key}, {"label", "STALE EP2"}}}}
        };
        guestSeq = 3;
        QTRY_COMPARE(guestParty.fileKey(), movieKey);
        QCOMPARE(g.player.findEpisodeIndex(*guestParty.file()), -1);
        QVERIFY(!g.player.matchesCurrentRoomFile());
        QVERIFY(!g.player.followsRoomFile());
        QCOMPARE(g.player.index(), 0);

        // 3. Positive control: matching TV series episode by season/episode still auto-switches to index 1
        servedRoomFile = QJsonObject{
            {"key", "981|Show.S01E02.mkv"},
            {"title", "Show S01E02"},
            {"canonical_id", "s:80"},
            {"variants", QJsonArray{}}
        };
        guestSeq = 4;
        QTRY_COMPARE(guestParty.fileKey(), QStringLiteral("981|Show.S01E02.mkv"));
        QCOMPARE(g.player.findEpisodeIndex(*guestParty.file()), 1);
        QTRY_COMPARE(g.player.index(), 1);
    }
};

QTEST_GUILESS_MAIN(PlayerPlaylistTest)
#include "PlayerPlaylistTest.moc"
