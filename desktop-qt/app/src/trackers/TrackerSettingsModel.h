#pragma once
#include "BrowserBridge.h"
#include "suslik/core/Trackers.h"

#include <QObject>
#include <QVariantList>

/// Окно «Трекеры» (TrackerSettingsDialog.kt): вкладка «RuTracker (ПК)» — включение, адрес, cookie из браузера
/// (вход в окне браузера или чтение профиля Firefox), проверка входа; вкладка «Выбор трекеров» — какие источники
/// показывать в выдаче. Изменения пишутся сразу, окно закрывается — фоновый браузер закрывается.
namespace suslik::app {

class TrackerSettingsModel : public QObject {
    Q_OBJECT
    Q_PROPERTY(bool rtEnabled READ rtEnabled WRITE setRtEnabled NOTIFY changed)
    Q_PROPERTY(bool rtParty READ rtParty WRITE setRtParty NOTIFY changed)
    Q_PROPERTY(QString rtUrl READ rtUrl WRITE setRtUrl NOTIFY changed)
    Q_PROPERTY(QString rtCookie READ rtCookie WRITE setRtCookie NOTIFY changed)
    Q_PROPERTY(bool kzEnabled READ kzEnabled WRITE setKzEnabled NOTIFY changed)
    Q_PROPERTY(bool kzParty READ kzParty WRITE setKzParty NOTIFY changed)
    Q_PROPERTY(QString kzUrl READ kzUrl WRITE setKzUrl NOTIFY changed)
    Q_PROPERTY(QString kzCookie READ kzCookie WRITE setKzCookie NOTIFY changed)
    Q_PROPERTY(bool kzBusy READ kzBusy NOTIFY changed)
    Q_PROPERTY(QString kzBrowserStatus READ kzBrowserStatus NOTIFY changed)
    Q_PROPERTY(int kzBrowserStatusKind READ kzBrowserStatusKind NOTIFY changed)
    Q_PROPERTY(int kzSelected READ kzSelected WRITE setKzSelected NOTIFY changed)
    Q_PROPERTY(QString kzBrowserName READ kzBrowserName NOTIFY changed)
    Q_PROPERTY(bool kzSelectedChromium READ kzSelectedChromium NOTIFY changed)
    Q_PROPERTY(bool kzSelectedFirefox READ kzSelectedFirefox NOTIFY changed)
    Q_PROPERTY(bool kzTesting READ kzTesting NOTIFY changed)
    Q_PROPERTY(QString kzTestStatus READ kzTestStatus NOTIFY changed)
    Q_PROPERTY(bool kzTestOk READ kzTestOk NOTIFY changed)
    Q_PROPERTY(QVariantList browsers READ browsers NOTIFY changed)
    Q_PROPERTY(bool scanned READ scanned NOTIFY changed)
    Q_PROPERTY(int selected READ selected WRITE setSelected NOTIFY changed)
    Q_PROPERTY(QString browserName READ browserName NOTIFY changed)
    Q_PROPERTY(bool selectedChromium READ selectedChromium NOTIFY changed)
    Q_PROPERTY(bool selectedFirefox READ selectedFirefox NOTIFY changed)
    Q_PROPERTY(bool busy READ busy NOTIFY changed)
    Q_PROPERTY(QString browserStatus READ browserStatus NOTIFY changed)
    Q_PROPERTY(int browserStatusKind READ browserStatusKind NOTIFY changed) ///< 1 — ок, 0 — ошибка, 2 — ход дела
    Q_PROPERTY(bool testing READ testing NOTIFY changed)
    Q_PROPERTY(QString testStatus READ testStatus NOTIFY changed)
    Q_PROPERTY(bool testOk READ testOk NOTIFY changed)
    Q_PROPERTY(QString activeBrowserName READ activeBrowserName NOTIFY changed)
    Q_PROPERTY(QVariantList sources READ sources NOTIFY changed)
    Q_PROPERTY(int enabledCount READ enabledCount NOTIFY changed)
    Q_PROPERTY(int sourceCount READ sourceCount CONSTANT)

public:
    explicit TrackerSettingsModel(QObject *parent = nullptr);

