#include "../app/src/player/WindowMode.h"

#include <QGuiApplication>
#include <QQuickWindow>
#include <QTest>
#include <windows.h>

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
};

QTEST_MAIN(WindowGeometryTest)
#include "WindowGeometryTest.moc"
