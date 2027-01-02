#pragma once
#include "suslik/core/Auth.h"
#include "suslik/core/Model.h"
#include "suslik/core/Party.h"
#include "suslik/core/PosterGenre.h"
#include "suslik/core/WatchSync.h"

#include <QHash>
#include <QJsonObject>
#include <QObject>
#include <QPointer>
#include <QSet>
#include <QTimer>
#include <QVariantMap>
#include <deque>
#include <functional>
#include <memory>
#include <optional>

class QNetworkReply;
class LibraryPosterTest;

namespace suslik::core {
class ApiClient;
struct ApiResult;
class CloudSync;
class Store;
}

/// Медиатека для интерфейса: вход, список раздач, постеры, названия, категории, прогресс. Перенос desktop/.../Library.kt
/// (то же поведение, те же файлы-хранилища). Все вызовы — в главном потоке; ответы сервера приходят колбэками.
namespace suslik::app {

using namespace suslik::core;

/// Категории боковой панели («Коллекция»).
enum class Category { All = 0, Movies, Series, Anime, Cartoons, Other };

class Library : public QObject {
    Q_OBJECT
    /// −1 — ещё не знаем (проверяем сессию), 0 — нужен вход, 1 — вошли.
    Q_PROPERTY(int authenticated READ authenticated NOTIFY authenticatedChanged)
    Q_PROPERTY(bool loading READ loading NOTIFY statusChanged)
    Q_PROPERTY(QString status READ status NOTIFY statusChanged)
    /// 0 — сведения, 1 — готово, 2 — ошибка.
    Q_PROPERTY(int statusKind READ statusKind NOTIFY statusChanged)
    Q_PROPERTY(QString profileName READ profileName NOTIFY profileChanged)
    Q_PROPERTY(QString profileNote READ profileNote NOTIFY profileChanged)
    Q_PROPERTY(QString avatarUrl READ avatarUrl NOTIFY profileChanged)
    /// Код устройства на экране входа (пусто — не ждём подтверждения).
    Q_PROPERTY(QString pairingCode READ pairingCode NOTIFY pairingChanged)
    Q_PROPERTY(QString pairingUrl READ pairingUrl NOTIFY pairingChanged)
    Q_PROPERTY(bool aiBusy READ aiBusy NOTIFY aiChanged)
    /// Растёт при структурном изменении каталога (состав, порядок, группы, счётчики, избранное, ИИ).
    Q_PROPERTY(int version READ version NOTIFY versionChanged)
    /// Растёт при визуальных обновлениях (постеры, теги), не меняющих структуру и порядок.
    Q_PROPERTY(int visualVersion READ visualVersion NOTIFY visualChanged)
    Q_PROPERTY(int count READ count NOTIFY versionChanged)

public:
    Library(ApiClient &api, CloudSync &sync, QObject *parent = nullptr);
    ~Library() override;

    int authenticated() const { return m_auth; }
    bool loading() const { return m_loading; }
    QString status() const { return m_status; }
    int statusKind() const { return m_statusKind; }
    QString profileName() const { return m_profileName; }
    QString profileNote() const { return m_profileNote; }
    QString avatarUrl() const { return m_avatar; }
    QString pairingCode() const { return m_pairing ? m_pairing->userCode : QString(); }
    QString pairingUrl() const { return m_pairing ? m_pairing->url : QString(); }
    bool aiBusy() const { return m_aiBusy; }
    int version() const { return m_version; }
    int visualVersion() const { return m_visualVersion; }
    int count() const { return int(m_items.size()); }
    qint64 aiReadyAt() const { return m_aiReadyAt; }
    Q_INVOKABLE void markCatalogInteracted();
    Q_INVOKABLE void applyPendingRefinements();

