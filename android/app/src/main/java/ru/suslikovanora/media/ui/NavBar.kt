package ru.suslikovanora.media.ui

import ru.suslikovanora.media.core.*

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ru.suslikovanora.media.tr

enum class Tab(val label: String) {
    Links(tr("add.ssylka")),
    Library(tr("navbar.biblioteka")),
    Mine(tr("navbar.moi")),
    History(tr("history.tab")),
    Together(tr("navbar.vmeste")),
    Search(tr("navbar.poisk"))
}

private val bottomTabs = Tab.entries.filterNot { it == Tab.Links }
private val addTabs = listOf(Tab.Search, Tab.Links)
internal val Tab.bottomDestination: Tab get() = if (this == Tab.Links) Tab.Search else this

/**
 * Bottom navigation uses the desktop palette and a sliding active item.
 * Remote control: [focus] lands on the active tab, [onFocused] tells whether one of the tabs has focus.
 * [locked]: tabs closed for now (a guest of a room watches the room's film: the library is closed until they leave).
 * [dot]: a small red dot on the tab (in a room: on «Вместе»).
 */
@Composable
fun NavBar(
    current: Tab, onSelect: (Tab) -> Unit, modifier: Modifier = Modifier, focus: FocusRequester? = null, onFocused: (Boolean) -> Unit = {},
    locked: Set<Tab> = emptySet(), dot: Set<Tab> = emptySet()
) {
    val activeTab = current.bottomDestination
    Box(modifier.fillMaxWidth().padding(top = 6.dp, bottom = 8.dp), contentAlignment = Alignment.Center) {
        BoxWithConstraints(
            Modifier.widthIn(max = 440.dp).fillMaxWidth().padding(horizontal = 10.dp)
                .shadow(20.dp, RoundedCornerShape(26.dp), ambientColor = Color.Black.copy(alpha = 0.6f))
                .clip(RoundedCornerShape(26.dp)).background(Sm.glassSide)
                .border(1.dp, Sm.glassEdge, RoundedCornerShape(26.dp))
                .padding(4.dp).height(50.dp)
        ) {
            val itemW = maxWidth / bottomTabs.size
            val x by animateDpAsState(itemW * bottomTabs.indexOf(activeTab), tween(420, easing = Sm.ease), label = "lens")
            Box(
                Modifier.offset(x = x).width(itemW).fillMaxHeight()
                    .shadow(12.dp, RoundedCornerShape(22.dp), ambientColor = Sm.accent, spotColor = Sm.accent)
                    .clip(RoundedCornerShape(22.dp)).background(Sm.accent)
                    .border(1.dp, Sm.accentEdge, RoundedCornerShape(22.dp))
            )
            Row(Modifier.fillMaxSize().onFocusChanged { onFocused(it.hasFocus) }.selectableGroup(), horizontalArrangement = Arrangement.SpaceEvenly) {
                for (t in bottomTabs) {
                    val active = t == activeTab
                    val off = t in locked
                    val color by animateColorAsState(if (active) Sm.accentInk else if (off) Sm.muted.copy(alpha = 0.45f) else Sm.muted, tween(200), label = "tab")
                    Column(
                        Modifier.weight(1f).fillMaxHeight()
                            .then(if (active && focus != null) Modifier.focusRequester(focus) else Modifier)
                            .focusRing(RoundedCornerShape(22.dp), color = Color.White)
                            .selectable(selected = active, enabled = !off, role = Role.Tab,
                                interactionSource = remember { MutableInteractionSource() }, indication = null) {
                                if (!active) onSelect(t)
                            },
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        Box {
                            TabIcon(t, color)
                            // In a room: a red dot on «Вместе», as the «live» line in the player
                            if (t in dot) Box(Modifier.align(Alignment.TopEnd).offset(x = 4.dp, y = (-2).dp).size(6.dp).clip(androidx.compose.foundation.shape.CircleShape).background(Color(0xFFE5484D)))
                        }
                        Text(if (t == Tab.Search) tr("add.dobavit") else t.label, color = color, fontFamily = Onest,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium, fontSize = 10.5.sp, maxLines = 1,
                            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp))
                    }
                }
            }
        }
    }
}

@Composable
internal fun AddSectionTabs(current: Tab, onSelect: (Tab) -> Unit, modifier: Modifier = Modifier) {
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    SingleChoiceSegmentedButtonRow(modifier.fillMaxWidth()) {
        addTabs.forEachIndexed { index, destination ->
            SegmentedButton(
                selected = current == destination,
                onClick = {
                    if (current != destination) {
                        focus.clearFocus()
                        keyboard?.hide()
                        onSelect(destination)
                    }
                },
                shape = SegmentedButtonDefaults.itemShape(index, addTabs.size),
                colors = SegmentedButtonDefaults.colors(
                    activeContainerColor = Sm.glassFillHover, activeContentColor = Sm.accent, activeBorderColor = Sm.accentEdge,
                    inactiveContainerColor = Sm.glassSide, inactiveContentColor = Sm.muted, inactiveBorderColor = Sm.line2
                )
            ) {
                Text(destination.label)
            }
        }
    }
}

/** Crisp line icons drawn with Canvas, matching the desktop application. */
@Composable
private fun TabIcon(tab: Tab, color: Color) {
    when (tab) {
        Tab.Links -> LinkChainIcon(color = color, size = 18.dp)
        Tab.Library -> GridIcon(color = color, size = 17.dp)
        Tab.Mine -> BookmarkIcon(filled = false, color = color, size = 18.dp)
        Tab.History -> HistoryIcon(color)
        Tab.Together -> PeopleIcon(color = color, size = 18.dp)
        Tab.Search -> Canvas(Modifier.size(18.dp)) {
            val radius = size.minDimension * 0.34f
            val vertical = Offset(0f, radius)
            val horizontal = Offset(radius, 0f)
            val stroke = 1.8.dp.toPx()
            drawLine(color, center - vertical, center + vertical, stroke, StrokeCap.Round)
            drawLine(color, center - horizontal, center + horizontal, stroke, StrokeCap.Round)
        }
    }
}

@Composable
internal fun HistoryIcon(color: Color) {
    Canvas(Modifier.size(18.dp)) {
        val stroke = 1.6.dp.toPx()
        val r = size.minDimension * 0.4f
        drawArc(color, 208f, 308f, false, center - Offset(r, r), Size(r * 2, r * 2), style = Stroke(stroke, cap = StrokeCap.Round))
        val corner = Offset(center.x - r, center.y - r * 0.8f)
        drawLine(color, corner, corner + Offset(0f, r * 0.7f), stroke, StrokeCap.Round)
        drawLine(color, corner + Offset(0f, r * 0.7f), corner + Offset(r * 0.55f, r * 0.7f), stroke, StrokeCap.Round)
        drawLine(color, center - Offset(0f, r * 0.55f), center, stroke, StrokeCap.Round)
        drawLine(color, center, center + Offset(r * 0.4f, r * 0.2f), stroke, StrokeCap.Round)
    }
}
