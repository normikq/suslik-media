#include "../app/src/player/Mpv.h"
#include "../app/src/player/MpvEngine.h"
#include "../app/src/Settings.h"

#include <QCoreApplication>
#include <QSignalSpy>
#include <QTest>
#include <deque>
#include <limits>
#include <vector>

namespace suslik::app::PlaybackSettings {
int cacheMs() { return 10000; }
} // namespace suslik::app::PlaybackSettings

namespace {

struct FakeMpvState {
    mpv_handle *handle = reinterpret_cast<mpv_handle *>(uintptr_t(0x1234));
    void (*wakeup)(void *) = nullptr;
    void *wakeupCtx = nullptr;
    std::deque<mpv_event> events;
    mpv_event noneEvent{MPV_EVENT_NONE, 0, 0, nullptr};

    struct Observed {
        QByteArray name;
        mpv_format format;
    };
    struct AsyncGet {
        quint64 replyUserdata;
        QByteArray name;
        mpv_format format;
    };

    std::vector<Observed> observed;
    std::vector<AsyncGet> asyncGets;
    int syncGetPropertyCount = 0;
    int syncGetPropertyStringCount = 0;
    int syncVideoParamsGetCount = 0;

    void reset() {
        wakeup = nullptr;
        wakeupCtx = nullptr;
        events.clear();
        observed.clear();
        asyncGets.clear();
        syncGetPropertyCount = 0;
        syncGetPropertyStringCount = 0;
        syncVideoParamsGetCount = 0;
    }

    mpv_format observedFormat(const char *name) const {
        for (const auto &o : observed)
            if (o.name == name) return o.format;
        return MPV_FORMAT_NONE;
    }

    void pushAndDrain(const mpv_event &ev) {
        events.push_back(ev);
        if (wakeup) wakeup(wakeupCtx);
        QCoreApplication::processEvents();
    }
};

FakeMpvState g_mpv;

mpv_handle *fakeCreate() { return g_mpv.handle; }
int fakeInitialize(mpv_handle *) { return MPV_ERROR_SUCCESS; }
void fakeTerminateDestroy(mpv_handle *) {}
int fakeSetOptionString(mpv_handle *, const char *, const char *) { return MPV_ERROR_SUCCESS; }
int fakeSetPropertyString(mpv_handle *, const char *, const char *) { return MPV_ERROR_SUCCESS; }
int fakeSetPropertyAsync(mpv_handle *, uint64_t, const char *, mpv_format, void *) { return MPV_ERROR_SUCCESS; }

char *fakeGetPropertyString(mpv_handle *, const char *name) {
    ++g_mpv.syncGetPropertyStringCount;
    if (name && QByteArray(name).startsWith("video-params")) ++g_mpv.syncVideoParamsGetCount;
    return nullptr;
}

int fakeGetProperty(mpv_handle *, const char *name, mpv_format, void *) {
    ++g_mpv.syncGetPropertyCount;
    if (name && QByteArray(name).startsWith("video-params")) ++g_mpv.syncVideoParamsGetCount;
    return MPV_ERROR_PROPERTY_UNAVAILABLE;
}

int fakeGetPropertyAsync(mpv_handle *, uint64_t replyUserdata, const char *name, mpv_format format) {
    g_mpv.asyncGets.push_back({replyUserdata, QByteArray(name ? name : ""), format});
    return MPV_ERROR_SUCCESS;
}

void fakeFree(void *) {}
void fakeFreeNodeContents(mpv_node *) {}
int fakeCommand(mpv_handle *, const char **) { return MPV_ERROR_SUCCESS; }
int fakeCommandAsync(mpv_handle *, uint64_t, const char **) { return MPV_ERROR_SUCCESS; }

int fakeObserveProperty(mpv_handle *, uint64_t, const char *name, mpv_format format) {
    g_mpv.observed.push_back({QByteArray(name ? name : ""), format});
    return MPV_ERROR_SUCCESS;
}

mpv_event *fakeWaitEvent(mpv_handle *, double) {
    static mpv_event current{};
    if (g_mpv.events.empty()) return &g_mpv.noneEvent;
    current = g_mpv.events.front();
    g_mpv.events.pop_front();
    return &current;
}

void fakeSetWakeupCallback(mpv_handle *, void (*cb)(void *), void *d) {
    g_mpv.wakeup = cb;
    g_mpv.wakeupCtx = d;
}

const char *fakeErrorString(int) { return "error"; }

const suslik::app::mpv::Api g_api{
    fakeCreate,
    fakeInitialize,
    fakeTerminateDestroy,
    fakeSetOptionString,
    fakeSetPropertyString,
    fakeSetPropertyAsync,
    fakeGetPropertyString,
    fakeGetProperty,
    fakeGetPropertyAsync,
    fakeFree,
    fakeFreeNodeContents,
    fakeCommand,
    fakeCommandAsync,
    fakeObserveProperty,
    fakeWaitEvent,
    fakeSetWakeupCallback,
    fakeErrorString,
    nullptr,
    nullptr,
    nullptr,
    nullptr,
    nullptr,
    nullptr,
};

mpv_node makeInt(int64_t v) {
    mpv_node n{};
    n.format = MPV_FORMAT_INT64;
    n.u.int64 = v;
    return n;
}

mpv_node makeString(const char *s) {
    mpv_node n{};
    n.format = MPV_FORMAT_STRING;
    n.u.string = const_cast<char *>(s);
    return n;
}

struct NodeMapBuilder {
    std::vector<const char *> keys;
    std::vector<mpv_node> values;
    mpv_node_list list{};
    mpv_node node{};