    ApiClient &api() const { return m_api; }
    const QList<LibraryItem> &items() const { return m_items; }
    const LibraryItem *item(qint64 id) const;
    /// Все версии одного фильма / сериала, сгруппированные groupVersions.
    QList<core::LibraryItem> versionsOf(qint64 magnetId) const;
    QList<core::LibraryItem> versionsOf(qint64 magnetId, core::VersionGrouping grouping) const;
    /// Источники фильма (одиночный релиз и части сборников) по актуальному снимку медиатеки.
    QList<core::FilmSource> filmSourcesOf(const core::LibraryItem &targetItem, const core::MFile &targetFile,
                                          core::VersionGrouping grouping = core::VersionGrouping::SameEdition) const;
    QList<core::FilmSource> filmSourcesOf(const QString &watchKey,
                                          core::VersionGrouping grouping = core::VersionGrouping::SameEdition) const;
    std::optional<core::FilmSource> filmSource(const QString &watchKey) const;
    /// Проверка совместимости двух полных ключей для переноса прогресса (SameEdition для фильмов и частей сборников).
    std::optional<bool> canMatchFilmProgress(const QString &keyA, const QString &keyB) const;
    /// Вариант качества с учётом кэшированных размеров, точного профиля и подписи сборника.
    core::PartyVariant variantFor(const core::LibraryItem &item, const core::MFile &file) const;
    qint64 seasonVersion(const core::SeasonOptions &season, qint64 fallback = 0) const;
    void saveSeasonVersion(qint64 id, int number);
    /// Профиль медиафайла от сервера (/api/tags profiles).
    std::optional<core::PartyVariant> serverProfile(qint64 magnetId) const;
    /// Раздачи только с озвучкой: в медиатеке их нет, предпросмотру «Озвучки» нужны их файлы.
    const QList<Magnet> &voiceOvers() const { return m_voiceOvers; }

    // ---- запуск и вход ----
    /// Сохранённая копия, проверка сессии, загрузка; потом в фоне — категории, отметки, баннеры.
    Q_INVOKABLE void start();
    Q_INVOKABLE void login(const QString &password);
    Q_INVOKABLE void startDeviceAuth();
    Q_INVOKABLE void cancelDeviceAuth();
    Q_INVOKABLE void openPairingPage();
    Q_INVOKABLE void logout();
    Q_INVOKABLE void refresh();
    /// Обновить и потом вызвать done (свежий список нужен, например, проверке озвучки).
    void refreshThen(std::function<void()> done);

    // ---- действия с раздачами ----
    Q_INVOKABLE void setFavorite(qint64 id, bool on);
    Q_INVOKABLE void setMine(qint64 id, bool on);
    Q_INVOKABLE void remove(qint64 id);
    void noteMagnetRemoved(qint64 id);

    // ---- «Определить через ИИ» ----
    void askAi(const QList<qint64> &ids);
    /// id → принять (true) или оставить своё название (false). Одним запросом на плитку.
    void saveAi(const QHash<qint64, bool> &decisions);
    /// Окно ответов ИИ: [{id, label, name, canTick, ticked}] — отмечено: взять название ИИ.
    Q_INVOKABLE QVariantList aiRows(const QVariantList &ids) const;
    /// {"id": true/false} из окна ответов.
    Q_INVOKABLE void saveAiDecisions(const QVariantMap &decisions);

    // ---- категории и подписи ----
    Category category(const LibraryItem &item) const;
    QString typeLabel(const LibraryItem &item) const;
    QString titleOf(const LibraryItem &item, const QString &originalTitle = {}) const;
    QString playbackTitleOf(const LibraryItem &item);
    bool isCartoon(const LibraryItem &item) const;
    bool isAnime(const LibraryItem &item) const;
    /// Отметки для постера: от сервера (ffprobe), а пока он не ответил — по именам.
    QStringList tagsOf(const LibraryItem &item) const;
    /// Сколько фильмов в каждой категории (на странице «Моя медиатека» — среди своих).
    Q_INVOKABLE QVariantMap categoryCounts(bool mine) const;
    /// Есть ли в медиатеке этот файл раздачи (фильм комнаты «Вместе» по ключу magnetId|путь).
    Q_INVOKABLE bool hasFile(qint64 magnetId, const QString &path) const;
    /// Есть ли в медиатеке этот фильм (по ключу или каноническому ID, включая другие варианты качества).
    Q_INVOKABLE bool hasMatchingFilm(const QString &key, const QString &canonicalId = QString()) const;
    /// Код состояния раздачи: -1 — нет в медиатеке, <4 — качается, 4 — готова, >=5 — ошибка.
    Q_INVOKABLE int magnetStatusCode(qint64 magnetId) const;
    /// Текстовый статус раздачи из облака ("Downloading", "Ready", "Error" и т.д.).
    Q_INVOKABLE QString magnetStatus(qint64 magnetId) const;

