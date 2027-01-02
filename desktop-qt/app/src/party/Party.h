#pragma once
#include "suslik/core/Party.h"
#include "suslik/core/Safety.h"

#include <QObject>
#include <QPointer>
#include <QTimer>
#include <QVariantList>

class QNetworkReply;

namespace suslik::core { class ApiClient; struct ApiResult; }

/// Совместный просмотр (party/Party.kt): одна комната на программу. Сервер (`/api/rooms`) хранит, что и где играет:
/// playing, pos (с) в момент anchor_server_ms и скорость; изменения приходят потоком событий (SSE).
/// Фильм комнаты — ключ просмотра `magnetId|путь` (тот же, что у прогресса в медиатеке): у всех одна общая медиатека.
/// Данные комнаты, разбор ответов и потока, права — в ядре (core/Party.h); здесь — сеть и свойства для QML.
namespace suslik::app {

class Party : public QObject, public core::PartyLink {
    Q_OBJECT
    Q_PROPERTY(bool inRoom READ inRoom NOTIFY changed)
    Q_PROPERTY(QString roomId READ roomId NOTIFY changed)
    Q_PROPERTY(bool isHost READ isHost NOTIFY changed)
    /// В комнате и не ведущий: медиатека закрыта, фильм ведущего открывается сам.
    Q_PROPERTY(bool guest READ guest NOTIFY changed)
    Q_PROPERTY(bool connected READ connected NOTIFY changed)
    Q_PROPERTY(QString notice READ notice NOTIFY changed)
    Q_PROPERTY(QString hostName READ hostName NOTIFY changed)
    Q_PROPERTY(bool hostOnly READ hostOnly NOTIFY changed)
    Q_PROPERTY(QString fileKey READ fileKey NOTIFY changed)
    Q_PROPERTY(QString fileTitle READ fileTitle NOTIFY changed)
    Q_PROPERTY(QString playbackStatus READ playbackStatus NOTIFY changed)
    Q_PROPERTY(bool playing READ playing NOTIFY changed)
    Q_PROPERTY(bool waiting READ waiting NOTIFY changed)
    Q_PROPERTY(QVariantList members READ members NOTIFY changed)
    Q_PROPERTY(QString currentWatchNotes READ currentWatchNotes NOTIFY changed)
    Q_PROPERTY(QVariantList queueEntries READ queueEntries NOTIFY changed)
    Q_PROPERTY(bool pollActive READ pollActive NOTIFY changed)
    Q_PROPERTY(bool spinActive READ spinActive NOTIFY changed)
    Q_PROPERTY(int memberCount READ memberCount NOTIFY changed)
    Q_PROPERTY(QString followed READ followed WRITE setFollowed NOTIFY changed)
    Q_PROPERTY(bool busy READ busy NOTIFY changed)
    Q_PROPERTY(QString error READ error NOTIFY changed)

public:
    explicit Party(core::ApiClient &api, QObject *parent = nullptr);
    ~Party() override;
    /// Одна на программу (создаётся в main); нет — nullptr.
    static Party *instance() { return s_instance; }

    bool inRoom() const { return m_roomId.has_value(); }
    QString roomId() const { return m_roomId.value_or(QString()); }
    const core::PartyRoom &room() const { return m_room; }
    bool isHost() const { return m_room.isHost(m_myUserId, m_myKey); }
    bool guest() const { return inRoom() && !isHost(); }
    bool connected() const { return m_connected; }
    QString notice() const { return m_notice; }
    QString hostName() const { return m_room.hostName; }
    bool hostOnly() const { return m_room.hostOnly; }
    QString fileKey() const { return m_room.file ? m_room.file->key : QString(); }
    QString fileTitle() const { return m_room.file ? m_room.file->title : QString(); }
    const std::optional<core::PartyFileRef> &file() const { return m_room.file; }
    bool playing() const { return m_room.state.playing; }
    bool waiting() const { return m_room.state.waiting; }
    QVariantList members() const;
    QString currentWatchNotes() const;
    QVariantList queueEntries() const;
    bool pollActive() const { return m_room.pollActive; }
    bool spinActive() const { return m_room.spinActive; }
    int memberCount() const { return int(m_room.members.size()); }
    const QList<core::PartyMember> &memberList() const { return m_room.members; }
    QString myKey() const { return m_myKey; }
    QString followed() const { return m_followed; }
    void setFollowed(const QString &k) { if (m_followed != k) { m_followed = k; emit changed(); } }
    bool busy() const { return m_busy; }
    QString error() const { return m_error; }

