package ru.suslikovanora.media

import ru.suslikovanora.media.core.*

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.CookieManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.Text
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.exclude
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.animation.core.Animatable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.snapshotFlow
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.dp
import ru.suslikovanora.media.library.BrandHeader
import ru.suslikovanora.media.library.LocalHeaderHeight
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import ru.suslikovanora.media.library.AddModel
import ru.suslikovanora.media.library.AddScreen
import ru.suslikovanora.media.library.LibraryScreen
import ru.suslikovanora.media.library.LibraryStore
import ru.suslikovanora.media.library.LoginScreen
import ru.suslikovanora.media.library.PlaySheet
import ru.suslikovanora.media.library.PlayTarget
import ru.suslikovanora.media.library.PlayRequest
import ru.suslikovanora.media.library.RoomFilmOpenContext
import ru.suslikovanora.media.library.RoomLaunchResult
import ru.suslikovanora.media.library.RoomPlayLauncher
import ru.suslikovanora.media.library.LampButton
import ru.suslikovanora.media.library.OutlineButton
import ru.suslikovanora.media.library.roomPlayTarget
import ru.suslikovanora.media.library.HistoryScreen
import ru.suslikovanora.media.library.RecapScreen
import ru.suslikovanora.media.library.SearchModel
import ru.suslikovanora.media.library.SearchScreen
import ru.suslikovanora.media.library.TogetherScreen
import ru.suslikovanora.media.party.Party
import ru.suslikovanora.media.ui.AddSectionTabs
import ru.suslikovanora.media.ui.NavBar
import ru.suslikovanora.media.ui.Sm
import ru.suslikovanora.media.ui.ambientBackdrop
import ru.suslikovanora.media.ui.bottomDestination
import ru.suslikovanora.media.ui.SuslikTheme
import ru.suslikovanora.media.ui.Tab

/**
 * Host screen, fully native (Compose): «Ссылка» (magnet / file link / .torrent), «Библиотека», «Мои фильмы»,
 * «История», «Вместе» (shared viewing, party/Party.kt), «Поиск».
 * No WebView any more: nothing of the website runs in the background, the session cookie is shared through
 * CookieManager (same as before, so an existing login keeps working).
 */