    // ---- постеры ----
    /// Путь картинки сервера (/api/poster/img/…) для плитки, если уже известен; иначе запрашивает и потом повышает version.
    QString posterPath(const QStringList &queries, qint64 magnetId = 0, bool collectionScope = false);
    /// Путь картинки только для показа (для сборника: собственная обложка, иначе первый постер из первых трёх
    /// основных фильмов без бонусов и дублей). Не записывается в m_posters и не участвует в группировке версий.
    QString displayPosterPath(const LibraryItem &item);
    /// Только собственная обложка (из кэша/meta), без запуска запасного поиска по фильмам сборника.
    QString ownPosterPath(const LibraryItem &item) const;
    static bool isTmdbTid(const QString &tid);
    void lookupWatchTitle(qint64 magnetId, const QString &query, bool series, bool collection,
                          std::function<void(const QString &)> done);
    /// Путь постера, по которому одинаковые фильмы с разными названиями сводятся в одну плитку.
    std::optional<QString> posterPathOf(const LibraryItem &item) const;
    QString yearOf(const LibraryItem &item) const;
    /// Картинка сервера: с диска или скачать (и положить на диск, если persist). Пусто — нет.
    void image(const QString &path, std::function<void(const QByteArray &)> cb, bool persist = true);

    /// «Продолжить просмотр»: широкий кадр, описание, год, оценка, логотип названия.
    struct Hero {
        QString backdrop, overview, year, logo, title, poster, tid;
        QString russianTitle, originalTitle;
        double rating = 0;
        QVariantMap details;
    };
    std::optional<Hero> heroFor(const LibraryItem &item, int season = 0, const MFile *collectionFile = nullptr);
    QString collectionFilmId(const LibraryItem &item, const MFile &file) const;
    static QString collectionTitle(const LibraryItem &item, const MFile &file, const std::optional<Hero> &hero);
    Q_INVOKABLE QVariantMap roomFilm(const QString &key);
    Q_INVOKABLE QVariantList roomChoices() const;
    Q_INVOKABLE QString backdropFor(qint64 magnetId);

    // ---- строка о видео («1920×1080 · 12 Мбит/с») ----
    std::optional<QString> cachedMediaLine(qint64 id, const MFile &f) const;
    void requestMediaLine(qint64 id, const MFile &f);
    std::pair<int, int> cachedMediaDimensions(const QString &key) const;
    std::pair<int, int> cachedMediaDimensions(qint64 id, const QString &path) const;
    void saveMediaDimensions(const QString &key, int width, int height);
    void saveMediaDimensions(qint64 id, const QString &path, int width, int height);

    // ---- прогресс ----
    std::optional<WatchInfo> watchInfo(const QString &key) const;
    std::optional<WatchInfo> watchInfoWithFallback(const QString &key, const std::optional<QString> &cid = std::nullopt) const;
    /// Плеер: место в файле (в медиатеку и в облако).
    void noteWatch(const QString &key, qint64 pos, qint64 len, const std::optional<QString> &cid = std::nullopt,
                   qint64 atMs = 0, std::optional<qint64> playbackPos = std::nullopt, bool mirrored = false,
                   const std::optional<core::SubtitleState> &subState = std::nullopt,
                   const std::optional<QString> &playId = std::nullopt,
                   std::optional<qint64> seq = std::nullopt);
    CloudSync &sync() const { return m_sync; }
    std::optional<std::pair<MFile, WatchInfo>> lastWatched(const Magnet &m) const;
    /// Раздачи, у которых что-то смотрели не раньше since (мс): один проход по прогрессу вместо обхода всех файлов
    /// всей медиатеки («Продолжить просмотр» пересобирается до раза в 400 мс).
    QSet<qint64> watchedSince(qint64 since) const;
    qint64 continueHiddenAt(qint64 id) const;
    Q_INVOKABLE void hideContinue(const QVariantList &ids);
    std::optional<QString> lastEpisode(qint64 id) const;
    void saveEpisode(qint64 id, const QString &path);
    /// Прогресс изменился (плеер, другое устройство): плитки пересчитываются.
    void updateRatingsPrivate(const QString &userId, bool value);
    void resetWatchProgress(const QString &tid, qint64 magnetId, const QString &fileKey,
                            const QString &lastFileKey, int season, int episode, qint64 requestedAt);
    Q_INVOKABLE void bumpWatch() { bump(); }
    /// Файл картинки в кэше на диске; без состояния — можно звать из любого потока.
    static QString posterFile(const QString &path);