    void add(const char *k, mpv_node v) {
        keys.push_back(k);
        values.push_back(v);
    }

    mpv_node *build() {
        list.num = int(values.size());
        list.keys = list.num > 0 ? const_cast<char **>(keys.data()) : nullptr;
        list.values = list.num > 0 ? values.data() : nullptr;
        node.format = MPV_FORMAT_NODE_MAP;
        node.u.list = &list;
        return &node;
    }
};

void sendFileLoaded() {
    mpv_event ev{};
    ev.event_id = MPV_EVENT_FILE_LOADED;
    g_mpv.pushAndDrain(ev);
}

void sendPlaybackRestart() {
    mpv_event ev{};
    ev.event_id = MPV_EVENT_PLAYBACK_RESTART;
    g_mpv.pushAndDrain(ev);
}

void sendVideoParams(mpv_format format, mpv_node *data) {
    mpv_event_property prop{};
    prop.name = "video-params";
    prop.format = format;
    prop.data = data;
    mpv_event ev{};
    ev.event_id = MPV_EVENT_PROPERTY_CHANGE;
    ev.reply_userdata = 9;
    ev.data = &prop;
    g_mpv.pushAndDrain(ev);
}

void sendVideoParamsReply(uint64_t userdata, int error, mpv_format format, mpv_node *data) {
    mpv_event_property prop{};
    prop.name = "video-params";
    prop.format = format;
    prop.data = data;
    mpv_event ev{};
    ev.event_id = MPV_EVENT_GET_PROPERTY_REPLY;
    ev.reply_userdata = userdata;
    ev.error = error;
    ev.data = &prop;
    g_mpv.pushAndDrain(ev);
}

} // namespace

namespace suslik::app::mpv {
const Api *api() { return &g_api; }
void rescan() {}
QString libraryFile() { return {}; }
QStringList searchDirs() { return {}; }
QString libraryName() { return QStringLiteral("fake-libmpv"); }
} // namespace suslik::app::mpv

class MpvEngineTest : public QObject {
    Q_OBJECT

private slots:
    void init() { g_mpv.reset(); }

    void observesVideoParamsAsNode() {
        suslik::app::MpvEngine engine;
        QVERIFY(engine.handle());
        QCOMPARE(g_mpv.observedFormat("video-params"), MPV_FORMAT_NODE);
    }

    void prefersDisplaySizeOverCodedSize() {
        suslik::app::MpvEngine engine;
        QVERIFY(engine.handle());
        QSignalSpy spy(&engine, &suslik::app::MpvEngine::videoSizeChanged);
        sendFileLoaded();

        NodeMapBuilder map;
        map.add("w", makeInt(640));
        map.add("h", makeInt(720));
        map.add("dw", makeInt(1280));
        map.add("dh", makeInt(720));
        sendVideoParams(MPV_FORMAT_NODE, map.build());

        QCOMPARE(engine.videoWidth(), 1280);
        QCOMPARE(engine.videoHeight(), 720);
        QCOMPARE(spy.count(), 1);
        QCOMPARE(g_mpv.syncVideoParamsGetCount, 0);
        QCOMPARE(g_mpv.syncGetPropertyStringCount, 0);
    }

