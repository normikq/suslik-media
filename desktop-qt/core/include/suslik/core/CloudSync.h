#pragma once
#include "suslik/core/WatchSync.h"

#include <QHash>
#include <QObject>
#include <QTimer>
#include <memory>

/// Прогресс и выбранные озвучка/субтитры — на аккаунт Discord (WatchSync, сервер /api/sync): продолжить на телефоне
/// или ТВ с того же места и с той же озвучкой. При входе по общему паролю не работает. Своё уходит при закрытии плеера
/// (во время просмотра — раз в 2 минуты), чужое забирается раз в 5 минут. Точки отсчёта для истории отправляются сразу.
namespace suslik::core {

class ApiClient;
class Store;

/// Хранилище приложения для WatchSync: Store "watch" ("magnetId|path" → "pos|len|at"), "player_ui" ("audio:m42",
/// "spu:m42", "trackAt:m42"), "sync" (курсор).
class DesktopSyncStore : public SyncStore {
public:
    void setUserId(const std::optional<QString> &id);
    Store &accountStore(const QString &name) const;

    std::optional<WatchEntry> watch(const QString &key) override;
    void putWatch(const WatchEntry &e) override;
    qint64 trackAt(const QString &key) override;
    void putTrack(const TrackEntry &e) override;
    QList<WatchEntry> allWatch() override;
    /// Выбор, сделанный до синхронизации, без своего времени: считаем его временем последнего просмотра этого фильма.
    QList<TrackEntry> allTracks() override;
    std::optional<QString> cursor() override;
    void setCursor(const std::optional<QString> &c) override;

private:
    QString m_scope;
};

class CloudSync : public QObject {
    Q_OBJECT
public:
    CloudSync(ApiClient &api, QObject *parent = nullptr);
    ~CloudSync() override;

    /// Пользователь сервера ("u_<id>" — вход через Discord).
    void setUserId(const std::optional<QString> &id);
    std::optional<QString> userId() const { return m_user; }
    Store &accountStore(const QString &name) const { return m_store.accountStore(name); }

    /// Сохранить прогресс в "watch" и поставить в очередь синхронизации.
    void noteWatch(const QString &key, qint64 pos, qint64 len, qint64 at, const std::optional<QString> &cid = std::nullopt,
                   std::optional<qint64> playbackPos = std::nullopt, bool mirrored = false,
                   const std::optional<SubtitleState> &subState = std::nullopt,
                   const std::optional<QString> &playId = std::nullopt,
                   std::optional<qint64> seq = std::nullopt);
    /// Начальная позиция для истории, без изменения сохранённого прогресса.
    bool resetLocalWatch(const QString &key, qint64 requestedAt);
    void noteWatchAnchor(const WatchEntry &entry, bool seek = false, bool progress = false, bool urgent = true, bool subBoundary = false);
    /// Выбрали дорожку (filmKey — "m<id>"; общий выбор "*" отмечается здесь же). Уже записано в "player_ui".
    void noteTrack(const QString &filmKey, const std::optional<QString> &audio, const std::optional<QString> &spu,
                   const std::optional<QString> &cid = std::nullopt, const std::optional<QString> &quality = std::nullopt);
    /// Отправить сейчас (закрыли плеер, вошли).
    void kick();
    void start();

signals:
    /// Пришло новое с другого устройства.
    void changed(int entries);
    void watchSynchronized();
    void log(const QString &line);

private:
    void tick();
    void round(const QString &user, int rounds, int changedSoFar, qint64 startedAt, bool pushedWatch = false);

    ApiClient &m_api;
    DesktopSyncStore m_store;
    std::unique_ptr<WatchSync> m_sync;
    std::optional<QString> m_user;
    QList<QJsonObject> m_watchAnchors;
    qint64 m_nextAnchorSeq = 1;
    QTimer m_timer;
    quint64 m_accountGeneration = 0;
    qint64 m_lastPull = 0;
    qint64 m_lastPush = 0;
    bool m_kicked = true;
    bool m_busy = false;
};

} // namespace suslik::core
