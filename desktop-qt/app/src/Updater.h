#pragma once
#include <QObject>
#include <QPointer>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>
#include <functional>
#include <optional>

class QFile;
class QNetworkReply;

namespace suslik::core {
class ApiClient;
}

/// Обновления со своего сервера и «Что нового» (Updater.kt, WhatsNew.kt). Проверка после входа; новая версия — дышащая
/// кнопка в боковой панели; нажали — установщик качается (размер и SHA-256 сверяются), запускается, приложение закрывается.
namespace suslik::app {

class Updater : public QObject {
    Q_OBJECT
    /// {version, size, beta, replace} или пусто — новее нет.
    Q_PROPERTY(QVariantMap available READ available NOTIFY availableChanged)
    /// 0…1 пока качается, −1 — не качается.
    Q_PROPERTY(double progress READ progress NOTIFY stateChanged)
    Q_PROPERTY(QString error READ error NOTIFY stateChanged)
    /// «Что нового» после обновления: [{version, title, items}] или пусто.
    Q_PROPERTY(QVariantList whatsNew READ whatsNew NOTIFY whatsNewChanged)
    Q_PROPERTY(QString current READ current CONSTANT)

public:
    struct Info {
        QString version, notes, url, file, sha256;
        qint64 size = 0;
        bool beta = false, replace = false;
    };

    Updater(core::ApiClient &api, const QString &current, QObject *parent = nullptr);

    QVariantMap available() const;
    double progress() const { return m_progress; }
    QString error() const { return m_error; }
    QVariantList whatsNew() const { return m_whatsNew; }
    QString current() const { return m_current; }

    /// После входа: есть ли новее для этого канала (отладочная сборка себя не обновляет).
    Q_INVOKABLE void check();
    /// Самая новая версия на сервере для канала этого компьютера, новее или нет (nullopt — нет ответа).
    void latest(std::function<void(std::optional<Info>)> done);
    void setAvailable(const std::optional<Info> &info);
    /// Скачать (с докачкой и автоповторами), проверить SHA-256 и поставить; приложение закроется.
    Q_INVOKABLE void install();
    /// Прервать текущую загрузку, сохранив `.part` для продолжения позже.
    Q_INVOKABLE void cancel();
    /// Окно «Что нового» — один раз на версию.
    Q_INVOKABLE void loadWhatsNew();
    Q_INVOKABLE void whatsNewSeen();

    /// Папка скачанного установщика и сколько он занимает (для «Очистить кэш»).
    static QString tempDir();
    static qint64 tempBytes();
    static void cleanup();
    /// После обновления — кэши прошлой версии долой (прогресс, вход и настройки остаются). До открытия хранилищ.
    static void clearCachesOnUpdate(const QString &current);
    /// Окно удаления (installer/setup → SuslikUninstall.exe рядом с программой) ведёт свою запись в «Установленных
    /// приложениях». После самообновления через MSI установщик не запускался — просим его обновить запись, раз на версию
    /// (Uninstaller.kt). Нет файла (сборка без него) — ничего.
    static QString uninstaller();
    void registerUninstaller();

signals:
    void availableChanged();
    void stateChanged();
    void whatsNewChanged();

private:
    void installAndExit(const QString &file, bool replace);
    bool needsReinstall(const QString &remote) const;
    void startAttempt();
    void scheduleRetry(const QString &reason);
    void fail(const QString &error, bool removePartial = false);
    void finishAndVerify(const QString &partPath, const QString &finalPath, const QString &metaPath, qint64 expectedTotal);
    void closeActiveFile();
    void stopTimers();

    core::ApiClient &m_api;
    QString m_current;
    std::optional<Info> m_available;
    double m_progress = -1;
    QString m_error;
    QVariantList m_whatsNew;

    // Состояние текущей докачиваемой загрузки
    std::optional<Info> m_activeInfo;
    QString m_partPath;
    QString m_finalPath;
    QString m_metaPath;
    QPointer<QNetworkReply> m_reply;
    QFile *m_file = nullptr;
    QTimer m_stallTimer;
    QTimer m_retryTimer;
    qint64 m_attemptOffset = 0;
    qint64 m_attemptBytes = 0;
    qint64 m_expectedTotal = 0;
    int m_consecutiveNoProgress = 0;
    int m_totalAttempts = 0;
    bool m_stalled = false;
    bool m_cancelled = false;
    bool m_saved = true;
    bool m_fileOpenedForAttempt = false;
    bool m_attemptFailedHeader = false;
    bool m_skipBody = false;
};

} // namespace suslik::app
