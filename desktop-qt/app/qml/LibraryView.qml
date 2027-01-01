import QtQuick
import Suslik.Native

// Страница медиатеки (LibraryView.kt): заголовок с поиском, «Продолжить просмотр», вид и сортировка, постеры по страницам.
Item {
    id: v
    property bool mine: false
    property int mineTab: 0
    readonly property int gutter: mine ? 28 : 36
    signal entryRequested(var entry)
    signal findRequested(string title)
    property bool wasEverVisible: visible
    onVisibleChanged: if (visible) wasEverVisible = true
    property alias category: lp.category
    readonly property alias model: lp
    signal versionsRequested(string title, var ids)

    signal togetherRequested(var magnetId, string path)
    function focusSearch() {
        if (mine && mineTab === 1) { historySection.focusSearch(); return }
        if (mine && mineTab === 2) { ratingsSection.focusSearch(); return }
        v.resetScroll()
        search.input.forceActiveFocus()
        search.input.selectAll()
    }

    TileMenu { id: tileMenu }
    signal playRequested(var magnetId, string path)
    signal flyTo(int tab, var rect, string poster)
    /// «Что посмотреть?» — во вкладку поиска с подбором по настроению
    signal discoverRequested()

    LibraryPage {
        id: lp
        library: lib
        mine: v.mine
        columns: Math.max(1, Math.floor((v.width - 2 * v.gutter + grid.gap)
                                       / ((v.mine ? 176 : 166) + grid.gap)))
        onVersionsRequested: (title, ids) => v.versionsRequested(title, ids)
        onPlayRequested: (id, path) => v.playRequested(id, path)
    }

    // новая страница — с самого верха
    readonly property int curPage: lp.page
    onCurPageChanged: {
        resetScroll()
        if (!mine) pageTrimTimer.restart()
    }
    Timer {
        id: pageTrimTimer
        interval: 350
        repeat: false
        onTriggered: Ui.trimMemory()
    }

    function resetScroll() {
        favoritesWheel.stop()
        flick.cancelFlick()
        flick.contentY = 0
    }

    function selectMineTab(t) {
        if (t === mineTab) return
        favoritesWheel.stop()
        flick.cancelFlick()
        viewMenu.close()
        tileMenu.close()
        mineTab = t
    }

    Column {
        id: mineHeader
        visible: v.mine
        x: v.gutter; y: 28
        width: parent.width - 2 * v.gutter
        spacing: 12
        z: 2

        Text {
            text: Ui.tx("sidebar.moya_mediateka")
            color: Theme.text
            font.family: Theme.unbounded
            font.weight: Font.Medium
            font.pixelSize: 24
        }

        Item {
            width: parent.width
            height: 44

            // Нижняя разделительная линия под вкладками
            Rectangle {
                anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
                height: 1
                color: Theme.line
            }

            Row {
                id: tabRow
                anchors { left: parent.left; top: parent.top; bottom: parent.bottom }
                spacing: 26
                Repeater {
                    id: tabRep
                    model: ["favorites", "history", "ratings"]
                    Btn {
                        id: tabBtn
                        required property int index
                        required property string modelData
                        readonly property bool active: v.mineTab === index
                        hoverUp: 1
                        Accessible.role: Accessible.PageTab
                        Accessible.name: tabLabel.text
                        Accessible.selected: active
                        Accessible.onPressAction: clicked()
                        activeFocusOnTab: true
                        Keys.onReturnPressed: clicked()
                        Keys.onSpacePressed: clicked()
                        width: tabLabel.implicitWidth + 4
                        height: parent.height
                        onClicked: v.selectMineTab(index)

                        Text {
                            id: tabLabel
                            anchors { horizontalCenter: parent.horizontalCenter; verticalCenter: parent.verticalCenter; verticalCenterOffset: -2 }
                            text: Ui.tx("mine_tabs." + tabBtn.modelData)
                            color: tabBtn.active ? Theme.text : (tabBtn.hovered || tabBtn.activeFocus) ? "#D6DBE4" : Theme.muted
                            font.family: Theme.onest
                            font.weight: tabBtn.active ? Font.Medium : Font.Normal
                            font.pixelSize: 14
                            Behavior on color { ColorAnimation { duration: Theme.simple ? 0 : 180 } }
                        }
                    }
                }
            }

            // Плавно скользящее подчёркивание активной вкладки
            Rectangle {
                readonly property Item targetTab: tabRep.count > v.mineTab ? tabRep.itemAt(v.mineTab) : null
                x: targetTab ? targetTab.x : 0
                width: targetTab ? targetTab.width : 0
                anchors.bottom: parent.bottom
                height: 2
                radius: 1
                z: 2
                color: Theme.accent
                Behavior on x { NumberAnimation { duration: Theme.simple ? 0 : 280; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
                Behavior on width { NumberAnimation { duration: Theme.simple ? 0 : 280; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
            }

            Row {
                anchors { right: parent.right; verticalCenter: parent.verticalCenter; verticalCenterOffset: -3 }
                spacing: 10
                readonly property bool shown: v.mineTab === 0
                enabled: shown
                visible: opacity > 0
                opacity: shown ? 1 : 0
                Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 160 } }

                PillButton {
                    text: Ui.tx("discover.library_shortcut")
                    icon: "sparkle"
                    onClicked: v.discoverRequested()
                }
                RefreshButton {
                    loading: lib.loading
                    onClicked: lib.refresh()
                }
            }

            // Правое действие для «Истории»: Очистить историю
            Btn {
                id: clearHistoryBtn
                readonly property bool shown: v.mineTab === 1 && historyModel.discordAccount
                opacity: shown ? 1 : 0
                visible: opacity > 0
                enabled_: shown
                Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 200 } }
                anchors { right: parent.right; verticalCenter: parent.verticalCenter; verticalCenterOffset: -3 }
                hoverUp: 1
                width: clearRow.implicitWidth + 8
                height: 28
                onClicked: historySection.toggleClearConfirm()
                Row {
                    id: clearRow
                    anchors.centerIn: parent
                    spacing: 6
                    Icon {
                        name: "trash"; size: 14
                        color: clearHistoryBtn.hovered ? Theme.text : Theme.muted
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Text {
                        text: Ui.tx("mine_tabs.clear")
                        color: clearHistoryBtn.hovered ? Theme.text : Theme.muted
                        font.family: Theme.onest; font.pixelSize: 13
                        anchors.verticalCenter: parent.verticalCenter
                        Behavior on color { ColorAnimation { duration: 150 } }
                    }
                }
            }

            // Правая сводка для «Моих оценок»
            Text {
                readonly property bool shown: v.mineTab === 2 && ratingsModel.discordAccount && ratingsModel.count > 0
                opacity: shown ? 1 : 0
                visible: opacity > 0
                Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 200 } }
                anchors { right: parent.right; verticalCenter: parent.verticalCenter; verticalCenterOffset: -3 }
                text: Ui.tx("mine_tabs.summary", { count: ratingsModel.count, avg: Number(ratingsModel.average).toFixed(1) })
                color: Theme.muted
                font.family: Theme.onest
                font.pixelSize: 13
            }
        }
    }

    HistorySection {
        id: historySection
        anchors { top: mineHeader.bottom; topMargin: 18; left: mineHeader.left; right: mineHeader.right; bottom: parent.bottom }
        active: v.mine && v.visible && v.mineTab === 1
        z: active ? 1 : 0
        opacity: active ? 1 : 0
        visible: opacity > 0
        enabled: active
        transform: Translate {
            x: Theme.simple ? 0 : (historySection.active ? 0 : (v.mineTab > 1 ? -18 : 18))
            Behavior on x { NumberAnimation { duration: Theme.simple ? 0 : 280; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
        }
        Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 220; easing.type: Easing.OutCubic } }
        onOpenEntry: entry => v.entryRequested(entry)
        onFind: title => v.findRequested(title)
    }

    RatingsSection {
        id: ratingsSection
        anchors { top: mineHeader.bottom; topMargin: 18; left: mineHeader.left; right: mineHeader.right; bottom: parent.bottom }
        active: v.mine && v.visible && v.mineTab === 2
        z: active ? 1 : 0
        opacity: active ? 1 : 0
        visible: opacity > 0
        enabled: active
        transform: Translate {
            x: Theme.simple ? 0 : (ratingsSection.active ? 0 : 14)
            Behavior on x { NumberAnimation { duration: Theme.simple ? 0 : 280; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
        }
        Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 220; easing.type: Easing.OutCubic } }
        onOpenEntry: entry => v.entryRequested(entry)
        onFind: title => v.findRequested(title)
    }

    Flickable {
        id: flick
        anchors.fill: parent
        anchors.topMargin: v.mine ? mineHeader.y + mineHeader.height : 0
        z: shown ? 1 : 0
        readonly property bool shown: !v.mine || v.mineTab === 0
        opacity: shown ? 1 : 0
        visible: opacity > 0
        enabled: shown
        transform: Translate {
            x: Theme.simple || !v.mine ? 0 : (flick.shown ? 0 : -18)
            Behavior on x { NumberAnimation { duration: Theme.simple ? 0 : 280; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
        }
        Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 220; easing.type: Easing.OutCubic } }
        contentHeight: content.height + 28 + 40
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        flickableDirection: Flickable.VerticalFlick
        LibraryWheel { id: favoritesWheel; viewport: flick }

        Column {
            id: content
            x: v.gutter; y: v.mine ? 26 : 28
            width: flick.width - 2 * v.gutter

            // заголовок: название, сколько всего, поиск, «Обновить»
            Item {
                width: parent.width
                height: (v.mine ? 0 : headRow.height + 18) + (err.visible ? err.height : 0)
                Item {
                    id: headRow
                    visible: !v.mine
                    width: parent.width; height: 44
                    PillButton {
                        id: discoverBtn
                        anchors { right: refresh.left; rightMargin: 10; verticalCenter: parent.verticalCenter }
                        visible: x > search.width + 12
                        text: Ui.tx("discover.library_shortcut")
                        icon: "sparkle"
                        onClicked: v.discoverRequested()
                    }
                    Field {
                        id: search
                        parent: v.mine ? listingHeader : headRow
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.right: v.mine ? viewBtn.left : undefined
                        anchors.rightMargin: v.mine ? 16 : 0
                        width: v.mine
                            ? Math.min(302, listingHeader.width - titleGroup.width - viewBtn.width - 36)
                            : Math.min(426, parent.width * 0.55)
                        trailingSpace: shortcut.visible ? shortcut.implicitWidth + 8 : 0
                        icon: "search"
                        placeholder: Ui.tx("library.poisk_po_nazvaniyu")
                        Text {
                            id: shortcut
                            anchors { right: parent.right; rightMargin: 16; verticalCenter: parent.verticalCenter }
                            visible: search.width >= 225 && !search.input.activeFocus && !search.text
                            text: "Ctrl K"; color: Theme.muted
                            font.family: Theme.onest; font.pixelSize: 12
                        }
                        onTextChanged: {
                            if (v.mine) queryTimer.restart()
                            else lp.query = text
                        }
                        onAccepted: if (v.mine && queryTimer.running) {
                            queryTimer.stop()
                            lp.query = text
                        }
                        Timer { id: queryTimer; interval: 120; onTriggered: lp.query = search.text }
                    }
                    RefreshButton {
                        id: refresh
                        anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                        loading: lib.loading
                        onClicked: lib.refresh()
                    }
                }
                // своя строка — только когда что-то не так
                Text {
                    id: err
                    visible: lib.statusKind === 2
                    bottomPadding: v.mine ? 10 : 0
                    anchors.top: v.mine ? parent.top : headRow.bottom
                    topPadding: 8; leftPadding: 2
                    width: parent.width
                    text: lib.status
                    color: Theme.bad
                    font.family: Theme.onest; font.pixelSize: 13
                    wrapMode: Text.Wrap
                }
            }

            ContinueBanner {
                width: parent.width
                page: lp
                visible: !v.mine && lp.query.trim() === "" && lp.category === 0 && shown
                compact: v.height < 870
                onTogetherRequested: (id, path) => v.togetherRequested(id, path)
            }

            // вид, сортировка, «только готовые» — одним меню справа
            Item {
                id: listingHeader
                width: parent.width
                height: v.mine ? 48 : 52

                Row {
                    id: titleGroup
                    anchors.verticalCenter: parent.verticalCenter
                    anchors.verticalCenterOffset: v.mine ? -1 : 0
                    spacing: 12
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: v.mine ? Ui.tx("library.moi_filmy") : Ui.tx("library.moya_biblioteka_alldebrid")
                        color: Theme.text
                        font.family: lp.viewMode === 1 ? Theme.onest : Theme.unbounded
                        font.weight: lp.viewMode === 1 ? Font.DemiBold : Font.Medium
                        font.pixelSize: lp.viewMode === 1 ? 28 : 24
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: lp.total
                        color: lp.viewMode === 1 ? Theme.muted : Theme.accent
                        font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
                    }
                }
                PillButton {
                    id: viewBtn
                    anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                    text: Ui.tx(["library.nazvanie", lp.hasAddedAt ? "library.snachala_novye" : "library.po_id", "library.razmer", "library.izbrannoe"][lp.sortBy] || "library.vid")
                    icon: v.mine ? "sort" : "funnel"
                    trailingIcon: v.mine ? "chevronDown" : ""
                    active: viewMenu.visible
                    onClicked: viewMenu.toggleFrom(viewBtn, true, 4)
                }
                SmMenu {
                    id: viewMenu
                    transformOrigin: Item.TopRight
                    SmMenuItem { tickColumn: true; tick: lp.viewMode === 0; text: Ui.tx("library.setka"); onTriggered: lp.viewMode = 0 }
                    SmMenuItem { tickColumn: true; tick: lp.viewMode === 1; text: Ui.tx("library.spisok"); onTriggered: lp.viewMode = 1 }
                    SmMenuSeparator {}
                    SmMenuItem { tickColumn: true; tick: lp.sortBy === 0; text: Ui.tx("library.nazvanie"); onTriggered: lp.sortBy = 0 }
                    SmMenuItem { tickColumn: true; tick: lp.sortBy === 1; text: Ui.tx(lp.hasAddedAt ? "library.snachala_novye" : "library.po_id"); onTriggered: lp.sortBy = 1 }
                    SmMenuItem { tickColumn: true; tick: lp.sortBy === 2; text: Ui.tx("library.razmer"); onTriggered: lp.sortBy = 2 }
                    SmMenuItem { tickColumn: true; tick: lp.sortBy === 3; text: Ui.tx("library.izbrannoe"); onTriggered: lp.sortBy = 3 }
                }
            }

            // «Мои фильмы» пусты
            Flickable {
                width: parent.width
                height: v.mine ? 58 : 54
                topMargin: v.mine ? 7 : 0
                flickableDirection: Flickable.HorizontalFlick
                contentWidth: filters.implicitWidth
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                Row {
                    id: filters
                    spacing: 8
                    Repeater {
                        model: ["search.vse", "library.filmy", "library.serialy", "library.anime", "library.multfilmy", "library.drugoe"]
                        PillButton {
                            required property int index
                            required property string modelData
                            text: Ui.tx(modelData)
                            active: lp.category === index
                            onClicked: lp.category = index
                        }
                    }
                }
            }

            Column {
                visible: lp.emptyMine && !lib.loading
                width: parent.width
                topPadding: 64; bottomPadding: 64
                Icon { anchors.horizontalCenter: parent.horizontalCenter; name: "bookmark"; size: 40; color: Theme.muted }
                Text { anchors.horizontalCenter: parent.horizontalCenter; topPadding: 14; text: Ui.tx("library.izbrannoe_pusto"); color: "white"; font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 16 }
                Text {
                    anchors.horizontalCenter: parent.horizontalCenter
                    width: Math.min(parent.width, 500)
                    horizontalAlignment: Text.AlignHCenter
                    wrapMode: Text.WordWrap
                    topPadding: 4
                    text: Ui.tx("library.izbrannoe_pusto_podskazka")
                    color: Theme.muted; font.family: Theme.onest; font.pixelSize: 14
                }
                Item { width: 1; height: 18 }
                LampButton { anchors.horizontalCenter: parent.horizontalCenter; text: Ui.tx("discover.library_empty_button"); onClicked: v.discoverRequested() }
            }

            Text {
                visible: v.mine && !lib.loading && !lp.emptyMine && lp.total === 0
                width: parent.width
                topPadding: 40
                horizontalAlignment: Text.AlignHCenter
                text: Ui.tx("search.nichego_ne_naydeno")
                color: Theme.muted; font.family: Theme.onest; font.pixelSize: 14
            }

            Item { width: 1; height: v.mine ? 10 : 4 }

            // Сетка своими силами: ширина и места плиток — целые пиксели (текст и постеры не «плывут» и не двоятся при
            // изменении размера), а когда плитка переходит в другой ряд или столбец, она переезжает плавно (как animateItem)
            Item {
                id: grid
                visible: lp.viewMode === 0
                width: parent.width
                readonly property int cols: Math.max(1, lp.columns)
                readonly property int gap: v.mine ? 16 : 14
                readonly property int rowGap: v.mine ? 30 : 20
                readonly property int tileW: Math.floor((width - (cols - 1) * gap) / cols)
                readonly property int tileH: Math.round(tileW * (v.mine ? 1.28 : 1.32)) + (v.mine ? 57 : 48)
                readonly property int count: lp.viewMode === 0 ? tileRepeater.count : 0
                height: count ? Math.ceil(count / cols) * (tileH + rowGap) - rowGap : 0
                Repeater {
                    id: tileRepeater
                    model: v.wasEverVisible && lp.viewMode === 0 ? lp.tiles : null
                    Tile {
                        id: cell
                        required property var film
                        required property int index
                        readonly property int col: index % grid.cols
                        readonly property int row: Math.floor(index / grid.cols)
                        t: film
                        libraryStyle: v.mine
                        page: lp
                        menu: tileMenu
                        x: col * (grid.tileW + grid.gap)
                        y: row * (grid.tileH + grid.rowGap)
                        width: grid.tileW
                        height: grid.tileH
                        onFlyTo: (tab, rect, poster) => v.flyTo(tab, rect, poster)

                        // переезд: плитка плавно съезжает на новое место только при смене ряда/столбца.
                        // Обычное растяжение по x/y при ресайзе окна анимировать не нужно — иначе плитки дёргаются.
                        property real placedX: NaN
                        property real placedY: NaN
                        property bool moved: false
                        onColChanged: { moved = true; Qt.callLater(place) }
                        onRowChanged: { moved = true; Qt.callLater(place) }
                        onXChanged: if (!moved) { placedX = x }
                        onYChanged: if (!moved) { placedY = y }
                        function place() {
                            if (moved && !isNaN(placedX) && !Theme.simple) {
                                shift.x += placedX - x
                                shift.y += placedY - y
                                slide.restart()
                            }
                            moved = false
                            placedX = x; placedY = y
                        }
                        Component.onCompleted: {
                            placedX = x
                            placedY = y
                            if (v.mine && v.visible && flick.shown && !Theme.simple) appear.start()
                        }
                        NumberAnimation on opacity {
                            id: appear
                            running: false
                            from: 0; to: 1
                            duration: 180
                            easing.type: Easing.OutCubic
                        }
                        transform: Translate { id: shift }
                        ParallelAnimation {
                            id: slide
                            NumberAnimation { target: shift; property: "x"; to: 0; duration: 420; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease }
                            NumberAnimation { target: shift; property: "y"; to: 0; duration: 420; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease }
                        }
                    }
                }
            }
            Column {
                visible: lp.viewMode === 1
                width: parent.width
                spacing: 12
                Repeater {
                    model: v.wasEverVisible && lp.viewMode === 1 ? lp.tiles : null
                    ListRow { required property var film; t: film; page: lp; menu: tileMenu; width: parent.width }
                }
            }
            PageBar {
                visible: lp.pageCount > 1
                width: parent.width
                page: lp
            }
        }
    }
}
