import QtQuick

Flickable {
    id: view
    signal openEntry(var entry)
    signal find(string title)
    function focusSearch() { field.input.forceActiveFocus() }
    function reload() {
        account = historyModel.discordAccount
        historyModel.load(filters[filterIndex], field.text)
    }
    property int filterIndex: 0
    readonly property var filters: ["all", "completed", "in_progress"]
    readonly property var entries: historyModel.items
    contentHeight: body.implicitHeight + 32
    clip: true
    boundsBehavior: Flickable.StopAtBounds
    onVisibleChanged: if (visible) { contentY = 0; reload() }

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
            if (view.visible && historyModel.discordAccount && !view.account) {
                view.account = true
                view.reload()
            }
            if (!historyModel.discordAccount) view.account = false
        }
    }
    property bool account: false

    Timer { id: queryTimer; interval: 300; onTriggered: view.reload() }

    Column {
        id: body
        width: view.width - 72
        x: 36
        spacing: 10

        WatchSignIn { visible: !historyModel.discordAccount; width: parent.width }
        Flow {
            width: parent.width
            visible: historyModel.discordAccount
            spacing: 8
            Repeater {
                model: view.filters
                PillButton {
                    required property int index
                    required property string modelData
                    text: Ui.tx("mine_tabs." + modelData)
                    active: view.filterIndex === index
                    onClicked: { view.filterIndex = index; view.reload() }
                }
            }
            Field {
                id: field
                width: Math.min(290, body.width * 0.4)
                icon: "search"
                placeholder: Ui.tx("mine_tabs.search")
                onTextChanged: if (view.visible) queryTimer.restart()
            }
            PillButton {
                text: Ui.tx("mine_tabs.clear")
                onClicked: confirm.visible = !confirm.visible
            }
        }
        Row {
            id: confirm
            visible: false
            spacing: 8
            PillButton { text: Ui.tx("mine_tabs.confirm_clear"); onClicked: { confirm.visible = false; historyModel.clear() } }
            PillButton { text: Ui.tx("mine_tabs.close"); onClicked: confirm.visible = false }
        }
        Text {
            visible: historyModel.discordAccount && (historyModel.busy || historyModel.error || !view.entries.length)
            text: historyModel.error || Ui.tx(historyModel.busy ? "mine_tabs.loading" : "mine_tabs.empty")
            color: historyModel.error ? Theme.bad : Theme.muted
            font.family: Theme.onest
        }
        Repeater {
            model: view.visible && historyModel.discordAccount ? view.entries : []
            Column {
                required property int index
                required property var modelData
                width: body.width
                spacing: 7
                readonly property string group: view.dateGroup(modelData.lastWatchedAt)
                Text {
                    visible: index === 0 || parent.group !== view.dateGroup(view.entries[index - 1].lastWatchedAt)
                    text: parent.group
                    color: Theme.muted; font.family: Theme.onest; font.pixelSize: 14
                }
                Rectangle {
                    width: parent.width
                    height: Math.max(108, info.height + 16)
                    radius: 12
                    color: Theme.film
                    border.color: Theme.glassEdge
                    readonly property var entry: parent.modelData
                    Image {
                        id: poster
                        x: 8; y: 8; width: 60; height: 90
                        source: parent.entry.poster ? "image://suslik" + parent.entry.poster : ""
                        asynchronous: true; fillMode: Image.PreserveAspectCrop
                    }
                    Column {
                        id: info
                        x: 80; y: 8; width: parent.width - x - 10
                        spacing: 4
                        readonly property var entry: parent.entry
                        Text {
                            width: parent.width; elide: Text.ElideRight
                            text: parent.entry.title + (parent.entry.year ? " · " + parent.entry.year : "")
                            textFormat: Text.PlainText
                            color: Theme.text; font.family: Theme.onest; font.pixelSize: 16
                        }
                        Text {
                            text: (parent.entry.e != null ? "S" + (parent.entry.s ?? 1) + "E" + parent.entry.e + " · " : "")
                                + Ui.tx("mine_tabs." + (parent.entry.rewatching ? "rewatching" : (parent.entry.currentCompleted ?? parent.entry.completed) ? "completed" : "in_progress"))
                            color: Theme.muted; font.family: Theme.onest
                        }
                        Rectangle {
                            width: Math.min(240, parent.width); height: 4; radius: 2; color: Theme.glassEdge
                            Rectangle { width: parent.width * (info.entry.progress || 0); height: 4; radius: 2; color: Theme.accent }
                        }
                        Text {
                            property var score: info.entry.serverRating
                            text: (score?.count ? Ui.tx("mine_tabs.friends", { avg: Number(score.avg).toFixed(1), count: score.count }) : Ui.tx("mine_tabs.unrated"))
                                + (info.entry.myRating ? "  ·  ★ " + info.entry.myRating : "")
                            color: "#FFD26E"; font.family: Theme.onest
                        }
                        Flow {
                            width: parent.width; spacing: 6
                            PillButton {
                                text: !info.entry.inLibrary ? Ui.tx("mine_tabs.find") : Ui.tx((info.entry.currentCompleted ?? (info.entry.completed && !info.entry.rewatching)) ? "mine_tabs.rewatch" : "mine_tabs.continue")
                                onClicked: info.entry.inLibrary ? view.openEntry(info.entry) : view.find(info.entry.title)
                            }
                            PillButton { text: Ui.tx("mine_tabs.details"); onClicked: view.openEntry(info.entry) }
                            PillButton { text: Ui.tx("mine_tabs.remove"); onClicked: historyModel.remove(info.entry.tid) }
                        }
                    }
                }
            }
        }
        PillButton { visible: historyModel.hasMore && !historyModel.busy; text: Ui.tx("mine_tabs.next"); onClicked: historyModel.more() }
    }
}