    /// Чистка папки постеров: старше 7 дней и сверх 100 МБ.
    void prunePosterFiles();

signals:
    void authenticatedChanged();
    void sessionChanged(const suslik::core::SessionInfo &session);
    void statusChanged();
    void profileChanged();
    void pairingChanged();
    void aiChanged();
    void versionChanged();
    void visualChanged();
    void structuralSnapshotPublished(bool automatic);
    /// Раздача удалена или её загрузка отменена пользователем.
    void magnetRemoved(qint64 id);
    /// Ответ входа по паролю или кода устройства: пусто — удалось.
    void loginFinished(const QString &error);
    /// Ошибка действия с плиткой (избранное, удаление…).
    void actionFailed(const QString &error);
    /// Окно ответов ИИ: эти раздачи (или только сообщение).
    void aiPanelRequested(const QVariantList &ids, const QString &message);
    void heroReady();

private:
    void bump();
    void bumpVisual();
    void commitStructuralSnapshot(bool automatic = false);
    void markRefinementDirty();
    void setStatus(const QString &s, int kind);
    void setAuth(int a);
    void publish(const QList<Magnet> &list);
    void publishPrepared(QList<LibraryItem> updated, QList<Magnet> voiceOvers);
    void seedFromMeta(const QList<LibraryItem> &items);
    void restoreSnapshot();
    void checkSession(std::function<void(std::optional<bool>)> done);
    void applyProfile(const std::optional<UserProfile> &u);
    void pollDeviceAuth();
    void cleanUp();
    void classifyAnimation(bool cacheOnly = false);
    void scheduleClassifyAnimation();
    void refreshTags(int round);
    void loadLibrary();
    void openEvents();
    void stopEvents();
    void scheduleEventsReconnect();
    void finishNotModified();
    void finishRefresh();
    void setAi(const QHash<qint64, std::optional<AiTitle>> &answers, const QHash<qint64, QString> &tids = {});
    bool noteTitle(const QString &key, const QString &t);
    bool titleKnown(const QString &key);
    bool recordTitle(const QString &key, const QJsonObject &j);
    bool recordAnimation(const QString &key, const QJsonObject &j);
    void requestHero(const QStringList &queries, int season, bool series, const QString &key, qsizetype index,
                     const QString &tid, bool collectionPart = false, qint64 magnetId = 0);
    QString cachedFilmPoster(const LibraryItem *collectionItem, qint64 magnetId, const MFile &file) const;
    QString cachedCollectionFallbackPoster(const LibraryItem &item) const;
    bool ownPosterPending(const LibraryItem &item) const;
    void startCollectionFallback(const LibraryItem &item);
    void advanceCollectionFallback(qint64 magnetId);
    void finishHeroRequest(const QString &key, const QString &poster, bool failed, bool provisional);
    struct Poster {
        QString path;
        std::optional<QString> year; // nullopt у записей старого кеша
        int matcherVersion = 0;      // 0 у записей старого кеша
        bool collectionCover = false; // обложка сборника: не является ключом группировки
    };
    static Poster cachedPoster(const QString &stored);
    bool recordPoster(const QString &key, Poster poster);
    void invalidatePosters(qint64 magnetId, QStringList queries);
    void lookupPoster(const QString &query, qint64 magnetId, bool collectionScope = false);
    void handlePosterResponse(const QString &key, const QString &reqKey, const QString &query,
                              qint64 magnetId, quint64 revision, quint64 sessionGen,
                              quint64 requestId, bool collectionScope, const ApiResult &r);
    void schedulePosterRetry(const QString &reqKey, qint64 magnetId, const QString &query, bool collectionScope);
    void drainClassifyQueue();
    void downloadImage(const QString &path, const QString &file, int attempt);
    void runMediaQueue();
    void updateMagnet(qint64 id, const std::function<void(Magnet &)> &f);

    ApiClient &m_api;
    CloudSync &m_sync;
    Store &m_libraryEtag, &m_posterIndex, &m_animIndex, &m_titleIndex, &m_mediaIndex;
    Store &m_profileStore, &m_heroIndex;

