import QtQuick

Flickable {
    id: view
    property bool active: false
    property bool confirmOpen: false
    signal openEntry(var entry)
    signal find(string title)
    function focusSearch() { field.input.forceActiveFocus(); field.input.selectAll() }
    function toggleClearConfirm() { confirmOpen = !confirmOpen }
    function reload() {
        account = historyModel.discordAccount
        historyModel.load(filters[filterIndex], field.text)
    }

    function entryYear(e) {
        const ts = Number(e && e.lastWatchedAt)
        return ts > 0 ? new Date(ts).getFullYear() : 0
    }

    property int filterIndex: 0
    property int selectedYear: 0
    readonly property var filters: ["all", "completed", "in_progress"]
    readonly property var availableYears: {
        const set = {}
        const list = []
        const raw = historyModel.items || []
        for (let i = 0; i < raw.length; ++i) {
            const y = entryYear(raw[i])
            if (y > 1970 && !set[y]) { set[y] = true; list.push(y) }
        }
        list.sort((a, b) => b - a)
        return list
    }
    readonly property var entries: {
        const raw = historyModel.items || []
        if (!selectedYear) return raw
        return raw.filter(e => entryYear(e) === selectedYear)
    }

    contentHeight: body.implicitHeight + 40
    clip: true
    boundsBehavior: Flickable.StopAtBounds
    flickableDirection: Flickable.VerticalFlick
    onActiveChanged: if (active) { scrollAnim.stop(); contentY = 0; scrollTarget = 0; confirmOpen = false; reload() }

    property real scrollTarget: 0
    NumberAnimation {
        id: scrollAnim
        target: view
        property: "contentY"
        duration: Theme.simple ? 0 : 220
        easing.type: Easing.OutCubic
    }
    onDragStarted: { scrollAnim.stop(); scrollTarget = contentY }
    WheelHandler {
        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
        onWheel: (ev) => {
            const dy = ev.pixelDelta.y !== 0 ? ev.pixelDelta.y : ev.angleDelta.y / 120 * 120
            const maxY = Math.max(0, view.contentHeight - view.height)
            const base = scrollAnim.running ? view.scrollTarget : view.contentY
            view.scrollTarget = Math.max(0, Math.min(maxY, base - dy))
            if (Theme.simple) {
                view.contentY = view.scrollTarget
            } else {
                scrollAnim.stop()
                scrollAnim.to = view.scrollTarget
                scrollAnim.start()
            }
        }
    }

    function dateGroup(at) {
        const today = new Date()
        today.setHours(0, 0, 0, 0)
        if (at >= today.getTime()) return Ui.tx("mine_tabs.today")
        const yesterday = new Date(today.getTime())
        yesterday.setDate(today.getDate() - 1)
        if (at >= yesterday.getTime()) return Ui.tx("mine_tabs.yesterday")
        const monday = new Date(today.getTime())
        monday.setDate(today.getDate() - (today.getDay() + 6) % 7)
        if (at >= monday.getTime()) return Ui.tx("mine_tabs.this_week")
        const date = new Date(at)
        if (isNaN(date.getTime())) return Ui.tx("mine_tabs.earlier")
        const month = Qt.locale("ru").standaloneMonthName(date.getMonth())
        if (!month) return date.getFullYear().toString()
        const label = month.charAt(0).toUpperCase() + month.slice(1)
        return date.getFullYear() === today.getFullYear() ? label : label + " " + date.getFullYear()
    }

    Connections {
        target: historyModel
        function onChanged() {
            if (view.active && historyModel.discordAccount && !view.account) {
                view.account = true
                view.reload()
            }
            if (!historyModel.discordAccount) view.account = false
            if (view.selectedYear && view.availableYears.indexOf(view.selectedYear) < 0) view.selectedYear = 0
        }
    }
    property bool account: false

    Timer { id: queryTimer; interval: 300; onTriggered: view.reload() }

    Column {
        id: body
        x: 36
        width: view.width - 72
        spacing: 0

        WatchSignIn { visible: !historyModel.discordAccount; width: parent.width }

        // Панель фильтров: сегменты, «Все годы», поиск справа
        Item {
            width: parent.width
            height: 40
            visible: historyModel.discordAccount

            Rectangle {
                id: filterGroup
                anchors.verticalCenter: parent.verticalCenter
                height: 38
                width: filterRow.implicitWidth + 6
                radius: 10
                color: "#151621"
                border.color: "#262736"

                // Плавно скользящий индикатор активного фильтра
                Rectangle {
                    readonly property Item activeBtn: filterRep.count > view.filterIndex ? filterRep.itemAt(view.filterIndex) : null
                    x: activeBtn ? (filterRow.x + activeBtn.x) : 3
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
                    id: filterRow
                    anchors.centerIn: parent
                    spacing: 2
                    Repeater {
                        id: filterRep
                        model: view.filters
                        Btn {
                            id: segBtn
                            required property int index
                            required property string modelData
                            readonly property bool active: view.filterIndex === index
                            hoverUp: 1
                            height: 32
                            width: segTxt.implicitWidth + 28
                            onClicked: { view.filterIndex = index; view.reload() }
                            Rectangle {
                                anchors.fill: parent
                                radius: 7
                                color: !segBtn.active && segBtn.hovered ? "#202232" : "transparent"
                                Behavior on color { ColorAnimation { duration: 150 } }
                            }
                            Text {
                                id: segTxt
                                anchors.centerIn: parent
                                text: Ui.tx("mine_tabs." + segBtn.modelData)
                                color: segBtn.active ? Theme.text : segBtn.hovered ? "#E2E4F0" : Theme.muted
                                font.family: Theme.onest
                                font.weight: segBtn.active ? Font.Medium : Font.Normal
                                font.pixelSize: 13
                                Behavior on color { ColorAnimation { duration: 160 } }
                            }
                        }
                    }
                }
            }

            Btn {
                id: yearBtn
                anchors { left: filterGroup.right; leftMargin: 12; verticalCenter: parent.verticalCenter }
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
                    onTriggered: view.selectedYear = 0
                }
                Instantiator {
                    model: view.availableYears
                    delegate: SmMenuItem {
                        required property int modelData
                        tickColumn: true
                        tick: view.selectedYear === modelData
                        text: String(modelData)
                        onTriggered: view.selectedYear = modelData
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
                onTextChanged: if (view.active) queryTimer.restart()
            }
        }

        // Подтверждение очистки истории (плавное раскрытие)
        Item {
            id: confirm
            width: parent.width
            height: view.confirmOpen ? 58 : 0
            opacity: view.confirmOpen ? 1 : 0
            visible: height > 0
            clip: true
            Behavior on height { NumberAnimation { duration: Theme.simple ? 0 : 220; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
            Behavior on opacity { NumberAnimation { duration: Theme.simple ? 0 : 180 } }
            Rectangle {
                anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
                height: 46
                radius: 10
                color: "#221720"
                border.color: "#522D3C"
                Text {
                    anchors { left: parent.left; leftMargin: 14; verticalCenter: parent.verticalCenter }
                    text: Ui.tx("mine_tabs.confirm_clear")
                    color: Theme.text
                    font.family: Theme.onest; font.pixelSize: 13
                }
                Row {
                    anchors { right: parent.right; rightMargin: 10; verticalCenter: parent.verticalCenter }
                    spacing: 8
                    Btn {
                        hoverUp: 1.02
                        height: 30; width: cOk.implicitWidth + 24
                        onClicked: { view.confirmOpen = false; historyModel.clear() }
                        Rectangle { anchors.fill: parent; radius: 15; color: "#7A2B3A"; border.color: "#A84457" }
                        Text { id: cOk; anchors.centerIn: parent; text: Ui.tx("mine_tabs.clear"); color: "white"; font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 12 }
                    }
                    Btn {
                        hoverUp: 1.02
                        height: 30; width: cNo.implicitWidth + 22
                        onClicked: view.confirmOpen = false
                        Rectangle { anchors.fill: parent; radius: 15; color: "#252634"; border.color: "#383A4E" }
                        Text { id: cNo; anchors.centerIn: parent; text: Ui.tx("mine_tabs.close"); color: "#D6DBE4"; font.family: Theme.onest; font.pixelSize: 12 }
                    }
                }
            }
        }

        Item { width: 1; height: 14; visible: historyModel.discordAccount }

        // Состояние загрузки / ошибки / пустого списка
        Text {
            visible: historyModel.discordAccount && (historyModel.busy || historyModel.error || !view.entries.length)
            width: parent.width
            topPadding: 16; bottomPadding: 16
            text: historyModel.error
                || (historyModel.busy ? Ui.tx("mine_tabs.loading")
                    : view.selectedYear ? Ui.tx("mine_tabs.empty_year", { year: view.selectedYear })
                    : Ui.tx("mine_tabs.empty"))
            color: historyModel.error ? Theme.bad : Theme.muted
            font.family: Theme.onest; font.pixelSize: 14
        }

        // Список записей по датам
        Repeater {
            model: view.visible && historyModel.discordAccount ? view.entries : []
            Column {
                id: groupWrap
                required property int index
                required property var modelData
                width: body.width
                readonly property string group: view.dateGroup(modelData.lastWatchedAt)
                readonly property bool showHeader: index === 0 || group !== view.dateGroup(view.entries[index - 1].lastWatchedAt)

                // Заголовок группы («Сегодня», «Вчера», «На этой неделе», «Ранее»)
                Item {
                    visible: groupWrap.showHeader
                    width: parent.width
                    height: groupWrap.index === 0 ? 28 : 42
                    Text {
                        anchors { left: parent.left; bottom: parent.bottom; bottomMargin: 6 }
                        text: groupWrap.group
                        color: "#8E90A6"
                        font.family: Theme.onest
                        font.pixelSize: 13
                    }
                }

                // Строка фильма/сериала
                Item {
                    id: rowItem
                    width: parent.width
                    height: 108
                    readonly property var entry: groupWrap.modelData
                    readonly property bool isCompleted: Boolean((entry.currentCompleted ?? entry.completed) && !entry.rewatching)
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
                        anchors { left: parent.left; right: removeBtn.left; top: parent.top; bottom: parent.bottom }
                        cursorShape: Qt.PointingHandCursor
                        onClicked: view.openEntry(rowItem.entry)
                    }

                    scale: Theme.simple ? 1 : (rowMa.pressed ? 0.992 : 1)
                    Behavior on scale { NumberAnimation { duration: 150; easing.type: Easing.OutCubic } }

                    // Вертикальный постер со скруглением
                    Item {
                        id: posterBox
                        x: 0
                        anchors.verticalCenter: parent.verticalCenter
                        width: 60; height: 86
                        Rectangle {
                            anchors.fill: parent
                            radius: 8
                            color: Theme.film
                            border.color: rowItem.hovered ? "#3A3D54" : "#252736"
                            Behavior on border.color { ColorAnimation { duration: 180 } }
                        }
                        RoundedImage {
                            anchors.fill: parent
                            radius: 8
                            zoom: rowItem.hovered && !Theme.simple ? 1.05 : 1.0
                            Behavior on zoom { NumberAnimation { duration: 260; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
                            source: rowItem.entry.poster ? "image://suslik" + rowItem.entry.poster : ""
                            sourceSize: Qt.size(120, 172)
                        }
                    }

                    // Информация: название · год [S4E9], статус / прогресс, оценки
                    Column {
                        id: infoCol
                        anchors {
                            left: posterBox.right; leftMargin: 16
                            right: removeBtn.left; rightMargin: 20
                            verticalCenter: parent.verticalCenter
                        }
                        spacing: 7

                        // Название · Год + бейдж серии
                        Row {
                            width: parent.width
                            spacing: 8
                            Text {
                                id: titleText
                                text: rowItem.entry.title || ""
                                textFormat: Text.PlainText
                                color: Theme.text
                                font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 15
                                elide: Text.ElideRight
                                width: Math.min(implicitWidth, Math.max(80, parent.width
                                    - (yearLbl.visible ? yearLbl.implicitWidth + 8 : 0)
                                    - (epBadge.visible ? epBadge.width + 8 : 0)))
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                id: yearLbl
                                visible: Boolean(rowItem.entry.year)
                                text: "·  " + rowItem.entry.year
                                color: Theme.muted
                                font.family: Theme.onest; font.pixelSize: 14
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Rectangle {
                                id: epBadge
                                visible: rowItem.entry.e != null
                                width: epTxt.implicitWidth + 14
                                height: 22
                                radius: 6
                                color: "#222332"
                                border.color: "#323447"
                                anchors.verticalCenter: parent.verticalCenter
                                Text {
                                    id: epTxt
                                    anchors.centerIn: parent
                                    text: "S" + (rowItem.entry.s ?? 1) + "E" + rowItem.entry.e
                                    color: "#B8BACB"
                                    font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 11
                                }
                            }
                        }

                        // Статус «Досмотрено» (зелёная капсула) ИЛИ «Не досмотрено» + прогресс-бар
                        Rectangle {
                            visible: rowItem.isCompleted
                            height: 24
                            width: doneRow.implicitWidth + 16
                            radius: 12
                            color: "#163024"
                            border.color: "#23523B"
                            Row {
                                id: doneRow
                                anchors.centerIn: parent
                                spacing: 6
                                Rectangle {
                                    width: 14; height: 14; radius: 7
                                    color: "#4CD48B"
                                    anchors.verticalCenter: parent.verticalCenter
                                    Icon { anchors.centerIn: parent; name: "check"; size: 9; color: "#0F2419" }
                                }
                                Text {
                                    text: Ui.tx("mine_tabs.completed")
                                    color: "#6FE2A3"
                                    font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 12
                                    anchors.verticalCenter: parent.verticalCenter
                                }
                            }
                        }

                        Column {
                            visible: !rowItem.isCompleted
                            width: parent.width
                            spacing: 6
                            Text {
                                text: Ui.tx(rowItem.entry.rewatching ? "mine_tabs.rewatching" : "mine_tabs.in_progress")
                                color: "#9A9CB0"
                                font.family: Theme.onest; font.pixelSize: 12
                            }
                            Rectangle {
                                width: Math.min(220, parent.width)
                                height: 4
                                radius: 2
                                color: "#27293A"
                                Rectangle {
                                    width: Math.max(0, Math.min(1, Number(rowItem.entry.progress) || 0)) * parent.width
                                    height: 4
                                    radius: 2
                                    color: "#7261CC"
                                }
                            }
                        }

                        // Оценки: Друзья ★ 9.2 · 4  ·  Моя оценка ★ 10
                        Row {
                            spacing: 5
                            readonly property var sr: rowItem.entry.serverRating
                            readonly property bool hasFriends: Boolean(sr && sr.count > 0)
                            readonly property bool hasMine: Boolean(rowItem.entry.myRating)

                            Text {
                                visible: parent.hasFriends
                                text: Ui.tx("mine_tabs.friends_label")
                                color: "#8E90A6"
                                font.family: Theme.onest; font.pixelSize: 13
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Icon {
                                visible: parent.hasFriends
                                name: "star"; filled: true; size: 12; color: "#F5B041"
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                visible: parent.hasFriends
                                text: parent.hasFriends ? Number(parent.sr.avg).toFixed(1) : ""
                                color: "#F5B041"
                                font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                visible: parent.hasFriends
                                text: parent.hasFriends ? "· " + parent.sr.count : ""
                                color: "#9A9CB0"
                                font.family: Theme.onest; font.pixelSize: 13
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                visible: parent.hasFriends && parent.hasMine
                                text: " · "
                                color: "#5E6075"
                                font.family: Theme.onest; font.pixelSize: 13
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                visible: parent.hasMine
                                text: Ui.tx("mine_tabs.my_score")
                                color: "#8E90A6"
                                font.family: Theme.onest; font.pixelSize: 13
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Icon {
                                visible: parent.hasMine
                                name: "star"; filled: true; size: 12; color: "#F5B041"
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                visible: parent.hasMine
                                text: parent.hasMine ? String(rowItem.entry.myRating) : ""
                                color: "#F5B041"
                                font.family: Theme.onest; font.weight: Font.Medium; font.pixelSize: 13
                                anchors.verticalCenter: parent.verticalCenter
                            }
                            Text {
                                visible: !parent.hasFriends && !parent.hasMine
                                text: Ui.tx("mine_tabs.unrated")
                                color: "#72748A"
                                font.family: Theme.onest; font.pixelSize: 12
                                anchors.verticalCenter: parent.verticalCenter
                            }
                        }
                    }

                    // Кнопка удаления из истории справа
                    Btn {
                        id: removeBtn
                        anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                        width: 32; height: 32
                        hoverUp: 1.04
                        onClicked: historyModel.remove(rowItem.entry.tid)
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

                    // Тонкая разделительная линия снизу
                    Rectangle {
                        anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
                        height: 1
                        color: "#1F202D"
                    }
                }
            }
        }

        Item { width: 1; height: 14; visible: historyModel.hasMore && !historyModel.busy }
        PillButton {
            anchors.horizontalCenter: parent.horizontalCenter
            visible: historyModel.hasMore && !historyModel.busy
            text: Ui.tx("mine_tabs.next")
            onClicked: historyModel.more()
        }
    }
}