    bool rtEnabled() const { return m_rtEnabled; }
    void setRtEnabled(bool on);
    /// Участники «Вместе» могут искать на RuTracker через этот ПК (RuTracker::partyAllowed).
    bool rtParty() const { return core::RuTracker::partyAllowed(); }
    void setRtParty(bool on) { core::RuTracker::setPartyAllowed(on); emit changed(); }
    QString rtUrl() const { return m_rtUrl; }
    void setRtUrl(const QString &u) { m_rtUrl = u; emit changed(); }
    QString rtCookie() const { return m_rtCookie; }
    /// Ввод руками: источник cookie забывается.
    void setRtCookie(const QString &c);
    bool kzEnabled() const { return m_kzEnabled; }
    void setKzEnabled(bool on);
    /// Участники «Вместе» могут искать на Kinozal через этот ПК (Kinozal::partyAllowed).
    bool kzParty() const { return core::Kinozal::partyAllowed(); }
    void setKzParty(bool on) { core::Kinozal::setPartyAllowed(on); emit changed(); }
    QString kzUrl() const { return m_kzUrl; }
    void setKzUrl(const QString &u) { m_kzUrl = u; emit changed(); }
    QString kzCookie() const { return m_kzCookie; }
    void setKzCookie(const QString &c);
    bool kzBusy() const { return m_kzBusy; }
    QString kzBrowserStatus() const { return m_kzBrowserStatus; }
    int kzBrowserStatusKind() const { return m_kzBrowserStatusKind; }
    int kzSelected() const { return m_kzSelected; }
    void setKzSelected(int i) { m_kzSelected = i; m_kzBrowserStatus.clear(); emit changed(); }
    QString kzBrowserName() const;
    bool kzSelectedChromium() const;
    bool kzSelectedFirefox() const;
    bool kzTesting() const { return m_kzTesting; }
    QString kzTestStatus() const { return m_kzTestStatus; }
    bool kzTestOk() const { return m_kzTestOk; }
    QVariantList browsers() const;
    bool scanned() const { return m_scanned; }
    int selected() const { return m_selected; }
    void setSelected(int i) { m_selected = i; m_browserStatus.clear(); emit changed(); }
    QString browserName() const;
    bool selectedChromium() const;
    bool selectedFirefox() const;
    bool busy() const { return m_busy; }
    QString browserStatus() const { return m_browserStatus; }
    int browserStatusKind() const { return m_browserStatusKind; }
    bool testing() const { return m_testing; }
    QString testStatus() const { return m_testStatus; }
    bool testOk() const { return m_testOk; }
    QString activeBrowserName() const { return BrowserBridge::activeBrowserName(); }
    QVariantList sources() const;
    int enabledCount() const;
    int sourceCount() const;

    /// Найти браузеры (окно открылось).
    Q_INVOKABLE void scan();
    /// «Войти через …» (Chromium: окно браузера) или «Взять из …» (Firefox: cookie из профиля).
    Q_INVOKABLE void capture();
    /// «Вставить» cookie из буфера обмена.
    Q_INVOKABLE void paste(const QString &clip);
    Q_INVOKABLE void test();
    Q_INVOKABLE void captureKinozal();
    Q_INVOKABLE void pasteKinozal(const QString &clip);
    Q_INVOKABLE void testKinozal();
    Q_INVOKABLE void toggleSource(const QString &id);
    Q_INVOKABLE void enableAll();
    Q_INVOKABLE void onlyRussian();
    /// Сохранить настройки при закрытии окна.
    Q_INVOKABLE void close();

signals:
    void changed();

private:
    void saveAll();
    void captured(BrowserType t, const QString &cookie);
    void capturedKinozal(BrowserType t, const QString &cookie);
    std::optional<BrowserType> browserTypeAt(int index) const;

    bool m_rtEnabled = false;
    QString m_rtUrl, m_rtCookie;
    bool m_kzEnabled = false;
    QString m_kzUrl, m_kzCookie;
    bool m_kzBusy = false;
    QString m_kzBrowserStatus;
    int m_kzBrowserStatusKind = 2;
    bool m_kzTesting = false;
    QString m_kzTestStatus;
    bool m_kzTestOk = false;
    QList<DetectedBrowser> m_browsers;
    bool m_scanned = false;
    int m_selected = -1;
    int m_kzSelected = -1;
    bool m_busy = false;
    QString m_browserStatus;
    int m_browserStatusKind = 2;
    bool m_testing = false;
    QString m_testStatus;
    bool m_testOk = false;
};

} // namespace suslik::app