    QList<LibraryItem> m_items;
    QList<Magnet> m_voiceOvers;
    int m_auth = -1;
    quint64 m_sessionGeneration = 0, m_privacyGeneration = 0;
    quint64 m_loadGeneration = 0;
    bool m_hasLibrary = false;
    bool m_restoringSnapshot = false;
    bool m_waitingForSnapshot = false;
    bool m_loading = false;
    bool m_refreshQueued = false;
    QPointer<QNetworkReply> m_eventsStream;
    QByteArray m_eventsBuf;
    int m_eventsGen = 0;
    int m_eventsFailures = 0;
    qint64 m_eventsRev = 0;
    QTimer m_eventsReconnect;
    QString m_status;
    int m_statusKind = 0;
    QString m_profileName, m_profileNote, m_avatar;
    std::optional<DevicePairing> m_pairing;
    QTimer m_pollTimer;
    qint64 m_aiReadyAt = 0;
    bool m_aiBusy = false;
    int m_version = 0;
    int m_visualVersion = 0;
    bool m_bumpQueued = false;
    bool m_visualBumpQueued = false;
    qint64 m_bumpAt = 0; // когда страницы пересчитывались в последний раз
    qint64 m_visualBumpAt = 0;
    bool m_autoRefinedPublished = false;
    bool m_userInteracted = false;
    bool m_pendingRefinements = false;
    bool m_autoRefineQueued = false;

    struct CatalogSnapshot {
        QHash<QString, QString> posters;
        QHash<QString, QString> ruTitles;
        QHash<QString, PosterGenre> genres;
    };
    CatalogSnapshot m_catalogSnapshot;

    QHash<QString, PosterGenre> m_genres;
    QHash<QString, Poster> m_posters;
    QHash<QString, QString> m_provisionalPosters; // временные постеры только для показа (не в снимке группировки)
    QHash<QString, QString> m_ruTitles;           // запрос → русское название TMDB
    QHash<qint64, QStringList> m_serverTags;      // id → отметки сервера
    QSet<QString> m_posterAsked;                  // reqKey запроса уже ушёл (или ответ известен в этом запуске)
    QHash<QString, quint64> m_posterInflight;     // reqKey → id активного запроса /api/poster (видимые + фон)
    quint64 m_nextPosterRequestId = 0;
    QHash<QString, int> m_posterAttempts;         // число неудачных попыток
    QHash<QString, qint64> m_posterRetryAfter;    // отложенный повтор (ms)
    QHash<qint64, quint64> m_posterRevision;
    QHash<QString, std::vector<std::function<void(const QByteArray &)>>> m_imageWaiters;
    QSet<QString> m_imagePersist; ///< качающиеся картинки, которые кто-то из ждущих просил положить на диск
    QHash<QString, Hero> m_heroes;
    QSet<QString> m_heroAsked;
    struct CollectionFallback {
        QList<MFile> candidates;
        int nextIndex = 0;
        bool active = false;
        bool finished = false;
        bool hadTransientError = false;
        QString activeHeroKey;
        QString poster;
        qint64 retryAfter = 0;
        quint64 revision = 0;
        QString signature;
    };
    QHash<qint64, CollectionFallback> m_collectionFallbacks;
    QHash<QString, QList<qint64>> m_heroFallbackWaiters;
    bool m_classifyScheduled = false;
    QSet<QString> m_mediaAsked;
    std::deque<std::pair<qint64, MFile>> m_mediaQueue;
    bool m_mediaBusy = false;
    QList<QPair<qint64, QString>> m_classifyTodo;
    bool m_classifyRunning = false;
    QSet<quint64> m_classifyInflightIds;
    int m_classifyDone = 0;
    qint64 m_classifyBumpAt = 0;
    int m_classifyBudgetUsed = 0;
    qint64 m_classifyWindowStart = 0;
    QTimer m_classifyTimer;
    int m_quiet = 0;          // > 0 — bump() только отмечает изменение (m_quietDirty)
    bool m_quietDirty = false;
    std::shared_ptr<std::function<void()>> m_classifyStep;
    std::vector<std::function<void()>> m_refreshWaiters;
    std::vector<std::function<void()>> m_queuedRefreshWaiters;
    int m_tagsRound = 0;
    QHash<qint64, core::PartyVariant> m_serverProfiles;
    struct VersionGroups {
        QHash<qint64, QList<LibraryItem>> versions;
        QHash<qint64, qint64> roots;
    };
    const VersionGroups &ensureVersionGroups(core::VersionGrouping grouping) const;
    const core::FilmSourceIndex &ensureFilmSourceIndex() const;
    mutable std::optional<VersionGroups> m_sameEditionGroups;
    mutable std::optional<VersionGroups> m_allMovieEditionGroups;
    mutable std::unique_ptr<core::FilmSourceIndex> m_filmSourceIndex;
    friend class ::LibraryPosterTest;
};

} // namespace suslik::app
