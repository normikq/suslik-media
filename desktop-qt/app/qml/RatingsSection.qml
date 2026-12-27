import QtQuick

Flickable {
    id: view
    signal openEntry(var entry)
    signal find(string title)
    function focusSearch() { field.input.forceActiveFocus() }
    function reload() { ratingsModel.load(sorts[sortIndex], field.text) }
    property int sortIndex: 0
    readonly property var sorts: ["score_desc", "recent", "score_asc"]
    contentHeight: body.implicitHeight + 32
    clip: true
    boundsBehavior: Flickable.StopAtBounds
    onVisibleChanged: if (visible) { contentY = 0; reload() }

    Connections {
        target: ratingsModel
        function onChanged() {
            if (view.visible && ratingsModel.discordAccount && !view.account) {
                view.account = true
                view.reload()
            }
            if (!ratingsModel.discordAccount) view.account = false
        }
    }
    property bool account: ratingsModel.discordAccount

    Timer { id: queryTimer; interval: 300; onTriggered: view.reload() }

    Column {
        id: body
        x: 36
        width: view.width - 72
        spacing: 12
        Text { visible: !ratingsModel.discordAccount; text: Ui.tx("mine_tabs.sign_in_hint"); width: parent.width; wrapMode: Text.Wrap; color: Theme.muted; font.family: Theme.onest }
        PillButton { visible: !ratingsModel.discordAccount; text: Ui.tx("mine_tabs.login"); onClicked: lib.startDeviceAuth() }
        Flow {
            width: parent.width
            visible: ratingsModel.discordAccount
            spacing: 8
            Repeater {
                model: view.sorts
                PillButton {
                    required property int index
                    required property string modelData
                    text: Ui.tx("mine_tabs." + modelData)
                    active: view.sortIndex === index
                    onClicked: { view.sortIndex = index; view.reload() }
                }
            }
            Field {
                id: field
                width: Math.min(290, body.width * 0.4)
                icon: "search"
                placeholder: Ui.tx("mine_tabs.search")
                onTextChanged: if (view.visible) queryTimer.restart()
            }
        }
        Text {
            visible: ratingsModel.discordAccount
            text: ratingsModel.error || Ui.tx(ratingsModel.busy ? "mine_tabs.loading" : ratingsModel.count ? "mine_tabs.summary" : "mine_tabs.empty",
                { count: ratingsModel.count, avg: ratingsModel.average.toFixed(1) })
            color: ratingsModel.error ? Theme.bad : Theme.muted
            font.family: Theme.onest
        }
        Flow {
            id: grid
            width: parent.width
            spacing: 12
            Repeater {
                model: view.visible && ratingsModel.discordAccount ? ratingsModel.items : []
                Column {
                    id: tile
                    required property var modelData
                    width: 150
                    spacing: 4
                    Btn {
                        width: parent.width
                        height: 207
                        hoverUp: 1
                        onClicked: view.openEntry(tile.modelData)
                        Rectangle { anchors.fill: parent; radius: 12; color: Theme.film }
                        Image {
                            anchors.fill: parent
                            source: tile.modelData.poster ? "image://suslik" + tile.modelData.poster : ""
                            asynchronous: true; fillMode: Image.PreserveAspectCrop
                        }
                        Rectangle {
                            anchors { right: parent.right; top: parent.top; margins: 8 }
                            width: badge.implicitWidth + 14; height: 26; radius: 6; color: "#FFD26E"
                            Text { id: badge; anchors.centerIn: parent; text: "★ " + tile.modelData.score; color: "#251900"; font.weight: Font.Bold }
                        }
                    }
                    Text {
                        width: parent.width
                        elide: Text.ElideRight
                        text: tile.modelData.title
                        textFormat: Text.PlainText
                        color: Theme.text; font.family: Theme.onest; font.pixelSize: 14
                    }
                    Text {
                        property var score: tile.modelData.serverRating
                        width: parent.width; elide: Text.ElideRight
                        text: score?.count ? Ui.tx("mine_tabs.friends", { avg: Number(score.avg).toFixed(1), count: score.count }) : Ui.tx("mine_tabs.unrated")
                        color: Theme.muted; font.family: Theme.onest
                    }
                    PillButton { visible: !tile.modelData.inLibrary; text: Ui.tx("mine_tabs.find"); onClicked: view.find(tile.modelData.title) }
                }
            }
        }
        PillButton { visible: ratingsModel.hasMore && !ratingsModel.busy; text: Ui.tx("mine_tabs.next"); onClicked: ratingsModel.more() }
    }
}