    void fallsBackToCodedSizeWhenDisplaySizeInvalid_data() {
        QTest::addColumn<bool>("hasDw");
        QTest::addColumn<int64_t>("dw");
        QTest::addColumn<bool>("dwAsString");
        QTest::addColumn<bool>("hasDh");
        QTest::addColumn<int64_t>("dh");

        QTest::newRow("missing dw/dh") << false << int64_t(0) << false << false << int64_t(0);
        QTest::newRow("zero dw") << true << int64_t(0) << false << true << int64_t(720);
        QTest::newRow("zero dh") << true << int64_t(1280) << false << true << int64_t(0);
        QTest::newRow("negative dw") << true << int64_t(-1280) << false << true << int64_t(720);
        QTest::newRow("non-numeric dw") << true << int64_t(0) << true << true << int64_t(720);
        QTest::newRow("missing dh") << true << int64_t(1280) << false << false << int64_t(0);
    }

    void fallsBackToCodedSizeWhenDisplaySizeInvalid() {
        QFETCH(bool, hasDw);
        QFETCH(int64_t, dw);
        QFETCH(bool, dwAsString);
        QFETCH(bool, hasDh);
        QFETCH(int64_t, dh);

        suslik::app::MpvEngine engine;
        QVERIFY(engine.handle());
        QSignalSpy spy(&engine, &suslik::app::MpvEngine::videoSizeChanged);
        sendFileLoaded();

        NodeMapBuilder map;
        map.add("w", makeInt(640));
        map.add("h", makeInt(720));
        if (hasDw) map.add("dw", dwAsString ? makeString("1280") : makeInt(dw));
        if (hasDh) map.add("dh", makeInt(dh));
        sendVideoParams(MPV_FORMAT_NODE, map.build());

        QCOMPARE(engine.videoWidth(), 640);
        QCOMPARE(engine.videoHeight(), 720);
        QCOMPARE(spy.count(), 1);
        QCOMPARE(g_mpv.syncVideoParamsGetCount, 0);
        QCOMPARE(g_mpv.syncGetPropertyStringCount, 0);
    }

    void ignoresMissingOrInvalidVideoParams() {
        suslik::app::MpvEngine engine;
        QVERIFY(engine.handle());
        QSignalSpy spy(&engine, &suslik::app::MpvEngine::videoSizeChanged);
        sendFileLoaded();

        NodeMapBuilder initial;
        initial.add("dw", makeInt(1920));
        initial.add("dh", makeInt(1080));
        sendVideoParams(MPV_FORMAT_NODE, initial.build());
        QCOMPARE(engine.videoWidth(), 1920);
        QCOMPARE(engine.videoHeight(), 1080);
        QCOMPARE(spy.count(), 1);

        sendVideoParams(MPV_FORMAT_NONE, nullptr);
        sendVideoParams(MPV_FORMAT_NODE, nullptr);

        mpv_node nonMap = makeInt(42);
        sendVideoParams(MPV_FORMAT_NODE, &nonMap);

        mpv_node nullList{};
        nullList.format = MPV_FORMAT_NODE_MAP;
        nullList.u.list = nullptr;
        sendVideoParams(MPV_FORMAT_NODE, &nullList);

        NodeMapBuilder empty;
        sendVideoParams(MPV_FORMAT_NODE, empty.build());

        NodeMapBuilder badCoded;
        badCoded.add("w", makeInt(0));
        badCoded.add("h", makeInt(720));
        sendVideoParams(MPV_FORMAT_NODE, badCoded.build());

        NodeMapBuilder negCoded;
        negCoded.add("w", makeInt(-640));
        negCoded.add("h", makeInt(-360));
        sendVideoParams(MPV_FORMAT_NODE, negCoded.build());

        NodeMapBuilder overflowDim;
        overflowDim.add("dw", makeInt(int64_t(std::numeric_limits<int>::max()) + 1));
        overflowDim.add("dh", makeInt(1080));
        sendVideoParams(MPV_FORMAT_NODE, overflowDim.build());

        QCOMPARE(engine.videoWidth(), 1920);
        QCOMPARE(engine.videoHeight(), 1080);
        QCOMPARE(spy.count(), 1);
        QCOMPARE(g_mpv.syncVideoParamsGetCount, 0);
        QCOMPARE(g_mpv.syncGetPropertyStringCount, 0);
    }