    Q_INVOKABLE void create();
    void create(const std::optional<core::PartyFileRef> &file);
    Q_INVOKABLE void join(const QString &code);
    /// Ссылка suslik://room/<код> (Discord Activity): войти в комнату и показать страницу «Вместе».
    void openLink(const QString &link);
    Q_INVOKABLE void leave();
    Q_INVOKABLE void startCurrentFilm();
    Q_INVOKABLE void clearFilm();
    Q_INVOKABLE void suggest(const QString &key, const QString &name, const QString &canonicalId = {},
                             const QString &poster = {}, int year = 0);
    Q_INVOKABLE void removeSuggestion(const QString &key);
    Q_INVOKABLE bool matchesRoomOrQueue(const QString &key, const QString &canonicalId = {},
                                        const QString &tid = {}) const;
    Q_INVOKABLE void transferHost(const QString &userId, const QString &key);
    /// Где комната сейчас, мс (по якорю сервера и откалиброванным часам).
    Q_INVOKABLE qint64 roomMs() const { return targetMs(); }
    QString playbackStatus() const;
    Q_INVOKABLE QString playbackTime(qint64 positionMs, qint64 lengthMs) const;
    Q_INVOKABLE QString playbackController(const QString &hostName) const;
    /// Кто ведущий, для подсказок плеера: имя или «Создатель комнаты».
    QString hostWho() const;

    /// Ведущий ставит фильм в комнату (на паузе в начале, как делает сервер); его плеер её запустит.
    void putFilm(const core::PartyFileRef &f);
    void selectFilm(const core::PartyFileRef &file, qint64 startMs);
    /// Плееры, показывающие фильм комнаты здесь (PartySync).
    int watching = 0;
    void playerOpened();
    /// Ведущий закрыл фильм: через 1,5 с, если никто его здесь не показывает, комната остаётся без фильма.
    void closeIfNobodyWatches();
    void finishPlaybackOnQuit();

    // core::PartyLink
    core::PartyState state() const override { return m_room.state; }
    bool canControl() const override { return inRoom() && isHost(); }
    bool canSeek() const override { return inRoom() && isHost(); }
    qint64 targetMs() const override;
    bool othersBuffering() const override { return m_room.othersBuffering(m_myKey); }
    bool takeStartedByMe(const QString &key) override;
    void play(qint64 posMs) override { action(core::PartyProtocol::play(posMs)); }
    void pause(qint64 posMs) override { action(core::PartyProtocol::pause(posMs)); }
    void seek(qint64 posMs) override { if (canSeek()) action(core::PartyProtocol::seek(posMs)); }
    void reportBuffering(bool loading) override;
    void reportWatching(bool open);
    void sendVariantChange(const QString &variantKey, const core::PartyVariant *variant = nullptr,
                           const QString &expectedRoomId = {}, const QString &expectedRoomFileKey = {});
    /// Свой вариант и длина его раздачи, когда плеер её узнал (PartySync): тот же ключ и длина повторно не шлются.
    /// variant — описание раздачи, которой нет в списке комнаты (гость добавил свою).
    void reportVariant(const QString &variantKey, qint64 durationMs, const core::PartyVariant *variant,
                       const QString &expectedRoomId = {}, const QString &expectedRoomFileKey = {});
    /// Длина раздачи ведущего, мс; 0 — ещё не знаем.
    qint64 hostDurationMs() const;
    /// Раздача, которую сейчас смотрит ведущий (иначе — фильм комнаты).
    QString hostVariantKey() const;
    /// Есть ли сохранённая (или ожидающая отправки) подстройка времени для пары (ведущий, myKey).
    bool hasSavedOffset(const QString &myKey) const;
    /// Предлагаемый сдвиг по разнице длин раздач, мс (0 — не отличается или мы ведущий).
    qint64 suggestedShiftFor(const QString &myKey, qint64 myDurationMs) const;
    /// Насколько своя раздача myKey (длиной myDurationMs) сдвинута от раздачи ведущего: только сохранённая
    /// подстройка пары (иначе 0 — без автоскачка). Ведущему — 0.
    qint64 shiftFor(const QString &myKey, qint64 myDurationMs) const;
    /// Гость задаёт точный сдвиг своей раздачи относительно ведущего: сразу здесь, на сервере — для пары раздач.
    void setShift(const QString &myKey, qint64 offsetMs);
    /// Гость двигает свою раздачу относительно ведущего на deltaMs: сразу здесь, на сервере — для пары раздач.
    void nudgeShift(const QString &myKey, qint64 myDurationMs, qint64 deltaMs);
    /// Приглушение, когда говорят в Discord: множитель громкости фильма (1 — как есть). Вне комнаты — 1.
    double duckFactor() const { return inRoom() ? m_voice.factor(m_myUserId) : 1.0; }

signals:
    void changed();
    void queueActionFailed(const QString &message);
    void suggestionAdded();
    /// Вошли по ссылке из Discord: окну — открыть «Вместе» (ведущему — и фильм комнаты, если он уже выбран).
    void roomLinkOpened();
    /// Сервер комнаты сообщил о смене фильма: обновить медиатеку
    void refreshLibraryRequested();
    /// Сменился duckFactor (заговорили, замолчали, другая настройка, вышли из комнаты).
    void duckChanged();
    /// Аккаунт вошёл в комнату с другого устройства: это вытеснено — плееру встать на паузу.
    void kicked();

private:
    Q_SIGNAL void outboxDrained();
    void closeUnwatchedFilm();
    void sendPlayerStatus();
    using TimedDone = std::function<void(const core::ApiResult &, qint64)>;
    void timedPost(const QString &path, const QJsonObject &body, TimedDone done);
    void sampleRoomClock(int remaining);
    void stopClockSync();
    void enter(const core::RoomUpdate &u, qint64 t0);
    void startStream(const QString &id);
    void stopStream();
    void retryStream(const QString &id);
    void onEvent(const core::PartyEvent &e);
    /// Discord Activity просит этот ПК поискать на RuTracker / Kinozal или добавить найденную раздачу (website/src/services/pc-search.js)
    void onRemoteRequest(const core::RemoteTrackerRequest &rq);
    void onVoice(const core::VoiceUpdate &u);
    /// Вышли из комнаты или сменили её: говорящие прежней больше не в счёт.
    void resetVoice();
    /// duckFactor изменился с прошлого раза — сказать плееру.
    void noteDuck();
    void scheduleVoice();
    void action(const QJsonObject &body);
    void enqueueAction(const QJsonObject &body);
    void pump();
    void setRoom(const core::PartyRoom &r) { m_room = r; emit changed(); }
    void finishRun(const QString &error);
    void joinThen(const QString &code, std::function<void()> after);

