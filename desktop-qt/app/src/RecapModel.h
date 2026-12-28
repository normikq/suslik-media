#pragma once

#include "suslik/core/Auth.h"

#include <QObject>
#include <QUrl>
#include <QVariantMap>
#include <memory>

namespace suslik::app {

class Library;

class RecapModel final : public QObject {
    Q_OBJECT
    Q_PROPERTY(bool available READ available NOTIFY sessionChanged)
    Q_PROPERTY(bool discordAccount READ discordAccount NOTIFY sessionChanged)
    Q_PROPERTY(bool optOut READ optOut NOTIFY sessionChanged)
    Q_PROPERTY(bool recapEnabled READ recapEnabled NOTIFY sessionChanged)
    Q_PROPERTY(bool canShareChannel READ canShareChannel NOTIFY sessionChanged)
    Q_PROPERTY(bool canShareVoice READ canShareVoice NOTIFY sessionChanged)
    Q_PROPERTY(QVariantList years READ years NOTIFY yearsChanged)
    Q_PROPERTY(int latestYear READ latestYear NOTIFY yearsChanged)
    Q_PROPERTY(int selectedYear READ selectedYear NOTIFY recapChanged)
    Q_PROPERTY(bool loading READ loading NOTIFY recapChanged)
    Q_PROPERTY(bool empty READ empty NOTIFY recapChanged)
    Q_PROPERTY(QString error READ error NOTIFY recapChanged)
    Q_PROPERTY(QVariantMap data READ data NOTIFY recapChanged)
    Q_PROPERTY(bool busyPrivacy READ busyPrivacy NOTIFY busyPrivacyChanged)
    Q_PROPERTY(bool exporting READ exporting NOTIFY exportingChanged)
    Q_PROPERTY(QString toast READ toast NOTIFY toastChanged)
    Q_PROPERTY(bool toastError READ toastError NOTIFY toastChanged)

public:
    explicit RecapModel(Library &library, QObject *parent = nullptr);
    ~RecapModel() override;

    bool available() const { return m_windowOpen && recapEnabled() && discordAccount(); }
    bool discordAccount() const { return m_user.isDiscordAccount(); }
    bool optOut() const { return m_user.recapOptOut; }
    bool recapEnabled() const { return m_recapEnabled; }
    bool canShareChannel() const { return available() && m_shareChannel; }
    bool canShareVoice() const { return available() && m_shareVoice; }
    QVariantList years() const { return m_years; }
    int latestYear() const { return m_years.isEmpty() ? 0 : m_years.first().toInt(); }
    int selectedYear() const { return m_selectedYear; }
    bool loading() const { return m_loading; }
    bool empty() const { return m_empty; }
    QString error() const { return m_error; }
    QVariantMap data() const { return m_data; }
    bool busyPrivacy() const { return m_busyPrivacy; }
    bool exporting() const { return m_exporting; }
    QString toast() const { return m_toast; }
    bool toastError() const { return m_toastError; }

    Q_INVOKABLE void fetchYears();
    Q_INVOKABLE void open();
    Q_INVOKABLE void loadYear(int year);
    Q_INVOKABLE void setCollecting(bool collecting);
    Q_INVOKABLE void deleteHistory();
    Q_INVOKABLE void savePng(const QUrl &fileUrl);
    Q_INVOKABLE void shareDiscord(bool toVoice);

signals:
    void sessionChanged();
    void yearsChanged();
    void recapChanged();
    void busyPrivacyChanged();
    void exportingChanged();
    void toastChanged();

private:
    enum class ExportTarget { File, Channel, Voice };
    struct Export;

    void applySession(const core::SessionInfo &session);
    void clearRecap();
    void setToast(const QString &message, bool error = false);
    void startExport(ExportTarget target, const QString &filePath = {});
    void finishImages(quint64 generation);
    void finishExport(const QString &message, bool error = false);

    Library &m_lib;
    core::UserProfile m_user;
    bool m_recapEnabled = true;
    bool m_windowOpen = true;
    bool m_shareChannel = false;
    bool m_shareVoice = false;
    QVariantList m_years;
    int m_selectedYear = 0;
    bool m_yearsPending = false;
    bool m_openAfterYears = false;
    bool m_loading = false;
    bool m_empty = false;
    QString m_error;
    QVariantMap m_data;
    bool m_busyPrivacy = false;
    bool m_exporting = false;
    QString m_toast;
    bool m_toastError = false;
    quint64 m_sessionGeneration = 0;
    quint64 m_yearsGeneration = 0;
    quint64 m_recapGeneration = 0;
    quint64 m_exportGeneration = 0;
    std::unique_ptr<Export> m_export;
};

} // namespace suslik::app
