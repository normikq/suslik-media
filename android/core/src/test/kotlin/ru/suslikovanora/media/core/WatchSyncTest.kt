package ru.suslikovanora.media.core

import org.json.JSONObject
import ru.suslikovanora.media.core.sync.OrderedAnchorQueue
import ru.suslikovanora.media.core.sync.SubtitleState
import ru.suslikovanora.media.core.sync.SyncStore
import ru.suslikovanora.media.core.sync.TrackEntry
import ru.suslikovanora.media.core.sync.WatchEntry
import ru.suslikovanora.media.core.sync.WatchSync
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WatchSyncTest {
    private class MemStore : SyncStore {
        val w = LinkedHashMap<String, WatchEntry>()
        val t = LinkedHashMap<String, TrackEntry>()
        override fun watch(key: String) = w[key]
        override fun putWatch(e: WatchEntry) { w[e.key] = e }
        override fun trackAt(key: String) = t[key]?.at ?: 0L
        override fun putTrack(e: TrackEntry) { t[e.key] = e }
        override fun allWatch() = w.values.toList()
        override fun allTracks() = t.values.toList()
        override var cursor: String? = null
    }

    @Test
    fun mirrorProgressRequiresTheSameServerTitle() {
        val (fullHd, ultraHd, linkedUltraHd, legacy) = parseLibrary(JSONObject("""
            {"magnets":[
              {"id":101,"name":"Blade.Runner.2099.S01.1080p","tid":"tmdb:tv:2099"},
              {"id":102,"name":"Blade.Runner.2099.S01.2160p","tid":"magnet:102"},
              {"id":102,"name":"Blade.Runner.2099.S01.2160p","tid":"tmdb:tv:2099"},
              {"id":103,"name":"Blade.Runner.2099.S01.720p"}
            ]}
        """.trimIndent()))
        assertFalse(WatchSync.canMirrorTitle(fullHd.tid, ultraHd.tid, null))
        assertFalse(WatchSync.canMirrorTitle(fullHd.tid, legacy.tid, null))
        assertFalse(WatchSync.canMirrorTitle(fullHd.tid, "tmdb:movie:2099", null))
        assertTrue(WatchSync.canMirrorTitle(fullHd.tid, linkedUltraHd.tid, null))
        assertTrue(WatchSync.canMirrorTitle("cid:s:blade_runner", "cid:s:blade_runner", "s:blade_runner"))
        assertFalse(WatchSync.canMirrorTitle("cid:s:blade_runner", "cid:s:blade_runner", null))
        assertFalse(WatchSync.canMirrorTitle(legacy.tid, legacy.tid, null))
    }

    @Test
    fun firstSyncUploadsEverythingThenOnlyNew() {
        val store = MemStore()
        store.putWatch(WatchEntry("1|a.mkv", 10_000, 100_000, 50))
        store.putWatch(WatchEntry("2|b.mkv", 20_000, 100_000, 90))
        val sync = WatchSync(store)
        val first = sync.request("u_1")
        assertEquals(0, first.body.getLong("since"))
        val keys = first.body.getJSONArray("watch").let { a -> (0 until a.length()).map { a.getJSONObject(it).getString("key") } }
        assertEquals(listOf("2|b.mkv", "1|a.mkv"), keys) // свежее первым
        sync.onResponse(first, JSONObject("""{"now":1000,"watch":[],"tracks":[]}"""))
        assertFalse(sync.hasPending)
        assertTrue(store.cursor!!.startsWith("u_1|1000|")) // третье поле — время устройства, до которого всё выгружено

        sync.noteWatch(WatchEntry("3|c.mkv", 5_000, 0, 1100))
        val next = sync.request("u_1")
        assertEquals(1000, next.body.getLong("since"))
        assertEquals(1, next.body.getJSONArray("watch").length())
        // Другой аккаунт на том же устройстве — снова всё
        assertEquals(0, sync.request("u_2").body.getLong("since"))
    }

    @Test
    fun sendsMeasuredPositionsAndMarksMirroredProgress() {
        val store = MemStore()
        store.putWatch(WatchEntry("1|a.mkv", 100_000, 100_000, 50, playbackPos = 90_000))
        store.putWatch(WatchEntry("2|b.mkv", 80_000, 80_000, 50, mirrored = true))
        val watch = WatchSync(store).request("u_1").body.getJSONArray("watch")
        assertEquals(100_000L, watch.getJSONObject(0).getLong("pos"))
        assertEquals(90_000L, watch.getJSONObject(0).getLong("playbackPos"))
        assertFalse(watch.getJSONObject(0).has("mirrored"))
        assertTrue(watch.getJSONObject(1).getBoolean("mirrored"))
        assertFalse(watch.getJSONObject(1).has("playbackPos"))
    }

    @Test
    fun aServerResetWinsAtTheSameTimestamp() {
        val store = MemStore()
        val key = "1|a.mkv"
        store.putWatch(WatchEntry(key, 45_000, 100_000, 500))
        val sync = WatchSync(store)
        val sent = sync.request("u_1")
        val response = JSONObject("""{"now":500,"watch":[{"key":"1|a.mkv","pos":0,"len":100000,"at":500}]}""")
        assertEquals(1, sync.onResponse(sent, response))
        assertEquals(0L, store.watch(key)?.pos)
        assertEquals(0, sync.onResponse(sync.request("u_1"), response))
    }

    @Test
    fun newerRemoteWinsOlderIsIgnored() {
        val store = MemStore()
        store.cursor = "u_1|10"
        store.putWatch(WatchEntry("1|a.mkv", 10_000, 100_000, 500))
        val sync = WatchSync(store)
        val sent = sync.request("u_1")
        val n = sync.onResponse(sent, JSONObject("""
            {"now":20,"watch":[
              {"key":"1|a.mkv","pos":90000,"len":100000,"at":400},
              {"key":"2|b.mkv","pos":30000,"len":0,"at":700}],
             "tracks":[{"key":"m2","audio":"Дубляж [Russian]","spu":null,"sidecar":null,"at":700}]}
        """.trimIndent()))
        assertEquals(2, n)
        assertEquals(10_000, store.w["1|a.mkv"]!!.pos) // своё новее
        assertEquals(30_000, store.w["2|b.mkv"]!!.pos)
        assertEquals("Дубляж [Russian]", store.t["m2"]!!.audio)
        assertNull(store.t["m2"]!!.spu)
    }

    @Test
    fun replacedWhileSendingStaysQueued() {
        val store = MemStore()
        store.cursor = "u_1|10"
        val sync = WatchSync(store)
        sync.noteWatch(WatchEntry("1|a.mkv", 10_000, 0, 100))
        val sent = sync.request("u_1")
        sync.noteWatch(WatchEntry("1|a.mkv", 20_000, 0, 200))
        // Сервер вернул наше старое — новее в очереди, хранилище не трогаем
        sync.onResponse(sent, JSONObject("""{"now":30,"watch":[{"key":"1|a.mkv","pos":10000,"len":0,"at":100}]}"""))
        assertTrue(sync.hasPending)
        assertNull(store.w["1|a.mkv"])
    }

    private fun keys(s: WatchSync.Sent) = s.body.getJSONArray("watch").let { a -> (0 until a.length()).map { a.getJSONObject(it).getString("key") } }

    @Test
    fun unsentQueueSurvivesRestart() {
        val store = MemStore()
        val sync = WatchSync(store)
        sync.onResponse(sync.request("u_1"), JSONObject("""{"now":1000,"watch":[],"tracks":[]}"""))
        val mark = store.cursor!!.split('|')[2].toLong()
        // Смотрели, приложение убили до отправки: в хранилище есть, в памяти очереди уже нет
        store.putWatch(WatchEntry("1|a.mkv", 10_000, 100_000, mark + 5))
        store.putWatch(WatchEntry("2|old.mkv", 10_000, 100_000, mark - 5)) // старее границы: уже ушло раньше
        store.putTrack(TrackEntry("m1", "A", null, null, mark + 6))
        val after = WatchSync(store)
        val sent = after.request("u_1")
        assertEquals(1000, sent.body.getLong("since"))
        assertEquals(listOf("1|a.mkv"), keys(sent))
        assertEquals("m1", sent.body.getJSONArray("tracks").getJSONObject(0).getString("key"))
    }

    @Test
    fun oldCursorWithoutMarkReloadsStore() {
        val store = MemStore()
        store.cursor = "u_1|10"
        store.putWatch(WatchEntry("1|a.mkv", 10_000, 0, 50))
        assertEquals(listOf("1|a.mkv"), keys(WatchSync(store).request("u_1")))
    }

    @Test
    fun cursorWaitsForLastBatch() {
        val store = MemStore()
        repeat(WatchSync.BATCH + 3) { store.putWatch(WatchEntry("$it|a.mkv", 10_000, 0, 100L + it)) }
        val sync = WatchSync(store)
        val first = sync.request("u_1")
        assertTrue(first.more)
        sync.onResponse(first, JSONObject("""{"now":1000}"""))
        assertNull(store.cursor) // оборвись всё здесь — следующий запуск начнёт заново, а не потеряет остаток
        val second = sync.request("u_1") // тот же процесс: очередь не пересобирается, уходит остаток
        assertEquals(0, second.body.getLong("since"))
        assertEquals(3, second.body.getJSONArray("watch").length())
        assertFalse(second.more)
        sync.onResponse(second, JSONObject("""{"now":1100}"""))
        assertTrue(store.cursor!!.startsWith("u_1|1100|"))
        assertFalse(sync.hasPending)
    }

    @Test
    fun cursorMarkStaysWhileQueueNotDrained() {
        val store = MemStore()
        store.cursor = "u_1|10|77"
        val sync = WatchSync(store)
        val sent = sync.request("u_1")
        sync.noteWatch(WatchEntry("1|a.mkv", 10_000, 0, 5)) // заметили, пока шёл запрос
        sync.onResponse(sent, JSONObject("""{"now":20}"""))
        assertEquals("u_1|20|77", store.cursor)
    }

    @Test
    fun remoteWinDropsStalePending() {
        val store = MemStore()
        store.cursor = "u_1|10|0"
        val sync = WatchSync(store)
        sync.noteTrack(TrackEntry("m5", "ru", null, null, 100))
        sync.noteWatch(WatchEntry("1|a.mkv", 1_000, 0, 100))
        val sent = WatchSync(store).request("u_1") // чужой запрос, чтобы в ответе пришло новее нашего
        sync.onResponse(sent, JSONObject("""{"now":30,
            "watch":[{"key":"1|a.mkv","pos":9000,"len":0,"at":200}],
            "tracks":[{"key":"m5","audio":"orig","spu":null,"sidecar":null,"at":200}]}"""))
        assertEquals(9_000, store.w["1|a.mkv"]!!.pos)
        assertFalse(sync.hasPending)
        // Следующий выбор не должен подтянуть старую озвучку "ru"
        sync.noteTrack(TrackEntry("m5", null, "sub", null, 300))
        val t = sync.request("u_1").body.getJSONArray("tracks").getJSONObject(0)
        assertTrue(t.isNull("audio"))
        assertEquals("sub", t.getString("spu"))
    }

    @Test
    fun trackChoicesMergeAndKeys() {
        val store = MemStore()
        store.cursor = "u_1|10"
        val sync = WatchSync(store)
        sync.noteTrack(TrackEntry("m5", "A", null, null, 100))
        sync.noteTrack(TrackEntry("m5", null, "__off__", null, 120))
        val t = sync.request("u_1").body.getJSONArray("tracks").getJSONObject(0)
        assertEquals("A", t.getString("audio"))
        assertEquals("__off__", t.getString("spu"))
        assertEquals(120, t.getLong("at"))
        assertEquals("m42", WatchSync.filmKeyOf("42|Season 1/E01.mkv"))
        assertNull(WatchSync.filmKeyOf("https://x/y"))
        assertTrue(WatchSync.eligible("u_123"))
        assertFalse(WatchSync.eligible("shared"))
        assertFalse(WatchSync.eligible(null))
    }

    @Test
    fun trackQualityAndCidSync() {
        val store = MemStore()
        store.cursor = "u_1|10"
        val sync = WatchSync(store)
        sync.noteTrack(TrackEntry("m5", "HDRezka", "__off__", null, 150, "2160p", "s:fallout:s1"))
        val t = sync.request("u_1").body.getJSONArray("tracks").getJSONObject(0)
        assertEquals("HDRezka", t.getString("audio"))
        assertEquals("2160p", t.getString("quality"))
        assertEquals("s:fallout:s1", t.getString("cid"))

        val sent = sync.request("u_1")
        sync.onResponse(sent, JSONObject("""{"now":30,"watch":[],
            "tracks":[{"key":"m6","audio":"Dub","spu":null,"sidecar":null,"at":250,"quality":"1080p","cid":"s:fallout:s1"}]}"""))
        assertEquals("1080p", store.t["m6"]?.quality)
        assertEquals("s:fallout:s1", store.t["m6"]?.cid)
    }

    @Test
    fun orderedAnchorQueuePreservesBoundariesAndSnapshotRemoval() {
        val queue = OrderedAnchorQueue(maxSize = 4)
        val e1 = queue.enqueue(WatchEntry("42|film.mkv", 0, 100_000, 1000, subState = SubtitleState.OFF))
        val e2 = queue.enqueue(WatchEntry("42|film.mkv", 18_000, 100_000, 18_000), progress = true)
        val e3 = queue.enqueue(WatchEntry("42|film.mkv", 28_000, 100_000, 18_000), seek = true)
        assertEquals(3, queue.size)
        val snap = queue.snapshot(10)
        assertEquals(listOf(e1.seq, e2.seq, e3.seq), snap.map { it.seq })
        assertTrue(snap[1].toJson().getBoolean("progress"))
        assertTrue(snap[2].toJson().getBoolean("seek"))
        assertEquals("off", snap[0].toJson().getJSONObject("subState").getString("state"))

        // Event added while request is in flight survives removeSent(snap)
        val e4 = queue.enqueue(WatchEntry("42|film.mkv", 38_000, 100_000, 28_000), seek = true)
        queue.removeSent(snap)
        assertEquals(listOf(e4.seq), queue.snapshot(10).map { it.seq })

        // Bounded queue drops oldest when full
        queue.enqueue(WatchEntry("42|film.mkv", 48_000, 100_000, 38_000))
        queue.enqueue(WatchEntry("42|film.mkv", 58_000, 100_000, 48_000))
        queue.enqueue(WatchEntry("42|film.mkv", 68_000, 100_000, 58_000))
        queue.enqueue(WatchEntry("42|film.mkv", 78_000, 100_000, 68_000))
        assertEquals(4, queue.size)
        assertEquals(48_000L, queue.snapshot(10).first().entry.pos)
        queue.clear()
        assertTrue(queue.isEmpty)
    }

    @Test
    fun watchEntrySerializesSubtitleStateAndSeq() {
        val store = MemStore()
        store.cursor = "u_1|10"
        val sync = WatchSync(store)
        sync.noteWatch(WatchEntry("1|f.mkv", 60_000, 120_000, 500, subState = SubtitleState.on("ru-RU", "Надписи"), seq = 7))
        val obj = sync.request("u_1").body.getJSONArray("watch").getJSONObject(0)
        assertEquals(7L, obj.getLong("seq"))
        val sub = obj.getJSONObject("subState")
        assertEquals("on", sub.getString("state"))
        assertEquals("ru-RU", sub.getString("lang"))
        assertEquals("Надписи", sub.getString("label"))
    }
}
