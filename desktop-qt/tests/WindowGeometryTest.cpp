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
        auto sendNative = [&](UINT message, WPARAM wParam = 0, LPARAM lParam = 0) {
            MSG msg{};
            msg.hwnd = reinterpret_cast<HWND>(window.winId());
            msg.message = message;
            msg.wParam = wParam;
            msg.lParam = lParam;
            qintptr res = 0;
            return mode.nativeEventFilter("windows_generic_MSG", &msg, &res);
        };

        sendNative(WM_ENTERSIZEMOVE);
        QVERIFY(mode.inSizeMove());

        bool pumped = false;
        bool reentrantHandled = false;
        bool nestedPumpedInsideReentrant = false;
        QMetaObject::invokeMethod(&window, [&] {
            pumped = true;
            bool nested = false;
            QMetaObject::invokeMethod(&window, [&] { nested = true; }, Qt::QueuedConnection);
            reentrantHandled = sendNative(WM_TIMER, suslik::app::WindowMode::kSizeMoveTimerId);
            nestedPumpedInsideReentrant = nested;
        }, Qt::QueuedConnection);

        const bool handled = sendNative(WM_TIMER, suslik::app::WindowMode::kSizeMoveTimerId);
        QVERIFY(handled);
        QVERIFY(pumped);
        QVERIFY(reentrantHandled);
        QVERIFY(!nestedPumpedInsideReentrant);

        sendNative(WM_EXITSIZEMOVE);
        QVERIFY(!mode.inSizeMove());
        QCOMPARE(refreshSpy.count(), 1);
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

        MSG msg{};
        msg.hwnd = reinterpret_cast<HWND>(window.winId());
        msg.message = WM_ENTERSIZEMOVE;
        qintptr res = 0;
        mode.nativeEventFilter("windows_generic_MSG", &msg, &res);
        QVERIFY(mode.inSizeMove());

        mode.setWindow(nullptr);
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

    void sizeMoveMovingDeliversUpdateRequest() {
        if (QGuiApplication::platformName() != "windows")
            QSKIP("Requires a native Windows message loop");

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

        auto sendNative = [&](UINT message, WPARAM wParam = 0, LPARAM lParam = 0) {
            MSG msg{};
            msg.hwnd = reinterpret_cast<HWND>(window.winId());
            msg.message = message;
            msg.wParam = wParam;
            msg.lParam = lParam;
            qintptr res = 0;
            return mode.nativeEventFilter("windows_generic_MSG", &msg, &res);
        };

        sendNative(WM_ENTERSIZEMOVE);
        const int before = window.updateRequests;
        bool metaDelivered = false;
        QMetaObject::invokeMethod(&window, [&] { metaDelivered = true; }, Qt::QueuedConnection);

        RECT movingRect{100, 100, 740, 500};
        sendNative(WM_MOVING, 0, reinterpret_cast<LPARAM>(&movingRect));
        QVERIFY(metaDelivered);
        QVERIFY(window.updateRequests > before);

        sendNative(WM_EXITSIZEMOVE);
    }

    void miniManualMoveCalculation() {
        QCOMPARE(suslik::app::WindowMode::calcMovePos(QPoint(100, 200), QPoint(150, 250), QPoint(190, 220)),
                 QPoint(140, 170));
        QCOMPARE(suslik::app::WindowMode::calcMovePos(QPoint(100, 200), QPoint(150, 250), QPoint(100, 200)),
                 QPoint(50, 150));
        // Second monitor to the left / above primary (negative screen coordinates)
        QCOMPARE(suslik::app::WindowMode::calcMovePos(QPoint(-1920, -1080), QPoint(-1800, -1000), QPoint(-1700, -900)),
                 QPoint(-1820, -980));
        QCOMPARE(suslik::app::WindowMode::calcMovePos(QPoint(50, 50), QPoint(100, 100), QPoint(-200, -150)),
                 QPoint(-250, -200));
    }
};

QTEST_MAIN(WindowGeometryTest)
#include "WindowGeometryTest.moc"
