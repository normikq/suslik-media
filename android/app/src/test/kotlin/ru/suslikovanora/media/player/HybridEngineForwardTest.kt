package ru.suslikovanora.media.player

import kotlin.test.Test
import kotlin.test.assertEquals

class HybridEngineForwardTest {
    @Test fun seekCompletedForwardedOnlyFromActiveEngine() {
        var activeId = 1
        val receivedSeeks = mutableListOf<Long>()
        val receivedTimes = mutableListOf<Int>()
        val sink = object : EngineListener {
            override fun seekCompleted(positionMs: Long) { receivedSeeks += positionMs }
            override fun timeChanged() { receivedTimes += 1 }
        }
        val fromEngine1 = HybridEngine.forwardListener(isActive = { activeId == 1 }, target = { sink })
        val fromEngine2 = HybridEngine.forwardListener(isActive = { activeId == 2 }, target = { sink })

        // Active engine 1 delivers seekCompleted; inactive engine 2 is ignored
        fromEngine1.seekCompleted(110_000L)
        fromEngine2.seekCompleted(999_000L)
        assertEquals(listOf(110_000L), receivedSeeks)

        // Switch active engine to 2: old engine 1 callbacks are now dropped
        activeId = 2
        fromEngine1.seekCompleted(120_000L)
        fromEngine1.timeChanged()
        fromEngine2.seekCompleted(130_000L)
        fromEngine2.timeChanged()
        assertEquals(listOf(110_000L, 130_000L), receivedSeeks)
        assertEquals(1, receivedTimes.size)
    }
}
