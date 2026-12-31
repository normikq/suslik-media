import QtQuick
import QtQuick.Controls.Basic as C

Rectangle {
    id: panel
    required property var detail
    required property bool canRate
    property bool watched: false
    property string selfId: ""
    signal picked(int score)
    signal toggleWatched()
    signal removeScore()

    readonly property bool hasFriendsRating: Boolean(detail?.friendsRating)
    readonly property var otherRatings: detail?.friendsRating ?? detail?.serverRating
    readonly property int otherHiddenCount: otherRatings?.hiddenCount !== undefined
        ? otherRatings.hiddenCount
        : (hasFriendsRating ? Math.max(0, (otherRatings?.count || 0) - votersFlick.votersList.length)
            : (detail?.serverRating?.hiddenCount || 0))
    readonly property int score: detail?.myRating || 0
    readonly property color gold: "#FFB745"
    readonly property bool sideBySide: canRate && width >= 600
    readonly property int inset: 12
    readonly property int gap: 20
    implicitHeight: sections.implicitHeight + 2 * inset
    radius: 14
    color: "#171C27"
    border.color: "#2C3343"

    Grid {
        id: sections
        x: panel.inset; y: panel.inset
        width: panel.width - 2 * panel.inset
        columns: panel.sideBySide ? 2 : 1
        columnSpacing: panel.gap
        rowSpacing: 20
        readonly property real sectionWidth: panel.sideBySide ? (width - columnSpacing) / 2 : width

        Column {
            id: personal
            visible: panel.canRate
            width: sections.sectionWidth
            spacing: 8

            Item {
                width: parent.width
                height: 22
                SectionTitle {
                    text: Ui.tx("mine_tabs.your_score")
                    anchors.verticalCenter: parent.verticalCenter
                }
                Row {
                    anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                    spacing: 5
                    Icon {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "star"; size: 17; filled: panel.score > 0
                        color: panel.score ? panel.gold : Theme.muted
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: panel.score || "—"
                        color: panel.score ? panel.gold : Theme.muted
                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 15
                        Behavior on color { ColorAnimation { duration: Theme.simple ? 0 : 140 } }
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: "/ 10"
                        color: Theme.muted
                        font.family: Theme.onest; font.pixelSize: 14
                    }
                }
            }

            RatingBar {
                width: parent.width
                compact: true
                selected: panel.score
                selectedColor: panel.gold
                onPicked: score => panel.picked(score)
            }

            Flow {
                width: parent.width
                spacing: 8
                RatingAction {
                    text: Ui.tx("mine_tabs.mark")
                    icon: "check"
                    marked: panel.watched
                    Accessible.name: Ui.tx(panel.watched ? "mine_tabs.unmark" : "mine_tabs.mark")
                    Accessible.checkable: true
                    Accessible.checked: marked
                    C.ToolTip.visible: marked && hovered
                    C.ToolTip.delay: 450
                    C.ToolTip.text: Accessible.name
                    onClicked: panel.toggleWatched()
                }
                RatingAction {
                    visible: panel.score > 0
                    text: Ui.tx("mine_tabs.remove_score")
                    icon: "trash"
                    onClicked: panel.removeScore()
                }
            }
        }

        Column {
            width: sections.sectionWidth
            spacing: 8
            Flow {
                width: parent.width
                spacing: 8
                SectionTitle { text: Ui.tx("mine_tabs.other_ratings") }
                Row {
                    visible: (panel.otherRatings?.count || 0) > 0
                    height: 22
                    spacing: 5
                    Icon {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "star"; size: 12; filled: true; color: panel.gold
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: Number(panel.otherRatings?.avg || 0).toFixed(1)
                        color: panel.gold
                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                    }
                    Text {
                        readonly property int votes: panel.otherRatings?.count || 0
                        readonly property int last: votes % 10
                        readonly property int lastTwo: votes % 100
                        readonly property string form: lastTwo >= 11 && lastTwo <= 14 ? "many"
                            : last === 1 ? "one" : last >= 2 && last <= 4 ? "few" : "many"
                        anchors.verticalCenter: parent.verticalCenter
                        text: "· " + Ui.tx("mine_tabs.rating_" + form, { count: votes })
                        color: Theme.muted
                        font.family: Theme.onest; font.pixelSize: 13
                    }
                }
            }

            Flickable {
                id: votersFlick
                readonly property var votersList: panel.otherRatings?.voters
                    ?? (panel.detail?.serverRating?.voters || []).filter(v => !panel.hasFriendsRating || !panel.selfId || v.id !== panel.selfId)
                readonly property int maxVisibleHeight: 28 * 2 + 8
                visible: votersList.length > 0
                width: parent.width
                height: Math.min(votersCol.implicitHeight, maxVisibleHeight)
                contentHeight: votersCol.implicitHeight
                clip: true
                interactive: contentHeight > height + 1
                boundsBehavior: Flickable.StopAtBounds
                flickableDirection: Flickable.VerticalFlick
                onVotersListChanged: { votersWheel.stop(); contentY = 0 }

                LibraryWheel { id: votersWheel; viewport: votersFlick; enabled: votersFlick.interactive }

                C.ScrollBar.vertical: C.ScrollBar {
                    id: votersBar
                    visible: votersFlick.interactive
                    width: 8
                    padding: 2
                    policy: C.ScrollBar.AlwaysOn
                    background: Item {}
                    contentItem: Rectangle {
                        implicitWidth: 4; radius: 2
                        color: votersBar.pressed ? "#66FFFFFF" : votersBar.hovered ? "#4DFFFFFF" : "#33FFFFFF"
                    }
                }

                Column {
                    id: votersCol
                    width: votersFlick.width - (votersFlick.interactive ? votersBar.width + 4 : 0)
                    spacing: 8
                    Repeater {
                        model: votersFlick.votersList
                        Item {
                            id: voter
                            required property var modelData
                            width: parent.width
                            height: 28
                            Avatar {
                                id: avatar
                                anchors.verticalCenter: parent.verticalCenter
                                size: 26
                                name: voter.modelData.name || ""
                                url: voter.modelData.avatar ? "image://suslik" + voter.modelData.avatar : ""
                            }
                            Text {
                                anchors { left: avatar.right; leftMargin: 8; right: badge.left; rightMargin: 8; verticalCenter: parent.verticalCenter }
                                text: avatar.name
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                                color: Theme.text
                                font.family: Theme.onest; font.pixelSize: 13
                            }
                            Rectangle {
                                id: badge
                                anchors { right: parent.right; verticalCenter: parent.verticalCenter }
                                width: vote.implicitWidth + 14; height: 24
                                radius: 7; color: "#3A2D1C"; border.color: "#5B4630"
                                Row {
                                    id: vote
                                    anchors.centerIn: parent
                                    spacing: 4
                                    Icon {
                                        anchors.verticalCenter: parent.verticalCenter
                                        name: "star"; size: 12; filled: true; color: panel.gold
                                    }
                                    Text {
                                        anchors.verticalCenter: parent.verticalCenter
                                        text: voter.modelData.score
                                        color: panel.gold
                                        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 13
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Text {
                visible: !(panel.otherRatings?.count > 0) || panel.otherHiddenCount > 0
                width: parent.width
                text: panel.otherRatings?.count > 0
                    ? Ui.tx("mine_tabs.hidden", { count: panel.otherHiddenCount }) : Ui.tx("mine_tabs.unrated")
                wrapMode: Text.Wrap
                color: Theme.muted
                font.family: Theme.onest; font.pixelSize: 13
            }
        }
    }

    Rectangle {
        visible: panel.canRate
        x: panel.sideBySide ? Math.floor(panel.width / 2) : panel.inset
        y: panel.sideBySide ? panel.inset : panel.inset + personal.height + sections.rowSpacing / 2
        width: panel.sideBySide ? 1 : sections.width
        height: panel.sideBySide ? sections.height : 1
        color: panel.border.color
    }

    component SectionTitle: Text {
        height: 22
        verticalAlignment: Text.AlignVCenter
        color: Theme.text
        font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 15
    }

    component RatingAction: Btn {
        id: action
        property string text
        property string icon
        property bool marked: false
        implicitWidth: caption.implicitWidth + 20
        implicitHeight: 28
        hoverUp: 1
        activeFocusOnTab: true
        Keys.onReturnPressed: clicked()
        Keys.onSpacePressed: clicked()
        Accessible.role: Accessible.Button
        Accessible.name: text
        Accessible.onPressAction: clicked()

        Rectangle {
            anchors.fill: parent
            radius: 8
            color: action.marked ? (action.hovered ? "#27443B" : "#1F342F")
                : action.hovered ? "#292F40" : "#202534"
            border.color: action.activeFocus ? Theme.accent : action.marked ? "#38554A" : "#343A4C"
            Behavior on color { ColorAnimation { duration: Theme.simple ? 0 : 150 } }
            Behavior on border.color { ColorAnimation { duration: Theme.simple ? 0 : 150 } }
        }
        Row {
            id: caption
            anchors.centerIn: parent
            spacing: 6
            Icon {
                anchors.verticalCenter: parent.verticalCenter
                name: action.icon; size: 13; color: action.marked ? Theme.ok : Theme.muted
            }
            Text {
                anchors.verticalCenter: parent.verticalCenter
                text: action.text
                color: Theme.text
                font.family: Theme.onest; font.pixelSize: 13
            }
        }
    }
}