    void deduplicatesRepeatedSizeAndEmitsOnChange() {
        suslik::app::MpvEngine engine;
        QVERIFY(engine.handle());
        QSignalSpy spy(&engine, &suslik::app::MpvEngine::videoSizeChanged);
        sendFileLoaded();

        NodeMapBuilder first;
        first.add("dw", makeInt(1920));
        first.add("dh", makeInt(1080));
        sendVideoParams(MPV_FORMAT_NODE, first.build());
        QCOMPARE(spy.count(), 1);

        // Repeat identical dw/dh.
        sendVideoParams(MPV_FORMAT_NODE, first.build());
        QCOMPARE(spy.count(), 1);

        // Repeat same effective size via w/h fallback.
        NodeMapBuilder sameFallback;
        sameFallback.add("w", makeInt(1920));
        sameFallback.add("h", makeInt(1080));
        sendVideoParams(MPV_FORMAT_NODE, sameFallback.build());
        QCOMPARE(spy.count(), 1);

        // Actual size change emits once.
        NodeMapBuilder changed;
        changed.add("dw", makeInt(1280));
        changed.add("dh", makeInt(720));
        sendVideoParams(MPV_FORMAT_NODE, changed.build());
        QCOMPARE(engine.videoWidth(), 1280);
        QCOMPARE(engine.videoHeight(), 720);
        QCOMPARE(spy.count(), 2);

        QCOMPARE(g_mpv.syncVideoParamsGetCount, 0);
        QCOMPARE(g_mpv.syncGetPropertyStringCount, 0);
    }

    void fileLoadedUsesAsyncRequestAndPlaybackRestartDoesNotQuery() {
        suslik::app::MpvEngine engine;
        QVERIFY(engine.handle());
        QSignalSpy spy(&engine, &suslik::app::MpvEngine::videoSizeChanged);

        engine.open(QStringLiteral("file:///a.mp4"), 0, false, {}, {}, {}, {}, false);
        sendFileLoaded();
        QCOMPARE(g_mpv.asyncGets.size(), size_t(1));
        QCOMPARE(g_mpv.asyncGets[0].name, QByteArray("video-params"));
        QCOMPARE(g_mpv.asyncGets[0].format, MPV_FORMAT_NODE);
        const quint64 firstTag = g_mpv.asyncGets[0].replyUserdata;

        sendPlaybackRestart();
        QCOMPARE(g_mpv.syncVideoParamsGetCount, 0);
        QCOMPARE(g_mpv.syncGetPropertyStringCount, 0);

        // Async reply for file A applies dimensions.
        NodeMapBuilder a;
        a.add("dw", makeInt(1920));
        a.add("dh", makeInt(1080));
        sendVideoParamsReply(firstTag, MPV_ERROR_SUCCESS, MPV_FORMAT_NODE, a.build());
        QCOMPARE(engine.videoWidth(), 1920);
        QCOMPARE(engine.videoHeight(), 1080);
        QCOMPARE(spy.count(), 1);

        // Switch to file B: stale video-params before FILE_LOADED and stale async reply are ignored.
        engine.open(QStringLiteral("file:///b.mp4"), 0, false, {}, {}, {}, {}, false);
        NodeMapBuilder stale;
        stale.add("dw", makeInt(1280));
        stale.add("dh", makeInt(720));
        sendVideoParams(MPV_FORMAT_NODE, stale.build());
        QCOMPARE(engine.videoWidth(), 0);
        QCOMPARE(engine.videoHeight(), 0);
        QCOMPARE(spy.count(), 1);

        sendFileLoaded();
        QCOMPARE(g_mpv.asyncGets.size(), size_t(2));
        sendVideoParamsReply(firstTag, MPV_ERROR_SUCCESS, MPV_FORMAT_NODE, stale.build());
        QCOMPARE(engine.videoWidth(), 0);
        QCOMPARE(engine.videoHeight(), 0);
        QCOMPARE(spy.count(), 1);

        // New file with same dimensions as file A emits videoSizeChanged because open() reset cached size.
        sendVideoParamsReply(g_mpv.asyncGets[1].replyUserdata, MPV_ERROR_SUCCESS, MPV_FORMAT_NODE, a.build());
        QCOMPARE(engine.videoWidth(), 1920);
        QCOMPARE(engine.videoHeight(), 1080);
        QCOMPARE(spy.count(), 2);
        QCOMPARE(g_mpv.syncVideoParamsGetCount, 0);
        QCOMPARE(g_mpv.syncGetPropertyStringCount, 0);
    }
};

QTEST_GUILESS_MAIN(MpvEngineTest)
#include "MpvEngineTest.moc"