    static inline Party *s_instance = nullptr;
    core::ApiClient &m_api;
    core::PartyRoom m_room;
    core::VoiceState m_voice;
    double m_lastDuck = 1.0;
    QTimer m_voiceTimer;
    bool m_voiceTimerWired = false;
    std::optional<QString> m_roomId;
    std::optional<QString> m_myUserId;
    const QString m_clientId;
    const QString m_myKey;
    core::PartyClock m_clock;
    bool m_connected = false;
    QString m_notice, m_followed;
    std::optional<QString> m_startedByMe;
    bool m_reportedBuffering = false;
    bool m_playerWatching = false;
    QTimer m_closeFilmTimer;
    QString m_closingFilm;
    /// Что уже сообщили комнате о своём варианте: ключ, длина и фильм комнаты в тот момент.
    QString m_sentVariant, m_sentVariantFile;
    qint64 m_sentDuration = 0;
    /// Подстройка, которую гость ещё не отправил (щелчки подряд уходят одним действием).
    std::optional<core::VariantOffset> m_pendingOffset;
    QTimer m_offsetTimer;
    bool m_busy = false;
    QString m_error;

    struct OutboxItem {
        QString roomId;
        QJsonObject body;
        QString expectedRoomFileKey;
        QString reportStamp;
    };
    QList<OutboxItem> m_outbox;
    bool m_sending = false;

    QPointer<QNetworkReply> m_stream;
    QByteArray m_streamBuf;
    int m_failures = 0;
    int m_streamGen = 0;
    QTimer m_clockTimer;
    int m_clockGen = 0;
    /// Запросы участников к RuTracker и Kinozal через этот ПК (с его cookie): поиск и .torrent — не чаще, чем живой человек.
    core::Safety::RateLimit m_remoteSearches{10, 10 * 60 * 1000};
    core::Safety::RateLimit m_remoteTorrents{5, 10 * 60 * 1000};
    core::Safety::RateLimit m_remoteKzSearches{10, 10 * 60 * 1000};
    core::Safety::RateLimit m_remoteKzTorrents{5, 10 * 60 * 1000};
};

} // namespace suslik::app
