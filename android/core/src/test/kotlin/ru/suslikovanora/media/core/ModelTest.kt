package ru.suslikovanora.media.core

import org.json.JSONArray
import org.json.JSONObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ModelTest {

    @Test
    fun desktopGroupingCombinesMovieCutsButKeepsPlaybackEditionsAndRemakesDistinct() {
        fun release(id: Long, name: String, year: Int, edition: String, kind: String = "movie"): Magnet {
            val files = if (kind == "series") listOf(file(0, "Echo.Show.S01E01.mkv"), file(1, "Echo.Show.S01E02.mkv"))
                else listOf(file(0, "$name.mkv"))
            return Magnet(id, name, "Ready", 4, 0, 0, files, true,
                aiTitle = AiTitle("Echo Title", null, "", 0, "accepted", kind = kind, year = year, edition = edition))
        }
        val items = prepareItems(listOf(
            release(1, "Echo Title 1982 Directors Cut", 1982, "default"),
            release(2, "Echo Title 1982 1080p", 1982, "default"),
            release(3, "Echo Title 2049 2017", 2017, "default"),
            release(4, "Echo Show S01", 2017, "extended", "series"),
            release(5, "Echo Show S01", 2017, "theatrical", "series")
        ))
        val poster: (LibraryItem) -> String? = { if (it.m.id == 3L) "/remake.jpg" else "/shared.jpg" }
        val (shown, groups) = groupVersions(items, VersionGrouping.AllMovieEditions, poster)
        assertEquals(listOf(1L, 3L, 4L, 5L), shown.map { it.m.id })
        assertEquals(setOf(1L, 2L), groups.getValue(1L).map { it.m.id }.toSet())
        assertEquals(shown, groupVersions(items, VersionGrouping.AllMovieEditions).first)
        assertEquals(items, groupVersions(items, poster).first)
    }

    @Test
    fun desktopTitleCleanupDistinguishesFranchiseNumbersFromReleaseYears() {
        assertEquals("Blade Runner 2049", cleanTitle("Blade.Runner.2049.2017.2160p.mkv"))
        assertEquals(2017, extractYear("Blade.Runner.2049.2017.2160p.mkv"))
        assertEquals("Blade Runner 2099", cleanTitle("Blade.Runner.2099"))
        assertNull(extractYear("Blade.Runner.2099"))
        assertEquals("2012", cleanTitle("2012 (2009)"))
        assertNull(extractYear("2012.mkv"))
    }

    @Test
    fun desktopAnimeUsesTheFirstKnownLanguageBeforeReleaseNameHints() {
        val magnet = Magnet(1, "[SubsPlease] Example", "Ready", 4, 0, 0, emptyList(), true)
        val item = prepareItems(listOf(magnet)).single().copy(posterQueries = listOf("Exact title", "General title"))
        val legacy = posterGenre("1")
        val anime = posterGenre(posterGenreCode(true, " JA "))
        val cartoon = posterGenre(posterGenreCode(true, "en"))
        assertEquals(PosterGenre.Animation, legacy)
        assertEquals(PosterGenre.Animation, posterGenre(posterGenreCode(true, null)))
        assertEquals(PosterGenre.Anime, anime)
        assertEquals(PosterGenre.Cartoon, cartoon)
        assertEquals(PosterGenre.Other, posterGenre(posterGenreCode(false, "ja")))
        assertEquals(anime, itemGenre(item) { if (it == "exact title") legacy else anime })
        assertEquals(cartoon, itemGenre(item) { if (it == "exact title") cartoon else anime })
        assertTrue(isAnime(item, legacy))
        assertFalse(isAnime(item, cartoon))
        assertTrue(isAnime(item.copy(m = magnet.copy(name = "Example"), baseTitle = "Example"), anime))
    }

    // -------------------------------------------------------------------------
    // 1. parseLibrary & Magnet model
    // -------------------------------------------------------------------------

    @Test
    fun parseLibraryEmptyOrInvalidJson() {
        assertEquals(emptyList(), parseLibrary(JSONObject()))
        assertEquals(emptyList(), parseLibrary(JSONObject("""{"magnets": []}""")))
        assertEquals(emptyList(), parseLibrary(JSONObject("""{"magnets": "not-an-array"}""")))
    }

    @Test
    fun parseLibraryValidMagnetsAndFiles() {
        val json = JSONObject("""
        {
          "magnets": [
            {
              "id": 101,
              "name": "Interstellar.2014.1080p",
              "status": "Downloading",
              "statusCode": 2,
              "size": 10000000,
              "downloaded": 5000000,
              "canRemove": false,
              "favorite": true,
              "mine": true,
              "files": [
                {
                  "name": "Interstellar.mkv",
                  "path": "Interstellar/Interstellar.mkv",
                  "type": "file",
                  "size": 9500000,
                  "sourceLink": "https://alldebrid.com/f/xyz"
                },
                {
                  "name": "Subs",
                  "path": "Interstellar/Subs",
                  "type": "folder",
                  "size": 0,
                  "sourceLink": ""
                },
                {
                  "name": "insecure.srt",
                  "path": "Interstellar/Subs/insecure.srt",
                  "type": "file",
                  "size": 5000,
                  "sourceLink": "http://insecure.test/file.srt"
                }
              ]
            },
            {
              "id": 102,
              "name": "",
              "status": "",
              "statusCode": 4
            }
          ]
        }
        """.trimIndent())

        val list = parseLibrary(json)
        assertEquals(2, list.size)

        val m1 = list[0]
        assertEquals(101L, m1.id)
        assertEquals("Interstellar.2014.1080p", m1.name)
        assertEquals("Downloading", m1.status)
        assertEquals(2, m1.statusCode)
        assertEquals(10000000L, m1.size)
        assertEquals(5000000L, m1.downloaded)
        assertFalse(m1.canRemove)
        assertTrue(m1.favorite)
        assertTrue(m1.mine)
        assertFalse(m1.ready)
        assertTrue(m1.downloading)
        assertFalse(m1.failed)
        assertEquals(0.5f, m1.progress, 0.0001f)

        assertEquals(3, m1.files.size)
        assertEquals(0, m1.files[0].index)
        assertEquals("Interstellar.mkv", m1.files[0].name)
        assertEquals("Interstellar/Interstellar.mkv", m1.files[0].path)
        assertFalse(m1.files[0].isFolder)
        assertEquals("https://alldebrid.com/f/xyz", m1.files[0].link)

        assertTrue(m1.files[1].isFolder)
        assertNull(m1.files[1].link)

        // http links are rejected: must start with https://
        assertNull(m1.files[2].link)

        // Fallback name when blank
        val m2 = list[1]
        assertEquals("Magnet 102", m2.name)
        assertTrue(m2.ready)
        assertFalse(m2.downloading)
        assertEquals(0f, m2.progress)
        assertTrue(m2.canRemove) // default true
        assertFalse(m2.favorite) // default false
        assertFalse(m2.mine)
    }

    @Test
    fun magnetStatesAndProgress() {
        val readyMagnet = Magnet(1, "Ready", "Ready", 4, 100, 100, emptyList(), true)
        assertTrue(readyMagnet.ready)
        assertFalse(readyMagnet.downloading)
        assertFalse(readyMagnet.failed)
        assertEquals(1.0f, readyMagnet.progress)

        val failedMagnet = Magnet(2, "Failed", "Error", 5, 100, 10, emptyList(), true)
        assertFalse(failedMagnet.ready)
        assertFalse(failedMagnet.downloading)
        assertTrue(failedMagnet.failed)

        val zeroSizeMagnet = Magnet(3, "Zero", "Init", 1, 0, 0, emptyList(), true)
        assertEquals(0f, zeroSizeMagnet.progress)

        val overDownloadedMagnet = Magnet(4, "Over", "Downloading", 2, 100, 150, emptyList(), true)
        assertEquals(1.0f, overDownloadedMagnet.progress)
    }

    // -------------------------------------------------------------------------
    // 2. cleanTitle
    // -------------------------------------------------------------------------

    @Test
    fun cleanTitleStripsReleaseTagsAndYears() {
        assertEquals("Inception", cleanTitle("Inception.2010.1080p.BluRay.x264-SPARKS.mkv"))
        assertEquals("Breaking Bad", cleanTitle("Breaking.Bad.S01.1080p.NF.WEB-DL.DDP5.1.H.264-NTb"))
        assertEquals("Dune Part Two", cleanTitle("Dune.Part.Two.2024.2160p.UHD.Remux.HEVC.DV.HDR10+.mkv"))
        assertEquals("The Matrix", cleanTitle("The Matrix (1999) [BDRip 720p]"))
        assertEquals("Movie Title", cleanTitle("Movie_Title_2021_Proper_Repack"))
        assertEquals("Severance", cleanTitle("Severance.S01E01.480p.WEBRip.x264.mp4"))
    }

    @Test
    fun cleanTitleEdgeCases() {
        assertEquals("Untitled", cleanTitle(""))
        assertEquals("Untitled", cleanTitle("   "))
        // If everything was stripped by tags, fallback restores name with dots replaced by spaces
        val onlyTag = cleanTitle("1080p")
        assertTrue(onlyTag.isNotEmpty())
    }

    // -------------------------------------------------------------------------
    // 3. formatBytes & statusRu
    // -------------------------------------------------------------------------

    @Test
    fun formatBytesFormatting() {
        assertEquals("—", formatBytes(0))
        assertEquals("—", formatBytes(-100))
        assertEquals("512 B", formatBytes(512))
        assertEquals("1.0 KB", formatBytes(1024))
        assertEquals("1.5 KB", formatBytes(1536))
        assertEquals("10.0 MB", formatBytes(10L * 1024 * 1024))
        assertEquals("4.2 GB", formatBytes((4.2 * 1024 * 1024 * 1024).toLong()))
        assertEquals("1.5 TB", formatBytes((1.5 * 1024 * 1024 * 1024 * 1024).toLong()))
    }

    @Test
    fun statusRuMapping() {
        fun makeM(code: Int, status: String) = Magnet(1, "Test", status, code, 0, 0, emptyList(), true)
        assertEquals("Готово", statusRu(makeM(4, "Uploading")))
        assertEquals("Загрузка", statusRu(makeM(2, "Downloading")))
        assertEquals("Загрузка", statusRu(makeM(2, "downloading")))
        assertEquals("Обработка", statusRu(makeM(1, "")))
        assertEquals("Обработка", statusRu(makeM(1, "   ")))
        assertEquals("Ошибка", statusRu(makeM(5, "")))
        assertEquals("Bad Torrent", statusRu(makeM(5, "Bad Torrent")))
        assertEquals("Queued", statusRu(makeM(1, "Queued")))
    }

    // -------------------------------------------------------------------------
    // 4. mainVideo & Playable detection
    // -------------------------------------------------------------------------

    private fun file(idx: Int, path: String, sizeMb: Long = 1000, link: String = "https://host/f/$idx"): MFile =
        MFile(idx, path.substringAfterLast('/'), path, false, sizeMb * 1024 * 1024, link)

    @Test
    fun mainVideoSelectsLargestAndIgnoresIso() {
        val m = Magnet(1, "Film", "Готово", 4, 0, 0, listOf(
            file(0, "Film.sample.mkv", 50),
            file(1, "Film.iso", 8000),
            file(2, "Film.mkv", 4000)
        ), true)
        val main = mainVideo(m)
        assertNotNull(main)
        assertEquals("Film.mkv", main.name)

        // When only .iso is available, fallback to .iso
        val isoOnly = Magnet(2, "Iso", "Готово", 4, 0, 0, listOf(file(0, "Disc.iso", 4000)), true)
        assertEquals("Disc.iso", mainVideo(isoOnly)?.name)

        // No video files
        val noVid = Magnet(3, "Doc", "Готово", 4, 0, 0, listOf(file(0, "readme.txt", 1)), true)
        assertNull(mainVideo(noVid))
    }

    @Test
    fun discImageByNameOrMirrorUrl() {
        assertTrue(isDiscImage("Film/BD/Disc.ISO"))
        assertTrue(isDiscImage("https://host/api/file/proxy/Disc.iso?link=x&exp=1&sig=y"))
        assertFalse(isDiscImage("Film.mkv"))
        assertFalse(isDiscImage("https://host/api/file/proxy/Film.mkv?link=https%3A%2F%2Fa%2FDisc.iso"))
        assertFalse(isDiscImage("Film.iso.mkv"))
    }

    @Test
    fun buildPlayableSingleMovie() {
        val m = Magnet(1, "Avatar", "Готово", 4, 0, 0, listOf(
            file(0, "Avatar.sample.mkv", 30),
            file(1, "Avatar.mkv", 8000)
        ), true)
        val playable = buildPlayable(m)
        assertIs<Playable.Movie>(playable)
        assertEquals("Avatar.mkv", playable.file.name)
    }

    @Test
    fun buildPlayableSeriesByDirectoryStructure() {
        val m = Magnet(1, "Breaking Bad", "Готово", 4, 0, 0, listOf(
            file(0, "Breaking Bad/Season 1/ep01.mkv", 1000),
            file(1, "Breaking Bad/Season 1/ep02.mkv", 1000),
            file(2, "Breaking Bad/Season 1/ep10.mkv", 1000),
            file(3, "Breaking Bad/Season 2/ep01.mkv", 1000)
        ), true)

        val playable = buildPlayable(m)
        assertIs<Playable.Series>(playable)
        assertEquals(2, playable.seasons.size)

        val s1 = playable.seasons[0]
        assertEquals(1, s1.season)
        assertEquals(3, s1.items.size)
        // Natural sort check: ep01, ep02, ep10
        assertEquals("ep01.mkv", s1.items[0].file.name)
        assertEquals(1, s1.items[0].episode)
        assertEquals("ep02.mkv", s1.items[1].file.name)
        assertEquals(2, s1.items[1].episode)
        assertEquals("ep10.mkv", s1.items[2].file.name)
        assertEquals(3, s1.items[2].episode)

        val s2 = playable.seasons[1]
        assertEquals(2, s2.season)
        assertEquals(1, s2.items.size)
        assertEquals("ep01.mkv", s2.items[0].file.name)
    }

    @Test
    fun buildPlayableSeriesByRussianSeasonDirectory() {
        val m = Magnet(1, "Чернобыль", "Готово", 4, 0, 0, listOf(
            file(0, "Чернобыль/Сезон 1/01.mkv", 1000),
            file(1, "Чернобыль/Сезон 1/02.mkv", 1000)
        ), true)

        val playable = buildPlayable(m)
        assertIs<Playable.Series>(playable)
        assertEquals(1, playable.seasons.size)
        assertEquals(1, playable.seasons[0].season)
        assertEquals(2, playable.seasons[0].items.size)
    }

    @Test
    fun buildPlayableSeriesByFilenamePattern() {
        // Files flat in one folder or without Season dirs: SxxEyy, 1x02, etc.
        val m = Magnet(1, "Sherlock", "Готово", 4, 0, 0, listOf(
            file(0, "Sherlock.S01E01.mkv", 1500),
            file(1, "Sherlock.S01E02.mkv", 1500),
            file(2, "Sherlock.1x03.mkv", 1500)
        ), true)

        val playable = buildPlayable(m)
        assertIs<Playable.Series>(playable)
        assertEquals(1, playable.seasons.size)
        assertEquals(3, playable.seasons[0].items.size)
        assertEquals(1, playable.seasons[0].items[0].episode)
        assertEquals(2, playable.seasons[0].items[1].episode)
        assertEquals(3, playable.seasons[0].items[2].episode)
    }

    @Test
    fun buildPlayableIgnoresSampleFiles() {
        val m = Magnet(1, "Movie with samples", "Готово", 4, 0, 0, listOf(
            file(0, "sample/sample.mkv", 50),
            file(1, "movie.sample.avi", 50),
            file(2, "movie.mkv", 2000)
        ), true)

        val playable = buildPlayable(m)
        assertIs<Playable.Movie>(playable)
        assertEquals("movie.mkv", playable.file.name)
    }

    @Test
    fun buildPlayableFilmCollection() {
        // Trilogy: multiple large files (>300 MB, each >= 1/4 of max), no season/episode marks
        val m = Magnet(1, "Lord of the Rings Trilogy", "Готово", 4, 0, 0, listOf(
            file(0, "1.The.Fellowship.of.the.Ring.2001.1080p.mkv", 8000),
            file(1, "2.The.Two.Towers.2002.1080p.mkv", 8200),
            file(2, "3.The.Return.of.the.King.2003.1080p.mkv", 9000),
            file(3, "Extras/featurette.mkv", 500) // should be filtered out by EXTRAS
        ), true)

        val playable = buildPlayable(m)
        assertIs<Playable.Series>(playable)
        assertEquals(1, playable.seasons.size)
        val films = playable.seasons[0].items
        assertEquals(3, films.size)
        assertEquals("1 The Fellowship of the Ring", films[0].title)
        assertEquals("2 The Two Towers", films[1].title)
        assertEquals("3 The Return of the King", films[2].title)
    }

    @Test
    fun buildPlayableBlurayDirectoriesNotTreatedAsCollection() {
        // Blu-ray BDMV/STREAM files must not be mistaken for a collection of films
        val m = Magnet(1, "Blu-ray Disc", "Готово", 4, 0, 0, listOf(
            file(0, "BDMV/STREAM/00001.m2ts", 20000),
            file(1, "BDMV/STREAM/00002.m2ts", 15000)
        ), true)

        val playable = buildPlayable(m)
        // Should fall back to single Movie (the largest file)
        assertIs<Playable.Movie>(playable)
        assertEquals("00001.m2ts", playable.file.name)
    }

    @Test
    fun buildPlayableNoVideosReturnsNone() {
        val m = Magnet(1, "Music Album", "Готово", 4, 0, 0, listOf(
            file(0, "song1.flac", 30),
            file(1, "song2.flac", 30)
        ), true)
        assertEquals(Playable.None, buildPlayable(m))
    }

    // -------------------------------------------------------------------------
    // 5. episodeLabel
    // -------------------------------------------------------------------------

    @Test
    fun episodeLabelFormatting() {
        val f = file(0, "ep.mkv")
        val s1 = Season(1, listOf(Episode(1, 2, f)))
        assertEquals("Breaking Bad · S01E02", episodeLabel("Breaking Bad", s1, s1.items[0]))

        val s0 = Season(0, listOf(Episode(0, 1, f)))
        assertEquals("Doctor Who · Спец.E01", episodeLabel("Doctor Who", s0, s0.items[0]))

        // Film collection with custom title
        val sCol = Season(1, listOf(Episode(1, 1, f, title = "Alien 1")))
        assertEquals("Alien 1", episodeLabel("Alien Collection", sCol, sCol.items[0]))
    }

    // -------------------------------------------------------------------------
    // 6. subtitlesFor & externalAudioFor
    // -------------------------------------------------------------------------

    @Test
    fun subtitlesMatchedByNameAndFolder() {
        val vid1 = file(0, "Series/S01/Episode.01.1080p.mkv")
        val vid2 = file(1, "Series/S01/Episode.02.1080p.mkv")
        val sub1Rus = file(2, "Series/S01/Episode.01.1080p.rus.srt")
        val sub1Eng = file(3, "Series/S01/Episode.01.1080p.eng.ass")
        val sub2Rus = file(4, "Series/S01/Subs/Episode.02.1080p.srt")
        val orphanSub = file(5, "Series/S01/other.srt")

        val m = Magnet(1, "Series", "Готово", 4, 0, 0, listOf(vid1, vid2, sub1Rus, sub1Eng, sub2Rus, orphanSub), true)

        val s1 = subtitlesFor(m, vid1)
        assertEquals(listOf(sub1Rus, sub1Eng), s1)

        val s2 = subtitlesFor(m, vid2)
        assertEquals(listOf(sub2Rus), s2)
    }

    @Test
    fun subtitlesForSingleVideoAcceptsAnyNearOrInTorrent() {
        val vid = file(0, "Movie/Movie.mkv")
        val sub1 = file(1, "Movie/Subs/rus.srt")
        val sub2 = file(2, "Movie/eng.vtt")
        val m = Magnet(1, "Movie", "Готово", 4, 0, 0, listOf(vid, sub1, sub2), true)

        val subs = subtitlesFor(m, vid)
        assertEquals(2, subs.size)
    }

    @Test
    fun externalAudioForMatchedByName() {
        val vid1 = file(0, "Anime/Ep01.mkv")
        val vid2 = file(1, "Anime/Ep02.mkv")
        val aud1 = file(2, "Anime/Audio/Ep01.rus.mka")
        val aud2 = file(3, "Anime/Audio/Ep02.rus.mka")

        val m = Magnet(1, "Anime", "Готово", 4, 0, 0, listOf(vid1, vid2, aud1, aud2), true)

        assertEquals(listOf(aud1), externalAudioFor(m, vid1))
        assertEquals(listOf(aud2), externalAudioFor(m, vid2))
    }

    @Test
    fun episodeOneDoesNotTakeEpisodeTensFiles() {
        val e1 = file(0, "Show/Show.S01E1.mkv")
        val e10 = file(1, "Show/Show.S01E10.mkv")
        val sub1 = file(2, "Show/Show.S01E1.rus.srt")
        val sub10 = file(3, "Show/Show.S01E10.rus.srt")
        val aud1 = file(4, "Show/Show.S01E1_rus.mka")
        val aud10 = file(5, "Show/Show.S01E10.mka")
        val m = Magnet(1, "Show", "Готово", 4, 0, 0, listOf(e1, e10, sub1, sub10, aud1, aud10), true)

        assertEquals(listOf(sub1), subtitlesFor(m, e1))
        assertEquals(listOf(sub10), subtitlesFor(m, e10))
        assertEquals(listOf(aud1), externalAudioFor(m, e1))
        assertEquals(listOf(aud10), externalAudioFor(m, e10))
    }

    @Test
    fun externalAudioSingleVideoFallback() {
        val vid = file(0, "Film/Film.mkv")
        val dub = file(1, "Film/Dub.ac3")
        val m = Magnet(1, "Film", "Готово", 4, 0, 0, listOf(vid, dub), true)

        assertEquals(listOf(dub), externalAudioFor(m, vid))
    }

    // -------------------------------------------------------------------------
    // 7. WatchInfo and watchKey
    // -------------------------------------------------------------------------

    @Test
    fun watchKeyConstruction() {
        val f = file(5, "folder/movie.mkv")
        assertEquals("42|folder/movie.mkv", watchKey(42, f))
    }

    @Test
    fun watchInfoProgressAndWatchedThreshold() {
        val w1 = WatchInfo(pos = 50_000, len = 100_000, at = 123456789)
        assertEquals(0.5f, w1.fraction, 0.0001f)
        assertFalse(w1.watched)

        // Watched is triggered when pos >= len - 15_000
        val wWatched = WatchInfo(pos = 85_000, len = 100_000, at = 123456789)
        assertTrue(wWatched.watched)

        val wNearEnd = WatchInfo(pos = 99_000, len = 100_000, at = 123456789)
        assertTrue(wNearEnd.watched)

        // Zero length safety
        val wZero = WatchInfo(pos = 0, len = 0, at = 0)
        assertEquals(0f, wZero.fraction)
        assertFalse(wZero.watched)
    }

    // -------------------------------------------------------------------------
    // 8. prepareItems
    // -------------------------------------------------------------------------

    @Test
    fun prepareItemsComputesTileData() {
        val m = Magnet(10, "Inception.2010.1080p", "Готово", 4, 5000, 5000, listOf(
            file(0, "Inception.mkv", 4000)
        ), true)

        val items = prepareItems(listOf(m))
        assertEquals(1, items.size)
        val item = items[0]
        assertEquals("Inception", item.baseTitle)
        assertIs<Playable.Movie>(item.playable)
        assertTrue(item.posterQueries.contains("Inception"))
        assertTrue("inception" in item.searchText)
        assertTrue("inception.mkv" in item.searchText)
    }

    // -------------------------------------------------------------------------
    // AI title (server services/aititle.js): parsed, used for grouping only once accepted
    // -------------------------------------------------------------------------

    private fun aiLibrary(status: String) = JSONObject("""
        {
          "aiTitleReadyAt": 1700000000000,
          "magnets": [
            { "id": 1, "name": "Тачки 2 (2011) BDRip", "statusCode": 4,
              "files": [ { "name": "Cars.2.mkv", "path": "Cars.2.mkv", "type": "file", "size": 4000, "sourceLink": "https://host/1" } ] },
            { "id": 2, "name": "Cars.Two.2011.720p", "statusCode": 4, "canAiTitle": true,
              "aiTitle": { "base": " Тачки 2 ", "season": null, "source": "ai", "model": "gemini-3.5-flash-lite", "at": 5, "status": "$status" },
              "files": [ { "name": "Cars2.mkv", "path": "Cars2.mkv", "type": "file", "size": 2000, "sourceLink": "https://host/2" } ] }
          ]
        }
    """.trimIndent())

    @Test
    fun parseLibraryAiTitle() {
        val json = aiLibrary("suggested")
        val list = parseLibrary(json)
        assertNull(list[0].aiTitle)
        assertFalse(list[0].canAiTitle)
        assertEquals(AiTitle("Тачки 2", null, "gemini-3.5-flash-lite", 5L, "suggested"), list[1].aiTitle)
        assertTrue(list[1].canAiTitle)
        assertFalse(list[1].aiTitle!!.accepted)
        assertEquals(1700000000000L, aiTitleReadyAt(json))
        assertEquals(0L, aiTitleReadyAt(JSONObject()))
        val season = parseLibrary(JSONObject("""{"magnets":[{"id":3,"name":"S","aiTitle":{"base":"Тед Лассо","season":2,"status":"accepted"}}]}"""))
        assertEquals(2, season[0].aiTitle?.season)
        assertTrue(season[0].aiTitle!!.accepted)
        val bad = parseLibrary(JSONObject("""{"magnets":[{"id":4,"name":"S","aiTitle":{"base":"X","status":"weird"}}]}"""))
        assertNull(bad[0].aiTitle)
    }

    @Test
    fun groupVersionsUsesOnlyAcceptedAiTitle() {
        val accepted = prepareItems(parseLibrary(aiLibrary("accepted")))
        assertEquals("Тачки 2", accepted[1].baseTitle)
        val (shown, versions) = groupVersions(accepted)
        assertEquals(listOf(1L), shown.map { it.m.id })
        assertEquals(setOf(1L, 2L), versions[1L]?.map { it.m.id }?.toSet())
        for (status in listOf("suggested", "rejected", "none")) {
            val items = prepareItems(parseLibrary(aiLibrary(status)))
            assertEquals(cleanTitle(items[1].m.name), items[1].baseTitle)
            assertEquals(listOf(1L, 2L), groupVersions(items).first.map { it.m.id }, status)
        }
    }

    @Test
    fun acceptedAiTitleNamesTheTileAndItsPoster() {
        val items = prepareItems(parseLibrary(aiLibrary("accepted")))
        assertEquals("Тачки 2", items[1].baseTitle)
        assertEquals(listOf("Тачки 2 (2011)", "Тачки 2"), items[1].posterQueries.take(2))
        val suggested = prepareItems(parseLibrary(aiLibrary("suggested")))[1]
        assertTrue(suggested.baseTitle != "Тачки 2" || suggested.m.name.contains("Тачки"))
        // «Принять» и «Отклонить» без новой загрузки медиатеки
        val accepted = suggested.withAiTitle(suggested.m.aiTitle!!.copy(status = "accepted"))
        assertEquals("Тачки 2", accepted.baseTitle)
        assertEquals(listOf("Тачки 2 (2011)", "Тачки 2"), accepted.posterQueries.take(2))
        val rejected = accepted.withAiTitle(accepted.m.aiTitle!!.copy(status = "rejected"))
        assertEquals(cleanTitle(suggested.m.name), rejected.baseTitle)
        assertEquals(suggested.playable, rejected.playable)
    }

    // AI kind and season over what the files say (applyAiTitle)
    private fun aiFile(i: Int, path: String, mb: Long) = MFile(i, path.substringAfterLast('/'), path, false, mb * 1024 * 1024, "https://host/$i")
    private fun aiMagnet(files: List<MFile>, kind: String?, season: Int?, status: String = "accepted") =
        Magnet(1, "Show", "Ready", 4, 0, 0, files, true, aiTitle = AiTitle("Show", season, "m", 1, status, kind))

    @Test
    fun acceptedAiKindAndSeasonChangeWhatPlays() {
        val films = listOf(aiFile(0, "Show/Show A.mkv", 1500), aiFile(1, "Show/Show B.mkv", 1500), aiFile(2, "Show/Show C.mkv", 1500))
        // by the files a collection (no episode numbers)
        assertNotNull((buildPlayable(aiMagnet(films, null, null, "none")) as Playable.Series).seasons[0].items[0].title)
        val series = assertIs<Playable.Series>(buildPlayable(aiMagnet(films, "series", 3)))
        assertEquals(3, series.seasons.single().season)
        assertEquals(listOf(1, 2, 3), series.seasons[0].items.map { it.episode })
        assertTrue(series.seasons[0].items.all { it.title == null && it.season == 3 })
        // suggested only: unchanged
        assertNotNull((buildPlayable(aiMagnet(films, "series", 3, "suggested")) as Playable.Series).seasons[0].items[0].title)

        val eps = listOf(aiFile(0, "S/Show.S01E01.mkv", 500), aiFile(1, "S/Show.S01E02.mkv", 500))
        val relabeled = assertIs<Playable.Series>(buildPlayable(aiMagnet(eps, null, 2)))
        assertEquals(listOf(2, 2), relabeled.seasons.single().items.map { it.season })
        assertNotNull((buildPlayable(aiMagnet(eps, "collection", null)) as Playable.Series).seasons[0].items[0].title)

        val movie = assertIs<Playable.Movie>(buildPlayable(aiMagnet(listOf(aiFile(0, "Film.mkv", 4000), aiFile(1, "Film part2.mkv", 3900)), "movie", null)))
        assertEquals("Film.mkv", movie.file.path)

        // two seasons by folders keep their numbers
        val two = listOf(aiFile(0, "Season 1/a.mkv", 500), aiFile(1, "Season 2/b.mkv", 500))
        assertEquals(listOf(1, 2), (buildPlayable(aiMagnet(two, "series", 5)) as Playable.Series).seasons.map { it.season })

        // «Принять» without reloading the library rebuilds what plays
        val item = prepareItems(listOf(aiMagnet(films, "series", 3, "suggested"))).single()
        assertNotNull((item.playable as Playable.Series).seasons[0].items[0].title)
        val accepted = item.withAiTitle(item.m.aiTitle!!.copy(status = "accepted"))
        assertEquals(3, (accepted.playable as Playable.Series).seasons.single().season)
        assertNull((accepted.playable as Playable.Series).seasons[0].items[0].title)
    }

    @Test
    fun parseAiTitleKindAndStale() {
        val a = parseAiTitle(JSONObject("""{"base":"X","season":null,"kind":"collection","status":"suggested","stale":true}"""))!!
        assertEquals("collection", a.kind)
        assertTrue(a.stale)
        assertNull(parseAiTitle(JSONObject("""{"base":"X","kind":"trilogy","status":"suggested"}"""))!!.kind)
    }


    @Test
    fun releaseNameParserMatchesServerFixtures() {
        for (tag in listOf("TSRip", "HDCam", "HD-CAM", "NORDiC", "V2", "AI Upscaled", "MULTI VFF",
            "MULTi VFQ NORDiC V3 AI Upscaled HDCam")) {
            for ((name, title) in listOf(
                "Example 2024 $tag" to "Example",
                "Example.2024.${tag.replace(' ', '.')}.1080p.mkv" to "Example",
                "Example (2024) [$tag]" to "Example",
                "Пример / Example (2024) $tag WEB-DL" to "Пример"
            )) {
                assertEquals(title, cleanTitle(name), name)
                assertEquals(2024, extractYear(name), name)
            }
        }
        val cases = listOf(
            Triple("Солдат (1998. Soldier).mkv", "Солдат", 1998),
            Triple("Убить пересмешника (1962. To Kill a Mockingbird).mkv", "Убить пересмешника", 1962),
            Triple("Гражданин Кейн (1941. Citizen Kane).mkv", "Гражданин Кейн", 1941),
            Triple("Проект X. Дорвались (2012. Project X) [Extended Cut] 1080p.mkv", "Проект X Дорвались Project X", 2012),
            Triple("Хроники (1917 год).mkv", "Хроники 1917 год", null),
            Triple("Example.S01E02.2020-2024.MULTi.VFQ.NORDiC.V3.AI.Upscaled.HDCam", "Example", 2020),
            Triple("Пример / Example / 2024 / MULTI VFF / NORDiC / HDCam", "Пример", 2024),
            Triple("Example (1999) Returns (2024) V2", "Example 1999 Returns", 2024),
            Triple("Nordic Stories V2 (2024)", "Nordic Stories V2", 2024),
            Triple("Example V2.1080p.mkv", "Example V2", null),
            Triple("Example (2024) Nordic Stories", "Example Nordic Stories", 2024),
            Triple("Example 2024 V2 Stories", "Example 2024 V2 Stories", null),
            Triple("Example 2090 NORDiC", "Example 2090 NORDiC", null),
            Triple("[REC].2007.x264.BDRip.mkv", "REC", 2007),
            Triple("[REC] (2007).mkv", "REC", 2007),
            Triple("[Group] [REC] [2007] [1080p].mkv", "REC", 2007),
            Triple("The.Mule.2018.Lic.BDREMUX.2160p.HDR.seleZen.mkv", "The Mule", 2018),
            Triple("Scream.2022.Lic.BDRip.1080p.seleZen.mkv", "Scream", 2022),
            Triple("The.Housemaid.2025.D.BDRip.1080p.seleZen.mkv", "The Housemaid", 2025),
            Triple("Spider-Man.Into.the.Spider-Verse.2018.Local.BDRip.1080p.seleZen.mkv", "Spider-Man Into the Spider-Verse", 2018),
            Triple("The Great Dictator.1940.CC. BDRemux. rutracker.mkv", "The Great Dictator", 1940),
            Triple("Once.Upon.a.Time.in.America.1984.Extended.Cut.Jaskier.mkv", "Once Upon a Time in America", 1984),
            Triple("City Lights.1931.Criterion Collection.BD-Rip.1080p-WiKi.mkv", "City Lights", 1931),
            Triple("Requiem for a Dream.2000.BD.Rip.1080p.mkv", "Requiem for a Dream", 2000),
            Triple("American Beauty.1999.BD.Rip.1080p.mkv", "American Beauty", 1999),
            Triple("Resident.Evil.The.Final.Chapter.2017.Lic.BDRip.1080.ExKinoRay.mkv", "Resident Evil The Final Chapter", 2017),
            Triple("The.Worst.Person.in.the.World.2021.UK.MUBI.BDRemux.1080p-rutracker.mkv", "The Worst Person in the World", 2021),
            Triple("Eternal.Sunshine.of.the.Spotless.Mind.2004.Kino.Lorber.UHD.BDRemux.2160p", "Eternal Sunshine of the Spotless Mind", 2004),
            Triple("When.Harry.Met.Sally.1989.Shout.Factory.BDRemux.1080p", "When Harry Met Sally", 1989),
            Triple("Страх.и.ненависть.в.Лас-Вегасе.Fear.and.Loathing.in.Las.Vegas.1998.Arrow.Films.BDRip-HEVC.1080p", "Страх и ненависть в Лас-Вегасе", 1998),
            Triple("Славные.парни.Goodfellas.1990.25th.Anniversary.BDRip-HEVC.1080p", "Славные парни Goodfellas", 1990),
            Triple("Leon Director's cut - Леон 1994 4К.mkv", "Леон", 1994),
            Triple("Апгрейд. 2018. 1080р. HEVC. 10bit. (1).mkv", "Апгрейд", 2018),
            Triple("LOTR Return of the King Open Matte Hybrid 1080p.mkv", "LOTR Return of the King", null),
            Triple("LOTR Two Towers Open Matte Hybrid 1080p.mkv", "LOTR Two Towers", null),
            Triple("LOTR the Fellowship of the Ring (2001) custom Open Matte Hybrid 1080p.mkv", "LOTR the Fellowship of the Ring", 2001),
            Triple("The Local Hero.1983.BD-Rip.mkv", "The Local Hero", 1983),
            Triple("Open Matte.2024.1080p.mkv", "Open Matte", 2024),
            Triple("Ayda!.S01.2026.WEB-DL.2160p.SDR", "Ayda!", 2026),
            Triple("[Deadmau- RAWS] Cyberpunk.Edgerunners.S01.x264.2022.BDRip.1080p.Deadmauvlad", "Cyberpunk Edgerunners", 2022),
            Triple("U.kraya.bezdny.S01.2024.WEB-DL.1080p", "U kraya bezdny", 2024),
            Triple("Blade.Runner.2099.S01.1080p", "Blade Runner 2099", null),
            Triple("Blade.Runner.2099.S01.2026.1080p", "Blade Runner 2099", 2026),
            Triple("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD5 | IMAX Edition | Custom", "Миссия невыполнима: Последствия", 2018),
            Triple("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD9+DVD5 | IMAX Edition | Custom", "Миссия невыполнима: Последствия", 2018),
            Triple("Дюна: Часть вторая / Dune: Part Two (2024) WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio", "Дюна: Часть вторая", 2024),
            Triple("Дюна: Часть вторая / Dune: Part Two (2024) | WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio", "Дюна: Часть вторая", 2024),
            Triple("Дюна: Часть вторая / Dune: Part Two (2024) / WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio", "Дюна: Часть вторая", 2024)
        )
        for ((name, title, year) in cases) {
            assertEquals(title, cleanTitle(name), name)
            assertEquals(year, extractYear(name), name)
        }
    }

    @Test
    fun releaseNameDistinguishesUncutEditionFromTitleWord() {
        for ((name, title) in listOf(
            "Uncut Gems (2019).mkv" to "Uncut Gems",
            "Film (Uncut).mkv" to "Film",
            "Film${".".repeat(32)}UNCUT.mkv" to "Film",
            "Film.Uncut.Edition.mkv" to "Film",
            "Uncut Edition Film.mkv" to "Film",
            "Film.Remastered.Uncut.mkv" to "Film",
            "Film.Uncuttable.mkv" to "Film Uncuttable"
        )) {
            assertEquals(title, cleanTitle(name), name)
        }
    }

    @Test
    fun releasePostersUseCleanAliasesAndCollectionFileDates() {
        assertReleaseQueries("Пример / Example / 2024 / MULTI VFF / NORDiC / HDCam",
            listOf("Example", "Пример"))
        assertReleaseQueries("Страх.и.ненависть.в.Лас-Вегасе.Fear.and.Loathing.in.Las.Vegas.1998.Arrow.Films.BDRip-HEVC.1080p",
            listOf("Fear and Loathing in Las Vegas", "Страх и ненависть в Лас-Вегасе", "Страх и ненависть в Лас-Вегасе Fear and Loathing in Las Vegas"))
        assertReleaseQueries("Славные.парни.Goodfellas.1990.25th.Anniversary.BDRip-HEVC.1080p",
            listOf("Славные парни Goodfellas", "Goodfellas", "Славные парни"))
        assertReleaseQueries("Leon Director's cut - Леон 1994 4К.mkv",
            listOf("Leon", "Леон", "Leon - Леон"))
        assertReleaseQueries("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD5 | IMAX Edition | Custom",
            listOf("Mission: Impossible - Fallout", "Миссия невыполнима: Последствия"))
        assertReleaseQueries("Миссия невыполнима: Последствия / Mission: Impossible - Fallout (2018) DVD9+DVD5 | IMAX Edition | Custom",
            listOf("Mission: Impossible - Fallout", "Миссия невыполнима: Последствия"))
        assertReleaseQueries("Дюна: Часть вторая / Dune: Part Two (2024) WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio",
            listOf("Dune: Part Two", "Дюна: Часть вторая"))
        assertReleaseQueries("Дюна: Часть вторая / Dune: Part Two (2024) | WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio",
            listOf("Dune: Part Two", "Дюна: Часть вторая"))
        assertReleaseQueries("Дюна: Часть вторая / Dune: Part Two (2024) / WEB-DLRip 720p | D | Bravo Records Georgia / Movie Dubbing, Red Head Sound, HDRezka Studio",
            listOf("Dune: Part Two", "Дюна: Часть вторая"))
        val name = "[REC].2007.x264.BDRip.mkv"
        val file = MFile(1, name, name, false, 4_000L, "http://link")
        val collection = Magnet(1, "Horror Collection", "", 4, 4_000L, 4_000L, listOf(file), false)
        assertEquals("REC", cleanCollectionFilmTitle(name))
        assertEquals("REC (2007)", collectionFilePosterQueries(collection, file).first())
    }

    private fun assertReleaseQueries(name: String, expected: List<String>) {
        val magnet = Magnet(1, name, "", 4, 0L, 0L, emptyList(), false)
        assertEquals(expected.toSet(), prepareItems(listOf(magnet)).single().posterQueries.toSet(), name)
    }

    @Test
    fun movieYearBetweenUnderscoresIsUsedForPostersAndGrouping() {
        val name = "Zavod_2018_WEB-DL 1080p.mkv"
        val json = JSONObject("""{"magnets":[{"id":1,"name":"$name","statusCode":4,
            "files":[{"name":"$name","path":"$name","type":"file","size":4000,"sourceLink":"https://host/1"}]}]}""")
        val magnet = parseLibrary(json).single()
        val items = prepareItems(listOf(
            magnet,
            magnet.copy(id = 2, name = "Zavod (2018) BDRip"),
            magnet.copy(id = 3, name = "Zavod_2019_WEB-DL 1080p.mkv"),
            magnet.copy(id = 4, name = "Zavod")
        ))
        assertEquals(2018, extractYear(name))
        val queries = listOf("Zavod (2018)", "Zavod")
        assertEquals(queries, items[0].posterQueries)
        assertEquals(queries, items[3].posterQueries)
        val (shown, versions) = groupVersions(items)
        assertEquals(listOf(1L, 3L, 4L), shown.map { it.m.id })
        assertEquals(listOf(1L, 2L), versions[1L]?.map { it.m.id })
    }

    @Test
    fun acceptedAiOriginalTitleWithYearIsTheFirstPosterQuery() {
        val json = JSONObject("""{"magnets":[{"id":1,"name":"Дюна (2021) BDRip","statusCode":4,
            "files":[{"name":"Dune.2021.mkv","path":"Dune.2021.mkv","type":"file","size":4000,"sourceLink":"https://host/1"}],
            "aiTitle":{"base":"Дюна","season":null,"kind":"movie","original":"Dune","year":2021,"status":"suggested"}}]}""")
        val item = prepareItems(parseLibrary(json)).single()
        assertEquals("Dune", item.m.aiTitle?.original)
        assertEquals(2021, item.m.aiTitle?.year)
        assertFalse("Dune (2021)" in item.posterQueries)
        val answer = item.m.aiTitle!!.copy(status = "accepted")
        val queries = listOf("Dune (2021)", "Дюна")
        assertEquals(queries, item.withAiTitle(answer).posterQueries.take(2))
        assertEquals(queries, item.withAiTitle(answer.copy(year = null)).posterQueries.take(2))
        // без оригинала — как раньше; null в JSON — не строка "null"
        val none = parseAiTitle(JSONObject("""{"base":"X","original":null,"year":null,"status":"accepted"}"""))!!
        assertNull(none.original)
        assertNull(none.posterQuery)
    }

    @Test
    fun testCollectionDetectionAndPosterQueries() {
        val f1 = MFile(1, "Harry Potter and the Sorcerers Stone (2001).mkv", "Harry Potter and the Sorcerers Stone (2001).mkv", false, 2_000_000_000L, "http://link1")
        val f2 = MFile(2, "Harry Potter and the Chamber of Secrets (2002).mkv", "Harry Potter and the Chamber of Secrets (2002).mkv", false, 2_000_000_000L, "http://link2")
        val f3 = MFile(3, "Harry Potter and the Prisoner of Azkaban (2004).mkv", "Harry Potter and the Prisoner of Azkaban (2004).mkv", false, 2_000_000_000L, "http://link3")
        val magnet = Magnet(10, "Гарри Поттер: Трилогия / Harry Potter: Trilogy (2001-2004) BDRip", "", 4, 6_000_000_000L, 6_000_000_000L, listOf(f1, f2, f3), false)
        val item = prepareItems(listOf(magnet)).single()

        assertTrue(isCollection(item.playable, magnet))
        assertEquals(CollectionKind.Trilogy, collectionKind(3, magnet.name))
        assertEquals("3 фильма", filmCountRu(3))

        val queries1 = collectionFilePosterQueries(magnet, f1, item.baseTitle)
        assertTrue(queries1.contains("Harry Potter and the Sorcerers Stone (2001)"))
        assertTrue(queries1.contains("Harry Potter and the Sorcerers Stone"))

        val queriesItem = continueItemPosterQueries(item, f1)
        assertEquals(queries1, queriesItem)

        // Film with separate parts
        val lotrFile = MFile(1, "01. Братство кольца (2001).mkv", "01. Братство кольца (2001).mkv", false, 2_000_000_000L, "http://link")
        val lotrMagnet = Magnet(11, "Властелин колец: Трилогия (2001-2003)", "", 4, 6_000_000_000L, 6_000_000_000L, listOf(lotrFile), false)
        val lotrQueries = collectionFilePosterQueries(lotrMagnet, lotrFile, "Властелин колец")
        assertTrue(lotrQueries.contains("Братство кольца (2001)"))
        assertTrue(lotrQueries.contains("Властелин колец: Братство кольца (2001)"))
        assertEquals("Властелин колец: Братство кольца", collectionFileTitle(lotrMagnet, lotrFile, "Властелин колец"))

        // Track prefix cleaning (e.g. "2 Гарри Поттер и Тайная комната") and collection title noise stripping
        val hp2File = MFile(1, "2 Гарри Поттер и Тайная комната.mkv", "2 Гарри Поттер и Тайная комната.mkv", false, 2_000_000_000L, "http://link")
        val hpMagnet = Magnet(12, "Гарри Поттер: Коллекция 8 фильмов / Harry Potter (2001-2011)", "", 4, 16_000_000_000L, 16_000_000_000L, listOf(hp2File), false)
        val hpTitle = collectionFileTitle(hpMagnet, hp2File, hpMagnet.name)
        assertEquals("Гарри Поттер и Тайная комната", hpTitle)
        val hpQueries = collectionFilePosterQueries(hpMagnet, hp2File, hpMagnet.name)
        assertTrue(hpQueries.contains("Гарри Поттер и Тайная комната"))
        assertTrue(hpQueries.contains("Harry Potter"))

        // cleanCollectionFilmTitle tests
        assertEquals("Гарри Поттер и философский камень", cleanCollectionFilmTitle("1 Гарри Поттер и философский камень (2001).mkv"))
        assertEquals("Гарри Поттер и философский камень", cleanCollectionFilmTitle("1. 1 Гарри Поттер и философский камень"))
        assertEquals("Гарри Поттер и Тайная комната", cleanCollectionFilmTitle("Фильм 2 - Гарри Поттер и Тайная комната"))
        assertEquals("300", cleanCollectionFilmTitle("300.mkv"))
        val fastAndFurious = "2 Двойной форсаж 2003г.BDRip 1080p.mkv"
        assertEquals("Двойной форсаж", cleanCollectionFilmTitle(fastAndFurious))
        assertEquals(2003, extractYear(fastAndFurious))
    }

    @Test
    fun tileTitleIsAiThenTmdbRussianThenRelease() {
        val ru = mapOf("тачки 2" to "Тачки 2 (TMDB)")
        for (status in listOf("suggested", "rejected", "none")) {
            val item = prepareItems(parseLibrary(aiLibrary(status)))[1]
            val q = item.posterQueries.first().lowercase()
            assertEquals("Русское", tileTitle(item) { if (it == q) "Русское" else null }, status)
            assertEquals(item.baseTitle, tileTitle(item) { "" }, status)
        }
        // the user accepted the AI's title: it stays whatever TMDB says
        val accepted = prepareItems(parseLibrary(aiLibrary("accepted")))[1]
        assertEquals("Тачки 2", tileTitle(accepted) { ru[it] ?: "Другое" })
    }

    @Test
    fun smartQualityScoreAndQualityScore() {
        assertEquals(4, qualityScore("Movie.2160p.mkv"))
        assertEquals(3, qualityScore("Movie.1080p.mkv"))
        assertEquals(2, qualityScore("Movie.720p.mkv"))
        assertEquals(1, qualityScore("Movie.480p.mkv"))
        assertEquals(1, qualityScore("Movie.DVDRip.mkv"))
        assertEquals(0, qualityScore("Movie.Unknown.mkv"))

        assertEquals(505, smartQualityScore("Dune.2021.2160p.UHD.Remux.DV.TrueHD.Atmos.mkv"))
        assertEquals(365, smartQualityScore("Movie.1080p.BDRemux.10-bit.DTS-HD.MA.mkv"))
        assertEquals(325, smartQualityScore("Film.1080p.BDRip.AC3.5.1.mkv"))
        assertEquals(230, smartQualityScore("Series.S01E01.720p.WEB-DL.DDP5.1.mkv"))
        assertEquals(485, smartQualityScore("Movie.2160p.HDR10+.DTS:X.BDRip.mkv"))
        assertEquals(100, smartQualityScore("Old.Show.480p.mkv"))
        assertEquals(100, smartQualityScore("network.webcam.4kilo.dtswiss.mkv"))
        assertEquals(320, smartQualityScore("Movie_1080p_x264_DTS5.1.mkv"))
        assertEquals(335, smartQualityScore("Film.1080p.BluRay.dts.x264.mkv"))
        assertEquals(210, smartQualityScore("Atmosphere.2020.720p.WEB.mkv"))
        assertEquals(300, smartQualityScore("Film.1920x1080.HDRip.mkv"))

        val file = MFile(0, "Dune.2021.mkv", "Dune.2021.mkv", false, 45000000000L, "https://link")
        val m = Magnet(42L, "Dune.2021.2160p.UHD.Remux.DV.TrueHD.Atmos.mkv", "Ready", 4, 45000000000L, 45000000000L, listOf(file), true)
        val item = prepareItems(listOf(m)).first()
        val v = buildPartyVariant(item, file)
        assertEquals("42|Dune.2021.mkv", v.key)
        assertEquals("4K", v.quality)
        assertEquals("TrueHD Atmos", v.audio)
        assertEquals(505, v.score)
        assertEquals(listOf("dv"), v.hardwareFlags)
        assertEquals(true, v.bitrate > 0.0)
        assertEquals(true, v.label.contains("4K"))
        assertEquals(false, v.label.contains("Мбит/с"))

        val prof = ru.suslikovanora.media.core.party.PartyVariant(
            key = "42|Dune.2021.mkv",
            label = "",
            quality = "4K",
            audio = "TrueHD Atmos",
            bitrate = 54.5,
            offsetMs = 0L,
            score = 505
        )
        val vProf = buildPartyVariant(item, file, prof)
        assertEquals(54.5, vProf.bitrate, 0.001)

        val fUnknown = MFile(0, "video.mkv", "video.mkv", false, 1000L, null)
        val mUnknown = Magnet(43L, "SomeVideo", "Ready", 4, 1000L, 1000L, listOf(fUnknown), true)
        val itemUnknown = prepareItems(listOf(mUnknown)).first()
        val vUnknown = buildPartyVariant(itemUnknown, fUnknown)
        assertEquals("", vUnknown.quality)
        assertEquals(false, vUnknown.label.contains("1080p"))
    }

    @Test
    fun matchesLibrarySearchSupportsTranslitAndSeparators() {
        val name = "Zavod_2018_WEB-DL 1080p.mkv"
        val zavod = prepareItems(listOf(Magnet(1L, name, "Ready", 4, 0, 0, listOf(aiFile(0, name, 4000)), true))).first()
        assertTrue(matchesLibrarySearch(zavod, "Комендантский час", "завод"))
        assertTrue(matchesLibrarySearch(zavod, "Комендантский час", "Завод 2018"))
        assertTrue(matchesLibrarySearch(zavod, "Комендантский час", "zavod 2018"))
        assertFalse(matchesLibrarySearch(zavod, "Комендантский час", "интерстеллар"))

        val kholop = prepareItems(listOf(Magnet(2L, "Kholop.2019.1080p.mkv", "Ready", 4, 0, 0, listOf(aiFile(0, "Kholop.2019.1080p.mkv", 4000)), true))).first()
        assertTrue(matchesLibrarySearch(kholop, "Kholop", "холоп 2019"))

        val ruFile = prepareItems(listOf(Magnet(3L, "Завод (2018) 1080p", "Ready", 4, 0, 0, listOf(aiFile(0, "Завод.mkv", 4000)), true))).first()
        assertTrue(matchesLibrarySearch(ruFile, "Завод", "zavod 2018"))
        assertTrue(matchesLibrarySearch(ruFile, "Завод", ""))
    }

    @Test
    fun tileTitleRespectsMetaSource() {
        fun itemWithSource(source: String): LibraryItem {
            val meta = MediaMeta("Dune", null, 2021, "movie", null, source, listOf("Dune (2021)", "Dune"))
            val m = Magnet(1L, "Dune.2021.2160p", "Ready", 4, 0, 0, listOf(aiFile(0, "Dune.2021.mkv", 4000)), true, meta = meta)
            return prepareItems(listOf(m)).single()
        }
        assertEquals("Дюна", tileTitle(itemWithSource("parser")) { "Дюна" })
        assertEquals("Dune", tileTitle(itemWithSource("parser")) { null })
        assertEquals("Dune", tileTitle(itemWithSource("ai")) { "Дюна" })
        assertEquals("Dune", tileTitle(itemWithSource("tmdb")) { "Дюна" })
    }

    @Test
    fun applyAiTitleDoesNotCollapseSeriesForParserMeta() {
        fun seriesWithMeta(source: String): Magnet {
            val meta = MediaMeta("Show", null, null, "movie", null, source, emptyList())
            val files = listOf(aiFile(0, "Show/Show.S01E01.mkv", 500), aiFile(1, "Show/Show.S01E02.mkv", 500))
            return Magnet(2L, "Show.S01.1080p", "Ready", 4, 0, 0, files, true, meta = meta)
        }
        val parserPlayable = buildPlayable(seriesWithMeta("parser"))
        assertIs<Playable.Series>(parserPlayable)
        assertEquals(2, parserPlayable.seasons.single().items.size)

        assertIs<Playable.Movie>(buildPlayable(seriesWithMeta("ai")))
        assertIs<Playable.Movie>(buildPlayable(seriesWithMeta("tmdb")))
    }

    @Test
    fun parserMetaKindAndFileMetaDoNotOverrideClassificationOrCollectionFallbacks() {
        val parserColl = MediaMeta("Movie", null, 2020, "collection", null, "parser", emptyList())
        val bluray = Magnet(
            10L, "Movie (2020) BDMV", "Ready", 4, 0, 0,
            listOf(
                aiFile(0, "BDMV/STREAM/00000.m2ts", 30_000_000_000L),
                aiFile(1, "BDMV/STREAM/00001.m2ts", 1_000_000_000L)
            ),
            true, meta = parserColl
        )
        val blurayPlayable = buildPlayable(bluray)
        assertIs<Playable.Movie>(blurayPlayable)
        assertFalse(isCollection(blurayPlayable, bluray))

        val bonus = Magnet(
            11L, "Film (2021)", "Ready", 4, 0, 0,
            listOf(
                aiFile(0, "Film.mkv", 5_000_000_000L),
                aiFile(1, "Доп. материалы/Интервью.mkv", 1_000_000_000L)
            ),
            true, meta = parserColl
        )
        val bonusPlayable = buildPlayable(bonus)
        assertIs<Playable.Movie>(bonusPlayable)
        assertFalse(isCollection(bonusPlayable, bonus))

        val parserPartMeta = MediaMeta("Братство кольца", null, 2001, null, null, "parser", emptyList())
        val tmdbPartMeta = MediaMeta("Властелин колец: Братство Кольца", null, 2001, null, null, "tmdb", emptyList())
        val lotrFile = MFile(1, "01. Братство кольца (2001).mkv", "01. Братство кольца (2001).mkv", false, 2_000_000_000L, "https://link", meta = parserPartMeta)
        val lotrMagnet = Magnet(12L, "Властелин колец: Трилогия (2001-2003)", "Ready", 4, 6_000_000_000L, 6_000_000_000L, listOf(lotrFile), false)
        assertEquals("Властелин колец: Братство кольца", collectionFileTitle(lotrMagnet, lotrFile, "Властелин колец"))
        assertTrue(collectionFilePosterQueries(lotrMagnet, lotrFile, "Властелин колец").contains("Властелин колец: Братство кольца (2001)"))

        val lotrTmdbFile = lotrFile.copy(meta = tmdbPartMeta)
        assertEquals("Властелин колец: Братство Кольца", collectionFileTitle(lotrMagnet, lotrTmdbFile, "Властелин колец"))
        assertEquals(listOf("Властелин колец: Братство Кольца (2001)", "Властелин колец: Братство Кольца"), collectionFilePosterQueries(lotrMagnet, lotrTmdbFile, "Властелин колец"))
    }

    @Test
    fun collectionFilmUsesAiPosterQueriesOrFallsBackToTitleAndYear() {
        val aiQueries = listOf("Spider-Man 2 (2004)", "Человек-паук 2.1 (2004)")
        val meta = MediaMeta("Человек-паук 2.1", "Spider-Man 2", 2004, null, "extended", "ai", aiQueries)
        val file = MFile(0, "part.mkv", "part.mkv", false, 2_000_000_000L, null, meta = meta)
        val collection = Magnet(1L, "Spider-Man Collection", "Ready", 4, 0L, 0L, listOf(file), false)
        assertEquals(aiQueries, collectionFilePosterQueries(collection, file))
        assertEquals(
            listOf("Человек-паук 2.1 (2004)", "Человек-паук 2.1"),
            collectionFilePosterQueries(collection, file.copy(meta = meta.copy(posterQueries = emptyList())))
        )
    }

    @Test
    fun collectionFallbackCandidatesSkipsBonusesDuplicatesAndLimitsToThree() {
        val col = Magnet(
            500L, "Marvel Cinematic Universe Collection (2008-2025)", "Ready", 4, 50_000_000_000L, 50_000_000_000L,
            listOf(
                aiFile(0, "00. Bonus - Making Of.mkv", 1500),
                aiFile(1, "00. Удалённые сцены.mkv", 1500),
                aiFile(2, "Extras/Featurette.mkv", 1500),
                aiFile(3, "01. Iron Man (2008) 1080p.mkv", 4000),
                aiFile(4, "Iron.Man.2008.2160p.HDR.mkv", 4500),
                aiFile(5, "02. The Incredible Hulk (2008).mkv", 4000),
                aiFile(6, "03. Iron Man 2 (2010).mkv", 4000),
                aiFile(7, "04. Thor (2011).mkv", 4000)
            ),
            true
        )
        val item = prepareItems(listOf(col)).single()
        assertTrue(isCollection(item.playable, item.m))
        assertEquals(
            listOf(
                "01. Iron Man (2008) 1080p.mkv",
                "02. The Incredible Hulk (2008).mkv",
                "03. Iron Man 2 (2010).mkv"
            ),
            collectionFallbackCandidates(item).map { it.path }
        )

        val remakes = Magnet(
            501L, "Dune Collection", "Ready", 4, 10_000_000_000L, 10_000_000_000L,
            listOf(aiFile(0, "01. Dune (1984).mkv", 4000), aiFile(1, "02. Dune (2021).mkv", 4000)),
            true
        )
        assertEquals(
            listOf("01. Dune (1984).mkv", "02. Dune (2021).mkv"),
            collectionFallbackCandidates(prepareItems(listOf(remakes)).single()).map { it.path }
        )

        val movie = Magnet(
            502L, "Inception (2010)", "Ready", 4, 4_000_000_000L, 4_000_000_000L,
            listOf(aiFile(0, "Inception.2010.mkv", 4000)),
            true
        )
        assertTrue(collectionFallbackCandidates(prepareItems(listOf(movie)).single()).isEmpty())

        val series = Magnet(
            503L, "Show S01", "Ready", 4, 4_000_000_000L, 4_000_000_000L,
            listOf(aiFile(0, "Show/Show.S01E01.mkv", 500), aiFile(1, "Show/Show.S01E02.mkv", 500)),
            true
        )
        assertTrue(collectionFallbackCandidates(prepareItems(listOf(series)).single()).isEmpty())
    }

    @Test
    fun librarySortingTitleCollationNumbersYoAndUnicode() {
        val shuffled = listOf(
            "Avatar",
            "Жук",
            "Фильм 10",
            "Ёж",
            "Еда",
            "Фильм 2",
            "101 далматинец",
            "аватар",
            "12 обезьян",
            "alpha"
        )
        val sorted = shuffled.sortedWith(Comparator { a, b -> compareLibraryTitles(a, b) })
        assertEquals(
            listOf(
                "12 обезьян",
                "101 далматинец",
                "аватар",
                "Еда",
                "Ёж",
                "Жук",
                "Фильм 2",
                "Фильм 10",
                "alpha",
                "Avatar"
            ),
            sorted
        )
        assertEquals(0, compareLibraryTitles("Ёж", "Е\u0308ж"))
        assertEquals(0, compareLibraryTitles("ёж", "е\u0308ж"))
        assertEquals(0, compareLibraryTitles("Йод", "И\u0306од"))
        assertEquals(0, compareLibraryTitles("Café", "Cafe\u0301"))
        assertEquals(0, compareLibraryTitles("Фильм 02", "Фильм 2"))
        assertTrue(compareLibraryTitles("Е", "Ё") < 0)
        assertTrue(compareLibraryTitles("Ё", "Ж") < 0)
    }

    @Test
    fun librarySortingAllModesPartialDatesShuffleAndLegacyServer() {
        fun makeMovie(
            id: Long, name: String, size: Long, fav: Boolean, addedAt: Long?,
            mine: Boolean = false, edition: String? = null
        ) = Magnet(
            id = id, name = name, status = "Ready", statusCode = 4, size = size, downloaded = size,
            files = listOf(MFile(0, "$name.mkv", "$name.mkv", false, size, "https://host/$id")),
            canRemove = true, favorite = fav, mine = mine, addedAt = addedAt,
            meta = edition?.let { MediaMeta(null, null, null, null, it, "tmdb", emptyList()) }
        )

        val parsed = parseLibrary(JSONObject("""
        {
          "magnets": [
            { "id": 1, "name": "Old Server Movie", "statusCode": 4 },
            { "id": 2, "name": "Valid Date Movie", "statusCode": 4, "addedAt": 1700000000000 },
            { "id": 3, "name": "Zero Date Movie", "statusCode": 4, "addedAt": 0 },
            { "id": 4, "name": "Negative Date Movie", "statusCode": 4, "addedAt": -5 },
            { "id": 5, "name": "String Date Movie", "statusCode": 4, "addedAt": "1700000000000" }
          ]
        }
        """))
        assertEquals(5, parsed.size)
        assertNull(parsed[0].addedAt)
        assertEquals(1700000000000L, parsed[1].addedAt)
        assertNull(parsed[2].addedAt)
        assertNull(parsed[3].addedAt)
        assertNull(parsed[4].addedAt)

        val legacyItems = prepareItems(listOf(
            makeMovie(10L, "Film A", 1000L, false, null),
            makeMovie(50L, "Film A", 2000L, false, null),
            makeMovie(30L, "Film B", 5000L, false, null)
        ))
        val legacyRes = groupAndSortLibrary(legacyItems, LibrarySort.Newest, { it.baseTitle }, { null }, VersionGrouping.AllMovieEditions)
        assertFalse(legacyRes.hasAddedAt)
        assertEquals(listOf(10L, 30L), legacyRes.shown.map { it.m.id })

        val base = listOf(
            makeMovie(20L, "Ёж 2020", 500L, false, 1000L, mine = true),
            makeMovie(10L, "Ёж 2020", 9000L, true, 3000L, mine = false, edition = "extended"),
            makeMovie(40L, "Еда 2020", 3000L, false, 2000L, mine = true),
            makeMovie(30L, "Alpha 2020", 9000L, false, null, mine = true),
            makeMovie(60L, "Film 10 2020", 1000L, false, null, mine = true),
            makeMovie(50L, "Film 2 2020", 1000L, true, 2000L, mine = true)
        )
        val ordered = prepareItems(base)
        val permuted = prepareItems(listOf(base[4], base[1], base[5], base[0], base[3], base[2]))

        val rTitle1 = groupAndSortLibrary(ordered, LibrarySort.Title, { it.baseTitle })
        val rTitle2 = groupAndSortLibrary(permuted, LibrarySort.Title, { it.baseTitle })
        assertTrue(rTitle1.hasAddedAt)
        assertEquals(listOf(40L, 10L, 30L, 50L, 60L), rTitle1.shown.map { it.m.id })
        assertEquals(rTitle1.shown.map { it.m.id }, rTitle2.shown.map { it.m.id })
        assertEquals(rTitle1.versions.getValue(10L).map { it.m.id }, rTitle2.versions.getValue(10L).map { it.m.id })

        val sameEd = groupVersions(canonicalLibraryOrder(ordered), VersionGrouping.SameEdition)
        assertEquals(6, sameEd.first.size)

        val rNew1 = groupAndSortLibrary(ordered, LibrarySort.Newest, { it.baseTitle })
        val rNew2 = groupAndSortLibrary(permuted, LibrarySort.Newest, { it.baseTitle })
        assertEquals(listOf(10L, 40L, 50L, 60L, 30L), rNew1.shown.map { it.m.id })
        assertEquals(rNew1.shown.map { it.m.id }, rNew2.shown.map { it.m.id })

        val rSize1 = groupAndSortLibrary(ordered, LibrarySort.Size, { it.baseTitle })
        val rSize2 = groupAndSortLibrary(permuted, LibrarySort.Size, { it.baseTitle })
        assertEquals(listOf(10L, 30L, 40L, 50L, 60L), rSize1.shown.map { it.m.id })
        assertEquals(rSize1.shown.map { it.m.id }, rSize2.shown.map { it.m.id })

        val rFav1 = groupAndSortLibrary(ordered, LibrarySort.Favorites, { it.baseTitle })
        val rFav2 = groupAndSortLibrary(permuted, LibrarySort.Favorites, { it.baseTitle })
        assertEquals(listOf(10L, 50L, 40L, 30L, 60L), rFav1.shown.map { it.m.id })
        assertEquals(rFav1.shown.map { it.m.id }, rFav2.shown.map { it.m.id })

        assertEquals(rTitle1.versions.getValue(10L).map { it.m.id }, rNew1.versions.getValue(10L).map { it.m.id })
        assertEquals(rTitle1.versions.getValue(10L).map { it.m.id }, rSize1.versions.getValue(10L).map { it.m.id })
        assertEquals(rTitle1.versions.getValue(10L).map { it.m.id }, rFav1.versions.getValue(10L).map { it.m.id })

        val mineFiltered = ordered.filter { it.m.mine }
        assertEquals(listOf(40L, 50L, 20L, 60L, 30L), groupAndSortLibrary(mineFiltered, LibrarySort.Newest, { it.baseTitle }).shown.map { it.m.id })
        assertEquals(listOf(50L, 40L, 20L, 30L, 60L), groupAndSortLibrary(mineFiltered, LibrarySort.Favorites, { it.baseTitle }).shown.map { it.m.id })

        val searchFiltered = ordered.filter { matchesLibrarySearch(it, it.baseTitle, "еж") }
        val rSearch = groupAndSortLibrary(searchFiltered, LibrarySort.Title, { it.baseTitle })
        assertEquals(listOf(10L), rSearch.shown.map { it.m.id })
        assertEquals(2, rSearch.versions.getValue(10L).size)
    }

    @Test fun filmSourcesBidirectionalAcrossCollectionsAndStandalone() {
        val solo = Magnet(
            id = 1L, name = "Dune.2021.2160p.Remux.mkv", status = "Ready", statusCode = 4,
            size = 40_000_000_000L, downloaded = 40_000_000_000L,
            files = listOf(MFile(0, "Dune.2021.2160p.Remux.mkv", "Dune.2021.2160p.Remux.mkv", false, 40_000_000_000L, "https://ad/1")),
            canRemove = true, tid = "tmdb:movie:438631"
        )
        val colA = Magnet(
            id = 2L, name = "Dune Trilogy", status = "Ready", statusCode = 4, size = 30_000_000_000L, downloaded = 30_000_000_000L,
            files = listOf(
                MFile(0, "01. Dune (2021) 1080p.BDRip.mkv", "ColA/01. Dune (2021) 1080p.BDRip.mkv", false, 8_000_000_000L, "https://ad/2a", tid = "tmdb:movie:438631"),
                MFile(1, "02. Dune Part Two (2024) 1080p.mkv", "ColA/02. Dune Part Two (2024) 1080p.mkv", false, 9_000_000_000L, "https://ad/2b", tid = "tmdb:movie:693134")
            ),
            canRemove = true, tid = "tmdb:movie:999999",
            aiTitle = AiTitle("Dune Trilogy", null, "m", 1, "accepted", kind = "collection", canonicalId = "m:dune_trilogy")
        )
        val colB = Magnet(
            id = 3L, name = "SciFi Anthology Collection", status = "Ready", statusCode = 4, size = 40_000_000_000L, downloaded = 40_000_000_000L,
            files = listOf(
                MFile(0, "01. Arrival (2016) 720p.mkv", "ColB/01. Arrival (2016) 720p.mkv", false, 4_000_000_000L, "https://ad/3a", tid = "tmdb:movie:329865"),
                MFile(1, "02. Interstellar (2014) 720p.mkv", "ColB/02. Interstellar (2014) 720p.mkv", false, 5_000_000_000L, "https://ad/3b", tid = "tmdb:movie:157336"),
                MFile(2, "03. Dune (2021) 720p.WEB-DL.mkv", "ColB/03. Dune (2021) 720p.WEB-DL.mkv", false, 3_500_000_000L, "https://ad/3c", tid = "tmdb:movie:438631")
            ),
            canRemove = true,
            aiTitle = AiTitle("SciFi Anthology Collection", null, "m", 1, "accepted", kind = "collection", canonicalId = "m:scifi_col")
        )
        val items = prepareItems(listOf(solo, colA, colB))
        val itSolo = items[0]; val itA = items[1]; val itB = items[2]
        val expectedKeys = setOf(
            watchKey(1L, itSolo.m.files[0]),
            watchKey(2L, itA.m.files[0]),
            watchKey(3L, itB.m.files[2])
        )
        val fromSolo = findFilmSources(items, itSolo, itSolo.m.files[0])
        assertEquals(expectedKeys, fromSolo.map { watchKey(it.item.m.id, it.file) }.toSet())
        assertEquals(3, fromSolo.size)
        assertEquals(1, fromSolo.count { watchKey(it.item.m.id, it.file) == watchKey(1L, itSolo.m.files[0]) })

        val fromColA = findFilmSources(items, itA, itA.m.files[0])
        assertEquals(expectedKeys, fromColA.map { watchKey(it.item.m.id, it.file) }.toSet())
        assertEquals(3, fromColA.size)
        assertEquals(1, fromColA.count { watchKey(it.item.m.id, it.file) == watchKey(2L, itA.m.files[0]) })

        val fromColB = findFilmSources(items, itB, itB.m.files[2])
        assertEquals(expectedKeys, fromColB.map { watchKey(it.item.m.id, it.file) }.toSet())
        assertEquals(3, fromColB.size)

        // Tiles, mine/favorite groups stay separate between standalone movie and collections
        val grouped = groupVersions(items)
        assertEquals(3, grouped.first.size)
    }

    @Test fun filmSourcesIdsTmdbConflictSeriesAndCollectionIds() {
        val soloCid = Magnet(
            id = 10L, name = "Secret Film", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Secret.mkv", "Secret.mkv", false, 5_000_000_000L, "https://ad/10")),
            canRemove = true, aiTitle = AiTitle("Secret Film", null, "m", 1, "accepted", kind = "movie", canonicalId = "m:secret")
        )
        val colCid = Magnet(
            id = 11L, name = "Mystery Pack", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(0, "Part A.mkv", "Pack/Part A.mkv", false, 5_000_000_000L, "https://ad/11a", tid = "cid:m:secret"),
                MFile(1, "Part B.mkv", "Pack/Part B.mkv", false, 5_000_000_000L, "https://ad/11b")
            ),
            canRemove = true, tid = "tmdb:movie:111111",
            aiTitle = AiTitle("Mystery Pack", null, "m", 1, "accepted", kind = "collection", canonicalId = "m:pack")
        )
        val conflictMovie = Magnet(
            id = 12L, name = "Secret Film 2020", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Secret.2020.mkv", "Secret.2020.mkv", false, 5_000_000_000L, "https://ad/12")),
            canRemove = true, tid = "tmdb:movie:222222",
            aiTitle = AiTitle("Secret Film", null, "m", 1, "accepted", kind = "movie", year = 2020, canonicalId = "m:secret")
        )
        val baseMovie = Magnet(
            id = 13L, name = "Secret Film 2020", status = "Ready", statusCode = 4, size = 6_000_000_000L, downloaded = 6_000_000_000L,
            files = listOf(MFile(0, "Secret.2020.4K.mkv", "Secret.2020.4K.mkv", false, 6_000_000_000L, "https://ad/13")),
            canRemove = true, tid = "tmdb:movie:333333",
            aiTitle = AiTitle("Secret Film", null, "m", 1, "accepted", kind = "movie", year = 2020, canonicalId = "m:secret")
        )
        val tvItem = Magnet(
            id = 14L, name = "Secret Film 2020", status = "Ready", statusCode = 4, size = 6_000_000_000L, downloaded = 6_000_000_000L,
            files = listOf(MFile(0, "Secret.2020.mkv", "Secret.2020.mkv", false, 6_000_000_000L, "https://ad/14")),
            canRemove = true, tid = "tmdb:tv:444444"
        )
        val colSeriesPart = Magnet(
            id = 15L, name = "Mixed Pack", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(0, "Part X.mkv", "Mix/Part X.mkv", false, 5_000_000_000L, "https://ad/15a", tid = "cid:s:show"),
                MFile(1, "Part Y.mkv", "Mix/Part Y.mkv", false, 5_000_000_000L, "https://ad/15b", tid = "tmdb:movie:333333")
            ),
            canRemove = true,
            aiTitle = AiTitle("Mixed Pack", null, "m", 1, "accepted", kind = "collection")
        )
        val items = prepareItems(listOf(soloCid, colCid, conflictMovie, baseMovie, tvItem, colSeriesPart))
        // cid match works even without year; collection Part B does NOT inherit collection tid/canonicalId
        val fromSoloCid = findFilmSources(items, items[0], items[0].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertTrue(watchKey(11L, items[1].m.files[0]) in fromSoloCid)
        assertFalse(watchKey(11L, items[1].m.files[1]) in fromSoloCid)
        // TMDB conflict blocks matching baseMovie <-> conflictMovie even with same title, year, and cid
        val fromBase = findFilmSources(items, items[3], items[3].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertFalse(watchKey(12L, items[2].m.files[0]) in fromBase)
        assertFalse(watchKey(14L, items[4].m.files[0]) in fromBase) // series excluded
        assertFalse(watchKey(15L, items[5].m.files[0]) in fromBase) // cid:s:* excluded
        assertTrue(watchKey(15L, items[5].m.files[1]) in fromBase)  // tmdb:movie:333333 matches
        // Series source itself returns empty list
        assertTrue(findFilmSources(items, items[4], items[4].m.files[0]).isEmpty())
    }

    @Test fun filmSourcesFallbackTitleYearAmbiguityAndLegacyStandalone() {
        val solo = Magnet(
            id = 20L, name = "Начало 2010", status = "Ready", statusCode = 4, size = 10_000_000_000L, downloaded = 10_000_000_000L,
            files = listOf(MFile(0, "Inception.2010.mkv", "Inception.2010.mkv", false, 10_000_000_000L, "https://ad/20")),
            canRemove = true,
            meta = MediaMeta("Начало", "Inception", 2010, "movie", "default", "tmdb", emptyList())
        )
        val colNoTid = Magnet(
            id = 21L, name = "Nolan Collection", status = "Ready", statusCode = 4, size = 30_000_000_000L, downloaded = 30_000_000_000L,
            files = listOf(
                MFile(0, "01. Inception (2010) 1080p.mkv", "Nolan/01. Inception (2010) 1080p.mkv", false, 8_000_000_000L, "https://ad/21a"),
                MFile(1, "02. Inception (2012) 1080p.mkv", "Nolan/02. Inception (2012) 1080p.mkv", false, 8_000_000_000L, "https://ad/21b"),
                MFile(2, "03. Inception 1080p.mkv", "Nolan/03. Inception 1080p.mkv", false, 8_000_000_000L, "https://ad/21c")
            ),
            canRemove = true,
            aiTitle = AiTitle("Nolan Collection", null, "m", 1, "accepted", kind = "collection")
        )
        val items = prepareItems(listOf(solo, colNoTid))
        val found = findFilmSources(items, items[0], items[0].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertEquals(setOf("20|Inception.2010.mkv", "21|Nolan/01. Inception (2010) 1080p.mkv"), found)

        // Ambiguous title+year (two different TMDB movies) disables fallback
        val ambA = Magnet(
            id = 22L, name = "Crash 2004", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Crash.2004.mkv", "Crash.2004.mkv", false, 5_000_000_000L, "https://ad/22")),
            canRemove = true, tid = "tmdb:movie:1001"
        )
        val ambB = Magnet(
            id = 23L, name = "Crash 2004", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Crash.2004.mkv", "Crash.2004.mkv", false, 5_000_000_000L, "https://ad/23")),
            canRemove = true, tid = "tmdb:movie:1002"
        )
        val ambNoId = Magnet(
            id = 24L, name = "Crash 2004 1080p", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Crash.2004.mkv", "Crash.2004.mkv", false, 5_000_000_000L, "https://ad/24")),
            canRemove = true
        )
        val ambCol = Magnet(
            id = 25L, name = "Drama Pack", status = "Ready", statusCode = 4, size = 10_000_000_000L, downloaded = 10_000_000_000L,
            files = listOf(
                MFile(0, "01. Crash (2004).mkv", "Pack/01. Crash (2004).mkv", false, 4_000_000_000L, "https://ad/25a"),
                MFile(1, "02. Other (2004).mkv", "Pack/02. Other (2004).mkv", false, 4_000_000_000L, "https://ad/25b")
            ),
            canRemove = true, aiTitle = AiTitle("Drama Pack", null, "m", 1, "accepted", kind = "collection")
        )
        val ambItems = prepareItems(listOf(ambA, ambB, ambNoId, ambCol))
        val ambFound = findFilmSources(ambItems, ambItems[3], ambItems[3].m.files[0])
        assertEquals(listOf("25|Pack/01. Crash (2004).mkv"), ambFound.map { watchKey(it.item.m.id, it.file) })

        // Legacy standalone group without year remains available; collection part without year does not join
        val leg1 = Magnet(
            id = 26L, name = "Rare Film 1080p", status = "Ready", statusCode = 4, size = 4_000_000_000L, downloaded = 4_000_000_000L,
            files = listOf(MFile(0, "Rare.1080p.mkv", "Rare.1080p.mkv", false, 4_000_000_000L, "https://ad/26")),
            canRemove = true
        )
        val leg2 = Magnet(
            id = 27L, name = "Rare Film 720p", status = "Ready", statusCode = 4, size = 2_000_000_000L, downloaded = 2_000_000_000L,
            files = listOf(MFile(0, "Rare.720p.mkv", "Rare.720p.mkv", false, 2_000_000_000L, "https://ad/27")),
            canRemove = true
        )
        val legCol = Magnet(
            id = 28L, name = "Rare Pack", status = "Ready", statusCode = 4, size = 8_000_000_000L, downloaded = 8_000_000_000L,
            files = listOf(
                MFile(0, "01. Rare Film.mkv", "RarePack/01. Rare Film.mkv", false, 4_000_000_000L, "https://ad/28a"),
                MFile(1, "02. Other Film.mkv", "RarePack/02. Other Film.mkv", false, 4_000_000_000L, "https://ad/28b")
            ),
            canRemove = true, aiTitle = AiTitle("Rare Pack", null, "m", 1, "accepted", kind = "collection")
        )
        val legItems = prepareItems(listOf(leg1, leg2, legCol))
        val legFound = findFilmSources(legItems, legItems[0], legItems[0].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertEquals(setOf("26|Rare.1080p.mkv", "27|Rare.720p.mkv"), legFound)
    }

    @Test fun filmSourcesEditionsBonusesAndParseFileTid() {
        val theatrical = Magnet(
            id = 30L, name = "Blade Runner 1982 Theatrical", status = "Ready", statusCode = 4, size = 10_000_000_000L, downloaded = 10_000_000_000L,
            files = listOf(MFile(0, "BR.mkv", "BR.mkv", false, 10_000_000_000L, "https://ad/30")),
            canRemove = true, tid = "tmdb:movie:78",
            meta = MediaMeta("Blade Runner", "Blade Runner", 1982, "movie", "theatrical", "tmdb", emptyList())
        )
        val extended = Magnet(
            id = 31L, name = "Blade Runner 1982 Extended", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(MFile(0, "BR.Ext.mkv", "BR.Ext.mkv", false, 12_000_000_000L, "https://ad/31")),
            canRemove = true, tid = "tmdb:movie:78",
            meta = MediaMeta("Blade Runner", "Blade Runner", 1982, "movie", "extended", "tmdb", emptyList())
        )
        val colWithBonus = Magnet(
            id = 32L, name = "SciFi Pack", status = "Ready", statusCode = 4, size = 25_000_000_000L, downloaded = 25_000_000_000L,
            files = listOf(
                MFile(0, "Blade.Runner.1982.Extended.1080p.mkv", "SciFi/Blade.Runner.1982.Extended.1080p.mkv", false, 10_000_000_000L, "https://ad/32a", tid = "tmdb:movie:78"),
                MFile(1, "Blade.Runner.1982.Trailer.mkv", "SciFi/Extras/Blade.Runner.1982.Trailer.mkv", false, 500_000_000L, "https://ad/32b", tid = "tmdb:movie:78"),
                MFile(2, "Other.1982.mkv", "SciFi/Other.1982.mkv", false, 10_000_000_000L, "https://ad/32c", tid = "tmdb:movie:79")
            ),
            canRemove = true, aiTitle = AiTitle("SciFi Pack", null, "m", 1, "accepted", kind = "collection")
        )
        val items = prepareItems(listOf(theatrical, extended, colWithBonus))
        val same = findFilmSources(items, items[0], items[0].m.files[0], VersionGrouping.SameEdition).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertEquals(setOf("30|BR.mkv"), same)
        val sameExt = findFilmSources(items, items[1], items[1].m.files[0], VersionGrouping.SameEdition).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertEquals(setOf("31|BR.Ext.mkv", "32|SciFi/Blade.Runner.1982.Extended.1080p.mkv"), sameExt)
        val allEd = findFilmSources(items, items[0], items[0].m.files[0], VersionGrouping.AllMovieEditions).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertEquals(setOf("30|BR.mkv", "31|BR.Ext.mkv", "32|SciFi/Blade.Runner.1982.Extended.1080p.mkv"), allEd)
        // Bonus file itself returns empty
        assertTrue(findFilmSources(items, items[2], items[2].m.files[1]).isEmpty())

        // parseLibrary parses file.tid and handles legacy JSON without tid
        val parsed = parseLibrary(JSONObject("""
        {"magnets":[{"id":50,"name":"Col","statusCode":4,"files":[
          {"name":"a.mkv","path":"Col/a.mkv","type":"file","size":1000,"tid":"tmdb:movie:78"},
          {"name":"b.mkv","path":"Col/b.mkv","type":"file","size":1000},
          {"name":"c.mkv","path":"Col/c.mkv","type":"file","size":1000,"tid":"raw:123"}
        ]}]}
        """))
        assertEquals("tmdb:movie:78", parsed[0].files[0].tid)
        assertNull(parsed[0].files[1].tid)
        assertNull(parsed[0].files[2].tid)
    }

    @Test fun collectionPartyVariantIgnoresSiblingProfileAndCollectionSize() {
        val f1 = MFile(0, "Film1.720p.mkv", "Col/Film1.720p.mkv", false, 0L, "https://ad/40a")
        val f2 = MFile(1, "Film2.2160p.mkv", "Col/Film2.2160p.mkv", false, 15_000_000_000L, "https://ad/40b")
        val col = Magnet(
            id = 40L, name = "Big Trilogy 2160p HDR", status = "Ready", statusCode = 4, size = 50_000_000_000L, downloaded = 50_000_000_000L,
            files = listOf(f1, f2), canRemove = true,
            aiTitle = AiTitle("Big Trilogy", null, "m", 1, "accepted", kind = "collection")
        )
        val item = prepareItems(listOf(col)).first()
        val siblingProfile = ru.suslikovanora.media.core.party.PartyVariant(
            key = "40|Col/Film2.2160p.mkv", label = "4K", quality = "4K", audio = "TrueHD Atmos", bitrate = 55.0, score = 500
        )
        val v1 = buildPartyVariant(item, f1, siblingProfile)
        assertEquals("720p", v1.quality)
        assertEquals("Stereo", v1.audio)
        assertEquals(0.0, v1.bitrate)
        assertFalse(v1.label.contains("GB"))
        assertFalse(v1.label.contains("Мбит/с"))
        assertTrue(v1.label.contains("из сборника «Big Trilogy»"))

        val exactProfile = siblingProfile.copy(key = "40|Col/Film1.720p.mkv", bitrate = 12.5)
        val v1Exact = buildPartyVariant(item, f1, exactProfile)
        assertEquals(12.5, v1Exact.bitrate)
        assertTrue(v1Exact.label.contains("12.5 Мбит/с"))
        assertTrue(v1Exact.label.contains("из сборника «Big Trilogy»"))

        // Index reuse and snapshot update
        val idx1 = FilmSourceIndex(listOf(item))
        assertEquals(2, idx1.candidateCount)
        assertEquals(1, idx1.find(item, f1).size)
        val solo = prepareItems(listOf(Magnet(
            id = 41L, name = "Film1 1080p", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Film1.1080p.mkv", "Film1.1080p.mkv", false, 5_000_000_000L, "https://ad/41", tid = "tmdb:movie:77")),
            canRemove = true, tid = "tmdb:movie:77"
        ))).first()
        val f1WithTid = f1.copy(tid = "tmdb:movie:77")
        val itemUpdated = prepareItems(listOf(col.copy(files = listOf(f1WithTid, f2)))).first()
        val idx2 = FilmSourceIndex(listOf(itemUpdated, solo))
        assertEquals(2, idx2.find(itemUpdated, f1WithTid).size)
    }

    @Test fun filmSourcesExcludeParentFolderYearForCollectionParts() {
        val solo = Magnet(
            id = 50L, name = "The Gift 2021", status = "Ready", statusCode = 4, size = 6_000_000_000L, downloaded = 6_000_000_000L,
            files = listOf(MFile(0, "The.Gift.2021.1080p.mkv", "The.Gift.2021.1080p.mkv", false, 6_000_000_000L, "https://ad/50")),
            canRemove = true,
            meta = MediaMeta("The Gift", "The Gift", 2021, "movie", "default", "tmdb", emptyList())
        )
        // Only parent folder has 2021; file itself has no tid and no year
        val colFolderYearOnly = Magnet(
            id = 51L, name = "Bundle 2021 [1080p]", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(0, "The Gift.mkv", "Bundle 2021/The Gift.mkv", false, 6_000_000_000L, "https://ad/51a"),
                MFile(1, "Other.mkv", "Bundle 2021/Other.mkv", false, 6_000_000_000L, "https://ad/51b")
            ),
            canRemove = true,
            aiTitle = AiTitle("Bundle 2021", null, "m", 1, "accepted", kind = "collection")
        )
        // Part with year in file.meta.year
        val colMetaYear = Magnet(
            id = 52L, name = "Bundle No Year", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(
                    0, "The Gift.mkv", "Bundle/The Gift.mkv", false, 6_000_000_000L, "https://ad/52a",
                    meta = MediaMeta("The Gift", "The Gift", 2021, "movie", "default", "tmdb", emptyList())
                ),
                MFile(1, "Other.mkv", "Bundle/Other.mkv", false, 6_000_000_000L, "https://ad/52b")
            ),
            canRemove = true,
            aiTitle = AiTitle("Bundle No Year", null, "m", 1, "accepted", kind = "collection")
        )
        // Part with year in filename itself
        val colFileYear = Magnet(
            id = 53L, name = "Anthology", status = "Ready", statusCode = 4, size = 12_000_000_000L, downloaded = 12_000_000_000L,
            files = listOf(
                MFile(0, "The Gift (2021).mkv", "Anthology/The Gift (2021).mkv", false, 6_000_000_000L, "https://ad/53a"),
                MFile(1, "Other.mkv", "Anthology/Other.mkv", false, 6_000_000_000L, "https://ad/53b")
            ),
            canRemove = true,
            aiTitle = AiTitle("Anthology", null, "m", 1, "accepted", kind = "collection")
        )
        val items = prepareItems(listOf(solo, colFolderYearOnly, colMetaYear, colFileYear))
        val fromSolo = findFilmSources(items, items[0], items[0].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertFalse("51|Bundle 2021/The Gift.mkv" in fromSolo)
        assertTrue("52|Bundle/The Gift.mkv" in fromSolo)
        assertTrue("53|Anthology/The Gift (2021).mkv" in fromSolo)

        val fromFolderOnly = findFilmSources(items, items[1], items[1].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        assertEquals(setOf("51|Bundle 2021/The Gift.mkv"), fromFolderOnly)
        assertTrue("50|The.Gift.2021.1080p.mkv" in findFilmSources(items, items[2], items[2].m.files[0]).map { watchKey(it.item.m.id, it.file) })
        assertTrue("50|The.Gift.2021.1080p.mkv" in findFilmSources(items, items[3], items[3].m.files[0]).map { watchKey(it.item.m.id, it.file) })

        // Exact reliable ID still matches without year
        val soloNoYear = Magnet(
            id = 54L, name = "Timeless", status = "Ready", statusCode = 4, size = 5_000_000_000L, downloaded = 5_000_000_000L,
            files = listOf(MFile(0, "Timeless.mkv", "Timeless.mkv", false, 5_000_000_000L, "https://ad/54")),
            canRemove = true, tid = "tmdb:movie:555001"
        )
        val colNoYearWithId = Magnet(
            id = 55L, name = "Pack", status = "Ready", statusCode = 4, size = 10_000_000_000L, downloaded = 10_000_000_000L,
            files = listOf(
                MFile(0, "Timeless.mkv", "Pack/Timeless.mkv", false, 5_000_000_000L, "https://ad/55a", tid = "tmdb:movie:555001"),
                MFile(1, "Other.mkv", "Pack/Other.mkv", false, 5_000_000_000L, "https://ad/55b")
            ),
            canRemove = true,
            aiTitle = AiTitle("Pack", null, "m", 1, "accepted", kind = "collection")
        )
        val idItems = prepareItems(listOf(soloNoYear, colNoYearWithId))
        assertEquals(
            setOf("54|Timeless.mkv", "55|Pack/Timeless.mkv"),
            findFilmSources(idItems, idItems[0], idItems[0].m.files[0]).map { watchKey(it.item.m.id, it.file) }.toSet()
        )
    }
}
