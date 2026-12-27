import QtQuick

ListView {
    id: view
    property bool active: false
    property int gutter: 28
    signal openEntry(var entry)
    signal find(string title)
    function focusSearch() {
        if (!headerItem || !ratingsModel.discordAccount) return
        resetScroll()
        headerItem.searchField.input.forceActiveFocus()
        headerItem.searchField.input.selectAll()
    }
    function resetScroll() {
        wheel.stop()
        cancelFlick()
        positionViewAtBeginning()
    }
    function reload() {
        if (!headerItem || !ratingsModel.discordAccount) return
        queryTimer.stop()
        account = true
        ratingsModel.load(sorts[sortIndex], headerItem.searchField.text)
    }

    function pluralRatings(n) {
        const c = Math.abs(Number(n) || 0)
        const mod100 = c % 100
        const mod10 = c % 10
        if (mod100 >= 11 && mod100 <= 14) return Ui.tx("mine_tabs.rating_many", { count: c })
        if (mod10 === 1) return Ui.tx("mine_tabs.rating_one", { count: c })
        if (mod10 >= 2 && mod10 <= 4) return Ui.tx("mine_tabs.rating_few", { count: c })
        return Ui.tx("mine_tabs.rating_many", { count: c })
    }

    function entryYear(e) {
        const ts = Number(e && (e.updatedAt || e.createdAt))
        return ts > 0 ? new Date(ts).getFullYear() : 0
    }

    property int sortIndex: 0
    property int selectedYear: 0
    readonly property var sorts: ["score_desc", "recent", "score_asc"]
    readonly property var availableYears: {
        const set = {}
        const list = selectedYear ? [selectedYear] : []
        if (selectedYear) set[selectedYear] = true
        const raw = ratingsModel.items || []
        for (let i = 0; i < raw.length; ++i) {
            const y = entryYear(raw[i])
            if (y > 1970 && !set[y]) { set[y] = true; list.push(y) }
        }
        list.sort((a, b) => b - a)
        return list
    }
    readonly property var entries: {
        const raw = ratingsModel.items || []
        if (!selectedYear) return raw
        return raw.filter(e => entryYear(e) === selectedYear)
    }
    readonly property int summaryCount: selectedYear ? entries.length : ratingsModel.count
    readonly property real summaryAverage: {
        if (!selectedYear) return ratingsModel.average
        if (!entries.length) return 0
        let sum = 0
        for (let i = 0; i < entries.length; ++i) sum += Number(entries[i].score) || 0
        return sum / entries.length
    }

    clip: true
    boundsBehavior: Flickable.StopAtBounds
    reuseItems: true
    cacheBuffer: 240
    bottomMargin: 40
    model: ratingsModel.discordAccount ? entries : []
    onActiveChanged: {
        if (active && (!account || ratingsModel.error)) reload()
        if (!active) {
            wheel.stop()
            cancelFlick()
        }
    }
    LibraryWheel { id: wheel; viewport: view }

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

    header: Column {
        property alias searchField: field
        x: view.gutter
        width: view.width - 2 * view.gutter
        Component.onCompleted: if (view.active && !view.account) Qt.callLater(view.reload)
        spacing: 0

        WatchSignIn { visible: !ratingsModel.discordAccount; width: parent.width }

        // Панель сортировки, «Все годы», поиск
        Item {
            width: parent.width
            height: 40
            visible: ratingsModel.discordAccount

            Rectangle {
                id: sortGroup
                anchors.verticalCenter: parent.verticalCenter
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
                anchors { left: sortGroup.right; leftMargin: 14; verticalCenter: parent.verticalCenter }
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
                    model: view.availableYears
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

            Field {
                id: field
                anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                width: Math.max(180, Math.min(300, parent.width - (yearBtn.x + yearBtn.width) - 16))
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

    delegate: Item {
        id: rowItem
        required property var modelData
        x: view.gutter
        width: view.width - 2 * view.gutter
        height: 106
        readonly property var entry: modelData
        readonly property bool hovered: rowHover.hovered

        HoverHandler { id: rowHover }

        Rectangle {
            anchors { fill: parent; leftMargin: -8; rightMargin: -8; topMargin: 2; bottomMargin: 3 }
            radius: 10
            color: rowItem.hovered ? "#151622" : "transparent"
            Behavior on color { ColorAnimation { duration: 160 } }
        }

        MouseArea {
            id: rowMa
            anchors { left: parent.left; right: rightBox.left; top: parent.top; bottom: parent.bottom }
            cursorShape: Qt.PointingHandCursor
            onClicked: view.openEntry(rowItem.entry)
        }

        scale: Theme.simple ? 1 : (rowMa.pressed ? 0.992 : 1)
        Behavior on scale { NumberAnimation { duration: 150; easing.type: Easing.OutCubic } }

        // Широкий постер / обложка (16:9)
        Item {
            id: thumbBox
            x: 0
            anchors.verticalCenter: parent.verticalCenter
            width: 138; height: 78
            Rectangle {
                anchors.fill: parent
                radius: 10
                color: Theme.film
                border.color: rowItem.hovered ? "#3A3D54" : "#252736"
                Behavior on border.color { ColorAnimation { duration: 180 } }
            }
            RoundedImage {
                anchors.fill: parent
                radius: 10
                zoom: rowItem.hovered && !Theme.simple ? 1.05 : 1.0
                Behavior on zoom { NumberAnimation { duration: 260; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
                source: rowItem.entry.poster ? "image://suslik" + rowItem.entry.poster : ""
                sourceSize: Qt.size(276, 156)
            }
        }

        // Название + год, оценка друзей
        Column {
            anchors {
                left: thumbBox.right; leftMargin: 18
                right: rightBox.left; rightMargin: 20
                verticalCenter: parent.verticalCenter
            }
            spacing: 6

            Row {
                width: parent.width
                spacing: 10
                Text {
                    text: rowItem.entry.title || ""
                    textFormat: Text.PlainText
                    color: Theme.text
                    font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 16
                    elide: Text.ElideRight
                    width: Math.min(implicitWidth, Math.max(80, parent.width - (yearLbl.visible ? yearLbl.implicitWidth + 10 : 0)))
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    id: yearLbl
                    visible: Boolean(rowItem.entry.year)
                    text: String(rowItem.entry.year || "")
                    color: Theme.muted
                    font.family: Theme.onest; font.pixelSize: 14
                    anchors.verticalCenter: parent.verticalCenter
                }
            }

            Row {
                spacing: 5
                readonly property var sr: rowItem.entry.serverRating
                readonly property bool hasOtherRatings: Boolean(sr && sr.count > 0)

                Text {
                    visible: parent.hasOtherRatings
                    text: Ui.tx("mine_tabs.other_ratings")
                    color: "#8E90A6"
                    font.family: Theme.onest; font.pixelSize: 13
                    anchors.verticalCenter: parent.verticalCenter
                }
                Icon {
                    visible: parent.hasOtherRatings
                    name: "star"; filled: true; size: 13; color: "#F5B041"
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    visible: parent.hasOtherRatings
                    text: parent.hasOtherRatings ? Number(parent.sr.avg).toFixed(1) : ""
                    color: "#F5B041"
                    font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    visible: parent.hasOtherRatings
                    text: parent.hasOtherRatings ? " ·  " + view.pluralRatings(parent.sr.count) : ""
                    color: "#8E90A6"
                    font.family: Theme.onest; font.pixelSize: 13
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    visible: !parent.hasOtherRatings
                    text: Ui.tx("mine_tabs.unrated")
                    color: "#72748A"
                    font.family: Theme.onest; font.pixelSize: 13
                    anchors.verticalCenter: parent.verticalCenter
                }
            }
        }

        // Справа: крупная оценка пользователя + крестик удаления
        Row {
            id: rightBox
            anchors { right: parent.right; verticalCenter: parent.verticalCenter }
            spacing: 16

            Row {
                spacing: 7
                anchors.verticalCenter: parent.verticalCenter
                Icon {
                    name: "star"; filled: true; size: 20; color: "#F5B041"
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    text: String(rowItem.entry.score)
                    color: "#F5B041"
                    font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 20
                    anchors.verticalCenter: parent.verticalCenter
                }
            }

            Btn {
                id: removeBtn
                width: 32; height: 32
                hoverUp: 1.04
                anchors.verticalCenter: parent.verticalCenter
                onClicked: ratingsModel.removeRating(rowItem.entry.tid)
                Rectangle {
                    anchors.fill: parent; radius: 16
                    color: removeBtn.hovered ? "#252636" : "transparent"
                    Behavior on color { ColorAnimation { duration: 140 } }
                }
                Icon {
                    anchors.centerIn: parent
                    name: "close"; size: 13
                    color: removeBtn.hovered ? Theme.text : "#7A7C90"
                }
            }
        }

        // Тонкая разделительная линия снизу
        Rectangle {
            anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
            height: 1
            color: "#1F202D"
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
