#include "../app/src/player/WindowMode.h"

#include <QGuiApplication>
#include <QMetaObject>
#include <QQuickWindow>
#include <QSignalSpy>
#include <QTest>
#include <windows.h>

namespace {
class ResizeWindow : public QQuickWindow {
public:
    UINT resizeFlags = 0;

protected:
    bool nativeEvent(const QByteArray &type, void *message, qintptr *result) override {
        const auto *msg = static_cast<const MSG *>(message);
        if (type == "windows_generic_MSG" && msg->message == WM_WINDOWPOSCHANGING) {
            const auto *pos = reinterpret_cast<const WINDOWPOS *>(msg->lParam);
            if (!(pos->flags & SWP_NOSIZE)) resizeFlags = pos->flags;
        }
        return QQuickWindow::nativeEvent(type, message, result);
    }
};
} // namespace

class WindowGeometryTest : public QObject {
    Q_OBJECT
private slots:
    void clientAreaAfterResize() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows client area");

        QQuickWindow window;
        window.resize(800, 540);
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));
        for (const QSize size : {QSize(640, 420), QSize(840, 560), QSize(720, 480)}) {
            window.resize(size);
            QTRY_COMPARE(window.size(), size);
            RECT client{};
            QVERIFY(GetClientRect(reinterpret_cast<HWND>(window.winId()), &client));
            const auto scale = window.devicePixelRatio();
            // Mouse events arrive in native client pixels. Allow fractional DPI rounding only.
            QVERIFY(qAbs(client.right - size.width() * scale) <= 1);
            QVERIFY(qAbs(client.bottom - size.height() * scale) <= 1);
        }
    }

    void miniResizeDiscardsPreviousClientPixels() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows client area");

        ResizeWindow window;
        window.resize(800, 540);
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));

        mode.setMini(true);
        window.resizeFlags = 0;
        window.resize(480, 270);
        QCOMPARE(window.size(), QSize(480, 270));
        QVERIFY(window.resizeFlags & SWP_NOCOPYBITS);
    }

    void sizeMoveLoopSetsAndClearsStateAndPumps() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows message loop");

        QQuickWindow window;
        window.resize(640, 400);
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));

        QSignalSpy refreshSpy(&mode, &suslik::app::WindowMode::frameRefreshRequested);
        const auto hwnd = reinterpret_cast<HWND>(window.winId());
        SendMessageW(hwnd, WM_ENTERSIZEMOVE, 0, 0);
        QVERIFY(mode.inSizeMove());

        bool pumped = false;
        bool nested = false;
        bool nestedPumpedInsideReentrant = false;
        QMetaObject::invokeMethod(&window, [&] {
            pumped = true;
            QMetaObject::invokeMethod(&window, [&] { nested = true; }, Qt::QueuedConnection);
            SendMessageW(hwnd, WM_TIMER, suslik::app::WindowMode::kSizeMoveTimerId, 0);
            nestedPumpedInsideReentrant = nested;
        }, Qt::QueuedConnection);

        SendMessageW(hwnd, WM_TIMER, suslik::app::WindowMode::kSizeMoveTimerId, 0);
        QVERIFY(pumped);
        QVERIFY(!nestedPumpedInsideReentrant);

        SendMessageW(hwnd, WM_EXITSIZEMOVE, 0, 0);
        QVERIFY(!mode.inSizeMove());
        QCOMPARE(refreshSpy.count(), 1);
        QTRY_VERIFY(nested);
    }

    void sizeMoveTimerCleanedUpOnWindowDetach() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows message loop");

        QQuickWindow window;
        window.resize(640, 400);
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));

        const auto hwnd = reinterpret_cast<HWND>(window.winId());
        SendMessageW(hwnd, WM_ENTERSIZEMOVE, 0, 0);
        QVERIFY(mode.inSizeMove());

        mode.setWindow(nullptr);
        QVERIFY(!mode.inSizeMove());
        SendMessageW(hwnd, WM_ENTERSIZEMOVE, 0, 0);
        QVERIFY(!mode.inSizeMove());
    }

    void dpiChangeEmitsFrameRefresh() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows message loop");

        QQuickWindow window;
        window.resize(640, 400);
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));

        QSignalSpy refreshSpy(&mode, &suslik::app::WindowMode::frameRefreshRequested);
        MSG msg{};
        msg.hwnd = reinterpret_cast<HWND>(window.winId());
        msg.message = WM_DPICHANGED;
        msg.wParam = MAKEWPARAM(144, 144);
        qintptr res = 0;
        mode.nativeEventFilter("windows_generic_MSG", &msg, &res);
        QTRY_VERIFY(refreshSpy.count() >= 1);
    }

    void sizeMoveDeliversUpdateRequest_data() {
        QTest::addColumn<quint32>("message");
        QTest::newRow("moving") << quint32(WM_MOVING);
        QTest::newRow("sizing") << quint32(WM_SIZING);
    }

    void sizeMoveDeliversUpdateRequest() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows message loop");
        QFETCH(quint32, message);

        class UpdateSpyWindow : public QQuickWindow {
        public:
            int updateRequests = 0;
        protected:
            bool event(QEvent *ev) override {
                if (ev->type() == QEvent::UpdateRequest) ++updateRequests;
                return QQuickWindow::event(ev);
            }
        };

        UpdateSpyWindow window;
        window.resize(640, 400);
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.show();
        QVERIFY(QTest::qWaitForWindowExposed(&window));

        const auto hwnd = reinterpret_cast<HWND>(window.winId());
        SendMessageW(hwnd, WM_ENTERSIZEMOVE, 0, 0);
        const int before = window.updateRequests;
        bool metaDelivered = false;
        QMetaObject::invokeMethod(&window, [&] { metaDelivered = true; }, Qt::QueuedConnection);

        RECT rect{100, 100, 740, 500};
        SendMessageW(hwnd, message, WMSZ_RIGHT, reinterpret_cast<LPARAM>(&rect));
        QVERIFY(metaDelivered);
        QVERIFY(window.updateRequests > before);

        SendMessageW(hwnd, WM_EXITSIZEMOVE, 0, 0);
    }

    void moveHookFollowsWindowSurface() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows message loop");

        QQuickWindow window;
        suslik::app::WindowMode mode;
        mode.setWindow(&window);
        window.create();
        SendMessageW(reinterpret_cast<HWND>(window.winId()), WM_ENTERSIZEMOVE, 0, 0);
        QVERIFY(mode.inSizeMove());
        window.destroy();
        QVERIFY(!mode.inSizeMove());
        window.create();
        const auto hwnd = reinterpret_cast<HWND>(window.winId());
        SendMessageW(hwnd, WM_ENTERSIZEMOVE, 0, 0);
        QVERIFY(mode.inSizeMove());
        SendMessageW(hwnd, WM_EXITSIZEMOVE, 0, 0);
        QVERIFY(!mode.inSizeMove());
    }
};

QTEST_MAIN(WindowGeometryTest)
#include "WindowGeometryTest.moc"
