package ru.suslikovanora.media.library

import ru.suslikovanora.media.core.LibraryItem
import ru.suslikovanora.media.core.party.PartyFileRef
import ru.suslikovanora.media.party.Party
import ru.suslikovanora.media.player.RoomVariantCoordinator
import ru.suslikovanora.media.player.RoomVariantLibrary

/** Expected room state captured when opening the current room film via «Смотреть вместе». */
data class RoomFilmOpenContext(
    val roomId: String,
    val roomFileKey: String
)

/** Outcome of launching playback through [RoomPlayLauncher]. */
sealed class RoomLaunchResult {
    data class Launched(val request: PlayRequest, val guestRoomId: String?) : RoomLaunchResult()
    data object InvalidUrl : RoomLaunchResult()
    data object StaleRoomContext : RoomLaunchResult()
    data object RoomFilmMismatch : RoomLaunchResult()
}

/**
 * Shared production launch path for MainActivity and JVM unit tests.
 * Validates the expected room context and confirms film identity/edition using the same rules
 * as [RoomVariantCoordinator.baseMatchesRoomFile] before starting playback or publishing a film.
 */
internal object RoomPlayLauncher {
    fun captureCurrentRoomContext(): RoomFilmOpenContext? {
        val roomId = Party.roomId ?: return null
        val fileKey = Party.file?.key ?: return null
        return RoomFilmOpenContext(roomId, fileKey)
    }

    fun isCurrent(context: RoomFilmOpenContext): Boolean =
        Party.inRoom && Party.roomId == context.roomId && Party.file?.key == context.roomFileKey

    fun currentRoomStartMs(context: RoomFilmOpenContext): Long =
        if (isCurrent(context)) Party.targetMs() else 0L

    /**
     * Production async «Смотреть вместе» flow:
     * 1. Captures [RoomFilmOpenContext] and resolves a local target via [roomPlayTarget].
     * 2. Awaits asynchronous link preparation ([prepareLinks]).
     * 3. Re-checks room ID, room file key, and identity/edition rules inside [handle].
     */
    suspend fun openRoomFilm(
        items: List<LibraryItem>,
        roomFile: PartyFileRef,
        library: RoomVariantLibrary,
        prepareLinks: suspend (PlayTarget) -> String?,
        buildRequest: (target: PlayTarget, url: String, startMs: Long, context: RoomFilmOpenContext) -> PlayRequest,
        startPlayer: (request: PlayRequest, guestRoomId: String?) -> Unit,
        onInvalidUrl: () -> Unit = {},
        defaultTitle: String = "Видео"
    ): RoomLaunchResult? {
        val ctx = captureCurrentRoomContext() ?: return null
        if (ctx.roomFileKey != roomFile.key) return RoomLaunchResult.StaleRoomContext
        val target = roomPlayTarget(items, roomFile, library) ?: return null
        if (Party.isGuest) Party.acknowledgeFilm(ctx.roomFileKey)
        val url = prepareLinks(target) ?: return null
        if (!isCurrent(ctx)) return RoomLaunchResult.StaleRoomContext
        val request = buildRequest(target, url, Party.targetMs(), ctx)
        return handle(request, library, startPlayer, onInvalidUrl, defaultTitle)
    }

    fun handle(
        request: PlayRequest,
        library: RoomVariantLibrary,
        startPlayer: (request: PlayRequest, guestRoomId: String?) -> Unit,
        onInvalidUrl: () -> Unit = {},
        defaultTitle: String = "Видео"
    ): RoomLaunchResult {
        val current = request.watchKey ?: request.watchKeys.firstOrNull()
        if (urlScheme(request.url) !in listOf("http", "https")) {
            onInvalidUrl()
            return RoomLaunchResult.InvalidUrl
        }
        val coordinator = RoomVariantCoordinator(library)
        val roomOpen = request.roomOpen
        val effectiveRequest = if (roomOpen != null) {
            if (!isCurrent(roomOpen)) return RoomLaunchResult.StaleRoomContext
            val matchesRoom = current != null && coordinator.baseMatchesRoomFile(
                current, request.canonicalId, request.variants
            )
            if (!matchesRoom) return RoomLaunchResult.RoomFilmMismatch
            Party.startCurrentFilm(current)
            request.copy(startMs = Party.targetMs())
        } else {
            current?.let { key ->
                val matchesRoom = request.startMs != null && coordinator.baseMatchesRoomFile(
                    key, request.canonicalId, request.variants
                )
                if (Party.isHost && !matchesRoom) {
                    Party.putFilm(
                        PartyFileRef(
                            key,
                            request.roomTitles.getOrNull(request.watchKeys.indexOf(key)) ?: request.title.ifBlank { defaultTitle },
                            canonicalId = request.roomCanonicalId,
                            edition = request.edition,
                            variants = request.variants
                        )
                    )
                }
            }
            request
        }
        val guestRoomId = if (effectiveRequest.startMs != null && Party.isGuest) Party.roomId else null
        startPlayer(effectiveRequest, guestRoomId)
        return RoomLaunchResult.Launched(effectiveRequest, guestRoomId)
    }

    private fun urlScheme(url: String): String? {
        val colon = url.indexOf(':')
        if (colon <= 0) return null
        val scheme = url.substring(0, colon)
        return if (scheme.all { it.isLetterOrDigit() || it == '+' || it == '-' || it == '.' }) {
            scheme.lowercase()
        } else {
            null
        }
    }
}
