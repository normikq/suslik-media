import QtQuick

Item {
    id: view
    property bool active: false
    signal openEntry(var entry)
    signal find(string title)
    function focusSearch() {
        if (!ratingsModel.discordAccount) return
        resetScroll()
        field.input.forceActiveFocus()
        field.input.selectAll()
    }
    function resetScroll() {
        wheel.stop()
        grid.cancelFlick()
        grid.positionViewAtBeginning()
    }
    function reload() {
        if (!ratingsModel.discordAccount) return
        queryTimer.stop()
        account = true
        ratingsModel.load(sorts[sortIndex], field.text, selectedYear, kind)
    }

    property string kind: "all"
    readonly property var kinds: ["all", "movie", "tv"]
    property int sortIndex: 0
    property int selectedYear: 0
    readonly property var sorts: ["score_desc", "recent", "score_asc"]
    readonly property var entries: ratingsModel.items
    onSelectedYearChanged: if (active) reload()

    onActiveChanged: {
        if (active) {
            reload()
            Qt.callLater(resetScroll)
        } else {
            wheel.stop()
            grid.cancelFlick()
        }
    }
    LibraryWheel { id: wheel; viewport: grid }

    Connections {
        target: ratingsModel
        function onChanged() {
            if (view.active && ratingsModel.discordAccount && !view.account) {
                view.reload()
            }
            if (!ratingsModel.discordAccount) {
                queryTimer.stop()
                view.account = false
                view.selectedYear = 0
            }
        }
    }
    property bool account: false

    Timer { id: queryTimer; interval: 300; onTriggered: { view.resetScroll(); view.reload() } }

    Column {
        id: toolbar
        anchors { top: parent.top; left: parent.left; right: parent.right }
        Component.onCompleted: if (view.active && !view.account) Qt.callLater(view.reload)
        spacing: 0

        WatchSignIn { visible: !ratingsModel.discordAccount; width: parent.width }

        // Панель сортировки, фильтры и поиск
        Item {
            width: parent.width
            height: 84
            visible: ratingsModel.discordAccount

            Rectangle {
                id: sortGroup
                height: 38
                width: sortRow.implicitWidth + 6
                radius: 10
                color: "#151621"
                border.color: "#262736"

                // Плавно скользящий индикатор активной сортировки
                Rectangle {
                    readonly property Item activeBtn: sortRep.count > view.sortIndex ? sortRep.itemAt(view.sortIndex) : null
                    x: activeBtn ? (sortRow.x + activeBtn.x) : 3
                    y: 3
                    width: activeBtn ? activeBtn.width : 0
                    height: 32
                    radius: 7
                    color: "#483E76"
                    border.color: "#61559A"
                    Behavior on x { NumberAnimation { duration: Theme.simple ? 0 : 240; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
                    Behavior on width { NumberAnimation { duration: Theme.simple ? 0 : 240; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
                }

                Row {
                    id: sortRow
                    anchors.centerIn: parent
                    spacing: 2
                    Repeater {
                        id: sortRep
                        model: view.sorts
                        Btn {
                            id: sortBtn
                            required property int index
                            required property string modelData
                            readonly property bool active: view.sortIndex === index
                            hoverUp: 1
                            height: 32
                            width: sortTxt.implicitWidth + 28
                            onClicked: if (!active) {
                                view.sortIndex = index
                                view.resetScroll()
                                view.reload()
                            }
                            Rectangle {
                                anchors.fill: parent
                                radius: 7
                                color: !sortBtn.active && sortBtn.hovered ? "#202232" : "transparent"
                                Behavior on color { ColorAnimation { duration: 150 } }
                            }
                            Text {
                                id: sortTxt
                                anchors.centerIn: parent
                                text: Ui.tx("mine_tabs." + sortBtn.modelData)
                                color: sortBtn.active ? Theme.text : sortBtn.hovered ? "#E2E4F0" : Theme.muted
                                font.family: Theme.onest
                                font.weight: sortBtn.active ? Font.Medium : Font.Normal
                                font.pixelSize: 13
                                Behavior on color { ColorAnimation { duration: 160 } }
                            }
                        }
                    }
                }
            }

            Btn {
                id: yearBtn
                anchors { left: sortGroup.right; leftMargin: 14 }
                hoverUp: 1
                height: 38
                width: yearRow.implicitWidth + 26
                onClicked: yearMenu.toggleFrom(yearBtn, false, 6)
                Rectangle {
                    anchors.fill: parent
                    radius: 10
                    color: yearMenu.visible || yearBtn.hovered ? "#1F202E" : "#161722"
                    border.color: yearMenu.visible || yearBtn.hovered ? "#414258" : "#292A37"
                    Behavior on color { ColorAnimation { duration: 150 } }
                    Behavior on border.color { ColorAnimation { duration: 150 } }
                }
                Row {
                    id: yearRow
                    anchors.centerIn: parent
                    spacing: 8
                    Icon { name: "calendar"; size: 14; color: Theme.muted; anchors.verticalCenter: parent.verticalCenter }
                    Text {
                        text: view.selectedYear ? String(view.selectedYear) : Ui.tx("mine_tabs.all_years")
                        color: Theme.text
                        font.family: Theme.onest; font.pixelSize: 13
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Icon { name: "chevronDown"; size: 11; color: Theme.muted; anchors.verticalCenter: parent.verticalCenter }
                }
            }

            SmMenu {
                id: yearMenu
                SmMenuItem {
                    tickColumn: true
                    tick: view.selectedYear === 0
                    text: Ui.tx("mine_tabs.all_years")
                    onTriggered: { view.resetScroll(); view.selectedYear = 0 }
                }
                Instantiator {
                    model: ratingsModel.years
                    delegate: SmMenuItem {
                        required property int modelData
                        tickColumn: true
                        tick: view.selectedYear === modelData
                        text: String(modelData)
                        onTriggered: { view.resetScroll(); view.selectedYear = modelData }
                    }
                    onObjectAdded: (index, item) => yearMenu.insertItem(index + 1, item)
                    onObjectRemoved: (index, item) => yearMenu.removeItem(item)
                }
            }

            Row {
                id: kindGroup
                y: 46
                spacing: 4
                Repeater {
                    model: view.kinds
                    PillButton {
                        required property string modelData
                        height: 38
                        active: view.kind === modelData
                        text: Ui.tx("mine_tabs.kind_" + modelData)
                        onClicked: if (view.kind !== modelData) {
                            view.kind = modelData
                            view.resetScroll()
                            view.reload()
                        }
                    }
                }
            }

            Field {
                id: field
                y: kindGroup.y
                anchors.right: parent.right
                width: Math.max(0, Math.min(300, parent.width - kindGroup.width - 12))
                height: 38
                radius: 10
                icon: "search"
                placeholder: Ui.tx("mine_tabs.search")
                onTextChanged: if (ratingsModel.discordAccount) queryTimer.restart()
            }
        }

        Item { width: 1; height: 18; visible: ratingsModel.discordAccount }

        // Состояние загрузки / ошибки / пустого списка
        Text {
            visible: ratingsModel.discordAccount && (ratingsModel.error || !view.entries.length)
            width: parent.width
            topPadding: 16; bottomPadding: 16
            text: ratingsModel.error
                || (ratingsModel.busy ? Ui.tx("mine_tabs.loading")
                    : view.selectedYear ? Ui.tx("mine_tabs.empty_year", { year: view.selectedYear })
                    : Ui.tx("mine_tabs.empty"))
            color: ratingsModel.error ? Theme.bad : Theme.muted
            font.family: Theme.onest; font.pixelSize: 14
        }
    }

    GridView {
        id: grid
        anchors { top: toolbar.bottom; left: parent.left; right: parent.right; bottom: parent.bottom }
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        cacheBuffer: 240
        bottomMargin: 40
        cellWidth: Math.floor(width / Math.max(1, Math.floor(width / 164)))
        cellHeight: Math.round(Math.min(200, cellWidth - 14) * 1.5) + 77
        model: ratingsModel.discordAccount ? view.entries : []

        delegate: Item {
            id: tile
            required property var modelData
            width: grid.cellWidth
            height: grid.cellHeight
            readonly property var entry: modelData
            readonly property var friends: entry.friendsRating

            Btn {
                id: openTile
                anchors.horizontalCenter: parent.horizontalCenter
                width: Math.min(200, parent.width - 14)
                height: width * 1.5
                hoverUp: 1
                Accessible.name: tile.entry.title
                onClicked: view.openEntry(tile.entry)

                Rectangle {
                    anchors.fill: parent
                    radius: 10
                    color: Theme.film
                    border.color: openTile.hovered ? Theme.accentHover : Theme.line2
                    Icon { anchors.centerIn: parent; name: "film"; size: 30; color: Theme.muted }
                }
                RoundedImage {
                    anchors.fill: parent
                    radius: 10
                    source: tile.entry.poster ? "image://suslik" + tile.entry.poster : ""
                    sourceSize: Qt.size(342, 513)
                }
                Rectangle {
                    x: 8; y: 8
                    radius: 6
                    width: personal.implicitWidth + 16
                    height: 26
                    color: "#302219"
                    Row {
                        id: personal
                        anchors.centerIn: parent
                        spacing: 4
                        Icon {
                            anchors.verticalCenter: parent.verticalCenter
                            name: "star"; filled: true; size: 12; color: Theme.lamp
                        }
                        Text {
                            text: tile.entry.score
                            color: Theme.lamp
                            font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 14
                        }
                    }
                }
            }

            Column {
                anchors { top: openTile.bottom; topMargin: 6; left: openTile.left; right: openTile.right }
                spacing: 4
                Row {
                    width: parent.width
                    spacing: tile.entry.year ? 6 : 0
                    Text {
                        width: Math.max(0, parent.width - releaseYear.width - parent.spacing)
                        text: tile.entry.title || ""
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                        color: Theme.text
                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 14
                    }
                    Text {
                        id: releaseYear
                        text: tile.entry.year ? String(tile.entry.year) : ""
                        color: Theme.muted
                        font.family: Theme.onest; font.pixelSize: 12
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
                Row {
                    width: parent.width
                    spacing: 6
                    Item {
                        width: parent.width - removeBtn.width - parent.spacing
                        height: removeBtn.height
                        Rectangle {
                            anchors.verticalCenter: parent.verticalCenter
                            width: Math.min(parent.width, friendsScore.implicitWidth + 12)
                            height: 22
                            radius: 5
                            color: tile.friends?.count > 0 ? "#30263A" : "transparent"
                            Text {
                                id: friendsScore
                                anchors { left: parent.left; right: parent.right; margins: 6; verticalCenter: parent.verticalCenter }
                                elide: Text.ElideRight
                                text: tile.friends?.count > 0
                                    ? Ui.tx("mine_tabs.friends_score", { avg: Number(tile.friends.avg).toFixed(1) })
                                    : Ui.tx("mine_tabs.no_friends_scores")
                                color: tile.friends?.count > 0 ? Theme.lamp : Theme.muted
                                font.family: Theme.onest; font.pixelSize: 12
                            }
                        }
                    }
                    Btn {
                        id: removeBtn
                        width: 28; height: 28
                        hoverUp: 1
                        Accessible.name: Ui.tx("mine_tabs.remove_score")
                        onClicked: ratingsModel.removeRating(tile.entry.tid)
                        Icon { anchors.centerIn: parent; name: "close"; size: 13; color: removeBtn.hovered ? Theme.text : Theme.muted }
                    }
                }
            }
        }

        footer: Column {
            width: view.width
            visible: ratingsModel.discordAccount
            Item { width: 1; height: 14; visible: ratingsModel.hasMore }
            PillButton {
                anchors.horizontalCenter: parent.horizontalCenter
                visible: ratingsModel.hasMore
                enabled_: !ratingsModel.busy
                text: Ui.tx(ratingsModel.busy ? "mine_tabs.loading" : "mine_tabs.next")
                onClicked: ratingsModel.more()
            }
        }
    }
}
