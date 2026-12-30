package ru.suslikovanora.media.core

import org.json.JSONArray
import org.json.JSONObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LibraryStartupPerfTest {

    private fun magnet(id: Long, name: String, size: Long = 10_000_000_000L): Magnet = Magnet(
        id = id,
        name = name,
        status = "Ready",
        statusCode = 4,
        size = size,
        downloaded = size,
        files = listOf(MFile(0, "$name.mkv", "$name.mkv", false, size, null)),
        canRemove = true
    )

    private fun itemWithBase(name: String, base: String): LibraryItem =
        prepareItems(listOf(magnet(1L, name))).first().copy(baseTitle = base)

    @Test
    fun itemPartEdgeCases() {
        assertEquals(4, itemPart(itemWithBase("Rocky IV (1985) 1080p", "Rocky")))
        assertEquals(2, itemPart(itemWithBase("Тачки 2 / Cars 2 (2011) BDRip", "Тачки")))
        assertEquals(2, itemPart(itemWithBase("Тачки 2 / Cars 2 (2011) BDRip", "Cars")))
        assertNull(itemPart(itemWithBase("X-Men Days of Future Past (2014)", "X-Men")))
        assertEquals(3, itemPart(itemWithBase("X-Men 3 (2006)", "X-Men")))
        assertEquals(2, itemPart(itemWithBase("Dune Part 2 (2024)", "Dune")))
        assertEquals(3, itemPart(itemWithBase("Фильм Часть 3 (2020)", "Фильм")))
        assertEquals(2, itemPart(itemWithBase("Фильм 2-я часть (2020)", "Фильм")))
        // Parentheses & regex special chars in baseTitle
        assertEquals(2, itemPart(itemWithBase("Foo (Bar) 2 1080p", "Foo (Bar)")))
        assertEquals(4, itemPart(itemWithBase("A+B [C] IV 1080p", "A+B [C]")))
        assertEquals(2, itemPart(itemWithBase("Test.Title 2 WEB-DL", "Test.Title")))
        // Boundary checks: substring inside another word or 3-digit number must NOT match
        assertNull(itemPart(itemWithBase("MyRocky IV (1985)", "Rocky")))
        assertNull(itemPart(itemWithBase("Rocky 123 (1985)", "Rocky")))
        assertNull(itemPart(itemWithBase("Rocky IVX (1985)", "Rocky")))
        assertNull(itemPart(itemWithBase("Rocky IIa (1985)", "Rocky")))
        assertEquals(2, itemPart(itemWithBase("MyRocky Rocky 2 (1979)", "Rocky")))
        // Lowercase Roman numeral after baseTitle
        assertEquals(4, itemPart(itemWithBase("rocky iv 1080p", "Rocky")))
        // Explicit trailing whitespace handling
        assertNull(itemPart(itemWithBase("Rocky", "Rocky")))
    }

    @Test
    fun parseLibraryCapturesCachedMetaFields() {
        val meta = JSONObject()
            .put("title", "Унесённые призраками")
            .put("title_ru", "Унесённые призраками")
            .put("original", "Spirited Away")
            .put("year", 2001)
            .put("kind", "movie")
            .put("source", "tmdb")
            .put("poster", "/api/poster/img/w500/spirited.jpg")
            .put("animation", true)
            .put("lang", "ja")
            .put("posterQueries", JSONArray().put("Spirited Away (2001)"))
        val root = JSONObject().put("magnets", JSONArray().put(
            JSONObject()
                .put("id", 42)
                .put("name", "Spirited.Away.2001.1080p")
                .put("status", "Ready")
                .put("statusCode", 4)
                .put("meta", meta)
        ))
        val parsed = parseLibrary(root)
        assertEquals(1, parsed.size)
        val m = parsed[0].meta!!
        assertEquals("/api/poster/img/w500/spirited.jpg", m.poster)
        assertEquals("Унесённые призраками", m.titleRu)
        assertEquals(true, m.animation)
        assertEquals("ja", m.lang)
    }

    @Test
    fun benchmark500ReleasesPrepareGroupSort() {
        val list = (1..500).map { i ->
            val film = i % 100
            val year = 2000 + (film % 25)
            val res = when (i % 5) { 0 -> "2160p REMUX"; 1 -> "1080p BluRay"; 2 -> "1080p WEB-DL"; 3 -> "720p"; else -> "480p" }
            magnet(i.toLong(), "Film $film ($year) $res", (i % 5 + 1) * 5_000_000_000L)
        }
        val t0 = System.nanoTime()
        val prepared = prepareItems(list)
        val t1 = System.nanoTime()
        val (shown, versions) = groupVersions(prepared, VersionGrouping.AllMovieEditions) { null }
        val t2 = System.nanoTime()
        val sorted = versions.values.map { sortVersions(it) }
        val t3 = System.nanoTime()

        val prepareMs = (t1 - t0) / 1_000_000.0
        val groupMs = (t2 - t1) / 1_000_000.0
        val sortMs = (t3 - t2) / 1_000_000.0
        println("Android Core 500 releases: prepare=%.2fms group=%.2fms sort=%.2fms total=%.2fms (shown=%d groups=%d sorted=%d)"
            .format(prepareMs, groupMs, sortMs, prepareMs + groupMs + sortMs, shown.size, versions.size, sorted.size))
        assertEquals(100, shown.size)
        assertTrue(prepareMs + groupMs + sortMs < 5000.0)
    }
}