class MainActivity : ComponentActivity() {
    private lateinit var store: LibraryStore
    private lateinit var add: AddModel
    private lateinit var search: SearchModel
    private var tab by mutableStateOf(Tab.Library)
    private var playTarget by mutableStateOf<PlayTarget?>(null)
    /** The file to open after tapping «Смотреть вместе». */
    private var followTarget by mutableStateOf<Pair<RoomFilmOpenContext, PlayTarget>?>(null)
    private val roomVariantLibrary = object : ru.suslikovanora.media.player.RoomVariantLibrary {
        override fun filmSource(watchKey: String) = store.filmSource(watchKey)
        override fun hasMagnet(magnetId: Long) = store.items.any { it.m.id == magnetId }
        override fun isSeriesMagnet(magnetId: Long): Boolean {
            val it = store.items.firstOrNull { it.m.id == magnetId } ?: return false
            return it.playable is Playable.Series && !isCollection(it.playable, it.m)
        }
        override fun canMatchFilmProgress(keyA: String, keyB: String) = store.canMatchFilmProgress(keyA, keyB)
        override fun localVariantsFor(watchKey: String): List<ru.suslikovanora.media.core.party.PartyVariant> {
            val src = store.filmSource(watchKey) ?: return emptyList()
            return store.filmSourcesOf(src.item, src.file, VersionGrouping.SameEdition)
                .map { store.variantFor(it.item, it.file) }
                .sortedByDescending { it.score }
        }
    }
    private val uiScope = MainScope() // outlives tab switches: searches and download tracking keep going
    // Remote control (Android TV): Back first brings focus to the tabs below, only then leaves the app.
    private val navFocus = FocusRequester()
    private var navFocused = false
    private var stoppedAt = 0L
    private var settingsOpen by mutableStateOf(false)
    /** suslik://room/<код> (Discord Activity), ждёт входа в аккаунт: потом — в комнату и на её страницу. */
    private var pendingRoomLink by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ru.suslikovanora.media.net.Api.init(this)
        CrashReports.init(this)
        CrashReports.sendPending() // a crash or a player that died last time → report
        val bg = android.graphics.Color.rgb(13, 14, 20)
        enableEdgeToEdge(statusBarStyle = SystemBarStyle.dark(bg), navigationBarStyle = SystemBarStyle.dark(bg))
        CookieManager.getInstance().setAcceptCookie(true)
        store = LibraryStore(this)
        add = AddModel(this, uiScope, store)
        search = SearchModel(uiScope, store)
        // Progress from the PC or the TV (CloudSync): the tiles re-read it
        uiScope.launch { ru.suslikovanora.media.library.CloudSync.changes.collect { if (it > 0) store.bumpWatch() } }
        savedInstanceState?.getString(KEY_TAB)?.let { name -> Tab.entries.firstOrNull { it.name == name }?.let { tab = it } }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    playTarget != null -> playTarget = null
                    Tv.isTv(this@MainActivity) && !navFocused && !settingsOpen && store.authenticated == true &&
                        runCatching { navFocus.requestFocus() }.isSuccess -> {}
                    tab != homeTab() -> selectTab(homeTab())
                    else -> { isEnabled = false; onBackPressedDispatcher.onBackPressed(); isEnabled = true }
                }
            }
        })
        handleIncoming(intent)
        setContent { SuslikTheme { AppRoot() } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncoming(intent)
    }

    /** magnet: links opened from a browser / shared from another app land in «Ссылка», ready to add. */
    private fun handleIncoming(intent: Intent?) {
        val data = intent?.data
        if (intent?.action == Intent.ACTION_VIEW && data?.scheme.equals("suslik", ignoreCase = true)) {
            if (data?.host.equals("room", ignoreCase = true)) pendingRoomLink = data.toString()
            return
        }
        val text = when (intent?.action) {
            Intent.ACTION_VIEW -> intent.dataString
            Intent.ACTION_SEND -> intent.getStringExtra(Intent.EXTRA_TEXT)
            else -> null
        }?.trim() ?: return
        val link = Regex("""magnet:\?\S+""", RegexOption.IGNORE_CASE).find(text)?.value
        // Only magnets are added (AddModel.submitInput): a shared web link used to land in the field with «press Add»
        // and was refused on the press. Now it says so at once.
        add.mode = 0
        if (link != null) { add.input = link; add.status = tr("main.nazhmite_dobavit_chtoby_otprav"); add.statusOk = true }
        else { add.status = tr("add.vstavte_ssylku_kotoraya_nachin"); add.statusOk = false }
        tab = Tab.Links
    }

    @Composable
    private fun AppRoot() {
        val scope = rememberCoroutineScope()
        var update by remember { mutableStateOf<Updater.Info?>(null) }
        LaunchedEffect(Unit) {
            store.restoreSnapshot()
            // Если есть сохранённый снимок — не ждём checkSession() последовательно: сессия и медиатека идут параллельно
            // (если сессия протухла, /api/library вернёт 401 и откроет экран входа).
            val hasSnapshot = store.magnets.isNotEmpty()
            val startRefreshNow = hasSnapshot || ru.suslikovanora.media.net.Api.hasSavedCredentials()
            val sessionJob = async { store.checkSession() }
            if (startRefreshNow) launch { store.refresh() }
            val ok = sessionJob.await()
            // New version on the own server? Asked at every start, alongside the library load (offline: quietly nothing).
            if (ok == true) launch { update = Updater.check(this@MainActivity) }
            if (ok == true) add.resume()
            if (!startRefreshNow && ok == true) store.refresh()
        }
        // Dolby Vision / HDR / DTS marks (the server looks into the files) and the TV banners' pictures: once the library is there
        // (also when it arrives later: first start without a snapshot, sign-in after the start)
        val libraryReady = store.items.isNotEmpty() && store.authenticated == true
        LaunchedEffect(store.items.size, store.authenticated) {
            if (store.authenticated != true || store.items.isEmpty()) return@LaunchedEffect
            launch { store.refreshTags() }
            if (Tv.isTv(this@MainActivity)) launch { ru.suslikovanora.media.library.warmHero(store, this@MainActivity) }
        }
        LaunchedEffect(store.metadataVersion, store.authenticated) {
            if (store.authenticated == true && store.items.isNotEmpty()) store.classifyAnimation()
        }
        // Read inside derivedStateOf: the root is recomposed when the keyboard appears or goes, not at every frame of its animation
        val imeDensity = LocalDensity.current
        val imeInsets = WindowInsets.ime
        val imeVisible by remember { derivedStateOf { imeInsets.getBottom(imeDensity) > 0 } }
        // Hoisted so every tab keeps its scroll position (and the library its filter) across tab switches.
        val gridState = rememberLazyGridState()
        val mineGrid = rememberLazyGridState()
        val togetherList = rememberLazyListState()
        val addList = rememberLazyListState()
        val searchList = rememberLazyListState()
        val historyList = rememberLazyListState()
        val tvUi = Tv.isTv(this@MainActivity)
        var recapOpen by remember { mutableStateOf(false) }
        val recapAvailable = store.recap.available && !Party.isGuest && store.authenticated == true
        val openRecap: (() -> Unit)? = if (recapAvailable) ({ recapOpen = true }) else null
        LaunchedEffect(store.profile?.id, recapAvailable) {
            if (!recapAvailable) recapOpen = false
        }
        var query by rememberSaveable { mutableStateOf("") }
        val logout: () -> Unit = { scope.launch { store.logout() } }
        val density = LocalDensity.current
        var headerHeight by remember { mutableStateOf(46.dp) }
        LaunchedEffect(store.authenticated) {
            // TV: the remote starts on the tabs (from there «up» goes into the open tab)
            if (store.authenticated == true && Tv.isTv(this@MainActivity)) runCatching { navFocus.requestFocus() }
        }
        // The open page (shared by the phone's layout and the TV's)
        val pages: @Composable () -> Unit = {
                    // Tabs glide sideways in the direction of the chosen tab (no flash: every page has the same dark background).
                    AnimatedContent(
                        targetState = tab,
                        transitionSpec = {
                            val from = if (tvUi) initialState else initialState.bottomDestination
                            val to = if (tvUi) targetState else targetState.bottomDestination
                            val dir = if (to.ordinal > from.ordinal) 1 else -1
                            (fadeIn(tween(260, delayMillis = 50)) + slideInHorizontally(tween(380, easing = Sm.ease)) { dir * it / 12 }) togetherWith
                                (fadeOut(tween(150)) + slideOutHorizontally(tween(380, easing = Sm.ease)) { -dir * it / 12 })
                        },
                        modifier = Modifier.fillMaxSize(),
                        contentKey = { if (tvUi) it else it.bottomDestination },
                        label = "tabs"
                    ) { t ->
                        when (t) {
                            Tab.Links, Tab.Search -> {
                                if (tvUi) {
                                    if (t == Tab.Links) AddScreen(add, addList, onLogout = logout)
                                    else SearchScreen(search, searchList, onLogout = logout)
                                } else {
                                    Column(Modifier.fillMaxSize().padding(top = LocalHeaderHeight.current + 14.dp)) {
                                        AddSectionTabs(t, ::selectTab, Modifier.padding(horizontal = 16.dp))
                                        Box(Modifier.weight(1f).fillMaxWidth()) {
                                            if (t == Tab.Links) AddScreen(add, addList, onLogout = logout, showHeader = false)
                                            else SearchScreen(search, searchList, onLogout = logout, showHeader = false)
                                        }
                                    }
                                }
                            }
                            Tab.Library -> LibraryScreen(
                                store = store, onPlay = { playTarget = it },
                                query = query, onQuery = { query = it }, gridState = gridState, onLogout = logout, onRecap = openRecap
                            )
                            Tab.Mine -> LibraryScreen(
                                store = store, onPlay = { playTarget = it },
                                query = query, onQuery = { query = it }, gridState = mineGrid, onLogout = logout, mineOnly = true
                            )
                            Tab.Together -> TogetherScreen(store, togetherList, onLibrary = { selectTab(Tab.Library) }, onOpen = ::openRoomFilm)
                            Tab.History -> androidx.compose.runtime.key(store.profile?.id) {
                                HistoryScreen(store, historyList, onOpen = { playTarget = it }, onRecap = openRecap)
                            }
                        }
                    }
        }
        // «Открыть в приложении» из Discord Activity: в комнату (когда вход в аккаунт уже есть) и на её страницу
        LaunchedEffect(pendingRoomLink, store.authenticated) {
            val link = pendingRoomLink ?: return@LaunchedEffect
            if (store.authenticated != true) return@LaunchedEffect
            pendingRoomLink = null
            Party.openLink(link)?.let { Party.notice = it }
            selectTab(Tab.Together)
        }
        val guest = Party.isGuest
        androidx.compose.runtime.DisposableEffect(Unit) {
            // приходит из потока событий комнаты (не главный поток): обновление — в корутине экрана
            // Сервер шлёт refresh_library всем в комнате: ведущий фильм выбрал из своей медиатеки — ему не нужно
            Party.onRefreshLibrary = { if (!Party.isHost) scope.launch { store.refresh() } }
            onDispose { Party.onRefreshLibrary = null }
        }
        val currentRoomId = Party.roomId
        val roomFile = Party.file
        val roomKey = roomFile?.key
        val roomTarget = remember(store.items, roomFile) { roomFile?.let { roomPlayTarget(store.items, it) } }
        LaunchedEffect(guest, currentRoomId, roomKey) {
            if (followTarget?.first?.let { it.roomId != currentRoomId || it.roomFileKey != roomKey } == true) {
                followTarget = null
            }
            if (guest && roomKey != null && roomTarget == null) store.refresh()
        }
        val roomBanner: @Composable () -> Unit = {
            if (guest && roomFile != null && Party.state.playing && roomFile.key !in Party.acknowledgedFilms && Party.playerHandlingFile != roomFile.key) {
                Column(Modifier.fillMaxWidth().background(Sm.sheet).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(tr("party.host_started", "who" to Party.hostName.ifBlank { tr("party.sozdatel_komnaty") }), color = Sm.text)
                    Text(roomFile.title.ifBlank { roomFile.key.substringAfterLast('/') }, color = Sm.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        LampButton(tr("party.smotret_vmeste"), enabled = roomTarget != null) { roomTarget?.let(::openRoomFilm) }
                        OutlineButton(tr("party.dismiss_invitation")) { Party.acknowledgeFilm(roomFile.key) }
                    }
                }
            }
        }
        CompositionLocalProvider(LocalHeaderHeight provides (if (tvUi) 0.dp else headerHeight)) {
        // Without the keyboard's inset: with it the whole screen was measured again at every frame of the keyboard animation
        Box(Modifier.fillMaxSize().ambientBackdrop().windowInsetsPadding(WindowInsets.safeDrawing.exclude(WindowInsets.ime))) {
            if (store.authenticated == false) {
                LoginScreen(store) {
                    scope.launch { store.refresh() }
                    if (store.profile != null) scope.launch { store.checkSession() }
                    add.resume()
                }
            } else if (tvUi) {
                // Android TV: the left panel instead of the bottom bar and the brand header (it holds the brand, settings and profile)
                Row(Modifier.fillMaxSize()) {
                    ru.suslikovanora.media.ui.TvSidebar(
                        tab = tab, store = store, onSelect = ::selectTab, onSettings = { settingsOpen = true }, onLogout = logout,
                        onRecap = openRecap,
                        focus = navFocus, onFocused = { navFocused = it },
                        locked = emptySet(), inRoom = Party.inRoom
                    )
                    Column(Modifier.weight(1f).fillMaxHeight().clipToBounds()) {
                        roomBanner()
                        Box(Modifier.weight(1f)) { pages() }
                    }
                }
            } else {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f).fillMaxWidth().clipToBounds()) {
                        pages()
                        // The brand header is drawn once, over the tabs: it does not slide with them. It follows the open tab's
                        // scrolling exactly like a first list item would (each tab keeps an empty slot of the same height).
                        val headerY = remember { Animatable(0f) }
                        val headerHidePx = with(LocalDensity.current) { (headerHeight + 14.dp).toPx() }
                        fun offsetOf(t: Tab): Float {
                            val (i, o) = when (t) {
                                Tab.Links, Tab.Search -> 0 to 0
                                Tab.Library -> gridState.firstVisibleItemIndex to gridState.firstVisibleItemScrollOffset
                                Tab.Mine -> mineGrid.firstVisibleItemIndex to mineGrid.firstVisibleItemScrollOffset
                                Tab.Together -> togetherList.firstVisibleItemIndex to togetherList.firstVisibleItemScrollOffset
                                Tab.History -> historyList.firstVisibleItemIndex to historyList.firstVisibleItemScrollOffset
                            }
                            return if (i == 0) o.toFloat().coerceAtMost(headerHidePx) else headerHidePx
                        }
                        LaunchedEffect(tab) {
                            // Another tab scrolled to another place: glide there together with the tab change, then follow.
                            val target = offsetOf(tab)
                            if (kotlin.math.abs(headerY.value - target) > 1f) headerY.animateTo(target, tween(380, easing = Sm.ease))
                            snapshotFlow { offsetOf(tab) }.collect { headerY.snapTo(it) }
                        }
                        Box(
                            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 14.dp)
                                .graphicsLayer { translationY = -headerY.value; alpha = 1f - (headerY.value / headerHidePx).coerceIn(0f, 1f) * 0.15f }
                                .onSizeChanged { sz -> val h = with(density) { sz.height.toDp() }; if (h != headerHeight && h > 0.dp) headerHeight = h }
                        ) { BrandHeader(onLogout = logout, onSettings = { settingsOpen = true }, profile = store.profile) }
                    }
                    roomBanner()
                    if (!imeVisible) NavBar(
                        current = tab, onSelect = ::selectTab, focus = navFocus, onFocused = { navFocused = it },
                        dot = if (Party.inRoom) setOf(Tab.Together) else emptySet()
                    )
                }
            }
            // Once after an update: what changed, in plain words (not on top of the update offer).
            WhatsNew(enabled = store.authenticated == true && update == null)
            update?.let { u -> UpdateDialog(u) { update = null } }
            if (settingsOpen) SettingsSheet(store = store) { settingsOpen = false }
            if (recapOpen && recapAvailable) androidx.compose.runtime.key(store.profile?.id) {
                RecapScreen(store) { recapOpen = false }
            }
            followTarget?.takeIf { (ctx, _) -> ctx.roomId == currentRoomId && ctx.roomFileKey == roomKey }?.let { (ctx, t) ->
                PlaySheet(
                    initial = t,
                    store = store,
                    onDismiss = { followTarget = null },
                    // the room's place at the moment the links are ready, not when the sheet appeared
                    autoStartMs = { RoomPlayLauncher.currentRoomStartMs(ctx) },
                    roomOpen = ctx,
                    onPlay = { request ->
                        followTarget = null
                        when (handlePlayRequest(request)) {
                            is RoomLaunchResult.Launched,
                            RoomLaunchResult.InvalidUrl,
                            RoomLaunchResult.StaleRoomContext -> Unit
                            RoomLaunchResult.RoomFilmMismatch ->
                                Toast.makeText(this@MainActivity, tr("party.net_v_mediateke"), Toast.LENGTH_SHORT).show()
                        }
                    }
                )
            }
            playTarget?.let { t ->
                PlaySheet(
                    initial = t,
                    store = store,
                    onDismiss = { playTarget = null },
                    onRoomFilmSelected = { playTarget = null; selectTab(Tab.Together) },
                    onPlay = { request -> playTarget = null; handlePlayRequest(request) }
                )
            }
        }
        }
    }

    /** Where Back leads: the library, or the room's page for a guest. */
    private fun homeTab() = if (Party.isGuest) Tab.Together else Tab.Library

    private fun selectTab(t: Tab) {
        if (t == tab) return
        tab = t
        if (t == Tab.Library || t == Tab.Mine) {
            store.applyPendingRefinements()
        }
        // Coming back to the library after a while: refresh in the background (the grid stays on screen).
        if ((t == Tab.Library || t == Tab.Mine || t == Tab.Links) && store.authenticated == true && System.currentTimeMillis() - store.lastRefreshAt > 60_000L) {
            uiScope.launch { store.refresh() }
        }
    }

    private fun openRoomFilm(target: PlayTarget) {
        val ctx = RoomPlayLauncher.captureCurrentRoomContext() ?: return
        if (Party.isGuest) Party.acknowledgeFilm(ctx.roomFileKey)
        playTarget = null
        followTarget = ctx to target
    }

    private fun handlePlayRequest(r: PlayRequest): RoomLaunchResult = handlePlay(
        r.url, r.title, r.playlistRequest, r.subUrls, r.watchKeys, r.audioUrls,
        r.fromStart, r.episodeSides, r.watchKey, r.collection, r.markers,
        r.startMs, r.roomTitles, r.variants, r.canonicalId, r.series, r.edition, r.roomCanonicalId, r.roomOpen
    )

    private fun handlePlay(
        url: String, title: String?, playlistRequest: String? = null,
        subUrls: List<String> = emptyList(), watchKeys: List<String> = emptyList(), audioUrls: List<String> = emptyList(),
        fromStart: Boolean = false, episodeSides: String? = null, watchKey: String? = null,
        collection: Boolean = false, markers: String? = null, startMs: Long? = null, roomTitles: List<String> = emptyList(),
        variants: List<ru.suslikovanora.media.core.party.PartyVariant> = emptyList(),
        canonicalId: String? = null, series: Boolean = false, edition: String? = null,
        roomCanonicalId: String? = canonicalId, roomOpen: RoomFilmOpenContext? = null
    ): RoomLaunchResult {
        val request = PlayRequest(
            url = url,
            title = title ?: tr("main.video"),
            playlistRequest = playlistRequest,
            subUrls = subUrls,
            watchKeys = watchKeys,
            audioUrls = audioUrls,
            fromStart = fromStart,
            episodeSides = episodeSides,
            watchKey = watchKey,
            collection = collection,
            markers = markers,
            startMs = startMs,
            roomTitles = roomTitles,
            variants = variants,
            canonicalId = canonicalId,
            series = series,
            edition = edition,
            roomCanonicalId = roomCanonicalId,
            roomOpen = roomOpen
        )
        return RoomPlayLauncher.handle(
            request = request,
            library = roomVariantLibrary,
            startPlayer = { effectiveRequest, guestRoomId ->
                val uri = runCatching { Uri.parse(effectiveRequest.url) }.getOrNull() ?: return@handle
                val current = effectiveRequest.watchKey ?: effectiveRequest.watchKeys.firstOrNull()
                startActivity(Intent(this, PlayerActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP) // a second tap reuses the running player instead of stacking another
                    putExtra(PlayerActivity.EXTRA_URL, uri.toString())
                    putExtra(PlayerActivity.EXTRA_TITLE, effectiveRequest.title.ifBlank { tr("main.video") })
                    effectiveRequest.canonicalId?.let { putExtra(ru.suslikovanora.media.player.PlayerExtras.CANONICAL_ID, it) }
                    effectiveRequest.playlistRequest?.let { putExtra(ru.suslikovanora.media.player.PlayerExtras.PLAYLIST_REQUEST, it) }
                    putExtra(ru.suslikovanora.media.player.PlayerExtras.SERIES, effectiveRequest.series)
                    if (effectiveRequest.subUrls.isNotEmpty()) putStringArrayListExtra(PlayerActivity.EXTRA_SUB_URLS, ArrayList(effectiveRequest.subUrls))
                    if (effectiveRequest.watchKeys.isNotEmpty()) putStringArrayListExtra(PlayerActivity.EXTRA_WATCH_KEYS, ArrayList(effectiveRequest.watchKeys))
                    putExtra(ru.suslikovanora.media.player.PlayerExtras.WATCH_KEY, current)
                    if (effectiveRequest.audioUrls.isNotEmpty()) putStringArrayListExtra(PlayerActivity.EXTRA_AUDIO_URLS, ArrayList(effectiveRequest.audioUrls))
                    putExtra(PlayerActivity.EXTRA_FROM_START, effectiveRequest.fromStart)
                    effectiveRequest.episodeSides?.let { putExtra(PlayerActivity.EXTRA_EPISODE_SIDES, it) }
                    putExtra(ru.suslikovanora.media.player.PlayerExtras.COLLECTION, effectiveRequest.collection)
                    effectiveRequest.markers?.let { putExtra(ru.suslikovanora.media.player.PlayerExtras.MARKERS, it) }
                    putStringArrayListExtra(ru.suslikovanora.media.player.PlayerExtras.ROOM_TITLES, ArrayList(effectiveRequest.roomTitles))
                    putExtra(ru.suslikovanora.media.player.PlayerExtras.START_MS, effectiveRequest.startMs ?: -1L)
                    if (guestRoomId != null) {
                        putExtra(ru.suslikovanora.media.player.PlayerExtras.GUEST_ROOM, guestRoomId)
                    }
                    if (effectiveRequest.variants.isNotEmpty()) {
                        val arr = org.json.JSONArray()
                        for (v in effectiveRequest.variants) {
                            arr.put(org.json.JSONObject().apply {
                                put("key", v.key)
                                put("label", v.label)
                                put("quality", v.quality)
                                put("audio", v.audio)
                                put("bitrate", v.bitrate)
                                put("offset_ms", v.offsetMs)
                                put("score", v.score)
                                if (v.hardwareFlags.isNotEmpty()) {
                                    val hf = org.json.JSONArray()
                                    for (f in v.hardwareFlags) hf.put(f)
                                    put("hardware_flags", hf)
                                }
                            })
                        }
                        putExtra(ru.suslikovanora.media.player.PlayerExtras.VARIANTS, arr.toString())
                    }
                })
            },
            onInvalidUrl = { Toast.makeText(this, tr("main.nepodderzhivaemaya_ssylka"), Toast.LENGTH_SHORT).show() },
            defaultTitle = tr("main.video")
        )
    }

    override fun onStart() {
        super.onStart()
        Foreground.visible.value = true
        LibraryStore.acquireEvents(store)
    }
    override fun onStop() {
        stoppedAt = android.os.SystemClock.elapsedRealtime()
        Foreground.visible.value = false
        LibraryStore.releaseEvents(store)
        runCatching { CookieManager.getInstance().flush() } // login saved for sure before the app may be killed
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (stoppedAt > 0L && android.os.SystemClock.elapsedRealtime() - stoppedAt > 5 * 60_000L &&
            store.authenticated == true && store.profile != null
        ) uiScope.launch { store.checkSession() }
        stoppedAt = 0L
        store.bumpWatch() // the player may have saved new progress
        ru.suslikovanora.media.library.CloudSync.kick() // and it goes to the account; others' progress comes back
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString(KEY_TAB, tab.name)
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {
        uiScope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val KEY_TAB = "tab"
    }
}
